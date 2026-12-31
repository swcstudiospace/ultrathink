// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	MUSE_CHECK_NAME,
	MUSE_FIX_ACTION_ID,
	MUSE_SKIPPED_TITLE,
	museCheckConclusion,
	museCheckSummary,
	museSkippedSummary,
	parseMuseScore,
	postMuseCheck,
	postMuseSkippedCheck,
} from "./muse-check.ts";
import type { Run } from "./types.ts";

describe("parseMuseScore", () => {
	test.each([
		["Score: 5/5", 5],
		["score 4/5 overall", 4],
		["**Score:   0 / 5**", 0],
		["Muse review score: <b>3/5</b>", 3],
		["no score here", null],
		["Score: 7/5", null],
		["Score: five/5", null],
		["", null],
	])("%s -> %p", (body, expected) => {
		expect(parseMuseScore(body)).toBe(expected);
	});
});

describe("museCheckConclusion", () => {
	test("5 maps to success, anything else to failure", () => {
		expect(museCheckConclusion(5)).toBe("success");
		for (const score of [0, 1, 2, 3, 4]) expect(museCheckConclusion(score)).toBe("failure");
		expect(museCheckConclusion(null)).toBe("failure");
	});
});

describe("museCheckSummary", () => {
	test("embeds the score x/5 and the finding count", () => {
		expect(museCheckSummary({ score: 5, comments: [] })).toContain("5/5");
		expect(museCheckSummary({ score: 5, comments: [] })).toContain("0 finding");
		const summary = museCheckSummary({ score: 4, comments: [{ body: "a" }, { body: "b" }] });
		expect(summary).toContain("4/5");
		expect(summary).toContain("2 finding");
		expect(museCheckSummary({ score: 4, comments: [{ body: "a" }] })).toContain("1 finding");
		expect(museCheckSummary({ score: null, comments: [] })).toContain("no score");
	});
});

