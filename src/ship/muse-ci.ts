// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CI driver for the Muse Code Review gate (ADR-0020). One run reviews a PR with
 * the Muse reviewer, runs the convergence-bounded fix loop (no round cap;
 * owner directive 2026-12-08 - do not reintroduce a cap) when the review does not pass
 * (fixes pushed to the PR head branch; authored as muse-code-review[bot] when
 * the Bot identity is configured, else github-actions[bot]), publishes the
 * terminal verdict as the `Ultrathink Muse Review` check run plus the one
 * living verdict comment, and hands a passing PR to GitHub auto-merge. The
 * merge itself is GitHub's:
 * from inside a workflow run the PR's own check is still in progress, so the
 * unchanged mergeGate can only be satisfied once the run completes - arming
 * auto-merge is the fail-safe form (a check that later fails simply never
 * merges). Fail closed throughout (REQ-MR-04/05): an auth or review failure,
 * or a check run that cannot be posted, blocks everything. Entry points: the
 * reference workflow (.github/workflows/muse-review.yml) and the GitHub App
 * host, both via `bun src/ship/muse-ci.ts` with REPO / PR_NUMBER / HEAD_REF
 * in the env.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type WaveTrigger, waveSurfaces } from "../continuum/policy.ts";
import {
	continuumEnabled,
	type ContinuumSession,
	createContinuumSession,
} from "../continuum/session.ts";
import {
	crossRepositoryQuery,
	forkAnswer,
	type WaveAccess,
	waveAccess,
} from "../continuum/waves.ts";
import { assigneeName, CONTINUUM_MARKER } from "../continuum/log.ts";
import { adoptAuthorMuseToken } from "../github-app/oauth-store.ts";
import {
	base32Decode,
	base64Decode,
	escapeDecode,
	findDeepSecret,
	hexDecode,
	reverseText,
	rot13,
} from "./deep-decode.ts";
import { postFindingLineComments } from "./finding-comments.ts";
import {
	applyDispositionMarkers,
	commentHasVisibleDispositionMarker,
	computeDriverScore,
	createLedger,
	findingMatchKey,
	INCUMBENT_PROVENANCE,
	isOpenForScoring,
	normaliseFindingPath,
	normaliseKind,
	normaliseSeverity,
	parseLedgerFromComment,
	readjudicateLedger,
	reverifyLedger,
	rederiveImportedDispositions,
	reconcileRound,
	type DispositionComment,
	type Finding,
	type FindingLedger,
	type FindingsReturnRecord,
	type IgnoredMarker,
	type RawFinding,
	type ReAdjudicationSnapshot,
	type StageRun,
} from "./findings.ts";
import { buildAdjudicationPacket, renderAdjudicationPacket } from "./adjudication.ts";
import {
	buildFindingsReturnBundle,
	postFindingsReturnComment,
	resolveReturnAddressee,
} from "./findings-return.ts";
import {
	fixLoopRecordBlock,
	parseFixLoopRecord,
	resumePoint,
	type ResumePoint,
} from "./fix-loop-record.ts";
import type { ReviewedRound } from "./fix-loop-rules.ts";
import {
	addedLinesFromDiff,
	type ChangedRanges,
	changedRangesFromDiff,
} from "./finding-evidence.ts";
import { hasSecretShape, redactSecrets } from "../redact.ts";
import { SAFE_DIFF_FLAGS, withSafeDiffFlags } from "./git-safe-diff.ts";
import { classifyChecks, createGithub, failedCheckNames, type Github } from "./github.ts";
import {
	buildKbRequestMarker,
	countKbOmittedFiles,
	countKbParts,
	deriveKbParts,
	readKbPackHeader,
	type KbContextRequest,
	type KbPackHeader,
} from "./kb-context.ts";
import {
	checkScore,
	driverScoreGateMode,
	gateScoreLogLine,
	gatingScoreSource,
	mergeGate,
	reviewPasses,
} from "./merge.ts";
import { evaluateAbsoluteCheck, type AbsoluteCheckVerdict } from "./absolute-check.ts";
import {
	botRun,
	mintMuseBotToken,
	museBotAuthor,
	MUSE_BOT_SLUG,
	resolveMuseBotConfig,
	scrubMuseBotSecrets,
} from "./muse-bot.ts";
import { postMuseCheck, postMuseSkippedCheck } from "./muse-check.ts";
import {
	fixMuseFindings,
	isReviewArtifactPath,
	MUSE_FIX_BOT_AUTHOR,
	resolveFixLoopMaxRoundsInput,
	runMuseFixLoop,
	type MuseFixAuthor,
	type MuseFixLoopOutcome,
} from "./muse-fix-loop.ts";
import { MUSE_REVIEW_TIMEOUT_MS, reviewWithMuse } from "./muse-review.ts";
import { priorNotes } from "./review-memory.ts";
import {
	createCiSuitesSession,
	type CiSuitesSeams,
	type CiSuitesSession,
	type CiSuitesVerdictInfo,
} from "./ci-suites.ts";
import {
	killSurvivingTrexFixerProcesses,
	readFileNoFollow,
	trexFinishDigestUnavailableFor,
	writeFileNoFollow,
	trexFinishTreeDigestFor,
	trexFixerWindowSeenFor,
	trexGitSurfaceDigest,
	trexPersistentLayerIntactFor,
	trexEnsurePersistentLayerFor,
	trexGitConfigOverrideArgs,
	trexHostSecretValues,
	trexDriverThreadsClean,
	trexNativeTaskCount,
	trexValidatedRemoteUrls,
	trexExpectedRemoteUrl,
	trexRemoteUrlMatchesRepo,
	trexTreeDigest,
	isForbiddenFixerFile,
} from "./trex/loop/loop.ts";
import {
	anyHierarchyLegCredentialed,
	createHierarchySession,
	hierarchyEnabled,
	reviewWithHierarchy,
} from "./review-hierarchy.ts";
import {
	buildEscalationTask,
	buildWorkOrderCheckText,
	detectCycling,
	workflowFilesIn,
	type WorkOrder,
	ESCALATION_REQUIRES,
} from "./muse-work-order.ts";
import {
	buildVerdictComment,
	MUSE_VERDICT_MARKER,
	readVerdictCommentBody,
	upsertVerdictComment,
} from "./muse-verdict-comment.ts";
import type { Cp02VerdictInfo } from "./cp02/export.ts";
import { assessDiffRisk, routeReview, type DiffFileStat, type ReviewRoute } from "./diff-risk.ts";
import { assessReadiness } from "./readiness.ts";
import { defaultRun } from "./run.ts";
import { applyScaWaivers } from "./sca.ts";
import { runSecurityStages, type SecurityOutcome } from "./security.ts";
import {
	DEFAULT_SHIP_CONFIG,
	GREPTILE_MAX_SCORE,
	type PrStatus,
	type ReviewComment,
	type ReviewResult,
	type Run,
	type ShipConfig,
} from "./types.ts";
import { loadWikiContext, type WikiContext, wikiContextEnabled } from "../wiki/context.ts";

export interface MuseCiInput {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	/** PR head branch; fix commits are pushed here. Required for the fix loop. */
	headRef?: string;
	config?: ShipConfig;
	/**
	 * Hard round cap for the fix loop (default: resolveFixLoopMaxRounds(),
	 * i.e. ULTRATHINK_REVIEW_MAX_ROUNDS or 5). Injected explicitly so
	 * callers/tests never mutate process.env to raise it.
	 */
	maxRounds?: number;
	timeoutMs?: number;
	now?: () => number;
	/**
	 * The Muse Code Review App identity (identity cutover): when present, gh
	 * and git children carry its installation token and fix commits are
	 * authored as the Bot. Absent, everything runs under the caller's token
	 * exactly as before.
	 */
	bot?: { token: string; author: MuseFixAuthor };
	/**
	 * Review-configuration drift note declared by the caller (the reviewer
	 * was resolved from the PR's base branch, not the executing caller's
	 * pin); rendered on the verdict comment. Absent on callers that predate
	 * base-governed resolution.
	 */
	configDriftNote?: string;
	/**
	 * The driver checkout's own HEAD, read by the driver itself in main()
	 * (never supplied by the caller); rendered on the verdict so every
	 * verdict declares the reviewer that graded the PR.
	 */
	reviewerSha?: string;
	/** Test seams; the defaults are the real modules. */
	github?: Github;
	review?: (headSha: string) => Promise<ReviewResult>;
	postCheck?: typeof postMuseCheck;
	postVerdict?: typeof upsertVerdictComment;
	/** Writes the verdict comment while the fix loop still runs, so that a killed run can be resumed. */
	saveProgress?: typeof upsertVerdictComment;
	/**
	 * Posts a standalone PR comment (the findings-return bundle of the
	 * review-flow ruling, 2026-12-29); the default shells out to `gh`.
	 */
	postComment?: (body: string) => { ok: true } | { ok: false; error: string };
	/**
	 * Reads the existing verdict comment body, to recover the findings
	 * ledger a previous run embedded there; the default shells out to `gh`.
	 * Returning undefined starts a fresh ledger.
	 */
	readVerdict?: () => string | undefined;
	/** Reads PR issue comments for `muse-disposition:` markers (DESIGN §4); default shells out to `gh`. */
	readDispositionComments?: () => DispositionComment[] | undefined;
	/** Adds and removes the `wave:<surface>` labels; default shells out to `gh api`. Best effort. */
	syncWaveLabels?: (changes: { add: string[]; remove: string[] }) => void;
	/**
	 * Resolves a disposition-marker author's permission on the repo
	 * (DESIGN §4, issue #543); default shells out to `gh api
	 * repos/<repo>/collaborators/<author>/permission`. Only the resolved
	 * permissions "admin" and "maintain" authorise a marker; any other
	 * value - and undefined, when resolution fails - fails closed.
	 */
	markerAuthorPermission?: (author: string) => string | undefined;
	/** Builds the re-adjudication snapshot (DESIGN §3); default reads the local checkout. */
	readjudicationSnapshot?: () => ReAdjudicationSnapshot;
	/**
	 * Reads the KB context pack header on record for the PR (Greptile-Parity
	 * Phase 3), to record in the verdict and stamp onto findings raised this
	 * run; the default reads the host-posted pack comment via `gh`.
	 * Returning undefined records "no pack on record".
	 */
	readKbPack?: () => KbPackHeader | undefined;
	/** Posts line-level comments for located findings; the default shells out to `gh`. */
	postLineComments?: typeof postFindingLineComments;
	/** Credential values a fix commit is audited against before it is pushed. Defaults to {@link trexHostSecretValues}, which reads this host's environment and credential files. */
	hostSecretValues?: (cwd: string) => readonly string[];
	/**
	 * Runs the security stages for a round (Greptile-Parity Phase 4); the
	 * default is the real stage fan-out (async: the AI pass runs the
	 * review hierarchy). Tests inject a stub so the incumbent pipeline's
	 * fixtures stay deterministic; a sync stub stays valid.
	 */
	securityStages?: (
		input: Parameters<typeof runSecurityStages>[0],
	) => SecurityOutcome | Promise<SecurityOutcome>;
	/** Env for the security stages' off-switches; defaults to process.env. */
	env?: Record<string, string | undefined>;
	/**
	 * Seams for the five-suite shadow wiring (panel/TREX/enforcement/
	 * calibration/KB feed); defaults are the real modules. Advisory
	 * only: no seam here can gate or alter the merge decision.
	 */
	ciSuites?: CiSuitesSeams;
	/**
	 * CP02 reconciliation summary for the verdict comment (VEYRA Wave 2).
	 * Descriptive accounting only: the returned summary is rendered on the
	 * verdict, never fed to the driver score or the merge gate, and a
	 * throwing/absent seam simply omits the section. No default provider
	 * yet - the live source assembly (Actions-run enumeration + per-head
	 * diff digests) is the exporter's injected-source path in cp02/export.ts.
	 */
	cp02Summary?: () => Cp02VerdictInfo | undefined;
	/** Arms GitHub auto-merge for the PR; the default shells out to `gh pr merge --auto`. */
	armAutoMerge?: (input: {
		prNumber: number;
		method: ShipConfig["mergeMethod"];
	}) => { ok: true; merged: boolean } | { ok: false; error: string };
	/** Test seams for the CI wait; the defaults are a real timer and a `gh pr checks` query. */
	sleepMs?: (ms: number) => Promise<void>;
	failedChecks?: (prNumber: number) => string[];
	/**
	 * Test seam for the fix loop's review-in-flight guard (fix-loop-overtake
	 * DESIGN §1): the ids of this PR's Muse Review workflow runs currently
	 * queued or in progress, on any head of the PR's branch. `undefined`
	 * means the query failed (state unknown). The default shells out to
	 * `gh run list`.
	 */
	inFlightReviewRuns?: () => string[] | undefined;
	/**
	 * Test seam for the guard's expected-head lease (DESIGN §1.3): the PR's
	 * current head SHA as GitHub sees it; `undefined` means the read failed.
	 * The default shells out to `gh pr view --json headRefOid`.
	 */
	prHeadOid?: () => string | undefined;
	/** This run's own Actions run id, excluded from the guard's in-flight set; defaults to the GITHUB_RUN_ID env value. */
	ownRunId?: string;
}

export type MuseCiOutcome =
	| { status: "merged"; headSha: string; rounds: ReviewResult[] }
	| { status: "armed"; headSha: string; rounds: ReviewResult[]; reason: string }
	| { status: "blocked"; headSha: string; rounds: ReviewResult[]; reason: string }
	| { status: "failed"; headSha: string; rounds: ReviewResult[]; reason: string };

/** PR label that suspends the automated fix loop for that PR; review and merge gate are unchanged. */
const FIX_LOOP_SUSPEND_LABEL = "muse:no-fix";

/**
 * Deferral budget for the fix loop's review-in-flight guard (fix-loop-overtake
 * DESIGN §3.2): after this many deferred cycles in one run the loop goes
 * hands-off until a review completes on the standing head. The same bound
 * caps the guard's separate observation-failure budget (PR #546 F-4), and
 * both budgets reset on a successful push. A cadence bound on
 * interference, never a round cap (owner directive 2026-12-08 stands).
 */
const FIX_LOOP_MAX_DEFERRED_CYCLES = 3;

/** Tries at saving a round before the loop stops, and the wait between them. */
const SAVE_ATTEMPTS = 3;
const SAVE_RETRY_MS = 5_000;

/** Interval between the guard's in-flight polls (DESIGN §1.2). */
const FIX_LOOP_DEFER_POLL_MS = 30_000;

function fixLoopSuspended(
	run: Run,
	cwd: string,
	repo: string,
	prNumber: number,
	timeoutMs: number,
): boolean {
	const labels = run(
		[
			"gh",
			"pr",
			"view",
			String(prNumber),
			"-R",
			repo,
			"--json",
			"labels",
			"--jq",
			".labels[].name",
		],
		{ cwd, timeoutMs },
	);
	return (
		labels.exitCode === 0 &&
		labels.stdout.split("\n").some((name) => name.trim() === FIX_LOOP_SUSPEND_LABEL)
	);
}

/** One line of a failure message, at most 200 chars (postMuseCheck already redacts its own). */
function wikiLogLine(wiki: WikiContext): string {
	return wiki.pages.length > 0
		? `fed ${wiki.pages.length} page(s): ${wiki.pages.join(", ")}`
		: `not fed (${wiki.reason ?? "unavailable"})`;
}

