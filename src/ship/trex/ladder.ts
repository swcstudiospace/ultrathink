// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm TREX degradation ladder, concurrency caps, budget, and kill switch
 * (Greptile-Parity Phase 6, SPE-46309).
 *
 * Host-agnostic policy over the sandbox host contract (`host.ts`): live
 * work degrades one level at a time under concurrency pressure
 * (full -> targeted-tests-only -> static-only), stops live work outright
 * when a budget ceiling binds, and can be killed explicitly. Every
 * transition is recorded with its reason and an injected-clock timestamp;
 * the ladder only ever moves down, and a kill is terminal for the ladder
 * instance. The gate never preempts a live holder: over-cap refuses the
 * new acquisition and leaves existing handles untouched. Bad clocks and
 * bad caps fail closed - nothing is acquired or reserved on their account.
 *
 * Budget is recorded through an injected ledger-shaped seam mirroring the
 * token ledger contract in `services/ultrathink/cost/ledger.ts`
 * (reserve/settle/abandon/headroom) without importing the service: the
 * seam is structural, so the real ledger satisfies it directly and tests
 * can stand in a fake. A ceiling breach is signalled either by
 * `headroom(runId)` reporting fewer tokens than the estimate or by
 * `reserve` throwing a ceiling-shaped error (a `reason` of
 * `run_token_ceiling` / `daily_token_ceiling`, the `CeilingError` shape).
 */
import { SandboxError, type SandboxClock, type SandboxHandle, type SandboxHost } from "./host.ts";

export const LADDER_LEVELS = ["full", "targeted-tests-only", "static-only"] as const;
export type LadderLevel = (typeof LADDER_LEVELS)[number];

export type LadderReasonKind = "manual" | "concurrency-cap" | "budget-ceiling" | "kill-switch";

/** One recorded ladder transition. `level` is the level after the event. */
export interface LadderEvent {
	kind: "degrade" | "kill-switch";
	level: LadderLevel;
	reasonKind: LadderReasonKind;
	/** Human-readable degradation reason, recorded verbatim. */
	reason: string;
	at: number;
	/** Handles terminated; present only on kill-switch events. */
	killedCount?: number;
}

/** Point-in-time ladder record. `events` is a copy; mutating it changes nothing. */
export interface LadderSnapshot {
	level: LadderLevel;
	killed: boolean;
	events: readonly LadderEvent[];
	/** Reservations recorded but not yet settled or abandoned. */
	liveReservations: number;
}

/** Ledger-shaped budget seam; structurally satisfied by the cost ledger. */
export interface LadderLedger {
	reserve(input: { runId: string; phase: string; attempt: number; estimatedTokens: number }): {
		reservationId: number;
	};
	settle(reservationId: number, actualTokens: number): void;
	abandon(reservationId: number): void;
	headroom(runId: string): { tokens: number; reason: string } | undefined;
}

export type LadderErrorKind =
	| "bad-clock"
	| "bad-cap"
	| "bad-input"
	| "bad-level"
	| "over-cap"
	| "static-only"
	| "killed"
	| "budget-ceiling"
	| "bad-budget"
	| "no-ledger";

export class LadderError extends Error {
	readonly retryAfterMs?: number;
	constructor(
		readonly kind: LadderErrorKind,
		detail: string,
		options?: { cause?: unknown; retryAfterMs?: number },
	) {
		super(`trex ladder ${kind}: ${detail}`, { cause: options?.cause });
		this.retryAfterMs = options?.retryAfterMs;
	}
}

export interface LadderOptions {
	host: SandboxHost;
	/** Budget seam. Required only when budget operations are used. */
	ledger?: LadderLedger;
	/** Ledger run id; required when `ledger` is set. */
	runId?: string;
	/** Ledger phase for reservations; defaults to "trex". */
	phase?: string;
	/** Concurrency cap for live handles; defaults to the host slot count. */
	maxConcurrent?: number;
	/** Epoch-ms clock or a fixed reading, evaluated per call. */
	now?: number | SandboxClock;
}

export interface LadderReservation {
	reservationId: number;
	attempt: number;
	phase: string;
	estimatedTokens: number;
}

export interface KillSwitchResult {
	killed: number;
	alreadyKilled: boolean;
	at: number;
	level: LadderLevel;
}

