// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildCommentBody,
	buildSummary,
	diffHash,
	fetchViaGh,
	normalizeResult,
	parseArgs,
	REVIEW_COMMENT_MARKER,
	runReviewCli,
	severityCounts,
	type EmberReviewFn,
	type EmberReviewResult,
	type ReviewCliDeps,
} from "./cli.ts";
import type { Run } from "../mcp/redirect.ts";

const DIFF = "diff --git a/a.ts b/a.ts\n+const x = 1;\n";

interface FakeRun {
	run: Run;
	calls: string[][];
}

function fakeRun(handler: (argv: string[]) => { exitCode: number; stdout: string }): FakeRun {
	const calls: string[][] = [];
	const run: Run = (argv, _timeoutMs) => {
		calls.push([...argv]);
		return handler(argv);
	};
	return { run, calls };
}

function missingGhRun(): FakeRun {
	return fakeRun(() => ({ exitCode: 127, stdout: "" }));
}

function ghRun(): FakeRun {
	return fakeRun((argv) => {
		if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view") {
			return { exitCode: 0, stdout: JSON.stringify({ headRefOid: "abc123", baseRefName: "main" }) };
		}
		if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "diff") {
			return { exitCode: 0, stdout: DIFF };
		}
		return { exitCode: 1, stdout: "" };
	});
}

const GOOD: EmberReviewResult = {
	status: "completed",
	score: 3,
	confidence: 0.82,
	comments: [
		{ severity: "major", message: "off-by-one", file: "a.ts", line: 1 },
		{ severity: "minor", text: "unused var" },
	],
	model: "muse-test-1",
	headSha: "abc123",
};

function deps(core?: EmberReviewFn, run: Run = ghRun().run): ReviewCliDeps {
	return {
		run,
		loadCore: async () => core,
		readFile: () => DIFF,
		writeFile: () => {
			// no-op stub: tests that exercise writeFile provide their own deps
		},
	};
}

describe("parseArgs", () => {
	test("defaults are advisory (strict off, json off)", () => {
		expect(parseArgs([])).toEqual({ ok: true, args: { strict: false, json: false } });
	});

	test("--strict is explicit opt-in only", () => {
		const parsed = parseArgs(["--strict", "--json"]);
		expect(parsed).toEqual({ ok: true, args: { strict: true, json: true } });
	});

	test("parses --pr, --repo, --head-sha, --base, --diff-file, --summary-file", () => {
		const parsed = parseArgs([
			"--pr",
			"42",
			"--repo",
			"o/r",
			"--head-sha",
			"deadbeef",
			"--base",
			"main",
			"--diff-file",
			"d.patch",
			"--summary-file",
			"s.md",
		]);
		expect(parsed).toEqual({
			ok: true,
			args: {
				prNumber: 42,
				repo: "o/r",
				headSha: "deadbeef",
				baseRef: "main",
				diffFile: "d.patch",
				summaryFile: "s.md",
				strict: false,
				json: false,
			},
		});
	});

	test("rejects unknown flags, bad --pr, and valueless flags", () => {
		expect(parseArgs(["--bogus"])).toMatchObject({ ok: false });
		expect(parseArgs(["--pr", "no"])).toMatchObject({ ok: false });
		expect(parseArgs(["--pr", "0"])).toMatchObject({ ok: false });
		expect(parseArgs(["--pr"])).toMatchObject({ ok: false });
		expect(parseArgs(["--repo"])).toMatchObject({ ok: false });
	});
});

