// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BOT_COMMIT_EMAIL,
	BOT_COMMIT_NAME,
	botRoundShas,
	completerEnvFor,
	parseActionsFixArgs,
	runActionsFix,
	type ActionsFixDeps,
	type ActionsFixInput,
	type ActionsFixResult,
} from "./actions-fix.ts";
import type { FixPipelineInput, FixPipelineOutcome } from "./fix-pipeline.ts";
import type { ReviewPipelineOutcome } from "./review-pipeline.ts";

const WS = "/ws";
const BASE = "1111111";
const HEAD = "2222222";
const MERGE = "0000000";
const RESULT = "/out/result.json";
const SUMMARY = "/out/summary.md";
const FILE_TEXT = "const a = 0;\nsink(req.body);\nconst z = 2;\n";
const FIXED_TEXT = "const a = 0;\nsink(validate(req.body));\nconst z = 2;\n";
const DIFF = [
	"diff --git a/src/x.ts b/src/x.ts",
	"--- a/src/x.ts",
	"+++ b/src/x.ts",
	"@@ -1,3 +1,3 @@",
	" const a = 0;",
	"-sink(validate(req.body));",
	"+sink(req.body);",
	" const z = 2;",
	"",
].join("\n");
const PATCH = [
	"diff --git a/src/x.ts b/src/x.ts",
	"--- a/src/x.ts",
	"+++ b/src/x.ts",
	"@@ -1,3 +1,3 @@",
	" const a = 0;",
	"-sink(req.body);",
	"+sink(validate(req.body));",
	" const z = 2;",
	"",
].join("\n");

function input(overrides: Partial<ActionsFixInput> = {}): ActionsFixInput {
	return {
		repo: "o/r",
		prNumber: 7,
		baseSha: BASE,
		expectedHeadSha: HEAD,
		workspaceDir: WS,
		resultPath: RESULT,
		summaryPath: SUMMARY,
		...overrides,
	};
}

function finding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "F1",
		stableKey: "key1",
		claim: "unchecked input reaches the sink",
		file: "src/x.ts",
		lines: [2, 2],
		severity: "major",
		proof: "supported",
		deduction: 1,
		...overrides,
	};
}

function scored(
	deducting: Record<string, unknown>[],
	over: { isFive?: boolean; score?: number } = {},
): ReviewPipelineOutcome {
	return {
		status: "scored",
		result: {
			isFive: over.isFive ?? false,
			score: over.score ?? 3,
			model: "muse-wonder-1.0",
			deducting,
		},
		artifact: {},
		tier: "standard",
		gauntlet: { coverage: {}, degraded: false, findings: [] },
	} as unknown as ReviewPipelineOutcome;
}

function botLine(sha: string, pr = 7): string {
	return [
		sha,
		BOT_COMMIT_NAME,
		BOT_COMMIT_EMAIL,
		`fix: ultrathink review round for #${pr} (head ${HEAD})`,
	].join("\0");
}

interface Harness {
	deps: ActionsFixDeps;
	gitCalls: string[][];
	writes: Map<string, string | Uint8Array>;
	selections: { model: string; fallbackModel?: string }[];
	fixInputs: FixPipelineInput[];
	leafCalls: {
		completer: number;
		adversary: number;
		adversaryFallback: number;
		coder: number;
		coderFallback: number;
		fallback: number;
	};
	reviewCalls: () => number;
}

