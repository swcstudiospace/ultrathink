// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm TREX per-repo run plans (Greptile-Parity Phase 6, SPE-46307).
 *
 * A run plan says WHAT a TREX sandbox executes for one repo: the test
 * commands, bounds, required artifacts, and whether rehearsal must pass
 * first. Engagement is all-PR per the Phase 6 HITL decision; plans vary
 * depth by PR class (light / standard / full), never on/off. Rehearsal is
 * a pure dry-run over the plan shape - a plan that cannot even be listed
 * never reaches a sandbox.
 */
import type { RiskTier } from "../../review/policy.ts";

export const PR_CLASSES = ["light", "standard", "full"] as const;
export type PrClass = (typeof PR_CLASSES)[number];

/** PR class from the brief tier: depth varies, engagement does not. */
export function prClassForTier(tier: RiskTier): PrClass {
	if (tier === "T3") return "full";
	if (tier === "T2") return "standard";
	return "light";
}

/** One sandbox-executable step. */
export interface PlannedStep {
	cmd: readonly string[];
	/** Per-step timeout override; defaults to the plan timeout. */
	timeoutMs?: number;
	/** Artifact paths the step must produce for the run to count. */
	requiredArtifacts?: readonly string[];
	/**
	 * Tracked paths this step's own suite rewrites by design
	 * (suite-rewrite ruling, owner ruling 2027-01-02): generated
	 * or measured artefacts the suite regenerates in place while
	 * it runs. Declaring a path is a reviewed plan act, never an
	 * excuse by itself - the runner host attributes the change
	 * only when a confirmation re-execution of the step writes
	 * the path again, and discloses every attributed rewrite on
	 * the run result. A path the suite does not actually rewrite
	 * refuses like any other tracked-content change.
	 */
	suiteRewrites?: readonly string[];
}

export interface RepoRunPlan {
	/** owner/repo this plan governs. */
	repo: string;
	steps: readonly PlannedStep[];
	timeoutMs: number;
	maxBytes?: number;
	/** Rehearsal (dry-run) must pass before any live run. */
	rehearsalRequired: boolean;
	/** Class-specific step overrides; absent classes inherit the base steps. */
	byClass?: Partial<Record<PrClass, readonly PlannedStep[]>>;
}

export type RunPlanErrorKind =
	"bad-repo" | "bad-steps" | "bad-command" | "bad-timeout" | "bad-bytes";

export class RunPlanError extends Error {
	constructor(
		readonly kind: RunPlanErrorKind,
		detail: string,
	) {
		super(`run plan ${kind}: ${detail}`);
	}
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * A declared suite-rewrite path must name one tracked file inside
 * the worktree: relative, no empty/dot/dot-dot segments, no `.git`
 * segment in any of its spellings, no backslash or drive prefix -
 * the same shape the runner host's tree-path safety check enforces
 * on pinned entries, applied at plan validation so a malformed
 * declaration fails the rehearsal instead of reaching a sandbox.
 */
function isSafeSuiteRewritePath(path: unknown): path is string {
	if (
		typeof path !== "string" ||
		path.length === 0 ||
		path.includes("\0") ||
		path.startsWith("/") ||
		path.endsWith("/") ||
		/^[A-Za-z]:/.test(path) ||
		path.includes("\\")
	)
		return false;
	for (const segment of path.split("/")) {
		if (segment.length === 0 || segment === "." || segment === "..") return false;
		if (/^\.git($|~|\.)/i.test(segment)) return false;
	}
	return true;
}

function checkSteps(steps: unknown): asserts steps is readonly PlannedStep[] {
	if (!Array.isArray(steps) || steps.length === 0 || steps.length > 32) {
		throw new RunPlanError("bad-steps", "expected 1..32 steps");
	}
	for (const step of steps) {
		if (typeof step !== "object" || step === null) {
			throw new RunPlanError("bad-steps", "expected step objects");
		}
		const { cmd, timeoutMs, requiredArtifacts, suiteRewrites } = step as Record<string, unknown>;
		if (!Array.isArray(cmd) || cmd.length === 0 || cmd.some((part) => typeof part !== "string")) {
			throw new RunPlanError("bad-command", "expected a non-empty string command per step");
		}
		if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || (timeoutMs as number) <= 0)) {
			throw new RunPlanError("bad-timeout", "expected a finite step timeoutMs > 0");
		}
		if (
			requiredArtifacts !== undefined &&
			(!Array.isArray(requiredArtifacts) ||
				requiredArtifacts.some((artifact) => typeof artifact !== "string"))
		) {
			throw new RunPlanError("bad-steps", "expected string artifact paths");
		}
		if (
			suiteRewrites !== undefined &&
			(!Array.isArray(suiteRewrites) ||
				suiteRewrites.length > 64 ||
				suiteRewrites.some((rewrite) => !isSafeSuiteRewritePath(rewrite)))
		) {
			throw new RunPlanError(
				"bad-steps",
				"expected suiteRewrites to be workdir-relative tracked paths",
			);
		}
	}
}

