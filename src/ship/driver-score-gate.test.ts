// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { tightenShip } from "../config/ship.ts";
import type { DriverScore } from "./findings.ts";
import {
	DRIVER_SCORE_SHADOW_ENV,
	driverScoreGateMode,
	gateScoreLogLine,
	gatingScore,
	gatingScoreSource,
	checkScore,
	mergeGate,
	reviewPasses,
} from "./merge.ts";
import { DEFAULT_SHIP_CONFIG, type PrStatus, type ReviewResult, type ShipConfig } from "./types.ts";

function driverScore(score: number): DriverScore {
	return {
		score,
		rubricVersion: "v2",
		openBlockers: 0,
		openMajors: 5 - score,
		openMinors: 0,
		openNits: 0,
		minorDeduction: 0,
		caps: [],
		missingStages: [],
		stagesComplete: true,
	};
}

function review(patch: Partial<ReviewResult>): ReviewResult {
	return {
		source: "pr",
		status: "completed",
		score: 5,
		comments: [],
		headSha: "h",
		at: 1,
		...patch,
	};
}

const status: PrStatus = {
	state: "OPEN",
	headSha: "h",
	mergeable: "MERGEABLE",
	checks: "passing",
	url: "u",
};

const gateConfig: ShipConfig = { ...DEFAULT_SHIP_CONFIG };
const shadowConfig: ShipConfig = { ...DEFAULT_SHIP_CONFIG, driverScoreGate: "shadow" };
const NO_ENV: Record<string, string | undefined> = {};

describe("driver-score gate (Wave 2 flip, SPE-47511)", () => {
	test("(a) reviewer self-assessed 5/5 with a lower driver score does NOT pass the gate", () => {
		const result = review({ score: 5, driverScore: driverScore(3) });
		expect(gatingScore(gateConfig, result, NO_ENV)).toBe(3);
		expect(reviewPasses(gateConfig, result, undefined, {})).toBe(false);
		const gate = mergeGate({ env: {}, config: gateConfig, status, latest: result });
		expect(gate.ok).toBe(false);
		expect(gate.reason).toContain("driver score 3/5 is below 5/5");
		expect(gate.reason).toContain("reviewer self-assessed 5/5");
	});

	test("(b) driver-computed 5/5 DOES pass the gate even when the reviewer scored lower", () => {
		const result = review({ score: 4, driverScore: driverScore(5) });
		expect(gatingScore(gateConfig, result, NO_ENV)).toBe(5);
		expect(reviewPasses(gateConfig, result, undefined, {})).toBe(true);
		expect(mergeGate({ env: {}, config: gateConfig, status, latest: result })).toEqual({
			ok: true,
			reason: "ready to merge",
		});
	});

	test("(c) shadow config preserves old behaviour and the log line names both scores", () => {
		const result = review({ score: 5, driverScore: driverScore(3) });
		expect(driverScoreGateMode(shadowConfig, NO_ENV)).toBe("shadow");
		expect(gatingScore(shadowConfig, result, NO_ENV)).toBe(5);
		expect(reviewPasses(shadowConfig, result, undefined, {})).toBe(true);
		expect(mergeGate({ env: {}, config: shadowConfig, status, latest: result }).ok).toBe(true);
		const line = gateScoreLogLine(shadowConfig, result, NO_ENV);
		expect(line).toContain("shadow");
		expect(line).toContain("reviewer self-assessed 5/5");
		expect(line).toContain("driver-computed 3/5");
		expect(line).toContain("gating on reviewer self-assessed");
	});

	test("(c2) MUSE_DRIVER_SCORE_SHADOW=on forces shadow over the gate default; =off forces gate", () => {
		const result = review({ score: 5, driverScore: driverScore(3) });
		const shadowEnv = { [DRIVER_SCORE_SHADOW_ENV]: "on" };
		expect(driverScoreGateMode(gateConfig, shadowEnv)).toBe("shadow");
		expect(gatingScore(gateConfig, result, shadowEnv)).toBe(5);
		const gateEnv = { [DRIVER_SCORE_SHADOW_ENV]: "off" };
		expect(driverScoreGateMode(shadowConfig, gateEnv)).toBe("gate");
		expect(gatingScore(shadowConfig, result, gateEnv)).toBe(3);
		const line = gateScoreLogLine(gateConfig, result, NO_ENV);
		expect(line).toContain("driver-computed 3/5");
		expect(line).toContain("gating on driver");
	});

	test("no driver score recorded: gate falls back to the self-assessed score in both modes", () => {
		const result = review({ score: 4 });
		expect(reviewPasses(gateConfig, result, undefined, {})).toBe(false);
		expect(reviewPasses(shadowConfig, result, undefined, {})).toBe(false);
		expect(reviewPasses(gateConfig, review({ score: 5 }), undefined, {})).toBe(true);
	});

	test("a null self-assessed score fails closed even with a driver 5/5", () => {
		const result = review({ score: null, driverScore: driverScore(5) });
		expect(gatingScore(gateConfig, result, NO_ENV)).toBeNull();
		expect(reviewPasses(gateConfig, result, undefined, {})).toBe(false);
		expect(mergeGate({ env: {}, config: gateConfig, status, latest: result })).toEqual({
			ok: false,
			reason: "review has no score",
		});
	});

	test("a project config layer cannot demote the gate to shadow (tightenShip)", () => {
		const tightened = tightenShip({ driverScoreGate: "shadow" }, gateConfig);
		expect(tightened.driverScoreGate).toBe("gate");
		const shadowBase: ShipConfig = { ...DEFAULT_SHIP_CONFIG, driverScoreGate: "shadow" };
		expect(tightenShip({ driverScoreGate: "gate" }, shadowBase).driverScoreGate).toBe("shadow");
	});

	test("requireNoComments still applies when the driver score gates", () => {
		const result = review({
			score: 5,
			driverScore: driverScore(5),
			comments: [{ body: "fix" }],
		});
		expect(reviewPasses(gateConfig, result, undefined, {})).toBe(false);
	});
});

