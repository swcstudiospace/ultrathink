// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Recall provenance: one entry per adapter per recall round (source, state, items), plus the doctor findings for dead
 * adapters. This is what removes silent failure: an adapter that errors, times out or is circuit-broken no longer
 * contributes an invisible empty result; it contributes an explicit entry, and doctor lists it with its last-success
 * age. Pure: no clock on its own (the caller supplies `nowMs`), no filesystem, no adapter calls.
 */

type ProvenanceState = "ok" | "error" | "timeout" | "circuit-broken";

export interface RecallProvenanceEntry {
	source: string;
	state: ProvenanceState;
	/** How many items the adapter contributed to the round (0 when it did not succeed). */
	items: number;
}

/** One adapter's raw outcome for a round, before it becomes a provenance entry. */
export interface AdapterOutcome {
	source: string;
	state: ProvenanceState;
	items: number;
}

/**
 * Build the provenance entries for one round from the adapters' outcomes. Copies the outcomes into fresh entry
 * objects (never aliases them), in the order given.
 */
export function buildProvenance(outcomes: readonly AdapterOutcome[]): RecallProvenanceEntry[] {
	return outcomes.map((outcome) => ({
		source: outcome.source,
		state: outcome.state,
		items: Math.max(0, Math.floor(outcome.items)),
	}));
}

/** Human age of a last-success timestamp: "5m", "3h", "2d", or "unknown" when the adapter never succeeded. */
export function formatAge(nowMs: number, lastSuccessMs: number | undefined): string {
	if (lastSuccessMs === undefined) return "unknown";
	const ageMs = Math.max(0, nowMs - lastSuccessMs);
	if (ageMs < 60_000) return "just now";
	const minutes = Math.floor(ageMs / 60_000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

/**
 * Doctor findings for the dead adapters in `provenance`: one line per adapter whose state is not `ok`, naming the
 * state and the age of its last success. `lastSuccessMs` maps source to the epoch-ms of its last successful round
 * (absent = never succeeded). `nowMs` defaults to the wall clock; pass it for deterministic output.
 */
export function deadAdapterFindings(
	provenance: readonly RecallProvenanceEntry[],
	lastSuccessMs: Readonly<Record<string, number>>,
	nowMs: number = Date.now(),
): string[] {
	return provenance
		.filter((entry) => entry.state !== "ok")
		.map(
			(entry) =>
				`recall adapter "${entry.source}" is ${entry.state}: last success ${formatAge(nowMs, lastSuccessMs[entry.source])} ago`,
		);
}
