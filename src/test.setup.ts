// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { afterAll, setDefaultTimeout } from "bun:test";
import { mkdtempSync } from "node:fs";
import { availableParallelism, homedir, loadavg } from "node:os";
import { join } from "node:path";
// First of all modules, as in the driver: a dependency some suites load imports
// bun:ffi, and the gate reports itself unarmed when it comes second.
import "./ship/trex/loop/ffi-gate.ts";
import {
	removeStaleTestStateDirs,
	resetTestStateDir,
	TEST_STATE_DIR_PREFIX,
} from "./test.state-dir.ts";

// Planning, failover cooldowns, carriers and trackers write under the state directory. Unless the caller exported
// ULTRATHINK_STATE_DIR, a test process gets a fresh scratch one inside the home directory (the only place the state
// resolver accepts), so no suite touches the operator's real state, e.g. failover-cooldowns.json. A directory the caller
// exported is used as is: the suites write to it, and this preload neither creates nor resets it.
if (!process.env.ULTRATHINK_STATE_DIR?.trim()) {
	// Earlier runs leave one empty directory each (see below): drop the ones of dead runs from yesterday and before.
	removeStaleTestStateDirs(homedir());
	// The PID in the name lets a concurrent run's sweep tell this directory is still in use.
	const stateDir = mkdtempSync(join(homedir(), `${TEST_STATE_DIR_PREFIX}${process.pid}-`));
	process.env.ULTRATHINK_STATE_DIR = stateDir;
	// Measured with a preload that logs: `process.on("exit")` and `beforeExit` handlers never fire under `bun test`
	// (Bun 1.2.23 and 1.4.0), and a preload's global afterAll runs after EVERY test file on Bun 1.2.23 (3 files, 3 calls)
	// but once after the last file on Bun 1.4.0. The runner offers no end-of-run hook, so the hook below must be correct
	// on both: after each call the directory is empty and exists, so the next file starts clean and never finds it gone.
	// The empty directory the last call leaves is removed by a later run's stale sweep above.
	afterAll(() => {
		resetTestStateDir(stateDir);
	});
}

/** Default per-test budget on an idle host; a cold `bun` child alone costs seconds when the host is loaded. */
const BASE_TIMEOUT_MS = 30_000;

/** ULTRATHINK_TEST_TIMEOUT_SCALE overrides the load-derived factor when it parses to a finite number above 0. */
const override = Number(process.env.ULTRATHINK_TEST_TIMEOUT_SCALE);
const [oneMinuteLoad = 0] = loadavg();
const scale =
	Number.isFinite(override) && override > 0
		? override
		: Math.max(1, oneMinuteLoad / availableParallelism());

// Bun discards a preload's setDefaultTimeout after the first file (Bun 1.4: oven-sh/bun#45192; Bun 1.2.23: tests of the
// second file onward time out at 5000 ms), so this covers every file only under `bun test --isolate` or `--parallel`;
// suites that spawn children keep explicit budgets, and nothing may rely on more than the 5 s default of a CI run.
setDefaultTimeout(Math.ceil(BASE_TIMEOUT_MS * scale));
