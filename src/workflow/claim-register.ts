// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Automatic claim registers (Ultrathink 40 feature 26). Pure: no
 * I/O, deterministic.
 *
 * Every programme closes with a machine-generated register of the
 * claims it made and the evidence each one stands on — the
 * closeout's claims, extracted into a register in the VEYRA
 * format: one row per claim, an id, the evidence references, and a
 * verdict computed from the evidence, never asserted by the
 * claimant. A claim whose evidence does not resolve is UNBACKED,
 * however confidently it was made; a claim contradicted by its
 * own evidence is REFUTED. The register is generated at close —
 * it is the programme's final word about itself, and it is
 * arithmetic, not narrative.
 */

export interface Claim {
	/** The claim as the programme made it. */
	text: string;
	/** Evidence references (PR urls, file paths, receipt ids) the claim stands on. */
	evidence: string[];
	/** What the cited evidence actually shows, when a checker recorded it. */
	evidenceOutcome?: "supports" | "contradicts" | "unresolved";
}

export interface RegisterRow {
	/** Stable row id: CLM-001, CLM-002, ... in claim order. */
	id: string;
	claim: string;
	evidence: string[];
	verdict: "backed" | "unbacked" | "refuted";
	basis: string;
}

export interface ClaimRegister {
	programme: string;
	rows: RegisterRow[];
	backed: number;
	unbacked: number;
	refuted: number;
	/** The close is clean only when every claim is backed. */
	clean: boolean;
	summary: string;
}

/** Generate the claim register for a closing programme. */
export function buildClaimRegister(programme: string, claims: readonly Claim[]): ClaimRegister {
	const rows: RegisterRow[] = claims.map((claim, index) => {
		const id = `CLM-${String(index + 1).padStart(3, "0")}`;
		if (claim.evidenceOutcome === "contradicts") {
			return {
				id,
				claim: claim.text,
				evidence: claim.evidence,
				verdict: "refuted" as const,
				basis: "the cited evidence contradicts the claim",
			};
		}
		if (claim.evidenceOutcome !== "supports") {
			// Cited is not checked: evidence whose outcome nobody
			// recorded does not back a claim — it merely decorates it.
			return {
				id,
				claim: claim.text,
				evidence: claim.evidence,
				verdict: "unbacked" as const,
				basis:
					claim.evidence.length === 0
						? "no evidence cited — a claim without evidence is a hope"
						: claim.evidenceOutcome === "unresolved"
							? "the cited evidence does not resolve"
							: "evidence cited but its outcome was never recorded — cited is not checked",
			};
		}
		return {
			id,
			claim: claim.text,
			evidence: claim.evidence,
			verdict: "backed" as const,
			basis: `${claim.evidence.length} evidence reference(s), recorded as supporting`,
		};
	});
	const backed = rows.filter((r) => r.verdict === "backed").length;
	const unbacked = rows.filter((r) => r.verdict === "unbacked").length;
	const refuted = rows.filter((r) => r.verdict === "refuted").length;
	return {
		programme,
		rows,
		backed,
		unbacked,
		refuted,
		clean: unbacked === 0 && refuted === 0,
		summary: `${programme} claim register: ${backed} backed, ${unbacked} unbacked, ${refuted} refuted of ${rows.length} claim(s)`,
	};
}