describe("postMuseCheck", () => {
	function fakeRun(exitCode = 0, stderr = "") {
		const calls: { argv: string[]; stdin?: string }[] = [];
		const run: Run = (argv, opts) => {
			calls.push({ argv, stdin: opts?.stdin });
			return { exitCode, stdout: "{}", stderr };
		};
		return { run, calls };
	}

	test("posts success for score 5 and failure otherwise", () => {
		const passing = fakeRun();
		expect(
			postMuseCheck({
				run: passing.run,
				cwd: "/repo",
				repo: "acme/app",
				headSha: "abc123",
				review: { score: 5, comments: [] },
				gateScore: 5,
			}),
		).toEqual({ ok: true });
		const passPayload = JSON.parse(passing.calls[0]?.stdin ?? "{}");
		expect(passing.calls[0]?.argv).toEqual([
			"gh",
			"api",
			"repos/acme/app/check-runs",
			"--method",
			"POST",
			"--input",
			"-",
		]);
		expect(passPayload).toMatchObject({
			name: MUSE_CHECK_NAME,
			head_sha: "abc123",
			status: "completed",
			conclusion: "success",
		});
		expect(passPayload.output.summary).toContain("5/5");

		const failing = fakeRun();
		expect(
			postMuseCheck({
				run: failing.run,
				cwd: "/repo",
				repo: "acme/app",
				headSha: "abc123",
				review: { score: 4, comments: [{ body: "race in cache write" }] },
				gateScore: 4,
			}),
		).toEqual({ ok: true });
		const failPayload = JSON.parse(failing.calls[0]?.stdin ?? "{}");
		expect(failPayload.conclusion).toBe("failure");
		expect(failPayload.output.summary).toContain("4/5");
		expect(failPayload.output.summary).toContain("1 finding");
	});

	test("a failing review with findings offers the Fix with Muse action; a pass does not", () => {
		const failing = fakeRun();
		postMuseCheck({
			run: failing.run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 4, comments: [{ body: "race in cache write" }] },
			gateScore: 4,
		});
		const failPayload = JSON.parse(failing.calls[0]?.stdin ?? "{}");
		expect(failPayload.actions).toEqual([
			{
				label: "Fix with Muse",
				description: "Run the Muse fix loop on this PR",
				identifier: MUSE_FIX_ACTION_ID,
			},
		]);
		const passing = fakeRun();
		postMuseCheck({
			run: passing.run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
			gateScore: 5,
		});
		expect(JSON.parse(passing.calls[0]?.stdin ?? "{}").actions).toBeUndefined();
	});

	test("a failed review (no score) posts failure", () => {
		const { run, calls } = fakeRun();
		expect(
			postMuseCheck({
				run,
				cwd: "/repo",
				repo: "acme/app",
				headSha: "abc123",
				review: { score: null, comments: [] },
				gateScore: null,
			}),
		).toEqual({ ok: true });
		expect(JSON.parse(calls[0]?.stdin ?? "{}").conclusion).toBe("failure");
	});

	test("open comments fail the check at 5/5 when the gate requires none (F-18)", () => {
		const blocked = fakeRun();
		postMuseCheck({
			run: blocked.run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [{ body: "nit" }] },
			gateScore: 5,
			requireNoComments: true,
		});
		const blockedPayload = JSON.parse(blocked.calls[0]?.stdin ?? "{}");
		expect(blockedPayload.conclusion).toBe("failure");
		expect(blockedPayload.output.summary).toContain("open comments block the gate");
		const allowed = fakeRun();
		postMuseCheck({
			run: allowed.run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [{ body: "nit" }] },
			gateScore: 5,
		});
		expect(JSON.parse(allowed.calls[0]?.stdin ?? "{}").conclusion).toBe("success");
	});

	test("a score-less verdict review is judged by its verdict (F-20)", () => {
		const pass = fakeRun();
		postMuseCheck({
			run: pass.run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: null, comments: [], verdict: "pass" },
			gateScore: null,
		});
		expect(JSON.parse(pass.calls[0]?.stdin ?? "{}").conclusion).toBe("success");
		const fail = fakeRun();
		postMuseCheck({
			run: fail.run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: null, comments: [], verdict: "fail" },
			gateScore: null,
		});
		expect(JSON.parse(fail.calls[0]?.stdin ?? "{}").conclusion).toBe("failure");
		const blocked = fakeRun();
		postMuseCheck({
			run: blocked.run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: null, comments: [{ body: "finding" }], verdict: "pass" },
			gateScore: null,
			requireNoComments: true,
		});
		expect(JSON.parse(blocked.calls[0]?.stdin ?? "{}").conclusion).toBe("failure");
	});

	test("a gh api failure returns ok:false", () => {
		const { run } = fakeRun(1, "Validation Failed");
		const result = postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
			gateScore: 5,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("Validation Failed");
	});
});

