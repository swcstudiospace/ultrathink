// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm TREX reproduce-before-posting (Greptile-Parity Phase 6, SPE-46308).
 *
 * The discipline: a finding is posted only with a reproduction behind
 * it. `runRepro` executes a run plan's steps on a sandbox handle and
 * reports whether every step exited 0 with its required artifacts on
 * record. `evidenceComments` renders postable comment bodies carrying the
 * command, exit code, and bounded output excerpt - never bare claims.
 * An unreproduced run yields exactly one summary comment, never findings.
 */
import { dryRun, stepsForClass, type RepoRunPlan, type PrClass } from "./plans.ts";
import type { SandboxHandle, SandboxHost, SandboxRunResult } from "./host.ts";
import {
	resolveStageToggle,
	stageRunForResolution,
	type StageToggleEnv,
} from "../stage-toggles.ts";
import type { StageRun } from "../findings.ts";
import type { ShipStageToggles } from "../types.ts";

/** One executed reproduction step. */
export interface ReproStep {
	cmd: readonly string[];
	exitCode: number | null;
	timedOut: boolean;
	/** Output excerpt, bounded at capture. */
	output: string;
	artifactsFound: readonly string[];
	artifactsMissing: readonly string[];
}

/** The full reproduction record for one plan run. */
export interface ReproReport {
	repo: string;
	cls: string;
	reproduced: boolean;
	steps: ReproStep[];
	/** Present only when the trex stage was disabled or malformed (SPE-46314). */
	stageRun?: StageRun;
}

/** A comment body ready to post, with its provenance. */
export interface EvidenceComment {
	body: string;
	findingId?: string;
}

/** Checks which artifact paths exist under the handle workdir. Injected: the echo host has no filesystem. */
export type ArtifactChecker = (workdir: string, paths: readonly string[]) => readonly string[];

/** Maximum output excerpt chars per evidence comment. */
export const EVIDENCE_EXCERPT_CHARS = 2_000;

export interface RunReproOptions {
	cls: PrClass;
	timeoutMs?: number;
	maxBytes?: number;
	artifactChecker?: ArtifactChecker;
	now?: number | (() => number);
	stages?: ShipStageToggles;
	env?: StageToggleEnv;
}

/**
 * Runs every planned step on a fresh handle and reports reproduction.
 * The handle is always yielded, even when a step fails. Missing
 * artifacts fail the reproduction - a claim without its artifact is
 * not evidence.
 */
export async function runRepro(
	plan: RepoRunPlan,
	host: SandboxHost,
	workdir: string,
	options: RunReproOptions,
): Promise<ReproReport> {
	const trexResolution = resolveStageToggle("trex", {
		stages: options.stages,
		env: options.env ?? process.env,
	});
	if (!trexResolution.enabled) {
		const stageRun = stageRunForResolution(trexResolution);
		return {
			repo: plan.repo,
			cls: options.cls,
			reproduced: false,
			steps: [],
			...(stageRun ? { stageRun } : {}),
		};
	}
	const checkArtifacts = options.artifactChecker ?? (() => []);
	const maxBytes = options.maxBytes ?? plan.maxBytes;
	const listed = dryRun(plan, options.cls);
	const classSteps = stepsForClass(plan, options.cls);
	const stepTimeoutMs = (index: number): number =>
		options.timeoutMs ?? classSteps[index]?.timeoutMs ?? plan.timeoutMs;
	// The handle lease is sized from the plan's own step budget and
	// renewed while the plan runs. Hosts default to a fixture-scale
	// lease (60_000 on the runner host) that a real step outlives:
	// the host reaps the handle mid-plan and the next step dies with
	// unknown-handle (TREX pilot, substrate PR #731, 2026-12-31:
	// provenance and materialisation passed, then the stage failed
	// on exactly this). Renewal happens only while runRepro is
	// actively executing, so a handle whose owner vanished is still
	// reaped on the same bound.
	const leaseMs = listed.steps.reduce(
		(max, _step, index) => Math.max(max, stepTimeoutMs(index)),
		0,
	);
	const handle: SandboxHandle = host.acquire(workdir, {
		now: options.now,
		...(leaseMs > 0 ? { leaseMs } : {}),
	});
	try {
		const steps: ReproStep[] = [];
		for (const [index, step] of listed.steps.entries()) {
			if (index > 0 && leaseMs > 0) {
				host.heartbeat(handle, { now: options.now, leaseMs });
			}
			const renew =
				leaseMs > 0
					? setInterval(() => {
							try {
								host.heartbeat(handle, { now: options.now, leaseMs });
							} catch {
								// A lapsed handle surfaces at the next run call.
							}
						}, Math.max(1, Math.floor(leaseMs / 3)))
					: undefined;
			let result: SandboxRunResult;
			try {
				result = await host.run(handle, step.cmd, {
					timeoutMs: stepTimeoutMs(index),
					...(maxBytes !== undefined ? { maxBytes } : {}),
					now: options.now,
				});
			} finally {
				if (renew !== undefined) clearInterval(renew);
			}
			const required = classSteps[index]?.requiredArtifacts ?? [];
			const found = new Set(checkArtifacts(workdir, required));
			const missing = required.filter((artifact) => !found.has(artifact));
			steps.push({
				cmd: step.cmd,
				exitCode: result.exitCode,
				timedOut: result.timedOut,
				output: [result.stdout, result.stderr]
					.filter((part) => part.length > 0)
					.join("\n")
					.slice(0, EVIDENCE_EXCERPT_CHARS),
				artifactsFound: required.filter((artifact) => found.has(artifact)),
				artifactsMissing: missing,
			});
		}
		const reproduced =
			steps.length > 0 &&
			steps.every(
				(step) => step.exitCode === 0 && !step.timedOut && step.artifactsMissing.length === 0,
			);
		return { repo: plan.repo, cls: options.cls, reproduced, steps };
	} finally {
		host.yield(handle);
	}
}

/** Renders untrusted text safe for a single-line inline-code span: backticks broken, line splits flattened. */
function escapeInlineCode(value: string): string {
	return value.replace(/`/g, "'").replace(/[\r\n]+/g, " ");
}

/** Renders untrusted output safe inside a ``` fence by breaking fence runs. */
function escapeFence(value: string): string {
	return value.replace(/```/g, "``'");
}

/**
 * Renders postable evidence comments. Reproduced runs yield one comment
 * per step; unreproduced runs yield exactly one summary and no findings.
 */
export function evidenceComments(report: ReproReport, findingId?: string): EvidenceComment[] {
	if (!report.reproduced) {
		return [
			{
				body: [
					`TREX could not reproduce this on \`${escapeInlineCode(report.repo)}\` (${report.cls}).`,
					...report.steps.map(
						(step, index) =>
							`Step ${index + 1} \`${escapeInlineCode(step.cmd.join(" "))}\`: exit ${String(step.exitCode)}${step.timedOut ? " (timed out)" : ""}${step.artifactsMissing.length > 0 ? `; missing artifacts: ${step.artifactsMissing.map(escapeInlineCode).join(", ")}` : ""}`,
					),
					"No findings posted without a reproduction.",
				].join("\n"),
			},
		];
	}
	return report.steps.map((step, index) => ({
		body: [
			`TREX reproduced on \`${escapeInlineCode(report.repo)}\` (${report.cls}), step ${index + 1}/${report.steps.length}.`,
			`Command: \`${escapeInlineCode(step.cmd.join(" "))}\` (exit ${String(step.exitCode)})`,
			"Output:",
			"```",
			escapeFence(step.output) || "(empty)",
			"```",
		].join("\n"),
		findingId,
	}));
}