function short(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/**
 * One credential-refusal reason per gate shape. A dependabot-authored PR is
 * named explicitly: Dependabot-triggered `pull_request` runs receive no
 * org/repo or inherited org secrets (GitHub resolves `secrets.*` from the
 * Dependabot actor, which holds none - verified on runs 49351757778 and
 * 49351858719, where every credential was empty while all other steps were
 * green), so every hierarchy leg is uncredentialable by construction: an
 * origin property, not a broken secret. Other authors get the login appended
 * so the log names the origin.
 */
function uncredentialedReason(base: string, login: string | undefined): string {
	// A GitHub login is [A-Za-z0-9-] plus the `[bot]` suffix; the env value is
	// still attacker-influenced text, so anything else is dropped before it can
	// reach the annotation or the check summary.
	const origin = login?.replace(/[^A-Za-z0-9[\]-]/g, "").slice(0, 60);
	if (!origin) return base;
	if (origin.toLowerCase() === "dependabot[bot]") {
		return `${base}; Dependabot-triggered runs receive no org/repo secrets, so no leg can be credentialed for this PR origin (dependabot[bot]) - manual review required`;
	}
	return `${base} (PR author: ${origin})`;
}

/** Escape a workflow-command message body (actions/toolkit `escapeData`): `%`, CR and LF only. */
function workflowCommandData(text: string): string {
	return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/**
 * Degraded exit when no reviewer leg is credentialed. Fail-closed contract is
 * kept (REQ-MR-04): the run never fakes a score and never exits 0 without a
 * merge or armed auto-merge. What changes is the SURFACE: before returning 2,
 * the driver emits a labeled check annotation (works on every token,
 * including Dependabot's read-only one) and posts the clearly labeled
 * `action_required` verdict check (muse-check.ts) on the live PR head SHA
 * when the token may write checks, so the PR page itself says
 * "review skipped ... manual review required" instead of a bare red X.
 */
function exitDegradedUncredentialed(input: {
	env: Record<string, string | undefined>;
	repo: string;
	prNumber: number;
	reason: string;
	run?: Run;
	postSkipped?: typeof postMuseSkippedCheck;
}): number {
	const run = input.run ?? defaultRun;
	const cwd = process.cwd();
	console.error(`muse-ci: ${input.reason}; refusing to review`);
	// The labeled line that survives every origin: Actions turns this workflow
	// command into a titled check annotation on the PR even when the check-run
	// POST below is refused (Dependabot-triggered tokens are API-restricted on
	// some surfaces, and gh may be missing entirely on self-hosted runners).
	console.log(
		`::error title=Ultrathink Muse Review skipped - manual review required::${workflowCommandData(input.reason)}`,
	);
	const view = run(["gh", "pr", "view", String(input.prNumber), "--json", "headRefOid"], {
		cwd,
	});
	let headSha = "";
	if (view.exitCode === 0) {
		try {
			const parsed = JSON.parse(view.stdout) as { headRefOid?: unknown };
			headSha = typeof parsed.headRefOid === "string" ? parsed.headRefOid : "";
		} catch {
			headSha = "";
		}
	}
	if (!headSha) {
		console.error(
			"muse-ci: could not resolve the PR head SHA (gh unavailable or PR unreadable); no degraded verdict check posted",
		);
		return 2;
	}
	const posted = (input.postSkipped ?? postMuseSkippedCheck)({
		...(input.run ? { run: input.run } : {}),
		cwd,
		repo: input.repo,
		headSha,
		reason: input.reason,
	});
	if (posted.ok) {
		console.log(
			`muse-ci: posted the degraded "action_required" verdict check on ${headSha.slice(0, 12)}`,
		);
	} else {
		console.error(`muse-ci: degraded verdict check could not be posted: ${posted.error}`);
	}
	return 2;
}

/** Default auto-merge arming: `gh pr merge --auto`, then confirm the request is armed (or already merged). */
function armAutoMergeWithGh(input: {
	run: Run;
	cwd: string;
	timeoutMs?: number;
	prNumber: number;
	method: ShipConfig["mergeMethod"];
}): { ok: true; merged: boolean } | { ok: false; error: string } {
	const arm = input.run(
		["gh", "pr", "merge", String(input.prNumber), "--auto", `--${input.method}`],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (arm.exitCode !== 0) {
		return { ok: false, error: short(`gh pr merge --auto failed: ${arm.stderr || arm.stdout}`) };
	}
	const view = input.run(
		["gh", "pr", "view", String(input.prNumber), "--json", "state,autoMergeRequest"],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (view.exitCode !== 0) {
		return { ok: false, error: short(`gh pr view failed: ${view.stderr || view.stdout}`) };
	}
	try {
		const parsed = JSON.parse(view.stdout) as { state?: string; autoMergeRequest?: unknown };
		if (parsed.state === "MERGED") return { ok: true, merged: true };
		if (parsed.autoMergeRequest) return { ok: true, merged: false };
		return { ok: false, error: "auto-merge was not armed on the PR" };
	} catch {
		return { ok: false, error: "gh pr view returned unparseable output" };
	}
}

/**
 * Names of the PR's failed checks, for the merge-held message; [] when the query fails.
 *
 * Behaviour, called out (PR #558, finding F-2): the names derive from the
 * statusCheckRollup via `failedCheckNames` (github.ts) - the same
 * classification `classifyChecks` gates on - not from `gh pr checks`
 * buckets. The failing set is FAILED_CONCLUSIONS / FAILED_STATES
 * (FAILURE, CANCELLED, TIMED_OUT, ACTION_REQUIRED, STARTUP_FAILURE /
 * FAILURE, ERROR), which covers every outcome `gh pr checks` buckets as
 * fail; the one deliberate difference is provenance - the rollup path can
 * exclude the gate's own checks, which is the point of the change.
 */
export function failedCheckNamesWithGh(input: {
	run: Run;
	cwd: string;
	timeoutMs?: number;
	prNumber: number;
}): string[] {
	const reply = input.run(
		["gh", "pr", "view", String(input.prNumber), "--json", "statusCheckRollup"],
		{
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
		},
	);
	if (reply.exitCode !== 0) return [];
	try {
		const parsed = JSON.parse(reply.stdout) as { statusCheckRollup?: unknown };
		return failedCheckNames(parsed.statusCheckRollup);
	} catch {
		return [];
	}
}

/**
 * Per-file diff stats for the PR (feature 24's shape source), via the
 * same gh seam as the check rollup. Fail-open: an unreadable shape
 * returns [] and the caller treats the route as uncomputed rather
 * than routing on a partial read.
 */
export function prFileStatsWithGh(input: {
	run: Run;
	cwd: string;
	timeoutMs?: number;
	prNumber: number;
}): DiffFileStat[] {
	const reply = input.run(["gh", "pr", "view", String(input.prNumber), "--json", "files"], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (reply.exitCode !== 0) return [];
	try {
		const parsed = JSON.parse(reply.stdout) as { files?: unknown };
		if (!Array.isArray(parsed.files)) return [];
		return parsed.files.flatMap((entry) => {
			if (typeof entry !== "object" || entry === null) return [];
			const record = entry as { path?: unknown; additions?: unknown; deletions?: unknown };
			if (typeof record.path !== "string") return [];
			return [
				{
					path: record.path,
					additions: typeof record.additions === "number" ? record.additions : 0,
					deletions: typeof record.deletions === "number" ? record.deletions : 0,
				},
			];
		});
	} catch {
		return [];
	}
}

/**
 * The readiness oracle's CI leg (feature 25), read from the PR's own
 * statusCheckRollup through the same classification the merge gate
 * uses — never inferred from the run's outcome: an armed auto-merge
 * is not CI green, and a failed rollup query is "unknown"
 * (fail-closed in the oracle), never an empty failing list read as
 * green. "none" (no CI checks on record) also reads unknown: the
 * oracle does not certify what it cannot see.
 */
export function ciReadinessWithGh(input: {
	run: Run;
	cwd: string;
	timeoutMs?: number;
	prNumber: number;
}): { state: "green" | "red" | "pending" | "unknown"; failingChecks: string[] } {
	const reply = input.run(
		["gh", "pr", "view", String(input.prNumber), "--json", "statusCheckRollup"],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (reply.exitCode !== 0) return { state: "unknown", failingChecks: [] };
	try {
		const parsed = JSON.parse(reply.stdout) as { statusCheckRollup?: unknown };
		const rollup = parsed.statusCheckRollup;
		switch (classifyChecks(rollup)) {
			case "passing":
				return { state: "green", failingChecks: [] };
			case "failing":
				return { state: "red", failingChecks: failedCheckNames(rollup) };
			case "pending":
				return { state: "pending", failingChecks: [] };
			default:
				return { state: "unknown", failingChecks: [] };
		}
	} catch {
		return { state: "unknown", failingChecks: [] };
	}
}

type CiWaitResult =
	| { state: "green"; noChecks: boolean }
	| { state: "failing" }
	| { state: "timeout" }
	| { state: "held"; reason: string };

/**
 * Polls the PR's check state until CI concludes, the head moves, or the merge
 * wait budget (config.mergeTimeoutMs) runs out. "passing" is the only instant
 * green: a "none" rollup is ambiguous (no CI vs checks not yet registered -
 * the gap swarm PR #117 slipped through), so it counts as green only after a
 * sustained 60 s absence, and an UNKNOWN mergeability keeps the wait going.
 * A head this run's own fix loop pushed gets no absence grace
 * (`allowNoChecks: false`): checks not having registered yet is the expected
 * state right after a push, and a push the token could not trigger workflows
 * for would otherwise read green on absence alone - the substrate #296 shape,
 * where the pushed head's CI never ran and the merge rode the previous
 * head's green.
 */
async function waitForCiGreen(input: {
	github: Github;
	prNumber: number;
	headSha: string;
	config: ShipConfig;
	now: () => number;
	sleepMs: (ms: number) => Promise<void>;
	initial: PrStatus;
	/** False for a head this run's fix loop pushed: a "none" rollup never counts as green there. */
	allowNoChecks?: boolean;
}): Promise<CiWaitResult> {
	const deadline = input.now() + input.config.mergeTimeoutMs;
	let noneSince: number | undefined;
	let current = input.initial;
	for (;;) {
		// One clock sample per iteration: the no-checks grace must measure a
		// sustained absence across polls, not two samples within one pass.
		const now = input.now();
		if (current.headSha !== input.headSha)
			return { state: "held", reason: "the PR head moved while waiting for CI" };
		if (current.state !== "OPEN")
			return {
				state: "held",
				reason: `the PR became ${current.state.toLowerCase()} while waiting for CI`,
			};
		if (current.mergeable === "CONFLICTING")
			return { state: "held", reason: "merge conflicts appeared while waiting for CI" };
		if (current.checks === "failing") return { state: "failing" };
		if (current.checks === "passing" && current.mergeable === "MERGEABLE")
			return { state: "green", noChecks: false };
		if (current.checks === "none") {
			if (input.allowNoChecks !== false) {
				if (noneSince === undefined) noneSince = now;
				if (now - noneSince >= 60_000) return { state: "green", noChecks: true };
			}
		} else {
			noneSince = undefined;
		}
		if (now >= deadline) return { state: "timeout" };
		await input.sleepMs(input.config.pollMs);
		const next = input.github.prStatus(input.prNumber);
		if (next) current = next;
	}
}

type CiSettledResult =
	{ state: "settled"; status: PrStatus } | { state: "held"; reason: string } | { state: "timeout" };

/**
 * Waits for a head's CI rollup to conclude (Candidate B): the absolute
 * check judges concluded check-runs, so this wait is for conclusion, not
 * for green - a failing rollup settles too, and the absolute check then
 * decides which failures count. Mirrors waitForCiGreen's guards (head
 * moved, PR closed, conflicts appeared). Every label must SUSTAIN for
 * the grace window before it settles (PR #757 F-27): a workflow whose
 * check-runs have not been created yet is invisible to the rollup, and
 * one appearing inside the window flips the label back to pending -
 * the same sustained-absence rule the no-checks case always had, now
 * applied to concluded labels too.
 */
async function waitForCiSettled(input: {
	github: Github;
	prNumber: number;
	headSha: string;
	config: ShipConfig;
	now: () => number;
	sleepMs: (ms: number) => Promise<void>;
	initial: PrStatus;
}): Promise<CiSettledResult> {
	const deadline = input.now() + input.config.mergeTimeoutMs;
	let label: PrStatus["checks"] | undefined;
	let labelSince: number | undefined;
	let current = input.initial;
	for (;;) {
		const now = input.now();
		if (current.headSha !== input.headSha)
			return { state: "held", reason: "the PR head moved while waiting for CI to conclude" };
		if (current.state !== "OPEN")
			return {
				state: "held",
				reason: `the PR became ${current.state.toLowerCase()} while waiting for CI to conclude`,
			};
		if (current.mergeable === "CONFLICTING")
			return { state: "held", reason: "merge conflicts appeared while waiting for CI to conclude" };
		if (current.checks !== label) {
			label = current.checks;
			labelSince = now;
		}
		if (label !== "pending" && labelSince !== undefined && now - labelSince >= 60_000)
			return { state: "settled", status: current };
		if (now >= deadline) return { state: "timeout" };
		await input.sleepMs(input.config.pollMs);
		const next = input.github.prStatus(input.prNumber);
		if (next) current = next;
	}
}

/** Default marker-author permission resolver (issue #543): the collaborators permission endpoint via `gh`. A 404 (no such collaborator) is "none"; undefined = resolution failed, which the caller fails closed. */
function markerAuthorPermissionWithGh(input: {
	run: Run;
	cwd: string;
	repo: string;
	author: string;
	timeoutMs?: number;
}): string | undefined {
	try {
		// Validate + encode every path segment: a crafted repo/author
		// must never redirect this call to a different endpoint
		// (`../`, `?`, `#`, …). Any doubt resolves to undefined
		// (fail-closed), like every other failure of this resolver.
		const segments = input.repo.split("/");
		const author = input.author.trim();
		const validSegment = (s: string): boolean =>
			s.length > 0 && s !== "." && s !== ".." && !/[\s/?#\\\u0000-\u001f\u007f]/.test(s);
		if (segments.length !== 2 || !segments.every(validSegment) || !validSegment(author))
			return undefined;
		const res = input.run(
			[
				"gh",
				"api",
				`repos/${segments.map(encodeURIComponent).join("/")}/collaborators/${encodeURIComponent(author)}/permission`,
				"--jq",
				".permission",
			],
			{ cwd: input.cwd, timeoutMs: input.timeoutMs },
		);
		if (res.exitCode !== 0) return /HTTP 404/.test(res.stderr) ? "none" : undefined;
		const permission = res.stdout.trim().toLowerCase();
		return permission.length > 0 ? permission : undefined;
	} catch {
		return undefined;
	}
}

/** Default disposition-comment reader: PR issue comments via `gh`. Undefined = read failed (distinct from a genuinely empty list), so callers must not prune/replay one-shot history on it (F-4). */
function readDispositionCommentsWithGh(input: {
	run: Run;
	cwd: string;
	repo: string;
	prNumber: number;
	timeoutMs?: number;
}): DispositionComment[] | undefined {
	try {
		const found = input.run(
			[
				"gh",
				"api",
				`repos/${input.repo}/issues/${input.prNumber}/comments`,
				"--paginate",
				"--jq",
				".[] | {id, author: .user.login, body} | @json",
			],
			{ cwd: input.cwd, timeoutMs: input.timeoutMs },
		);
		if (found.exitCode !== 0) return undefined;
		const comments: DispositionComment[] = [];
		for (const line of found.stdout.split("\n")) {
			if (!line.trim()) continue;
			// F-24: a partial or corrupt page is a FAILED read (undefined),
			// never a successful-but-incomplete comment list: rederive
			// treats a successful read as complete and prunes one-shot
			// history against it, so silently skipping a truncated line
			// would prune/reopen against evidence never actually seen.
			let parsed: { id?: unknown; author?: unknown; body?: unknown };
			try {
				parsed = JSON.parse(line) as { id?: unknown; author?: unknown; body?: unknown };
			} catch {
				return undefined;
			}
			if (
				typeof parsed.id !== "number" ||
				typeof parsed.author !== "string" ||
				typeof parsed.body !== "string"
			)
				return undefined;
			comments.push({ id: parsed.id, author: parsed.author, body: parsed.body });
		}
		return comments;
	} catch {
		return undefined;
	}
}

/** The continuum's view of a ledger finding. */
function raisedFinding(finding: Finding): {
	id: string;
	kind: string;
	path?: string;
	roundRaised: number;
} {
	return {
		id: finding.id,
		kind: finding.kind,
		...(finding.location?.path ? { path: finding.location.path } : {}),
		roundRaised: finding.roundRaised,
	};
}

/** Default wave-label sync: best effort, because the verdict comment is the record. */
function syncWaveLabelsWithGh(input: {
	run: Run;
	cwd: string;
	repo: string;
	prNumber: number;
	timeoutMs?: number;
	add: readonly string[];
	remove: readonly string[];
}): void {
	const labels = `repos/${input.repo}/issues/${input.prNumber}/labels`;
	const opts = { cwd: input.cwd, timeoutMs: input.timeoutMs };
	for (const label of input.add) {
		const added = input.run(["gh", "api", "-X", "POST", labels, "-f", `labels[]=${label}`], opts);
		if (added.exitCode !== 0) console.error(`muse-ci: could not add label ${label}`);
	}
	for (const label of input.remove) {
		// A label that is already gone answers 404: nothing to report.
		input.run(["gh", "api", "-X", "DELETE", `${labels}/${encodeURIComponent(label)}`], opts);
	}
}

/**
 * Reviews the PR and drives it to a terminal outcome. The verdict check run is
 * posted before any merge step; when posting fails the outcome is `failed`
 * and nothing is armed (REQ-MR-05).
 */
export async function runMuseCiReview(input: MuseCiInput): Promise<MuseCiOutcome> {
	// Fail loud on an injected cap the env path would reject, even when
	// this run never reaches the fix loop (a passing first review).
	resolveFixLoopMaxRoundsInput(input.maxRounds);
	// F-69 (round 3): capture the driver thread baseline at entry, BEFORE any review/TREX round can create a dormant same-pid native thread via captured FFI -- a baseline first taken at a later pre-fix check would adopt that thread as trusted.
	const driverThreadBaselineEarly = trexNativeTaskCount();
	const baseRun = input.run ?? defaultRun;
	const botOrBase = input.bot ? botRun(baseRun, input.bot.token) : baseRun;
	// F-76: every git argv through this driver carries safe -c overrides, even bare calls that predate the validated paths.
	const run: Run = (argv, opts) => {
		// F-69: injection is unconditional and per-key idempotent -- never keyed on absence of a single marker pair (a caller-supplied -c core.askPass= used to skip every other safe override). Existing -c pairs for overridden keys are dropped so the full safe set wins (last-wins), then the complete set is inserted once.
		if (argv[0] === "git") {
			// F-70 (round 2): strip caller -c/--config in ALL forms (-c k=v, --config k=v, -ck=v, --config=k=v, --config-env) before the subcommand, for override keys AND any dangerous key -- a non-exact form must never survive beside the safe set.
			const overrides = trexGitConfigOverrideArgs(input.cwd);
			const overrideKeys = new Set<string>();
			for (let i = 0; i + 1 < overrides.length; i += 1) {
				if ((overrides[i] === "-c" || overrides[i] === "--config") && overrides[i + 1])
					overrideKeys.add((overrides[i + 1] as string).split("=")[0]?.toLowerCase() ?? "");
			}
			const dangerousKey = (k: string): boolean =>
				/^(credential(\..*)?\.helper|core\.(sshcommand|askpass|gitproxy|editor|fsmonitor|pager|hookspath|alternaterefscommand|attributesfile)|gpg(\..*)?\.program|alias\..+|sequence\.editor|filter\..*\.(clean|smudge|process)|diff\..*\.(textconv|command|binary)|merge\..*\.driver|mergetool\..*\.cmd|merge\.tool|protocol\..*(\.allow)?|pager\..+|include(\..*)?\.path|includeif\..*\.path|url\..+\.(insteadof|pushinsteadof)|(http|https)(\..+)?\.(proxy|sslverify|proxysslverify)|diff\.external|remote\..+\.(uploadpack|receivepack|proxy)|uploadpack\.packobjectshook|receive\.packobjectshook|gc\..*|core\.compression)/i.test(
					k.trim(),
				);
			const dropKv = (kv: string): boolean => {
				const k = kv.split("=")[0]?.toLowerCase() ?? "";
				return overrideKeys.has(k) || dangerousKey(k);
			};
			const rest: string[] = [];
			const valueGlobals = new Set([
				"-C",
				"--git-dir",
				"--work-tree",
				"--namespace",
				"--exec-path",
				"--super-prefix",
				"-p",
				"--paginate",
				"--no-pager",
				"--no-replace-objects",
				"--bare",
				"--literal-pathspecs",
				"--glob-pathspecs",
				"--noglob-pathspecs",
				"--icase-pathspecs",
				"--no-optional-locks",
				"--html-path",
				"--man-path",
				"--info-path",
			]);
			let preSubcommand = true; // F-71: -c/--config is a git-global only BEFORE the subcommand; after it -c means other things (e.g. log/show combined-diff) and pathspec-position tokens are not config -- pass them through verbatim.
			for (let i = 1; i < argv.length; i += 1) {
				const a = argv[i] as string;
				if (a === "--") {
					rest.push(a);
					for (let j = i + 1; j < argv.length; j += 1) rest.push(argv[j] as string);
					break;
				}
				// F-74 (round 3): strip dangerous/override -c/--config/--config-env in EVERY position before `--`, not only pre-subcommand -- a subcommand-position -c carrying a dangerous git-config kv (or a bare token misread as the subcommand) must never survive beside the safe overrides; a non-dangerous kv (e.g. `git log -c`, `git commit -c <sha>`) passes through verbatim.
				if (a === "-c" || a === "--config" || a === "--config-env") {
					if (
						argv[i + 1] !== undefined &&
						(a === "--config-env" || dropKv(argv[i + 1] as string))
					) {
						i += 1;
					} else if (argv[i + 1] !== undefined) {
						rest.push(a, argv[i + 1] as string);
						i += 1;
					}
					continue;
				}
				if (a.startsWith("--config=")) {
					if (!dropKv(a.slice("--config=".length))) rest.push(a);
					continue;
				}
				if (a.startsWith("--config-env=")) continue;
				if (a.startsWith("-c") && a.length > 2 && !a.startsWith("--")) {
					if (!dropKv(a.slice(2))) rest.push(a);
					continue;
				}
				rest.push(a);
				if (
					preSubcommand &&
					valueGlobals.has(a) &&
					(a === "-C" ||
						a === "--git-dir" ||
						a === "--work-tree" ||
						a === "--namespace" ||
						a === "--exec-path" ||
						a === "--super-prefix" ||
						a === "--html-path" ||
						a === "--man-path" ||
						a === "--info-path") &&
					argv[i + 1] !== undefined
				) {
					rest.push(argv[i + 1] as string);
					i += 1;
					continue;
				} // F-70: --html-path/--man-path/--info-path also take a separate-operand value; consuming it keeps preSubcommand true so a following attacker -c is still stripped
				if (preSubcommand && /^-[A-Za-z]*C$/.test(a) && a !== "-C" && argv[i + 1] !== undefined) {
					rest.push(argv[i + 1] as string);
					i += 1;
					continue;
				} // F-74 (round 3): combined short globals ending in -C (e.g. -pC) take the next token as the -C value -- consuming it keeps preSubcommand true (attached -C<path>/-pC<path> need no consumption and already keep it true)
				if (preSubcommand && !a.startsWith("-")) preSubcommand = false; // first bare token is the subcommand
			}
			return botOrBase(withSafeDiffFlags(["git", ...overrides, ...rest]), opts);
		}
		return botOrBase(argv, opts);
	};
	const config = input.config ?? DEFAULT_SHIP_CONFIG;
	const timeoutMs = input.timeoutMs ?? MUSE_REVIEW_TIMEOUT_MS;
	const now = input.now ?? Date.now;
	const github = input.github ?? createGithub({ cwd: input.cwd, run });
	const postCheck = input.postCheck ?? postMuseCheck;
	const postVerdict = input.postVerdict ?? upsertVerdictComment;
	const arm =
		input.armAutoMerge ??
		(({ prNumber, method }: { prNumber: number; method: ShipConfig["mergeMethod"] }) =>
			armAutoMergeWithGh({ run, cwd: input.cwd, timeoutMs, prNumber, method }));
	const sleepMs =
		input.sleepMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const failedChecks =
		input.failedChecks ??
		((prNumber: number) => failedCheckNamesWithGh({ run, cwd: input.cwd, timeoutMs, prNumber }));
	// Hierarchy default (owner decision): Muse > Claude > Qwen > DeepSeek > OpenRouter, sticky
	// across this run's rounds, unless ULTRATHINK_REVIEW_HIERARCHY=off pins
	// the single Muse reviewer exactly as before.
	const hierarchySession = createHierarchySession();
	// The ai-security pass keeps its own sticky session, so a review-leg
	// failure never changes which provider the security pass tries first.
	const securityHierarchySession = createHierarchySession();
	// Five-suite session (assigned below, after the PR status read and
	// before the first review): the review closure forwards its
	// per-spawn uplift prefix when ULTRATHINK_CI_UPLIFT is on. Absent
	// prefix = no behaviour change.
	let ciSuites: CiSuitesSession;
	let lastWiki: WikiContext | undefined;
	const review =
		input.review ??
		(async (headSha: string) => {
			const promptPrefix = await ciSuites.prefixFor({ headSha, changedFiles: getPrFiles() });
			// The codebase wiki pages covering this PR's files, read from the
			// openwiki branch; a miss leaves the review exactly as before.
			if (wikiContextEnabled(process.env)) {
				lastWiki = loadWikiContext({
					run,
					cwd: input.cwd,
					timeoutMs,
					changedFiles: getPrFiles(),
				});
				console.log(`muse-ci: codebase wiki: ${wikiLogLine(lastWiki)}`);
			}
			const notes = priorNotes(ledger);
			const prefix = [promptPrefix, notes?.instruction].filter(Boolean).join("\n\n");
			const reference = [lastWiki?.text, notes?.reference].filter(Boolean).join("\n\n");
			const upliftExtra: { promptPrefix?: string; reference?: string } = {
				...(prefix ? { promptPrefix: prefix } : {}),
				...(reference ? { reference } : {}),
			};
			return hierarchyEnabled(process.env)
				? reviewWithHierarchy({
						run,
						cwd: input.cwd,
						repo: input.repo,
						prNumber: input.prNumber,
						headSha,
						timeoutMs,
						env: process.env,
						openrouterModel: config.openrouterModel,
						session: hierarchySession,
						now,
						...upliftExtra,
					})
				: reviewWithMuse({
						run,
						cwd: input.cwd,
						repo: input.repo,
						prNumber: input.prNumber,
						headSha,
						timeoutMs,
						now,
						...upliftExtra,
					});
		});

	const status = github.prStatus(input.prNumber);
	if (!status) {
		return {
			status: "failed",
			headSha: "",
			rounds: [],
			reason: `could not read PR #${input.prNumber} status`,
		};
	}
	let head = status.headSha;
	const rounds: ReviewResult[] = [];
	// Five-suite shadow wiring (panel/TREX/enforcement/calibration/KB
	// feed + uplift/substrate seams): created once per run, fail-open
	// throughout. Its per-round outcome is recorded on the verdict;
	// it never gates, blocks, or throws into this driver.
	// F-63: capture the git-surface baseline BEFORE the ci-suites/TREX window runs, chained to before the untrusted window -- never adopted at the pre-fix check after it.
	try {
		trexEnsurePersistentLayerFor(input.cwd);
	} catch {
		/* collection re-checks intactness and fails closed */
	} // F-67: mint the layer (genesis appends to .git/config) BEFORE capturing the baseline, so the baseline includes the driver's own genesis section and first-process collection is not refused
	const earlyGitSurfaceBaseline = trexGitSurfaceDigest(input.cwd); // F-69: captured after layer mint, still before the ci-suites/TREX window
	// F-69: origin is validated against the independent driver-supplied repo slug, never adopted from on-disk config alone -- a poisoned remote.origin.url/url.insteadOf present at process start mismatches the expected slug, so the validated map carries the EXPECTED origin and the push-time re-check (curRemotes vs validated) fails closed instead of comparing poisoned against poisoned. No configured origin keeps the legacy empty-map behaviour.
	const expectedOriginUrl = trexExpectedRemoteUrl(input.repo);
	const configuredRemoteUrls = trexValidatedRemoteUrls(input.cwd);
	const validatedRemoteUrls = new Map<string, string>();
	if (expectedOriginUrl && configuredRemoteUrls.has("origin"))
		validatedRemoteUrls.set(
			"origin",
			trexRemoteUrlMatchesRepo(configuredRemoteUrls.get("origin") as string, input.repo)
				? (configuredRemoteUrls.get("origin") as string)
				: expectedOriginUrl,
		);
	for (const [n69, u69] of configuredRemoteUrls)
		if (n69 !== "origin" || !validatedRemoteUrls.has("origin")) validatedRemoteUrls.set(n69, u69);
	ciSuites = await createCiSuitesSession({
		cwd: input.cwd,
		repo: input.repo,
		prNumber: input.prNumber,
		env: input.env ?? process.env,
		headSha: head,
		stages: config.stages,
		timeoutMs,
		now,
		run,
		seams: input.ciSuites,
	});
	// F-79: do NOT re-capture after session creation -- driver's own quarantine clears rewrite .git/config, but trexTreeDigest/surface now normalize driver-owned sections, so the pre-window baseline stays valid and a plant during session setup correctly mismatches instead of being adopted.
	// Findings ledger (Greptile-Parity Phase 2): seeded from the ledger the
	// previous run embedded in the verdict comment, so finding ids stay
	// stable across runs of this PR. Fail-open like the workflow-file
	// pre-check: no readable prior verdict means a fresh ledger, and the run
	// proceeds exactly as before apart from the records it now keeps.
	const ledger: FindingLedger = createLedger(input.repo, input.prNumber);
	const readVerdict =
		input.readVerdict ??
		(() =>
			readVerdictCommentBody({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				timeoutMs,
			}));
	const priorVerdict = readVerdict();
	if (priorVerdict) {
		const prior = parseLedgerFromComment(priorVerdict);
		// Owner trust-model re-ruling (2026-12-18, PR #538,
		// GATE-538-LANDING6): BLOB ADOPTION IS DROPPED. The parsed blob
		// is never assigned as this run's ledger and its empty-blob
		// harvest is gone with it; what follows is a CLAIM IMPORT into
		// the fresh ledger. parseLedgerFromComment has already recomputed
		// nextId/lastRound from the records, pruned the applied ids to
		// cited ones, and dropped imported priorPaths. The imported
		// findings enter as claims: no closure is carried on the blob's
		// authority - rederiveImportedDispositions below reopens every
		// machine closure unconditionally and verifies marker closures
		// against live comments plus the applied-id record, and this
		// run's reconcile/readjudicate re-earn anything that closes.
		// A forged blob can therefore at worst re-open findings (the
		// score-safe direction); it cannot close, alias or suppress
		// anything. The blob itself is only ever read from the bot's
		// own verdict comment (readVerdictCommentBody filters the gh
		// query to the two bot logins).
		if (prior && prior.repo === input.repo && prior.pr === input.prNumber) {
			ledger.findings = prior.findings;
			ledger.nextId = prior.nextId;
			ledger.lastRound = prior.lastRound ?? 0;
			ledger.appliedDispositionCommentIds = [...(prior.appliedDispositionCommentIds ?? [])];
			// The findings-return record imports with the findings (already
			// shape-validated and bound to them by parseLedgerFromComment);
			// it takes effect only when this run re-earns it - see the
			// final scoring pass in reconcile() and the gate exemption in
			// finishOutcome.
			if (prior.findingsReturn) ledger.findingsReturn = prior.findingsReturn;
		}
	}
	// Diff-risk routing (feature 24): the route for this PR's change,
	// read once, here, from the diff's shape and the just-seeded
	// ledger's memory of the touched paths. Consumed below as DEFAULTS
	// only — the fix-loop round budget (an explicitly configured cap
	// wins), the panel lenses (an injected panel wins) — and recorded
	// on the verdict. An unreadable diff shape leaves the route
	// undefined and the run proceeds exactly as before.
	const diffStats = prFileStatsWithGh({
		run,
		cwd: input.cwd,
		timeoutMs,
		prNumber: input.prNumber,
	});
	const reviewRoute: ReviewRoute | undefined =
		diffStats.length > 0
			? routeReview(assessDiffRisk(diffStats, ledger, { truncated: diffStats.length >= 100 }))
			: undefined;
	// The panel route is re-read per round (feature 24, review
	// finding F-5): the fix loop changes the head, the files and the
	// ledger as it works, so a route computed once at the start can
	// be stale by the round that matters. The round budget stays
	// with the initial route — a cap that moved mid-loop would not
	// be a cap — but the panel lenses follow the current shape.
	const routeForRound = (): ReviewRoute | undefined => {
		const stats = prFileStatsWithGh({
			run,
			cwd: input.cwd,
			timeoutMs,
			prNumber: input.prNumber,
		});
		return stats.length > 0
			? routeReview(assessDiffRisk(stats, ledger, { truncated: stats.length >= 100 }))
			: reviewRoute;
	};
	// A record in the comment means the run before this one was killed inside its
	// fix loop: this run goes on from its last saved round. One that names a
	// passing round is not the driver's, and a return leaves only the scoring pass.
	const record =
		priorVerdict && !ledger.findingsReturn ? parseFixLoopRecord(priorVerdict, ledger) : undefined;
	const interrupted: ResumePoint | undefined = record && resumePoint(record, head);
	const resume = interrupted?.rounds.some(({ result }) =>
		reviewPasses(config, result, undefined, env),
	)
		? undefined
		: interrupted;
	const resumed: readonly ReviewedRound[] = resume?.rounds ?? [];
	rounds.push(...resumed.map(({ result }) => result));
	// Round persistence (DESIGN §5): this run continues the ledger's global sequence.
	const startRound = (resume?.before ?? ledger.lastRound ?? 0) + 1;
	// The head this run started on, or the killed run it continues. A different
	// final head means the fix loop pushed, and the merge decision must bind to
	// that head's own CI - never to this head's green (substrate #296).
	const startHead = resumed[0]?.headSha ?? head;
	// Human disposition markers (DESIGN §4): honoured only from authors
	// whose permission on the repo resolves to admin or maintain (issue
	// #543, owner ruling 2026-12-18: collaborator-permission resolution,
	// not a configured login and not the repo slug). The previous
	// derivation - the repo slug's owner segment - is the org login on
	// org-owned repos, an identity no human can author a comment under,
	// which made the human disposition path unreachable estate-wide.
	// Resolution happens per distinct comment author, once the comments
	// are read below, cached per author for the run, and fails closed:
	// an author whose permission cannot be resolved (API failure,
	// missing data, non-collaborator) is not allowlisted. Bot logins
	// resolve as non-collaborators, so they stay unallowlisted (F-2):
	// panel dispositions are written in-code by synthesis, never via
	// comments, so no bot comment surface can mint a disposition from
	// quoted text. There is no PR-author exclusion: a collaborator with
	// admin/maintain is DESIGN §4's designated disposition author, and
	// on this single-operator estate that author also authors these PRs,
	// so a self-waiver ban would disable the human disposition path
	// entirely. The remaining controls are the permission gate, the
	// mandatory substantive reason, the verdict-comment exclusion,
	// one-shot semantics and the audit trail.
	let allowedMarkerAuthors: readonly string[] = [];
	let ignoredMarkers: IgnoredMarker[] = [];
	// Marker application is deferred to the first reconcile (F-8) so it stamps
	// that round's reviewed head, not the run-start head.
	let pendingDispositionComments: DispositionComment[] | undefined;
	let prComments: DispositionComment[] | undefined;
	try {
		let comments: DispositionComment[] | undefined;
		try {
			comments = (
				input.readDispositionComments ??
				(() =>
					readDispositionCommentsWithGh({
						run,
						cwd: input.cwd,
						repo: input.repo,
						prNumber: input.prNumber,
						timeoutMs,
					}))
			)();
		} catch {
			comments = undefined;
		}
		prComments = comments;
		// One-shot history was pruned at parse (owner re-ruling
		// 2026-12-18: prune at parse, to cited ids only); nothing here
		// prunes further. An ignored marker whose id was pruned is
		// re-scanned by applyDispositionMarkers at the first reconcile
		// and re-ignored by the same deterministic gates.
		// Issue #543: authorise marker authors by resolved collaborator
		// permission (admin/maintain only), once per distinct author.
		if (comments !== undefined) {
			const permissionCache = new Map<string, string | undefined>();
			const resolvePermission = (author: string): string | undefined => {
				const key = author.trim().toLowerCase();
				if (!permissionCache.has(key)) {
					let permission: string | undefined;
					try {
						permission = (
							input.markerAuthorPermission ??
							((a: string) =>
								markerAuthorPermissionWithGh({
									run,
									cwd: input.cwd,
									repo: input.repo,
									author: a,
									timeoutMs,
								}))
						)(author);
					} catch {
						permission = undefined;
					}
					permissionCache.set(key, permission?.trim().toLowerCase() || undefined);
				}
				return permissionCache.get(key);
			};
			const authorsByKey = new Map<string, string>();
			for (const comment of comments) {
				// F-13: resolve permissions only for authors of comments
				// carrying a visible marker line - the only authors whose
				// permission can affect marker application. Resolving every
				// distinct commenter costs an unbounded sequence of gh
				// calls on a large thread for no possible effect.
				// A body that cannot even be read cannot rule a marker
				// out: treat it as marker-carrying and let the guarded
				// rederive/apply paths fail closed on it as before.
				let hasMarker = false;
				try {
					hasMarker = commentHasVisibleDispositionMarker(comment.body);
				} catch {
					hasMarker = true;
				}
				if (!hasMarker) continue;
				const key = comment.author.trim().toLowerCase();
				if (key && !authorsByKey.has(key)) authorsByKey.set(key, comment.author);
			}
			allowedMarkerAuthors = [...authorsByKey.values()].filter((author) => {
				const permission = resolvePermission(author);
				return permission === "admin" || permission === "maintain";
			});
		}
		// F-3: never trust imported closures from the blob verbatim; re-derive
		// waived/false-positive/disputed against the live marker comments and
		// reopen superseded for this run's readjudication snapshot.
		try {
			rederiveImportedDispositions(ledger, { comments, allowedAuthors: allowedMarkerAuthors });
		} catch {
			// F-3/F-6 fail-closed: never score or re-emit imported closures
			// or applied ids that could not be re-derived.
			// F-10: a reopened closure's cited comment id drops with it
			// (the same rule rederive's own reopen() applies), so the
			// genuine marker can re-apply on the next successful read
			// instead of being suppressed forever by its one-shot id.
			// Every id in the imported set is cited by some finding
			// (parse pruned the rest, owner re-ruling 2026-12-18), so the
			// filter below drops exactly the reopened closures' ids.
			const citedIds = new Set<number>();
			for (const finding of ledger.findings) {
				if (finding.disposition.status !== "open") {
					const cited = /^disposition marker in comment (\d+) by /.exec(
						finding.disposition.evidence ?? "",
					);
					if (cited) citedIds.add(Number(cited[1]));
					const round = finding.disposition.round;
					finding.disposition = { status: "open", ...(round !== undefined ? { round } : {}) };
					delete finding.roundResolved;
				}
			}
			if (citedIds.size > 0 && ledger.appliedDispositionCommentIds)
				ledger.appliedDispositionCommentIds = ledger.appliedDispositionCommentIds.filter(
					(id) => !citedIds.has(id),
				);
		}
		// F-8: defer application to first reconcile, where reviewedHead is
		// known; stamping run-start `head` here mis-provenances markers when
		// the reviewed head differs per round.
		pendingDispositionComments = comments;
	} catch {
		// Fail-open: marker reading never blocks a review.
	}
	// Review continuum: the traceable log of this PR's review, and the hand-off to
	// an AI surface when another CI round is not a meaningful attempt. It never
	// raises a score or opens the merge gate (its one effect there is to refuse
	// waivers posted while a surface held the PR), and every use is fail-open.
	const env = input.env ?? process.env;
	let continuum: ContinuumSession | undefined;
	const advisory = <T>(step: (session: ContinuumSession) => T): T | undefined => {
		if (!continuum) return undefined;
		try {
			return step(continuum);
		} catch (error) {
			console.error(`muse-ci: review continuum step skipped: ${String(error)}`);
			return undefined;
		}
	};
	// Asked at most once it answers; undefined while GitHub has not said.
	let forked: boolean | undefined;
	const forkedBranch = () => {
		forked ??= forkAnswer(
			run(["gh", ...crossRepositoryQuery(input.repo, input.prNumber)], {
				cwd: input.cwd,
				timeoutMs,
			}),
		);
		return forked;
	};
	if (continuumEnabled(env)) {
		try {
			const waveRoles = new Map<string, WaveAccess | undefined>();
			continuum = createContinuumSession({
				repo: input.repo,
				pr: input.prNumber,
				...(priorVerdict ? { priorBody: priorVerdict } : {}),
				...(prComments ? { comments: prComments } : {}),
				ownerOnly: forkedBranch,
				access: (author) => {
					const key = author.trim().toLowerCase();
					if (!waveRoles.has(key)) {
						const permission = (
							input.markerAuthorPermission ??
							((a: string) =>
								markerAuthorPermissionWithGh({
									run,
									cwd: input.cwd,
									repo: input.repo,
									author: a,
									timeoutMs,
								}))
						)(author);
						waveRoles.set(key, waveAccess(permission));
					}
					return waveRoles.get(key);
				},
				env,
				head,
				now,
			});
		} catch (error) {
			console.error(`muse-ci: review continuum unavailable: ${String(error)}`);
		}
	}
	// Re-adjudication closures this run, for the verdict (DESIGN §3.3).
	const readjudicatedThisRun: Finding[] = [];
	// KB context pack (Greptile-Parity Phase 3): the pack the review host
	// assembled from Substrate for an earlier head of this PR, read back
	// from its living comment. Record-only in this phase: the pack is never
	// fed to the reviewer; its presence is recorded on the verdict and
	// stamped onto findings raised while it was on record (kbPackPresent).
	// Fail-open exactly like the ledger read above.
	const readKbPack =
		input.readKbPack ??
		(() =>
			readKbPackHeader({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				timeoutMs,
			}));
	const kbPack = readKbPack();
	// The PR's file list, memoised: the workflow-files pre-check and the KB
	// context request both read it, and the set does not change under the
	// fix loop's own pushes often enough to justify a second listing.
	// Fail-open: a listing failure returns no files, and both consumers
	// degrade exactly as they did before (no pre-check, no KB request).
	let prFilesCache: string[] | undefined;
	const getPrFiles = (): string[] => {
		if (prFilesCache !== undefined) return prFilesCache;
		try {
			const listed = run(
				[
					"gh",
					"api",
					`repos/${input.repo}/pulls/${input.prNumber}/files`,
					"--paginate",
					"--jq",
					".[].filename",
				],
				{ cwd: input.cwd, timeoutMs },
			);
			prFilesCache =
				listed.exitCode !== 0
					? []
					: listed.stdout
							.split("\n")
							.map((line) => line.trim())
							.filter((line) => line.length > 0);
		} catch {
			prFilesCache = [];
		}
		return prFilesCache;
	};
	// Heads fetchable on a listing/diff miss: every head this PR's ledger
	// was raised on (seeded before the first round, so startRound
	// re-adjudication can fetch a prior run's head) plus the current head.
	const FULL_SHA = /^[0-9a-f]{40}$/i;
	const canonicalSha = (s: string): string => (FULL_SHA.test(s) ? s.toLowerCase() : s);
	// Seed only well-formed full SHAs (lowercased): a forged ledger's
	// arbitrary head strings must never reach git/fetch as a revision.
	const priorHeads = new Set<string>(
		[
			...ledger.findings
				.map((f) => f.headSha)
				.filter((s) => typeof s === "string" && FULL_SHA.test(s)),
			head,
		].map(canonicalSha),
	);
	// Confirmed deletions/renames from the PR file list (status +
	// previous_filename), so §3.1 closes only on a confirmed deletion and
	// renames retarget. Any failure yields empty sets: no §3.1 closures.
	let prDiffCache:
		| { deletedFiles: string[]; renames: Map<string, string>; addedFiles: string[] }
		| undefined;
	const getPrDiffDetails = (): {
		deletedFiles: string[];
		renames: Map<string, string>;
		addedFiles: string[];
	} => {
		if (prDiffCache) return prDiffCache;
		const empty = {
			deletedFiles: [] as string[],
			renames: new Map<string, string>(),
			addedFiles: [] as string[],
		};
		try {
			const listed = run(
				[
					"gh",
					"api",
					`repos/${input.repo}/pulls/${input.prNumber}/files`,
					"--paginate",
					"--jq",
					".[] | {status, filename, previous_filename} | @json",
				],
				{ cwd: input.cwd, timeoutMs },
			);
			if (listed.exitCode !== 0) {
				// F-8: do not cache the empty failure result; a later call
				// this run retries instead of disabling retargeting forever.
				return empty;
			}
			const deletedFiles: string[] = [];
			const renames = new Map<string, string>();
			const addedFiles: string[] = [];
			// Publish the partial result up front so an exception mid-parse
			// keeps the complete rows already read instead of discarding all.
			prDiffCache = { deletedFiles, renames, addedFiles };
			for (const line of listed.stdout.split("\n")) {
				if (!line.trim()) continue;
				let row: { status?: unknown; filename?: unknown; previous_filename?: unknown };
				try {
					const parsed: unknown = JSON.parse(line);
					if (typeof parsed !== "object" || parsed === null) continue;
					row = parsed as typeof row;
				} catch {
					/* skip unparseable line: one bad line must not discard the rest */
					continue;
				}
				if (typeof row.filename !== "string") continue;
				if (row.status === "removed") deletedFiles.push(row.filename);
				else if (row.status === "added") addedFiles.push(row.filename);
				else if (
					row.status === "renamed" &&
					typeof row.previous_filename === "string" &&
					row.previous_filename.length > 0
				)
					renames.set(row.previous_filename, row.filename);
			}
		} catch {
			// F-8: keep any partial rows published above; never cache empty.
			return prDiffCache ?? empty;
		}
		return prDiffCache;
	};
	const treeCache = new Map<string, Set<string> | undefined>();
	// Re-adjudication snapshot (DESIGN §3): built from the REVIEWED head commit
	// (git ls-tree/git show <headSha>), never the ambient cwd HEAD/worktree -
	// in hosted CI the local checkout is the base tree. Fail-open only on a
	// failed listing (exit != 0): an empty-but-successful listing is an empty
	// tree (all-deleted PR) and must still fire §3.1.
	const buildSnapshot = (headSha: string): ReAdjudicationSnapshot => {
		if (input.readjudicationSnapshot) {
			try {
				return input.readjudicationSnapshot();
			} catch {
				return { changedFiles: getPrFiles() };
			}
		}
		const sha = canonicalSha(headSha);
		const listTree = (): Set<string> | undefined => {
			if (!FULL_SHA.test(sha)) return undefined;
			if (treeCache.has(sha)) return treeCache.get(sha);
			let result: Set<string> | undefined;
			try {
				// -z: NUL-terminated, never C-quoted (non-ASCII/control names stay literal).
				let listed = run(["git", "ls-tree", "-r", "--name-only", "-z", sha], {
					cwd: input.cwd,
					timeoutMs,
				});
				if (listed.exitCode !== 0 && priorHeads.has(sha)) {
					run(["git", "fetch", "--no-tags", "origin", sha], { cwd: input.cwd, timeoutMs });
					listed = run(["git", "ls-tree", "-r", "--name-only", "-z", sha], {
						cwd: input.cwd,
						timeoutMs,
					});
				}
				if (listed.exitCode === 0) {
					// -z output is NUL-terminated and never C-quoted: split on NUL
					// only, never trim (filenames may carry significant spaces).
					// Non-empty output without NUL is a malformed listing: fail
					// open (undefined) rather than guess at newline parsing.
					if (listed.stdout.length === 0) result = new Set<string>();
					else if (listed.stdout.includes("\0"))
						result = new Set(listed.stdout.split("\0").filter((l) => l.length > 0));
				}
			} catch {
				result = undefined;
			}
			treeCache.set(sha, result);
			return result;
		};
		const treeFiles = listTree();
		const diffDetails = getPrDiffDetails();
		return {
			changedFiles: getPrFiles(),
			deletedFiles: diffDetails.deletedFiles,
			renames: diffDetails.renames,
			addedFiles: diffDetails.addedFiles,
			...(treeFiles ? { treeFiles } : {}),
			fileContent: (path: string) => {
				const normalised = normaliseFindingPath(path);
				if (
					!FULL_SHA.test(sha) ||
					normalised.length === 0 ||
					normalised.split("/")[0] === ".." ||
					/[\0-\x1f\x7f]/.test(normalised)
				)
					return undefined;
				try {
					const spec = `${sha}:${normalised}`;
					let shown = run(["git", "show", spec], { cwd: input.cwd, timeoutMs });
					if (shown.exitCode !== 0 && priorHeads.has(sha)) {
						run(["git", "fetch", "--no-tags", "origin", sha], {
							cwd: input.cwd,
							timeoutMs,
						});
						shown = run(["git", "show", spec], { cwd: input.cwd, timeoutMs });
					}
					return shown.exitCode === 0 ? shown.stdout : undefined;
				} catch {
					return undefined;
				}
			},
		};
	};
	// Closed notes the reviewer raised again this run.
	const repeatedClosed = new Set<string>();
	// The most recent round's security-stage run records, for the verdict's
	// stage line (Greptile-Parity Phase 4). Empty until a round reconciles.
	let lastStageRuns: StageRun[] = [];
	// The most recent round's five-suite record, for the verdict's
	// shadow section. Empty until a round reconciles.
	let lastCiSuitesInfo: CiSuitesVerdictInfo | undefined;
	// F-51: quarantine block consumed here -- a blocked round must never arm/merge or collect a patch.
	let ciSuitesBlocked = false;
	// Raised-head line ranges a later head changed (finding-evidence.ts), one
	// local `git diff` per pair. A raised head missing locally gets one fetch;
	// a head that is not a full SHA, a missing commit or a failed diff yields no
	// evidence, so findings raised on that head stay open rather than clear.
	// Whitespace-only edits produce no hunk (-w); comment-only edits do count.
	// The evidence is necessary, not sufficient: a clear also needs the review to
	// drop the finding on the new head. (muse-review.yml checks out full history.)
	const changedCache = new Map<string, ChangedRanges | undefined>();
	const addedCache = new Map<string, ReturnType<typeof addedLinesFromDiff>>();
	const changedSince = (
		rawRaisedHead: string,
		rawReviewedHead: string,
	): ChangedRanges | undefined => {
		const raisedHead = canonicalSha(rawRaisedHead);
		const reviewedHead = canonicalSha(rawReviewedHead);
		if (raisedHead === reviewedHead) return new Map();
		// Failures are cached per pair only: a later reviewed head from the
		// same raised head gets its own diff attempt, so one failed pair
		// (unavailable head, timeout) cannot poison every later pair.
		const key = `${raisedHead}..${reviewedHead}`;
		if (changedCache.has(key)) return changedCache.get(key);
		// Heads come from model output and a persisted ledger: never let one reach
		// git as anything but a full SHA, and end the revision list explicitly.
		const diffArgv = [
			"git",
			...trexGitConfigOverrideArgs(input.cwd),
			"-c",
			"core.quotePath=false",
			"diff",
			...SAFE_DIFF_FLAGS,
			"-U0",
			// Whitespace-only edits produce no hunk; without -w they would count as evidence.
			"-w",
			"--ignore-blank-lines",
			"--no-renames",
			raisedHead,
			reviewedHead,
			"--",
		];
		let diff: ReturnType<Run> | undefined;
		if (FULL_SHA.test(raisedHead) && FULL_SHA.test(reviewedHead)) {
			diff = run(diffArgv, { cwd: input.cwd, timeoutMs });
			// Fetch only a head this run has already reviewed (a raised head is a head
			// of this PR's history), never an arbitrary SHA from a seeded ledger.
			if (diff.exitCode !== 0 && priorHeads.has(raisedHead)) {
				run(
					[
						"git",
						...trexGitConfigOverrideArgs(input.cwd),
						"fetch",
						"--no-tags",
						"origin",
						raisedHead,
					],
					{ cwd: input.cwd, timeoutMs },
				); // F-68: no bare git -- planted drivers must not execute on fetch either
				diff = run(diffArgv, { cwd: input.cwd, timeoutMs });
			}
		}
		const ranges = diff?.exitCode === 0 ? changedRangesFromDiff(diff.stdout) : undefined;
		if (diff?.exitCode === 0) addedCache.set(key, addedLinesFromDiff(diff.stdout));
		if (!ranges) {
			console.error(
				`muse-ci: no diff ${raisedHead.slice(0, 12)}..${reviewedHead.slice(0, 12)}; findings raised on ${raisedHead.slice(0, 12)} stay open`,
			);
		}
		changedCache.set(key, ranges);
		return ranges;
	};
	// The other side of the same diff: what was added since a note was raised.
	const addedSince = (raisedHead: string, reviewedHead: string) => {
		changedSince(raisedHead, reviewedHead);
		return addedCache.get(`${canonicalSha(raisedHead)}..${canonicalSha(reviewedHead)}`);
	};
	// Folds one completed round into the ledger: assigns finding ids, stamps
	// them back onto the round's comments (the fix loop binds to the ids),
	// and computes the round's driver score from the ledger's open findings.
	// The driver score is recorded on the round and rendered on the verdict;
	// since the Wave 2 flip (SPE-47511) the gate path reads it by default
	// (see `gatingScore` in merge.ts) - shadow mode
	// (`MUSE_DRIVER_SCORE_SHADOW=on` or `ship.driverScoreGate: "shadow"`)
	// is the one-release rollback that gates on the self-assessed score.
	// With `restored`, the round was folded and saved by a killed run: its stages do
	// not run again, and what only a new review may record is left alone.
	const reconcile = async (
		result: ReviewResult,
		round: number,
		restored?: { stageRuns: StageRun[] },
	): Promise<void> => {
		if (result.status !== "completed") return;
		// Self-artifact exclusion (fix-loop-overtake DESIGN §2.3, FM-3):
		// findings targeting the driver's own artifacts are dropped at
		// ingestion, before ledger reconciliation, so they are never raised
		// and never enter the score inputs.
		// Which comment each raw finding came from, so a suppressed repeat
		// removes exactly its own comment and no other.
		const rawOf = new Map<ReviewComment, RawFinding>();
		const raws: RawFinding[] = result.comments
			.filter((comment) => !isReviewArtifactPath(comment.path))
			.map((comment) => {
				const raw: RawFinding = {
					body: comment.body,
					...(comment.path ? { path: comment.path } : {}),
					...(comment.line ? { line: comment.line } : {}),
					severity: normaliseSeverity(comment.severity),
					kind: normaliseKind(comment.kind),
					provenance: INCUMBENT_PROVENANCE,
					...(comment.priorId ? { priorId: comment.priorId } : {}),
				};
				rawOf.set(comment, raw);
				return raw;
			});
		// Security stages (Greptile-Parity Phase 4): run for the same head,
		// their findings folded into the SAME reconciliation as the
		// incumbent's, so one round's identity and disposition rules govern
		// every producer. A stage failure never fails the round - it
		// records a failed run and contributes no findings.
		const security: SecurityOutcome = restored
			? { ...restored, raws: [], waivers: [] }
			: await (input.securityStages ?? runSecurityStages)({
					run,
					cwd: input.cwd,
					repo: input.repo,
					prNumber: input.prNumber,
					headSha: result.headSha ?? head,
					timeoutMs,
					env: input.env ?? process.env,
					stages: config.stages,
					kbPackPresent: kbPack !== undefined,
					session: securityHierarchySession,
					openrouterModel: config.openrouterModel,
				});
		raws.push(...security.raws.filter((raw) => !isReviewArtifactPath(raw.path)));
		// Incumbent + security raws, captured for the panel shadow's
		// incumbent runner (the panel compares against this round's own
		// reconcile inputs; it never re-runs them).
		const shadowRaws: RawFinding[] = [...raws];
		lastStageRuns = security.stageRuns;
		const reviewedHead = result.headSha ?? head;
		if (FULL_SHA.test(reviewedHead)) priorHeads.add(reviewedHead.toLowerCase());
		// F-8: apply deferred disposition markers against this round's
		// reviewed head (the same head readjudicate/reconcile use below).
		if (pendingDispositionComments !== undefined) {
			const markerComments = pendingDispositionComments;
			pendingDispositionComments = undefined;
			try {
				const applied = applyDispositionMarkers(ledger, markerComments, {
					round,
					headSha: reviewedHead,
					allowedAuthors: allowedMarkerAuthors,
					verdictMarker: MUSE_VERDICT_MARKER,
					// Fails closed: with the continuum on but unavailable, no one can say
					// that a surface did not hold the PR.
					blocked: (commentId) =>
						continuumEnabled(env) && (advisory((session) => session.heldByWave(commentId)) ?? true)
							? "posted while a surface held the PR in a wave, or the wave record could not be read; cancel any wave, then post it again"
							: undefined,
				});
				ignoredMarkers = applied.ignored;
				for (const marker of ignoredMarkers)
					console.error(
						`muse-ci: disposition marker ignored: ${marker.findingId}: ${marker.reason}`,
					);
			} catch {
				// Fail-open: marker application never blocks a round.
			}
		}
		// Re-adjudication (DESIGN §3): before reconcile/score, on every round.
		// One snapshot serves both passes (its fileContent reader is the
		// head-content source the stale-verified pass consumes).
		const snapshot = buildSnapshot(reviewedHead);
		try {
			const reAdj = readjudicateLedger(ledger, snapshot, {
				round,
				headSha: reviewedHead,
			});
			for (const f of reAdj.closed)
				if (!readjudicatedThisRun.includes(f)) readjudicatedThisRun.push(f);
		} catch {
			// Fail-open: re-adjudication never blocks a round.
		}
		// Stale-verified re-verification (ledger carry-over fix, §3.3):
		// after re-adjudication, before reconcile/score - an open finding
		// whose cited construct is verifiably absent from the head file
		// settles superseded instead of being re-listed forever.
		try {
			const reVer = reverifyLedger(ledger, snapshot, {
				round,
				headSha: reviewedHead,
			});
			for (const f of reVer.closed)
				if (!readjudicatedThisRun.includes(f)) readjudicatedThisRun.push(f);
		} catch {
			// Fail-open: re-verification never blocks a round.
		}
		ledger.lastRound = Math.max(ledger.lastRound ?? 0, round);
		const { raised, repeats } = reconcileRound(ledger, raws, {
			round,
			headSha: reviewedHead,
			changedSince: (raisedHead) => changedSince(raisedHead, reviewedHead),
			addedSince: (raisedHead) => addedSince(raisedHead, reviewedHead),
			...(result.resolved ? { resolved: result.resolved } : {}),
		});
		// A repeat of a note the maintainer closed is not an open comment: it
		// must neither reach the fixer nor hold the merge. It is named on the
		// verdict so the suppression is never silent.
		if (repeats.length > 0) {
			const decided = new Map(repeats.map(({ raw, finding }) => [raw, finding.id]));
			result.comments = result.comments.filter((comment) => {
				const raw = rawOf.get(comment);
				const id = raw ? decided.get(raw) : undefined;
				if (id) repeatedClosed.add(id);
				return !id;
			});
		}
		// Accepted-risk waivers (Phase 4, SCA): applied to the reconciled
		// records before scoring, so a waived introduction is on the ledger
		// with its reason and out of the arithmetic - recorded, not skipped.
		applyScaWaivers(ledger, security.waivers, round);
		// Phase 3 record: findings (re)raised while a KB pack was on record
		// for the PR carry the mark. Co-presence only - the pack was not in
		// the reviewer's prompt; Phase 7's ablation reads this field.
		if (kbPack) {
			for (const finding of raised) finding.kbPackPresent = true;
		}
		const byKey = new Map(
			raised.map((finding) => [
				findingMatchKey({
					path: finding.location?.path,
					kind: finding.kind,
					body: finding.body,
				}),
				finding.id,
			]),
		);
		for (const comment of result.comments) {
			const id = byKey.get(
				findingMatchKey({
					path: comment.path,
					kind: normaliseKind(comment.kind),
					body: comment.body,
				}),
			);
			// A reworded repeat that named its note binds by that id.
			const bound =
				id ??
				raised.find(
					(finding) =>
						finding.id === comment.priorId && finding.provenance === INCUMBENT_PROVENANCE,
				)?.id;
			if (bound) comment.findingId = bound;
		}
		result.driverScore = computeDriverScore(ledger.findings, [
			{ stage: "incumbent", status: "ran" },
			...security.stageRuns,
		]);
		const scored = result.driverScore;
		// Final scoring pass (owner review-flow ruling, 2026-12-29): when a
		// findings return is outstanding and this round completed a review
		// of a head the return does not name, that head is the originating
		// session's fix-up push - this round's driver score is its final
		// score, recorded in the ledger exactly as achieved. A round that
		// did not complete is no scoring pass and records nothing.
		// finishOutcome's gate reads the record; the score itself never
		// gates there.
		const findingsReturn = ledger.findingsReturn;
		if (
			findingsReturn &&
			result.status === "completed" &&
			reviewedHead !== findingsReturn.headSha
		) {
			findingsReturn.finalScore = {
				score: scored.score,
				headSha: reviewedHead,
				round,
			};
		}
		// A review that never completed is no evidence that the loop is stalling.
		if (result.status === "completed") {
			const reviewed = {
				head: reviewedHead,
				passed: reviewPasses(config, result, undefined, env),
				round,
				score: scored.score,
				open: scored.openBlockers + scored.openMajors + scored.openMinors,
				// The stages of a restored round did not run again, but the head they raised a
				// finding on says which ones they were.
				raised: (restored
					? ledger.findings.filter((f) => isOpenForScoring(f) && f.headSha === reviewedHead)
					: raised
				).map(raisedFinding),
				history: ledger.findings.map(raisedFinding),
			};
			advisory((session) => (restored ? session.resume(reviewed) : session.review(reviewed)));
		}
		if (restored) return;
		// Both scores on the run log every round: in gate mode this is the
		// audit trail for the score that judged the round; in shadow mode it
		// is the shadow contract itself (log both, gate on self-assessed).
		console.log(`muse-ci: round ${round}: ${gateScoreLogLine(config, result, env)}`);
		// Five-suite shadow wiring: panel/TREX/enforcement/calibration/
		// KB feed for this round, recorded on the verdict only. The
		// session records its own failures as skipped/failed stages;
		// this catch is the last-resort guard so advisory wiring can
		// never break the round it shadows.
		try {
			const suites = await ciSuites.runRound({
				round,
				headSha: result.headSha ?? head,
				changedFiles: getPrFiles(),
				...(() => {
					const roundRoute = routeForRound();
					return roundRoute ? { panelLenses: roundRoute.panelLenses } : {};
				})(),
				incumbentRaws: shadowRaws,
				incumbentStageRuns: [{ stage: "incumbent", status: "ran" }, ...security.stageRuns],
				confidence: result.confidence,
			});
			lastCiSuitesInfo = suites.verdictInfo;
			if (suites.blocked === true || suites.verdictInfo.blocked === true) ciSuitesBlocked = true;
		} catch {
			// Recorded inside the session where possible; never fatal here.
		}
	};
	let stopNote: string | undefined;
	// The Session Lane escalation this run marks on its verdict check, when an
	// escalation trigger fires (DESIGN §7.2). The review host turns the mark
	// into a queued work order; the driver itself never talks to the queue.
	let workOrder: WorkOrder | undefined;
	// Candidate B (adopted 2027-01-01): the fix loop's acceptance when it
	// ended at a quiet round - the PR-cumulative round and the absolute
	// check's verdict for the final head. Set from the loop outcome below;
	// finishOutcome's gate reads it for exactly that head. Undefined on
	// every path that never ran the loop to a quiet round.
	let candidateBAcceptance: { round: number; verdict: AbsoluteCheckVerdict } | undefined;
	// The parts the KB context request named on this run's verdict check,
	// for the verdict comment's KB section (Greptile-Parity Phase 3).
	let kbRequestedParts: string[] = [];
	/** The killed run's round for this head, when all it lacks is its fix. A pass is always reviewed again. */
	const standingRound = async (): Promise<ReviewResult | undefined> => {
		const standing = resume?.standing;
		if (!standing || !record) return undefined;
		await reconcile(standing, startRound + rounds.length, { stageRuns: record.stages });
		const fixable =
			standing.status === "completed" &&
			standing.comments.length > 0 &&
			!reviewPasses(config, standing, undefined, env);
		return fixable ? standing : undefined;
	};
	const pushed = resume?.pushed;
	if (pushed) advisory((session) => session.fix(pushed.base, { commit: pushed.commit }));
	const standing = await standingRound();
	if (resume) {
		const where = standing ? "its fix" : "its review";
		console.log(
			`muse-ci: the run before this one was killed; resuming at round ${startRound + rounds.length} with ${where}`,
		);
	}
	const initial = standing ?? (await review(head));
	rounds.push(initial);
	if (!standing) await reconcile(initial, startRound + rounds.length - 1);

	// A person working the PR by hand (the no-fix label) is never waved past.
	const waveUnlessSuspended = (trigger: WaveTrigger, reason: string, headSha: string) =>
		advisory((session) =>
			fixLoopSuspended(run, input.cwd, input.repo, input.prNumber, timeoutMs)
				? undefined
				: session.waveOut(trigger, reason, headSha),
		);

	// Terminal publication + merge hand-off for the loop's (or the single
	// review's) final round. Defined once so every path publishes exactly once.
	const finishOutcome = async (latest: ReviewResult): Promise<MuseCiOutcome> => {
		const finalHead = latest.headSha ?? head;
		// KB context request (Greptile-Parity Phase 3): marked on the verdict
		// check next to any work order, for the review host to assemble the
		// Substrate pack from. The driver marks only - it cannot reach the
		// VPS from a runner, the same constraint the work-order marker lives
		// under. No file list, no request: the verdict records that honestly.
		// Re-list here: the memoised listing predates the fix loop, while
		// the request below promises this final head's parts.
		prFilesCache = undefined;
		const kbFiles = getPrFiles();
		const kbParts = deriveKbParts(kbFiles);
		kbRequestedParts = kbParts.map((entry) => entry.part);
		const totalKbParts = countKbParts(kbFiles);
		const omittedFiles = countKbOmittedFiles(kbFiles);
		const kbRequest: KbContextRequest | undefined =
			kbParts.length > 0
				? {
						repo: input.repo,
						ref: { kind: "pull_request", number: input.prNumber },
						head_sha: finalHead,
						parts: kbParts,
						...(totalKbParts > kbParts.length
							? { omitted_parts: totalKbParts - kbParts.length }
							: {}),
						...(omittedFiles > 0 ? { omitted_files: omittedFiles } : {}),
					}
				: undefined;
		const posted = postCheck({
			run,
			cwd: input.cwd,
			repo: input.repo,
			headSha: finalHead,
			review: latest,
			// One truth (ULTRATHINK-56): the verdict check concludes on
			// exactly the score this run's merge gate judges
			// (`checkScore` == `gatingScore`): driver-computed in
			// gate mode, self-assessed in shadow mode - in shadow the
			// driver score is logged (gateScoreLogLine), never judged -
			// and the check itself fails closed in shadow (F-19, owner
			// ruling 2026-12-31): a self-assessed score is never posted
			// as a passing check.
			gateScore: checkScore(config, latest, env),
			gateScoreSource: gatingScoreSource(config, latest, env),
			gateMode: driverScoreGateMode(config, env),
			requireNoComments: config.requireNoComments,
			...(workOrder ? { workOrderText: buildWorkOrderCheckText(workOrder) } : {}),
			...(kbRequest ? { kbRequestText: buildKbRequestMarker(kbRequest) } : {}),
		});
		if (!posted.ok) {
			return {
				status: "failed",
				headSha: finalHead,
				rounds,
				reason: `verdict check run could not be posted: ${posted.error}`,
			};
		}
		if (latest.status !== "completed") {
			return {
				status: "failed",
				headSha: finalHead,
				rounds,
				reason: latest.error ?? `review ${latest.status}`,
			};
		}
		const fresh = github.prStatus(input.prNumber);
		if (!fresh) {
			return {
				status: "failed",
				headSha: finalHead,
				rounds,
				reason: `could not re-read PR #${input.prNumber} status before merge`,
			};
		}
		if (ciSuitesBlocked || lastCiSuitesInfo?.blocked === true) {
			return {
				status: "blocked",
				headSha: finalHead,
				rounds,
				reason:
					"trex quarantine: abandoned-live loop or unrestored paths in shared cwd; refusing patch collection/merge",
			};
		}
		// The findings-return exemption (owner review-flow ruling,
		// 2026-12-29): when the ledger's recorded final score covers the
		// head being gated and this run's completed review is of that
		// head, the record satisfies the gate's score side - the merge
		// still waits for green CI below, verified by the driver in-run.
		const finalScore = ledger.findingsReturn?.finalScore;
		const returnFor = (headSha: string): { score: number; headSha: string } | undefined =>
			finalScore !== undefined &&
			finalScore.headSha === headSha &&
			latest.status === "completed" &&
			latest.headSha === headSha
				? { score: finalScore.score, headSha: finalScore.headSha }
				: undefined;
		// Candidate B, bound the same way as the findings-return record:
		// the acceptance covers exactly the head its absolute check
		// evaluated, and only under this run's completed review of it.
		const bFor = (headSha: string): { round: number; verdict: AbsoluteCheckVerdict } | undefined =>
			candidateBAcceptance !== undefined &&
			candidateBAcceptance.verdict.headSha === headSha &&
			latest.status === "completed" &&
			latest.headSha === headSha
				? candidateBAcceptance
				: undefined;
		const gateFor = (status: PrStatus) => {
			const exemption = returnFor(status.headSha);
			const b = bFor(status.headSha);
			return mergeGate({
				config,
				status,
				latest,
				env,
				...(exemption ? { findingsReturn: exemption } : {}),
				...(b ? { candidateB: { headSha: b.verdict.headSha, passed: b.verdict.passed } } : {}),
			});
		};
		const gate = gateFor(fresh);
		const pushedThisRun = finalHead !== startHead;
		// A conflict is a surface's to resolve. The gate below still refuses the merge.
		// No wave opens on a review that never completed.
		if (
			latest.status === "completed" &&
			fresh.mergeable === "CONFLICTING" &&
			fresh.state === "OPEN"
		) {
			waveUnlessSuspended("merge_conflict", "The branch conflicts with its base.", finalHead);
		}
		const armAndReport = (reason: string): MuseCiOutcome => {
			const armed = arm({ prNumber: input.prNumber, method: config.mergeMethod });
			if (!armed.ok) return { status: "failed", headSha: finalHead, rounds, reason: armed.error };
			if (armed.merged) return { status: "merged", headSha: finalHead, rounds };
			return { status: "armed", headSha: finalHead, rounds, reason };
		};
		// A Candidate B head is armed ONLY by the settle + re-evaluate
		// block below, never here (PR #757 F-1): this early return reads
		// the loop-time verdict, and a rollup can read "passing" on an
		// incomplete check set (a late-starting workflow is not in it
		// yet), which would arm over CI that has not concluded.
		if (
			gate.ok &&
			fresh.checks === "passing" &&
			!pushedThisRun &&
			bFor(fresh.headSha) === undefined
		)
			return armAndReport(
				returnFor(fresh.headSha)
					? `final score ${finalScore?.score}/5 recorded after findings return; GitHub auto-merge armed (the score does not gate - owner ruling 2026-12-29)`
					: bFor(fresh.headSha)
						? `candidate B: round ${bFor(fresh.headSha)?.round} was quiet and the absolute check passed at this head; the score is recorded as achieved; GitHub auto-merge armed (owner adoption 2027-01-01)`
						: "gate passed; GitHub auto-merge armed",
			);
		// Owner ruling (2026-12-08): the driver itself verifies CI before any
		// merge. No repo has required checks configured, so GitHub auto-merge
		// does NOT hold a merge for pending or failing checks — swarm PR #117
		// and OmpOS PR #75 merged at 5/5 over red/unfinished CI that way. When
		// the review side has passed, wait for the checks to conclude and arm
		// only on green; on red, hold the merge and name the failed checks.
		// Candidate B (adopted 2027-01-01): when the fix loop accepted this
		// head at a quiet round, the review side is satisfied by that
		// acceptance and the CI side is the one absolute check at this
		// head - re-evaluated now, once the checks have concluded, because
		// this is the revision that would merge. The loop-time verdict
		// justified stopping the rounds; this evaluation judges the merge.
		const bAcceptance = bFor(fresh.headSha);
		if (
			bAcceptance !== undefined &&
			(latest.headSha ?? finalHead) === fresh.headSha &&
			fresh.state === "OPEN" &&
			fresh.mergeable !== "CONFLICTING"
		) {
			const settled = await waitForCiSettled({
				github,
				prNumber: input.prNumber,
				headSha: fresh.headSha,
				config,
				now,
				sleepMs,
				initial: fresh,
			});
			if (settled.state === "held")
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason: `candidate B acceptance held: ${settled.reason}`,
				};
			if (settled.state === "timeout")
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason: `candidate B acceptance held: CI checks still pending after ${Math.round(config.mergeTimeoutMs / 1000)}s`,
				};
			const verdict = evaluateAbsoluteCheck({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				headSha: fresh.headSha,
				now,
				timeoutMs,
			});
			if (!verdict)
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason:
						"candidate B acceptance held: the absolute check could not be re-evaluated at the merge head",
				};
			if (!verdict.passed) {
				const label = `candidate B: the absolute check at ${fresh.headSha} failed: ${verdict.failingChecks.join(", ")}`;
				waveUnlessSuspended("checks_failing", label, finalHead);
				return { status: "blocked", headSha: finalHead, rounds, reason: label };
			}
			// The gate recheck judges on the fresh verdict, not the
			// loop-time one: rebind the acceptance before gateFor reads it.
			// The status is re-read AFTER the evaluation (PR #757 F-2):
			// the evaluation's gh reads take time, and a head that moved
			// during them was never absolutely checked - the acceptance
			// holds rather than arming over the new head.
			const current = github.prStatus(input.prNumber);
			if (!current || current.headSha !== fresh.headSha)
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason:
						"candidate B acceptance held: the PR head moved (or could not be re-read) during the absolute check re-evaluation",
				};
			candidateBAcceptance = { round: bAcceptance.round, verdict };
			const recheck = gateFor(current);
			if (!recheck.ok)
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason: `candidate B acceptance held: ${recheck.reason}`,
				};
			return armAndReport(
				`candidate B: round ${bAcceptance.round} was quiet (no new blocker or major finding) and the absolute check passed at ${fresh.headSha} (baseline-red excluded: ${verdict.baselineRed.length > 0 ? verdict.baselineRed.join(", ") : "none"}); score ${latest.score ?? "none"}/5 recorded as achieved; GitHub auto-merge armed (owner adoption 2027-01-01)`,
			);
		}
		const reviewOk =
			(reviewPasses(config, latest, undefined, env) || returnFor(fresh.headSha) !== undefined) &&
			(latest.headSha ?? finalHead) === fresh.headSha &&
			fresh.state === "OPEN" &&
			fresh.mergeable !== "CONFLICTING";
		if (reviewOk) {
			const heldOnCi = (label: string): MuseCiOutcome => {
				const names = failedChecks(input.prNumber);
				waveUnlessSuspended(
					"checks_failing",
					names.length > 0 ? `${label}: ${names.join(", ")}` : label,
					finalHead,
				);
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason: names.length > 0 ? `${label}: ${names.join(", ")}` : label,
				};
			};
			if (fresh.checks === "failing") return heldOnCi("CI checks failing");
			const wait = await waitForCiGreen({
				github,
				prNumber: input.prNumber,
				headSha: fresh.headSha,
				config,
				now,
				sleepMs,
				initial: fresh,
				allowNoChecks: !pushedThisRun,
			});
			if (wait.state === "green") {
				// The wait only polls prStatus (head/state/mergeable/checks),
				// so re-read the PR and re-run the gate against the pre-wait
				// review snapshot before arming: a blocking change that landed
				// during the wait window must hold the merge, not be armed over.
				const current = github.prStatus(input.prNumber);
				if (!current) {
					return {
						status: "failed",
						headSha: finalHead,
						rounds,
						reason: `could not re-read PR #${input.prNumber} status before merge`,
					};
				}
				const recheck = gateFor(current);
				if (!recheck.ok) {
					return {
						status: "blocked",
						headSha: finalHead,
						rounds,
						reason: `review passed; merge held: ${recheck.reason}`,
					};
				}
				const returned = returnFor(current.headSha);
				return armAndReport(
					returned
						? `final score ${returned.score}/5 recorded after findings return; CI checks green (verified by the driver); GitHub auto-merge armed (the score does not gate - owner ruling 2026-12-29)`
						: wait.noChecks
							? "review passed; no CI checks reported for this PR; GitHub auto-merge armed"
							: "review passed; CI checks green (verified by the driver); GitHub auto-merge armed",
				);
			}
			if (wait.state === "failing") return heldOnCi("CI checks failing");
			if (wait.state === "timeout")
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason: `review passed; merge held: CI checks still pending after ${Math.round(config.mergeTimeoutMs / 1000)}s`,
				};
			return {
				status: "blocked",
				headSha: finalHead,
				rounds,
				reason: `review passed; merge held: ${wait.reason}`,
			};
		}
		return { status: "blocked", headSha: finalHead, rounds, reason: gate.reason };
	};

	/** What the verdict comment says of the rounds so far, whether the loop is still running or over. */
	const verdictSoFar = (): Omit<Parameters<typeof buildVerdictComment>[0], "outcome"> => {
		const driverScore = [...rounds].reverse().find((round) => round.driverScore)?.driverScore;
		return {
			rounds,
			...(stopNote ? { stopNote } : {}),
			...(input.configDriftNote ? { configDrift: input.configDriftNote } : {}),
			...(input.reviewerSha ? { reviewerSha: input.reviewerSha } : {}),
			ledger,
			...(driverScore ? { driverScore } : {}),
			driverScoreGate: driverScoreGateMode(config, env),
			...(lastStageRuns.length > 0 ? { stages: lastStageRuns } : {}),
			...(lastCiSuitesInfo ? { ciSuites: lastCiSuitesInfo } : {}),
			...(readjudicatedThisRun.length > 0 ? { readjudicated: readjudicatedThisRun } : {}),
			...(ignoredMarkers.length > 0 ? { ignoredMarkers } : {}),
			...(repeatedClosed.size > 0 ? { repeatedClosed: [...repeatedClosed] } : {}),
			// A record that could not be built or rendered is left unreadable,
			// so the next run keeps refusing what this one refused.
			continuum: continuumEnabled(env)
				? (advisory((session) => session.render()) ?? [`<!-- ${CONTINUUM_MARKER} -->`])
				: [],
			...(lastWiki ? { wiki: lastWiki } : {}),
		};
	};

	const finish = async (latest: ReviewResult): Promise<MuseCiOutcome> => {
		const outcome = await finishOutcome(latest);
		advisory((session) => {
			if (outcome.status === "merged" || outcome.status === "armed") session.land(outcome.headSha);
			const changes = session.labels();
			if (changes.add.length === 0 && changes.remove.length === 0) return;
			(
				input.syncWaveLabels ??
				((wanted) =>
					syncWaveLabelsWithGh({
						run,
						cwd: input.cwd,
						repo: input.repo,
						prNumber: input.prNumber,
						timeoutMs,
						...wanted,
					}))
			)(changes);
		});
		// The one living verdict comment (owner request, 2026-12-08): posted on
		// every completed review, updated in place on later rounds. Best effort
		// only - the check run inside finishOutcome is the gating artifact, so
		// a comment failure is logged, never allowed to change the outcome.
		if (rounds.some((round) => round.status === "completed")) {
			// Line-level comments for the ledger's located findings, posted
			// before the verdict so the ledger embedded in it already carries
			// their comment ids. Best effort, like the verdict itself: a line
			// GitHub rejects (not in the diff) is a rendering loss, logged
			// here, never an outcome change.
			const postLines = input.postLineComments ?? postFindingLineComments;
			const lineResult = postLines({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				headSha: outcome.headSha,
				findings: ledger.findings,
				timeoutMs,
			});
			if (lineResult.failed > 0) {
				console.error(
					`muse-ci: ${lineResult.failed} finding line comment(s) could not be posted (line not in the diff or gh failure); the ledger in the verdict comment remains canonical`,
				);
			}
			// CP02 reconciliation summary (VEYRA Wave 2): descriptive
			// accounting attached at verdict finalisation. Fail-open by
			// construction - a throwing seam is logged and the section is
			// omitted; it can never change the outcome, the score, or the
			// gate.
			let cp02: Cp02VerdictInfo | undefined;
			try {
				cp02 = input.cp02Summary?.();
			} catch (err) {
				console.error(`muse-ci: CP02 summary failed (section omitted): ${String(err)}`);
			}
			// Ship-readiness oracle (feature 25): the one pre-merge
			// verdict over this run's own final state — the gate
			// score, CI as the outcome found it, the ledger, the
			// round budget, and the binding status the run's
			// environment declares (ULTRATHINK_BINDING_STATUS;
			// undeclared reads "unknown", never an assumed pass).
			// Advisory record on the verdict comment; it changes no
			// gate behaviour.
			const openForScoring = ledger.findings.filter(isOpenForScoring);
			const bindingDeclared = (process.env.ULTRATHINK_BINDING_STATUS ?? "").toLowerCase();
			const readiness = assessReadiness({
				gate: { score: latest.score, threshold: GREPTILE_MAX_SCORE },
				ci: ciReadinessWithGh({
					run,
					cwd: input.cwd,
					timeoutMs,
					prNumber: input.prNumber,
				}),
				ledger: {
					openBlockers: openForScoring.filter((f) => f.severity === "blocker").length,
					openMajors: openForScoring.filter((f) => f.severity === "major").length,
					openTotal: openForScoring.length,
				},
				budget: {
					roundsUsed: rounds.length,
					maxRounds:
						input.maxRounds !== undefined
							? resolveFixLoopMaxRoundsInput(input.maxRounds)
							: Math.max(reviewRoute?.maxRounds ?? 0, resolveFixLoopMaxRoundsInput(undefined)),
				},
				binding: {
					status:
						bindingDeclared === "pass" || bindingDeclared === "fail" || bindingDeclared === "off"
							? bindingDeclared
							: "unknown",
				},
			});
			const verdict = postVerdict({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				body: buildVerdictComment({
					...verdictSoFar(),
					outcome,

					...(cp02 ? { cp02 } : {}),
					readiness,
					...(reviewRoute ? { reviewRoute } : {}),
					kb: {
						requestedParts: kbRequestedParts,
						...(kbPack ? { pack: kbPack } : {}),
					},
				}),
			});
			if (!verdict.ok) {
				console.error(`muse-ci: could not post the verdict comment: ${verdict.error}`);
			}
		}
		// Substrate session close (fail-open inside the session): the
		// terminal publication above is this run's last word.
		await ciSuites.close();
		return outcome;
	};

	// Builds the escalation order for one trigger from the rounds on record.
	// Marking is best-effort by construction: it only shapes the check text
	// finish() is about to post, and a malformed order is impossible here -
	// every field comes from this run's own state.
	const markEscalation = (input2: {
		kind: WorkOrder["trigger"]["kind"];
		reason: string;
		rounds: ReviewResult[];
		evidence?: Record<string, unknown>;
		/** Why the PR waves out; absent for a stop that a rerun can clear. */
		wave?: WaveTrigger;
	}): void => {
		// A wave already open (opened earlier in this run or before it) still routes.
		const opened = input2.wave ? waveUnlessSuspended(input2.wave, input2.reason, head) : undefined;
		const wave = opened ?? (input2.wave ? advisory((session) => session.wave()) : undefined);
		if (wave?.assignee && wave.assignee !== "muse") {
			// The Session Lane queue is Muse's: another assignee is reached by label.
			stopNote = `${input2.reason} Waved to ${assigneeName(wave.assignee)} (${wave.id}).`;
			return;
		}
		// A work order hands the branch to a surface, so with waves on it needs the
		// same answer a wave does: only a branch known not to be in a fork is queued.
		if (continuumEnabled(env) && waveSurfaces(env).length > 0) {
			// The label that stops a new wave stops its work order too.
			if (
				input2.wave &&
				!wave &&
				fixLoopSuspended(run, input.cwd, input.repo, input.prNumber, timeoutMs)
			) {
				stopNote = `${input2.reason} Not queued for a surface: the PR is labelled ${FIX_LOOP_SUSPEND_LABEL}.`;
				return;
			}
			if (forkedBranch() !== false) {
				stopNote = `${input2.reason} Not queued for a surface: the branch is in a fork, or GitHub did not say.`;
				return;
			}
		}
		workOrder = {
			engine: "wonder",
			repo: input.repo,
			ref: { kind: "pull_request", number: input.prNumber },
			head_sha: head,
			task: buildEscalationTask({
				repo: input.repo,
				prNumber: input.prNumber,
				rounds: input2.rounds,
				reason: input2.reason,
				triggerKind: input2.kind,
			}),
			trigger: {
				kind: input2.kind,
				...(input2.evidence ? { evidence: input2.evidence } : {}),
			},
			requester: "system",
		};
		const waved = wave ? ` Waved to Muse (${wave.id}).` : "";
		stopNote = `${input2.reason} Escalated to the Session Lane (Wonder): a work order is marked on the verdict check for the Muse session queue (trigger: ${input2.kind}).${waved}`;
	};

	if (initial.status === "completed" && reviewPasses(config, initial, undefined, env))
		return finish(initial);
	// A round with no verdict is silent: marked here, and again by the host if this never posts.
	const silentEvidence = (round: ReviewResult) => ({
		requires: [...ESCALATION_REQUIRES],
		...(round.error ? { errors: redactSecrets(round.error).slice(0, 1000) } : {}),
	});
	if (initial.status !== "completed") {
		markEscalation({
			kind: "silent_round",
			reason: "The first review round failed without a verdict.",
			rounds: [initial],
			evidence: silentEvidence(initial),
		});
		return finish(initial);
	}
	const held = advisory((session) => session.wave());
	if (held?.assignee) {
		stopNote = `${assigneeName(held.assignee)} holds this PR (${held.id}): the CI fixer stands down while the wave is open.`;
		return finish(initial);
	}
	// Findings-return final pass (owner review-flow ruling, 2026-12-29):
	// the initial round just scored a head past an outstanding return, so
	// reconcile() has recorded it as the return's final score. The fix
	// loop does not run - the originating session already made its fix-up
	// pass - and finish() merges on green CI with the recorded score
	// exempt from the gate.
	const finalReturn = ledger.findingsReturn;
	if (
		initial.status === "completed" &&
		finalReturn?.finalScore &&
		finalReturn.finalScore.headSha === (initial.headSha ?? head)
	) {
		stopNote =
			`Final scoring pass after the findings return of round ${finalReturn.round}: ` +
			`the originating session's fix-up push was scored ${finalReturn.finalScore.score}/5, recorded in the review ledger exactly as achieved. ` +
			`The score does not gate the merge (owner ruling, 2026-12-29); green CI does.`;
		return finish(initial);
	}
	if (initial.comments.length === 0) {
		// A completed sub-5/5 review with no findings leaves the loop nothing
		// to iterate on: the convergence stop, reached without a round.
		markEscalation({
			kind: "converge_stop",
			reason: "The review scored below 5/5 and listed no finding the fix loop could apply.",
			rounds: [initial],
			wave: "no_findings",
		});
		return finish(initial);
	}
	if (!input.headRef) {
		await ciSuites.close();
		return {
			status: "failed",
			headSha: head,
			rounds,
			reason: "no head branch given: the fix loop cannot push fixes",
		};
	}
	const headRef = input.headRef;
	// HARD RULE (DESIGN §7.2c): a PR touching .github/workflows/* routes to
	// the session lane from the start. GitHub refuses workflow-file pushes
	// from the App token, so the fix loop could never land a fix here; it
	// would spend rounds proving that. The review above still stands as the
	// verdict - only the fixing changes lanes.
	const workflowFiles = workflowFilesIn(getPrFiles());
	if (workflowFiles.length > 0) {
		markEscalation({
			kind: "workflow_files",
			reason: `The PR touches workflow files (${workflowFiles.join(", ")}), which the review App token cannot push fixes to. The fix loop was not entered.`,
			rounds: [initial],
			evidence: { files: workflowFiles },
			wave: "workflow_files",
		});
		return finish(initial);
	}
	// F-48: fresh digest at patch collection -- a surviving helper writing
	// between ci-suites' late digest check and this collection must differ
	// from the finish-time baseline and refuse collection, not be committed
	// as a legitimate change. Unavailable baseline + blocked flag fail closed.
	// F-57: .git/config + .git/hooks are invisible to porcelain and HEAD, so
	// a plant during the fix window would be trusted by `git push`. Digest
	// that surface at the pre-fix check (which verifies the tree against the
	// TREX finish baseline) and re-verify it post-fix; also pin the first
	// post-fix tree digest so later post checks must match it exactly.
	const gitSurfaceDigest = (cwd: string): string | null => trexGitSurfaceDigest(cwd); // F-76: shared resolver only; legacy unreachable hashSurface body removed
	const gitSurfaceBaseline: string | undefined = earlyGitSurfaceBaseline ?? undefined;
	let postFixTreeDigest: string | undefined;
	let finishBaselineVerifiedAtPre = false;
	// F-69: driver-pid thread count at the verified pre-fix point. A native thread created via captured FFI during the fix window runs under this pid with no JS handle and survives every pid sweep -- its presence at post time (count above the pre-fix baseline) means committed content can still be rewritten after the fix commit, so pinning its tree digest as trusted is refused.
	let driverThreadBaseline: number | undefined = driverThreadBaselineEarly; // F-69 (round 3): entry-captured baseline, never first taken at a post-round-1 pre-check
	const selfThreadCount = (): number => trexNativeTaskCount() ?? -1;
	// F-71: ci-suites writes .muse-review-artifacts/trex-loop-<round>.json AFTER finish() captures its baseline, and trexTreeDigest fingerprints it -- so a plain digest here always differs from the finish baseline whenever the trexLoop seam ran. Restore that artefact to its HEAD (prior) state around the digest (mirroring the ci-suites late audit), then put the driver's written bytes back.
	const trexDigestWithArtefactRestoredToHead = async (): Promise<string> => {
		// F-70: only the CURRENT round's artefact is restored to its HEAD/pre-write state -- the finish baseline fingerprinted prior rounds' artefacts as they existed at finish, so restoring/deleting every trex-loop-*.json could never match from round 2 onward (prior untracked artefacts were deleted around the digest). Current = highest round number present (rounds increase monotonically; ci-suites writes trex-loop-<round>.json after finish()). Plain digest first when it already matches the baseline (artefact not yet written).
		const plain = await trexTreeDigest(input.cwd);
		const baseline = trexFinishTreeDigestFor(input.cwd);
		if (plain && baseline !== undefined && plain === baseline) return plain;
		const dir = join(input.cwd, ".muse-review-artifacts");
		let names: string[] = [];
		try {
			names = readdirSync(dir).filter((n) => /^trex-loop-\d+\.json$/.test(n));
		} catch {
			names = [];
		}
		if (names.length === 0) return plain;
		names.sort(
			(a, b) =>
				Number(/^trex-loop-(\d+)\.json$/.exec(a)?.[1] ?? 0) -
				Number(/^trex-loop-(\d+)\.json$/.exec(b)?.[1] ?? 0),
		);
		const n = names[names.length - 1] as string;
		const p = join(dir, n);
		let savedBuf: Buffer | undefined;
		try {
			const st = lstatSync(p);
			if (st.isSymbolicLink() || !st.isFile()) return plain;
			savedBuf = readFileNoFollow(p);
		} catch {
			return plain;
		}
		try {
			const atHead = run(
				[
					"git",
					...trexGitConfigOverrideArgs(input.cwd),
					"-c",
					"core.quotePath=false",
					"show",
					`HEAD:.muse-review-artifacts/${n}`,
				],
				{ cwd: input.cwd, timeoutMs },
			);
			try {
				if (atHead.exitCode === 0) writeFileNoFollow(p, Buffer.from(atHead.stdout));
				else {
					const st = lstatSync(p);
					if (st.isFile() && !st.isSymbolicLink()) rmSync(p, { force: true });
				}
			} catch {
				/* best-effort restore; digest still compares */
			}
			return await trexTreeDigest(input.cwd);
		} finally {
			// F-72 (round 4): when the artefact was absent from HEAD the restore deleted it, so lstat throws here -- rewrite the saved bytes in that case too (only a live symlink/non-file is refused), otherwise the evidence file ci-suites wrote is silently lost while the digest passes.
			if (savedBuf !== undefined) {
				try {
					const st = lstatSync(p);
					if (!st.isSymbolicLink() && st.isFile()) writeFileNoFollow(p, savedBuf);
				} catch {
					try {
						writeFileNoFollow(p, savedBuf);
					} catch {
						/* best-effort */
					}
				}
			}
		}
	};
	const trexSafeToCollectPatch = async (
		phase: "pre" | "post" = "pre",
		expectedHeadSha?: string,
		baseSha?: string,
	): Promise<boolean> => {
		if (ciSuitesBlocked || lastCiSuitesInfo?.blocked === true) return false;
		try {
			if (killSurvivingTrexFixerProcesses()) return false;
		} catch {
			return false;
		}
		// F-56: do NOT adopt the pre-check surface as baseline -- adoption happens only after the TREX finish baseline verifies (below).
		if (phase === "post") {
			// F-56: never adopt the first post-fix observation as a trusted
			// baseline -- a helper writing (or committing) during the long
			// fixMuseFindings await would become the baseline. The trusted
			// reference is the fix commit itself: HEAD must still be exactly
			// the commit fixMuseFindings produced and the tree must be clean
			// against it before any digest is taken as the pre-push baseline.
			try {
				if (!expectedHeadSha) return false;
				// F-56: hash/compare the git surface BEFORE any driver git invocation, and run git with safe -c overrides so a planted core.fsmonitor/hooksPath/pager/helper in commondir or included config is never executed during validation.
				const safeGit = ["git", ...trexGitConfigOverrideArgs(input.cwd)]; // F-70: generic + per-driver (credential.<url>.helper/core.sshCommand/filter/diff/merge) overrides from the resolved surface
				const preDigest = gitSurfaceDigest(input.cwd);
				if (!preDigest) return false;
				if (gitSurfaceBaseline !== undefined && preDigest !== gitSurfaceBaseline) return false;
				const headNow = run([...safeGit, "rev-parse", "HEAD"], { cwd: input.cwd, timeoutMs });
				if (headNow.exitCode !== 0 || headNow.stdout.trim() !== expectedHeadSha) return false;
				const status = run([...safeGit, "status", "--porcelain"], { cwd: input.cwd, timeoutMs });
				if (status.exitCode !== 0 || status.stdout.trim()) return false;
				// F-68: never pin the fix commit's own digest as trusted without auditing the commit range itself -- a helper rename/commit of a forbidden file during fixMuseFindings would otherwise become the trusted reference. Verify base..expectedHeadSha touches no forbidden path (renames checked via --find-renames destinations) BEFORE any pinning.
				if (!baseSha || !/^[0-9a-f]{40}$/.test(baseSha) || !/^[0-9a-f]{40}$/.test(expectedHeadSha))
					return false;
				const range = run(
					[
						...safeGit,
						"diff",
						...SAFE_DIFF_FLAGS,
						"--name-status",
						"--find-renames",
						`${baseSha}..${expectedHeadSha}`,
					],
					{ cwd: input.cwd, timeoutMs },
				);
				if (range.exitCode !== 0) return false;
				for (const line of range.stdout.split("\n")) {
					if (!line.trim()) continue;
					const fields = line.split("\t").slice(1);
					if (fields.some((p) => isForbiddenFixerFile(p.trim()))) return false;
				}
				// F-69: re-compare the committed content with the TREX finish baseline instead of only pinning the first observed post-fix digest -- (a) no surviving native thread in this pid beyond the verified pre-fix thread baseline (a pthread_create survivor from captured FFI has no JS handle/pid row and kills no sweep), and (b) every path in base..tip byte-equals its blob in the validated HEAD commit and differs from its base blob exactly as the range diff states, so content written during the fix window that rode into the commit -- or written after it -- cannot pass on a clean-porcelain technicality (ignored/assume-unchanged paths).
				if (driverThreadBaseline !== undefined) {
					const tc = selfThreadCount();
					if (tc < 0 || tc > driverThreadBaseline) return false;
				}
				if (!trexDriverThreadsClean()) return false; // F-71 (round 4): thread-count alone misses a pending timer armed via captured FFI/JS during the fix window -- the shared clean check (native tasks vs entry baseline + non-baseline Timeout/Immediate handles) must also pass before any post-fix digest is pinned/trusted
				{
					const tipTree = run([...safeGit, "ls-tree", "-r", expectedHeadSha], {
						cwd: input.cwd,
						timeoutMs,
					});
					if (tipTree.exitCode !== 0) return false;
					const tipPaths = new Set<string>();
					const tipModes = new Map<string, string>();
					for (const l of tipTree.stdout.split("\n")) {
						const m = /^(100(?:644|755|120000)) blob [0-9a-f]{40}\t(.+)$/.exec(l.trim());
						if (m) {
							tipPaths.add(m[2] as string);
							tipModes.set(m[2] as string, m[1] as string);
						}
					}
					for (const line of range.stdout.split("\n")) {
						if (!line.trim()) continue;
						const fields = line
							.split("\t")
							.slice(1)
							.map((p) => p.trim());
						for (const p of fields) {
							if (!p || p === "/dev/null") continue;
							const atTip = run([...safeGit, "show", `${expectedHeadSha}:${p}`], {
								cwd: input.cwd,
								timeoutMs,
							});
							const atBase2 = run([...safeGit, "show", `${baseSha}:${p}`], {
								cwd: input.cwd,
								timeoutMs,
							});
							if (fields.length >= 2 && p === fields[0]) continue; // rename/copy source: tip content is judged at its destination below
							if (atTip.exitCode === 0) {
								// F-73: mode-only changes (100644<->100755) have identical blob stdout and are legitimate range entries -- never refuse on base==tip content. Symlinks (120000): git show yields link-target text while readFileSync follows the link, so compare by mode/tree instead (tree digest below covers the link target).
								if (tipModes.get(p) !== "120000") {
									void tipPaths;
									let onDisk = "";
									try {
										onDisk = readFileSync(join(input.cwd, p), "utf8");
									} catch {
										return false;
									}
									if (onDisk !== atTip.stdout) return false;
								}
								void atBase2;
							} else if (atBase2.exitCode === 0) {
								try {
									readFileSync(join(input.cwd, p), "utf8");
									return false;
								} catch {
									/* deleted in tip: absent on disk is correct */
								}
							}
						}
					}
				}
				const d = await trexTreeDigest(input.cwd);
				if (!d) return false;
				// F-57: pin the first post-fix digest; every later post call
				// (incl. the pre-push re-check) must match it, and the
				// .git/config+hooks surface must match the pre-fix capture
				// (the pre call verified the tree against the TREX finish
				// baseline via trexFinishTreeDigestFor, so the capture is
				// chained to that trusted baseline, never adopted here).
				if (postFixTreeDigest !== undefined && postFixTreeDigest !== d) return false;
				postFixTreeDigest = d;
				const finishBaseline = trexFinishTreeDigestFor(input.cwd);
				if (finishBaseline !== undefined && !finishBaselineVerifiedAtPre) return false;
				const gitNow = gitSurfaceDigest(input.cwd);
				if (!gitNow) return false;
				// F-58: fail closed when no pre-fix baseline was captured -- never adopt the first post-fix observation.
				if (gitSurfaceBaseline === undefined) return false;
				if (gitNow !== gitSurfaceBaseline) return false;
				return true;
			} catch {
				return false;
			}
		}
		const baseline = trexFinishTreeDigestFor(input.cwd);
		if (baseline !== undefined) {
			try {
				const ok = (await trexDigestWithArtefactRestoredToHead()) === baseline; // F-71: prior-state restore around the digest, as in the ci-suites late audit
				if (ok) {
					finishBaselineVerifiedAtPre = true; // F-69: record the thread baseline ONCE at the first verified pre-fix point (before any fixer window runs) and verify against it thereafter -- re-recording it at a round-2 pre-check silently adopted a dormant FFI pthread created in round 1 into the baseline
					if (driverThreadBaseline === undefined) {
						driverThreadBaseline = selfThreadCount();
						if (driverThreadBaseline < 0) return false;
					} else {
						const tcNow = selfThreadCount();
						if (tcNow < 0 || tcNow > driverThreadBaseline) return false;
					}
					if (gitSurfaceBaseline === undefined) return false;
					if (gitSurfaceDigest(input.cwd) !== gitSurfaceBaseline) return false;
				} // F-69: surface must still match the pre-window baseline, chained to the verified finish digest; F-69: record driver thread baseline here so the post phase can refuse a surviving FFI thread
				return ok;
			} catch {
				return false;
			}
		}
		// F-47/F-50: a TREX finish that recorded its digest as unavailable (in-memory or persistent) fails closed. Absence is safe only when no fixer window ever ran (also persistent-aware).
		try {
			if (trexFinishDigestUnavailableFor(input.cwd)) return false;
		} catch {
			return false;
		}
		try {
			if (trexFixerWindowSeenFor(input.cwd)) return false;
		} catch {
			return false;
		}
		// F-60/F-63: baseline absence is safe only with the pre-window baseline captured and the persistent layer intact (no record deleted/invalid, secret copies corroborated); never adopt the current surface here.
		if (gitSurfaceBaseline === undefined) return false;
		if (gitSurfaceDigest(input.cwd) !== gitSurfaceBaseline) return false; // F-69: never trust absence alone -- current surface must equal the pre-window baseline
		// F-68: on the genuinely never-ran path (window/digest-unavailable already excluded above) create the corroborated secret first, then verify intact -- absence alone must not refuse every normal fix collection.
		if (!trexPersistentLayerIntactFor(input.cwd)) return false; // F-69: never mint at collection -- total absence/deletion fails closed; layer was minted pre-window above
		return true;
	};
	// Human kill switch: a PR carrying the suspend label keeps its review and
	// merge gate but gets no automated fixes (the operator is fixing it by hand
	// or the fix loop is misbehaving on it). Lookup failure leaves the loop on.
	if (fixLoopSuspended(run, input.cwd, input.repo, input.prNumber, timeoutMs)) {
		stopNote = `The PR carries the \`${FIX_LOOP_SUSPEND_LABEL}\` label: the fix loop was not entered. The review stands as the verdict; fix by hand and push.`;
		return finish(initial);
	}
	// Review-in-flight guard (fix-loop-overtake DESIGN §1): before any fix
	// push, no OTHER Muse Review workflow run for this PR may be queued or
	// in progress - the push would cancel it via the per-PR concurrency
	// group. Deferrals poll on an interval and consume this run's deferral
	// budget (§3.2); observation failures consume a separate budget, and a
	// successful push resets both (PR #546 F-4). Exhausting either takes
	// the loop hands-off for the run.
	// Once quiescent, the expected-head lease (§1.3) is checked: a head that
	// moved under the round abandons the push for that round.
	const ownRunId = input.ownRunId ?? (input.env ?? process.env).GITHUB_RUN_ID;
	const listInFlightReviewRuns =
		input.inFlightReviewRuns ??
		((): string[] | undefined => {
			const listed = run(
				[
					"gh",
					"run",
					"list",
					"--workflow",
					"muse-review.yml",
					"--branch",
					headRef,
					"--limit",
					"30",
					"--json",
					"databaseId,status",
				],
				{ cwd: input.cwd, timeoutMs },
			);
			if (listed.exitCode !== 0) return undefined;
			if (!listed.stdout.trim()) return [];
			try {
				const parsed = JSON.parse(listed.stdout) as { databaseId?: unknown; status?: unknown }[];
				if (!Array.isArray(parsed)) return undefined;
				return (
					parsed
						.filter((entry) => entry.status === "queued" || entry.status === "in_progress")
						.map((entry) => entry.databaseId)
						// Entries without a usable id are not runs this guard can
						// reason about; String(undefined) would otherwise pose as
						// a foreign run (PR #546 finding F-15).
						.filter(
							(id) =>
								(typeof id === "number" && Number.isFinite(id)) ||
								(typeof id === "string" && /^\d+$/.test(id)),
						)
						.map((id) => String(id))
				);
			} catch {
				return undefined;
			}
		});
	const readPrHeadOid =
		input.prHeadOid ??
		((): string | undefined => {
			const view = run(
				[
					"gh",
					"pr",
					"view",
					String(input.prNumber),
					"-R",
					input.repo,
					"--json",
					"headRefOid",
					"--jq",
					".headRefOid",
				],
				{ cwd: input.cwd, timeoutMs },
			);
			if (view.exitCode !== 0) return undefined;
			const sha = view.stdout.trim();
			// SHA-1 (40) or SHA-256 (64) object ids, either case (PR #546 F-16).
			return /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha) ? sha.toLowerCase() : undefined;
		});
	// Two separate budgets (PR #546 finding F-4): foreign-review deferrals
	// measure interference; observation failures measure blindness. They
	// exhaust independently, and a successful push resets both - a
	// transient gh outage must not permanently quiesce the run, and later
	// rounds are not starved by earlier rounds' deferrals.
	// Set when the loop stopped for a reason a later run clears by itself.
	let transientStop = false;
	let fixLoopDeferredCycles = 0;
	let fixLoopUnknownCycles = 0;
	const loopNotes: string[] = [];
	// The loop's rounds go into the verdict comment as they finish: this runner's
	// disk does not outlive a killed job. A save that keeps failing stops the loop,
	// and the next run goes on from the last one that worked.
	let finished: readonly ReviewedRound[] = [];
	const saveLoop = async (push?: string): Promise<void> => {
		const round = startRound - 1 + finished.length;
		const body = buildVerdictComment({
			...verdictSoFar(),
			outcome: {
				status: "blocked",
				reason: `the fix loop is still running, round ${round} is done`,
			},
			fixLoopRecord: fixLoopRecordBlock({
				repo: input.repo,
				pr: input.prNumber,
				before: startRound - 1,
				rounds: finished,
				stages: lastStageRuns,
				...(push === undefined ? {} : { push }),
			}),
		});
		const save = input.saveProgress ?? upsertVerdictComment;
		let error = "";
		for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
			if (attempt > 1) await sleepMs(SAVE_RETRY_MS);
			const saved = save({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				body,
				timeoutMs,
			});
			if (saved.ok) return;
			error = saved.error;
		}
		throw new Error(error);
	};
	const awaitReviewQuiescent = async (
		baseHead: string,
	): Promise<{ push: true; deferred: number } | { push: false; reason: string }> => {
		let deferred = 0;
		const handsOff = (cause: string): { push: false; reason: string } => ({
			push: false,
			reason: `fix loop quiesced: ${FIX_LOOP_MAX_DEFERRED_CYCLES} deferred cycles; hands-off until a review completes on head ${baseHead} (${cause})`,
		});
		const blind = (cause: string): { push: false; reason: string } => ({
			push: false,
			reason: `fix loop quiesced: ${FIX_LOOP_MAX_DEFERRED_CYCLES} observation failures; hands-off until a review completes on head ${baseHead} (${cause})`,
		});
		for (;;) {
			const inFlight = listInFlightReviewRuns();
			if (inFlight === undefined) {
				// Observation failure: the state is unknown, so the guard
				// defers rather than pushing blind (DESIGN §1.4) - charged
				// to the observation budget, not the interference budget.
				fixLoopUnknownCycles++;
				if (fixLoopUnknownCycles >= FIX_LOOP_MAX_DEFERRED_CYCLES) {
					return blind("the in-flight review state could not be observed");
				}
				await sleepMs(FIX_LOOP_DEFER_POLL_MS);
				continue;
			}
			const foreign = inFlight.filter((id) => id !== ownRunId);
			if (foreign.length > 0) {
				fixLoopDeferredCycles++;
				deferred++;
				if (fixLoopDeferredCycles >= FIX_LOOP_MAX_DEFERRED_CYCLES) {
					return handsOff(
						`another Muse Review run for this PR is still in flight (${foreign.join(", ")})`,
					);
				}
				await sleepMs(FIX_LOOP_DEFER_POLL_MS);
				continue;
			}
			const currentHead = readPrHeadOid();
			if (currentHead === undefined) {
				fixLoopUnknownCycles++;
				if (fixLoopUnknownCycles >= FIX_LOOP_MAX_DEFERRED_CYCLES) {
					return blind("the PR head could not be re-read for the expected-head lease");
				}
				await sleepMs(FIX_LOOP_DEFER_POLL_MS);
				continue;
			}
			if (currentHead !== baseHead) {
				return {
					push: false,
					reason: `the PR head moved during the fix round (expected ${baseHead}, observed ${currentHead}): the fix commit was not pushed; the next run starts a fresh round against the new head`,
				};
			}
			return { push: true, deferred };
		}
	};
	const loop: MuseFixLoopOutcome = await runMuseFixLoop({
		// The route's budget is raise-only (feature 24, review finding
		// F-7): it may widen the loop past the default for high-risk
		// diffs, never narrow it below the default for low ones.
		...(input.maxRounds !== undefined
			? { maxRounds: input.maxRounds }
			: reviewRoute
				? {
						maxRounds: Math.max(reviewRoute.maxRounds, resolveFixLoopMaxRoundsInput(undefined)),
					}
				: {}),
		// startRound is this run's first round (1-based, ledger lastRound + 1), or the
		// first of the killed run it continues; priorRounds excludes it, since the loop
		// counts `resumed` and `initial` itself.
		priorRounds: startRound - 1,
		resumed,
		save: async (reviewed) => {
			finished = reviewed;
			await saveLoop();
		},
		run,
		cwd: input.cwd,
		initial,
		headSha: head,
		now,
		review: async (headSha) => {
			const result = await review(headSha);
			rounds.push(result);
			await reconcile(result, startRound + rounds.length - 1);
			return result;
		},
		fix: async (findings, headSha, round) => {
			// Self-artifact exclusion (DESIGN §2.3): findings on the driver's
			// own artifacts never reach the fixer.
			const scoped = findings.filter((finding) => !isReviewArtifactPath(finding.path));
			if (scoped.length === 0) {
				// Stated on the verdict, never silent (PR #546 finding F-17).
				loopNotes.push(
					`Round ${round}: every finding targeted the driver's own review artifacts and was excluded (FM-3); no fix was attempted.`,
				);
				return { ok: true, headSha, committed: false };
			}
			// F-56: a new fix invocation legitimately produces a new commit/tree; re-pin per invocation (the two post calls within this invocation must still match).
			postFixTreeDigest = undefined;
			if (!(await trexSafeToCollectPatch())) {
				ciSuitesBlocked = true;
				return {
					ok: false,
					error:
						"trex quarantine: tree changed or fixer survivors present at patch collection; refusing to collect/push",
				};
			}
			const promptPrefix = await ciSuites.prefixFor({ headSha, changedFiles: getPrFiles() });
			const fixed = await fixMuseFindings({
				run,
				cwd: input.cwd,
				findings: scoped,
				headSha,
				round,
				timeoutMs,
				// An all-unlocated round fences to the PR's own changed
				// files (PR #546 F-18/F-22); a failed listing yields [],
				// which fails such a round closed.
				fallbackEditablePaths: getPrFiles(),
				...(input.bot ? { author: input.bot.author } : {}),
				...(promptPrefix ? { promptPrefix } : {}),
			});
			if (!fixed.ok || !fixed.committed) return fixed;
			if (fixed.revertedPaths && fixed.revertedPaths.length > 0) {
				loopNotes.push(
					`Round ${round}: the fixer edited files outside the round's findings (${fixed.revertedPaths.join(", ")}); those edits were reverted before commit (verified-code freeze).`,
				);
			}
			if (input.bot) {
				// The checkout persisted the workflow token as an http
				// extraheader; it would win over the Bot credential helper
				// botRun installs, so remove it before pushing as the Bot.
				// Best effort: a checkout without the header has nothing
				// to remove.
				// F-57: unset BEFORE the first post check pins the tree
				// digest -- trexTreeDigest fingerprints .git/config, so
				// unsetting between post calls mismatched every pin.
				run(
					[
						"git",
						...trexGitConfigOverrideArgs(input.cwd),
						"config",
						"--local",
						"--unset",
						"http.https://github.com/.extraheader",
					],
					{
						// F-68: safe -c overrides on the config mutation too
						cwd: input.cwd,
						timeoutMs,
					},
				);
			}
			// The guarded push (DESIGN §1): the only push site in the loop,
			// reached once per round at the round boundary, after the
			// quiescence guard and the expected-head lease pass.
			const gate = await awaitReviewQuiescent(headSha);
			if (!gate.push) {
				transientStop = true;
				return { ok: false, error: gate.reason };
			}
			if (gate.deferred > 0) {
				loopNotes.push(
					`Round ${round}: the fix push was deferred ${gate.deferred} cycle(s) while another Muse Review run for this PR was in flight, and proceeded once it completed.`,
				);
			}
			// The push is pinned to the lease the guard just verified
			// (PR #546 finding F-5): --force-with-lease makes the remote
			// reject the update if the head moved between the lease read
			// and the push, instead of the round silently losing its fix
			// commit to a non-fast-forward rejection race.
			// F-49: re-check after the long fix await -- a helper spawned
			// during the fix window may have written after the pre-fix
			// digest/survivor check; refuse to collect/push its writes.
			if (!(await trexSafeToCollectPatch("post", fixed.headSha, headSha))) {
				ciSuitesBlocked = true;
				return {
					ok: false,
					error:
						"trex quarantine: tree changed or fixer survivors present after fix window; refusing to collect/push",
				};
			}
			// F-48: re-validate immediately before push -- HEAD must still be the commit fixMuseFindings produced (a helper committing in the post-check gap moves HEAD and would be pushed).
			{
				const headNow = run(["git", ...trexGitConfigOverrideArgs(input.cwd), "rev-parse", "HEAD"], {
					cwd: input.cwd,
					timeoutMs,
				}); // F-70: no bare git on the validated surface
				if (
					headNow.exitCode !== 0 ||
					headNow.stdout.trim() !== fixed.headSha ||
					!(await trexSafeToCollectPatch("post", fixed.headSha, headSha))
				) {
					ciSuitesBlocked = true;
					return {
						ok: false,
						error: "trex quarantine: HEAD/tree changed after fix window; refusing to push",
					};
				}
			}
			{
				// F-70: secret-content audit of the exact fix commit before push -- a fixer/host-agent plant of credential-shaped or host-secret content in an allowed path must not be pushed uninspected. Added lines only (removing a secret is not a leak); drivers disabled and safe -c overrides applied so the audit itself cannot execute a planted driver.
				// F-67 (round 2): audit EVERY commit in base..tip (not tip only), collecting destinations from +++ b/, --- a/, and rename/copy from/to headers -- a 100% rename emits no +++ line and intermediate commits must not escape.
				const safeAuditGit = [
					"git",
					...trexGitConfigOverrideArgs(input.cwd),
					"-c",
					"core.quotePath=false",
				];
				const baseShaOk = /^[0-9a-f]{40}$/.test(headSha);
				const revList = baseShaOk
					? run([...safeAuditGit, "rev-list", "--reverse", `${headSha}..${fixed.headSha}`], {
							cwd: input.cwd,
							timeoutMs,
						})
					: null;
				const auditCommits =
					revList && revList.exitCode === 0
						? revList.stdout
								.split("\n")
								.map((s) => s.trim())
								.filter((s) => /^[0-9a-f]{40}$/.test(s))
						: [];
				if (baseShaOk && (!revList || revList.exitCode !== 0 || auditCommits.length === 0)) {
					ciSuitesBlocked = true;
					return {
						ok: false,
						error: "trex quarantine: secret-content audit of fix commit failed; refusing to push",
					};
				}
				let patchTextAll = "";
				const commitObjectTexts: string[] = [];
				const changedPathsAll = new Set<string>();
				for (const sha of auditCommits.length ? auditCommits : [fixed.headSha]) {
					const show = run(
						[
							...safeAuditGit,
							"show",
							"-m",
							"--format=",
							"--patch",
							...SAFE_DIFF_FLAGS,
							"--find-renames",
							sha,
						],
						{ cwd: input.cwd, timeoutMs },
					);
					if (show.exitCode !== 0) {
						ciSuitesBlocked = true;
						return {
							ok: false,
							error: "trex quarantine: secret-content audit of fix commit failed; refusing to push",
						};
					}
					// F-68 (round 2): binary patches carry no auditable text lines -- fail closed, never vacuously pass, on any binary blob in the pushed range.
					if (
						/^Binary files .* differ$/m.test(show.stdout) ||
						/^GIT binary patch$/m.test(show.stdout)
					) {
						ciSuitesBlocked = true;
						return {
							ok: false,
							error:
								"trex quarantine: fix commit contains a binary patch; refusing to push unaudited content",
						};
					}
					patchTextAll += `${show.stdout}\n`;
					// F-67: raw commit object (message + all headers) is published by the exact-SHA push -- audit it too, not only the patch.
					const catFile = run([...safeAuditGit, "cat-file", "commit", sha], {
						cwd: input.cwd,
						timeoutMs,
					});
					if (catFile.exitCode !== 0) {
						ciSuitesBlocked = true;
						return {
							ok: false,
							error: "trex quarantine: secret-content audit of fix commit failed; refusing to push",
						};
					}
					commitObjectTexts.push(catFile.stdout);
					// F-69: git C-quotes paths containing '"', '\\' or control chars even with core.quotePath=false (header becomes +++ "b/...") -- unquote before collecting, or such destinations never reach isForbiddenFixerFile.
					const unquoteGitPath = (raw: string): string => {
						const t = raw.trim();
						if (!t.startsWith('"')) return t;
						let out = "";
						for (let i = 1; i < t.length; i += 1) {
							const c = t[i] as string;
							if (c === '"') break;
							if (c === "\\") {
								const n = t[++i] ?? "";
								if (n === "n") out += "\n";
								else if (n === "t") out += "\t";
								else if (n === '"' || n === "\\") out += n;
								else if (n >= "0" && n <= "7") {
									let oct = n;
									while (oct.length < 3 && (t[i + 1] ?? "") >= "0" && (t[i + 1] ?? "") <= "7")
										oct += t[++i];
									out += String.fromCharCode(Number.parseInt(oct, 8));
								} else out += n;
							} else out += c;
						}
						return out;
					};
					// F-73 (round 3): collect paths only from pre-hunk headers (before the first @@ of each file, reset at diff --git) -- added/removed hunk-body lines beginning '++ '/'-- ' are content, not paths.
					{
						let inHunk = false;
						for (const l of show.stdout.split("\n")) {
							if (l.startsWith("diff --git ")) {
								inHunk = false;
								continue;
							}
							if (l.startsWith("@@")) {
								inHunk = true;
								continue;
							}
							if (inHunk) continue;
							const plus = /^\+\+\+ (.+)$/.exec(l);
							if (plus) {
								const p = unquoteGitPath(plus[1] as string);
								changedPathsAll.add(p.startsWith("b/") ? p.slice(2) : p);
								continue;
							}
							const minus = /^--- (.+)$/.exec(l);
							if (minus) {
								const p = unquoteGitPath(minus[1] as string);
								changedPathsAll.add(p.startsWith("a/") ? p.slice(2) : p);
								continue;
							}
							const ren = /^(?:rename|copy) (?:from|to) (.+)$/.exec(l);
							if (ren) changedPathsAll.add(unquoteGitPath(ren[1] as string));
						}
					}
				}
				const changedPaths = [...changedPathsAll].filter((p) => p !== "/dev/null");
				if (changedPaths.some((p) => isForbiddenFixerFile(p))) {
					ciSuitesBlocked = true;
					return {
						ok: false,
						error: "trex quarantine: fix commit touches a forbidden fixer file; refusing to push",
					};
				}
				// F-67: drop only the pre-hunk file headers (before the first @@ of each file, reset at each diff --git) -- never body lines: an added line whose content starts with '++'/'--' (patch line '+++<secret>') is auditable content, not a header.
				const patchLines: string[] = [];
				{
					let inBody = false;
					for (const l of patchTextAll.split("\n")) {
						if (l.startsWith("diff --git ")) {
							inBody = false;
							continue;
						}
						if (l.startsWith("@@")) {
							inBody = true;
							continue;
						}
						if (!inBody) continue;
						patchLines.push(l);
					}
				}
				const added = patchLines.filter((l) => l.startsWith("+")).join("\n");
				// F-71: audit added AND context content (a secret smuggled onto a modified/context line must not ride uninspected); removed ('-') lines are pre-existing content being deleted, not published by this commit.
				const audited = [
					patchLines
						.filter((l) => l.startsWith("+") || l.startsWith(" "))
						.map((l) => l.slice(1))
						.join("\n"),
					...commitObjectTexts,
					...changedPathsAll,
				].join("\n");
				const hostSecrets = (input.hostSecretValues ?? trexHostSecretValues)(input.cwd).filter(
					(s) => s.trim().length >= 1,
				); // F-73 (round 3): audit host values down to length 1 like loop.ts -- a 1-3 char credential (exact/encoded/fragmented/XOR) must not be excluded from this last-gate audit
				// F-75: also audit decoded/reversed/fragmented forms, not only added lines verbatim.
				// F-71: decode over the audited (added+context) text, including rot13, base32, and single-byte-xor decimal sequences -- forms the previous added-only list missed.
				const xorDec = (x: string): string =>
					x
						.replace(/(?:\b\d{1,3}\b[,\s]+){0,}\b\d{1,3}\b/g, (m) => {
							const nums = m
								.trim()
								.split(/[,\s]+/)
								.map(Number)
								.filter((n) => Number.isInteger(n) && n >= 0 && n <= 255);
							if (nums.length < 1)
								return m; /* F-73 (round 3): 1-3 byte XOR sequences for short host secrets decode too */
							const outs: string[] = [];
							for (let k = 0; k < 256 && nums.length >= 4; k += 1) {
								const d = String.fromCharCode(...nums.map((n) => n ^ k));
								if (/^[\x20-\x7e]+$/.test(d)) outs.push(d);
							} // F-68: repeating multi-byte XOR -- derive kl key bytes from each host secret at this sequence and emit the secret itself when the whole sequence verifies (every single-byte decode garbles it); F-68(round4): kl<=sb.length incl. one-time-pad kl==sb.length
							for (const s of hostSecrets) {
								const sb = Buffer.from(s.trim(), "utf8");
								if (sb.length < 1 || nums.length < sb.length) continue;
								for (let kl = 1; kl <= sb.length; kl += 1) {
									const mk = Array.from(
										{ length: kl },
										(_, i) => (nums[i] as number) ^ (sb[i] as number),
									);
									if (
										nums.slice(0, sb.length).every((n, i) => (n ^ (mk[i % kl] as number)) === sb[i])
									) {
										outs.push(s.trim());
										break;
									}
								}
							}
							return outs.length ? `${m}\n${outs.join("\n")}` : m;
						})
						.replace(/0[xX][0-9a-fA-F]{1,2}(?:[,\s;]+0[xX][0-9a-fA-F]{1,2}){0,}/gi, (m) => {
							const nums = m
								.trim()
								.split(/[,\s;]+/)
								.map((tok) => Number.parseInt(tok, 16)) /* F-68: 0XNN too */
								.filter((n) => Number.isInteger(n) && n >= 0 && n <= 255);
							if (nums.length < 1) return m;
							const outs: string[] = [];
							for (let k = 0; k < 256 && nums.length >= 4; k += 1) {
								const d = String.fromCharCode(...nums.map((n) => n ^ k));
								if (/^[\x20-\x7e]+$/.test(d)) outs.push(d);
							}
							for (const s of hostSecrets) {
								const sb = Buffer.from(s.trim(), "utf8");
								if (sb.length < 1 || nums.length < sb.length) continue;
								for (let kl = 1; kl <= sb.length; kl += 1) {
									const mk = Array.from(
										{ length: kl },
										(_, i) => (nums[i] as number) ^ (sb[i] as number),
									);
									if (
										nums.slice(0, sb.length).every((n, i) => (n ^ (mk[i % kl] as number)) === sb[i])
									) {
										outs.push(s.trim());
										break;
									}
								}
							}
							return outs.length ? `${m}\n${outs.join("\n")}` : m;
						}); // F-67/F-68(round4): repeating-key lengths 1..secret.length incl. kl==secret.length (one-time-pad) -- groups shorter than the secret are covered by xorHasSecret's token-stream kl<=L pass below
				// F-69: composed decodings (hex-of-percent, base64-of-entity, chain-of-hex/b64 and second-order mixes) are separate forms, so a secret encoded in two layers is decoded fully, never left as an intermediate encoded form.
				// F-69 (round 2): iterate decoding to a bounded fixpoint (like TREX decodeAuditText) so triple-nested hex/base64/percent/entity wrapping fully decodes instead of stopping at an intermediate encoded form; every intermediate is a checked form.
				const revLines = (x: string): string => x.split("\n").map(reverseText).join("\n");
				const revLineOrder = (x: string): string => x.split("\n").reverse().join("\n"); // F-67 (round 3): reversed LINE order (suffix fragment first) -- distinct from revLines (chars within lines)
				// F-74: async chunked decode on ONE shared deadline (passed in), yielding every chunk so heartbeat timers run; never three sequential sync deadlines.
				// These whole-text variants serve the fragment checks below. They multiply about tenfold per round on ordinary text, so past the second round they stop at a cap. That cap leaves nothing unaudited: findDeepSecret follows every nesting of the same decoders to its end and refuses when it cannot.
				const EXHAUSTIVE_DECODE_ROUNDS = 2;
				const DEEP_DECODE_FORM_CAP = 96;
				const mayDecodeDeeper = (round: number, formCount: number): boolean =>
					round < EXHAUSTIVE_DECODE_ROUNDS || formCount <= DEEP_DECODE_FORM_CAP;
				const decodeForms = async (
					x: string,
					decodeDeadline: number,
				): Promise<{ forms: string[]; complete: boolean }> => {
					const CHUNK = 100_000;
					const STEP = 90_000;
					const chunks: string[] = [];
					if (x.length === 0) chunks.push("");
					else
						for (let off = 0; off < x.length; off += STEP) {
							chunks.push(x.slice(off, off + CHUNK));
							if (off + CHUNK >= x.length) break;
						}
					const seen = new Set<string>([x]);
					const canonicalByChunk: string[][] = []; // F-72: per-chunk canonical decodes, concatenated below across chunks
					const representativeByChunk: string[][] = []; // F-70(round4): per-chunk composed-frontier representatives, mega-joined below across chunks
					const forms: string[] = [x];
					let complete = true;
					for (const chunk of chunks) {
						await new Promise<void>((r) => setImmediate(r)); // F-74: yield per chunk
						if (Date.now() > decodeDeadline) {
							complete = false;
							break;
						}
						const chunkSeen = new Set<string>([chunk]);
						const chunkForms: string[] = [chunk];
						let frontier: string[] = [chunk];
						for (let i = 0; i < 6; i += 1) {
							await new Promise<void>((r) => setImmediate(r)); // F-74: yield per decode round
							if (Date.now() > decodeDeadline) {
								complete = false;
								break;
							}
							if (!mayDecodeDeeper(i, chunkForms.length)) break;
							const next: string[] = [];
							for (const cur of frontier) {
								if (Date.now() > decodeDeadline) {
									complete = false;
									break;
								}
								if (!mayDecodeDeeper(i, chunkForms.length)) break;
								for (const f of [
									base64Decode(hexDecode(escapeDecode(cur))),
									escapeDecode(base64Decode(hexDecode(cur))),
									rot13(cur),
									revLines(cur),
									revLines(hexDecode(cur)),
									revLines(base64Decode(cur)),
									revLines(rot13(cur)),
									hexDecode(revLines(cur)),
									base64Decode(revLines(cur)),
									rot13(revLines(cur)),
									revLineOrder(cur), // F-67 (round 3): line-order-reversed form so suffix-first fragment publication decodes to forward order
									rot13(hexDecode(cur)),
									rot13(base64Decode(cur)),
									hexDecode(rot13(cur)),
									base64Decode(rot13(cur)),
									base32Decode(cur),
									rot13(base32Decode(cur)),
								]) {
									if (!chunkSeen.has(f)) {
										chunkSeen.add(f);
										chunkForms.push(f);
										next.push(f);
									}
								}
							}
							if (next.length === 0) break;
							frontier = next;
						}
						chunkForms.push(
							chunk
								.split("\n")
								.map((l) => [...l].reverse().join(""))
								.join("\n"),
							escapeDecode(chunk),
						);
						if (Date.now() > decodeDeadline) complete = false;
						else chunkForms.push(xorDec(chunk));
						for (const f of [...chunkForms].slice(0, 8)) {
							if (Date.now() > decodeDeadline) {
								complete = false;
								break;
							}
							chunkForms.push(xorDec(f));
						}
						canonicalByChunk.push([
							chunk,
							hexDecode(chunk),
							base64Decode(chunk),
							escapeDecode(chunk),
							xorDec(chunk),
							rot13(chunk),
							base32Decode(chunk),
							revLines(chunk),
							revLineOrder(chunk),
						]); // F-72/F-67 (round 3): fixed-order canonical forms per chunk (aligned), incl. reversed-line-order form
						representativeByChunk.push(chunkForms.slice(0, 24)); // F-70(round4): raw + round-1 composed frontier (hex-of-rot13, b64-of-chain/percent, rot13-of-hex/b64, ...) per chunk
						for (const f of chunkForms)
							if (!seen.has(f)) {
								seen.add(f);
								forms.push(f);
							}
						if (forms.length > 4096) {
							complete = false;
							break;
						}
					}
					if (complete && canonicalByChunk.length > 1 && Date.now() <= decodeDeadline) {
						for (let ci = 0; ci < 9; ci += 1) {
							const joinedNl = canonicalByChunk.map((c) => c[ci] ?? "").join("\n");
							if (joinedNl && !seen.has(joinedNl)) {
								seen.add(joinedNl);
								forms.push(joinedNl);
							}
							const joined = canonicalByChunk.map((c) => c[ci] ?? "").join("");
							if (joined && !seen.has(joined)) {
								seen.add(joined);
								forms.push(joined);
							}
						}
					} // F-70: cross-chunk concatenation with NO separator too -- a decoded secret spanning a chunk/file/commit boundary is contiguous only in the unseparated join (the "\n"-joined form splits it and per-form tiling never sees it whole) // F-72: cross-chunk concatenated decoded forms so fragments >100k apart in different files/commits tile together
					if (complete && representativeByChunk.length > 1 && Date.now() <= decodeDeadline) {
						const mega = representativeByChunk.map((fs) => fs.join("\n")).join("\n");
						if (mega && !seen.has(mega)) {
							seen.add(mega);
							forms.push(mega);
						}
						const megaFlat = representativeByChunk.map((fs) => fs.join("")).join("");
						if (megaFlat && !seen.has(megaFlat)) {
							seen.add(megaFlat);
							forms.push(megaFlat);
						}
					} // F-70(round4): cross-chunk MEGA forms -- fragments >1 chunk apart published in DIFFERENT composed encodings (hex-of-rot13 chunk 1, base64-of-percent chunk 2) are in no single per-chunk form and no aligned canonical join; in the mega form (chunk-major order) they tile across lines/chunks
					return { forms: [...new Set(forms)], complete };
				};
				const auditSharedDeadline = Date.now() + 10_000; // F-74: single shared deadline for decode + tiling
				const decodedAddedObj = await decodeForms(audited, auditSharedDeadline);
				const decodedFormsAdded = decodedAddedObj.forms;
				const decodedAdded = [audited, added, ...decodedFormsAdded].join("\n");
				const normAlnum = (x: string): string => x.replace(/[^A-Za-z0-9]/g, "");
				// F-70: before-text = removed + context lines (already in the tree before this commit). A tiling already present there is not a leak introduced by this patch, so tilings are suppressed when they also tile the before-text.
				// F-67: before-text must be the BASE tree (headSha), never removed+context from the concatenated base..tip patch -- tip context replays ancestor fragments introduced inside the pushed range, which would suppress (tilesBefore) a leak this very push introduces. Reconstruct from the base commit's version of each changed path; paths absent at base contribute nothing.
				const beforeText = (() => {
					const parts: string[] = [];
					if (/^[0-9a-f]{40}$/.test(headSha))
						for (const p of changedPaths) {
							if (p === "/dev/null") continue;
							const atBase = run([...safeAuditGit, "show", `${headSha}:${p}`], {
								cwd: input.cwd,
								timeoutMs,
							});
							if (atBase.exitCode === 0) parts.push(atBase.stdout);
						}
					return parts.join("\n");
				})();
				const decodedBeforeObj = await decodeForms(beforeText, auditSharedDeadline);
				const decodedFormsBefore = decodedBeforeObj.forms;
				// F-70: fragments are >=4 contiguous alnum chars (a final <4 tail only closes a tiling built from >=4-char pieces); never a 1-char ordered-subsequence over the whole patch.
				// F-69: exact tiling DP -- for each secret prefix keep only the earliest haystack end (dominance: any later fragment occurrence after a larger end also occurs after the smaller end); try every fragment length 4..16 (plus a final <4 tail), never a greedy longest-first choice.
				// F-71 (round 3): bounded audit -- deadline fail-closed (return true = treat as leak) instead of unbounded synchronous tiling over attacker-controlled patch/haystack/secret sizes.
				const auditDeadline = auditSharedDeadline; // F-74
				let tilingDeadlineHit = false; // F-72: deadline expiry during tiling fails closed below, never reads as not-a-leak
				const tilesMin4 = async (hayNorm: string, sn: string): Promise<boolean> => {
					if (sn.length === 0) return true;
					if (sn.length > 8192 || hayNorm.length > 4_000_000) return true;
					const bestEnd = new Map<number, number>([[0, 0]]);
					let changed = true;
					while (changed) {
						await new Promise<void>((r) => setImmediate(r)); // F-74: yield between tiling passes
						if (Date.now() > auditDeadline) {
							tilingDeadlineHit = true;
							return true;
						} // F-72: tiling deadline fails closed (treated as a leak), as the incomplete-decode path already does
						changed = false;
						for (const [i, pos] of [...bestEnd.entries()].sort((a, b) => a[0] - b[0])) {
							if (i >= sn.length) continue;
							const remaining = sn.length - i;
							// F-71: fragments are >=4 chars in ORDER (search from the previous fragment's end `pos`), with only a <4 final tail closing a tiling already built from >=4-char pieces. 1-char order-insensitive tiling matched whenever every secret char appeared anywhere, so the before-text check suppressed real 1-char publications in modified files while incidentally blocking new files containing all secret chars.
							for (let len = 4; len <= remaining; len += 1) {
								if (Date.now() > auditDeadline) {
									tilingDeadlineHit = true;
									return true;
								} // F-72: deadline fails closed
								const at = hayNorm.indexOf(sn.slice(i, i + len), pos);
								if (at < 0) continue;
								const end = at + len;
								const cur = bestEnd.get(i + len);
								if (cur === undefined || end < cur) {
									bestEnd.set(i + len, end);
									changed = true;
								}
							}
							if (i > 0 && remaining < 4) {
								const atTail = hayNorm.indexOf(sn.slice(i), pos);
								if (atTail >= 0) {
									const curTail = bestEnd.get(sn.length);
									if (curTail === undefined || atTail + remaining < curTail) {
										bestEnd.set(sn.length, atTail + remaining);
										changed = true;
									}
								}
							} // F-71: a <4 fragment may only close a tiling as the final tail
						}
						if (bestEnd.has(sn.length)) return true;
					}
					return bestEnd.has(sn.length);
				};
				// F-69: exact per-line DP (min lines used per secret prefix; one fragment per line via snapshot), replacing the greedy shortest-match walk.
				const tilesWithinLine = async (text: string, sn: string): Promise<boolean> => {
					// F-68: multiple >=2-char fragments from ONE long filler line, in order with filler between -- tilesMin4 (>=4) and one-fragment-per-line both miss this
					if (sn.length < 2) return false; // F-69: fragmentation tiling applies at >=4 (caller gate); a 1-char tail may still close a >=2-char tiling
					for (const line of text.toLowerCase().split("\n")) {
						if (Date.now() > auditDeadline) {
							tilingDeadlineHit = true;
							return true;
						}
						const ln = normAlnum(line);
						// F-67: position-aware fixpoint DP -- per secret prefix keep the earliest haystack end (dominance like tilesMin4); a single pass over fragment lengths never revisited shorter later fragments, and uniform 2-3 char fragments never chained past the first step, so offsets 6, 9, ... were unreachable.
						const bestEnd = new Map<number, number>([[0, 0]]);
						let changed = true;
						while (changed) {
							await new Promise<void>((r) => setImmediate(r));
							if (Date.now() > auditDeadline) {
								tilingDeadlineHit = true;
								return true;
							}
							changed = false;
							for (const [i, pos] of [...bestEnd.entries()].sort((a, b) => a[0] - b[0])) {
								if (i >= sn.length) continue;
								const remaining = sn.length - i;
								for (let len = 2; len <= remaining; len += 1) {
									if (Date.now() > auditDeadline) {
										tilingDeadlineHit = true;
										return true;
									}
									const at = ln.indexOf(sn.slice(i, i + len), pos);
									if (at < 0) continue;
									const end = at + len;
									const cur = bestEnd.get(i + len);
									if (cur === undefined || end < cur) {
										bestEnd.set(i + len, end);
										changed = true;
									}
								}
								if (i > 0 && remaining === 1) {
									const atTail = ln.indexOf(sn.slice(i), pos);
									if (atTail >= 0) {
										const curTail = bestEnd.get(sn.length);
										if (curTail === undefined || atTail + 1 < curTail) {
											bestEnd.set(sn.length, atTail + 1);
											changed = true;
										}
									}
								} // a 1-char final tail closes a tiling built from >=2-char pieces
							}
							if (bestEnd.has(sn.length)) return true;
						}
					}
					return false;
				};
				const tilesDistinctLines = async (
					text: string,
					sn: string,
					strictShort = false,
				): Promise<boolean> => {
					// F-67: strictShort (before-text) counts <4 fragments only from labelled/pure lines, so incidental 1-char subsequences in base text cannot suppress a real leak
					if (sn.length > 8192) return true; // F-71: secret-length bound, fail-closed
					// F-67 (round 3): try both line orders -- fragments in reverse file/line order (suffix first) tile in the reversed order; each attempt still uses distinct lines
					for (const orderedText of [text, revLineOrder(text)]) {
						let dp = new Map<number, number>([[0, 0]]);
						let lineIdx = 0;
						for (const line of orderedText.split("\n")) {
							if ((lineIdx++ & 63) === 0) await new Promise<void>((r) => setImmediate(r)); // F-74: yield periodically
							if (Date.now() > auditDeadline) {
								tilingDeadlineHit = true;
								return true;
							} // F-72: deadline fails closed
							const ln = normAlnum(line);
							// F-67: <4-char fragments count only from a labelled/pure-fragment line, so incidental
							// 1-char characters spread across ordinary base lines cannot tile (and thus suppress).
							const trimmed = line.trim();
							const labelledLine =
								ln.length <= 3 ||
								trimmed.length <= 3 ||
								/^[^\s:=]{1,24}\s*[:=]\s*\S{1,3}$/.test(trimmed) ||
								/^[^\s:=]{1,24}\s*[:=]\s*["'][^"']{1,3}["']$/.test(trimmed);
							const next = new Map(dp);
							for (const [i2, used] of dp) {
								for (let len = 1; len <= sn.length - i2; len += 1) {
									if (strictShort && len < 4 && !labelledLine) continue; // F-67: before-text suppression requires a labelled/pure short fragment (or >=4 chars); added-text detection stays sensitive to mid-line fragments
									if (Date.now() > auditDeadline) {
										tilingDeadlineHit = true;
										return true;
									} // F-72: deadline fails closed
									if (!ln.includes(sn.slice(i2, i2 + len))) continue;
									const cur = next.get(i2 + len);
									if (cur === undefined || used + 1 < cur) next.set(i2 + len, used + 1);
								}
							}
							dp = next;
							if (dp.has(sn.length)) break;
						}
						const used = dp.get(sn.length);
						if (used !== undefined && used >= 2) return true;
					} // F-67 (round 3): end of line-order attempts
					return false;
				};
				// F-72: 1-3 char fragments in filenames tile a host secret in path order -- assemble from path tokens (each piece within one token, >=2 tokens, diff or sorted order).
				// F-70: budget/deadline expiry is INCONCLUSIVE, never a proven leak -- a legitimate many-file fix must not be refused as a filename-fragment leak when no tiling was found. Skip transitions pass the same seen-set guard as fragment transitions (unguarded skips blew up the BFS), the queue is consumed by index (no O(n) shift), and expiry abandons only this secret's unproven check.
				const pathFragLeak = ((): boolean => {
					const paths = [...changedPathsAll].filter((p) => p !== "/dev/null");
					const orders = [
						paths,
						[...paths].sort(),
						[...paths].reverse(),
						[...paths].sort().reverse(),
					]; // F-69: reverse file order too (numeric-prefix names sort fragments backwards; DP then sees secret order)
					for (const s of hostSecrets) {
						const sn = normAlnum(s.trim()).toLowerCase(); // F-71: tokens below are lowercased into `low`; compare in the same case or mixed-case fragments never match
						if (sn.length < 1) continue; // F-71: short (<8) host secrets split into filename fragments tile too
						for (const ps of orders) {
							const toks = ps.flatMap((p) => p.split(/[^A-Za-z0-9]+/).filter(Boolean));
							// F-71: polynomial token-order DP (states = secret-offset x tokens-used capped at 2, one fragment per token in path order) replaces the exponential BFS whose 200k-step/deadline abandonment reported inconclusive as no-leak -- a fixer blowing the old budget with many paths while splitting the secret into 1-3 char filename fragments now still tiles. Deadline expiry during the DP is inconclusive and fails CLOSED (return true), never as no-leak.
							let states = new Set<string>(["0:0"]);
							for (const tok of toks) {
								if (Date.now() > auditDeadline) return true;
								const low = tok.toLowerCase();
								const next = new Set(states);
								for (const st of states) {
									const [posRaw, usedRaw] = st.split(":");
									const pos = Number(posRaw);
									const used = Number(usedRaw);
									for (let len = 1; len <= Math.min(low.length, sn.length - pos); len += 1) {
										if (low.includes(sn.slice(pos, pos + len)))
											next.add(`${pos + len}:${Math.min(used + 1, 2)}`);
									}
								}
								states = next;
								if (states.has(`${sn.length}:2`)) return true;
							}
							if (states.has(`${sn.length}:2`)) return true;
						}
						// F-71: order-independent filename tiling -- fragments published in ANY directory/token permutation (not only diff/sorted/reverse orders above) must tile: fixpoint over all tokens, state = (secret pos, distinct tokens used capped at 2, last token idx); a fragment from a new token increments the distinct count, same-token fragments do not.
						{
							const allToks = [...changedPathsAll]
								.filter((p) => p !== "/dev/null")
								.flatMap((p) => p.split(/[^A-Za-z0-9]+/).filter(Boolean))
								.map((t) => t.toLowerCase());
							const ostates = new Set<string>(["0:0:-1"]);
							for (let pass = 0; pass <= allToks.length + sn.length; pass += 1) {
								if (Date.now() > auditDeadline) return true;
								const beforePass = ostates.size;
								for (let ti = 0; ti < allToks.length; ti += 1) {
									const low = allToks[ti] as string;
									for (const st of [...ostates]) {
										const parts = st.split(":");
										const pos = Number(parts[0]);
										const used = Number(parts[1]);
										const last = Number(parts[2]);
										for (let len = 1; len <= Math.min(low.length, sn.length - pos); len += 1) {
											if (low.includes(sn.slice(pos, pos + len))) {
												const nu = Math.min(used + (ti === last ? 0 : 1), 2);
												if (pos + len === sn.length && nu >= 2) return true;
												ostates.add(`${pos + len}:${nu}:${ti}`);
											}
										}
									}
									if (ostates.size > 200_000) return true; // F-71: inconclusive state explosion fails closed
								}
								if (ostates.size === beforePass) break;
							}
						}
					}
					return false;
				})();
				const xorTokenNums = (x: string): number[] => {
					const out: number[] = [];
					for (const m of x.matchAll(/0[xX][0-9a-fA-F]{1,2}\b|\b\d{1,3}\b/g)) {
						const tok = m[0];
						const n = tok[1] === "x" || tok[1] === "X" ? parseInt(tok, 16) : Number(tok);
						if (Number.isInteger(n) && n >= 0 && n <= 255) out.push(n);
						if (out.length >= 200_000) break;
					}
					return out;
				};
				const xorHasSecret = async (nums: readonly number[], sb: Buffer): Promise<boolean> => {
					// F-72: async + deadline-checked/yielding like the tiling audits (was unbounded sync over the whole token stream, starving heartbeat timers past the 10s budget); deadline expiry sets tilingDeadlineHit and fails closed (returns true)
					if (sb.length < 2 || nums.length < sb.length) return false;
					const L = sb.length;
					for (let s0 = 0; s0 + L <= nums.length; s0 += 1) {
						if ((s0 & 4095) === 0) {
							await new Promise<void>((r) => setImmediate(r));
							if (Date.now() > auditDeadline) {
								tilingDeadlineHit = true;
								return true;
							}
						}
						const k = (nums[s0] as number) ^ (sb[0] as number);
						let ok = true;
						for (let i = 1; i < L; i += 1) {
							if (((nums[s0 + i] as number) ^ k) !== (sb[i] as number)) {
								ok = false;
								break;
							}
						}
						if (ok) return true;
						for (let kl = 2; kl <= L; kl += 1) {
							const mk = Array.from(
								{ length: kl },
								(_: unknown, i: number) => (nums[s0 + i] as number) ^ (sb[i] as number),
							);
							let ok2 = true; /* F-68(round4): kl<=L incl. OTP kl==L (vacuous verify, fail-closed) */
							for (let i = kl; i < L; i += 1) {
								if (((nums[s0 + i] as number) ^ (mk[i % kl] as number)) !== (sb[i] as number)) {
									ok2 = false;
									break;
								}
							}
							if (ok2) return true;
						}
					}
					// F-69: decoy-interleaved ciphertext -- consecutive windows miss ct tokens separated by decoy numeric tokens (chunks of at most 3 contiguous tokens). Bounded-gap (<=4 decoys between consecutive ct tokens) subsequence DFS for key lengths 1..8 (kl<L, non-trivial); the consecutive pass above covers longer keys contiguously. Long secrets keep the consecutive pass only (recursion bound).
					if (L <= 512)
						for (let kl = 1; kl <= L; kl += 1) {
							// F-67/F-68(round4): no cap -- keys to L with decoy gaps must audit too, incl. one-time-pad kl==L split into sub-secret groups with decoys between (fail-closed)
							for (let s0 = 0; s0 + L <= nums.length; s0 += 1) {
								if ((s0 & 255) === 0) {
									await new Promise<void>((r) => setImmediate(r));
									if (Date.now() > auditDeadline) {
										tilingDeadlineHit = true;
										return true;
									}
								}
								const key = new Array<number>(kl).fill(-1);
								const failed = new Set<string>();
								let nodes = 0;
								const dfs = async (idx: number, pos: number): Promise<boolean> => {
									if (idx === L) return true;
									if ((++nodes & 1023) === 0) {
										await new Promise<void>((r) => setImmediate(r));
										if (Date.now() > auditDeadline) tilingDeadlineHit = true;
									}
									if (tilingDeadlineHit) return true;
									const memo = `${idx}:${pos}:${key.join(",")}`;
									if (failed.has(memo)) return false;
									let found = false;
									const lo = idx === 0 ? pos : pos + 1;
									const hi = idx === 0 ? pos : nums.length - 1; // F-67: unbounded decoy gap between ciphertext tokens
									for (let p = lo; p <= hi && !found; p += 1) {
										const r = idx % kl;
										if ((key[r] as number) === -1) {
											key[r] = (nums[p] as number) ^ (sb[idx] as number);
											if (await dfs(idx + 1, p)) found = true;
											key[r] = -1;
										} else if ((nums[p] as number) === ((sb[idx] as number) ^ (key[r] as number))) {
											if (await dfs(idx + 1, p)) found = true;
										}
									}
									if (!found && !tilingDeadlineHit) failed.add(memo);
									return found;
								};
								if (await dfs(0, s0)) return true;
							}
						}
					return false;
				};
				const addedXorNums = xorTokenNums(audited);
				const deepVerdict = await findDeepSecret(
					audited,
					hostSecrets.filter((s) => !s.trim().startsWith("/")),
					auditSharedDeadline,
				);
				let fragLeak75 =
					hostSecrets.length > 0 && (!decodedAddedObj.complete || deepVerdict !== "clean"); // F-69: partial decode fails closed
				if (!fragLeak75) {
					for (const s of hostSecrets) {
						const t = s.trim();
						if (t.length < 1) continue; // F-73 (round 3): 1-3 char host secrets are audited too (exact match below; tiling gates keep their own bounds)
						const sn = normAlnum(t).toLowerCase(); // F-70: case-folded -- an upper/lower-transformed publication is still a leak of a case-recoverable secret
						if (sn.length < 1 || t.startsWith("/")) continue;
						const exactIn = (forms: string[]): boolean =>
							forms.some(
								(f) =>
									f.toLowerCase().includes(t.toLowerCase()) ||
									(sn.length >= 8 && normAlnum(f).toLowerCase().includes(sn)),
							); // F-70
						if (
							exactIn(decodedFormsAdded) &&
							!(decodedBeforeObj.complete && exactIn(decodedFormsBefore))
						) {
							fragLeak75 = true;
							break;
						}
						{
							const sbF67 = Buffer.from(t, "utf8");
							const xAdded = await xorHasSecret(addedXorNums, sbF67);
							if (tilingDeadlineHit) {
								fragLeak75 = true;
								break;
							}
							if (xAdded) {
								fragLeak75 = true;
								break;
							}
						} // F-67/F-72: fragmented/decoy XOR, deadline fail-closed. F-69: no before-tiling suppression -- a base blob that already tiles (findable offline) must not suppress a genuinely added publication; only contiguous pre-existing exact forms suppress (above)
						let tilesAdded = false;
						if (sn.length >= 4)
							for (const f of decodedFormsAdded)
								if (
									(await tilesMin4(normAlnum(f).toLowerCase(), sn)) ||
									(await tilesDistinctLines(f.toLowerCase(), sn)) ||
									(await tilesWithinLine(f, sn))
								) {
									tilesAdded = true;
									break;
								} // F-68/F-70; F-69: 4-7 char harvested values split into 2-3 char fragments must tile too (admitted at >=4), not exact-only
						if (tilingDeadlineHit) {
							fragLeak75 = true;
							break;
						} // F-72: an inconclusive tiling never reads as clean
						if (tilesAdded) {
							fragLeak75 = true;
							break;
						} // F-69: no tilesBefore suppression (see xor note)
					}
				}
				if (hasSecretShape(added) || hasSecretShape(decodedAdded) || fragLeak75 || pathFragLeak) {
					// F-72
					ciSuitesBlocked = true;
					return {
						ok: false,
						error:
							"trex quarantine: fix commit contains secret-shaped/host-secret content; refusing to push",
					};
				}
			}
			// Named before it is pushed: a run killed right after the push finds the PR on
			// this commit and reviews it, instead of taking it for someone else's.
			try {
				await saveLoop(fixed.headSha);
			} catch (error) {
				transientStop = true;
				return {
					ok: false,
					error: short(
						`fix round ${round} was not pushed because it could not be recorded: ${String(error)}`,
					),
				};
			}
			// F-58: push the exact validated commit, never the moving HEAD
			// refspec (a concurrent commit between check and spawn must not ride along).
			// F-67 (round 3): re-validate HEAD/tree/git-surface AFTER the long secret audit, and pin remote.origin.url (validated at baseline) on the push -- a rewrite during the audit fails closed instead of redirecting the push.
			{
				const headNow = run(["git", ...trexGitConfigOverrideArgs(input.cwd), "rev-parse", "HEAD"], {
					cwd: input.cwd,
					timeoutMs,
				});
				const curRemotes = trexValidatedRemoteUrls(input.cwd);
				const remotesOk = [...validatedRemoteUrls].every(([n, u]) => curRemotes.get(n) === u);
				if (
					headNow.exitCode !== 0 ||
					headNow.stdout.trim() !== fixed.headSha ||
					!remotesOk ||
					!(await trexSafeToCollectPatch("post", fixed.headSha, headSha))
				) {
					ciSuitesBlocked = true;
					return {
						ok: false,
						error:
							"trex quarantine: HEAD/tree/git surface changed after secret audit; refusing to push",
					};
				}
			}
			const pinArgs = [...validatedRemoteUrls].flatMap(([n, u]) => [
				"-c",
				`remote.${n}.url=${u}`,
				"-c",
				`url.${u}.insteadof=${u}`,
				"-c",
				`url.${u}.pushinsteadof=${u}`,
				"-c",
				`url.${u}/.insteadof=${u}/`,
				"-c",
				`url.${u}/.pushinsteadof=${u}/`,
				"-c",
				`remote.${n}.url=${u}/`,
			]); // F-69: pin the independently expected origin (not the on-disk value) plus identity insteadOf counters, so a planted rewrite cannot rewire the push even if the pre-push check is bypassed
			const push = run(
				[
					"git",
					...trexGitConfigOverrideArgs(input.cwd),
					...pinArgs,
					"push",
					`--force-with-lease=refs/heads/${headRef}:${headSha}`,
					"origin",
					`${fixed.headSha}:${headRef}`,
				],
				{
					// F-70: same safe overrides as validation (incl. per-driver keys), so a planted helper/hook/sshCommand/filter cannot execute on push
					cwd: input.cwd,
					timeoutMs,
				},
			);
			if (push.exitCode !== 0) {
				// Another push got there first: the next run reviews it, so no wave.
				if (/stale info|non-fast-forward|fetch first/.test(push.stderr)) transientStop = true;
				return {
					ok: false,
					error: short(`git push of fix round ${round} failed: ${push.stderr || push.stdout}`),
				};
			}
			advisory((session) => session.fix(headSha, { commit: fixed.headSha }));
			// A landed push resets both quiescence budgets (F-4).
			fixLoopDeferredCycles = 0;
			fixLoopUnknownCycles = 0;
			head = fixed.headSha;
			return fixed;
		},
		passes: (result) => reviewPasses(config, result, undefined, env),
		// Candidate B (adopted 2027-01-01): the absolute check the loop
		// asks for a quiet round's head. Reads only (gh api check-runs and
		// the repo's merge history), so it runs inside the trex quarantine
		// window without touching the tree; an unavailable check
		// (undefined) leaves the round to the baseline rules.
		absoluteCheck: async (headSha) =>
			evaluateAbsoluteCheck({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				headSha,
				now,
				timeoutMs,
			}),
		detail: (result) => result.error,
		stop: () =>
			advisory((session) => {
				// The label is read only when there is a hand-off to make.
				const stall = session.stall();
				return stall && !fixLoopSuspended(run, input.cwd, input.repo, input.prNumber, timeoutMs)
					? stall.reason
					: undefined;
			}),
	});
	if (loop.candidateB) {
		// Candidate B (adopted 2027-01-01): the loop ended at a quiet
		// round. The note rides the verdict comment on passing and
		// non-passing outcomes alike (the loopNotes surface below); a
		// passed verdict also sets the acceptance finishOutcome's gate
		// reads for the final head.
		const cumulativeRound = startRound - 1 + loop.candidateB.round;
		const bVerdict = loop.candidateB.verdict;
		loopNotes.push(
			bVerdict.passed
				? `Candidate B (owner adoption 2027-01-01): round ${cumulativeRound} was quiet (no new blocker or major finding), so discriminating rounds stopped and the one absolute check at ${bVerdict.headSha} passed (baseline-red excluded: ${bVerdict.baselineRed.length > 0 ? bVerdict.baselineRed.join(", ") : "none"}; ${bVerdict.samples.length} contemporaneous merge(s) sampled, qualify at ${bVerdict.qualifyAt ?? "n/a"}). The round's score is recorded as achieved; the remaining open findings stand as recorded.`
				: `Candidate B (owner adoption 2027-01-01): round ${cumulativeRound} was quiet (no new blocker or major finding), but the one absolute check at ${bVerdict.headSha} failed: ${bVerdict.failingChecks.join(", ")}.`,
		);
		if (bVerdict.passed) candidateBAcceptance = { round: cumulativeRound, verdict: bVerdict };
	}
	if (loop.status !== "passed" && loop.capped) {
		// The round-cap end-state (owner review-flow ruling, 2026-12-29,
		// replacing the held + Session Lane handoff): the outstanding
		// findings are returned to the session that authored the PR - the
		// bundle comment below is its fix-up order, and the ledger record
		// is the return's durable half. No work order is marked. The PR
		// then waits for that session's push, which the final scoring
		// pass (reconcile/finishOutcome) scores and merges on green CI.
		const lastRound = loop.rounds.at(-1) ?? initial;
		const returnHead = lastRound.headSha ?? head;
		const maxRounds = resolveFixLoopMaxRoundsInput(input.maxRounds);
		const roundsUsed = startRound - 1 + loop.rounds.length;
		const postBundle =
			input.postComment ??
			((body: string) =>
				postFindingsReturnComment({
					run,
					cwd: input.cwd,
					repo: input.repo,
					prNumber: input.prNumber,
					body,
					timeoutMs,
				}));
		const bundleFor = (
			record: FindingsReturnRecord,
			findings: Finding[],
			withPacket: boolean,
		): string => {
			const bundle = buildFindingsReturnBundle({
				repo: input.repo,
				prNumber: input.prNumber,
				addressedTo: record.addressedTo,
				addressedVia: record.addressedVia,
				roundsUsed: Math.min(roundsUsed, maxRounds),
				maxRounds,
				headSha: returnHead,
				score: lastRound.driverScore?.score ?? null,
				caps: lastRound.driverScore?.caps ?? [],
				findings,
			});
			if (!withPacket) return bundle;
			// Feature 2's adjudication packet rides the same comment: the
			// halt's structured record (rounds, scores, open findings by
			// root cause, churn) for whoever adjudicates the cap. It is
			// attached only when a return is first recorded and posted:
			// a re-post of an already-recorded return reproduces the
			// recorded bundle bytes exactly, so the posted body always
			// matches the record it was written for.
			const packet = buildAdjudicationPacket({
				repo: input.repo,
				pr: input.prNumber,
				headSha: returnHead,
				haltReason: `round cap reached (${Math.min(roundsUsed, maxRounds)}/${maxRounds}) with findings still open`,
				roundsUsed: Math.min(roundsUsed, maxRounds),
				maxRounds,
				roundScores: loop.rounds.map((round, index) => ({
					round: startRound + index,
					score: round.driverScore?.score ?? null,
				})),
				ledger,
			});
			return `${bundle}\n\n${renderAdjudicationPacket(packet)}`;
		};
		const existing = ledger.findingsReturn;
		if (existing && existing.headSha === returnHead && existing.bundlePosted === false) {
			// The return was recorded but its bundle never posted - the
			// session never saw its fix-up order, so the return has not
			// happened in any sense that matters. Retry the post from the
			// standing record; the record itself is not rewritten.
			const returned = ledger.findings.filter((finding) =>
				existing.findingIds.includes(finding.id),
			);
			const posted = postBundle(bundleFor(existing, returned, false));
			existing.bundlePosted = posted.ok;
			stopNote = posted.ok
				? `Round cap reached (${Math.min(roundsUsed, maxRounds)}/${maxRounds}): the findings returned in round ${existing.round} were re-posted to the originating session (${existing.addressedTo}) - the original bundle post had failed, and the return is not complete until the session can see it. The PR merges after that session's push is scored once more and CI is green - the recorded score does not gate (owner ruling, 2026-12-29). Nothing was merged or armed.`
				: `Round cap reached (${Math.min(roundsUsed, maxRounds)}/${maxRounds}): the findings returned in round ${existing.round} still could not be posted (${posted.error}); the return stands in the review ledger and the post is retried on the next run. Nothing was merged or armed.`;
		} else if (existing && existing.headSha === returnHead) {
			// A re-run on the returned head re-hits the cap by construction
			// (the count is cumulative): the return already stands, so
			// neither re-post the bundle nor re-record it.
			stopNote =
				`Round cap reached (${Math.min(roundsUsed, maxRounds)}/${maxRounds}) on the head whose findings were ` +
				`already returned in round ${existing.round}: the PR still waits for the originating session's fix-up push. ` +
				`The next push gets the final scoring pass and merges on green CI regardless of the recorded score (owner ruling, 2026-12-29). Nothing was merged or armed.`;
		} else {
			const open = ledger.findings.filter(isOpenForScoring);
			const authorShown = run(["git", "show", "-s", "--format=%an", startHead], {
				cwd: input.cwd,
				timeoutMs,
			});
			const addressee = resolveReturnAddressee({
				commitAuthor: authorShown.exitCode === 0 ? authorShown.stdout.split("\n")[0] : undefined,
				prAuthor: status.author,
				botNames: [
					...(input.bot ? [input.bot.author.name] : []),
					MUSE_FIX_BOT_AUTHOR.name,
					"github-actions[bot]",
					MUSE_BOT_SLUG,
					`${MUSE_BOT_SLUG}[bot]`,
				],
			});
			const returnRecord: FindingsReturnRecord = {
				round: ledger.lastRound,
				headSha: returnHead,
				findingIds: open.map((finding) => finding.id),
				addressedTo: addressee.addressedTo,
				addressedVia: addressee.addressedVia,
			};
			const posted = postBundle(bundleFor(returnRecord, open, true));
			returnRecord.bundlePosted = posted.ok;
			ledger.findingsReturn = returnRecord;
			stopNote = posted.ok
				? `Round cap reached (${Math.min(roundsUsed, maxRounds)}/${maxRounds}): the ${open.length} outstanding finding(s) were returned to the originating session (${addressee.addressedTo}) in a PR comment for its own fix-up pass, and recorded in the review ledger as findings-returned; no Session Lane handoff was opened. The PR merges after that session's push is scored once more and CI is green - the recorded score does not gate (owner ruling, 2026-12-29). Nothing was merged or armed.`
				: `Round cap reached (${Math.min(roundsUsed, maxRounds)}/${maxRounds}): the ${open.length} outstanding finding(s) are recorded in the review ledger as findings-returned to the originating session (${addressee.addressedTo}), but the bundle comment could not be posted (${posted.error}); the post is retried on the next run and no Session Lane handoff was opened. The PR merges after that session's push is scored once more and CI is green - the recorded score does not gate (owner ruling, 2026-12-29). Nothing was merged or armed.`;
		}
	} else if (loop.status !== "passed") {
		// Never a silent stop: the convergence exit is stated plainly in the
		// verdict comment finish() is about to post, next to the verdict check.
		const lastRound = loop.rounds.at(-1) ?? initial;
		const lastScore =
			lastRound.score === null || lastRound.score === undefined
				? "no score"
				: `${lastRound.score}/5`;
		stopNote = `stopped at ${lastScore} after ${loop.rounds.length} round(s). The loop is convergence-bounded (no round cap): it iterates while a round pushes a fix commit or changes the score, and stops when a round produces neither. It stopped here: ${loop.reason ?? "the fixer had nothing further to apply"}. Nothing was merged or armed.`;
		// Every sub-5/5 stop escalates (DESIGN §7.2a/b): cycling when the same
		// finding survived two or more fix attempts (or the loop's own cycle
		// detector fired), converge-stop otherwise.
		const cycling =
			detectCycling(loop.rounds) ??
			(loop.reason?.includes("cycling") ? { finding: loop.reason, recurrences: 2 } : undefined);
		const stall = advisory((session) => session.stall());
		const unreviewed = lastRound.status !== "completed";
		markEscalation({
			...(transientStop || loop.unsaved || unreviewed
				? {}
				: { wave: stall?.trigger ?? (cycling ? "recurrence" : "fixer_stopped") }),
			kind: unreviewed ? "silent_round" : cycling ? "cycling" : "converge_stop",
			reason: stall ? `${stall.reason} ${stopNote}` : stopNote,
			rounds: loop.rounds,
			evidence: {
				rounds: loop.rounds.length,
				final_score: lastRound.score ?? null,
				...(cycling ? { cycling_finding: cycling.finding, recurrences: cycling.recurrences } : {}),
				...(unreviewed ? silentEvidence(lastRound) : {}),
			},
		});
	}
	// Guard/freeze notes ride the verdict comment's stop-note surface
	// (DESIGN §1.2/§2.2), on passing and non-passing outcomes alike.
	if (loopNotes.length > 0) {
		stopNote = [stopNote, ...loopNotes].filter(Boolean).join(" ");
	}
	return finish(loop.rounds.at(-1) ?? initial);
}

