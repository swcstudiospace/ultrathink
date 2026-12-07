// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { Github } from "./github.ts";
import { runMuseCiReview } from "./muse-ci.ts";
import type { postMuseCheck } from "./muse-check.ts";
import { DEFAULT_SHIP_CONFIG, type PrStatus, type ReviewResult, type Run } from "./types.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function result(over: Partial<ReviewResult>): ReviewResult {
	return {
		source: "cli",
		status: "completed",
		score: 5,
		comments: [],
		headSha: SHA_A,
		at: 1_000,
		...over,
	};
}

function status(over: Partial<PrStatus> = {}): PrStatus {
	return {
		state: "OPEN",
		headSha: SHA_A,
		mergeable: "MERGEABLE",
		checks: "passing",
		url: "u",
		...over,
	};
}

/** Scripted run for the fix path: muse exec ok, a dirty tree, each commit lands on a fresh sha, push ok. */
function fixRun(): { run: Run; calls: string[][] } {
	const calls: string[][] = [];
	let commits = 0;
	const run: Run = (argv) => {
		calls.push(argv);
		if (argv[0] === "git" && argv[1] === "status")
			return { exitCode: 0, stdout: " M f.ts\n", stderr: "" };
		if (argv[0] === "git" && argv[1] === "rev-parse") {
			commits++;
			return { exitCode: 0, stdout: `${String(commits).padStart(40, "c")}\n`, stderr: "" };
		}
		return { exitCode: 0, stdout: "", stderr: "" };
	};
	return { run, calls };
}

function harness(over: {
	reviews: ((headSha: string) => ReviewResult)[];
	statuses?: PrStatus[];
	postOk?: boolean;
	armResult?: { ok: true; merged: boolean } | { ok: false; error: string };
}) {
	const statuses = over.statuses ?? [status()];
	let statusCalls = 0;
	const github = {
		prStatus: () => statuses[Math.min(statusCalls++, statuses.length - 1)],
	} as unknown as Github;
	let reviewCalls = 0;
	const review = async (headSha: string) =>
		over.reviews[Math.min(reviewCalls++, over.reviews.length - 1)]?.(headSha) as ReviewResult;
	const posted: { headSha: string; score: number | null }[] = [];
	const postCheck = ((input: { headSha: string; review: ReviewResult }) => {
		posted.push({ headSha: input.headSha, score: input.review.score });
		return over.postOk === false
			? { ok: false as const, error: "gh api down" }
			: { ok: true as const };
	}) as unknown as typeof postMuseCheck;
	const armed: number[] = [];
	const armAutoMerge = (input: { prNumber: number }) => {
		armed.push(input.prNumber);
		return over.armResult ?? { ok: true as const, merged: false };
	};
	return { github, review, postCheck, armAutoMerge, posted, armed };
}

const base = {
	cwd: "/repo",
	repo: "acme/app",
	prNumber: 7,
	headRef: "feat/x",
	config: DEFAULT_SHIP_CONFIG,
};
const pass = (headSha: string) => result({ score: 5, comments: [], headSha });

describe("runMuseCiReview", () => {
	test("a first-round 5/5 posts the verdict and arms auto-merge", async () => {
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		expect(h.posted).toEqual([{ headSha: SHA_A, score: 5 }]);
		expect(h.armed).toEqual([7]);
	});

	test("an already-merged arm reports merged", async () => {
		const h = harness({ reviews: [pass], armResult: { ok: true, merged: true } });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("merged");
	});

	test("a failing round is fixed, pushed and re-reviewed to a pass", async () => {
		const { run, calls } = fixRun();
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			reviews: [
				(headSha) => result({ score: 3, comments: [{ body: "fix this" }], headSha }),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("armed");
		expect(out.rounds).toHaveLength(2);
		expect(
			calls.some((argv) => argv[0] === "git" && argv[1] === "push" && argv[3] === "HEAD:feat/x"),
		).toBe(true);
		expect(h.posted).toEqual([{ headSha: fixedSha, score: 5 }]);
	});

	test("a failed review (auth) still posts its verdict and never arms", async () => {
		const h = harness({
			reviews: [
				() => result({ status: "failed", score: null, error: "MUSE_OAUTH_TOKEN is not set" }),
			],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("failed");
		if (out.status === "failed") expect(out.reason).toContain("MUSE_OAUTH_TOKEN");
		expect(h.posted).toEqual([{ headSha: SHA_A, score: null }]);
		expect(h.armed).toEqual([]);
	});

	test("an unpostable verdict blocks everything (REQ-MR-05)", async () => {
		const h = harness({ reviews: [pass], postOk: false });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("failed");
		if (out.status === "failed")
			expect(out.reason).toContain("verdict check run could not be posted");
		expect(h.armed).toEqual([]);
	});

	test("passing review with failing CI is blocked, never armed", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "failing" })],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("CI checks failing");
		expect(h.armed).toEqual([]);
	});

	test("passing review with pending CI arms auto-merge (GitHub holds the merge)", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "pending" })],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		expect(h.armed).toEqual([7]);
	});

	test("the uncapped fix loop runs past 10 rounds and stops at convergence, never arming", async () => {
		const { run: baseRun } = fixRun();
		let commits = 0;
		const run: Run = (argv) => {
			if (argv[0] === "git" && argv[1] === "rev-parse") commits++;
			if (argv[0] === "git" && argv[1] === "status" && commits >= 12)
				return { exitCode: 0, stdout: "", stderr: "" };
			return baseRun(argv);
		};
		const fail = (headSha: string) => result({ score: 2, comments: [{ body: "wrong" }], headSha });
		const h = harness({ reviews: [fail], statuses: [status(), status({ headSha: SHA_B })] });
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("blocked");
		// No round cap: 12 productive fix rounds ran; the loop stopped when the
		// fixer had nothing left to commit (initial review + 12 re-reviews).
		expect(out.rounds).toHaveLength(13);
		expect(h.armed).toEqual([]);
	});
});
