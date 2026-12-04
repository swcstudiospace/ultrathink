// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Startup timing instrument + warm-start capsule validation (E7): the
 * pure pieces of the startup budget.
 *
 * Timing: {@link StartupClock} records the five startup boundaries ,
 * command, uplift-complete, fleet-resolved, host-live, first-dispatch ,
 * as `{ phase, atMs }` entries against an injected `now()`, so tests
 * drive it with a fake clock and production with `Date.now`. A
 * non-monotonic clock never yields a negative or out-of-order entry:
 * a backwards reading is clamped to the previous entry's timestamp.
 * {@link budgetCheck} is pure arithmetic over the entries: total span
 * from the first boundary to the last, and the slowest single boundary
 * interval, against a caller-supplied budget.
 *
 * Capsule: a warm-start capsule carries a run id plus an opaque payload
 * sealed by a sha256 digest over the canonical JSON of both.
 * {@link validateCapsule} revalidates the digest against the expected
 * run id; any tampering (digest mismatch, wrong run, malformed shape)
 * refuses typed as {@link TamperError}, and {@link resolveCapsule}
 * turns that refusal into the cold-resolution fallback: a fresh cold
 * start for the expected run, never a warm resume off untrusted data.
 * Pure: no I/O, no clocks inside validation.
 */
import { createHash } from "node:crypto";
import { isRecord } from "../shared.ts";

/** The five startup boundaries, in order. */
export type StartupPhase =
	| "command"
	| "uplift-complete"
	| "fleet-resolved"
	| "host-live"
	| "first-dispatch";

/** The boundaries in recording order. */
export const STARTUP_PHASES: readonly StartupPhase[] = [
	"command",
	"uplift-complete",
	"fleet-resolved",
	"host-live",
	"first-dispatch",
];

/** One recorded boundary: which phase, and when the injected clock read it. */
export interface StartupEntry {
	phase: StartupPhase;
	atMs: number;
}

/**
 * Records startup boundary entries against an injected clock. `record`
 * returns the stored entry; re-recording a phase appends another entry
 * (a restart boundary is also information). Entries are never reordered.
 */
export interface StartupClock {
	/** Record one boundary now; returns the stored entry. */
	record(phase: StartupPhase): StartupEntry;
	/** The recorded entries, in recording order. */
	entries(): readonly StartupEntry[];
	/** Drop every recorded entry. */
	clear(): void;
}

/**
 * Builds a startup clock over `now`. A first boundary at timestamp T
 * anchors the span; any later reading earlier than the previous entry
 * is clamped up to it, keeping intervals non-negative.
 */
export function createStartupClock(now: () => number): StartupClock {
	const recorded: StartupEntry[] = [];
	return {
		record(phase: StartupPhase): StartupEntry {
			const atMs = Math.max(now(), recorded[recorded.length - 1]?.atMs ?? Number.NEGATIVE_INFINITY);
			const entry: StartupEntry = { phase, atMs };
			recorded.push(entry);
			return entry;
		},
		entries(): readonly StartupEntry[] {
			return [...recorded];
		},
		clear(): void {
			recorded.length = 0;
		},
	};
}

/** The slowest single boundary interval: the phase it ended at, and its duration. */
interface SlowestBoundary {
	phase: StartupPhase;
	durationMs: number;
}

/** Pure budget verdict over recorded entries. */
export interface StartupBudgetResult {
	/** True when the entries span fits the budget (and at least one entry exists). */
	ok: boolean;
	/** Last boundary minus first boundary, clamped at zero; 0 with fewer than two entries. */
	totalMs: number;
	/** The longest single interval, or null with fewer than two entries. */
	slowest: SlowestBoundary | null;
}

/**
 * Pure budget arithmetic: `{ ok, totalMs, slowest }` for `entries`
 * against `budgetMs`. Each interval runs from one boundary to the next
 * and is attributed to the phase it ends at; a backwards pair measures
 * zero. `budgetMs` must be a non-negative finite number.
 */
