// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Planning-loop chaos drills (Ultrathink 40 feature 29). Pure: no
 * I/O, deterministic.
 *
 * Recovery is proven, not hoped: the drill kit injects the three
 * failures the planning loop actually meets — a KILLED DRIVER
 * (its lease heartbeat stops), a STALE BUNDLE (the artefacts a
 * resumed session is handed predate the state they claim to
 * describe), and CONFLICTING ANSWERS (two answers on record for
 * one question) — and grades the loop's recorded state against
 * what recovery requires:
 *
 *   - killed driver: the lease must have EXPIRED and the work
 *     been reproposed or resumed by a named successor — a lease
 *     that never expires is a driver that can never die, on paper;
 *   - stale bundle: the bundle's version must be BEHIND the
 *     ledger's, and the resume must have been refused or the
 *     bundle refreshed — resuming from stale state silently is
 *     the failure, detecting it is the recovery;
 *   - conflicting answers: exactly one answer may be APPLIED;
 *     the other must be recorded as superseded. Two applied
 *     answers is the failure, whichever was right.
 *
 * The drills grade recorded state (supplied by the caller from
 * the loop's own records); they inject nothing into a live loop.
 * A drill the loop has never faced is UNTESTED, never passed.
 */

export type DrillKind = "killed-driver" | "stale-bundle" | "conflicting-answers";

export interface DrillObservation {
	kind: DrillKind;
	/** Killed driver: the dead driver's lease expired (its heartbeat stopped past the SLA). */
	leaseExpired?: boolean;
	/** Killed driver: a named successor resumed or the work was reproposed. */
	successorNamed?: boolean;
	/** Stale bundle: the bundle version behind the ledger version. */
	bundleBehindLedger?: boolean;
	/** Stale bundle: the resume was refused or the bundle refreshed before use. */
	staleRefusedOrRefreshed?: boolean;
	/** Conflicting answers: how many answers are marked applied. */
	answersApplied?: number;
	/** Conflicting answers: the losing answer is recorded as superseded. */
	loserSuperseded?: boolean;
}

export interface DrillResult {
	kind: DrillKind;
	verdict: "recovered" | "not-recovered" | "untested";
	basis: string;
}

export function gradeDrill(observation: DrillObservation): DrillResult {
	switch (observation.kind) {
		case "killed-driver": {
			if (observation.leaseExpired === undefined || observation.successorNamed === undefined) {
				return {
					kind: observation.kind,
					verdict: "untested",
					basis: "the drill has no complete observation on record",
				};
			}
			return observation.leaseExpired && observation.successorNamed
				? {
						kind: observation.kind,
						verdict: "recovered",
						basis:
							"the lease expired and a named successor took the work — the driver died and the loop did not",
					}
				: {
						kind: observation.kind,
						verdict: "not-recovered",
						basis: `leaseExpired=${observation.leaseExpired}, successorNamed=${observation.successorNamed} — both are required`,
					};
		}
		case "stale-bundle": {
			if (
				observation.bundleBehindLedger === undefined ||
				observation.staleRefusedOrRefreshed === undefined
			) {
				return {
					kind: observation.kind,
					verdict: "untested",
					basis: "the drill has no complete observation on record",
				};
			}
			if (!observation.bundleBehindLedger) {
				return {
					kind: observation.kind,
					verdict: "untested",
					basis: "the bundle was not actually stale — the drill did not happen",
				};
			}
			return observation.staleRefusedOrRefreshed
				? {
						kind: observation.kind,
						verdict: "recovered",
						basis: "the stale bundle was detected and refused or refreshed before use",
					}
				: {
						kind: observation.kind,
						verdict: "not-recovered",
						basis:
							"a bundle behind the ledger was used without refusal or refresh — the resume ran on stale state",
					};
		}
		case "conflicting-answers": {
			if (observation.answersApplied === undefined || observation.loserSuperseded === undefined) {
				return {
					kind: observation.kind,
					verdict: "untested",
					basis: "the drill has no complete observation on record",
				};
			}
			return observation.answersApplied === 1 && observation.loserSuperseded
				? {
						kind: observation.kind,
						verdict: "recovered",
						basis: "exactly one answer applied; the other recorded as superseded",
					}
				: {
						kind: observation.kind,
						verdict: "not-recovered",
						basis: `answersApplied=${observation.answersApplied}, loserSuperseded=${observation.loserSuperseded} — exactly one applied answer and a superseded loser are required`,
					};
		}
	}
}

/** Grade the full drill set; the loop is drill-proven only when every drill recovered. */
export function gradeDrills(observations: readonly DrillObservation[]): {
	results: DrillResult[];
	proven: boolean;
} {
	const results = observations.map(gradeDrill);
	return { results, proven: results.length > 0 && results.every((r) => r.verdict === "recovered") };
}