describe("skip paths (no binary needed)", () => {
	test("missing gh is a neutral skip with exit 0", async () => {
		const outcome = await runReviewCli(
			["--pr", "7"],
			deps(async () => GOOD, missingGhRun().run),
		);
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("skipped (neutral)");
		expect(outcome.stdout).toContain("gh unavailable");
	});

	test("no PR/diff source is a neutral skip with exit 0", async () => {
		const outcome = await runReviewCli(
			[],
			deps(async () => GOOD, missingGhRun().run),
		);
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("skipped (neutral)");
		expect(outcome.stdout).toContain("no PR/diff source");
	});

	test("missing core is a neutral skip with exit 0", async () => {
		const outcome = await runReviewCli(["--pr", "7"], deps(undefined));
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("skipped (neutral)");
		expect(outcome.stdout).toContain("Ember core unavailable");
	});

	test("a throwing core is a neutral skip, never a failure", async () => {
		const outcome = await runReviewCli(
			["--pr", "7"],
			deps(async () => {
				throw new Error("model unavailable");
			}),
		);
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("skipped (neutral)");
	});

	test("a failed-status core result is a neutral skip with exit 0", async () => {
		const outcome = await runReviewCli(
			["--pr", "7"],
			deps(async () => ({ ...GOOD, status: "failed", error: "timeout" })),
		);
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("skipped (neutral)");
		expect(outcome.stdout).toContain("timeout");
	});

	test("an out-of-scale score is never clamped into a verdict", async () => {
		const outcome = await runReviewCli(
			["--pr", "7"],
			deps(async () => ({ ...GOOD, score: 9 })),
		);
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("skipped (neutral)");
		expect(outcome.stdout).toContain("unusable result");
	});

	test("unreadable diff file is a neutral skip with exit 0", async () => {
		const outcome = await runReviewCli(["--diff-file", "missing.patch"], {
			run: ghRun().run,
			loadCore: async () => async () => GOOD,
			readFile: () => {
				throw new Error("nope");
			},
		});
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("skipped (neutral)");
		expect(outcome.stdout).toContain("diff file unreadable");
	});

	test("an unknown ULTRATHINK_REVIEW_MODEL is a neutral skip naming the variable", async () => {
		// No loadCore injected: the default core resolves models from deps.env
		// and fails closed before any completer (or binary) runs.
		const outcome = await runReviewCli(["--diff-file", "change.patch"], {
			run: ghRun().run,
			readFile: () => DIFF,
			env: { ULTRATHINK_REVIEW_MODEL: "muse-nope-9.9" },
		});
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("skipped (neutral)");
		expect(outcome.stdout).toContain("ULTRATHINK_REVIEW_MODEL");
		expect(outcome.stdout).toContain("muse-nope-9.9");
	});

	test("an unknown ULTRATHINK_REVIEW_FALLBACK_MODEL is a neutral skip naming the variable", async () => {
		const outcome = await runReviewCli(["--diff-file", "change.patch", "--json"], {
			run: ghRun().run,
			readFile: () => DIFF,
			env: { ULTRATHINK_REVIEW_FALLBACK_MODEL: "gpt-99" },
		});
		expect(outcome.code).toBe(0);
		const parsed = JSON.parse(outcome.stdout) as { skipped?: boolean; reason?: string };
		expect(parsed.skipped).toBe(true);
		expect(parsed.reason).toContain("ULTRATHINK_REVIEW_FALLBACK_MODEL");
	});
});