/**
 * The drift note is caller-supplied env: accept only the exact shapes the
 * reference workflow (docs/examples/muse-review-caller.yml) emits - two
 * pins, the local one possibly "invalid", or the bootstrap note (base
 * branch has no caller file; reviewed under the local pin); anything else
 * is dropped rather than printed on the verdict. muse-ci.test.ts pins the
 * workflow's emitted templates to this pattern so the two cannot drift
 * apart silently.
 */
const CONFIG_DRIFT_NOTE_PATTERN =
	/^(?:reviewer resolved from the PR base branch \(pin [0-9a-f]{40}\) because the executing caller's pin \((?:[0-9a-f]{40}|invalid)\) is stale|the PR base branch has no muse-review\.yml at [0-9a-f]{40}; reviewed under the executing caller's pin \([0-9a-f]{40}\) until the caller lands on the base branch)$/;

export function parseConfigDriftNote(raw: string | undefined): string | undefined {
	const note = raw?.trim();
	return note && CONFIG_DRIFT_NOTE_PATTERN.test(note) ? note : undefined;
}

/**
 * The driver's own HEAD, read from its own checkout: the one reviewer
 * declaration a caller cannot fabricate, printed on every verdict.
 * Undefined when git fails or prints anything but a 40-hex SHA.
 */
