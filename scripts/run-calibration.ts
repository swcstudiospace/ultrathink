// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Calibration harness runner (Greptile-Parity Phase 2, SPE-46285):
 * evaluates the calibration cases against the findings model + driver
 * scoring and prints one line per case. Offline and deterministic - no
 * network, no model call. Exit 1 when any case fails.
 *
 * Usage: bun scripts/run-calibration.ts [--suite seeded|known-clean|greptile-replay|security]
 */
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
	console.log(summariseCalibration(results));
	return results.every((r) => r.ok) ? 0 : 1;
}

if (import.meta.main) {
	process.exit(main(process.argv.slice(2)));
}
