// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildNoVerdictArtifact,
	buildVerdictArtifact,
	NO_VERDICT_DETAIL_MAX,
	parseVerdictArtifact,
	renderVerdictArtifactJson,
	VerdictArtifactError,
} from "./verdict-artifact.ts";

const HEAD = "a".repeat(40);
const REVIEWER = "b".repeat(40);

const scored = () =>
	buildVerdictArtifact({
		repo: "swcstudiospace/Omega-Prime",
		pr: 147,
		headSha: HEAD,
		reviewerSha: REVIEWER,
		leg: "claude",
		reviewerScore: 5,
		driverScore: 4.5,
		findingCounts: { open: 1, addressed: 3 },
		stages: [
			{ stage: "sca", status: "ran" },
			{ stage: "opengrep", status: "skipped" },
		],
		runConclusion: "armed",
	});

function rejects(value: unknown, field: string): void {
	let caught: unknown;
	try {
		parseVerdictArtifact(value);
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(VerdictArtifactError);
	expect((caught as VerdictArtifactError).field).toBe(field);
}

describe("verdict artifact", () => {
	test("a scored verdict round-trips through JSON with every disposition counted", () => {
		const artifact = scored();
		expect(artifact.findingCounts).toEqual({
			open: 1,
			addressed: 3,
			superseded: 0,
			disputed: 0,
			waived: 0,
			"false-positive": 0,
			decided: 0,
		});
		expect(parseVerdictArtifact(JSON.parse(renderVerdictArtifactJson(artifact)))).toEqual(artifact);
	});

	test("serialisation is stable whatever order the producer built keys in", () => {
		const artifact = scored();
		const shuffled = Object.fromEntries(Object.entries(artifact).reverse());
		expect(renderVerdictArtifactJson(parseVerdictArtifact(shuffled))).toBe(
			renderVerdictArtifactJson(artifact),
		);
	});

	test("a missing reviewer SHA is representable and a malformed one is not", () => {
		const artifact = { ...scored(), reviewerSha: null };
		expect(parseVerdictArtifact(artifact).outcome).toBe("verdict");
		rejects({ ...artifact, reviewerSha: "abc" }, "reviewerSha");
	});

	test("rejects each invalid field by name", () => {
		const ok = scored();
		rejects({ ...ok, schemaVersion: 2 }, "schemaVersion");
		rejects({ ...ok, repo: "no-slash" }, "repo");
		rejects({ ...ok, pr: 0 }, "pr");
		rejects({ ...ok, headSha: "A".repeat(40) }, "headSha");
		rejects({ ...ok, leg: "gpt" }, "leg");
		rejects({ ...ok, reviewerScore: 5.25 }, "reviewerScore");
		rejects({ ...ok, driverScore: 6 }, "driverScore");
		rejects({ ...ok, driverScore: Number.NaN }, "driverScore");
		rejects({ ...ok, runConclusion: "green" }, "runConclusion");
		rejects({ ...ok, findingCounts: { ...ok.findingCounts, open: -1 } }, "findingCounts.open");
		rejects(
			{ ...ok, findingCounts: { ...ok.findingCounts, resolved: 1 } },
			"findingCounts.resolved",
		);
		rejects({ ...ok, stages: [{ stage: "sca", status: "done" }] }, "stages[0].status");
		rejects({ ...ok, outcome: "approved" }, "outcome");
		rejects("not an object", "(root)");
	});
});

describe("no-verdict", () => {
	const base = { repo: "swcstudiospace/realm", pr: 404, headSha: HEAD };

	test("carries a reason and no score", () => {
		const artifact = buildNoVerdictArtifact({
			...base,
			reason: "cancelled",
			detail: "superseded by a newer push",
		});
		expect(artifact.outcome).toBe("no-verdict");
		expect("reviewerScore" in artifact).toBe(false);
		expect("driverScore" in artifact).toBe(false);
	});

	test("a parsed no-verdict that smuggles a score is rejected", () => {
		const artifact = buildNoVerdictArtifact({
			...base,
			reason: "uncredentialed",
			detail: "dependabot actor",
		});
		rejects({ ...artifact, driverScore: 5 }, "(root)");
	});

	test("every reason is accepted and an unknown one is not", () => {
		for (const reason of ["cancelled", "uncredentialed", "all-legs-down"] as const)
			expect(buildNoVerdictArtifact({ ...base, reason, detail: "" }).reason).toBe(reason);
		rejects(
			{ ...buildNoVerdictArtifact({ ...base, reason: "cancelled", detail: "" }), reason: "failed" },
			"reason",
		);
	});

	test("detail is redacted before it is capped", () => {
		const secret = `sk-ant-${"x".repeat(40)}`;
		const padded = `${"y".repeat(NO_VERDICT_DETAIL_MAX - 10)} key=${secret} tail`;
		const artifact = buildNoVerdictArtifact({ ...base, reason: "all-legs-down", detail: padded });
		expect(artifact.detail).not.toContain("sk-ant-");
		expect(artifact.detail.length).toBeLessThanOrEqual(NO_VERDICT_DETAIL_MAX);
	});
});
