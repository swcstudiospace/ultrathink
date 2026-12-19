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
import { adoptAuthorMuseToken } from "../github-app/oauth-store.ts";
import { postFindingLineComments } from "./finding-comments.ts";
import {
	applyDispositionMarkers,
	computeDriverScore,
	createLedger,
	findingMatchKey,
	INCUMBENT_PROVENANCE,
	normaliseFindingPath,
	normaliseKind,
	normaliseSeverity,
	parseLedgerFromComment,
	readjudicateLedger,
	rederiveImportedDispositions,
	reconcileRound,
	type DispositionComment,
	type Finding,
	type FindingLedger,
	type IgnoredMarker,
	type RawFinding,
	type ReAdjudicationSnapshot,
	type StageRun,
} from "./findings.ts";
import { type ChangedRanges, changedRangesFromDiff } from "./finding-evidence.ts";
import { createGithub, type Github } from "./github.ts";
import {
	buildKbRequestMarker,
	countKbOmittedFiles,
	countKbParts,
	deriveKbParts,
	readKbPackHeader,
	type KbContextRequest,
	type KbPackHeader,
} from "./kb-context.ts";
import { driverScoreGateMode, gateScoreLogLine, mergeGate, reviewPasses } from "./merge.ts";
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
	runMuseFixLoop,
	type MuseFixAuthor,
	type MuseFixLoopOutcome,
} from "./muse-fix-loop.ts";
import { MUSE_REVIEW_TIMEOUT_MS, reviewWithMuse } from "./muse-review.ts";
import {
	createCiSuitesSession,
	type CiSuitesSeams,
	type CiSuitesSession,
	type CiSuitesVerdictInfo,
} from "./ci-suites.ts";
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
} from "./muse-work-order.ts";
import {
	buildVerdictComment,
	MUSE_VERDICT_MARKER,
	readVerdictCommentBody,
	upsertVerdictComment,
} from "./muse-verdict-comment.ts";
import { defaultRun } from "./run.ts";
import { applyScaWaivers } from "./sca.ts";
import { runSecurityStages } from "./security.ts";
import {
	DEFAULT_SHIP_CONFIG,
	type PrStatus,
	type ReviewResult,
	type Run,
	type ShipConfig,
} from "./types.ts";

