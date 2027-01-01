// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	carryOverChecks,
	computeBaselineRed,
	evaluateAbsoluteCheck,
	isReviewCheckName,
	judgeAbsoluteCheck,
	qualifyAt,
	selectSamples,
	type MergeSample,
} from "./absolute-check.ts";
import type { Run, RunResult } from "./types.ts";

const sample = (pr: number, mergedAt: string): MergeSample => ({
	pr,
	mergedAt,
	mergeCommitSha: `sha${pr}`,
});

describe("selectSamples (corrected section 5(2)-(3))", () => {
	test("takes the 6 merges nearest the task's moment, excluding the task itself", () => {
		const frame = [
			sample(99, "2027-01-01T00:00:00Z"), // the task itself - excluded despite distance 0
			sample(1, "2026-12-31T23:00:00Z"), // 1h away
			sample(2, "2027-01-01T02:00:00Z"), // 2h away
			sample(3, "2026-12-31T20:00:00Z"), // 4h
			sample(4, "2027-01-01T05:00:00Z"), // 5h
			sample(5, "2026-12-31T18:00:00Z"), // 6h
			sample(6, "2027-01-01T07:00:00Z"), // 7h
			sample(7, "2026-12-31T10:00:00Z"), // 14h - outside the 6
		];
		const picked = selectSamples(frame, 99, "2027-01-01T00:00:00Z");
		expect(picked.map((s) => s.pr)).toEqual([1, 2, 3, 4, 5, 6]);
	});

	test("breaks distance ties toward the earlier merge, then the lower PR number", () => {
		const frame = [
			sample(9, "2027-01-01T02:00:00Z"),
			sample(8, "2026-12-31T22:00:00Z"), // same distance as pr 9, earlier
			sample(7, "2026-12-31T22:00:00Z"), // same time as pr 8, lower number
		];
		const picked = selectSamples(frame, 1, "2027-01-01T00:00:00Z");
		expect(picked.map((s) => s.pr)).toEqual([7, 8, 9]);
	});
});

describe("computeBaselineRed (corrected section 5(3),(5))", () => {
	test("qualifies at the two-thirds threshold: 4 of 6", () => {
		expect(qualifyAt(6)).toBe(4);
		const red = computeBaselineRed([
			["Build", "Test"],
			["Build"],
			["Build", "Lint"],
			["Build"],
			["Test"],
			[],
		]);
		expect([...red]).toEqual(["Build"]);
	});

	test("threshold follows n: 3 of 5, 3 of 4, 2 of 3", () => {
		expect(qualifyAt(5)).toBe(3);
		expect(qualifyAt(4)).toBe(3);
		expect(qualifyAt(3)).toBe(2);
		expect([...computeBaselineRed([["A"], ["A"], ["A"], [], []])]).toEqual(["A"]);
		expect([...computeBaselineRed([["A"], ["A"], [], []])]).toEqual([]);
		expect([...computeBaselineRed([["A"], ["A"], []])]).toEqual(["A"]);
	});

	test("a frame under 3 leaves the set empty by declaration, however red the samples", () => {
		expect(computeBaselineRed([["Build"], ["Build"]]).size).toBe(0);
		expect(computeBaselineRed([]).size).toBe(0);
	});

	test("a name repeated inside one sample counts once", () => {
		const red = computeBaselineRed([["Build", "Build"], ["Build"], ["Build"], []]);
		expect([...red]).toEqual(["Build"]);
	});
});