describe("postMuseCheck gateScore (one truth, ULTRATHINK-56)", () => {
	function fakeRun() {
		const calls: { argv: string[]; stdin?: string }[] = [];
		const run: Run = (argv, opts) => {
			calls.push({ argv, stdin: opts?.stdin });
			return { exitCode: 0, stdout: "{}", stderr: "" };
		};
		return { run, calls };
	}

	test("self-assessed 5/5 with a driver score below 5 concludes failure, matching the gate", () => {
		const { run, calls } = fakeRun();
		expect(
			postMuseCheck({
				run,
				cwd: "/repo",
				repo: "acme/app",
				headSha: "abc123",
				review: { score: 5, comments: [{ body: "unfixed major" }] },
				gateScore: 4.5,
			}),
		).toEqual({ ok: true });
		const payload = JSON.parse(calls[0]?.stdin ?? "{}");
		expect(payload.conclusion).toBe("failure");
		expect(payload.output.title).toContain("4.5/5");
		expect(payload.output.summary).toContain("4.5/5");
		// F-4: count/text stay coherent under divergence (self 5 + 1 comment
		// vs judged 4.5): the count names the comment, and the divergent
		// self-assessment is labeled as such, never presented as the verdict.
		expect(payload.output.summary).toContain("1 finding");
		expect(payload.output.summary).toContain("reviewer self-assessed 5/5");
		expect(payload.actions?.[0]?.identifier).toBe(MUSE_FIX_ACTION_ID);
	});

	test("self-assessed below 5 with a driver score of 5 concludes success", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 4, comments: [] },
			gateScore: 5,
		});
		const payload = JSON.parse(calls[0]?.stdin ?? "{}");
		expect(payload.conclusion).toBe("success");
		expect(payload.output.title).toContain("5/5");
		expect(payload.actions).toBeUndefined();
	});

	test("a null gate score concludes failure even when the reviewer self-assessed 5", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
			gateScore: null,
		});
		expect(JSON.parse(calls[0]?.stdin ?? "{}").conclusion).toBe("failure");
	});

	test("F-19: shadow mode fails closed even at a self-assessed 5/5", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
			gateScore: 5,
			gateScoreSource: "reviewer",
			gateMode: "shadow",
		});
		const payload = JSON.parse(calls[0]?.stdin ?? "{}");
		expect(payload.conclusion).toBe("failure");
		expect(payload.output.title).toContain("shadow - fails closed");
		expect(payload.output.summary).toContain("shadow mode: this check fails closed");
	});

	test("F-19: shadow mode fails closed whatever the judged score, driver 5 included", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
			gateScore: 5,
			gateScoreSource: "driver",
			gateMode: "shadow",
		});
		expect(JSON.parse(calls[0]?.stdin ?? "{}").conclusion).toBe("failure");
	});

	test("F-19: gate mode named explicitly still judges the driver score (5 succeeds)", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 4, comments: [] },
			gateScore: 5,
			gateScoreSource: "driver",
			gateMode: "gate",
		});
		const payload = JSON.parse(calls[0]?.stdin ?? "{}");
		expect(payload.conclusion).toBe("success");
		expect(payload.output.summary).not.toContain("fails closed");
	});

	test("a gate score omitted at runtime (undefined) fails closed as null, never as the self-assessed score", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
			gateScore: undefined as unknown as number,
		});
		const payload = JSON.parse(calls[0]?.stdin ?? "{}");
		expect(payload.conclusion).toBe("failure");
		expect(payload.output.title).toBe("Muse review failed");
		expect(payload.output.summary).toContain("no score");
		expect(payload.output.summary).not.toContain("undefined");
		expect(payload.output.title).not.toContain("undefined");
	});

	test("a null gate score with a non-null self-assessed score still appends the failure reason", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [], error: "review leg exploded" },
			gateScore: null,
		});
		const payload = JSON.parse(calls[0]?.stdin ?? "{}");
		expect(payload.output.title).toBe("Muse review failed");
		expect(payload.output.summary).toContain("review leg exploded");
	});

	test("F-4: judged by the ledger, the count is the ledger open count - not raw comments", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			// Self-assessed 5/5, no reviewer comments, but the ledger that
			// produced the judged 4.5 carries 1 open minor.
			review: {
				score: 5,
				comments: [],
				driverScore: {
					score: 4.5,
					rubricVersion: "v2",
					openBlockers: 0,
					openMajors: 0,
					openMinors: 1,
					openNits: 0,
					minorDeduction: 0.5,
					caps: [],
					missingStages: [],
					stagesComplete: true,
				},
			},
			gateScore: 4.5,
			gateScoreSource: "driver",
		});
		const payload = JSON.parse(calls[0]?.stdin ?? "{}");
		expect(payload.conclusion).toBe("failure");
		expect(payload.output.summary).toContain("4.5/5");
		expect(payload.output.summary).toContain("1 finding");
		expect(payload.output.summary).not.toContain("0 finding");
		expect(payload.actions?.[0]?.identifier).toBe(MUSE_FIX_ACTION_ID);
	});

	test("F-8: a reviewer score equal by value to the driver score takes the comment count, not the ledger count", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: {
				score: 4,
				comments: [{ body: "a" }, { body: "b" }],
				driverScore: {
					score: 4,
					rubricVersion: "v2",
					openBlockers: 0,
					openMajors: 0,
					openMinors: 3,
					openNits: 0,
					minorDeduction: 1,
					caps: [],
					missingStages: [],
					stagesComplete: true,
				},
			},
			gateScore: 4,
			gateScoreSource: "reviewer",
		});
		const payload = JSON.parse(calls[0]?.stdin ?? "{}");
		expect(payload.output.summary).toContain("4/5");
		expect(payload.output.summary).toContain("2 findings");
		expect(payload.output.summary).not.toContain("3 findings");
	});
});

