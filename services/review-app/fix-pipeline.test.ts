// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProverRunner } from "../../src/review/prover.ts";
import { fixBudgetCheck, runFixPipeline } from "./fix-pipeline.ts";

const PATCH = [
	"diff --git a/src/x.ts b/src/x.ts",
	"--- a/src/x.ts",
	"+++ b/src/x.ts",
	"@@ -2,1 +2,1 @@",
	"-sink(req.body);",
	"+sink(validate(req.body));",
	"",
].join("\n");

const NEW_TEST_FILE_TEXT = 'test("sink is validated", () => { expect(1).toBe(1); });\n';

const PATCH_WITH_NEW_TEST = [
	"diff --git a/src/x.ts b/src/x.ts",
	"--- a/src/x.ts",
	"+++ b/src/x.ts",
	"@@ -1,2 +1,2 @@",
	" const a = 0;",
	"-sink(req.body);",
	"+sink(validate(req.body));",
	"diff --git a/src/x.test.ts b/src/x.test.ts",
	"new file mode 100644",
	"--- /dev/null",
	"+++ b/src/x.test.ts",
	"@@ -0,0 +1,1 @@",
	'+test("sink is validated", () => { expect(1).toBe(1); });',
	"",
].join("\n");

/** Runs one real git command for the committed-checkout fixture; throws with stderr on failure. */
function git(cwd: string, argv: string[]): void {
	const result = spawnSync("git", argv, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(`git ${argv[0]} failed: ${result.stderr}`);
}

function committedCheckout(): string {
	const dir = mkdtempSync(join(tmpdir(), "review-fix-real-"));
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "x.ts"), "const a = 0;\nsink(req.body);\n");
	git(dir, ["init", "--quiet"]);
	git(dir, ["config", "user.name", "fixture"]);
	git(dir, ["config", "user.email", "fixture@example.com"]);
	git(dir, ["add", "-A"]);
	git(dir, ["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "base"]);
	return dir;
}

function checkout(): string {
	const dir = mkdtempSync(join(tmpdir(), "review-fix-"));
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "x.ts"), "sink(req.body);\n");
	return dir;
}

function input(checkoutDir: string) {
	return {
		findings: [
			{
				id: "F1",
				claim: "unchecked input reaches the sink",
				file: "src/x.ts",
				lines: [2, 2] as [number, number],
				snippet: "sink(req.body);",
				witness: { kind: "test" as const, file: "src/x.test.ts" },
			},
		],
		diff: PATCH,
		files: { "src/x.ts": "sink(req.body);\n" },
		prFiles: ["src/x.ts"],
		checkoutDir,
		testCommand: ["bun", "test", "src/x.test.ts"],
	};
}

