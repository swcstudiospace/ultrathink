// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import type { DecisionRecord, DecisionsErrorKind } from "../decisions/types.ts";
import { OPENROUTER_REVIEW_MODEL } from "../muse/types.ts";
import type { DriverScore } from "./findings.ts";

/** Greptile's confidence scale: scores run 0..5 and 5 ("5/5") is the maximum. */
export const GREPTILE_MAX_SCORE = 5;

/**
 * Per-stage engagement toggles (SPE-46314): each key absent means the
 * stage engages subject to its env switch, then defaults on. A present
 * boolean beats the env switch. See stage-toggles.ts for resolution.
 */
export interface ShipStageToggles {
	sca?: boolean;
	opengrep?: boolean;
	aiSecurity?: boolean;
	trex?: boolean;
	panel?: boolean;
}
export interface ShipConfig {
	/** Ship is opt-in: false means a skill run never pushes, opens a PR or merges. */
	enabled: boolean;
	autoMerge: boolean;
	/** Skill-name prefixes that trigger ship; empty = every skill run. */
	skills: string[];
	minScore: number;
	requireNoComments: boolean;
	maxRounds: number;
	mergeMethod: "squash" | "merge" | "rebase";
	deleteBranch: boolean;
	/** Greptile organization id or handle passed on every Greptile MCP call; "" = let Greptile pick (single-org accounts). */
	greptileOrganization: string;
	reviewTimeoutMs: number;
	pollMs: number;
	/** Longest a single `review` call blocks before returning "pending"; fits every host's default shell timeout. */
	waitMs: number;
	/** Re-triggers of a failed or timed-out Greptile review per head commit before the ship blocks (0 = none). */
	reviewRetries: number;
	/** How long `merge` keeps retrying one reviewed head commit, from the first time it waited on it, before the ship blocks. */
	mergeTimeoutMs: number;
	/**
	 * "gate": the LLM judge must say done with confidence >= 0.7 (today's behavior).
	 * "advisory": only the deterministic rules gate `done`; the judge verdict is recorded and shown in the PR body,
	 * and the merge gate (Greptile >= minScore, no open threads, CI) is unchanged.
	 */
	judge: JudgeMode;
	/**
	 * Which reviewer the ship review step uses. "greptile": the Greptile review (MCP or CLI, today's behavior;
	 * deprecated once the App gate is promoted). "claude": a headless `claude -p` review of the PR diff (see
	 * claude-review.ts). "muse": a headless Muse review of the PR diff via the Muse subscription transport
	 * (see muse-review.ts + review/muse-ember.ts). "hierarchy": the three-bot chain Muse > Qwen >
	 * OpenRouter, each bot replacing the previous on ANY transport failure, sticky for the run (see
	 * review/qwen.ts + review/omp-openrouter.ts). "coderabbit": CodeRabbit's native verdict from its open PR
	 * review threads (see coderabbit-review.ts); it has no 0..5 score. "app": the GitHub App's canonical
	 * confidence-score artifact for this head (see app-review.ts); ship scores nothing itself. "none": no review
	 * runs; stepReview records an explicit ReviewWaiver for the head instead of a fabricated completed round,
	 * and the merge gate accepts only that waiver.
	 */
	reviewer: Reviewer;
	/**
	 * OpenRouter model id (`<vendor/model>[:variant]`) the hierarchy reviewer's third bot runs;
	 * validated by `isOpenRouterModelId` in config parsing. `ULTRATHINK_REVIEW_MODEL` still
	 * overrides it for a run (see `resolveReviewModels`); `review model` in chat edits it in the
	 * user config only. A project layer cannot set it (see `tightenShip`).
	 */
	openrouterModel: string;
	/**
	 * Names allowed to make an owner decision (`ultrathink-ship resolve --owner`, `--owner-override`). User files only; a
	 * project layer is ignored. Empty means no owner decision is accepted.
	 */
	owners: readonly string[];
	/**
	 * Per-stage engagement toggles (SPE-46314). Undefined or an absent
	 * key leaves the stage on subject to its env switch; a present
	 * boolean wins over env. Disabled stages record skipped StageRuns
	 * naming this switch (or the env switch when env disabled it).
	 */
	stages?: ShipStageToggles;
	/**
	 * Driver-score gate mode (Wave 2 folded fix F1, SPE-47511).
	 * "gate" (the DEFAULT): when a round carries a driver-computed score
	 * (`ReviewResult.driverScore`, from `computeDriverScore`), the merge
	 * gate (`reviewPasses`/`mergeGate`) judges THAT score against
	 * `minScore` instead of the reviewer's self-assessed `score`.
	 * "shadow": one-release rollback mode - both scores are logged, but
	 * the gate keeps judging the reviewer's self-assessed score (the
	 * pre-flip behaviour). The env var `MUSE_DRIVER_SCORE_SHADOW=on`
	 * forces "shadow" for a run regardless of this field (see merge.ts);
	 * a project config layer cannot set this field (user-only, see
	 * `tightenShip`). Rounds with no driver score (providers/paths that
	 * do not reconcile findings) keep judging the self-assessed score
	 * in both modes.
	 */
	driverScoreGate?: DriverScoreGateMode;
}

