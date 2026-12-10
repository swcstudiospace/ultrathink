// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Calibration harness runner (Greptile-Parity Phase 2, SPE-46285):
 * evaluates the calibration cases against the findings model + driver
 * scoring and prints one line per case. Offline and deterministic - no
 * network, no model call. Exit 1 when any case fails.
 *
 * With `--certificate` (Phase 7, SPE-46311) it prints the canonical
 * calibration certificate JSON instead of the summary: per-suite counts,
 * replay coverage stated exactly (recorded outcomes, NOT live re-reviews),
 * and ledger-gate eligibility. `--ledger <path>` loads the JSONL review
 * ledger the certificate scores; without it the ledger is empty and the
 * gate stage reports not-eligible with 0 samples. A certificate only
 * certifies a full run, so `--suite` with `--certificate` exits 1.
 * Exit follows the certificate: 0 when certified, 1 when not.
 *
 * Usage: bun scripts/run-calibration.ts [--suite seeded|known-clean|greptile-replay|security]
 *        bun scripts/run-calibration.ts --certificate [--ledger <path>]
 */
import { readFileSync } from "node:fs";
import { readLedger, type CalibrationRecord } from "../src/review/calibration.ts";
import {
	buildCalibrationCertificate,
	canonicalCalibrationCertificate,
} from "../src/ship/calibration/certificate.ts";
import { runCalibration, summariseCalibration } from "../src/ship/calibration/harness.ts";
import type { CalibrationSuite } from "../src/ship/calibration/cases.ts";

const SUITES: readonly CalibrationSuite[] = [
	"seeded",
	"known-clean",
	"greptile-replay",
	"security",
];

export function main(argv: string[]): number {
	let suite: CalibrationSuite | undefined;
	const suiteIndex = argv.indexOf("--suite");
	if (suiteIndex >= 0) {
		const value = argv[suiteIndex + 1];
		if (!value || !(SUITES as readonly string[]).includes(value)) {
			console.error(`run-calibration: --suite must be one of ${SUITES.join(", ")}`);
			return 2;
		}
		suite = value as CalibrationSuite;
	}
	const results = runCalibration(undefined, suite);
	if (argv.includes("--certificate")) {
		let ledger: CalibrationRecord[] = [];
		const ledgerIndex = argv.indexOf("--ledger");
		if (ledgerIndex >= 0) {
			const ledgerPath = argv[ledgerIndex + 1];
			if (!ledgerPath) {
				console.error("run-calibration: --ledger needs a path to a JSONL review ledger");
				return 2;
			}
			try {
				ledger = readLedger(readFileSync(ledgerPath, "utf8"));
			} catch (error) {
				console.error(
					`run-calibration: cannot read ledger ${ledgerPath}: ${error instanceof Error ? error.message : String(error)}`,
				);
				return 2;
			}
		}
		const certificate = buildCalibrationCertificate(results, ledger);
		console.log(canonicalCalibrationCertificate(certificate));
		return certificate.certified ? 0 : 1;
	}
	console.log(summariseCalibration(results));
	return results.every((r) => r.ok) ? 0 : 1;
}

if (import.meta.main) {
	process.exit(main(process.argv.slice(2)));
}
