// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Fix pipeline (Phase 172), worker-side: coder patch -> policy gate -> apply on a writable copy ->
 * witnesses and the base-branch test command re-run in the sandbox -> final diff returned as data.
 * The worker never commits or pushes; the control plane re-judges the returned patch with the same
 * policy before its CAS commit, so this pipeline's verdicts are advisory until re-checked there.
 */
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MuseCoder, FixFinding } from "../../src/muse/coder.ts";
import { redactSecrets } from "../../src/redact.ts";
import { runProver, type ProverRunner, type ProverWitness } from "../../src/review/prover.ts";
import { SAFE_DIFF_FLAGS } from "../../src/ship/git-safe-diff.ts";
import { evaluatePatch, parsePatch, type PatchEvaluation } from "./patch-policy.ts";
import { createSandboxRunner } from "./sandbox.ts";

export interface FixPipelineInput {
	/** Gauntlet-proven findings only; the dispatcher filters before calling. */
	findings: readonly (FixFinding & { witness?: ProverWitness })[];
	diff: string;
	files: Readonly<Record<string, string>>;
	/** Original PR changed files; the patch scope. */
	prFiles: readonly string[];
	/** Read-only checkout at the reviewed head; the pipeline copies it before applying anything. */
	checkoutDir: string;
	/** Base-branch test argv run in the sandbox after the patch. Absent means witnesses only. */
	testCommand?: readonly string[];
	ciFailures?: readonly string[];
	cumulativeFiles?: readonly string[];
	cumulativeLines?: number;
	/**
	 * Phase 178 (ADR-0021) budget snapshot from the control plane. When the snapshot already
	 * shows an exhausted budget the pipeline rejects without calling the coder, so a breached
	 * run consumes no further invocation. Absent means unbounded here; the control plane
	 * still re-checks before every push.
	 */
	budgets?: FixPipelineBudgets;
}

export interface FixPipelineBudgets {
	/** Rounds already consumed on the control plane; reaching maxRounds forbids a new round. */
	roundsUsed?: number;
	maxRounds?: number;
	/** Model/transport invocations already consumed; reaching maxInvocations forbids a new call. */
	invocationsUsed?: number;
	maxInvocations?: number;
}

/**
 * Phase 178 (ADR-0021): round-start budget gate for the worker side. Returns a human-readable
 * breach line when the run must not start, or undefined when the round may proceed. Partial or
 * absent budgets never block here; the control plane re-checks before every push.
 */
export function fixBudgetCheck(budgets: FixPipelineBudgets | undefined): string | undefined {
	if (!budgets) return undefined;
	if (
		budgets.maxRounds !== undefined &&
		budgets.roundsUsed !== undefined &&
		budgets.roundsUsed >= budgets.maxRounds
	) {
		return `round budget exhausted (${budgets.roundsUsed}/${budgets.maxRounds})`;
	}
	if (
		budgets.maxInvocations !== undefined &&
		budgets.invocationsUsed !== undefined &&
		budgets.invocationsUsed >= budgets.maxInvocations
	) {
		return `invocation budget exhausted (${budgets.invocationsUsed}/${budgets.maxInvocations})`;
	}
	return undefined;
}

export type FixPipelineOutcome =
	| {
			status: "patched";
			patch: string;
			patchHash: string;
			files: { path: string; contentsBase64: string }[];
			changedLines: number;
			witnesses: { id: string; proven: boolean }[];
			testsPassed: boolean;
	  }
	| { status: "rejected"; reason: string; evaluation?: PatchEvaluation }
	| { status: "failed"; error: string };

export interface FixPipelineDeps {
	coder: MuseCoder;
	runner?: ProverRunner;
	/** Git seam for apply/diff inside the writable copy; tests record argv. */
	runGit?: (
		argv: readonly string[],
		opts: { cwd: string; input?: string },
	) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
}