/** How the driver-computed score takes part in the merge gate; see `ShipConfig.driverScoreGate`. */
export type DriverScoreGateMode = "gate" | "shadow";

/** How the pre-PR LLM done-judge takes part in `assess`; see ShipConfig.judge. */
export type JudgeMode = "gate" | "advisory";

/** Every reviewer `ship.reviewer` may name. `"hierarchy"` is the three-bot chain: Muse (primary) > Qwen > OpenRouter (via omp), each replacing the previous on any failure. */
export type Reviewer = "greptile" | "claude" | "muse" | "hierarchy" | "coderabbit" | "app" | "none";

export const REVIEWERS: readonly Reviewer[] = [
	"greptile",
	"claude",
	"muse",
	"hierarchy",
	"coderabbit",
	"app",
	"none",
];

export const JUDGE_MODES: readonly JudgeMode[] = ["gate", "advisory"];

export const MERGE_METHODS: readonly ShipConfig["mergeMethod"][] = ["squash", "merge", "rebase"];

export const DEFAULT_SHIP_CONFIG: ShipConfig = {
	enabled: false,
	autoMerge: false,
	skills: ["gsd-"],
	minScore: 5,
	requireNoComments: true,
	maxRounds: 5,
	mergeMethod: "squash",
	deleteBranch: false,
	greptileOrganization: "",
	reviewTimeoutMs: 1_200_000,
	pollMs: 20_000,
	waitMs: 100_000,
	reviewRetries: 3,
	mergeTimeoutMs: 3_600_000,
	judge: "gate",
	// Rollout note (ADR-0022, v1.36 phase 179): the default reviewer is "muse"
	// ahead of the LP6/LP9 calibration and soak, by locked HITL decision
	// (`reviewer_default = muse_default` in v1.36-CONTEXT.md). The parity claim
	// therefore precedes measurement; the calibration fast-track (phase 181)
	// decides whether this promotion survives. Every other reviewer stays
	// selectable via `ship.reviewer`, and demotion is a config flip
	// (`ship.reviewer` back to a calibrated reviewer) - no code path depends
	// on Muse being the default.
	reviewer: "muse",
	openrouterModel: OPENROUTER_REVIEW_MODEL,
	owners: [],
	// Wave 2 flip (SPE-47511): the driver-computed score gates by default;
	// "shadow" is the one-release rollback (config or MUSE_DRIVER_SCORE_SHADOW=on).
	driverScoreGate: "gate",
};

export interface GitSignals {
	branch?: string;
	base?: string;
	onBase: boolean;
	ahead: number;
	dirty: string[];
	untracked: number;
	/** owner/repo */
	repo?: string;
	pushed: boolean;
}

/** Evidence of the latest archived GSD milestone (`gsd-autonomous` moves phases out of `.planning/phases`). */
export interface MilestoneEvidence {
	/** Archived milestone version, e.g. "v2.0" (from `.planning/milestones/<version>-phases/`). */
	version: string;
	/** One entry per archived phase dir that has a `*-VERIFICATION.md`, sorted by phase dir name; status = frontmatter `status:`. */
	verifications: { phase: string; status: string }[];
	/** From `.planning/milestones/<version>-MILESTONE-AUDIT.md` frontmatter, when present. */
	audit?: { status: string; scores: Record<string, string> };
}

export interface GsdSignals {
	phaseCount: number;
	completedPhases: number;
	/** False when `.planning/` is neither tracked nor git-ignored (possibly stray planning from another tool). */
	trusted: boolean;
	/** STATE.md frontmatter `status:`, when present. */
	state?: string;
	verification?: { phase: string; status: string };
	/** A roadmap exists but gsd-tools.cjs was found neither via `GSD_TOOLS` nor in any standard GSD install location. */
	toolsMissing?: boolean;
	/** A project-local gsd-tools.cjs exists but is tracked by the repository being shipped, so it was skipped (never run). */
	toolsTracked?: boolean;
	/** gsd-tools.cjs resolved but `node` could not be spawned to run it (exit 127 / ENOENT). */
	nodeMissing?: boolean;
	/** Latest archived milestone; set only when no active phase under `.planning/phases/` has a `*-VERIFICATION.md`. */
	milestone?: MilestoneEvidence;
}

