// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm capacity reservations: the hold/commit/release/expire protocol that
 * sits between admission and dispatch, so no unit ever dispatches without a
 * held reservation. Wire v1 messages (hold, commit, release, expire,
 * capacity, update) travel on the pinned `CURRENT_WIRE_VERSION`; a capacity
 * ledger scheduler admits or refuses each hold against a bounded capacity,
 * fencing tokens reject stale commits after a re-hold, a fallback route
 * graph bounds fallback use, and reservation-aware resume re-derives holds
 * from the step store's last committed sequence. Expiry and release are
 * idempotent (repeating them is a no-op), commits replay as no-ops with the
 * same record (no double commit), and every effect is clock-injected: no
 * timers, no ambient time.
 */
import { createHash } from "node:crypto";
import { CURRENT_WIRE_VERSION } from "./contract.ts";
import { listAvailableSkills, runPoolTaskAsync } from "./pool.ts";
import type { PoolAsyncRun, PoolTask, PoolTaskResult, WorkerPool } from "./pool.ts";
import type { StepCommitEntry } from "./step-commit.ts";
import { lastCommittedSeq } from "./step-commit.ts";
import type { StepCommitInput, StepStore } from "./step-commit.ts";
import { commitStep } from "./step-commit.ts";

/** Injected clock: an epoch-millis reading or a function returning one. */
export type ReservationClock = number | (() => number);

/** Default hold TTL when none is requested: 30s (mirrors the lease default). */
export const DEFAULT_RESERVATION_TTL_MS = 30_000;
/** Default capacity weight of one unit when none is requested. */
export const DEFAULT_RESERVATION_WEIGHT = 1;
/** Default bound on fallback hops per unit: one hop, never a fallback chain. */
export const DEFAULT_MAX_FALLBACKS = 1;

/** Reservation lifecycle: a hold is `held` until exactly one terminal state. */
export type ReservationStatus = "held" | "committed" | "released" | "expired" | "superseded";

/** Fencing token: a positive integer, monotonically increasing per unit. */
export type FencingToken = number;

/** One held reservation as written by the ledger, frozen on every transition. */
export interface ReservationRecord {
	reservationId: string;
	unitId: string;
	workerId: string;
	fencingToken: FencingToken;
	weight: number;
	status: ReservationStatus;
	heldAt: number;
	expiresAt: number;
	committedAt?: number;
	releasedAt?: number;
	expiredAt?: number;
	supercededBy?: string;
}

/** Typed refusal codes for a reservation that cannot be committed or held. */
export type ReservationRefusedCode = "RESERVATION_REFUSED" | "FENCING_STALE" | "CAPACITY_EXCEEDED";

/**
 * Typed refusal for a hold/commit that cannot be honored: committing without
 * a live hold, committing with a stale fencing token, or holding past the
 * ledger capacity. Never a silent dispatch.
 */
export class ReservationRefusedError extends Error {
	readonly code: ReservationRefusedCode;
	readonly unitId: string;
	readonly reservationId?: string;
	readonly reason: string;

	constructor(
		code: ReservationRefusedCode,
		unitId: string,
		reason: string,
		reservationId?: string,
	) {
		super(`reservation refused for unit ${unitId}: ${reason}`);
		this.name = "ReservationRefusedError";
		this.code = code;
		this.unitId = unitId;
		this.reservationId = reservationId;
		this.reason = reason;
	}
}

/** Wire message kinds for the reservation protocol, all on the pinned wire. */
export type ReservationMessageKind =
	| "hold"
	| "commit"
	| "release"
	| "expire"
	| "capacity"
	| "update";

/** One reservation wire message; fields beyond the common envelope are per-kind. */
export interface ReservationMessage {
	kind: ReservationMessageKind;
	/** Deterministic idempotency key: replaying a message is a no-op. */
	msgId: string;
	ts: number;
	correlationId: string;
	wireVersion: string;
	unitId?: string;
	workerId?: string;
	fencingToken?: FencingToken;
	reservationId?: string;
	weight?: number;
	expiresAt?: number;
	/** Ledger-level capacity reading (`capacity` kind). */
	capacity?: number;
	used?: number;
	/** Fallback target (`update` kind): the unit this update falls back from. */
	fallbackOf?: string;
	fallbackTo?: string;
	fallbackHop?: number;
}

