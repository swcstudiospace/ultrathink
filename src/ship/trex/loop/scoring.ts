// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * TREX loop findings as a scored category (Wave 3 W3a, SPE-47756).
 *
 * TREX findings live in scoring data structures as a DISTINCT category
 * (`category: "trex"`) present additively alongside the incumbent
 * findings. In advisory mode - the shipped Wave 3 posture - every TREX
 * finding carries `advisory: true` and contributes exactly 0 to the
 * gate. The gate capability exists in config (`mode: "gate"`): only
 * there do unresolved TREX errors count, one point each, and even then
 * only through this function - the loop never writes to the driver's
 * ledger itself.
 */
import type { TrexLoopMode } from "./config.ts";
import type { TrexError } from "./errors.ts";

/** One TREX finding in scoring shape. */
export interface TrexScoredFinding {
	category: "trex";
	advisory: boolean;
	/** The stable TREX error ID (errors.ts). */
	id: string;
	file: string;
	signature: string;
	/** False for environment gaps: an ENV_GAP is labelled, never scored - it does not even enter this list. */
	scored: true;
}

export function toScoredFindings(
	errors: readonly TrexError[],
	mode: TrexLoopMode,
): TrexScoredFinding[] {
	return errors.map((error) => ({
		category: "trex" as const,
		advisory: mode === "advisory",
		id: error.id,
		file: error.file,
		signature: error.signature,
		scored: true as const,
	}));
}

/**
 * The gate contribution of a set of TREX findings. Advisory mode: 0,
 * always - this is the non-gating invariant the tests assert. Gate
 * mode (config capability only, not the Wave 3 default): one point per
 * unresolved finding.
 */
export function trexGateContribution(
	findings: readonly TrexScoredFinding[],
	mode: TrexLoopMode,
): number {
	if (mode === "advisory") return 0;
	return findings.length;
}
