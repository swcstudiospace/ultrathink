// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Security-stage orchestration for the CI driver (Greptile-Parity
 * Phase 4): computes the PR diff once, fans it out to the security
 * stages, and returns their findings plus their run records for the
 * ledger and the verdict. The stages are deterministic-first (SCA, then
 * Opengrep, then the AI chained-exploit pass); each stage degrades
 * independently - a stage that errors records "failed" with the reason
 * and the review proceeds, because a degraded stage disclosed on the
 * verdict is worth more than a review that never posts.
 *
 * Every stage has an off-switch (the programme's complexity budget: a
 * stage that cannot name its off-switch does not ship): the env vars
 * MUSE_SECURITY_SCA, MUSE_SECURITY_OPENGREP and MUSE_SECURITY_AI, set
 * to off / 0 / false, disable the stage, which then records "skipped"
 * with the reason. Disabling is a disclosure, not a silence: the
 * verdict's stage line names the switch that turned the stage off.
 * Per-repo config (ship.stages, SPE-46314) beats the env switch;
 * malformed env values fail closed as a failed stage run.
 */
import { AI_SECURITY_STAGE, runAiSecurityStage } from "./ai-security.ts";
import { baseBranch } from "./claude-review.ts";
import type { RawFinding, StageRun } from "./findings.ts";
import { SAFE_DIFF_FLAGS } from "./git-safe-diff.ts";
import { OPENGREP_STAGE, runOpengrepStage } from "./opengrep.ts";
import type { HierarchyProviderSeams, HierarchySession } from "./review-hierarchy.ts";
import { runScaStage, SCA_STAGE, type ScaWaiver } from "./sca.ts";
import { defaultRun } from "./run.ts";
import type { Run, ShipStageToggles } from "./types.ts";
import {
	parseStageToggleEnv,
	resolveStageToggle,
	stageRunForResolution,
	type StageToggleEnv,
} from "./stage-toggles.ts";

/**
 * True when the stage's env switch leaves it on. Unset and on-values
 * enable; off-values and malformed values fail closed (disabled).
 * Run-level resolution (config beats env) lives in stage-toggles.ts.
 */
export function securityStageEnabled(env: StageToggleEnv, envVar: string): boolean {
	const parsed = parseStageToggleEnv(env[envVar]);
	return parsed.state === "unset" || parsed.state === "on";
}

/** The PR diff plus the per-file added-line map the diff-scoped stages filter by. */
export interface PrDiff {
	base: string;
	diff: string;
	changedFiles: string[];
	/** New-file line numbers the diff adds, per path (RIGHT side). */
	addedLines: Map<string, Set<number>>;
}

/** Changed file paths from a unified diff (the b/ side of each file header). */
export function parseDiffChangedFiles(diff: string): string[] {
	const files: string[] = [];
	for (const line of diff.split("\n")) {
		const match = /^\+\+\+ b\/(.+)$/.exec(line);
		if (match && match[1] !== "/dev/null") files.push(match[1] as string);
	}
	return files;
}

/**
 * Added-line map from a unified diff: for each file, the new-file line
 * numbers of its `+` lines. Hunk headers reset the running line number;
 * context lines advance it; deletions do not appear on the RIGHT side.
 */
export function parseDiffAddedLines(diff: string): Map<string, Set<number>> {
	const added = new Map<string, Set<number>>();
	let current: string | undefined;
	let newLine = 0;
	for (const line of diff.split("\n")) {
		const fileMatch = /^\+\+\+ b\/(.+)$/.exec(line);
		if (fileMatch) {
			current = fileMatch[1] === "/dev/null" ? undefined : (fileMatch[1] as string);
			continue;
		}
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			newLine = Number(hunk[1]);
			continue;
		}
		if (current === undefined) continue;
		if (line.startsWith("+")) {
			let set = added.get(current);
			if (!set) {
				set = new Set<number>();
				added.set(current, set);
			}
			set.add(newLine);
			newLine++;
		} else if (line.startsWith("-") || line.startsWith("\\")) {
			// Deletion or "\ No newline" marker: no RIGHT-side line.
		} else if (line.length > 0) {
			newLine++;
		}
	}
	return added;
}

/**
 * Computes the PR diff exactly as the incumbent reviewer does (gh pr
 * view for the base, fetch, git diff origin/<base>...<headSha>) so every
 * stage reads the same diff the reviewer scored. Returns undefined with
 * the reason on any failure; the caller records the stages as failed.
 */