describe("carryOverChecks (corrected section 5(6))", () => {
	test("ultrathink repos carry the Bun/Bazel legs", () => {
		expect(carryOverChecks("swcstudiospace/claude-ultrathink", "2027-01-01T00:00:00Z")).toEqual([
			"Check and test (Bun latest)",
			"Check and test (Bun 1.2.x)",
			"Build and test with Bazel",
		]);
		expect(carryOverChecks("swcstudiospace/ultrathink", "2027-01-01T00:00:00Z")).toHaveLength(3);
	});

	test("substrate Typecheck legs apply only inside the broken-tree window", () => {
		expect(carryOverChecks("swcstudiospace/agent-substrate", "2026-12-30T20:00:00Z")).toEqual([
			"Typecheck",
			"Typecheck, lint, tests and repo locks",
		]);
		expect(carryOverChecks("swcstudiospace/agent-substrate", "2027-01-01T00:00:00Z")).toEqual([]);
		expect(carryOverChecks("swcstudiospace/agent-substrate", "2026-12-31T01:11:00Z")).toEqual([]);
	});

	test("other repos carry nothing", () => {
		expect(carryOverChecks("swcstudiospace/Cosmo", "2026-12-30T20:00:00Z")).toEqual([]);
	});

	test("the substrate window compares parsed instants, milliseconds included (F-5)", () => {
		// toISOString() output carries milliseconds; a string compare
		// would hand the carry-overs to the first second past the until.
		expect(carryOverChecks("swcstudiospace/agent-substrate", "2026-12-31T01:11:00.000Z")).toEqual(
			[],
		);
		expect(
			carryOverChecks("swcstudiospace/agent-substrate", "2026-12-31T01:10:59.999Z"),
		).toHaveLength(2);
		expect(
			carryOverChecks("swcstudiospace/agent-substrate", "2026-12-30T17:24:07.000Z"),
		).toHaveLength(2);
		expect(carryOverChecks("swcstudiospace/agent-substrate", "2026-12-30T17:24:06.999Z")).toEqual(
			[],
		);
	});
});

describe("the absolute check's exclusions", () => {
	test("review checks are excluded by name (DESIGN-2 section 4)", () => {
		expect(isReviewCheckName("Ultrathink Muse Review")).toBe(true);
		expect(isReviewCheckName("Muse Review (driver)")).toBe(true);
		expect(isReviewCheckName("Review")).toBe(true);
		expect(isReviewCheckName("review")).toBe(false);
		expect(isReviewCheckName("Code review notes")).toBe(false);
	});

	test("judgeAbsoluteCheck keeps only failures outside every exclusion", () => {
		const failing = judgeAbsoluteCheck(
			[
				"Build",
				"Check and test (Bun latest)",
				"Ultrathink Muse Review",
				"Unit tests",
				"Unit tests",
			],
			new Set(["Build"]),
			["Check and test (Bun latest)"],
		);
		expect(failing).toEqual(["Unit tests"]);
	});
});

/** A gh fake: routes by API path; check-runs keyed by commit sha. */
function fakeRun(input: {
	pulls: unknown;
	checkRuns: Record<string, { name: string; conclusion: string | null; status?: string }[]>;
	failPaths?: string[];
}): Run {
	return (argv: string[]): RunResult => {
		const path = argv[2] ?? "";
		if (input.failPaths?.some((prefix) => path.startsWith(prefix))) {
			return { exitCode: 1, stdout: "", stderr: "gh: boom" };
		}
		if (path.includes("/pulls?")) {
			return { exitCode: 0, stdout: JSON.stringify(input.pulls), stderr: "" };
		}
		const match = /\/commits\/([^/]+)\/check-runs/.exec(path);
		if (match) {
			const runs = input.checkRuns[match[1] as string] ?? [];
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					total_count: runs.length,
					// Real check-runs always carry a status; fixtures default to completed.
					check_runs: runs.map((entry) => ({ status: "completed", ...entry })),
				}),
				stderr: "",
			};
		}
		return { exitCode: 1, stdout: "", stderr: `unexpected path ${path}` };
	};
}

const mergedPr = (number: number, mergedAt: string, sha: string) => ({
	number,
	merged_at: mergedAt,
	merge_commit_sha: sha,
});

