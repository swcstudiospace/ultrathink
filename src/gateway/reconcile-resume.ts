// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Resume reconciliation (U3 loop-aware resume). Compares the fabric's
 * projection of a graph (`graph_health`: a sequence plus a drift flag) with
 * the local FSM record's sequence. Pure: callers fetch the health through
 * `fetchGraphHealth`, print {@link formatReconciliationLine}, and tee drift
 * back as an event; a repeated drift on the same graph (caller-supplied count
 * at or above 2) raises an HTIL item instead of a silent proceed. The local
 * record governs: reconciliation never writes it.
 */
import type { HealthProjection } from "./loop-recall.ts";

export interface LocalSeq {
	seq: number;
}

type ReconcileVerdict = "agree" | "drift" | "fabric-absent";

export interface ReconcileResult {
	verdict: ReconcileVerdict;
	localSeq: number;
	fabricSeq?: number;
	/** The drift should be teed back as an event. Only true on `drift`. */
	teeEvent: boolean;
	/** This is a repeated drift on the same graph: raise an HTIL item. */
	htilRepeat: boolean;
	driftCount: number;
}

/** Drift count at which a repeated drift raises an HTIL item rather than proceeding silently. */
const HTIL_DRIFT_REPEAT = 2;
/**
 * Reconciles the local FSM sequence with the fabric projection. `driftCount`
 * is how many times drift on this graph has already been seen (caller-held).
 */
export function reconcileResume(
	local: LocalSeq,
	remote: HealthProjection | "absent",
	driftCount = 0,
): ReconcileResult {
	const localSeq = Math.max(0, Math.floor(local.seq));
	if (remote === "absent")
		return { verdict: "fabric-absent", localSeq, teeEvent: false, htilRepeat: false, driftCount };
	const drift = remote.drift || remote.seq !== localSeq;
	if (!drift)
		return {
			verdict: "agree",
			localSeq,
			fabricSeq: remote.seq,
			teeEvent: false,
			htilRepeat: false,
			driftCount,
		};
	return {
		verdict: "drift",
		localSeq,
		fabricSeq: remote.seq,
		teeEvent: true,
		htilRepeat: driftCount >= HTIL_DRIFT_REPEAT,
		driftCount: driftCount + 1,
	};
}

/** The one-line resume report for a reconciliation result, with both seqs on drift. */
export function formatReconciliationLine(result: ReconcileResult, graphId?: string): string {
	const named = graphId ? ` for graph ${graphId}` : "";
	switch (result.verdict) {
		case "agree":
			return `Resume reconciliation${named}: agree (local seq ${result.localSeq} = fabric seq ${result.fabricSeq}).`;
		case "fabric-absent":
			return `Resume reconciliation${named}: fabric absent/unreachable — proceeding on the local record (seq ${result.localSeq}), as before.`;
		case "drift": {
			const htil = result.htilRepeat
				? ` Repeated drift (${result.driftCount}×) — HTIL item raised.`
				: "";
			return `Resume reconciliation${named}: DRIFT (local seq ${result.localSeq} vs fabric seq ${result.fabricSeq}). Local record governs; drift teed as an event.${htil}`;
		}
	}
}