export interface ShipSignals {
	git: GitSignals;
	gsd?: GsdSignals;
	/** The operator excluded the repository's GSD roadmap from this assessment (`assess --ignore-gsd`). */
	gsdIgnored?: boolean;
	graph?: { nodes: number; workflowUnits: number };
}

/** The LLM done-judge's parsed verdict. */
export interface JudgeVerdict {
	done: boolean;
	confidence: number;
	summary: string;
	gaps: string[];
}

/** Structured degraded verdict (SPE-35302): Jev errored, so the gate could not run. Never a silent pass. */
export interface JevDegradedVerdict {
	judge: "jev";
	error: DecisionsErrorKind;
	reason: string;
}

export interface Assessment {
	done: boolean;
	confidence: number;
	summary: string;
	gaps: string[];
	signals: ShipSignals;
	source: "llm" | "rules" | "jev";
	/** Judge mode the assessment ran under. */
	mode?: JudgeMode;
	/** The judge verdict, or `error` when the judge was unavailable or failed (both modes). */
	judge?: JudgeVerdict & { error?: string };
	/**
	 * Label of the provider route that answered the judge. Present whenever a judge was attempted, including
	 * when it failed; absent when no judge was run (no completer, or a rule gap returned first).
	 */
	judgedBy?: string;
	/** Jev ship decision; absent when the point was inactive or a rule gap returned first. */
	decision?: DecisionRecord;
	/** Structured degraded verdict; present iff the Jev judge errored (SPE-35302). */
	degraded?: JevDegradedVerdict;
	at: number;
}

export interface ReviewComment {
	path?: string;
	line?: number;
	body: string;
	severity?: string;
	/** Finding kind (findings.ts FINDING_KINDS) the reviewer stamped; absent for providers that do not classify. */
	kind?: string;
	/**
	 * Ledger id of the finding this comment was reconciled into (Greptile-Parity
	 * Phase 2), stamped by the CI driver after the round; absent outside the
	 * muse CI path. Fix rounds bind to this id, never to the comment text.
	 */
	findingId?: string;
	securityIssue?: boolean;
	/** GitHub review thread id (PR mode), for replying to and resolving the finding. */
	threadId?: string;
	/** Review category the provider stamped in the body (e.g. CodeRabbit's `potential-issue`); absent when none was stamped. */
	category?: string;
}

export interface ReviewResult {
	source: "pr" | "cli";
	/**
	 * "pending": the review is still running server-side; call again to resume it.
	 * "unverified": the review completed, but GitHub thread verification failed; retry the scan without restarting the review.
	 * "blocked": Greptile is not usable as configured (no credential or CLI, organization not chosen); `error` says how to fix it.
	 */
	status: "completed" | "pending" | "unverified" | "timeout" | "failed" | "blocked";
	/** Greptile/Claude 0..5 score; null when the provider gives none (CodeRabbit) or no score was produced. Never synthesized for CodeRabbit. */
	score: number | null;
	/**
	 * Native verdict for a score-less provider (CodeRabbit): "pass" when it has no open findings, "fail" when it
	 * does. When present, `reviewPasses`/`mergeGate` judge this verdict (plus open comments) instead of demanding
	 * a numeric score. Absent for Greptile and Claude, which are judged by `score`.
	 */
	verdict?: "pass" | "fail";
	/**
	 * Advisory confidence in the score (0..1), from providers that report one (Muse). Recorded and shown, never
	 * gating: Phase 160 owns calibration. Undefined for providers that report none; the gate treats undefined as
	 * not-applicable, never as 0.
	 */
	confidence?: number;
	/**
	 * Driver-computed score (Greptile-Parity Phase 2, rubric in findings.ts):
	 * computed by the CI driver from the round's reconciled findings and
	 * recorded on every completed muse review. Since the Wave 2 enforcement
	 * flip (SPE-47511) it IS the gate input by default: `reviewPasses`/
	 * `mergeGate` judge this score instead of `score` (the reviewer's
	 * self-assessment), unless shadow mode is engaged via
	 * `ShipConfig.driverScoreGate: "shadow"` or `MUSE_DRIVER_SCORE_SHADOW=on`.
	 * Absent for providers and paths that do not reconcile findings; those
	 * keep judging `score` in both modes.
	 */
	driverScore?: DriverScore;
	/** Model id that produced the review (Muse: the Ember model); absent when the provider names none. */
	model?: string;
	/** Which review core produced this result (Muse: "muse-ember"); absent for providers without one. */
	signalSource?: string;
	comments: ReviewComment[];
	headSha?: string;
	reviewId?: string;
	url?: string;
	error?: string;
	at: number;
}

