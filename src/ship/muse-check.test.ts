// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildMuseCheckPayload,
	isCheckAuthFailure,
	isGitAuthFailure,
	MUSE_CHECK_NAME,
	MUSE_FIX_ACTION_ID,
	museCheckConclusion,
	museCheckSummary,
	parseMuseScore,
	postMuseCheck,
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

function fakeRunTop(exitCode = 0, stderr = "") {
	const calls: { argv: string[]; stdin?: string }[] = [];
	const run: Run = (argv, opts) => {
		calls.push({ argv, stdin: opts?.stdin });
		return { exitCode, stdout: "{}", stderr };
	};
	return { run, calls };
}

describe("postMuseCheck", () => {
	const fakeRun = fakeRunTop;

	test("posts success for score 5 and failure otherwise", () => {
		const passing = fakeRun();
		expect(
			postMuseCheck({
				run: passing.run,
				cwd: "/repo",
				repo: "acme/app",
				headSha: "abc123",
				review: { score: 5, comments: [] },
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
			}),
		).toEqual({ ok: true });
		expect(JSON.parse(calls[0]?.stdin ?? "{}").conclusion).toBe("failure");
	});

	test("a gh api failure returns ok:false", () => {
		const { run } = fakeRun(1, "Validation Failed");
		const result = postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("Validation Failed");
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
		});
		const payload = JSON.parse(calls[0]?.stdin ?? "{}") as { output?: object };
		expect(payload.output).not.toHaveProperty("text");
	});
});

describe("isCheckAuthFailure", () => {
	test.each([
		['{"message":"Bad credentials (HTTP 401)","documentation_url":"https://docs.github.com/rest"}', true],
		['{"message":"Bad credentials"}', false],
		["gh: Bad credentials (HTTP 401)", true],
		["gh: Bad credentials", false],
		["GraphQL: Bad credentials", false],
		["HTTP 401: Unauthorized", false],
		["gh: This installation has been revoked", false],
		["gh: token expired", false],
		["unauthorized", false],
		["status 401", false],
		// F-12 (round 2): ONLY gh's first output unit counts. Structured
		// shapes on line 2+ are echoed/PR-controlled bodies, never auth
		// evidence; a whole-text pretty JSON object starting on line 1 does.
		["gh: Validation Failed\nBad credentials (HTTP 401)", false],
		["a\nb\nc\nd\ne\nBad credentials (HTTP 401)", false],
		// F-19: ONLY the first non-empty line counts; any prefix/context
		// line before the shape makes it echoed/PR-controlled evidence.
		['gh: Validation Failed\n{"message":"Bad credentials (HTTP 401)","status":"401"}', false],
		['warn\nwarn2\n{\n"message":"Bad credentials (HTTP 401)"\n}', false],
		// A pretty multi-line object whose `{` is alone on line 1 DOES
		// count when it is gh's first output unit (whole object parses),
		// provided its message carries the (HTTP 401) qualifier (F-19).
		['{\n  "message": "Bad credentials (HTTP 401)",\n  "status": "401"\n}', true],
		['{\n"message":"Bad credentials (HTTP 401)"\n} extra-log-line', true],
		["gh: Bad credentials (HTTP 401)\nextra", true],
		// F-19: warning-prefixed anchored lines are hook-echoable and
		// never count; only a first-line anchored shape does.
		["generic prefix\ngh: Bad credentials (HTTP 401)", false],
		["warning: hook output\ngh: Bad credentials (HTTP 401)", false],
		["warning: one\nwarning: two\nGraphQL: Bad credentials (HTTP 401)", false],
		// F-20: beyond the first 3 non-empty lines, anchored/JSON shapes
		// are echoed/PR-controlled content - never auth evidence.
		["a\nb\nc\nd\ngh: Bad credentials (HTTP 401)", false],
		['x\nx\nx\nx\n{\n"message":"Bad credentials"\n}', false],
		[`${"x".repeat(250)} Bad credentials (HTTP 401)`, false],
		["Bad credentials (HTTP 401)", false],
		["gh: Validation Failed", false],
		["connect: network is unreachable", false],
		["", false],
		// F-4: a bare 401 (count/id echoed in an error body) is not an auth context.
		["processed 401 comments; run id 40142", false],
		["gh: Validation Failed (status 401)", false],
	])("%s -> %p", (text, expected) => {
		expect(isCheckAuthFailure(text)).toBe(expected);
	});
});

describe("isGitAuthFailure (F-5)", () => {
	test.each([
		["fatal: Authentication failed for 'https://github.com/acme/app.git/'", true],
		// F-12: remote: lines are hook-echoable (git prefixes hook output
		// with remote:), so only git's own fatal: line counts.
		["remote: Invalid username or password", false],
		["remote: Authentication failed", false],
		["gh: Bad credentials (HTTP 401)", false],
		["error: failed to push some refs", false],
		[
			"error: failed to push some refs\nremote: Authentication failed for 'https://github.com/acme/app.git/'\nfatal: Authentication failed for 'https://github.com/acme/app.git/'",
			true,
		],
		["  remote: Invalid username or password", false],
		// F-10: bare phrases, prompt echoes, and mid-line markers are
		// echoed/PR-controlled content, never git's own anchored lines.
		["Invalid username or password", false],
		["Password for 'https://github.com': Invalid username or password", false],
		["some echoed Authentication failed text", false],
		["echo fatal: Authentication failed for 'https://github.com/acme/app.git/'", false],
		["test fixture printed: remote: Invalid username or password", false],
	])("%s -> %p", (text, expected) => {
		expect(isGitAuthFailure(text)).toBe(expected);
	});
});

describe("buildMuseCheckPayload", () => {
	test("is the byte-identical body postMuseCheck sends", () => {
		const input = {
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 4, comments: [{ body: "race in cache write" }] },
			workOrderText: "muse:work-order:v1 escalate",
		};
		const { run, calls } = fakeRunTop();
		postMuseCheck({ run, ...input });
		expect(calls[0]?.stdin).toBe(buildMuseCheckPayload(input));
	});
});

describe("postMuseCheck auth label", () => {
	test("a credential rejection carries authFailure for the retry path", () => {
		const { run } = fakeRunTop(1, "gh: Bad credentials (HTTP 401)");
		const result = postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.authFailure).toBe(true);
			expect(result.error).toContain("Bad credentials");
		}
	});

	test("a pretty-printed JSON error body surfaces its message, not '{' (F-11)", () => {
		const run: Run = () => ({
			exitCode: 1,
			stdout: "",
			stderr: '{\n  "message": "Bad credentials (HTTP 401)",\n  "status": "401"\n}',
		});
		const result = postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Bad credentials");
			expect(result.error).not.toBe("{");
			expect(result.authFailure).toBe(true);
		}
	});

	test("an auth phrase on stdout alone never sets authFailure (F-11)", () => {
		const run: Run = () => ({
			exitCode: 1,
			stdout: "gh: Bad credentials (HTTP 401)",
			stderr: "",
		});
		const result = postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			// F-11: stdout never drives auth and is never display text.
			expect(result.authFailure).toBeUndefined();
			expect(result.error).toBe("gh api check-runs failed");
			expect(result.error).not.toContain("Bad credentials");
		}
	});

	test("a non-auth failure has no authFailure flag", () => {
		const { run } = fakeRunTop(1, "gh: Validation Failed");
		const result = postMuseCheck({
			run,
			cwd: "/repo",
			repo: "acme/app",
			headSha: "abc123",
			review: { score: 5, comments: [] },
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.authFailure).toBeUndefined();
	});
});