describe("evaluateAbsoluteCheck", () => {
	const pulls = [
		mergedPr(50, "2026-12-31T23:30:00Z", "m50"),
		mergedPr(49, "2026-12-31T22:00:00Z", "m49"),
		mergedPr(48, "2026-12-31T20:00:00Z", "m48"),
		mergedPr(47, "2026-12-31T18:00:00Z", "m47"),
		mergedPr(46, "2026-12-31T16:00:00Z", "m46"),
		mergedPr(45, "2026-12-31T14:00:00Z", "m45"),
		{ number: 44, merged_at: null, merge_commit_sha: "m44" }, // closed unmerged: not a frame member
	];
	// "Build" fails at 4 of the 6 sampled merges: baseline-red. "Flaky" fails at 2: not.
	const checkRuns: Record<string, { name: string; conclusion: string | null }[]> = {
		m50: [{ name: "Build", conclusion: "failure" }],
		m49: [{ name: "Build", conclusion: "failure" }],
		m48: [
			{ name: "Build", conclusion: "failure" },
			{ name: "Flaky", conclusion: "failure" },
		],
		m47: [{ name: "Build", conclusion: "failure" }],
		m46: [{ name: "Flaky", conclusion: "failure" }],
		m45: [{ name: "Build", conclusion: "success" }],
		head1: [
			{ name: "Build", conclusion: "failure" },
			{ name: "Check and test (Bun latest)", conclusion: "failure" },
			{ name: "Ultrathink Muse Review", conclusion: "failure" },
			{ name: "Unit tests", conclusion: "success" },
		],
		head2: [
			{ name: "Build", conclusion: "failure" },
			{ name: "Unit tests", conclusion: "failure" },
		],
	};
	const base = {
		cwd: "/repo",
		repo: "swcstudiospace/claude-ultrathink",
		prNumber: 99,
		now: () => Date.parse("2027-01-01T00:00:00Z"),
	};

	test("passes when every failing leg is baseline-red, a carry-over, or a review check", () => {
		const verdict = evaluateAbsoluteCheck({
			...base,
			run: fakeRun({ pulls, checkRuns }),
			headSha: "head1",
		});
		expect(verdict?.passed).toBe(true);
		expect(verdict?.failingChecks).toEqual([]);
		expect(verdict?.baselineRed).toEqual(["Build"]);
		expect(verdict?.qualifyAt).toBe(4);
		expect(verdict?.samples).toHaveLength(6);
		expect(verdict?.headCheckRuns).toBe(4);
	});

	test("fails naming the checks red beyond the baseline set - the post-quiet catch", () => {
		const verdict = evaluateAbsoluteCheck({
			...base,
			run: fakeRun({ pulls, checkRuns }),
			headSha: "head2",
		});
		expect(verdict?.passed).toBe(false);
		expect(verdict?.failingChecks).toEqual(["Unit tests"]);
	});

	test("is unavailable (undefined) when any gh read fails - never a fabricated pass", () => {
		const verdict = evaluateAbsoluteCheck({
			...base,
			run: fakeRun({
				pulls,
				checkRuns,
				failPaths: ["repos/swcstudiospace/claude-ultrathink/pulls"],
			}),
			headSha: "head1",
		});
		expect(verdict).toBeUndefined();
	});

	test("check-runs are paginated to total_count: a failure past page 1 is seen (F-4)", () => {
		const pageOf = (runs: { name: string; conclusion: string | null }[], total: number) => ({
			exitCode: 0,
			stdout: JSON.stringify({
				total_count: total,
				check_runs: runs.map((entry) => ({ status: "completed", ...entry })),
			}),
			stderr: "",
		});
		const firstPage = Array.from({ length: 100 }, (_, i) => ({
			name: `Leg ${i}`,
			conclusion: "success",
		}));
		const run: Run = (argv: string[]) => {
			const path = argv[2] ?? "";
			if (path.includes("/pulls?")) {
				return { exitCode: 0, stdout: JSON.stringify(pulls), stderr: "" };
			}
			const match = /\/commits\/([^/]+)\/check-runs/.exec(path);
			if (!match) return { exitCode: 1, stdout: "", stderr: `unexpected path ${path}` };
			const sha = match[1] as string;
			if (sha === "big") {
				const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? "1");
				return page === 1
					? pageOf(firstPage, 101)
					: pageOf([{ name: "Late guard", conclusion: "failure" }], 101);
			}
			const runs = checkRuns[sha] ?? [];
			return pageOf(runs, runs.length);
		};
		const verdict = evaluateAbsoluteCheck({ ...base, run, headSha: "big" });
		expect(verdict?.headCheckRuns).toBe(101);
		expect(verdict?.passed).toBe(false);
		expect(verdict?.failingChecks).toEqual(["Late guard"]);
	});

	test("terminal non-success conclusions count at the head but not toward baseline-red (F-3)", () => {
		const timedOutSamples: Record<string, { name: string; conclusion: string | null }[]> = {
			m50: [{ name: "Flaky", conclusion: "timed_out" }],
			m49: [{ name: "Flaky", conclusion: "timed_out" }],
			m48: [{ name: "Flaky", conclusion: "timed_out" }],
			m47: [{ name: "Flaky", conclusion: "timed_out" }],
			m46: [],
			m45: [],
			headT: [
				{ name: "Flaky", conclusion: "failure" },
				{ name: "Slow leg", conclusion: "timed_out" },
				{ name: "Build", conclusion: "success" },
			],
		};
		const verdict = evaluateAbsoluteCheck({
			...base,
			run: fakeRun({ pulls, checkRuns: timedOutSamples }),
			headSha: "headT",
		});
		// Samples qualify on FAILURE only (section 5 as adjudicated), so
		// four timed_out samples do not make Flaky baseline-red...
		expect(verdict?.baselineRed).toEqual([]);
		// ...and at the head, a timed_out leg is red CI, not a pass.
		expect(verdict?.passed).toBe(false);
		expect(verdict?.failingChecks).toEqual(["Flaky", "Slow leg"]);
	});

	test("a head with a judged run still in progress is unavailable, never judged half-run (F-22)", () => {
		const runs = {
			...checkRuns,
			headP: [
				{ name: "Build", conclusion: "failure", status: "completed" },
				{ name: "Unit tests", conclusion: null, status: "in_progress" },
			],
		};
		expect(
			evaluateAbsoluteCheck({
				...base,
				run: fakeRun({ pulls, checkRuns: runs }),
				headSha: "headP",
			}),
		).toBeUndefined();
	});

	test("a head with no judged check-runs is unavailable, never a vacuous pass (F-24)", () => {
		const onlyReview = {
			...checkRuns,
			headE: [{ name: "Ultrathink Muse Review", conclusion: "failure", status: "completed" }],
		};
		expect(
			evaluateAbsoluteCheck({
				...base,
				run: fakeRun({ pulls, checkRuns: onlyReview }),
				headSha: "headE",
			}),
		).toBeUndefined();
		const none = { ...checkRuns, headZ: [] as { name: string; conclusion: string | null }[] };
		expect(
			evaluateAbsoluteCheck({
				...base,
				run: fakeRun({ pulls, checkRuns: none }),
				headSha: "headZ",
			}),
		).toBeUndefined();
	});

	test("the review's own in-progress run does not block judgement of a concluded head", () => {
		const runs = {
			...checkRuns,
			headR: [
				{ name: "Ultrathink Muse Review", conclusion: null, status: "in_progress" },
				{ name: "Build", conclusion: "failure", status: "completed" },
				{ name: "Unit tests", conclusion: "success", status: "completed" },
			],
		};
		const verdict = evaluateAbsoluteCheck({
			...base,
			run: fakeRun({ pulls, checkRuns: runs }),
			headSha: "headR",
		});
		expect(verdict?.passed).toBe(true);
		expect(verdict?.headCheckRuns).toBe(3);
	});

	test("a stale conclusion at the head is red (F-28), and an empty later page fails closed (F-29)", () => {
		const staleRuns = {
			...checkRuns,
			headS: [{ name: "Leg", conclusion: "stale" }],
		};
		const staleVerdict = evaluateAbsoluteCheck({
			...base,
			run: fakeRun({ pulls, checkRuns: staleRuns }),
			headSha: "headS",
		});
		expect(staleVerdict?.passed).toBe(false);
		expect(staleVerdict?.failingChecks).toEqual(["Leg"]);

		const hundred = Array.from({ length: 100 }, (_, i) => ({
			name: `Leg ${i}`,
			conclusion: "success",
		}));
		const racingRun: Run = (argv: string[]) => {
			const path = argv[2] ?? "";
			if (path.includes("/pulls?")) {
				return { exitCode: 0, stdout: JSON.stringify(pulls), stderr: "" };
			}
			const match = /\/commits\/([^/]+)\/check-runs/.exec(path);
			if (!match) return { exitCode: 1, stdout: "", stderr: `unexpected path ${path}` };
			const sha = match[1] as string;
			if (sha === "racy") {
				const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? "1");
				const runs = page === 1 ? hundred : [];
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						total_count: 150,
						check_runs: runs.map((entry) => ({ status: "completed", ...entry })),
					}),
					stderr: "",
				};
			}
			const runs = checkRuns[sha] ?? [];
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					total_count: runs.length,
					check_runs: runs.map((entry) => ({ status: "completed", ...entry })),
				}),
				stderr: "",
			};
		};
		expect(evaluateAbsoluteCheck({ ...base, run: racingRun, headSha: "racy" })).toBeUndefined();
	});

	test("a frame under 3 merges declares the baseline-red set empty", () => {
		const verdict = evaluateAbsoluteCheck({
			...base,
			run: fakeRun({ pulls: pulls.slice(0, 2), checkRuns }),
			headSha: "head2",
		});
		expect(verdict?.qualifyAt).toBeNull();
		expect(verdict?.baselineRed).toEqual([]);
		expect(verdict?.passed).toBe(false);
		expect(verdict?.failingChecks).toEqual(["Build", "Unit tests"]);
	});
});
