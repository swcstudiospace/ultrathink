// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	type CollapseRecord,
	collapseMode,
	decideNextRound,
	describeCollapse,
} from "./fix-collapse.ts";
import { runLoop } from "./fix-loop-rules.ts";
import type { FixLoopDriver } from "./fix-loop-types.ts";
import { type MuseFixLoopInput, type MuseFixLoopOutcome, runMuseFixLoop } from "./muse-fix-loop.ts";
import { runFixMachine } from "./muse-fix-machine.ts";
import type { ReviewResult, Run } from "./types.ts";

const DRIVERS: readonly (readonly [string, FixLoopDriver])[] = [
	["plain loop", runLoop],
	["statechart", runFixMachine],
];

/** git cannot answer here, so the tree guard stays out of the way and heads are told apart by SHA. */
const noGit: Run = () => ({ exitCode: 1, stdout: "", stderr: "" });

const completed = (score: number, findings: number, headSha: string): ReviewResult => ({
	source: "cli",
	status: "completed",
	score,
	comments: Array.from({ length: findings }, (_, index) => ({
		body: `src/x.ts: finding ${index}`,
	})),
	headSha,
	at: 1,
});

/** A loop whose round N reviews as `reviews[N - 1]` and whose fixer always lands a new head. */
function scripted(
	reviews: readonly (readonly [score: number, findings: number])[],
	extra: Partial<MuseFixLoopInput> = {},
): MuseFixLoopInput {
	const round = (index: number): ReviewResult => {
		const [score, findings] = reviews[Math.min(index, reviews.length - 1)] ?? [0, 0];
		return completed(score, findings, `h${index}`);
	};
	let reviewed = 0;
	let fixed = 0;
	return {
		run: noGit,
		cwd: "/repo",
		initial: round(0),
		headSha: "h0",
		now: () => 7,
		review: async () => round(++reviewed),
		fix: async () => ({ ok: true, headSha: `h${++fixed}`, committed: true }),
		passes: (result) => (result.score ?? 0) >= 5,
		...extra,
	};
}

const STALLED = Array.from({ length: 8 }, () => [3, 4] as const);

describe.each(DRIVERS)("fix loop driven by the %s", (_name, drive) => {
	test("passes once the review passes", async () => {
		const outcome = await runMuseFixLoop(
			scripted(
				[
					[3, 2],
					[4, 1],
					[5, 0],
				],
				{ drive },
			),
		);
		expect(outcome.status).toBe("passed");
		expect(outcome.headSha).toBe("h2");
		expect(outcome.attempts.map((attempt) => attempt.outcome)).toEqual([
			"needs-fixes",
			"needs-fixes",
			"passed",
		]);
	});

	test("has no round cap: a long productive loop runs to its pass", async () => {
		const reviews = Array.from({ length: 300 }, (_, index) => [4, 301 - index] as const);
		const outcome = await runMuseFixLoop(scripted([...reviews, [5, 0]], { drive }));
		expect(outcome.status).toBe("passed");
		expect(outcome.rounds).toHaveLength(301);
	});

	test("rejects with the error of a fixer, a reviewer or a stop rule that throws", async () => {
		const boom = new Error("boom");
		const failing: Partial<MuseFixLoopInput>[] = [
			{
				fix: async () => {
					throw boom;
				},
			},
			{
				review: async () => {
					throw boom;
				},
			},
			{
				stop: () => {
					throw boom;
				},
			},
		];
		for (const extra of failing) {
			const input = scripted([[3, 1]], { drive, ...extra });
			await expect(runMuseFixLoop(input)).rejects.toBe(boom);
		}
	});

	test("an enforced collapse hands off a loop that has stopped improving", async () => {
		const records: CollapseRecord[] = [];
		const outcome = await runMuseFixLoop(
			scripted(STALLED, {
				drive,
				collapse: { mode: "enforce", onCollapse: (record) => records.push(record) },
			}),
		);
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.reason).toStartWith("no meaningful progress: round 5 collapsed to hand_off");
		expect(records.map((record) => record.chosen)).toEqual([
			"fix",
			"fix",
			"fix",
			"fix",
			"hand_off",
		]);
	});

	test("a shadow collapse records the hand-off and stops nothing", async () => {
		const records: CollapseRecord[] = [];
		const outcome = await runMuseFixLoop(
			scripted([...STALLED, [5, 0]], {
				drive,
				collapse: { mode: "shadow", onCollapse: (record) => records.push(record) },
			}),
		);
		expect(outcome.status).toBe("passed");
		expect(records.at(-1)?.chosen).toBe("hand_off");
	});

	test("with the collapse off nothing is asked and nothing changes", async () => {
		const outcome = await runMuseFixLoop(
			scripted([...STALLED, [5, 0]], {
				drive,
				collapse: {
					mode: "off",
					onCollapse: () => {
						throw new Error("must not be asked");
					},
				},
			}),
		);
		expect(outcome.status).toBe("passed");
	});
});