/** Validates an untrusted run-plan input. Unknown classes are rejected. */
export function parseRunPlan(input: {
	repo?: unknown;
	steps?: unknown;
	timeoutMs?: unknown;
	maxBytes?: unknown;
	rehearsalRequired?: unknown;
	byClass?: unknown;
}): RepoRunPlan {
	if (typeof input !== "object" || input === null) {
		throw new RunPlanError("bad-repo", "expected a run plan object");
	}
	if (typeof input.repo !== "string" || !REPO_PATTERN.test(input.repo)) {
		throw new RunPlanError("bad-repo", "expected owner/name");
	}
	checkSteps(input.steps);
	if (!Number.isFinite(input.timeoutMs) || (input.timeoutMs as number) <= 0) {
		throw new RunPlanError("bad-timeout", "expected a finite plan timeoutMs > 0");
	}
	if (
		input.maxBytes !== undefined &&
		(!Number.isFinite(input.maxBytes) || (input.maxBytes as number) <= 0)
	) {
		throw new RunPlanError("bad-bytes", "expected a finite maxBytes > 0");
	}
	if (typeof input.rehearsalRequired !== "boolean") {
		throw new RunPlanError("bad-steps", "expected a rehearsalRequired boolean");
	}
	let byClass: RepoRunPlan["byClass"];
	if (input.byClass !== undefined) {
		if (
			typeof input.byClass !== "object" ||
			input.byClass === null ||
			Array.isArray(input.byClass)
		) {
			throw new RunPlanError("bad-steps", "expected a byClass object");
		}
		byClass = {};
		for (const [cls, steps] of Object.entries(input.byClass)) {
			if (cls !== "light" && cls !== "standard" && cls !== "full") {
				throw new RunPlanError("bad-steps", `unknown PR class ${cls}`);
			}
			checkSteps(steps);
			(byClass as Record<string, readonly PlannedStep[]>)[cls] = steps;
		}
	}
	return {
		repo: input.repo,
		steps: input.steps,
		timeoutMs: input.timeoutMs as number,
		...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes as number } : {}),
		rehearsalRequired: input.rehearsalRequired,
		...(byClass ? { byClass } : {}),
	};
}

/** Steps for a PR class: class override wins, base steps are the fallback. */
export function stepsForClass(plan: RepoRunPlan, cls: PrClass): readonly PlannedStep[] {
	return plan.byClass?.[cls] ?? plan.steps;
}

/** Pure dry-run: the exact step list a live run would execute, validated without a sandbox. */
export function dryRun(
	plan: RepoRunPlan,
	cls: PrClass,
): { steps: { cmd: readonly string[]; timeoutMs: number }[] } {
	const timeoutMs = plan.timeoutMs;
	return {
		steps: stepsForClass(plan, cls).map((step) => ({
			cmd: step.cmd,
			timeoutMs: step.timeoutMs ?? timeoutMs,
		})),
	};
}

/** Rehearsal verdict: the plan shape is sound exactly when it parses. */
export function rehearsePlan(
	input: unknown,
): { ok: true; plan: RepoRunPlan } | { ok: false; error: string } {
	try {
		return { ok: true, plan: parseRunPlan(input as Parameters<typeof parseRunPlan>[0]) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