export interface MuseCiInput {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	/** PR head branch; fix commits are pushed here. Required for the fix loop. */
	headRef?: string;
	config?: ShipConfig;
	timeoutMs?: number;
	now?: () => number;
	/**
	 * The Muse Code Review App identity (identity cutover): when present, gh
	 * and git children carry its installation token and fix commits are
	 * authored as the Bot. Absent, everything runs under the caller's token
	 * exactly as before.
	 */
	bot?: { token: string; author: MuseFixAuthor };
	/** Test seams; the defaults are the real modules. */
	github?: Github;
	review?: (headSha: string) => Promise<ReviewResult>;
	postCheck?: typeof postMuseCheck;
	postVerdict?: typeof upsertVerdictComment;
	/**
	 * Reads the existing verdict comment body, to recover the findings
	 * ledger a previous run embedded there; the default shells out to `gh`.
	 * Returning undefined starts a fresh ledger.
	 */
	readVerdict?: () => string | undefined;
	/** Reads PR issue comments for `muse-disposition:` markers (DESIGN §4); default shells out to `gh`. */
	readDispositionComments?: () => DispositionComment[] | undefined;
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
	/**
	 * Runs the security stages for a round (Greptile-Parity Phase 4); the
	 * default is the real stage fan-out. Tests inject a stub so the
	 * incumbent pipeline's fixtures stay deterministic.
	 */
	securityStages?: typeof runSecurityStages;
	/** Env for the security stages' off-switches; defaults to process.env. */
	env?: Record<string, string | undefined>;
	/**
	 * Seams for the five-suite shadow wiring (panel/TREX/enforcement/
	 * calibration/KB feed); defaults are the real modules. Advisory
	 * only: no seam here can gate or alter the merge decision.
	 */
	ciSuites?: CiSuitesSeams;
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

/** Names of the PR's failed checks, for the merge-held message; [] when the query fails. */
function failedCheckNamesWithGh(input: {
	run: Run;
	cwd: string;
	timeoutMs?: number;
	prNumber: number;
}): string[] {
	const reply = input.run(["gh", "pr", "checks", String(input.prNumber), "--json", "name,bucket"], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (reply.exitCode !== 0) return [];
	try {
		const rows = JSON.parse(reply.stdout) as { name?: unknown; bucket?: unknown }[];
		return rows
			.filter((row) => row.bucket === "fail" && typeof row.name === "string")
			.map((row) => row.name as string);
	} catch {
		return [];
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

/**
 * Reviews the PR and drives it to a terminal outcome. The verdict check run is
 * posted before any merge step; when posting fails the outcome is `failed`
 * and nothing is armed (REQ-MR-05).
 */
export async function runMuseCiReview(input: MuseCiInput): Promise<MuseCiOutcome> {
	const baseRun = input.run ?? defaultRun;
	const run = input.bot ? botRun(baseRun, input.bot.token) : baseRun;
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
	// Hierarchy default (owner decision): Muse > Claude > DeepSeek > Qwen > OpenRouter, sticky
	// across this run's rounds, unless ULTRATHINK_REVIEW_HIERARCHY=off pins
	// the single Muse reviewer exactly as before.
	const hierarchySession = createHierarchySession();
	// Five-suite session (assigned below, after the PR status read and
	// before the first review): the review closure forwards its
	// per-spawn uplift prefix when ULTRATHINK_CI_UPLIFT is on. Absent
	// prefix = no behaviour change.
	let ciSuites: CiSuitesSession;
	const review =
		input.review ??
		(async (headSha: string) => {
			const promptPrefix = await ciSuites.prefixFor({ headSha, changedFiles: getPrFiles() });
			const upliftExtra: { promptPrefix?: string } = promptPrefix ? { promptPrefix } : {};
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
	// The head this run started on. A different final head means the fix loop
	// pushed during this run, and the merge decision must bind to that head's
	// own CI - never to this head's green (substrate #296).
	const startHead = head;
	const rounds: ReviewResult[] = [];
	// Five-suite shadow wiring (panel/TREX/enforcement/calibration/KB
	// feed + uplift/substrate seams): created once per run, fail-open
	// throughout. Its per-round outcome is recorded on the verdict;
	// it never gates, blocks, or throws into this driver.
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
		}
	}
	// Round persistence (DESIGN §5): this run continues the ledger's global sequence.
	const startRound = (ledger.lastRound ?? 0) + 1;
	// Human disposition markers (DESIGN §4): honoured ONLY from the repo
	// owner (derived from the repo slug, verified live: owner of
	// swcstudiospace/ultrathink is "swcstudiospace"). Bot logins are NOT
	// allowlisted (F-2): panel dispositions are written in-code by
	// synthesis, never via comments, so no bot comment surface can mint a
	// disposition from quoted text. There is no PR-author exclusion: on
	// this single-operator estate the repo owner is DESIGN §4's designated
	// disposition author and authors these PRs, so a self-waiver ban would
	// disable the human disposition path entirely. The remaining controls
	// are the author allowlist, the mandatory substantive reason, the
	// verdict-comment exclusion, one-shot semantics and the audit trail.
	const repoOwner = input.repo.split("/")[0] ?? "";
	const allowedMarkerAuthors = [repoOwner].filter((a) => a.length > 0);
	let ignoredMarkers: IgnoredMarker[] = [];
	// Marker application is deferred to the first reconcile (F-8) so it stamps
	// that round's reviewed head, not the run-start head.
	let pendingDispositionComments: DispositionComment[] | undefined;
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
		// One-shot history was pruned at parse (owner re-ruling
		// 2026-12-18: prune at parse, to cited ids only); nothing here
		// prunes further. An ignored marker whose id was pruned is
		// re-scanned by applyDispositionMarkers at the first reconcile
		// and re-ignored by the same deterministic gates.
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
	// The most recent round's security-stage run records, for the verdict's
	// stage line (Greptile-Parity Phase 4). Empty until a round reconciles.
	let lastStageRuns: StageRun[] = [];
	// The most recent round's five-suite record, for the verdict's
	// shadow section. Empty until a round reconciles.
	let lastCiSuitesInfo: CiSuitesVerdictInfo | undefined;
	// Raised-head line ranges a later head changed (finding-evidence.ts), one
	// local `git diff` per pair. A raised head missing locally gets one fetch;
	// a head that is not a full SHA, a missing commit or a failed diff yields no
	// evidence, so findings raised on that head stay open rather than clear.
	// Whitespace-only edits produce no hunk (-w); comment-only edits do count.
	// The evidence is necessary, not sufficient: a clear also needs the review to
	// drop the finding on the new head. (muse-review.yml checks out full history.)
	const changedCache = new Map<string, ChangedRanges | undefined>();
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
			"-c",
			"core.quotePath=false",
			"diff",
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
				run(["git", "fetch", "--no-tags", "origin", raisedHead], { cwd: input.cwd, timeoutMs });
				diff = run(diffArgv, { cwd: input.cwd, timeoutMs });
			}
		}
		const ranges = diff?.exitCode === 0 ? changedRangesFromDiff(diff.stdout) : undefined;
		if (!ranges) {
			console.error(
				`muse-ci: no diff ${raisedHead.slice(0, 12)}..${reviewedHead.slice(0, 12)}; findings raised on ${raisedHead.slice(0, 12)} stay open`,
			);
		}
		changedCache.set(key, ranges);
		return ranges;
	};
	// Folds one completed round into the ledger: assigns finding ids, stamps
	// them back onto the round's comments (the fix loop binds to the ids),
	// and computes the round's driver score from the ledger's open findings.
	// The driver score is recorded on the round and rendered on the verdict;
	// since the Wave 2 flip (SPE-47511) the gate path reads it by default
	// (see `gatingScore` in merge.ts) - shadow mode
	// (`MUSE_DRIVER_SCORE_SHADOW=on` or `ship.driverScoreGate: "shadow"`)
	// is the one-release rollback that gates on the self-assessed score.
	const reconcile = async (result: ReviewResult, round: number): Promise<void> => {
		if (result.status !== "completed") return;
		// Self-artifact exclusion (fix-loop-overtake DESIGN §2.3, FM-3):
		// findings targeting the driver's own artifacts are dropped at
		// ingestion, before ledger reconciliation, so they are never raised
		// and never enter the score inputs.
		const raws: RawFinding[] = result.comments
			.filter((comment) => !isReviewArtifactPath(comment.path))
			.map((comment) => ({
				body: comment.body,
				...(comment.path ? { path: comment.path } : {}),
				...(comment.line ? { line: comment.line } : {}),
				severity: normaliseSeverity(comment.severity),
				kind: normaliseKind(comment.kind),
				provenance: INCUMBENT_PROVENANCE,
			}));
		// Security stages (Greptile-Parity Phase 4): run for the same head,
		// their findings folded into the SAME reconciliation as the
		// incumbent's, so one round's identity and disposition rules govern
		// every producer. A stage failure never fails the round - it
		// records a failed run and contributes no findings.
		const security = (input.securityStages ?? runSecurityStages)({
			run,
			cwd: input.cwd,
			repo: input.repo,
			prNumber: input.prNumber,
			headSha: result.headSha ?? head,
			timeoutMs,
			env: input.env ?? process.env,
			stages: config.stages,
			kbPackPresent: kbPack !== undefined,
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
		try {
			const reAdj = readjudicateLedger(ledger, buildSnapshot(reviewedHead), {
				round,
				headSha: reviewedHead,
			});
			for (const f of reAdj.closed)
				if (!readjudicatedThisRun.includes(f)) readjudicatedThisRun.push(f);
		} catch {
			// Fail-open: re-adjudication never blocks a round.
		}
		ledger.lastRound = Math.max(ledger.lastRound ?? 0, round);
		const { raised } = reconcileRound(ledger, raws, {
			round,
			headSha: reviewedHead,
			changedSince: (raisedHead) => changedSince(raisedHead, reviewedHead),
		});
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
			if (id) comment.findingId = id;
		}
		result.driverScore = computeDriverScore(ledger.findings, [
			{ stage: "incumbent", status: "ran" },
			...security.stageRuns,
		]);
		// Both scores on the run log every round: in gate mode this is the
		// audit trail for the score that judged the round; in shadow mode it
		// is the shadow contract itself (log both, gate on self-assessed).
		console.log(`muse-ci: round ${round}: ${gateScoreLogLine(config, result)}`);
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
				incumbentRaws: shadowRaws,
				incumbentStageRuns: [{ stage: "incumbent", status: "ran" }, ...security.stageRuns],
				confidence: result.confidence,
			});
			lastCiSuitesInfo = suites.verdictInfo;
		} catch {
			// Recorded inside the session where possible; never fatal here.
		}
	};
	let stopNote: string | undefined;
	// The Session Lane escalation this run marks on its verdict check, when an
	// escalation trigger fires (DESIGN §7.2). The review host turns the mark
	// into a queued work order; the driver itself never talks to the queue.
	let workOrder: WorkOrder | undefined;
	// The parts the KB context request named on this run's verdict check,
	// for the verdict comment's KB section (Greptile-Parity Phase 3).
	let kbRequestedParts: string[] = [];
	const initial = await review(head);
	rounds.push(initial);
	await reconcile(initial, startRound);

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
		const gate = mergeGate({ config, status: fresh, latest });
		const pushedThisRun = finalHead !== startHead;
		const armAndReport = (reason: string): MuseCiOutcome => {
			const armed = arm({ prNumber: input.prNumber, method: config.mergeMethod });
			if (!armed.ok) return { status: "failed", headSha: finalHead, rounds, reason: armed.error };
			if (armed.merged) return { status: "merged", headSha: finalHead, rounds };
			return { status: "armed", headSha: finalHead, rounds, reason };
		};
		if (gate.ok && fresh.checks === "passing" && !pushedThisRun)
			return armAndReport("gate passed; GitHub auto-merge armed");
		// Owner ruling (2026-12-08): the driver itself verifies CI before any
		// merge. No repo has required checks configured, so GitHub auto-merge
		// does NOT hold a merge for pending or failing checks — swarm PR #117
		// and OmpOS PR #75 merged at 5/5 over red/unfinished CI that way. When
		// the review side has passed, wait for the checks to conclude and arm
		// only on green; on red, hold the merge and name the failed checks.
		const reviewOk =
			reviewPasses(config, latest) &&
			(latest.headSha ?? finalHead) === fresh.headSha &&
			fresh.state === "OPEN" &&
			fresh.mergeable !== "CONFLICTING";
		if (reviewOk) {
			const heldOnCi = (label: string): MuseCiOutcome => {
				const names = failedChecks(input.prNumber);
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
				const recheck = mergeGate({ config, status: current, latest });
				if (!recheck.ok) {
					return {
						status: "blocked",
						headSha: finalHead,
						rounds,
						reason: `review passed; merge held: ${recheck.reason}`,
					};
				}
				return armAndReport(
					wait.noChecks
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

	const finish = async (latest: ReviewResult): Promise<MuseCiOutcome> => {
		const outcome = await finishOutcome(latest);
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
			const driverScore = [...rounds].reverse().find((round) => round.driverScore)?.driverScore;
			const verdict = postVerdict({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				body: buildVerdictComment({
					rounds,
					outcome,
					...(stopNote ? { stopNote } : {}),
					ledger,
					...(driverScore ? { driverScore } : {}),
					driverScoreGate: driverScoreGateMode(config),
					...(lastStageRuns.length > 0 ? { stages: lastStageRuns } : {}),
					...(lastCiSuitesInfo ? { ciSuites: lastCiSuitesInfo } : {}),
					...(readjudicatedThisRun.length > 0 ? { readjudicated: readjudicatedThisRun } : {}),
					...(ignoredMarkers.length > 0 ? { ignoredMarkers } : {}),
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
	}): void => {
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
		stopNote = `${input2.reason} Escalated to the Session Lane (Wonder): a work order is marked on the verdict check for the Muse session queue (trigger: ${input2.kind}).`;
	};

	if (initial.status === "completed" && reviewPasses(config, initial)) return finish(initial);
	if (initial.status !== "completed") return finish(initial);
	if (initial.comments.length === 0) {
		// A completed sub-5/5 review with no findings leaves the loop nothing
		// to iterate on: the convergence stop, reached without a round.
		markEscalation({
			kind: "converge_stop",
			reason: "The review scored below 5/5 and listed no finding the fix loop could apply.",
			rounds: [initial],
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
		});
		return finish(initial);
	}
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
	let fixLoopDeferredCycles = 0;
	let fixLoopUnknownCycles = 0;
	const loopNotes: string[] = [];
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
				run(["git", "config", "--local", "--unset", "http.https://github.com/.extraheader"], {
					cwd: input.cwd,
					timeoutMs,
				});
			}
			// The guarded push (DESIGN §1): the only push site in the loop,
			// reached once per round at the round boundary, after the
			// quiescence guard and the expected-head lease pass.
			const gate = await awaitReviewQuiescent(headSha);
			if (!gate.push) return { ok: false, error: gate.reason };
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
			const push = run(
				[
					"git",
					"push",
					`--force-with-lease=refs/heads/${headRef}:${headSha}`,
					"origin",
					`HEAD:${headRef}`,
				],
				{
					cwd: input.cwd,
					timeoutMs,
				},
			);
			if (push.exitCode !== 0) {
				return {
					ok: false,
					error: short(`git push of fix round ${round} failed: ${push.stderr || push.stdout}`),
				};
			}
			// A landed push resets both quiescence budgets (F-4).
			fixLoopDeferredCycles = 0;
			fixLoopUnknownCycles = 0;
			head = fixed.headSha;
			return fixed;
		},
		passes: (result) => reviewPasses(config, result),
		detail: (result) => result.error,
	});
	if (loop.status !== "passed") {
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
		markEscalation({
			kind: cycling ? "cycling" : "converge_stop",
			reason: stopNote,
			rounds: loop.rounds,
			evidence: {
				rounds: loop.rounds.length,
				final_score: lastRound.score ?? null,
				...(cycling ? { cycling_finding: cycling.finding, recurrences: cycling.recurrences } : {}),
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
	const outcome = await runMuseCiReview({
		cwd: process.cwd(),
		repo,
		prNumber,
		...(headRef ? { headRef } : {}),
		...(bot ? { bot } : {}),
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