describe("advisory review output", () => {
	test("prints score, advisory confidence, counts, diff hash, model, and comments", async () => {
		const outcome = await runReviewCli(
			["--pr", "7"],
			deps(async () => GOOD),
		);
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("Score: 3/5");
		expect(outcome.stdout).toContain("Confidence (advisory): 0.82 (advisory)");
		expect(outcome.stdout).toContain("Comments: 2 (major: 1, minor: 1)");
		expect(outcome.stdout).toContain(diffHash(DIFF).slice(0, 12));
		expect(outcome.stdout).toContain("Model: muse-test-1");
		expect(outcome.stdout).toContain("Head: `abc123`");
		expect(outcome.stdout).toContain("[major] a.ts:1 - off-by-one");
		expect(outcome.stdout).toContain("[minor] unused var");
		expect(outcome.stdout).toContain("never gates merge");
	});

	test("a score of 0 still exits 0 by default (advisory)", async () => {
		const outcome = await runReviewCli(
			["--pr", "7"],
			deps(async () => ({ ...GOOD, score: 0 })),
		);
		expect(outcome.code).toBe(0);
		expect(outcome.stdout).toContain("Score: 0/5");
	});

	test("--strict exits 1 below 5 and 0 at 5, never for infra", async () => {
		const low = await runReviewCli(
			["--pr", "7", "--strict"],
			deps(async () => GOOD),
		);
		expect(low.code).toBe(1);
		const perfect = await runReviewCli(
			["--pr", "7", "--strict"],
			deps(async () => ({ ...GOOD, score: 5, comments: [] })),
		);
		expect(perfect.code).toBe(0);
		const infra = await runReviewCli(["--pr", "7", "--strict"], deps(undefined));
		expect(infra.code).toBe(0);
	});

	test("--json emits the machine-readable summary", async () => {
		const outcome = await runReviewCli(
			["--pr", "7", "--json"],
			deps(async () => GOOD),
		);
		expect(outcome.code).toBe(0);
		const parsed: unknown = JSON.parse(outcome.stdout);
		expect(typeof parsed).toBe("object");
		if (typeof parsed !== "object" || parsed === null) throw new Error("expected a JSON object");
		expect(parsed).toMatchObject({
			advisory: true,
			conclusion: "neutral",
			score: 3,
			confidence: 0.82,
			diffHash: diffHash(DIFF),
			model: "muse-test-1",
			headSha: "abc123",
		});
		const counts: unknown = "counts" in parsed ? parsed.counts : undefined;
		expect(counts).toMatchObject({ major: 1, minor: 1 });
	});

	test("--summary-file receives the check-run summary", async () => {
		let written: { path: string; content: string } | undefined;
		const outcome = await runReviewCli(["--pr", "7", "--summary-file", "s.md"], {
			run: ghRun().run,
			loadCore: async () => async () => GOOD,
			writeFile: (path, content) => {
				written = { path, content };
			},
		});
		expect(outcome.code).toBe(0);
		expect(written?.path).toBe("s.md");
		expect(written?.content).toContain("Score: 3/5");
	});

	test("usage errors exit 2 with usage on stderr", async () => {
		const outcome = await runReviewCli(
			["--bogus"],
			deps(async () => GOOD),
		);
		expect(outcome.code).toBe(2);
		expect(outcome.stderr).toContain("usage: ultrathink-review");
	});
});

describe("fetchViaGh", () => {
	test("calls gh pr view then gh pr diff with the PR number and repo", () => {
		const fake = ghRun();
		const fetched = fetchViaGh(fake.run, 7, "o/r");
		expect(fetched).toEqual({ diff: DIFF, headSha: "abc123", baseRef: "main" });
		expect(fake.calls[0]).toEqual([
			"gh",
			"pr",
			"view",
			"7",
			"--repo",
			"o/r",
			"--json",
			"headRefOid,baseRefName",
		]);
		expect(fake.calls[1]).toEqual(["gh", "pr", "diff", "7", "--repo", "o/r"]);
	});

	test("returns undefined when gh is missing", () => {
		expect(fetchViaGh(missingGhRun().run, 7, undefined)).toBeUndefined();
	});
});

describe("pure helpers", () => {
	test("diffHash is deterministic and diff-sensitive", () => {
		expect(diffHash(DIFF)).toBe(diffHash(DIFF));
		expect(diffHash(DIFF)).not.toBe(diffHash(`${DIFF}x`));
		expect(diffHash(DIFF)).toHaveLength(64);
	});

	test("severityCounts normalizes and buckets missing severities", () => {
		expect(severityCounts([{ severity: "Major" }, {}, { severity: "major" }])).toEqual({
			major: 2,
			unspecified: 1,
		});
	});

	test("normalizeResult accepts the expected shape and rejects the rest", () => {
		expect(normalizeResult(GOOD, "")).toMatchObject({ score: 3, confidence: 0.82 });
		expect(normalizeResult({ ...GOOD, score: 2.5 }, "")).toBeUndefined();
		expect(normalizeResult({ ...GOOD, confidence: 2 }, "")).toBeUndefined();
		expect(normalizeResult("nope", "")).toBeUndefined();
	});

	test("summary and comment marker support in-place updates", () => {
		const summary = buildSummary(GOOD, diffHash(DIFF));
		expect(summary).toContain("Score: 3/5");
		expect(summary).toContain("Confidence (advisory)");
		const body = buildCommentBody(GOOD, diffHash(DIFF));
		expect(body.startsWith(REVIEW_COMMENT_MARKER)).toBe(true);
		expect(body).toContain(summary.trim());
	});
});