/** Options for message builders: correlation id and wire version (pinned default). */
export interface ReservationMessageOptions {
	correlationId: string;
	wireVersion?: string;
}

function msgIdFor(
	kind: ReservationMessageKind,
	unitId: string,
	token: FencingToken,
	weight: number,
): string {
	return createHash("sha256").update(`${kind}\0${unitId}\0${token}\0${weight}`).digest("hex");
}

function messageEnvelope(
	kind: ReservationMessageKind,
	unitId: string,
	fencingToken: FencingToken,
	weight: number,
	opts: ReservationMessageOptions,
): ReservationMessage {
	return Object.freeze({
		kind,
		msgId: msgIdFor(kind, unitId, fencingToken, weight),
		ts: Date.now(),
		correlationId: opts.correlationId,
		wireVersion: opts.wireVersion ?? CURRENT_WIRE_VERSION,
	});
}

function requireNonEmpty(value: string, field: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new TypeError(`${field} must be a non-empty string`);
	}
	return value;
}

function requireWeight(weight: number | undefined): number {
	const resolved = weight ?? DEFAULT_RESERVATION_WEIGHT;
	if (!Number.isInteger(resolved) || resolved < 1) {
		throw new RangeError(`weight must be a positive integer, got ${weight}`);
	}
	return resolved;
}

/** Hold message: asks the ledger to admit `unitId` for `workerId` until `expiresAt`. */
export function newHoldMessage(
	unitId: string,
	workerId: string,
	fencingToken: FencingToken,
	weight: number,
	expiresAt: number,
	opts: ReservationMessageOptions,
): ReservationMessage {
	const message = messageEnvelope("hold", unitId, fencingToken, weight, opts);
	return Object.freeze({
		...message,
		unitId: requireNonEmpty(unitId, "unitId"),
		workerId: requireNonEmpty(workerId, "workerId"),
		fencingToken,
		reservationId: reservationIdFor(unitId, fencingToken),
		weight: requireWeight(weight),
		expiresAt,
	});
}

/** Commit message: commits exactly one held reservation under its fencing token. */
export function newCommitMessage(
	unitId: string,
	fencingToken: FencingToken,
	opts: ReservationMessageOptions,
): ReservationMessage {
	const message = messageEnvelope("commit", unitId, fencingToken, 0, opts);
	return Object.freeze({
		...message,
		unitId: requireNonEmpty(unitId, "unitId"),
		fencingToken,
		reservationId: reservationIdFor(unitId, fencingToken),
	});
}

/** Release message: frees a held reservation (idempotent on the ledger). */
export function newReleaseMessage(
	unitId: string,
	fencingToken: FencingToken,
	opts: ReservationMessageOptions,
): ReservationMessage {
	const message = messageEnvelope("release", unitId, fencingToken, 0, opts);
	return Object.freeze({
		...message,
		unitId: requireNonEmpty(unitId, "unitId"),
		fencingToken,
		reservationId: reservationIdFor(unitId, fencingToken),
	});
}

/** Expire message: forces a held reservation into its terminal expired state. */
export function newExpireMessage(
	unitId: string,
	fencingToken: FencingToken,
	opts: ReservationMessageOptions,
): ReservationMessage {
	const message = messageEnvelope("expire", unitId, fencingToken, 0, opts);
	return Object.freeze({
		...message,
		unitId: requireNonEmpty(unitId, "unitId"),
		fencingToken,
		reservationId: reservationIdFor(unitId, fencingToken),
	});
}

/** Capacity message: the ledger's capacity reading (admission bookkeeping). */
export function newCapacityMessage(
	capacity: number,
	used: number,
	fencingToken: FencingToken,
	opts: ReservationMessageOptions,
): ReservationMessage {
	const message = messageEnvelope("capacity", "", fencingToken, 0, opts);
	if (!Number.isInteger(capacity) || capacity < 1) {
		throw new RangeError(`capacity must be a positive integer, got ${capacity}`);
	}
	if (!Number.isInteger(used) || used < 0) {
		throw new RangeError(`used must be a non-negative integer, got ${used}`);
	}
	return Object.freeze({ ...message, capacity, used });
}