/** A git double that applies nothing itself: final diff comes back verbatim, apply/check succeed. */
function fakeGit(applyOk = true) {
	const calls: string[][] = [];
	return {
		calls,
		run: async (argv: readonly string[]) => {
			calls.push([...argv]);
			if (argv[0] === "apply") {
				return { exitCode: applyOk ? 0 : 1, stdout: "", stderr: applyOk ? "" : "does not apply" };
			}
			if (argv[0] === "diff") return { exitCode: 0, stdout: PATCH, stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		},
	};
}

const passingRunner: ProverRunner = async () => ({ exitCode: 0, stdout: "ok", stderr: "" });

describe("runFixPipeline", () => {
	test("a proven patch that applies and passes witnesses and tests is returned as data", async () => {
		const git = fakeGit();
		const outcome = await runFixPipeline(input(checkout()), {
			coder: async () => PATCH,
			runner: passingRunner,
			runGit: git.run,
		});
		expect(outcome.status).toBe("patched");
		if (outcome.status !== "patched") return;
		expect(outcome.patch).toBe(PATCH);
		expect(outcome.witnesses).toEqual([{ id: "F1", proven: true }]);
		expect(outcome.testsPassed).toBe(true);
		expect(outcome.files).toHaveLength(1);
		expect(Buffer.from(outcome.files[0]?.contentsBase64 ?? "", "base64").toString()).toContain(
			"sink(",
		);
		// No new files in PATCH, so no intent-to-add call is made.
		expect(git.calls.some((call) => call[0] === "add")).toBe(false);
	});

	test("an out-of-scope patch is rejected before anything applies", async () => {
		const git = fakeGit();
		const outcome = await runFixPipeline(input(checkout()), {
			coder: async () => PATCH.replaceAll("src/x.ts", ".github/workflows/ci.yml"),
			runner: passingRunner,
			runGit: git.run,
		});
		expect(outcome.status).toBe("rejected");
		expect(git.calls).toEqual([]);
	});

	test("a patch that does not apply, or breaks tests, is rejected and the round is consumed", async () => {
		const noApply = await runFixPipeline(input(checkout()), {
			coder: async () => PATCH,
			runner: passingRunner,
			runGit: fakeGit(false).run,
		});
		expect(noApply).toMatchObject({ status: "rejected", reason: "patch_does_not_apply" });

		const failing: ProverRunner = async () => ({ exitCode: 1, stdout: "", stderr: "fail" });
		const broken = await runFixPipeline(input(checkout()), {
			coder: async () => PATCH,
			runner: failing,
			runGit: fakeGit().run,
		});
		expect(broken).toMatchObject({ status: "rejected", reason: "witness_failed_after_patch" });
	});

	test("an empty patch is an honest rejection, and coder failures are typed", async () => {
		expect(
			await runFixPipeline(input(checkout()), {
				coder: async () => "",
				runner: passingRunner,
				runGit: fakeGit().run,
			}),
		).toMatchObject({ status: "rejected", reason: "empty_patch" });
		expect(
			await runFixPipeline(input(checkout()), {
				coder: async () => {
					throw new Error("transport down");
				},
				runner: passingRunner,
				runGit: fakeGit().run,
			}),
		).toMatchObject({ status: "failed" });
	});

	test("a new test file survives into the final patch and files (real git)", async () => {
		const dir = committedCheckout();
		try {
			const outcome = await runFixPipeline(
				{
					...input(dir),
					diff: PATCH_WITH_NEW_TEST,
					files: { "src/x.ts": "const a = 0;\nsink(req.body);\n" },
				},
				{ coder: async () => PATCH_WITH_NEW_TEST, runner: passingRunner },
			);
			expect(outcome.status).toBe("patched");
			if (outcome.status !== "patched") return;
			expect(outcome.patch).toContain("diff --git a/src/x.test.ts b/src/x.test.ts");
			const byPath = new Map(
				outcome.files.map((file) => [
					file.path,
					Buffer.from(file.contentsBase64, "base64").toString("utf8"),
				]),
			);
			expect([...byPath.keys()].sort()).toEqual(["src/x.test.ts", "src/x.ts"]);
			expect(byPath.get("src/x.test.ts")).toBe(NEW_TEST_FILE_TEXT);
			expect(byPath.get("src/x.ts")).toContain("sink(validate(req.body));");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("runFixPipeline budgets (Phase 178)", () => {
	test("an exhausted round budget rejects without calling the coder", async () => {
		let coderCalls = 0;
		const outcome = await runFixPipeline(
			{
				...input(checkout()),
				budgets: { roundsUsed: 3, maxRounds: 3, invocationsUsed: 0, maxInvocations: 100 },
			},
			{
				coder: async () => {
					coderCalls += 1;
					return PATCH;
				},
				runner: passingRunner,
				runGit: fakeGit().run,
			},
		);
		expect(outcome).toMatchObject({
			status: "rejected",
			reason: expect.stringContaining("budget_exhausted"),
		});
		expect(coderCalls).toBe(0);
	});

	test("an exhausted invocation budget rejects without calling the coder", async () => {
		let coderCalls = 0;
		const outcome = await runFixPipeline(
			{
				...input(checkout()),
				budgets: { roundsUsed: 0, maxRounds: 10, invocationsUsed: 100, maxInvocations: 100 },
			},
			{
				coder: async () => {
					coderCalls += 1;
					return PATCH;
				},
				runner: passingRunner,
				runGit: fakeGit().run,
			},
		);
		expect(outcome).toMatchObject({
			status: "rejected",
			reason: expect.stringContaining("budget_exhausted"),
		});
		expect(coderCalls).toBe(0);
	});

	test("a non-exhausted snapshot proceeds to the coder", async () => {
		const outcome = await runFixPipeline(
			{
				...input(checkout()),
				budgets: { roundsUsed: 2, maxRounds: 10, invocationsUsed: 99, maxInvocations: 100 },
			},
			{
				coder: async () => PATCH,
				runner: passingRunner,
				runGit: fakeGit().run,
			},
		);
		expect(outcome.status).toBe("patched");
	});

	test("fixBudgetCheck is total on absent or partial budgets", () => {
		expect(fixBudgetCheck(undefined)).toBeUndefined();
		expect(fixBudgetCheck({})).toBeUndefined();
		expect(fixBudgetCheck({ maxRounds: 3 })).toBeUndefined();
		expect(fixBudgetCheck({ roundsUsed: 5 })).toBeUndefined();
		expect(fixBudgetCheck({ roundsUsed: 3, maxRounds: 3 })).toContain("round budget exhausted");
		expect(fixBudgetCheck({ invocationsUsed: 7, maxInvocations: 7 })).toContain(
			"invocation budget exhausted",
		);
	});
});