describe("both drivers", () => {
	test("reach the same outcome, round for round, when the fixer runs dry", async () => {
		const reviews = [
			[2, 5],
			[3, 3],
			[3, 3],
			[2, 4],
			[4, 1],
		] as const;
		const outcomes = await Promise.all(
			DRIVERS.map(([, drive]) => {
				let fixed = 0;
				return runMuseFixLoop(
					scripted(reviews, {
						drive,
						// The last review repeats forever, so the fixer must end the cycle.
						fix: async (_findings, head) =>
							fixed < 6
								? { ok: true, headSha: `h${++fixed}`, committed: true }
								: { ok: true, headSha: head, committed: false },
					}),
				);
			}),
		);
		const [plain, chart] = outcomes as [MuseFixLoopOutcome, MuseFixLoopOutcome];
		expect(plain.reason).toBe("fixer committed no changes for round 7");
		expect(chart).toEqual(plain);
	});
});

describe("the progress collapse", () => {
	test("independent signals multiply: a worse round after a long stall weighs heavily", () => {
		const stalled = { score: 3, open: 4 };
		const history = [stalled, stalled, stalled, stalled, { score: 2, open: 6 }];
		const decision = decideNextRound({ history, mode: "shadow" });
		expect(decision.evidence.map((item) => [item.source, item.factor.num])).toEqual([
			["more-findings", 2],
			["score-fell", 2],
			["stalled", 4],
		]);
		expect(describeCollapse(decision)).toStartWith(
			"round 5 collapsed to hand_off (fix 16%, hand_off 84%;",
		);
	});

	test("a review with no score never counts as a new best, nor resets the one seen", () => {
		const history = [
			{ score: 3, open: 4 },
			{ score: null, open: 4 },
			{ score: 3, open: 4 },
		];
		const decision = decideNextRound({ history, mode: "shadow" });
		expect(decision.evidence.map((item) => item.source)).toContain("stalled");
	});

	test("a new best score or a new low finding count resets the stall", () => {
		const history = [
			{ score: 2, open: 6 },
			{ score: 2, open: 6 },
			{ score: 2, open: 6 },
			{ score: 2, open: 6 },
			{ score: 2, open: 5 },
		];
		const decision = decideNextRound({ history, mode: "enforce" });
		expect(decision.chosen).toBe("fix");
		expect(decision.evidence.map((item) => item.source)).toEqual(["fewer-findings"]);
	});

	test("outside evidence can tip the collapse, and the record says where it came from", () => {
		const decision = decideNextRound({
			history: [{ score: 3, open: 2 }],
			mode: "shadow",
			extra: [{ branch: "hand_off", factor: { num: 4, den: 1 }, source: "model" }],
		});
		expect(decision.chosen).toBe("hand_off");
		expect(describeCollapse(decision)).toBe(
			"round 1 collapsed to hand_off (fix 43%, hand_off 57%; model; shadow)",
		);
	});

	test("reads the mode from the environment and keeps the fallback for anything else", () => {
		expect(collapseMode({ ULTRATHINK_COLLAPSE: " Enforce " }, "shadow")).toBe("enforce");
		expect(collapseMode({ ULTRATHINK_COLLAPSE: "off" }, "shadow")).toBe("off");
		expect(collapseMode({ ULTRATHINK_COLLAPSE: "yes" }, "shadow")).toBe("shadow");
		expect(collapseMode({}, "off")).toBe("off");
	});
});
