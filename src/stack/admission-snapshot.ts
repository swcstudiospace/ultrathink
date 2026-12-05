// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The AdmissionSnapshot: one versioned, content-hashed compilation of a single read-only Realm probe.
 *
 * The compiler is pure and never throws: it normalizes a {@link RealmProbe} into the fixed field set below,
 * computes a freshness window from an explicit `nowMs` (never the wall clock it cannot see), and quarantines
 * unknown fields — they are named in `quarantine.fields` and never copied, so a peer that starts sending new
 * fields (schema drift) cannot smuggle values into a plan decision. Nothing here writes to Realm, requests
 * admission, or remediates anything: the snapshot only ADVISES local constraint compilation.
 */

import { fingerprintOf, isRecord } from "../shared.ts";
import type { RealmProbe } from "./realm.ts";

/** The snapshot format version. Bump only when the normalized field set changes shape. */
export const ADMISSION_SNAPSHOT_VERSION = 1;

/** How long a snapshot counts as fresh after it was captured. Stale data never silently counts as fresh. */
export const ADMISSION_SNAPSHOT_TTL_MS = 30_000;

/** How long past the fresh window a snapshot is `stale` (still describes the past, never admissible) before `expired`. */
export const ADMISSION_SNAPSHOT_STALE_GRACE_MS = 60_000;

/** The only top-level fields the compiler reads from a raw probe-shaped value; anything else is quarantined. */
const KNOWN_FIELDS = ["kind", "state", "mode", "via", "why"] as const;

/** Normalized admission facts; every field is a scalar copied from the probe, nothing else survives. */
export interface AdmissionSnapshotFacts {
	/** What the probe concluded, in the probe's own vocabulary. */
	kind: "absent" | "unknown" | "daemon-down" | "present";
	/** The daemon state when present. */
	state?: "unbound" | "connecting" | "active" | "degraded" | "error" | "stopping";
	/** The daemon mode when present. */
	mode?: "advisory" | "fail-closed";
	/** The seam the probe answered through when present. */
	via?: "socket" | "cli";
	/** Why the probe could not answer, when unknown. */
	why?: "timeout" | "schema" | "io" | "disabled" | "untrusted-socket";
}

export interface AdmissionSnapshot {
	version: typeof ADMISSION_SNAPSHOT_VERSION;
	facts: AdmissionSnapshotFacts;
	/** Epoch ms the facts were captured (the probe's `probedAt`, else the caller's `nowMs`). */
	capturedAt: number;
	/** Epoch ms after which the snapshot is no longer fresh. */
	expiresAt: number;
	/** Unknown-field quarantine: names only, values dropped, always sorted and deduplicated. */
	quarantine: { fields: string[]; reason: string | null };
	/** SHA-256 hex of the canonical JSON of `{version, facts, capturedAt, expiresAt, quarantine.fields}`. */
	contentHash: string;
}

/** Freshness of a snapshot at `nowMs`: `missing` (nothing to admit from), `fresh`, `stale` or `expired`. */
export type AdmissionFreshness = "missing" | "fresh" | "stale" | "expired";

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function contentHashOf(
	version: number,
	facts: AdmissionSnapshotFacts,
	capturedAt: number,
	expiresAt: number,
	quarantinedFields: string[],
): string {
	return fingerprintOf(
		canonicalJson({
			version,
			facts,
			capturedAt,
			expiresAt,
			quarantine: { fields: quarantinedFields },
		}),
	);
}

function quarantineOf(
	probe: RealmProbe,
	raw: Record<string, unknown> | undefined,
): { fields: string[]; reason: string | null } {
	const fields = new Set<string>();
	if (raw !== undefined) {
		for (const key of Object.keys(raw)) {
			if (!(KNOWN_FIELDS as readonly string[]).includes(key)) fields.add(key);
		}
	}
	const drift = probe.kind === "unknown" && probe.why === "schema";
	return {
		fields: [...fields].sort(),
		reason: drift
			? "schema-drift: Realm returned an unexpected reply; unknown fields quarantined, never used"
			: fields.size > 0
				? "unknown-fields: fields outside the snapshot vocabulary quarantined, never used"
				: null,
	};
}