describe("checkScore (ULTRATHINK-56, F-3: check == gate in both modes)", () => {
	test("gate mode judges by the driver score, matching gatingScore", () => {
		expect(
			checkScore(gateConfig, review({ score: 5, driverScore: driverScore(4.5) }), NO_ENV),
		).toBe(4.5);
		expect(checkScore(gateConfig, review({ score: 4, driverScore: driverScore(5) }), NO_ENV)).toBe(
			5,
		);
	});

	test("shadow mode judges by the self-assessed score in both directions (F-3)", () => {
		// driver 5 must not conclude success while the shadow gate blocks on self 4...
		expect(
			checkScore(shadowConfig, review({ score: 4, driverScore: driverScore(5) }), NO_ENV),
		).toBe(4);
		// ...and driver <5 must not conclude failure while the shadow gate passes on self 5.
		expect(
			checkScore(shadowConfig, review({ score: 5, driverScore: driverScore(3) }), NO_ENV),
		).toBe(5);
		const shadowEnv = { [DRIVER_SCORE_SHADOW_ENV]: "on" };
		expect(
			checkScore(gateConfig, review({ score: 5, driverScore: driverScore(3) }), shadowEnv),
		).toBe(5);
	});

	test("checkScore always equals gatingScore (one-truth invariant)", () => {
		for (const cfg of [gateConfig, shadowConfig]) {
			for (const r of [
				review({ score: 5, driverScore: driverScore(3) }),
				review({ score: 4, driverScore: driverScore(5) }),
				review({ score: 4 }),
				review({ score: null, driverScore: driverScore(5) }),
			])
				expect(checkScore(cfg, r, NO_ENV)).toBe(gatingScore(cfg, r, NO_ENV));
		}
	});

	test("falls back to the self-assessed score only when no driver score exists", () => {
		expect(checkScore(gateConfig, review({ score: 4 }), NO_ENV)).toBe(4);
		expect(checkScore(shadowConfig, review({ score: 5 }), NO_ENV)).toBe(5);
	});

	test("gatingScoreSource names the source by mode, not by value, and the gate judges by the same env (F-6/F-8)", () => {
		const equal = review({ score: 4, driverScore: driverScore(4) });
		expect(gatingScoreSource(shadowConfig, equal, NO_ENV)).toBe("reviewer");
		expect(gatingScoreSource(gateConfig, equal, NO_ENV)).toBe("driver");
		expect(
			gatingScoreSource(gateConfig, review({ score: null, driverScore: driverScore(5) }), NO_ENV),
		).toBeNull();
		const result = review({ score: 5, driverScore: driverScore(3) });
		const shadowEnv = { [DRIVER_SCORE_SHADOW_ENV]: "on" };
		expect(reviewPasses(gateConfig, result, undefined, shadowEnv)).toBe(true);
		expect(mergeGate({ config: gateConfig, status, latest: result, env: shadowEnv }).ok).toBe(true);
		expect(checkScore(gateConfig, result, shadowEnv)).toBe(5);
	});

	test("checkScore/gatingScoreSource require the run env explicitly (F-6: no process.env default)", () => {
		const result = review({ score: 5, driverScore: driverScore(3) });
		const shadowEnv = { [DRIVER_SCORE_SHADOW_ENV]: "on" };
		expect(checkScore(gateConfig, result, shadowEnv)).toBe(5);
		expect(gatingScoreSource(gateConfig, result, shadowEnv)).toBe("reviewer");
	});

	test("fails closed: no self-assessed score, no judged score", () => {
		expect(
			checkScore(gateConfig, review({ score: null, driverScore: driverScore(5) }), NO_ENV),
		).toBeNull();
		expect(checkScore(gateConfig, review({ score: null }), NO_ENV)).toBeNull();
	});
});

describe("verdict branch (F-10/F-14/F-16: a verdict never bypasses a score)", () => {
	test("a scored review carrying verdict 'pass' is judged by its driver score, not the verdict", () => {
		const result = review({ score: 5, driverScore: driverScore(2.5), verdict: "pass" });
		expect(reviewPasses(gateConfig, result, undefined, NO_ENV)).toBe(false);
		expect(mergeGate({ config: gateConfig, status, latest: result, env: NO_ENV }).ok).toBe(false);
	});

	test("a scored review carrying verdict 'fail' is judged by its score, not the verdict", () => {
		const result = review({ score: 5, driverScore: driverScore(5), verdict: "fail" });
		expect(reviewPasses(gateConfig, result, undefined, NO_ENV)).toBe(true);
		expect(mergeGate({ config: gateConfig, status, latest: result, env: NO_ENV }).ok).toBe(true);
	});

	test("a genuinely score-less verdict review is still judged by its verdict", () => {
		const pass = review({ score: null, verdict: "pass" });
		expect(reviewPasses(gateConfig, pass, undefined, NO_ENV)).toBe(true);
		expect(mergeGate({ config: gateConfig, status, latest: pass, env: NO_ENV }).ok).toBe(true);
		const fail = review({ score: null, verdict: "fail" });
		expect(reviewPasses(gateConfig, fail, undefined, NO_ENV)).toBe(false);
		expect(mergeGate({ config: gateConfig, status, latest: fail, env: NO_ENV }).ok).toBe(false);
	});
});