function harness(
	over: {
		head?: string;
		porcelain?: string;
		configText?: string | null;
		logText?: string;
		numstatText?: string;
		diffText?: string;
		env?: Record<string, string | undefined>;
		review?: ReviewPipelineOutcome;
		reviewImpl?: ActionsFixDeps["reviewPipeline"];
		fix?: FixPipelineOutcome;
		/** Primary adversary leaf always throws (a dead primary transport). */
		adversaryThrows?: boolean;
		/** Use the real filesystem seams (symlink-walk proof) instead of the fakes. */
		realFs?: boolean;
	} = {},
): Harness {
	const gitCalls: string[][] = [];
	const writes = new Map<string, string | Uint8Array>();
	const selections: Harness["selections"] = [];
	const fixInputs: FixPipelineInput[] = [];
	const leafCalls: Harness["leafCalls"] = {
		completer: 0,
		adversary: 0,
		adversaryFallback: 0,
		coder: 0,
		coderFallback: 0,
		fallback: 0,
	};
	let reviewCalls = 0;
	const configText = over.configText === undefined ? null : over.configText;

	const deps: ActionsFixDeps = {
		env: over.env ?? {},
		scratchDir: "/scratch",
		runGit: async (argv) => {
			gitCalls.push([...argv]);
			const [cmd, second] = argv;
			if (cmd === "rev-parse" && second === "HEAD") {
				return { exitCode: 0, stdout: `${over.head ?? HEAD}\n`, stderr: "" };
			}
			if (cmd === "rev-parse") return { exitCode: 0, stdout: "sha\n", stderr: "" };
			if (cmd === "status") return { exitCode: 0, stdout: over.porcelain ?? "", stderr: "" };
			if (cmd === "merge-base") return { exitCode: 0, stdout: `${MERGE}\n`, stderr: "" };
			if (cmd === "cat-file") {
				return configText === null
					? { exitCode: 128, stdout: "", stderr: "missing" }
					: { exitCode: 0, stdout: "blob\n", stderr: "" };
			}
			if (cmd === "show" && argv.includes("--numstat")) {
				return { exitCode: 0, stdout: over.numstatText ?? "", stderr: "" };
			}
			if (cmd === "show") return { exitCode: 0, stdout: configText ?? "", stderr: "" };
			if (cmd === "log") return { exitCode: 0, stdout: over.logText ?? "", stderr: "" };
			if (cmd === "diff") return { exitCode: 0, stdout: over.diffText ?? DIFF, stderr: "" };
			return { exitCode: 1, stdout: "", stderr: `unexpected git ${cmd}` };
		},
		...(over.realFs
			? {}
			: {
					readFileText: (absolutePath: string) =>
						absolutePath.endsWith("src/x.ts") ? FILE_TEXT : undefined,
					writeFile: (absolutePath: string, contents: string | Uint8Array) => {
						writes.set(absolutePath, contents);
					},
				}),
		makeRunner: () => async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
		makeTransports: (args) => {
			selections.push({
				model: args.model,
				...(args.fallbackModel !== undefined ? { fallbackModel: args.fallbackModel } : {}),
			});
			return {
				completer: async () => {
					leafCalls.completer += 1;
					return "review reply";
				},
				adversaryCompleter: async () => {
					leafCalls.adversary += 1;
					if (over.adversaryThrows) throw new Error("primary adversary transport down");
					return "adversary reply";
				},
				coderCompleter: async () => {
					leafCalls.coder += 1;
					return JSON.stringify({ patch: PATCH });
				},
				...(args.fallbackModel !== undefined
					? {
							fallbackCompleter: async () => {
								leafCalls.fallback += 1;
								return "fallback reply";
							},
							adversaryFallbackCompleter: async () => {
								leafCalls.adversaryFallback += 1;
								return "adversary fallback reply";
							},
							coderFallbackCompleter: async () => {
								leafCalls.coderFallback += 1;
								return JSON.stringify({ patch: PATCH });
							},
						}
					: {}),
			};
		},
		reviewPipeline: async (reviewInput, reviewDeps) => {
			reviewCalls += 1;
			if (over.reviewImpl) return over.reviewImpl(reviewInput, reviewDeps);
			await reviewDeps.completer("sys", "usr");
			// The real gauntlet degrades on an adversary transport error instead
			// of failing the review, so the fake swallows it the same way.
			try {
				await reviewDeps.adversaryCompleter("sys", "usr");
			} catch {
				// degraded gauntlet, review still scores
			}
			return (
				over.review ??
				scored([finding(), finding({ id: "F2", proof: "unproven", severity: "minor" })])
			);
		},
		fixPipeline: async (fixInput, fixDeps) => {
			fixInputs.push(fixInput);
			if (over.fix) return over.fix;
			await fixDeps.coder({
				findings: fixInput.findings,
				diff: fixInput.diff,
				files: fixInput.files,
			});
			return {
				status: "patched",
				patch: PATCH,
				patchHash: "hash",
				files: [{ path: "src/x.ts", contentsBase64: Buffer.from(FIXED_TEXT).toString("base64") }],
				changedLines: 2,
				witnesses: [],
				testsPassed: true,
			};
		},
	};
	return {
		deps,
		gitCalls,
		writes,
		selections,
		fixInputs,
		leafCalls,
		reviewCalls: () => reviewCalls,
	};
}

