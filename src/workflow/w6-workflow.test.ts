// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { gradeDrills } from "./chaos-drills.ts";
import { buildClaimRegister } from "./claim-register.ts";
import { regenerateCorpus } from "./corpus-regen.ts";
import { attestDoctor, verifyAttestation } from "./doctor-attestation.ts";
import { checkLoopDrift } from "./loop-drift.ts";

describe("buildClaimRegister (feature 26)", () => {
	test("verdicts are computed from the evidence, never asserted", () => {
		const register = buildClaimRegister("demo", [
			{ text: "PR merged", evidence: ["https://example/pr/1"], evidenceOutcome: "supports" },
			{ text: "All tests pass", evidence: [] },
			{
				text: "No regressions",
				evidence: ["https://example/ci/2"],
				evidenceOutcome: "contradicts",
			},
		]);
		expect(register.rows.map((r) => r.verdict)).toEqual(["backed", "unbacked", "refuted"]);
		// Cited-but-unchecked evidence backs nothing (F-1).
		const unchecked = buildClaimRegister("demo", [
			{ text: "Fast", evidence: ["https://example/x"] },
		]);
		expect(unchecked.rows[0]!.verdict).toBe("unbacked");
		expect(register.clean).toBe(false);
		expect(register.rows[0]!.id).toBe("CLM-001");
	});
});

describe("checkLoopDrift (feature 27)", () => {
	const CONTRACT = [
		{ from: "proposed", event: "ACTIVATE", to: "active" },
		{ from: "active", event: "LAND", to: "landed" },
		{ from: "active", event: "HOLD", to: "held" },
	];
	test("an out-of-contract step alarms with what was allowed instead", () => {
		const report = checkLoopDrift(CONTRACT, [
			{ from: "proposed", event: "ACTIVATE", to: "active", at: "t1" },
			{ from: "active", event: "LAND", to: "proposed", at: "t2" },
		]);
		expect(report.withinContract).toBe(false);
		expect(report.alarms[0]!.alarm).toContain("not a contract transition");
	});
	test("a clean run stays within contract", () => {
		const report = checkLoopDrift(CONTRACT, [
			{ from: "active", event: "HOLD", to: "held", at: "t" },
		]);
		expect(report.withinContract).toBe(true);
	});
});

describe("regenerateCorpus (feature 28)", () => {
	test("live walks join with provenance; untouched seed cases are named, not dropped", () => {
		const report = regenerateCorpus(
			[
				{ walk: ["a", "b"], origin: "seed", observations: 0 },
				{ walk: ["a", "c"], origin: "seed", observations: 0 },
			],
			[
				{ walk: ["a", "b"], source: "run-1" },
				{ walk: ["a", "d"], source: "run-2" },
			],
		);
		expect(report.liveCases).toBe(1);
		expect(report.unexercisedSeedCases).toBe(1);
		expect(report.newSurfaceWalks).toEqual(["1:a|1:d"]);
	});
});

describe("gradeDrills (feature 29)", () => {
	test("recovery must be complete on every axis, or it is not recovery", () => {
		const { results, proven } = gradeDrills([
			{ kind: "killed-driver", leaseExpired: true, successorNamed: true },
			{ kind: "stale-bundle", bundleBehindLedger: true, staleRefusedOrRefreshed: false },
			{ kind: "conflicting-answers", answersApplied: 1, loserSuperseded: true },
		]);
		expect(results.map((r) => r.verdict)).toEqual(["recovered", "not-recovered", "recovered"]);
		expect(proven).toBe(false);
	});
	test("an unobserved drill is untested, never passed", () => {
		const { results } = gradeDrills([{ kind: "killed-driver" }]);
		expect(results[0]!.verdict).toBe("untested");
	});
});

describe("attestDoctor (feature 40)", () => {
	const SNAPSHOT = attestDoctor(
		[
			{
				name: "cosmo",
				version: "1b91f83f",
				pins: { host: "abc" },
				gates: { ci: "green" },
				burn: { weeklyPercent: 75, sentinelState: "watching" },
			},
			{ name: "realm", version: "b04089a9", pins: {}, gates: { binding: "held" } },
		],
		{ assembledAt: "2026-12-31T00:00:00Z", attestedBy: "seat-test" },
	);
	test("one snapshot, one verdict, unverifiable named honestly", () => {
		expect(SNAPSHOT.verdict).toBe("unverifiable");
		expect(SNAPSHOT.unverifiable).toEqual(["realm"]);
		expect(SNAPSHOT.digest).toHaveLength(64);
	});
	test("the seal verifies — and a flipped verdict breaks it", () => {
		expect(SNAPSHOT.seal).toBe("sha256-unkeyed");
		expect(verifyAttestation(SNAPSHOT)).toBe(true);
		expect(verifyAttestation({ ...SNAPSHOT, verdict: "healthy" })).toBe(false);
	});

	test("a KEYED seal is tamper-evident: it verifies only with the key (F-2)", () => {
		const keyed = attestDoctor(
			[{ name: "cosmo", version: "x", pins: {}, gates: { ci: "green" } }],
			{ assembledAt: "2026-12-31T00:00:00Z", attestedBy: "seat-test", key: "test-key" },
		);
		expect(keyed.seal).toBe("hmac-sha256");
		expect(verifyAttestation(keyed, "test-key")).toBe(true);
		expect(verifyAttestation(keyed)).toBe(false);
		expect(verifyAttestation({ ...keyed, verdict: "unhealthy" }, "test-key")).toBe(false);
	});
});