/** Update message: announces a bounded fallback hop for `fallbackOf`. */
export function newUpdateMessage(
	unitId: string,
	fallbackOf: string,
	fallbackTo: string,
	fallbackHop: number,
	fencingToken: FencingToken,
	opts: ReservationMessageOptions,
): ReservationMessage {
	const message = messageEnvelope("update", unitId, fencingToken, 0, opts);
	return Object.freeze({
		...message,
		unitId: requireNonEmpty(unitId, "unitId"),
		fallbackOf: requireNonEmpty(fallbackOf, "fallbackOf"),
		fallbackTo: requireNonEmpty(fallbackTo, "fallbackTo"),
		fallbackHop,
		fencingToken,
	});
}

/** Required fields per message kind (excludes the shared envelope fields). */
const KIND_REQUIRED_FIELDS: Readonly<Record<ReservationMessageKind, readonly string[]>> = {
	hold: ["unitId", "workerId", "fencingToken", "reservationId", "weight", "expiresAt"],
	commit: ["unitId", "fencingToken", "reservationId"],
	release: ["unitId", "fencingToken", "reservationId"],
	expire: ["unitId", "fencingToken", "reservationId"],
	capacity: ["capacity", "used"],
	update: ["unitId", "fallbackOf", "fallbackTo", "fallbackHop", "fencingToken"],
};

const ENVELOPE_FIELDS: readonly string[] = ["kind", "msgId", "ts", "correlationId", "wireVersion"];

/**
 * Required fields of `message` missing per its kind (empty when conformant).
 * A non-record value misses every field of every kind's requirement set.
 */
export function validateReservationMessage(message: unknown): readonly string[] {
	if (typeof message !== "object" || message === null) {
		return [...ENVELOPE_FIELDS, ...KIND_REQUIRED_FIELDS.hold];
	}
	const record = message as Record<string, unknown>;
	const kind = record.kind as ReservationMessageKind;
	const required = [
		...ENVELOPE_FIELDS,
		...(KIND_REQUIRED_FIELDS[kind] ?? KIND_REQUIRED_FIELDS.hold),
	];
	return required.filter((field) => !(field in record));
}

/** Deterministic reservation id: the unit and its fencing token name the hold. */
export function reservationIdFor(unitId: string, fencingToken: FencingToken): string {
	return `${unitId}#${fencingToken}`;
}

/** Parse a reservation id back into unit and fencing token (null when malformed). */
export function parseReservationId(
	reservationId: string,
): { unitId: string; fencingToken: FencingToken } | null {
	const hash = reservationId.lastIndexOf("#");
	if (hash < 0) return null;
	const unitId = reservationId.slice(0, hash);
	const fencingToken = Number(reservationId.slice(hash + 1));
	if (unitId === "" || !Number.isInteger(fencingToken) || fencingToken < 1) return null;
	return { unitId, fencingToken };
}

/** Admission verdict: admitted now, rejected, or deferred onto a fallback route. */
export type AdmissionVerdict = {
	verdict: "admitted" | "rejected" | "deferred";
	reason: string;
	hold?: ReservationRecord;
	fallback?: { to: string; hop: number };
};

/** One fallback edge: from a unit to its ordered fallback candidate. */
export interface FallbackEdge {
	from: string;
	to: string;
}

/** A resolved fallback hop: the next route and its 1-based hop count. */
export interface FallbackRoute {
	to: string;
	hop: number;
}

/** The fallback route graph: ordered edges, first edge wins, cycle-safe. */
export interface FallbackGraph {
	readonly edges: readonly FallbackEdge[];
}

/** Build a fallback route graph from ordered edges; the first edge per unit wins. */
export function createFallbackGraph(edges: readonly FallbackEdge[]): FallbackGraph {
	const seen = new Set<string>();
	const kept: FallbackEdge[] = [];
	for (const edge of edges) {
		requireNonEmpty(edge.from, "fallback edge from");
		requireNonEmpty(edge.to, "fallback edge to");
		if (seen.has(edge.from)) continue;
		seen.add(edge.from);
		kept.push(Object.freeze({ from: edge.from, to: edge.to }));
	}
	return Object.freeze({ edges: Object.freeze(kept) });
}