describe("postMuseSkippedCheck", () => {
	function fakeRun(exitCode = 0, stderr = "") {
		const calls: { argv: string[]; stdin?: string }[] = [];
		const run: Run = (argv, opts) => {
			calls.push({ argv, stdin: opts?.stdin });
			return { exitCode, stdout: "{}", stderr };
		};
		return { run, calls };
	}

	test("posts action_required with the labeled skipped output and no score", () => {
		const { run, calls } = fakeRun();
		expect(
			postMuseSkippedCheck({
				run,
				cwd: "/repo",
				repo: "acme/app",
				headSha: "abc123",
				reason: "no review credentials available for any hierarchy leg",
			}),
		).toEqual({ ok: true });
		const payload = JSON.parse(calls[0]?.stdin ?? "{}");
		expect(payload).toMatchObject({
			name: MUSE_CHECK_NAME,
			head_sha: "abc123",
			status: "completed",
			conclusion: "action_required",
		});
		expect(payload.output.title).toBe(MUSE_SKIPPED_TITLE);
		expect(payload.output.summary).toContain(
			"no review credentials available for any hierarchy leg",
		);
		expect(payload.output.summary).toContain("Manual review required");
		// Honest degraded: never a fabricated score, never a pass-shaped conclusion.
		expect(payload.output.summary).not.toMatch(/\d\/5/);
		expect(payload.output.summary).not.toContain("Muse review:");
		expect(payload.conclusion).not.toBe("success");
		expect(payload.actions).toBeUndefined();
	});

	test("museSkippedSummary names the reason and denies being a review", () => {
		const line = museSkippedSummary("secrets unavailable for this PR origin");
		expect(line).toContain("review skipped: secrets unavailable for this PR origin");
		expect(line).toContain("no score");
		expect(line).toContain("not a passing review");
	});

	test("a gh api failure returns ok:false (same contract as postMuseCheck)", () => {
		const { run } = fakeRun(1, "Resource not accessible by integration");
		const result = postMuseSkippedCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			reason: "no credentials",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("Resource not accessible by integration");
	});
});

describe("postMuseCheck work order text", () => {
	function fakeRun() {
		const calls: { argv: string[]; stdin?: string }[] = [];
		const run: Run = (argv, opts) => {
			calls.push({ argv, stdin: opts?.stdin });
			return { exitCode: 0, stdout: "{}", stderr: "" };
		};
		return { run, calls };
	}

	test("carries the escalation text in the check output when given", () => {
		const { run, calls } = fakeRun();
		const posted = postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "a".repeat(40),
			review: { score: 3, comments: [{ body: "bad" }] },
			gateScore: 3,
			workOrderText: "Escalated.\n\n<!-- muse:work-order:v1 {} -->",
		});
		expect(posted.ok).toBe(true);
		const payload = JSON.parse(calls[0]?.stdin ?? "{}") as {
			output?: { text?: string };
		};
		expect(payload.output?.text).toContain("muse:work-order:v1");
	});

	test("carries the KB request marker alongside the work-order text (Greptile-Parity Phase 3)", () => {
		const { run, calls } = fakeRun();
		const posted = postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "a".repeat(40),
			review: { score: 5, comments: [] },
			gateScore: 5,
			kbRequestText: '<!-- muse:kb-request:v1 {"repo":"acme/app"} -->',
		});
		expect(posted.ok).toBe(true);
		const payload = JSON.parse(calls[0]?.stdin ?? "{}") as {
			output?: { text?: string };
		};
		expect(payload.output?.text).toContain("muse:kb-request:v1");
	});

	test("omits output text entirely without an escalation", () => {
		const { run, calls } = fakeRun();
		postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "a".repeat(40),
			review: { score: 5, comments: [] },
			gateScore: 5,
		});
		const payload = JSON.parse(calls[0]?.stdin ?? "{}") as { output?: object };
		expect(payload.output).not.toHaveProperty("text");
	});
});