const defaultRunGit: NonNullable<FixPipelineDeps["runGit"]> = (argv, opts) => {
	const { promise, resolve } = Promise.withResolvers<{
		exitCode: number | null;
		stdout: string;
		stderr: string;
	}>();
	const child = spawn("git", [...argv], { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	child.on("error", (error) =>
		resolve({ exitCode: null, stdout, stderr: `${stderr}${error.message}` }),
	);
	child.on("close", (code) => resolve({ exitCode: code, stdout, stderr }));
	if (opts.input !== undefined) child.stdin.end(opts.input);
	else child.stdin.end();
	return promise;
};

function failureDetail(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

export async function runFixPipeline(
	input: FixPipelineInput,
	deps: FixPipelineDeps,
): Promise<FixPipelineOutcome> {
	const exhausted = fixBudgetCheck(input.budgets);
	if (exhausted !== undefined) {
		// Breached before the first model call: reject without consuming an invocation.
		return { status: "rejected", reason: `budget_exhausted: ${exhausted}` };
	}
	let patch: string;
	try {
		patch = await deps.coder({
			findings: input.findings,
			diff: input.diff,
			files: input.files,
			...(input.ciFailures ? { ciFailures: input.ciFailures } : {}),
		});
	} catch (error) {
		return { status: "failed", error: failureDetail(error) };
	}
	if (patch.trim() === "") return { status: "rejected", reason: "empty_patch" };

	const evaluation = evaluatePatch({
		patch,
		prFiles: input.prFiles,
		cumulativeFiles: input.cumulativeFiles ?? [],
		cumulativeLines: input.cumulativeLines ?? 0,
	});
	if (!evaluation.ok) {
		return { status: "rejected", reason: evaluation.reasons.join("; "), evaluation };
	}

	const runGit = deps.runGit ?? defaultRunGit;
	const workRoot = mkdtempSync(join(tmpdir(), "ultrathink-fix-"));
	const workDir = join(workRoot, "work");
	try {
		cpSync(input.checkoutDir, workDir, { recursive: true });
		const check = await runGit(["apply", "--check", "--whitespace=error-all", "-"], {
			cwd: workDir,
			input: patch,
		});
		if (check.exitCode !== 0) {
			return { status: "rejected", reason: "patch_does_not_apply", evaluation };
		}
		const applied = await runGit(["apply", "--whitespace=error-all", "-"], {
			cwd: workDir,
			input: patch,
		});
		if (applied.exitCode !== 0) {
			return { status: "rejected", reason: "patch_does_not_apply", evaluation };
		}

		// `git apply` leaves new files untracked, so the final `git diff` below
		// would drop exactly the new test files the witnesses are about to run
		// against. Intent-to-add on only the evaluated patch's new paths makes
		// them visible to that diff, so the returned patch and files match the
		// tree that was witnessed and tested; nothing else untracked is staged.
		const newPaths = evaluation.files.filter((file) => file.isNew).map((file) => file.path);
		if (newPaths.length > 0) {
			const intent = await runGit(["add", "--intent-to-add", "--", ...newPaths], { cwd: workDir });
			if (intent.exitCode !== 0) {
				return { status: "failed", error: "git add --intent-to-add failed after patch" };
			}
		}

		const runner = deps.runner ?? createSandboxRunner({ writableWork: true });
		const witnesses: { id: string; proven: boolean }[] = [];
		for (const finding of input.findings) {
			if (!finding.witness) continue;
			const result = await runProver(finding.witness, { cwd: workDir, runner });
			witnesses.push({ id: finding.id, proven: result.proven });
		}
		if (witnesses.some((witness) => !witness.proven)) {
			return { status: "rejected", reason: "witness_failed_after_patch", evaluation };
		}

		let testsPassed = true;
		if (input.testCommand && input.testCommand.length > 0) {
			const outcome = await runner([...input.testCommand], { cwd: workDir, timeoutMs: 600_000 });
			testsPassed = outcome.exitCode === 0;
			if (!testsPassed)
				return { status: "rejected", reason: "tests_failed_after_patch", evaluation };
		}

		const diffResult = await runGit(["diff", ...SAFE_DIFF_FLAGS, "--binary"], { cwd: workDir });
		if (diffResult.exitCode !== 0) {
			return { status: "failed", error: "git diff failed after patch" };
		}
		const finalPatch = diffResult.stdout;
		const finalEvaluation = evaluatePatch({
			patch: finalPatch,
			prFiles: input.prFiles,
			cumulativeFiles: input.cumulativeFiles ?? [],
			cumulativeLines: input.cumulativeLines ?? 0,
		});
		if (!finalEvaluation.ok) {
			return {
				status: "rejected",
				reason: finalEvaluation.reasons.join("; "),
				evaluation: finalEvaluation,
			};
		}
		const files = parsePatch(finalPatch).map((file) => ({
			path: file.path,
			contentsBase64: Buffer.from(readFileSync(join(workDir, file.path))).toString("base64"),
		}));
		return {
			status: "patched",
			patch: finalPatch,
			patchHash: finalEvaluation.patchHash,
			files,
			changedLines: finalEvaluation.changedLines,
			witnesses,
			testsPassed,
		};
	} catch (error) {
		return { status: "failed", error: failureDetail(error) };
	} finally {
		rmSync(workRoot, { recursive: true, force: true });
	}
}