/**
 * Resolve the next fallback route for `unitId`: the next ordered edge, or
 * null when the bound (`maxHops`, default one) is already used, no edge
 * exists, or the route would cycle back through `visited`. Bounded and
 * cycle-safe: fallback use never becomes a chain or a loop.
 */
export function resolveFallbackRoute(
	graph: FallbackGraph,
	unitId: string,
	opts: { usedHops?: number; maxHops?: number; visited?: readonly string[] } = {},
): FallbackRoute | null {
	const usedHops = opts.usedHops ?? 0;
	const maxHops = opts.maxHops ?? DEFAULT_MAX_FALLBACKS;
	if (!Number.isInteger(maxHops) || maxHops < 1) {
		throw new RangeError(`maxHops must be a positive integer, got ${maxHops}`);
	}
	if (!Number.isInteger(usedHops) || usedHops < 0) {
		throw new RangeError(`usedHops must be a non-negative integer, got ${usedHops}`);
	}
	if (usedHops >= maxHops) return null;
	const visited = new Set(opts.visited ?? [unitId]);
	const edge = graph.edges.find((candidate) => candidate.from === unitId);
	if (!edge) return null;
	if (visited.has(edge.to)) return null;
	return Object.freeze({ to: edge.to, hop: usedHops + 1 });
}

/** Hold request: the unit, its worker, weight, and TTL that admission prices. */
export interface HoldRequest {
	unitId: string;
	workerId: string;
	weight?: number;
	ttlMs?: number;
}

/** Options for {@link createReservationLedger}. */
export interface ReservationLedgerOptions {
	/** Total capacity (sum of held weights); a positive integer. */
	capacity: number;
	/** Default injected clock; each call may override with its own `now`. */
	now?: ReservationClock;
}

/**
 * The capacity ledger scheduler: admits holds against a bounded capacity,
 * issues monotonically increasing fencing tokens per unit, and is the one
 * authority that transitions reservations. Re-holding a unit supersedes its
 * live hold (and bumps the token, fencing any stale commit). Commit is
 * idempotent (replay returns the same record); release and expire are
 * idempotent no-ops on terminal records; sweep frees expired capacity.
 */
export interface ReservationLedger {
	/** Try to admit `request`; never throws for capacity pressure (a verdict does). */
	hold(
		request: HoldRequest,
		opts?: { now?: ReservationClock; fallbackGraph?: FallbackGraph },
	): AdmissionVerdict;
	/** Commit one held reservation under an exact fencing token; idempotent replay. */
	commit(
		reservationId: string,
		fencingToken: FencingToken,
		opts?: { now?: ReservationClock },
	): ReservationRecord;
	/** Release a held reservation; idempotent no-op on terminal records. */
	release(reservationId: string, opts?: { now?: ReservationClock }): ReservationRecord;
	/** Force-expire a held reservation; idempotent no-op on terminal records. */
	expire(reservationId: string, opts?: { now?: ReservationClock }): ReservationRecord;
	/** Expire every held reservation past its TTL at `now`; returns the transitioned records. */
	sweepExpired(opts?: { now?: ReservationClock }): readonly ReservationRecord[];
	/** The active (held, unexpired at `now`) hold for `unitId`, when one exists. */
	activeHoldFor(unitId: string, opts?: { now?: ReservationClock }): ReservationRecord | undefined;
	/** One record by id, or undefined when unknown. */
	get(reservationId: string): ReservationRecord | undefined;
	/** All records in insertion order, frozen. */
	snapshot(): readonly ReservationRecord[];
	/** Capacity weight currently held (held and unexpired at `now`). */
	usedCapacity(opts?: { now?: ReservationClock }): number;
	/** Capacity minus {@link usedCapacity}; never negative. */
	availableCapacity(opts?: { now?: ReservationClock }): number;
	readonly capacity: number;
}

function resolveNow(
	now: ReservationClock | undefined,
	fallback: ReservationClock | undefined,
): number {
	const source = now ?? fallback;
	if (typeof source === "function") return source();
	return source ?? Date.now();
}

/** Whether a held record is expired at `now`: strictly `expiresAt < now`. */
function isExpiredRecord(record: ReservationRecord, now: number): boolean {
	return record.expiresAt < now;
}