export function budgetCheck(
	entries: readonly StartupEntry[],
	budgetMs: number,
): StartupBudgetResult {
	if (!Number.isFinite(budgetMs) || budgetMs < 0) {
		throw new RangeError(`budgetCheck requires a non-negative finite budget, got ${budgetMs}`);
	}
	const totalMs =
		entries.length < 2 ? 0 : Math.max(0, entries[entries.length - 1]!.atMs - entries[0]!.atMs);
	let slowest: SlowestBoundary | null = null;
	for (let index = 1; index < entries.length; index++) {
		const durationMs = Math.max(0, entries[index]!.atMs - entries[index - 1]!.atMs);
		if (slowest === null || durationMs > slowest.durationMs) {
			slowest = { phase: entries[index]!.phase, durationMs };
		}
	}
	return { ok: entries.length > 0 && totalMs <= budgetMs, totalMs, slowest };
}

/**
 * Canonical JSON: object keys sorted lexicographically (recursively),
 * `undefined` members omitted, arrays in order. The single
 * serialization the capsule digest is computed over, so key insertion
 * order never changes a digest.
 */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entry]) => entry !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

/** sha256 hex over the canonical JSON of `{ runId, payload }`. */
function capsuleDigest(runId: string, payload: unknown): string {
	return createHash("sha256").update(canonicalJson({ runId, payload })).digest("hex");
}

/**
 * A warm-start capsule: the run it belongs to, an opaque payload, and the
 * digest sealing both. The digest is a sha256 over the canonical JSON of
 * `{ runId, payload }`.
 */
export interface StartupCapsule {
	runId: string;
	payload: unknown;
	digest: string;
}

/** Reason codes for a refused capsule. */
export type TamperReason = "malformed" | "run-id-mismatch" | "digest-mismatch";

/** Typed refusal for a tampered or foreign capsule (never thrown; returned as a value). */
export class TamperError extends Error {
	readonly code = "E-CAPSULE-TAMPER" as const;
	readonly reason: TamperReason;
	/** The run id the capsule claims, or the expected one when it claims none. */
	readonly runId: string;
	constructor(reason: TamperReason, runId: string, detail?: string) {
		super(
			`E-CAPSULE-TAMPER (${reason}): capsule for run ${JSON.stringify(runId)} refused${detail ? `: ${detail}` : ""}`,
		);
		this.name = "TamperError";
		this.reason = reason;
		this.runId = runId;
	}
}

/** Result of {@link validateCapsule}: the capsule, or the typed tamper refusal. */
export type CapsuleValidationResult =
	| { ok: true; capsule: StartupCapsule }
	| { ok: false; error: TamperError };

/** Seals a payload for one run into a warm-start capsule. */
export function createCapsule(runId: string, payload: unknown): StartupCapsule {
	return { runId, payload, digest: capsuleDigest(runId, payload) };
}

/**
 * Revalidates a capsule against the run it must belong to: shape,
 * run-id match, and digest. Any discrepancy refuses typed as
 * {@link TamperError}; never throws.
 */
export function validateCapsule(value: unknown, expectedRunId: string): CapsuleValidationResult {
	if (
		!isRecord(value) ||
		typeof value.runId !== "string" ||
		typeof value.digest !== "string" ||
		!("payload" in value)
	) {
		return {
			ok: false,
			error: new TamperError(
				"malformed",
				expectedRunId,
				"capsule must carry runId, payload, and digest",
			),
		};
	}
	const capsule = value as unknown as StartupCapsule;
	if (capsule.runId !== expectedRunId) {
		return { ok: false, error: new TamperError("run-id-mismatch", capsule.runId) };
	}
	if (capsule.digest !== capsuleDigest(capsule.runId, capsule.payload)) {
		return { ok: false, error: new TamperError("digest-mismatch", capsule.runId) };
	}
	return { ok: true, capsule };
}

/**
 * How a capsule resolves: warm on a validated capsule, cold otherwise.
 * The cold arm names the expected run to start cold and carries the
 * tamper refusal that forced it.
 */
export type CapsuleResolution =
	| { mode: "warm"; capsule: StartupCapsule }
	| { mode: "cold"; runId: string; error: TamperError };

/**
 * Resolves a capsule for one run: a valid capsule warms the start; a
 * tampered, foreign, or malformed one falls back to a cold start for
 * the expected run, carrying the refusal. Pure; never throws.
 */
export function resolveCapsule(value: unknown, expectedRunId: string): CapsuleResolution {
	const result = validateCapsule(value, expectedRunId);
	return result.ok
		? { mode: "warm", capsule: result.capsule }
		: { mode: "cold", runId: expectedRunId, error: result.error };
}