export interface Ladder {
	level(): LadderLevel;
	snapshot(): LadderSnapshot;
	/** Moves down the ladder only. Same-level calls are no-ops keeping the first recorded reason. */
	degrade(
		target: LadderLevel,
		reason: string,
		options?: { now?: number | SandboxClock; reasonKind?: LadderReasonKind },
	): LadderEvent;
	/**
	 * Concurrency gate: acquires a handle when under the cap. Over-cap
	 * degrades one level and refuses without touching live holders.
	 */
	acquire(
		workdir: string,
		options?: { leaseMs?: number; now?: number | SandboxClock },
	): SandboxHandle;
	reserveBudget(
		estimatedTokens: number,
		options?: { attempt?: number; phase?: string; now?: number | SandboxClock },
	): LadderReservation;
	settleBudget(
		reservationId: number,
		actualTokens: number,
		options?: { now?: number | SandboxClock },
	): void;
	abandonBudget(reservationId: number, options?: { now?: number | SandboxClock }): void;
	/**
	 * Explicit kill switch: terminates every live handle via the host and
	 * records it. Idempotent - later calls report `alreadyKilled` and do
	 * not re-invoke the host or append another event.
	 */
	killSwitch(reason?: string, options?: { now?: number | SandboxClock }): KillSwitchResult;
}

const LEVEL_INDEX: Record<LadderLevel, number> = {
	full: 0,
	"targeted-tests-only": 1,
	"static-only": 2,
};

function isLadderLevel(value: unknown): value is LadderLevel {
	return value === "full" || value === "targeted-tests-only" || value === "static-only";
}

function resolveNow(now: number | SandboxClock | undefined): number {
	if (typeof now === "function") return now();
	return now ?? Date.now();
}

function resolveCheckedNow(now: number | SandboxClock | undefined): number {
	const resolved = resolveNow(now);
	if (typeof resolved !== "number" || !Number.isFinite(resolved)) {
		throw new LadderError("bad-clock", "expected a finite clock");
	}
	return resolved;
}

/** Ceiling-shaped ledger errors carry the ledger's ceiling `reason`. */
function ceilingReason(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("reason" in error)) return undefined;
	const reason: unknown = error.reason;
	if (reason === "run_token_ceiling" || reason === "daily_token_ceiling") {
		return reason;
	}
	if ("name" in error && error.name === "CeilingError" && typeof reason === "string") {
		return reason;
	}
	return undefined;
}