/**
 * Build a capacity ledger scheduler with `capacity` total held weight.
 * Holds are admitted or refused typed (never thrown for pressure); only
 * commit throws {@link ReservationRefusedError} (stale fencing, not-held).
 */
export function createReservationLedger(opts: ReservationLedgerOptions): ReservationLedger {
	if (!Number.isInteger(opts.capacity) || opts.capacity < 1) {
		throw new RangeError(`capacity must be a positive integer, got ${opts.capacity}`);
	}
	const capacity = opts.capacity;
	const records = new Map<string, ReservationRecord>();
	const lastTokenByUnit = new Map<string, FencingToken>();

	const at = (now: ReservationClock | undefined): number => resolveNow(now, opts.now);

	const usedWeight = (nowValue: number): number => {
		let used = 0;
		for (const record of records.values()) {
			if (record.status === "held" && !isExpiredRecord(record, nowValue)) used += record.weight;
		}
		return used;
	};

	const transition = (
		record: ReservationRecord,
		patch: Partial<ReservationRecord>,
	): ReservationRecord => {
		const next = Object.freeze({ ...record, ...patch });
		records.set(record.reservationId, next);
		return next;
	};

	const expireRecord = (record: ReservationRecord, nowValue: number): ReservationRecord => {
		if (record.status !== "held") return record; // idempotent: terminal records never move
		return transition(record, { status: "expired", expiredAt: nowValue });
	};

	const ledger: ReservationLedger = {
		capacity,

		hold(request, holdOpts) {
			const unitId = requireNonEmpty(request.unitId, "unitId");
			const workerId = requireNonEmpty(request.workerId, "workerId");
			const weight = requireWeight(request.weight);
			const ttlMs = request.ttlMs ?? DEFAULT_RESERVATION_TTL_MS;
			if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
				throw new RangeError(`ttlMs must be a positive finite number, got ${request.ttlMs}`);
			}
			const nowValue = at(holdOpts?.now);
			// A live hold for this unit is being replaced: its weight does not
			// double-count against the capacity the replacement will occupy.
			const current = ledger.activeHoldFor(unitId, { now: nowValue });
			const freed = current ? current.weight : 0;
			const projected = usedWeight(nowValue) - freed + weight;
			if (projected > capacity) {
				const fallback = holdOpts?.fallbackGraph
					? resolveFallbackRoute(holdOpts.fallbackGraph, unitId)
					: null;
				if (fallback) {
					return Object.freeze({
						verdict: "deferred" as const,
						reason: `capacity ${capacity} exhausted for unit ${unitId}; deferred onto fallback ${fallback.to} (hop ${fallback.hop})`,
						fallback,
					});
				}
				return Object.freeze({
					verdict: "rejected" as const,
					reason: `capacity ${capacity} exhausted: used ${usedWeight(nowValue) - freed} + weight ${weight} > ${capacity}`,
				});
			}
			const fencingToken = (lastTokenByUnit.get(unitId) ?? 0) + 1;
			lastTokenByUnit.set(unitId, fencingToken);
			const reservationId = reservationIdFor(unitId, fencingToken);
			const heldRecord = Object.freeze({
				reservationId,
				unitId,
				workerId,
				fencingToken,
				weight,
				status: "held" as const,
				heldAt: nowValue,
				expiresAt: nowValue + ttlMs,
			});
			records.set(reservationId, heldRecord);
			if (current) {
				transition(current, { status: "superseded", supercededBy: reservationId });
			}
			return Object.freeze({
				verdict: "admitted" as const,
				reason: current ? `re-hold superseded ${current.reservationId}` : "admitted",
				hold: heldRecord,
			});
		},

		commit(reservationId, fencingToken, commitOpts) {
			const parsed = parseReservationId(reservationId);
			if (!parsed) {
				throw new ReservationRefusedError(
					"RESERVATION_REFUSED",
					reservationId,
					`malformed reservation id ${reservationId}`,
					reservationId,
				);
			}
			const record = records.get(reservationId);
			if (!record) {
				throw new ReservationRefusedError(
					"RESERVATION_REFUSED",
					parsed.unitId,
					`unknown reservation ${reservationId}: no hold to commit`,
					reservationId,
				);
			}
			const nowValue = at(commitOpts?.now);
			if (record.status === "held" && isExpiredRecord(record, nowValue)) {
				// Expiry transitions belong to sweepExpired/expire only: this
				// refuses without transitioning so the sweep reports it exactly
				// once. Capacity and activeHoldFor already exclude it.
				throw new ReservationRefusedError(
					"RESERVATION_REFUSED",
					parsed.unitId,
					`hold ${reservationId} expired at ${record.expiresAt}; no dispatch without a live hold`,
					reservationId,
				);
			}
			if (fencingToken !== record.fencingToken) {
				throw new ReservationRefusedError(
					"FENCING_STALE",
					parsed.unitId,
					`stale fencing token ${fencingToken} for ${reservationId} (record holds ${record.fencingToken})`,
					reservationId,
				);
			}
			// Fencing is per unit, not per record: a re-hold advances the
			// unit's token, so even a token matching this superseded record is
			// stale for the unit and must never commit.
			const lastToken = lastTokenByUnit.get(parsed.unitId);
			if (lastToken !== undefined && fencingToken < lastToken) {
				throw new ReservationRefusedError(
					"FENCING_STALE",
					parsed.unitId,
					`fenced out: token ${fencingToken} superseded by ${lastToken} for unit ${parsed.unitId}`,
					reservationId,
				);
			}
			if (record.status === "committed") return record; // idempotent replay: no double commit
			if (record.status !== "held") {
				throw new ReservationRefusedError(
					"RESERVATION_REFUSED",
					parsed.unitId,
					`hold ${reservationId} is ${record.status}; only a held reservation commits`,
					reservationId,
				);
			}
			return transition(record, { status: "committed", committedAt: nowValue });
		},

		release(reservationId, releaseOpts) {
			const record = records.get(reservationId);
			if (!record) {
				throw new ReservationRefusedError(
					"RESERVATION_REFUSED",
					reservationId,
					`unknown reservation ${reservationId}: nothing to release`,
					reservationId,
				);
			}
			if (record.status !== "held") return record; // idempotent: terminal records never move
			return transition(record, { status: "released", releasedAt: at(releaseOpts?.now) });
		},

		expire(reservationId, expireOpts) {
			const record = records.get(reservationId);
			if (!record) {
				throw new ReservationRefusedError(
					"RESERVATION_REFUSED",
					reservationId,
					`unknown reservation ${reservationId}: nothing to expire`,
					reservationId,
				);
			}
			return expireRecord(record, at(expireOpts?.now));
		},

		sweepExpired(sweepOpts) {
			const nowValue = at(sweepOpts?.now);
			const expired: ReservationRecord[] = [];
			for (const record of [...records.values()]) {
				if (record.status === "held" && isExpiredRecord(record, nowValue)) {
					expired.push(expireRecord(record, nowValue));
				}
			}
			return Object.freeze(expired);
		},

		activeHoldFor(unitId, holdOpts) {
			const nowValue = at(holdOpts?.now);
			let active: ReservationRecord | undefined;
			for (const record of records.values()) {
				if (
					record.unitId === unitId &&
					record.status === "held" &&
					!isExpiredRecord(record, nowValue) &&
					(active === undefined || record.fencingToken > active.fencingToken)
				) {
					active = record;
				}
			}
			return active;
		},

		get(reservationId) {
			return records.get(reservationId);
		},

		snapshot() {
			return Object.freeze([...records.values()]);
		},

		usedCapacity(capOpts) {
			return usedWeight(at(capOpts?.now));
		},

		availableCapacity(capOpts) {
			return Math.max(0, capacity - usedWeight(at(capOpts?.now)));
		},
	};

	return ledger;
}