function getPrDiff(input: {
	run?: Run;
	cwd: string;
	repo: string;
	prNumber: number;
	headSha: string;
	timeoutMs: number;
}): PrDiff | { error: string } {
	const run = input.run ?? defaultRun;
	const view = run(
		["gh", "pr", "view", String(input.prNumber), "--repo", input.repo, "--json", "baseRefName"],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (view.exitCode !== 0)
		return { error: `gh pr view failed: ${view.stderr.trim().slice(0, 160)}` };
	const base = baseBranch(view.stdout);
	if (!base) return { error: "gh pr view returned no usable base branch" };
	const fetched = run(["git", "fetch", "--quiet", "origin", "--", base], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (fetched.exitCode !== 0)
		return { error: `git fetch failed: ${fetched.stderr.trim().slice(0, 160)}` };
	const diff = run(["git", "diff", ...SAFE_DIFF_FLAGS, `origin/${base}...${input.headSha}`], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (diff.exitCode !== 0) return { error: `git diff failed: ${diff.stderr.trim().slice(0, 160)}` };
	return {
		base,
		diff: diff.stdout,
		changedFiles: parseDiffChangedFiles(diff.stdout),
		addedLines: parseDiffAddedLines(diff.stdout),
	};
}

export interface SecurityOutcome {
	/** Run records for the security stages only; the caller adds the incumbent's own record. */
	stageRuns: StageRun[];
	/** Raw findings from every stage that ran, in stage order (deterministic first). */
	raws: RawFinding[];
	/** Accepted-risk waivers for the driver to apply to the ledger after reconciliation. */
	waivers: ScaWaiver[];
}

/**
 * Runs the security stages for one review round. The diff is computed
 * once and shared; a diff failure fails every enabled stage with the
 * same reason (each records it, so the verdict shows the whole trio as
 * degraded rather than one opaque gap). The AI chained-exploit pass is
 * async: it runs the five-bot hierarchy (Muse, then Claude, DeepSeek,
 * Qwen and OpenRouter), so each enabled leg can replace a failed one.
 */
export async function runSecurityStages(input: {
	run?: Run;
	cwd: string;
	repo: string;
	prNumber: number;
	headSha: string;
	timeoutMs: number;
	env?: Record<string, string | undefined>;
	/** Per-repo stage toggles (SPE-46314); beats env switches when present. */
	stages?: ShipStageToggles;
	/** Whether the KB context pack is on record for this PR (AI-pass corroboration). */
	kbPackPresent?: boolean;
	/** Test seam: replaces the diff computation. */
	diff?: PrDiff | { error: string };
	/** Test seams for the completer legs of the AI pass's hierarchy. */
	providers?: HierarchyProviderSeams;
	/** Sticky hierarchy session shared across rounds of one run. */
	session?: HierarchySession;
	/** Configured `ship.openrouterModel`; the env selection still overrides it. */
	openrouterModel?: string;
}): Promise<SecurityOutcome> {
	const env = input.env ?? process.env;
	const stageRuns: StageRun[] = [];
	const raws: RawFinding[] = [];
	const waivers: ScaWaiver[] = [];
	const scaResolution = resolveStageToggle("sca", { stages: input.stages, env });
	const opengrepResolution = resolveStageToggle("opengrep", { stages: input.stages, env });
	const aiResolution = resolveStageToggle("aiSecurity", { stages: input.stages, env });
	const scaEnabled = scaResolution.enabled;
	const opengrepEnabled = opengrepResolution.enabled;
	const aiEnabled = aiResolution.enabled;
	const recordDisabled = (resolution: typeof scaResolution): void => {
		const run = stageRunForResolution(resolution);
		if (run) stageRuns.push(run);
	};
	if (!scaEnabled && !opengrepEnabled && !aiEnabled) {
		recordDisabled(scaResolution);
		recordDisabled(opengrepResolution);
		recordDisabled(aiResolution);
		return { stageRuns, raws, waivers };
	}
	const diff = input.diff ?? getPrDiff(input);
	if ("error" in diff) {
		if (scaEnabled) stageRuns.push({ stage: SCA_STAGE, status: "failed", detail: diff.error });
		else recordDisabled(scaResolution);
		if (opengrepEnabled)
			stageRuns.push({ stage: OPENGREP_STAGE, status: "failed", detail: diff.error });
		else recordDisabled(opengrepResolution);
		if (aiEnabled)
			stageRuns.push({ stage: AI_SECURITY_STAGE, status: "failed", detail: diff.error });
		else recordDisabled(aiResolution);
		return { stageRuns, raws, waivers };
	}
	if (!scaEnabled) {
		recordDisabled(scaResolution);
	} else {
		const sca = runScaStage({
			run: input.run,
			cwd: input.cwd,
			base: diff.base,
			headSha: input.headSha,
			changedFiles: diff.changedFiles,
			timeoutMs: input.timeoutMs,
		});
		stageRuns.push(sca.run);
		raws.push(...sca.raws);
		waivers.push(...sca.waivers);
	}
	if (!opengrepEnabled) {
		recordDisabled(opengrepResolution);
	} else {
		const opengrep = runOpengrepStage({
			run: input.run,
			cwd: input.cwd,
			headSha: input.headSha,
			diff,
			timeoutMs: input.timeoutMs,
			env,
		});
		stageRuns.push(opengrep.run);
		raws.push(...opengrep.raws);
	}
	if (!aiEnabled) {
		recordDisabled(aiResolution);
	} else {
		// The AI pass runs last, over the deterministic stages' findings
		// collected so far; it only adds findings, never edits theirs.
		const ai = await runAiSecurityStage({
			run: input.run,
			cwd: input.cwd,
			diff,
			deterministic: raws,
			kbPackPresent: input.kbPackPresent ?? false,
			env,
			timeoutMs: input.timeoutMs,
			...(input.providers ? { providers: input.providers } : {}),
			...(input.session ? { session: input.session } : {}),
			...(input.openrouterModel ? { openrouterModel: input.openrouterModel } : {}),
		});
		stageRuns.push(ai.run);
		raws.push(...ai.raws);
	}
	return { stageRuns, raws, waivers };
}
