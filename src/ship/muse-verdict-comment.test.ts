// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	computeDriverScore,
	createLedger,
	parseLedgerFromComment,
	reconcileRound,
} from "./findings.ts";
import {
	buildVerdictComment,
	MUSE_VERDICT_MARKER,
	readVerdictCommentBody,
	upsertVerdictComment,
} from "./muse-verdict-comment.ts";
import type { ReviewResult, Run } from "./types.ts";

const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);

function result(over: Partial<ReviewResult>): ReviewResult {
	return {
		source: "cli",
		status: "completed",
		score: 5,
		comments: [],
		headSha: SHA,
		at: 1_000,
		...over,
	};
}

describe("buildVerdictComment", () => {
	test("a clean pass: score, rounds, no outstanding findings, armed outcome", () => {
		const body = buildVerdictComment({
			rounds: [result({})],
			outcome: { status: "armed", reason: "gate passed" },
		});
		expect(body.startsWith(MUSE_VERDICT_MARKER)).toBe(true);
		expect(body).toContain("## Muse Code Review: 5/5");
		expect(body).toContain("**Rounds:** 1");
		expect(body).toContain("**Findings:** 0 addressed, 0 outstanding");
		expect(body).toContain("auto-merge is armed");
	});

	test("findings addressed across rounds vs outstanding in the final round", () => {
		const body = buildVerdictComment({
			rounds: [
				result({
					score: 3,
					comments: [{ body: "alpha" }, { body: "beta", path: "src/x.ts", line: 4 }],
				}),
				result({ score: 4, comments: [{ body: "beta", path: "src/x.ts", line: 4 }] }),
			],
			outcome: { status: "blocked", reason: "review did not pass" },
		});
		expect(body).toContain("**Findings:** 1 addressed, 1 outstanding");
		expect(body).toContain("`src/x.ts:4`");
		expect(body).toContain("not merged");
	});

	test("a convergence stop is stated with its note", () => {
		const body = buildVerdictComment({
			rounds: [result({ score: 2, comments: [{ body: "wrong" }] })],
			outcome: { status: "blocked", reason: "gate" },
			stopNote: "stopped at 2/5 after 3 round(s). Nothing was merged or armed.",
		});
		expect(body).toContain("**Fix loop:** stopped at 2/5");
	});

	test("with a ledger: findings render by id with dispositions, the driver score shows, and the ledger round-trips", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[
				{
					body: "query built by string concat: the id reaches SQL unsanitised",
					path: "src/db.ts",
					line: 41,
					severity: "blocker",
					kind: "security",
					provenance: "incumbent",
				},
				{
					body: "cache write races",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA },
		);
		reconcileRound(
			ledger,
			[
				{
					body: "query built by string concat: the id reaches SQL unsanitised",
					path: "src/db.ts",
					line: 41,
					severity: "blocker",
					kind: "security",
					provenance: "incumbent",
				},
			],
			// New contract (SPE-47514 latch fix): a later round clears a located
			// finding only on a MOVED head whose diff touched the finding's file
			// (F-14/F-15: with an overlapping '-' hunk once any evidence channel
			// is supplied).
			{
				round: 2,
				headSha: SHA2,
				touchedPaths: ["src/c.ts"],
				touchedRangesByHead: {
					[SHA]: { "src/c.ts": [{ lineStart: 9, lineEnd: 9, side: "LEFT" as const }] },
				},
			},
		);
		const driverScore = computeDriverScore(ledger.findings, [
			{ stage: "incumbent", status: "ran" },
		]);
		const body = buildVerdictComment({
			rounds: [result({ score: 2 }), result({ score: 2 })],
			outcome: { status: "blocked", reason: "review did not pass" },
			ledger,
			driverScore,
		});
		expect(body).toContain("**Findings:** 1 addressed, 1 outstanding");
		expect(body).toContain("**[F-1]** blocker · security · `src/db.ts:41`");
		expect(body).not.toContain("[F-2]");
		expect(body).toContain("**Driver score (rubric v2):** 2/5");
		expect(body).toContain("This score decides merging");
		const recovered = parseLedgerFromComment(body);
		expect(recovered?.findings.map((f) => f.id)).toEqual(["F-1", "F-2"]);
		expect(recovered?.findings[1]?.disposition.status).toBe("addressed");
	});

	test("confidence renders only when a caller supplies one", () => {
		const withConfidence = buildVerdictComment({
			rounds: [result({})],
			outcome: { status: "merged" },
			confidence: 0.92,
		});
		expect(withConfidence).toContain("**Confidence:** 0.92");
		const without = buildVerdictComment({
			rounds: [result({})],
			outcome: { status: "merged" },
		});
		expect(without).not.toContain("Confidence");
	});
});

describe("upsertVerdictComment", () => {
	function fakeRun(existingId: string) {
		const calls: { argv: string[]; stdin?: string }[] = [];
		const run: Run = (argv, opts) => {
			calls.push({ argv, stdin: opts?.stdin });
			if (argv.includes("--paginate")) return { exitCode: 0, stdout: existingId, stderr: "" };
			return { exitCode: 0, stdout: "9001", stderr: "" };
		};
		return { run, calls };
	}

	test("creates the comment when no marker comment exists", () => {
		const { run, calls } = fakeRun("");
		const out = upsertVerdictComment({
			run,
			cwd: "/r",
			repo: "acme/app",
			prNumber: 7,
			body: `${MUSE_VERDICT_MARKER}\nbody`,
		});
		expect(out).toEqual({ ok: true, action: "created", id: 9001 });
		expect(calls.some((c) => c.argv.includes("POST"))).toBe(true);
	});

	test("updates the existing marker comment in place", () => {
		const { run, calls } = fakeRun("55\n");
		const out = upsertVerdictComment({
			run,
			cwd: "/r",
			repo: "acme/app",
			prNumber: 7,
			body: `${MUSE_VERDICT_MARKER}\nbody`,
		});
		expect(out).toEqual({ ok: true, action: "updated", id: 55 });
		expect(calls.some((c) => c.argv.some((a) => a.endsWith("issues/comments/55")))).toBe(true);
		expect(calls.some((c) => c.argv.includes("PATCH"))).toBe(true);
	});

	test("a gh failure is a one-line ok:false", () => {
		const run: Run = () => ({ exitCode: 1, stdout: "", stderr: "gh exploded\nwith detail" });
		const out = upsertVerdictComment({ run, cwd: "/r", repo: "acme/app", prNumber: 7, body: "b" });
		expect(out.ok).toBe(false);
	});
});

describe("readVerdictCommentBody", () => {
	test("returns the marker comment's body", () => {
		const run: Run = () => ({
			exitCode: 0,
			stdout: `${MUSE_VERDICT_MARKER}\n## Muse Code Review: 5/5\n`,
			stderr: "",
		});
		expect(readVerdictCommentBody({ run, cwd: "/r", repo: "acme/app", prNumber: 7 })).toContain(
			"## Muse Code Review: 5/5",
		);
	});

	test("fails open to undefined on a gh failure or no comment", () => {
		const failing: Run = () => ({ exitCode: 1, stdout: "", stderr: "nope" });
		expect(
			readVerdictCommentBody({ run: failing, cwd: "/r", repo: "acme/app", prNumber: 7 }),
		).toBeUndefined();
		const empty: Run = () => ({ exitCode: 0, stdout: "", stderr: "" });
		expect(
			readVerdictCommentBody({ run: empty, cwd: "/r", repo: "acme/app", prNumber: 7 }),
		).toBeUndefined();
	});
});