/**
 * Gate: refuse typed when `record` is not the unit's live held reservation
 * under its exact fencing token at `now`. The drain protocol calls this
 * before every dispatch; callers wiring their own dispatch must too.
 */
export function assertHoldForDispatch(
	ledger: ReservationLedger,
	record: ReservationRecord,
	opts: { now?: ReservationClock } = {},
): void {
	const active = ledger.activeHoldFor(record.unitId, opts);
	if (!active || active.reservationId !== record.reservationId) {
		throw new ReservationRefusedError(
			"RESERVATION_REFUSED",
			record.unitId,
			`no live hold for unit ${record.unitId}: dispatch without a hold refused`,
			record.reservationId,
		);
	}
	if (active.fencingToken !== record.fencingToken) {
		throw new ReservationRefusedError(
			"FENCING_STALE",
			record.unitId,
			`stale fencing token ${record.fencingToken} (current ${active.fencingToken})`,
			record.reservationId,
		);
	}
}

/** Options for {@link drainWithReservations}. */
export interface ReservationDrainOptions {
	ledger: ReservationLedger;
	/** Hold spec per task; returning null refuses the task without dispatch. */
	holdFor?: (task: PoolTask) => HoldRequest | null;
	/** Pre-held reservation ids by task id (an existing hold the drain commits). */
	holdsByTaskId?: ReadonlyMap<string, string>;
	/** Fallback graph offered at admission; a full ledger defers onto it. */
	fallbackGraph?: FallbackGraph;
	/** Injected clock; defaults to the ledger clock. */
	now?: ReservationClock;
}