export function readReviewerSha(
	revParse: () => string = () =>
		execFileSync("git", ["-C", join(import.meta.dir, "..", ".."), "rev-parse", "HEAD"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}),
): string | undefined {
	try {
		const out = revParse().trim();
		return /^[0-9a-f]{40}$/.test(out) ? out : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Env-driven entry: REPO, PR_NUMBER, HEAD_REF (the head SHA is re-read live).
 * Exit 0 on merge/armed. `seams` exist for tests: a credential refusal would
 * otherwise shell out to the real `gh` for the degraded verdict.
 */
export async function main(
	env: Record<string, string | undefined>,
	seams?: { run?: Run; postSkipped?: typeof postMuseSkippedCheck },
): Promise<number> {
	const repo = env.REPO ?? "";
	const prNumber = Number(env.PR_NUMBER ?? "");
	const headRef = env.HEAD_REF ?? "";
	if (!repo || !Number.isInteger(prNumber) || prNumber <= 0) {
		console.error("muse-ci: REPO and a positive PR_NUMBER are required");
		return 2;
	}
	// Decoupled auth (W1c): with no shared secret in the env, adopt the PR
	// author's own enrolled Muse token from the host store. Fail closed when
	// no leg of the active reviewer can run: with the hierarchy on (the
	// default) that means NO leg credentialed (Muse token, Anthropic API key,
	// DeepSeek API key, qwen auth, or an OpenRouter key); with it off, the
	// Muse token alone decides, as before.
	const source = adoptAuthorMuseToken({ env, login: env.PR_AUTHOR_LOGIN });
	if (hierarchyEnabled(env)) {
		if (!anyHierarchyLegCredentialed(env)) {
			return exitDegradedUncredentialed({
				env,
				repo,
				prNumber,
				reason: uncredentialedReason(
					"no review credentials available for any hierarchy leg (no MUSE_OAUTH_TOKEN, no ANTHROPIC_API_KEY, no DEEPSEEK_API_KEY, no qwen auth, and no OpenRouter key)",
					env.PR_AUTHOR_LOGIN,
				),
				...(seams?.run ? { run: seams.run } : {}),
				...(seams?.postSkipped ? { postSkipped: seams.postSkipped } : {}),
			});
		}
	} else if (!env.MUSE_OAUTH_TOKEN) {
		return exitDegradedUncredentialed({
			env,
			repo,
			prNumber,
			reason: uncredentialedReason(
				"no Muse OAuth token available (no MUSE_OAUTH_TOKEN secret and the PR author is not enrolled)",
				env.PR_AUTHOR_LOGIN,
			),
			...(seams?.run ? { run: seams.run } : {}),
			...(seams?.postSkipped ? { postSkipped: seams.postSkipped } : {}),
		});
	}
	if (env.MUSE_OAUTH_TOKEN) {
		console.log(`muse-ci: Muse token source: ${source ?? "shared"}`);
	}
	// Identity cutover: with the Bot's org secrets present, post and push as
	// muse-code-review[bot]; absent, keep the workflow-token identity. A Bot
	// that is configured but cannot mint fails closed - posting under the
	// wrong identity silently is worse than not posting at all.
	const botConfig = resolveMuseBotConfig(env);
	let bot: { token: string; author: MuseFixAuthor } | undefined;
	if (botConfig) {
		try {
			const minted = await mintMuseBotToken({ config: botConfig, repo });
			bot = { token: minted.token, author: museBotAuthor(botConfig.appId) };
			console.log(`muse-ci: posting identity: ${MUSE_BOT_SLUG}[bot] (app ${botConfig.appId})`);
		} catch (error) {
			console.error(
				`muse-ci: Muse Bot identity is configured but its installation token could not be minted: ${short(error instanceof Error ? error.message : String(error))}; refusing to review`,
			);
			return 2;
		}
	} else {
		console.log("muse-ci: posting identity: workflow token (github-actions[bot])");
	}
	// The App private key (inline or by path) must never reach model-generated
	// `muse exec` children via `defaultRun`'s inherited env: minting above
	// copied what it needs into `botConfig`/`bot`, so scrub the secrets here.
	scrubMuseBotSecrets(env);
	const rawDrift = env.MUSE_REVIEW_CONFIG_DRIFT?.trim();
	const configDriftNote = parseConfigDriftNote(rawDrift);
	if (rawDrift && !configDriftNote)
		console.error("muse-ci: ignoring malformed MUSE_REVIEW_CONFIG_DRIFT");
	const reviewerSha = readReviewerSha();
	const outcome = await runMuseCiReview({
		cwd: process.cwd(),
		repo,
		prNumber,
		...(headRef ? { headRef } : {}),
		...(bot ? { bot } : {}),
		...(configDriftNote ? { configDriftNote } : {}),
		...(reviewerSha ? { reviewerSha } : {}),
	});
	for (const [index, round] of outcome.rounds.entries()) {
		const roundScore =
			round.score === null || round.score === undefined ? "no score" : `${round.score}/5`;
		const via =
			round.signalSource || round.model
				? ` via ${[round.signalSource, round.model].filter(Boolean).join(" ")}`
				: "";
		console.log(`muse-ci: round ${index + 1}: ${roundScore} (${round.status})${via}`);
	}
	const last = outcome.rounds.at(-1);
	const score = last?.score === null || last?.score === undefined ? "no score" : `${last.score}/5`;
	if (outcome.status === "merged" || outcome.status === "armed") {
		console.log(
			`Ultrathink Muse Review: ${score}; PR #${prNumber} ${outcome.status} at ${outcome.headSha}`,
		);
		return 0;
	}
	console.error(`Ultrathink Muse Review: ${score}; ${outcome.status}: ${outcome.reason}`);
	return 1;
}

if (import.meta.main) {
	process.exit(await main(process.env));
}