function factsOf(probe: RealmProbe): AdmissionSnapshotFacts {
	switch (probe.kind) {
		case "present":
			return {
				kind: "present",
				state: probe.state,
				mode: probe.mode,
				via: probe.via,
			};
		case "unknown":
			return { kind: "unknown", why: probe.why };
		case "daemon-down":
			return { kind: "daemon-down" };
		case "absent":
			return { kind: "absent" };
	}
}

/**
 * Compiles one read-only probe into a versioned AdmissionSnapshot. `nowMs` is the caller's clock (required, so
 * tests are deterministic); `raw` is the unvalidated probe-shaped value when the caller still has it, used only
 * to NAME unknown fields for quarantine — its values are never copied. Never throws.
 */
export function compileAdmissionSnapshot(
	probe: RealmProbe,
	opts: { nowMs: number; raw?: unknown },
): AdmissionSnapshot {
	try {
		const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : 0;
		const facts = factsOf(probe);
		const capturedAt =
			probe.kind === "present" && Number.isFinite(Date.parse(probe.probedAt))
				? Date.parse(probe.probedAt)
				: nowMs;
		const expiresAt = capturedAt + ADMISSION_SNAPSHOT_TTL_MS;
		const quarantine = quarantineOf(probe, isRecord(opts.raw) ? opts.raw : undefined);
		return {
			version: ADMISSION_SNAPSHOT_VERSION,
			facts,
			capturedAt,
			expiresAt,
			quarantine,
			contentHash: contentHashOf(
				ADMISSION_SNAPSHOT_VERSION,
				facts,
				capturedAt,
				expiresAt,
				quarantine.fields,
			),
		};
	} catch {
		const capturedAt = Number.isFinite(opts?.nowMs) ? opts.nowMs : 0;
		const quarantine = { fields: [], reason: "compile-failed: probe could not be normalized" };
		return {
			version: ADMISSION_SNAPSHOT_VERSION,
			facts: { kind: "unknown" },
			capturedAt,
			expiresAt: capturedAt + ADMISSION_SNAPSHOT_TTL_MS,
			quarantine,
			contentHash: contentHashOf(
				ADMISSION_SNAPSHOT_VERSION,
				{ kind: "unknown" },
				capturedAt,
				capturedAt + ADMISSION_SNAPSHOT_TTL_MS,
				[],
			),
		};
	}
}

/** Freshness of `snapshot` at `nowMs`. `missing` when the snapshot carries no admission data. */
export function freshnessOf(snapshot: AdmissionSnapshot, nowMs: number): AdmissionFreshness {
	if (snapshot.facts.kind === "absent") return "missing";
	if (snapshot.facts.kind === "unknown" && snapshot.facts.why === "disabled") return "missing";
	const at = Number.isFinite(nowMs) ? nowMs : 0;
	if (at <= snapshot.expiresAt) return "fresh";
	if (at <= snapshot.expiresAt + ADMISSION_SNAPSHOT_STALE_GRACE_MS) return "stale";
	return "expired";
}

/** True only for a `fresh` snapshot: stale, expired and missing data never count as fresh. */
export function isFresh(snapshot: AdmissionSnapshot, nowMs: number): boolean {
	return freshnessOf(snapshot, nowMs) === "fresh";
}

/** True when the snapshot's content hash matches its canonical content (untampered since compilation). */
export function verifyAdmissionSnapshot(snapshot: AdmissionSnapshot): boolean {
	try {
		return (
			snapshot.version === ADMISSION_SNAPSHOT_VERSION &&
			snapshot.contentHash ===
				contentHashOf(
					snapshot.version,
					snapshot.facts,
					snapshot.capturedAt,
					snapshot.expiresAt,
					snapshot.quarantine.fields,
				)
		);
	} catch {
		return false;
	}
}