/** One reservation-aware drain result: the pool result plus admission proof. */
export interface ReservationDrainResult extends PoolTaskResult {
	admission: AdmissionVerdict;
	fencingToken?: FencingToken;
}

/**
 * Drain `tasks` FIFO over the pool, reservation-first: a unit dispatches
 * only under a live held reservation `admitted` by the ledger. No hold
 * (no spec, rejected admission, expired hold) means the result is `blocked`
 * and `run` is never invoked. On success the hold commits exactly once;
 * on failure or exhaustion the hold is released (idempotent). Expired
 * holds are swept at each commit boundary so capacity freed by TTL is
 * visible to later admission. The round-robin worker and bounded-retry
 * routing are the pool's own ({@link runPoolTaskAsync}).
 */
export async function drainWithReservations(
	pool: WorkerPool,
	tasks: readonly PoolTask[],
	run: PoolAsyncRun,
	opts: ReservationDrainOptions,
): Promise<ReservationDrainResult[]> {
	const { ledger } = opts;
	const available = listAvailableSkills(pool.skillsDir);
	const results: ReservationDrainResult[] = [];
	for (const [index, task] of tasks.entries()) {
		const nowValue = resolveNow(opts.now, undefined);
		ledger.sweepExpired({ now: nowValue });
		const preHeldId = opts.holdsByTaskId?.get(task.id);
		let admission: AdmissionVerdict;
		if (preHeldId) {
			const preHeld = ledger.get(preHeldId);
			admission =
				preHeld && ledger.activeHoldFor(task.id, { now: nowValue })?.reservationId === preHeldId
					? Object.freeze({
							verdict: "admitted" as const,
							reason: `pre-held ${preHeldId}`,
							hold: preHeld,
						})
					: Object.freeze({
							verdict: "rejected" as const,
							reason: `pre-held ${preHeldId} is not a live hold for unit ${task.id}`,
						});
		} else {
			const spec = opts.holdFor?.(task) ?? null;
			admission = spec
				? ledger.hold(spec, { now: nowValue, fallbackGraph: opts.fallbackGraph })
				: Object.freeze({
						verdict: "rejected" as const,
						reason: `no hold requested for unit ${task.id}: no dispatch without a hold`,
					});
		}
		if (admission.verdict !== "admitted" || !admission.hold) {
			results.push({
				taskId: task.id,
				workerId: -1,
				status: "blocked" as const,
				attempts: 0,
				admission,
			});
			continue;
		}
		const hold = admission.hold;
		assertHoldForDispatch(ledger, hold, { now: nowValue });
		const result = await runPoolTaskAsync(
			pool,
			task,
			pool.workers[index % pool.workers.length],
			run,
			available,
		);
		if (result.status === "running") {
			ledger.commit(hold.reservationId, hold.fencingToken, { now: nowValue });
		} else {
			ledger.release(hold.reservationId, { now: nowValue });
		}
		results.push({ ...result, admission, fencingToken: hold.fencingToken });
	}
	return results;
}

/**
 * Commit one step through the ledger gate: `hold` must be the unit's live
 * held reservation under its exact fencing token at `now`, or this refuses
 * typed ({@link ReservationRefusedError}) and the step never commits. The
 * underlying commit is {@link commitStep}'s (gapless sequences, idempotent
 * replay); this wrapper only adds the reservation proof. The caller commits
 * the ledger hold itself once the step lands.
 */