function resultOf(h: Harness): ActionsFixResult {
	return JSON.parse(h.writes.get(RESULT) as string) as ActionsFixResult;
}

function workspaceWrites(h: Harness): string[] {
	return [...h.writes.keys()].filter((path) => path.startsWith(`${WS}/`));
}

describe("botRoundShas", () => {
	test("counts only exact bot identity plus this PR's subject prefix", () => {
		const log = [
			botLine("aaa"),
			["bbb", "human", "human@example.com", "fix: ultrathink review round for #7 (head x)"].join(
				"\0",
			),
			botLine("ccc", 8),
			[
				"ddd",
				BOT_COMMIT_NAME,
				"other@example.com",
				"fix: ultrathink review round for #7 (head x)",
			].join("\0"),
			botLine("eee"),
		].join("\n");
		expect(botRoundShas(log, 7)).toEqual(["aaa", "eee"]);
	});

	test("counts a round committed under a zero-padded PR number", () => {
		const log = [
			[
				"fff",
				BOT_COMMIT_NAME,
				BOT_COMMIT_EMAIL,
				"fix: ultrathink review round for #007 (head x)",
			].join("\0"),
			botLine("ggg", 70),
		].join("\n");
		expect(botRoundShas(log, 7)).toEqual(["fff"]);
	});
});

describe("parseActionsFixArgs", () => {
	test("parses the explicit flag contract and rejects bad input", () => {
		const ok = parseActionsFixArgs([
			"--repo",
			"o/r",
			"--pr",
			"7",
			"--base-sha",
			BASE,
			"--head-sha",
			HEAD,
			"--workspace",
			WS,
			"--result",
			RESULT,
			"--summary",
			SUMMARY,
		]);
		expect(ok.ok).toBe(true);
		if (ok.ok) expect(ok.input.prNumber).toBe(7);
		expect(parseActionsFixArgs(["--repo", "o/r"]).ok).toBe(false);
		expect(
			parseActionsFixArgs([
				"--repo",
				"o/r",
				"--pr",
				"nope",
				"--base-sha",
				BASE,
				"--head-sha",
				HEAD,
				"--workspace",
				WS,
				"--result",
				RESULT,
				"--summary",
				SUMMARY,
			]).ok,
		).toBe(false);
	});
});

