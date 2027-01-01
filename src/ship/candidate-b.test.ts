// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { AbsoluteCheckVerdict } from "./absolute-check.ts";
import { runMuseFixLoop } from "./muse-fix-loop.ts";
import type { ReviewComment, ReviewResult } from "./types.ts";

const comment = (body: string, severity: string, findingId: string): ReviewComment => ({
	body,
	severity,
	findingId,
});

const completed = (score: number, comments: ReviewComment[], headSha: string): ReviewResult => ({
	source: "cli",
	status: "completed",
	score,
	comments,
	headSha,
	at: 1,
});

/** The merge gate's review side, as in muse-fix-loop.test.ts: 5/5 with no open comments. */
const passes = (result: ReviewResult): boolean =>
	result.status === "completed" && (result.score ?? 0) >= 5 && result.comments.length === 0;

const verdict = (
	headSha: string,
	passed: boolean,
	failingChecks: string[] = [],
): AbsoluteCheckVerdict => ({
	headSha,
	passed,
	failingChecks,
	headFailing: failingChecks,
	headCheckRuns: 3,
	baselineRed: ["Build"],
	carryOvers: [],
	samples: [],
	qualifyAt: 4,
	evaluatedAt: "2027-01-01T00:00:00Z",
});

describe("candidate B in the fix loop (adopted 2027-01-01)", () => {
	test("a quiet round stops the loop on a passed absolute check - no fix is requested", async () => {
		let fixes = 0;
		let checks = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			// Round 1 scores 4/5 on a lone minor: no new blocker/major - quiet.
			initial: completed(4, [comment("src/x.ts: minor wart", "minor", "f-minor")], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => completed(5, [], headSha),
			fix: async () => {
				fixes++;
				return { ok: true, headSha: "h1", committed: true };
			},
			passes,
			absoluteCheck: async (headSha) => {
				checks++;
				return verdict(headSha, true);
			},
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.candidateB?.round).toBe(1);
		expect(outcome.candidateB?.verdict.passed).toBe(true);
		expect(outcome.rounds).toHaveLength(1);
		expect(fixes).toBe(0);
		expect(checks).toBe(1);
	});

	test("a quiet round whose absolute check fails settles needs-fixes naming the checks", async () => {
		let fixes = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, [comment("src/x.ts: a nit", "nit", "f-nit")], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => completed(5, [], headSha),
			fix: async () => {
				fixes++;
				return { ok: true, headSha: "h1", committed: true };
			},
			passes,
			absoluteCheck: async (headSha) => verdict(headSha, false, ["Unit tests"]),
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.reason).toContain("Unit tests");
		expect(outcome.candidateB?.verdict.passed).toBe(false);
		expect(fixes).toBe(0);
	});

	test("a round raising a NEW blocker is not quiet: the baseline loop runs and the check is never consulted", async () => {
		let checks = 0;
		let fixes = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(3, [comment("src/x.ts: blocker", "blocker", "f-block")], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => completed(5, [], headSha),
			fix: async () => {
				fixes++;
				return { ok: true, headSha: "h1", committed: true };
			},
			passes,
			absoluteCheck: async (headSha) => {
				checks++;
				return verdict(headSha, true);
			},
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.candidateB).toBeUndefined();
		expect(checks).toBe(0);
		expect(fixes).toBe(1);
	});

	test("a stale re-raise of an old blocker does not restart discriminating rounds", async () => {
		// Round 1 raises blocker f-block (new - not quiet) and is fixed.
		// Round 2 re-raises f-block verbatim (the driver's known stale
		// re-raise) beside a new minor: quiet, so the absolute check at the
		// final head decides - and catches nothing beyond the baseline.
		let fixes = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(3, [comment("src/x.ts: blocker", "blocker", "f-block")], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async () =>
				completed(
					4,
					[
						comment("src/x.ts: blocker", "blocker", "f-block"),
						comment("src/y.ts: minor wart", "minor", "f-minor"),
					],
					"h1",
				),
			fix: async () => {
				fixes++;
				return { ok: true, headSha: "h1", committed: true };
			},
			passes,
			absoluteCheck: async (headSha) => verdict(headSha, true),
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.candidateB?.round).toBe(2);
		expect(fixes).toBe(1);
		expect(outcome.rounds).toHaveLength(2);
	});

	test("a finding escalated in severity is new, not a stale re-raise (F-30)", async () => {
		// Round 1 raises f-x as a minor; the round is quiet but the
		// absolute check is unavailable, so the baseline loop fixes.
		// Round 2 re-raises f-x as a BLOCKER: an escalation, so the round
		// is NOT quiet - the check is not consulted again and another fix
		// round runs. Round 3 passes outright.
		let checks = 0;
		let fixes = 0;
		const rounds = [
			completed(3, [comment("src/x.ts: wart, now serious", "blocker", "f-x")], "h1"),
			completed(5, [], "h2"),
		];
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, [comment("src/x.ts: wart", "minor", "f-x")], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async () => rounds.shift() as ReviewResult,
			fix: async () => {
				fixes++;
				return { ok: true, headSha: `h${fixes}`, committed: true };
			},
			passes,
			absoluteCheck: async (headSha) => {
				checks++;
				return checks === 1 ? undefined : verdict(headSha, true);
			},
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.candidateB).toBeUndefined();
		expect(fixes).toBe(2);
		expect(checks).toBe(1);
	});

	test("an unavailable absolute check falls back to the baseline loop for that round", async () => {
		let fixes = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, [comment("src/x.ts: minor wart", "minor", "f-minor")], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => completed(5, [], headSha),
			fix: async () => {
				fixes++;
				return { ok: true, headSha: "h1", committed: true };
			},
			passes,
			absoluteCheck: async () => undefined,
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.candidateB).toBeUndefined();
		expect(fixes).toBe(1);
	});

	test("the round cap keeps precedence: a quiet round at the cap hands off capped, unchecked", async () => {
		let checks = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, [comment("src/x.ts: minor wart", "minor", "f-minor")], "h0"),
			headSha: "h0",
			now: () => 7,
			maxRounds: 1,
			review: async (headSha) => completed(5, [], headSha),
			fix: async () => ({ ok: true, headSha: "h1", committed: true }),
			passes,
			absoluteCheck: async (headSha) => {
				checks++;
				return verdict(headSha, true);
			},
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.capped).toBe(true);
		expect(outcome.candidateB).toBeUndefined();
		// The cap settles in the baseline judgement, so the absolute check
		// is never fetched for a verdict precedence would discard (F-6/F-7).
		expect(checks).toBe(0);
	});

	test("without an absoluteCheck port the loop is the baseline loop, quiet rounds included", async () => {
		let fixes = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, [comment("src/x.ts: minor wart", "minor", "f-minor")], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => completed(5, [], headSha),
			fix: async () => {
				fixes++;
				return { ok: true, headSha: "h1", committed: true };
			},
			passes,
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.candidateB).toBeUndefined();
		expect(fixes).toBe(1);
	});
});