export function commitStepWithReservation(
	store: StepStore,
	input: StepCommitInput,
	ledger: ReservationLedger,
	hold: ReservationRecord,
	opts: { now?: ReservationClock } = {},
): { store: StepStore; entry: StepCommitEntry } {
	assertHoldForDispatch(ledger, hold, opts);
	return commitStep(store, input);
}

/** Reservation-aware resume action for one unit. */
export type ResumeAction = "replay-committed" | "resume-with-hold" | "rehold-required";

/** Resume plan for one unit: replay committed work, keep a live hold, or re-hold. */
export interface ResumePlan {
	unitId: string;
	action: ResumeAction;
	nextSeq: number;
	reservationId?: string;
	fencingToken?: FencingToken;
}

/**
 * Plan reservation-aware resume from the step store: a unit with committed
 * steps replays from its last committed sequence (no new hold needed:
 * replaying its commit is a step-store no-op); a unit with a live hold
 * resumes under its existing fencing token; any other unit needs a fresh
 * hold, which bumps its fencing token so a stale pre-crash commit can
 * never land after recovery.
 */
export function planResume(
	store: StepStore,
	ledger: ReservationLedger,
	unitIds: readonly string[],
	opts: { now?: ReservationClock } = {},
): readonly ResumePlan[] {
	const plans: ResumePlan[] = [];
	for (const unitId of unitIds) {
		const nextSeq = lastCommittedSeq(store, unitId) + 1;
		const active = ledger.activeHoldFor(unitId, opts);
		if (active) {
			plans.push(
				Object.freeze({
					unitId,
					action: "resume-with-hold" as const,
					nextSeq,
					reservationId: active.reservationId,
					fencingToken: active.fencingToken,
				}),
			);
		} else if (nextSeq > 1) {
			plans.push(Object.freeze({ unitId, action: "replay-committed" as const, nextSeq }));
		} else {
			plans.push(Object.freeze({ unitId, action: "rehold-required" as const, nextSeq }));
		}
	}
	return Object.freeze(plans);
}

/** Options for {@link resumeHolds}: the hold spec re-holds are admitted with. */
export interface ResumeHoldOptions {
	workerId: string;
	weight?: number;
	ttlMs?: number;
	now?: ReservationClock;
	fallbackGraph?: FallbackGraph;
}

/** One re-held unit from {@link resumeHolds}, with its fresh fencing token. */
export interface ResumedHold {
	unitId: string;
	reservationId: string;
	fencingToken: FencingToken;
	admission: AdmissionVerdict;
}

/**
 * Execute a resume plan (from {@link planResume}): units needing a fresh
 * hold re-hold against the ledger, bumping their fencing token; units that
 * replay or resume-with-hold pass through unchanged. Returns one entry per
 * unit, in order. An expired pre-crash hold keeps its old token and can no
 * longer commit: its successor fences it out.
 */
export function resumeHolds(
	ledger: ReservationLedger,
	plans: readonly ResumePlan[],
	opts: ResumeHoldOptions,
): readonly ResumedHold[] {
	const out: ResumedHold[] = [];
	for (const plan of plans) {
		if (plan.action !== "rehold-required") {
			out.push(
				Object.freeze({
					unitId: plan.unitId,
					reservationId:
						plan.reservationId ?? reservationIdFor(plan.unitId, plan.fencingToken ?? 0),
					fencingToken: plan.fencingToken ?? 0,
					admission: Object.freeze({
						verdict:
							plan.action === "resume-with-hold" ? ("admitted" as const) : ("deferred" as const),
						reason: `resume: ${plan.action} needs no new hold`,
					}),
				}),
			);
			continue;
		}
		const admission = ledger.hold(
			{ unitId: plan.unitId, workerId: opts.workerId, weight: opts.weight, ttlMs: opts.ttlMs },
			{ now: opts.now, fallbackGraph: opts.fallbackGraph },
		);
		out.push(
			Object.freeze({
				unitId: plan.unitId,
				reservationId: admission.hold?.reservationId ?? reservationIdFor(plan.unitId, 0),
				fencingToken: admission.hold?.fencingToken ?? 0,
				admission,
			}),
		);
	}
	return Object.freeze(out);
}