describe("runActionsFix", () => {
	test("a supported finding round writes only the evaluated files with a truthful budget snapshot", async () => {
		const h = harness({ logText: botLine("aaa"), numstatText: "1\t1\tsrc/x.ts\n" });
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome.status).toBe("patched");
		expect(workspaceWrites(h)).toEqual([`${WS}/src/x.ts`]);
		expect(Buffer.from(h.writes.get(`${WS}/src/x.ts`) as Uint8Array).toString("utf8")).toBe(
			FIXED_TEXT,
		);
		// Only the supported finding reaches the coder, with its snippet from the checkout text.
		expect(h.fixInputs).toHaveLength(1);
		const fixInput = h.fixInputs[0] as FixPipelineInput;
		expect(fixInput.findings).toHaveLength(1);
		expect(fixInput.findings[0]?.snippet).toBe("sink(req.body);");
		expect(fixInput.cumulativeFiles).toEqual(["src/x.ts"]);
		expect(fixInput.cumulativeLines).toBe(2);
		// Review completer + adversary ran before the fix call, so the snapshot says 2.
		expect(fixInput.budgets).toEqual({
			roundsUsed: 1,
			maxRounds: 3,
			invocationsUsed: 2,
			maxInvocations: 100,
		});
		const result = resultOf(h);
		// Phase 168: the unpinned selection (model "") ran on the Muse session and is labeled honestly.
		expect(result).toMatchObject({
			status: "patched",
			model: "session-default",
			findings: 1,
			changedFiles: ["src/x.ts"],
			invocations: 3,
			roundsUsed: 2,
		});
		expect(h.writes.get(SUMMARY) as string).toContain("## Fix round: PATCHED");
	});

	test("an already-qualifying review writes nothing and never calls the coder", async () => {
		const h = harness({ review: scored([], { isFive: true, score: 5 }) });
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "already_five", score: 5 });
		expect(h.fixInputs).toHaveLength(0);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("no supported findings writes nothing and never calls the coder", async () => {
		const h = harness({ review: scored([finding({ proof: "unproven", severity: "minor" })]) });
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "no_supported_findings" });
		expect(h.fixInputs).toHaveLength(0);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("an unproven blocker hands off even when a minor finding is supported", async () => {
		const h = harness({
			review: scored([
				finding({ id: "F1", severity: "minor" }),
				finding({ id: "F2", severity: "blocker", proof: "unproven" }),
			]),
		});
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "unproven_blocker" });
		expect(h.fixInputs).toHaveLength(0);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("a dirty workspace refuses before any transport is built", async () => {
		const h = harness({ porcelain: " M src/x.ts\n" });
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "dirty_workspace" });
		expect(h.selections).toEqual([]);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("a moved head refuses after the first git call", async () => {
		const h = harness({ head: "9999999" });
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "head_moved" });
		expect(h.gitCalls).toHaveLength(1);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("exhausted rounds refuse before review or coder", async () => {
		const h = harness({
			configText: JSON.stringify({ maxRounds: 1 }),
			logText: botLine("aaa"),
		});
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({
			status: "handoff",
			reason: "round_budget_exhausted",
			roundsUsed: 1,
		});
		expect(h.selections).toEqual([]);
		expect(h.reviewCalls()).toBe(0);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("exhausted invocations refuse before the coder", async () => {
		const h = harness({ env: { ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR: "1" } });
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "invocation_budget_exhausted" });
		expect(h.fixInputs).toHaveLength(0);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("an invalid base config and an unknown env model both fail closed", async () => {
		const badConfig = harness({ configText: "{not json" });
		expect(await runActionsFix(input(), badConfig.deps)).toMatchObject({
			status: "handoff",
			reason: "invalid_config",
		});
		expect(badConfig.selections).toEqual([]);
		const badModel = harness({ env: { ULTRATHINK_REVIEW_MODEL: "muse-nope-9.9" } });
		expect(await runActionsFix(input(), badModel.deps)).toMatchObject({
			status: "handoff",
			reason: "unknown_model",
		});
		expect(badModel.selections).toEqual([]);
		expect(workspaceWrites(badModel)).toEqual([]);
	});

	test("repo model selection and test command are forwarded", async () => {
		const h = harness({
			configText: JSON.stringify({
				model: "muse-ember-1.0",
				fallbackModel: "muse-spark-1.2",
				testCommand: ["bun", "test", "src/x.test.ts"],
			}),
		});
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome.status).toBe("patched");
		expect(h.selections).toEqual([{ model: "muse-ember-1.0", fallbackModel: "muse-spark-1.2" }]);
		expect(resultOf(h)).toMatchObject({ model: "muse-ember-1.0", fallbackModel: "muse-spark-1.2" });
		expect(h.fixInputs[0]?.testCommand).toEqual(["bun", "test", "src/x.test.ts"]);
	});

	test("a patch file escaping the workspace is refused with no writes", async () => {
		const h = harness({
			fix: {
				status: "patched",
				patch: PATCH,
				patchHash: "hash",
				files: [
					{ path: "../evil.ts", contentsBase64: Buffer.from("evil").toString("base64") },
					{ path: "src/x.ts", contentsBase64: Buffer.from(FIXED_TEXT).toString("base64") },
				],
				changedLines: 2,
				witnesses: [],
				testsPassed: true,
			},
		});
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "final_patch_rejected" });
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("a patch file outside the evaluated patch set is refused with no writes", async () => {
		const h = harness({
			fix: {
				status: "patched",
				patch: PATCH,
				patchHash: "hash",
				files: [{ path: "src/other.ts", contentsBase64: Buffer.from("nope").toString("base64") }],
				changedLines: 2,
				witnesses: [],
				testsPassed: true,
			},
		});
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "final_patch_rejected" });
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("a disabled repo refuses before model resolution or any spend", async () => {
		const h = harness({ configText: JSON.stringify({ enabled: false }) });
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "mode_below_fix" });
		expect(h.selections).toEqual([]);
		expect(h.reviewCalls()).toBe(0);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("a modeCeiling below fix refuses before any spend", async () => {
		const h = harness({ configText: JSON.stringify({ modeCeiling: "check" }) });
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "mode_below_fix" });
		expect(h.selections).toEqual([]);
		expect(h.reviewCalls()).toBe(0);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("the invocation guard stops adversary calls at the cap without touching the transport", async () => {
		let adversaryErrors = 0;
		const h = harness({
			env: { ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR: "2" },
			reviewImpl: async (_reviewInput, reviewDeps) => {
				await reviewDeps.completer("sys", "usr");
				// A gauntlet with five refutation attempts; only one fits the cap.
				for (let i = 0; i < 5; i += 1) {
					try {
						await reviewDeps.adversaryCompleter("sys", "usr");
					} catch {
						adversaryErrors += 1;
					}
				}
				return scored([finding()]);
			},
		});
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "invocation_budget_exhausted" });
		// Completer used the first invocation, the adversary leaf saw exactly the
		// second; the other four attempts were refused by the guard alone, and
		// the coder never ran.
		expect(h.leafCalls.completer).toBe(1);
		expect(h.leafCalls.adversary).toBe(1);
		expect(adversaryErrors).toBe(4);
		expect(h.leafCalls.coder).toBe(0);
		expect(h.fixInputs).toHaveLength(0);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("a zero invocation budget refuses the first call and maps to the budget handoff", async () => {
		const h = harness({
			configText: JSON.stringify({ maxInvocationsPerPr: 0 }),
			reviewImpl: async (_reviewInput, reviewDeps) => {
				try {
					await reviewDeps.completer("sys", "usr");
					return scored([finding()]);
				} catch (error) {
					// How the canonical pipeline surfaces a transport failure.
					return {
						status: "failed",
						failureClass: "transport_error",
						error: `ember review transport failed: ${error instanceof Error ? error.message : String(error)}`,
					} as unknown as ReviewPipelineOutcome;
				}
			},
		});
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome).toMatchObject({ status: "handoff", reason: "invocation_budget_exhausted" });
		expect(h.leafCalls.completer).toBe(0);
		expect(h.leafCalls.coder).toBe(0);
		expect(h.fixInputs).toHaveLength(0);
		expect(workspaceWrites(h)).toEqual([]);
	});

	test("an adversary rescue counts the primary and fallback attempts separately", async () => {
		const h = harness({
			adversaryThrows: true,
			// Phase 168: an unset fallback disables the fallback, so the rescue needs an explicit one.
			env: {
				ULTRATHINK_REVIEW_MODEL: "muse-wonder-1.0",
				ULTRATHINK_REVIEW_FALLBACK_MODEL: "muse-spark-1.3-contributor",
			},
		});
		const outcome = await runActionsFix(input(), h.deps);
		expect(outcome.status).toBe("patched");
		expect(h.leafCalls.adversary).toBe(1);
		expect(h.leafCalls.adversaryFallback).toBe(1);
		// Review completer 1 + adversary leaves 2 in the snapshot; coder adds 1 more.
		expect(h.fixInputs[0]?.budgets?.invocationsUsed).toBe(3);
		expect(resultOf(h).invocations).toBe(4);
	});

	test("a symlinked grandparent refuses the write and nothing lands outside (real fs)", async () => {
		const root = mkdtempSync(join(tmpdir(), "ultrathink-actions-fix-test-"));
		try {
			const ws = join(root, "ws");
			const outside = join(root, "outside");
			mkdirSync(ws, { recursive: true });
			mkdirSync(outside, { recursive: true });
			// link -> outside, and sub/ exists in neither tree.
			symlinkSync(outside, join(ws, "link"));
			const linkDiff = [
				"diff --git a/link/sub/evil.ts b/link/sub/evil.ts",
				"--- a/link/sub/evil.ts",
				"+++ b/link/sub/evil.ts",
				"@@ -1,1 +1,1 @@",
				"-evil();",
				"+evilFixed();",
				"",
			].join("\n");
			const h = harness({
				realFs: true,
				diffText: linkDiff,
				review: scored([finding({ file: "link/sub/evil.ts", lines: [1, 1] })]),
				fix: {
					status: "patched",
					patch: linkDiff.replace("-evil();\n+evilFixed();", "-evilFixed();\n+evil();"),
					patchHash: "hash",
					files: [
						{
							path: "link/sub/evil.ts",
							contentsBase64: Buffer.from("evil();\n").toString("base64"),
						},
					],
					changedLines: 2,
					witnesses: [],
					testsPassed: true,
				},
			});
			const outcome = await runActionsFix(
				input({
					workspaceDir: ws,
					resultPath: join(root, "result.json"),
					summaryPath: join(root, "summary.md"),
				}),
				h.deps,
			);
			expect(outcome).toMatchObject({ status: "handoff", reason: "final_patch_rejected" });
			expect(existsSync(join(outside, "sub"))).toBe(false);
			expect(readdirSync(outside)).toEqual([]);
			expect(existsSync(join(root, "result.json"))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a broken symlink as an intermediate component refuses the write (real fs)", async () => {
		const root = mkdtempSync(join(tmpdir(), "ultrathink-actions-fix-test-"));
		try {
			const ws = join(root, "ws");
			const missingOutside = join(root, "missing-outside");
			mkdirSync(ws, { recursive: true });
			// link points at a path that does not exist, and sub/ exists nowhere:
			// an existsSync walk would skip the symlink and mkdir through it.
			symlinkSync(missingOutside, join(ws, "link"));
			const linkDiff = [
				"diff --git a/link/sub/evil.ts b/link/sub/evil.ts",
				"--- a/link/sub/evil.ts",
				"+++ b/link/sub/evil.ts",
				"@@ -1,1 +1,1 @@",
				"-evil();",
				"+evilFixed();",
				"",
			].join("\n");
			const h = harness({
				realFs: true,
				diffText: linkDiff,
				review: scored([finding({ file: "link/sub/evil.ts", lines: [1, 1] })]),
				fix: {
					status: "patched",
					patch: linkDiff,
					patchHash: "hash",
					files: [
						{
							path: "link/sub/evil.ts",
							contentsBase64: Buffer.from("evilFixed();\n").toString("base64"),
						},
					],
					changedLines: 2,
					witnesses: [],
					testsPassed: true,
				},
			});
			const outcome = await runActionsFix(
				input({
					workspaceDir: ws,
					resultPath: join(root, "result.json"),
					summaryPath: join(root, "summary.md"),
				}),
				h.deps,
			);
			expect(outcome).toMatchObject({ status: "handoff", reason: "final_patch_rejected" });
			expect(existsSync(missingOutside)).toBe(false);
			expect(existsSync(join(root, "result.json"))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a broken symlink as the final target refuses the write (real fs)", async () => {
		const root = mkdtempSync(join(tmpdir(), "ultrathink-actions-fix-test-"));
		try {
			const ws = join(root, "ws");
			const stolen = join(root, "outside", "stolen.ts");
			mkdirSync(join(ws, "src"), { recursive: true });
			mkdirSync(join(root, "outside"), { recursive: true });
			// src/x.ts is a dangling symlink; writeFileSync would create the
			// outside target through it if the walk treated it as absent.
			symlinkSync(stolen, join(ws, "src", "x.ts"));
			const h = harness({ realFs: true });
			const outcome = await runActionsFix(
				input({
					workspaceDir: ws,
					resultPath: join(root, "result.json"),
					summaryPath: join(root, "summary.md"),
				}),
				h.deps,
			);
			expect(outcome).toMatchObject({ status: "handoff", reason: "final_patch_rejected" });
			expect(existsSync(stolen)).toBe(false);
			expect(readdirSync(join(root, "outside"))).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("completerEnvFor", () => {
	test("materializes the BYO API key as META_API_KEY", () => {
		const env = completerEnvFor({ BYO_API_KEY: "byo-key-1", HOME: "/home/runner" });
		expect(env.META_API_KEY).toBe("byo-key-1");
		expect(env.HOME).toBe("/home/runner");
	});

	test("an explicit META_API_KEY wins over the BYO key", () => {
		const env = completerEnvFor({ BYO_API_KEY: "byo-key-1", META_API_KEY: "explicit-2" });
		expect(env.META_API_KEY).toBe("explicit-2");
	});

	test("no BYO key leaves the env without an API key", () => {
		const env = completerEnvFor({ HOME: "/home/runner" });
		expect(env.META_API_KEY).toBeUndefined();
	});

	test("a blank BYO key does not materialize", () => {
		const env = completerEnvFor({ BYO_API_KEY: "   " });
		expect(env.META_API_KEY).toBeUndefined();
	});
});