export interface PrRef {
	number: number;
	url: string;
	head: string;
	base: string;
	/** owner/repo, recorded by `pr`. */
	repo?: string;
	/** GitHub author login recorded at bind time, when verified; mark-merged requires it still match. */
	author?: string;
	/**
	 * HMAC (sessions anchor key, stored outside the writable sessions dir) over the session id, this PR tuple (number/repo/url/full head/base/author), the record's origin repos, and the stamp-time phase/slot, stamped by a GitHub-verified bind. `bound`/`find`/`mark-merged` require it: public PR fields plus a self-asserted `workRepos` in a planted file prove nothing without it (F-4).
	 */
	bindingProof?: string;
}

export interface PrStatus {
	state: "OPEN" | "MERGED" | "CLOSED";
	headSha: string;
	mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
	checks: "passing" | "pending" | "failing" | "none";
	url: string;
	/** PR author login, when GitHub reported one. */
	author?: string;
	/** PR base branch (`baseRefName`), when GitHub reported one. */
	base?: string;
	/** Head repository `owner/repo` when known; a fork PR names a repo other than the base repo. */
	headRepo?: string;
	/** True for a cross-repository (fork) PR, when GitHub reported it. */
	isCrossRepository?: boolean;
	/** ISO merge timestamp, when merged and GitHub reported one. */
	mergedAt?: string;
	/** Merge commit SHA GitHub reported for the merged PR, when known. */
	mergeSha?: string;
	/** Alias of `mergeSha` for callers naming the `mergeCommit` field. */
	mergeCommitSha?: string;
}

type ShipPhase = "not-done" | "pr-open" | "needs-fixes" | "ready" | "merged" | "blocked";

type ShipAttemptOutcome =
	| "passed"
	| "needs-fixes"
	| "failed"
	| "timeout"
	| "waiting"
	| "retry"
	| "merged"
	| "needs-agent"
	| "waived"
	| "blocked";

/** One review result or merge outcome, kept in ShipState.attempts for the audit trail. */
export interface ShipAttempt {
	at: number;
	step: "review" | "merge";
	headSha: string;
	outcome: ShipAttemptOutcome;
	score?: number | null;
	/** One line, at most 200 chars. */
	detail?: string;
}

/** Most attempts kept; older ones are dropped. */
export const MAX_ATTEMPTS = 50;

/** A finished ship of this session, kept in ShipState.history. */
export type ShipHistoryEntry = Omit<ShipState, "history">;

/** Most finished ships kept per session; older ones are dropped. */
export const MAX_SHIP_HISTORY = 10;

/**
 * Explicit waiver recorded when `ship.reviewer` is "none": no review ran for `headSha`, so there is deliberately
 * no completed round in `ShipState.rounds`. `reviewPasses`/`mergeGate` accept a merge only when this waiver is
 * present, names reviewer "none", and matches the PR head; the phase audit records it under `review-waiver:<sha>`.
 */
export interface ReviewWaiver {
	reviewer: "none";
	headSha: string;
	at: number;
	reason: string;
}

export interface ShipState {
	phase: ShipPhase;
	assessment?: Assessment;
	pr?: PrRef;
	rounds: ReviewResult[];
	mergedAt?: number;
	blockedReason?: string;
	nudgedAt?: number;
	/** Explicit review waiver for reviewer "none"; never a round. Cleared when a real review runs. */
	reviewWaiver?: ReviewWaiver;
	pending?: { headSha: string; source: "pr" | "cli"; since: number; runId?: string };
	attempts?: ShipAttempt[];
	/** Since when `merge` has waited on this head commit. */
	waiting?: { headSha: string; since: number };
	/**
	 * HMAC (sessions anchor key, which lives outside the writable sessions dir) over the session id, the bound PR tuple and the record's origin repos, stamped by a GitHub-verified bind. Readers (`bound`/`find`/`mark-merged`) require it: public PR fields plus a self-asserted `workRepos` in a planted file prove nothing without it (F-4).
	 */
	bindingProof?: string;
	/** HMAC over the binding proof inputs plus `mergedAt`/merge SHA, stamped by GitHub-verified mark-merged (phase/slot-bound); a merged claim in find/live/history requires it so forged merge provenance cannot launder on ref fields alone (F-5). */
	mergeProof?: string;
	/** Finished ships of this session, oldest first. */
	history?: ShipHistoryEntry[];
	updatedAt: number;
}

/** One synchronous child-process result, as returned by every {@link Run} seam. */
export interface RunResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export type Run = (
	argv: string[],
	opts?: { cwd?: string; timeoutMs?: number; stdin?: string; env?: Record<string, string> },
) => RunResult;