export function createLadder(options: LadderOptions): Ladder {
	const host = options?.host;
	if (
		typeof host !== "object" ||
		host === null ||
		typeof host.acquire !== "function" ||
		typeof host.killAll !== "function" ||
		typeof host.liveHandles !== "function"
	) {
		throw new LadderError("bad-input", "expected a sandbox host");
	}
	const slots = host.limits?.slots;
	if (typeof slots !== "number" || !Number.isSafeInteger(slots) || slots <= 0) {
		throw new LadderError("bad-cap", "expected host limits.slots to be a positive integer");
	}
	if (
		options.maxConcurrent !== undefined &&
		(!Number.isSafeInteger(options.maxConcurrent) || options.maxConcurrent <= 0)
	) {
		throw new LadderError("bad-cap", "expected maxConcurrent to be a positive integer");
	}
	if (options.maxConcurrent !== undefined && options.maxConcurrent > slots) {
		throw new LadderError("bad-cap", "maxConcurrent exceeds host slots");
	}
	const ledger = options.ledger;
	if (ledger !== undefined) {
		if (
			typeof ledger !== "object" ||
			ledger === null ||
			typeof ledger.reserve !== "function" ||
			typeof ledger.settle !== "function" ||
			typeof ledger.abandon !== "function" ||
			typeof ledger.headroom !== "function"
		) {
			throw new LadderError("bad-input", "expected a ledger-shaped budget seam");
		}
		if (typeof options.runId !== "string" || options.runId.length === 0) {
			throw new LadderError("bad-input", "expected a runId when a ledger is configured");
		}
	}
	const phase = options.phase ?? "trex";
	if (typeof phase !== "string" || phase.length === 0) {
		throw new LadderError("bad-input", "expected a non-empty phase");
	}
	const runId = options.runId ?? "";
	const configuredCap = options.maxConcurrent ?? slots;
	const defaultNow = options.now;

	let current: LadderLevel = "full";
	let killed = false;
	let lastAt: number | undefined;
	let attemptCounter = 0;
	const events: LadderEvent[] = [];
	const liveReservations = new Map<number, LadderReservation>();

	function checkedAt(now?: number | SandboxClock): number {
		const at = resolveCheckedNow(now ?? defaultNow);
		lastAt = at;
		return at;
	}

	function effectiveCap(): number {
		const hostSlots = host.limits?.slots;
		if (typeof hostSlots !== "number" || !Number.isSafeInteger(hostSlots) || hostSlots <= 0) {
			throw new LadderError("bad-cap", "expected host limits.slots to be a positive integer");
		}
		return Math.min(configuredCap, hostSlots);
	}

	function recordDegrade(
		target: LadderLevel,
		reasonKind: LadderReasonKind,
		reason: string,
		at: number,
	): LadderEvent {
		current = target;
		const event: LadderEvent = { kind: "degrade", level: target, reasonKind, reason, at };
		events.push(event);
		return { ...event };
	}

	function degradeOneStep(reasonKind: LadderReasonKind, reason: string, at: number): LadderEvent {
		const next = LADDER_LEVELS[LEVEL_INDEX[current] + 1] ?? "static-only";
		return recordDegrade(next, reasonKind, reason, at);
	}

	function degradeToStatic(reasonKind: LadderReasonKind, reason: string, at: number): LadderEvent {
		if (current === "static-only") {
			const existing = events.at(-1);
			return existing ? { ...existing } : recordDegrade("static-only", reasonKind, reason, at);
		}
		return recordDegrade("static-only", reasonKind, reason, at);
	}

	function refuseStaticOnly(operation: string): LadderError {
		return new LadderError(
			"static-only",
			`${operation} refused at static-only: live sandbox work is stopped`,
		);
	}

	function budgetCeiling(reason: string, at: number, cause?: unknown): LadderError {
		degradeToStatic("budget-ceiling", reason, at);
		return new LadderError("budget-ceiling", reason, cause === undefined ? {} : { cause });
	}

	return {
		level(): LadderLevel {
			return current;
		},

		snapshot(): LadderSnapshot {
			return {
				level: current,
				killed,
				events: events.map((event) => ({ ...event })),
				liveReservations: liveReservations.size,
			};
		},

		degrade(target, reason, degradeOptions = {}): LadderEvent {
			if (!isLadderLevel(target)) {
				throw new LadderError("bad-level", `unknown ladder level ${String(target)}`);
			}
			if (typeof reason !== "string" || reason.length === 0) {
				throw new LadderError("bad-input", "expected a non-empty degradation reason");
			}
			const at = checkedAt(degradeOptions.now);
			if (LEVEL_INDEX[target] < LEVEL_INDEX[current]) {
				throw new LadderError(
					"bad-level",
					`ladder only degrades: ${current} -> ${target} is an upgrade`,
				);
			}
			if (target === current) {
				const last = events.at(-1);
				if (last) return { ...last };
				// Still at the initial level: nothing to record, reason or not.
				return { kind: "degrade", level: current, reasonKind: "manual", reason, at };
			}
			return recordDegrade(target, degradeOptions.reasonKind ?? "manual", reason, at);
		},

		acquire(workdir, acquireOptions = {}): SandboxHandle {
			if (typeof workdir !== "string" || workdir.length === 0) {
				throw new LadderError("bad-input", "expected a non-empty workdir");
			}
			if (killed) {
				throw new LadderError("killed", "acquire refused: the kill switch has been engaged");
			}
			const at = checkedAt(acquireOptions.now);
			if (current === "static-only") {
				throw refuseStaticOnly("acquire");
			}
			const cap = effectiveCap();
			const live = host.liveHandles(at);
			if (!Number.isSafeInteger(live) || live < 0) {
				throw new LadderError("bad-cap", "expected host.liveHandles() to return a count >= 0");
			}
			const retryAfterMs =
				Number.isFinite(host.limits.leaseMs) && host.limits.leaseMs > 0
					? host.limits.leaseMs
					: undefined;
			if (live >= cap) {
				const event = degradeOneStep(
					"concurrency-cap",
					`live handles ${live} at concurrency cap ${cap}`,
					at,
				);
				throw new LadderError(
					"over-cap",
					`live handles ${live} at concurrency cap ${cap}; degraded to ${event.level}, existing holders untouched`,
					{ retryAfterMs },
				);
			}
			try {
				return host.acquire(workdir, {
					now: at,
					...(acquireOptions.leaseMs === undefined ? {} : { leaseMs: acquireOptions.leaseMs }),
				});
			} catch (error) {
				if (error instanceof SandboxError && error.kind === "no-slots") {
					const event = degradeOneStep(
						"concurrency-cap",
						`host reported no slots at concurrency cap ${cap}`,
						at,
					);
					throw new LadderError(
						"over-cap",
						`host reported no slots; degraded to ${event.level}, existing holders untouched`,
						{ cause: error, retryAfterMs },
					);
				}
				throw error;
			}
		},

		reserveBudget(estimatedTokens, reserveOptions = {}): LadderReservation {
			if (killed) {
				throw new LadderError("killed", "reserve refused: the kill switch has been engaged");
			}
			if (!ledger) {
				throw new LadderError("no-ledger", "reserveBudget requires a configured ledger");
			}
			if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens <= 0) {
				throw new LadderError("bad-budget", "expected estimatedTokens to be a positive integer");
			}
			const at = checkedAt(reserveOptions.now);
			if (current === "static-only") {
				throw refuseStaticOnly("reserveBudget");
			}
			const attempt = reserveOptions.attempt ?? attemptCounter + 1;
			if (!Number.isSafeInteger(attempt) || attempt <= 0) {
				throw new LadderError("bad-budget", "expected attempt to be a positive integer");
			}
			const reservationPhase = reserveOptions.phase ?? phase;
			if (typeof reservationPhase !== "string" || reservationPhase.length === 0) {
				throw new LadderError("bad-budget", "expected a non-empty phase");
			}
			let headroom: { tokens: number; reason: string } | undefined;
			try {
				headroom = ledger.headroom(runId);
			} catch (error) {
				throw new LadderError("bad-budget", "ledger headroom could not be read", {
					cause: error,
				});
			}
			if (headroom !== undefined) {
				if (typeof headroom?.tokens !== "number" || !Number.isFinite(headroom.tokens)) {
					throw new LadderError("bad-budget", "expected finite ledger headroom tokens");
				}
				if (estimatedTokens > headroom.tokens) {
					throw budgetCeiling(
						`budget ceiling ${headroom.reason}: headroom ${headroom.tokens} < estimated ${estimatedTokens}`,
						at,
					);
				}
			}
			let reservationId: number;
			try {
				reservationId = ledger.reserve({
					runId,
					phase: reservationPhase,
					attempt,
					estimatedTokens,
				}).reservationId;
			} catch (error) {
				const reason = ceilingReason(error);
				if (reason !== undefined) {
					throw budgetCeiling(
						`budget ceiling ${reason}: reservation of ${estimatedTokens} refused`,
						at,
						error,
					);
				}
				throw new LadderError("bad-budget", "token reservation could not be recorded", {
					cause: error,
				});
			}
			if (!Number.isSafeInteger(reservationId) || reservationId <= 0) {
				throw new LadderError("bad-budget", "expected a positive reservation id from the ledger");
			}
			attemptCounter = Math.max(attemptCounter, attempt);
			const reservation: LadderReservation = {
				reservationId,
				attempt,
				phase: reservationPhase,
				estimatedTokens,
			};
			liveReservations.set(reservationId, reservation);
			return { ...reservation };
		},

		settleBudget(reservationId, actualTokens, settleOptions = {}): void {
			// Accounting for work already done stays available after the kill
			// switch; only new live work is refused.
			if (!ledger) {
				throw new LadderError("no-ledger", "settleBudget requires a configured ledger");
			}
			if (!liveReservations.has(reservationId)) {
				throw new LadderError("bad-budget", `unknown or settled reservation ${reservationId}`);
			}
			if (!Number.isSafeInteger(actualTokens) || actualTokens < 0) {
				throw new LadderError("bad-budget", "expected actualTokens to be a non-negative integer");
			}
			checkedAt(settleOptions.now);
			try {
				ledger.settle(reservationId, actualTokens);
			} catch (error) {
				throw new LadderError("bad-budget", "token settlement could not be recorded", {
					cause: error,
				});
			}
			liveReservations.delete(reservationId);
		},

		abandonBudget(reservationId, abandonOptions = {}): void {
			if (!ledger) {
				throw new LadderError("no-ledger", "abandonBudget requires a configured ledger");
			}
			if (!liveReservations.has(reservationId)) {
				throw new LadderError("bad-budget", `unknown or settled reservation ${reservationId}`);
			}
			checkedAt(abandonOptions.now);
			try {
				ledger.abandon(reservationId);
			} catch (error) {
				throw new LadderError("bad-budget", "token abandonment could not be recorded", {
					cause: error,
				});
			}
			liveReservations.delete(reservationId);
		},

		killSwitch(reason, killOptions = {}): KillSwitchResult {
			if (killed) {
				return {
					killed: 0,
					alreadyKilled: true,
					at: events.at(-1)?.at ?? lastAt ?? 0,
					level: current,
				};
			}
			// The kill itself never waits on the clock: a bad clock must not
			// block terminating live handles. The record falls back to the
			// last good reading (or 0 before any) when the clock is unreadable.
			let at = lastAt ?? 0;
			try {
				at = resolveCheckedNow(killOptions.now ?? defaultNow);
				lastAt = at;
			} catch {
				// Documented above: keep the last good reading for the record.
			}
			const killedCount = host.killAll();
			killed = true;
			current = "static-only";
			const event: LadderEvent = {
				kind: "kill-switch",
				level: "static-only",
				reasonKind: "kill-switch",
				reason: typeof reason === "string" && reason.length > 0 ? reason : "kill switch engaged",
				at,
				killedCount,
			};
			events.push(event);
			return { killed: killedCount, alreadyKilled: false, at, level: "static-only" };
		},
	};
}
