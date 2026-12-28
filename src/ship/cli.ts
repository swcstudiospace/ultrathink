// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * ultrathink-ship: assess | pr | review | merge | run | resolve <phase> | status --state <sessions/<id>.json> [--cwd <dir>] | bind --state <sessions/<id>.json> --repo <owner/repo> --pr <n> --head <sha> [--base <branch>] [--url <url>] [--replace] | bound --state <sessions/<id>.json> | find --sessions-dir <dir> --repo <owner/repo> --pr <n> | mark-merged --state <sessions/<id>.json> [--merged-at <ms>] [--merge-sha <sha>] | phase repair-runtime --phase <phase> --session <id> --reason <text> --owner <name> [--cwd <dir>] | phase verify --session <id> [--cwd <dir>].
 * Prints one JSON object; always exits 0 except usage errors (2). Fails open; the merge gate on the phase record fails closed.
 * `phase verify` is read-only: it checks the phase record and never writes.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fsyncSync,
	fstatSync,
	linkSync,
	lstatSync,
	openSync,
	readFileSync,
	readlinkSync,
	readSync,
	readdirSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { withFileLock, writeFileAtomic } from "../claude/atomic.ts";
import type { ClaudeCompleter } from "../claude/complete.ts";
import type { SessionRecord } from "../claude/state.ts";
import { defaultStateDir, HOOK_LOCK, readControl } from "../claude/state.ts";
import {
	anchorKeyForStateDir,
	anchorKeyPath,
	effectiveOrigins,
	ensureAnchorKey,
	readAnchorKeyFileBound,
	readTrustedAnchorKey,
	sealForRecordWithKey,
	stemOfPath,
	verifyOriginSeal,
	verifyOriginSealWithKey,
} from "../claude/origin-seal.ts";
import { claudeConfigPaths, loadConfig } from "../config.ts";
import { createDecisions } from "../decisions/gate.ts";
import type { Decisions } from "../decisions/gate.ts";
import { selectJudgeEngine } from "../host/engine.ts";
import { findPhaseDirectory, openHtilEntries, verificationEntryId } from "../host/omp-phase.ts";
import { createMcpClientIfCredentialed, hasUsableCredential } from "../mcp/client.ts";
import type { McpClient } from "../mcp/client.ts";
import { storePath } from "../mcp/store.ts";
import { sleep } from "../resilience/sleep.ts";
import type { ToolCaller } from "../track/create.ts";
import { fileStore, type PhaseLoopStore } from "../workflow/phase-loop-store.ts";
import {
	cleanupPhaseLoop,
	confirmShip,
	FsmError,
	phaseLoopStatus,
	recordAudit,
	repairRuntimeMarker,
	resolve as resolveHumanItem,
	restorePhaseLoop,
	type RestoreReport,
	type ShipConfirmationInput,
} from "../workflow/phase-loop.ts";
import { assessDecisionJson, assessDone } from "./assess.ts";
import { reviewWithApp, usesAppReviewer } from "./app-review.ts";
import { CLAUDE_REVIEW_TIMEOUT_MS, reviewWithClaude, usesClaudeReviewer } from "./claude-review.ts";
import {
	MUSE_REVIEW_TIMEOUT_MS,
	reviewWithMuse,
	usesLocalReviewer,
	usesMuseReviewer,
} from "./muse-review.ts";
import { reviewWithHierarchy, usesHierarchyReviewer } from "./review-hierarchy.ts";
import { postMuseCheck } from "./muse-check.ts";
import {
	FixLoopStateWriteError,
	resolveFixLoopMaxRounds,
	runMuseFixLoop,
} from "./muse-fix-loop.ts";
import type { MuseFixLoopOutcome } from "./muse-fix-loop.ts";
import {
	reviewWithCodeRabbit,
	usesCodeRabbitReviewer,
	usesNoReviewer,
} from "./coderabbit-review.ts";
import { createGithub } from "./github.ts";
import type { Github, HeadReview, ReviewThreadsOptions } from "./github.ts";
import { GREPTILE_SETUP, openThreadComments, runReview } from "./greptile.ts";
import { isReviewWaiver, mergeGate, reviewPasses } from "./merge.ts";
import { buildPr } from "./pr-body.ts";
import { defaultRun } from "./run.ts";
import { collectSignals, gatherDiff } from "./signals.ts";
import {
	appendAttempts,
	archiveShip,
	bindShip,
	headsCompatible,
	isValidHead,
	isFinished,
	sameHead,
	isValidPrRef,
	isValidRepo,
	markShipMerged,
	readShip,
	writeShip,
} from "./state.ts";
import { GREPTILE_MAX_SCORE } from "./types.ts";
import type {
	Assessment,
	PrRef,
	PrStatus,
	ReviewComment,
	ReviewResult,
	ReviewWaiver,
	Run,
	ShipAttempt,
	ShipConfig,
	ShipState,
} from "./types.ts";

export interface ShipDeps {
	config: ShipConfig;
	run: Run;
	now: () => number;
	github: (cwd: string) => Github;
	review: typeof runReview;
	/** Muse reviewer for `ship.reviewer: "muse"`; defaults to `reviewWithMuse`. Tests inject a fake (no Muse binary). */
	museReview?: typeof reviewWithMuse;
	/** Hierarchy reviewer for `ship.reviewer: "hierarchy"`; defaults to `reviewWithHierarchy`. Tests inject a fake. */
	hierarchyReview?: typeof reviewWithHierarchy;
	assess: typeof assessDone;
	signals: typeof collectSignals;
	diff: typeof gatherDiff;
	/** Judge for this session; it follows the session's provider. `label` names its first candidate; `answering`, when given, names the one that answered. Undefined when no judge is available. */
	engine: (
		record: SessionRecord,
	) => Promise<
		{ complete: ClaudeCompleter; label: string; answering?: () => string | undefined } | undefined
	>;
	greptile: () => ToolCaller | undefined;
	/** Waits between merge polls; tests inject a fake clock. */
	sleep: (ms: number) => Promise<void>;
	/** Jev runtime for the `ship` decision of this session; absent = no Jev (today's assessment). */
	decisions?: (record: SessionRecord) => Decisions | undefined;
	/** Directory of the phase loop records; the merge is confirmed against the session's record in it. */
	phaseLoopDir: string;
	/** Test seam for the phase loop store; defaults to `fileStore(phaseLoopDir)`. */
	phaseLoopStore?: PhaseLoopStore;
}

type Output = Record<string, unknown>;
type ShipRecord = SessionRecord & { ship?: ShipState };

/**
 * `merge` and `run` take `--owner-override <reason>` with `--owner <name>`: the owner decision closes the phase without a
 * passing audit, and the reason is kept in the phase record. `resolve <phase>` closes the phase's open HTIL entry
 * (`verification:<phase directory>`) with `--owner <name>` and `--evidence <text>` as the owner's evidence.
 * `phase repair-runtime` takes `--owner <name>` too, checked against `ship.owners` the same way before any write.
 * `phase verify` is read-only: it checks the session's phase record and never writes.
 */
const USAGE =
	"usage: ultrathink-ship assess|pr|review|merge|run|status --state <sessions/<id>.json> [--cwd <dir>] [--ignore-gsd] [--approve] [--strict-preflight] [--owner <name> --owner-override <reason>] | ultrathink-ship resolve <phase> --state <sessions/<id>.json> --owner <name> --evidence <text> [--cwd <dir>] | ultrathink-ship bind --state <sessions/<id>.json> --repo <owner/repo> --pr <n> --head <sha> [--base <branch>] [--url <url>] [--replace] | ultrathink-ship bound --state <sessions/<id>.json> | ultrathink-ship find --sessions-dir <dir> --repo <owner/repo> --pr <n> | ultrathink-ship mark-merged --state <sessions/<id>.json> [--merged-at <ms>] [--merge-sha <sha>] | ultrathink-ship phase repair-runtime --phase <phase> --session <sessionId> --reason <text> --owner <name> [--cwd <dir>] | ultrathink-ship phase verify --session <sessionId> [--cwd <dir>] | sessions anchor recovery: after verifying the sessions directory is legitimate, re-run with ULTRATHINK_SESSIONS_ANCHOR_RESET=1";
const NEXT_FIX =
	"fix the listed findings, commit only the files you edited, push, then run review again";
const NEXT_PENDING =
	"Greptile review still running; run review again (safe to repeat, it resumes the same review)";

/** What the agent does when the merge gate refuses for a reason only a new commit can fix. */
const GATE_NEXT: Record<string, string> = {
	"CI checks failing": "CI checks failing: fix CI, commit, push, then run review again",
	"merge conflicts": "merge conflicts: resolve them against the base, push, then run review again",
};
/** Gate reasons that clear on their own; `merge` keeps retrying through them. */
const TRANSIENT_GATE: Record<string, true> = {
	"CI checks pending": true,
	"GitHub has not computed mergeability yet": true,
};
/** GitHub merge errors that clear without a new commit: branch protection awaiting a human (bounded by mergeTimeoutMs) or rate limits. */
const TRANSIENT_MERGE_ERROR = /base branch policy prohibits|rate limit/i;
/** GitHub merge errors no retry or new commit fixes: a human must act. */
const TERMINAL_MERGE_ERROR = new RegExp(
	[
		"approv|review(s)? required|changes requested|permission|forbidden|not authori[sz]ed|pull request is closed|PR is CLOSED",
		"resource not accessible|must have (admin|write|push|maintain)|insufficient (scopes|permissions)|not permitted",
	].join("|"),
	"i",
);
/** GitHub merge errors the agent fixes with a new commit and review. */
const AGENT_MERGE_ERROR =
	/conflict|not mergeable|out of date|behind|update the branch|head branch was modified|head commit/i;
const MAX_POLL_MS = 60_000;
/** How long a head must report no CI checks before that counts as "this repository runs none". */
const NO_CHECKS_MIN_MS = 60_000;
const MERGED_OUTSIDE = "PR was merged outside the ship flow before its review passed";

/** The ship state write did not land: the step fails with this error, since its outcome is not recorded. */
const STATE_WRITE_ERROR = "state write failed: the ship state file could not be written";
const NEXT_STATE_WRITE = "fix the ship state file so it can be written, then run again";
/** The merge happened on GitHub but its state write failed: the merge is not recorded in the ship state. */
const MERGED_STATE_WRITE_ERROR =
	"state write failed after the merge: the PR was merged on GitHub but the ship state file could not be written";
const NEXT_MERGED_STATE_WRITE =
	"the PR is merged; fix the ship state file, then run merge again to record it";

/** Next step when the review passed but the PR itself is not mergeable yet. */
function prWaitNext(reason: string): string {
	const next = GATE_NEXT[reason];
	return next ? `review passed; ${next}` : `review passed; ${reason}: wait, then run merge again`;
}

const isFailedReview = (round: ReviewResult) =>
	round.status === "failed" || round.status === "timeout";

/** Rounds counted toward ship.maxRounds: completed reviews that did not pass. Failed or timed-out reviews never count. */
function countFailedRounds(config: ShipConfig, rounds: ReviewResult[]): number {
	return rounds.filter((round) => round.status === "completed" && !reviewPasses(config, round))
		.length;
}

/** Minutes with one decimal, for messages. */
const minutes = (ms: number) => String(Math.round(ms / 6000) / 10);

/** One attempt as a PR-comment list line: `- <ISO time> <step> <sha7> <outcome>[ <score>/5][ - <detail>]`. */
function formatAttempt(attempt: ShipAttempt): string {
	const at = Number.isFinite(attempt.at) ? new Date(attempt.at).toISOString() : String(attempt.at);
	const score = typeof attempt.score === "number" ? ` ${attempt.score}/${GREPTILE_MAX_SCORE}` : "";
	const detail = attempt.detail ? ` — ${attempt.detail}` : "";
	return `- ${at} ${attempt.step} ${attempt.headSha.slice(0, 7)} ${attempt.outcome}${score}${detail}`;
}

/** The one PR comment posted when the ship stops; shared by review and merge. */
function stoppedComment(input: {
	reason: string;
	score: number | null | undefined;
	failedRounds: number;
	findings: ReviewComment[];
	attempts: ShipAttempt[];
}): string {
	const findings = input.findings
		.slice(0, 20)
		.map((c) =>
			`- ${c.path ?? "?"}${c.line ? `:${c.line}` : ""} ${c.severity ?? ""} ${c.body.split("\n")[0]}`.replace(
				/ +/g,
				" ",
			),
		);
	const attempts = input.attempts.slice(-10).map(formatAttempt);
	return [
		`**ultrathink-ship stopped:** ${input.reason}`,
		`Greptile score: ${input.score ?? "n/a"}/${GREPTILE_MAX_SCORE} after ${input.failedRounds} failed round(s).`,
		...(findings.length ? ["Remaining findings:", ...findings] : []),
		...(attempts.length ? ["Attempts:", ...attempts] : []),
		"Left open for human follow-up.",
	].join("\n");
}

function readRecord(statePath: string): ShipRecord | undefined {
	try {
		return JSON.parse(readFileSync(statePath, "utf8")) as ShipRecord;
	} catch {
		return undefined;
	}
}

/** A step's result when its ship state write did not land: nothing is recorded, so the step fails. */
function stateWriteFailed(): Output & { ok: false } {
	return { ok: false, error: STATE_WRITE_ERROR, next: NEXT_STATE_WRITE };
}

/**
 * Writes a review's round and phase under the state lock, onto the rounds the state holds now: the review ran with no
 * lock held, so a round another run recorded meanwhile is kept. `replaces` (a reused round) is swapped for this round in
 * place; otherwise this round is appended. The rest of the ship is merged as `writeShip` does. False when the state file
 * cannot be written.
 */
function writeReviewRound(
	statePath: string,
	round: { result: ReviewResult; replaces?: ReviewResult },
	patch: Partial<ShipState>,
	now: number,
): boolean {
	return withFileLock(
		statePath,
		() => {
			const record = readRecord(statePath);
			if (!record) return false;
			// F-9: verify the prior record before carrying anything from it:
			// only a verified prior may contribute rounds/ship fields to the
			// resealed record; an unverified prior (tampered or seal-stripped
			// in a key-present dir) contributes only the fresh round/patch.
			const dir = dirname(dirname(resolve(statePath)));
			const stem = stemOfPath(statePath);
			// F-7: one captured key for verify, seal-check and stamp.
			const anchorKey = anchorKeyForStateDir(dir);
			const priorVerified = verifyOriginSealWithKey(anchorKey, record, stem);
			// F-6: an ordinary legacy/key-less record (no seal stamped because
			// no key existed) is not tampering: carry it like the other
			// writers do (seal-absent plus no seal stampable under the
			// current key). Only a seal-stripped/tampered record in a
			// key-present dir (stampable, yet unverified) contributes only
			// the fresh round/patch.
			// F-14: carry only a verified prior, or a seal-absent legacy
			// record when the key is provably ABSENT (null) - never on a
			// corrupt key (undefined), so deleting/corrupting the key
			// cannot launder a stripped record's provenance.
			// F-8: uniform with the host/state writers - a seal-absent prior
			// in a key-present/corrupt-key dir is indistinguishable from a
			// stripped seal and never carries into a fresh stamp; only a
			// seal-absent prior with no key (null) carries, unsealed.
			const carryPrior =
				priorVerified ||
				((record as { originSeal?: unknown }).originSeal === undefined && anchorKey === null);
			const prior: Partial<ShipState> = carryPrior ? (record.ship ?? {}) : {};
			const current = prior.rounds ?? [];
			const { result, replaces } = round;
			const index =
				replaces === undefined
					? -1
					: current.findLastIndex(
							(entry) =>
								entry.at === replaces.at &&
								entry.headSha === replaces.headSha &&
								entry.status === replaces.status,
						);
			const rounds =
				index < 0
					? [...current, result]
					: current.map((entry, i) => (i === index ? result : entry));
			const ship: ShipState = { phase: "not-done", ...prior, ...patch, rounds, updatedAt: now };
			try {
				// F-4/F-8/F-9: reseal only over a verified prior (whose carried
				// fields were included above); every other prior — tampered,
				// or seal-stripped in a key-present dir — is written honestly
				// unsealed, never resealed over carried provenance. The
				// no-key legacy case is the same strip: withOriginSeal would
				// only have returned the record unchanged anyway.
				const mergedRecord = { ...record, ship } as ShipRecord & { originSeal?: string };
				const stamped = priorVerified
					? (() => {
							const seal = sealForRecordWithKey(anchorKey, mergedRecord, stem);
							if (seal === undefined) {
								const { originSeal: _dropped, ...rest } = mergedRecord;
								return rest;
							}
							return { ...mergedRecord, originSeal: seal };
						})()
					: (() => {
							const { originSeal: _dropped, ...rest } = mergedRecord;
							return rest;
						})();
				writeFileAtomic(statePath, `${JSON.stringify(stamped, null, 2)}\n`);
				return true;
			} catch {
				return false;
			}
		},
		HOOK_LOCK,
	);
}

interface Ctx {
	deps: ShipDeps;
	statePath: string;
	cwd: string;
	/** Leave the repository's GSD roadmap out of the done assessment; the operator decided it is separate work. */
	ignoreGsd: boolean;
	/** The operator approved the merge (`--approve`); a passing Claude review merges only with it. */
	approve: boolean;
	/** The owner's `--owner-override` decision: a merge or run that proceeds without a passing audit; undefined otherwise. */
	override: ShipOverride | undefined;
	/** The operator asked for a strict preflight (`--strict-preflight`, `pr` only): a missing credential or unreachable threads refuses before creation, with a nonzero exit. */
	strictPreflight: boolean;
}

/** The owner's answer to an open HTIL entry: the phase (a phase number or directory name) whose verification entry it closes, who resolved it, and the evidence. */
interface Resolution {
	phase: string;
	owner: string;
	evidence: string;
}

/** The owner decision that lets a merge or run proceed without a passing audit (`--owner-override`). */
interface ShipOverride {
	owner: string;
	reason: string;
}

/** owner/repo of a recorded PR: its own `repo`, else parsed from a `https://github.com/<owner>/<repo>/pull/<n>` url. */
function prRepo(pr: PrRef): string | undefined {
	if (!pr || typeof pr !== "object") return undefined;
	if (pr.repo !== undefined) return isValidRepo(pr.repo) ? pr.repo : undefined;
	if (typeof pr.url !== "string") return undefined;
	const match = pr.url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+\/?$/);
	if (!match) return undefined;
	const pair = `${match[1]}/${match[2]}`;
	return isValidRepo(pair) ? pair : undefined;
}

/**
 * Repos the session record PROVES it worked in: the shared effective origins, but
 * only when the record's originSeal verifies against them (F-1). An unsealed or
 * tampered record proves nothing - identical to the no-origins behaviour - so a
 * planted or edited `workRepos` satisfies no origin gate. The seal is verified
 * against the file actually read (its stem is a MAC input), never a record field.
 * Cost note (V2-11): verification re-reads the anchor key per call through the
 * F-4 trust pin; find pays it per record - accepted, the pin makes repeats cheap
 * and fail-closed in direction.
 */
function sessionOriginRepos(record: ShipRecord | undefined, statePath: string): string[] {
	if (!record) return [];
	if (!verifyOriginSeal(record, stemOfPath(statePath), defaultStateDir())) return [];
	return effectiveOrigins(record);
}

/**
 * Fail-closed origin gate: true unless `repo` (case-insensitive) is one of the repos the
 * session record itself proves it worked in. A session proving no origins (no `workRepos`,
 * no labelled plan repo - e.g. recorded before `workRepos` existed) mismatches every repo,
 * so bind/mark-merged refuse it even when GitHub verifies the PR.
 */
/** Distinct diagnostic when the record carries origin proof but every entry is invalid (vs no proof at all). */
function originInvalidReason(
	record: ShipRecord | undefined,
	statePath: string,
): string | undefined {
	// F-1: origin fields are present but the seal does not verify against them
	// (edited after stamping, transplanted, or never sealed) - a distinct
	// diagnostic from malformed entries, so an operator can tell forgery-shaped
	// records from merely unproven ones.
	const labelledRaw = (record?.plan as { task?: { repo?: unknown } } | undefined)?.task?.repo;
	if (
		record &&
		((Array.isArray(record.workRepos) && record.workRepos.length > 0) ||
			(typeof labelledRaw === "string" && labelledRaw !== "")) &&
		!verifyOriginSeal(record, stemOfPath(statePath), defaultStateDir())
	)
		return "session origin seal invalid: origins are unproven in the state file";
	const workRepos = record?.workRepos;
	if (
		Array.isArray(workRepos) &&
		workRepos.length > 0 &&
		!workRepos.some((r) => typeof r === "string" && isValidRepo(r))
	)
		return "session origin repo is invalid or unproven in the state file";
	const labelled = (record?.plan as { task?: { repo?: unknown } } | undefined)?.task?.repo;
	if (typeof labelled === "string" && labelled && !isValidRepo(labelled))
		return "session origin repo is invalid or unproven in the state file";
	return undefined;
}

function originMismatch(
	record: ShipRecord | undefined,
	repo: string | undefined,
	statePath: string,
): boolean {
	if (!repo) return true;
	const origins = sessionOriginRepos(record, statePath);
	return !origins.some((o) => o.toLowerCase() === repo.toLowerCase());
}

/** Login of the authenticated `gh` user: a valid login, `undefined` when no user endpoint answered (bot-token path), or `null` when an endpoint answered with a present-but-invalid login (empty/whitespace/spoofed — callers must fail closed, never treat it as the no-user path). When `authenticatedUser` is present it is authoritative (invalid fails closed, never falls through to the `currentUser` alias); the alias counts only when `authenticatedUser` is absent. */
function authenticatedGhUser(github: Github): string | undefined | null {
	// F-16: an authenticatedUser that answers undefined (no endpoint, or a
	// fake stubbing only the currentUser alias) falls back to currentUser;
	// a present-but-invalid login still fails closed below.
	let login =
		typeof github.authenticatedUser === "function" ? github.authenticatedUser() : undefined;
	if (login === undefined) login = github.currentUser?.();
	if (login === undefined) return undefined;
	return typeof login === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login)
		? login
		: null;
}

/** F-10/F-5: authorship continuity requires an authenticated user. With no user endpoint (bot/installation token, authUser undefined) a recorded author matching GitHub's author is self-referential — the recorded author can certify itself for a third-party PR — so it fails closed, exactly as first bind does. A present-but-invalid login (null) also fails. */
function authorOk(
	statusAuthor: string | undefined,
	recordedAuthor: string | undefined,
	authUser: string | undefined | null,
): boolean {
	if (!statusAuthor) return false;
	// Bot/installation tokens have no user endpoint (authUser undefined):
	// fail closed exactly as first bind; recorded-author continuity alone
	// is not proof. A present-but-invalid login (null) also fails.
	// F-10: bot/installation tokens (authUser undefined) fail closed here too:
	// recorded-author continuity alone self-certifies a third party's PR.
	if (!authUser) return false;
	if (recordedAuthor !== undefined)
		return (
			statusAuthor.toLowerCase() === recordedAuthor.toLowerCase() &&
			statusAuthor.toLowerCase() === authUser.toLowerCase()
		);
	// F-11: an author-less entry has no bind-time author to continue, so it
	// verifies only when GitHub's author is the authenticated user (the
	// same continuity stepBind stamps); never on the public author alone.
	return statusAuthor.toLowerCase() === authUser.toLowerCase();
}

/** owner/repo parsed from a GitHub PR status url, when it carries one. */
function statusUrlRepo(url: unknown): string | undefined {
	if (typeof url !== "string") return undefined;
	const match = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+\/?$/);
	if (!match) return undefined;
	const pair = `${match[1]}/${match[2]}`;
	return isValidRepo(pair) ? pair : undefined;
}

/** The CodeRabbit credential remedy for the preflight below (an API-key-only provider, like Greptile's key). */
const CODERABBIT_SETUP =
	"CodeRabbit is not set up: run `bin/ultrathink-mcp auth set-key coderabbit --stdin` (check with `bin/ultrathink-mcp auth status`)";

/** The threads remedy for the preflight below: a scan that cannot read the PR's threads will fail the review step too. */
const THREADS_SETUP =
	"review threads could not be read: confirm `gh auth status` is signed in with repo access, then run review again";

/** One side of the PR-open preflight: a usable credential, no credential needed, or a missing one with its remedy. */
export interface PreflightCredential {
	status: "ready" | "missing" | "none";
	remedy?: string;
}

/** The threads side: the bot's threads are visible, the scan is unreachable, not yet scannable (no PR), or not used by the reviewer. */
export interface PreflightThreads {
	status: "visible" | "unreachable" | "pending" | "none";
	error?: string;
	remedy?: string;
	/** Latest PR number probed for presence while creating (no PR yet); only when a probe scan ran. */
	probePr?: number;
	/** Bot threads the probed PR carries; only when the probe scan read them. */
	botThreadCount?: number;
}

/** The PR-open preflight report: the effective reviewer, its credential status, and one threads scan for the PR. */
export interface PrPreflight {
	reviewer: ShipConfig["reviewer"];
	credential: PreflightCredential;
	threads: PreflightThreads;
	/** True when nothing is missing: a usable credential (or none needed) and threads not unreachable. */
	ok: boolean;
}

/**
 * The preflight `stepPr` runs immediately before PR creation: the effective reviewer from `ShipConfig.reviewer`, its
 * credential status from the credential store (Greptile's provider credential, CodeRabbit's API key; Claude, Muse
 * and none need no credential), and one `reviewThreads` scan for the PR with the provider matching the reviewer. A PR that does
 * not exist yet has no threads to scan, so a creation is "pending" there and never fails for it. Warn-only by default:
 * the caller reports this and creates anyway; only `--strict-preflight` refuses on `!ok`.
 */
export function prPreflight(input: {
	config: ShipConfig;
	github: Github;
	pr: PrRef | undefined;
	now: () => number;
}): PrPreflight {
	const { config, github, pr, now } = input;
	const reviewer = config.reviewer;
	const credential: PreflightCredential =
		reviewer === "greptile" || reviewer === "coderabbit"
			? hasUsableCredential(reviewer, storePath())
				? { status: "ready" }
				: {
						status: "missing",
						remedy: reviewer === "greptile" ? GREPTILE_SETUP : CODERABBIT_SETUP,
					}
			: { status: "none" };
	let threads: PreflightThreads;
	if (reviewer === "greptile" || reviewer === "coderabbit") {
		if (pr === undefined) {
			const latest = github.latestPrNumber();
			if (latest === undefined) {
				threads = {
					status: "pending",
					remedy: "review threads are scanned once the PR exists; run review after creation",
				};
			} else {
				const probe = github.reviewThreads(latest.number, {
					deadlineMs: now() + config.waitMs,
					now,
					provider: reviewer,
				});
				threads = probe.ok
					? { status: "visible", probePr: latest.number, botThreadCount: probe.threads.length }
					: { status: "unreachable", error: probe.error, remedy: THREADS_SETUP };
			}
		} else {
			const result = github.reviewThreads(pr.number, {
				deadlineMs: now() + config.waitMs,
				now,
				provider: reviewer,
			});
			threads = result.ok
				? { status: "visible" }
				: { status: "unreachable", error: result.error, remedy: THREADS_SETUP };
		}
	} else {
		threads = { status: "none" };
	}
	return {
		reviewer,
		credential,
		threads,
		ok: credential.status !== "missing" && threads.status !== "unreachable",
	};
}

async function stepAssess(ctx: Ctx): Promise<Output & { done: boolean }> {
	const { deps, statePath, cwd } = ctx;
	const record = readRecord(statePath);
	if (!record) return { ok: false, done: false, reason: "state file missing or unreadable" };
	const probed = deps.signals({ cwd, record, run: deps.run });
	const signals = ctx.ignoreGsd ? { ...probed, gsd: undefined, gsdIgnored: true } : probed;
	let pr = record.ship?.pr;
	if (record.ship && pr) {
		// One session ships sequentially: a merged ship is always archived (re-assessing it must not reopen the merged PR),
		// a blocked ship of another repository or branch is archived, an active one elsewhere refuses.
		const priorRepo = prRepo(pr);
		const elsewhere =
			(priorRepo && signals.git.repo && priorRepo !== signals.git.repo) ||
			pr.head !== signals.git.branch;
		const { phase } = record.ship;
		if (elsewhere && phase !== "merged" && phase !== "blocked") {
			return {
				ok: false,
				done: false,
				reason: `this session is still shipping ${pr.url} (phase ${phase}); finish or block that ship before assessing another repository or branch`,
			};
		}
		if (phase === "merged" || elsewhere) {
			if (!archiveShip(statePath, deps.now())) {
				return {
					ok: false,
					done: false,
					error: `could not archive the finished ship ${pr.url}: ${STATE_WRITE_ERROR}`,
					next: NEXT_STATE_WRITE,
				};
			}
			pr = undefined;
		}
	}
	const diff = signals.git.base
		? deps.diff({ cwd, base: signals.git.base, run: deps.run })
		: { stat: "", log: "" };
	const judgeEngine = await deps.engine(record);
	const mode = deps.config.judge;
	const decisions = deps.decisions?.(record);
	const { autoMerge } = deps.config;
	let assessment: Assessment = await deps.assess({
		record,
		signals,
		diff,
		complete: judgeEngine?.complete,
		judgedBy: judgeEngine?.label,
		now: deps.now,
		mode,
		decisions,
		autoMerge,
	});
	// The judge's provenance names the candidate that answered, not the first one tried (a failover moves the answer).
	const answered = judgeEngine?.answering?.();
	if (assessment.judgedBy && answered) assessment = { ...assessment, judgedBy: answered };
	// A rules-only "done" (no judge ran) never auto-merges in gate mode; with autoMerge assess never lets Jev stand in.
	if (mode === "gate" && autoMerge && assessment.source === "rules" && assessment.done) {
		assessment = { ...assessment, done: false, gaps: [...assessment.gaps, "no judge available"] };
	}
	const recorded = writeShip(
		statePath,
		{ assessment, phase: assessment.done && pr ? "pr-open" : "not-done" },
		deps.now(),
	);
	if (!recorded) return { ...stateWriteFailed(), done: false };
	const { done, confidence, summary, gaps, judge, source, decision } = assessment;
	// Jev additions only: `decision` when the point ran, plus `source` when Jev itself gave the verdict.
	const jev = decision
		? { ...(source === "jev" ? { source } : {}), decision: assessDecisionJson(decision) }
		: {};
	return {
		ok: true,
		done,
		confidence,
		summary,
		gaps,
		mode: assessment.mode ?? mode,
		...(judge ? { judge } : {}),
		...(assessment.judgedBy ? { judgedBy: assessment.judgedBy } : {}),
		...jev,
		signals,
	};
}

async function stepPr(ctx: Ctx): Promise<Output & { ok: boolean }> {
	const { deps, statePath, cwd } = ctx;
	const record = readRecord(statePath);
	const assessment = record?.ship?.assessment;
	if (!record || !assessment?.done)
		return { ok: false, reason: "task not assessed as done; run assess first" };
	const { git } = deps.signals({ cwd, record, run: deps.run });
	if (!git.branch) return { ok: false, reason: "no current branch (detached HEAD?)" };
	if (assessment.signals.git.branch !== git.branch) {
		return {
			ok: false,
			reason: `branch changed since assessment (${assessment.signals.git.branch ?? "none"} -> ${git.branch}); run assess again`,
		};
	}
	if (git.onBase)
		return {
			ok: false,
			reason: `on base branch ${git.base ?? ""}; work must be on a feature branch`,
		};
	if (git.dirty.length > 0)
		return { ok: false, reason: `uncommitted tracked changes: ${git.dirty.join(", ")}` };
	const github = deps.github(cwd);
	const repo = github.repo();
	const base = repo?.defaultBranch ?? git.base;
	if (!base) return { ok: false, reason: "could not determine default branch" };
	const pushed = github.push(git.branch);
	if (!pushed.ok) return { ok: false, reason: `push failed: ${pushed.error ?? "unknown"}` };
	let pr: PrRef | undefined = github.findOpenPr(git.branch);
	const reused = pr !== undefined;
	// The PR-open preflight, immediately before PR creation: reported always, and only `--strict-preflight`
	// refuses on it (a missing credential or unreachable threads). Warn-only never blocks the creation below.
	const preflight = prPreflight({ config: deps.config, github, pr, now: deps.now });
	if (ctx.strictPreflight && !preflight.ok) {
		const missing =
			preflight.credential.status === "missing"
				? `reviewer credential missing (${preflight.credential.remedy ?? "no remedy"})`
				: `review threads unreachable (${preflight.threads.error ?? "unknown"}; ${preflight.threads.remedy ?? "no remedy"})`;
		return {
			ok: false,
			reason: `preflight failed for reviewer ${preflight.reviewer}: ${missing}; not creating the PR`,
			preflight,
			preflightBlocked: true,
		};
	}
	if (!pr) {
		const created = github.createPr({ base, head: git.branch, ...buildPr(record, assessment) });
		if ("error" in created) return { ok: false, reason: `create PR failed: ${created.error}` };
		pr = created;
	}
	pr = { ...pr, head: git.branch, ...(repo?.name ? { repo: repo.name } : {}) };
	if (!writeShip(statePath, { pr, phase: "pr-open" }, deps.now())) return stateWriteFailed();
	return { ok: true, pr, reused, preflight };
}

async function stepReview(ctx: Ctx): Promise<Output & { ready: boolean }> {
	const { deps, statePath, cwd } = ctx;
	const started = deps.now();
	// The review call blocks up to waitMs; its thread scans share that single-call budget (same pattern as stepMerge).
	const threadDeadline = started + deps.config.waitMs;
	const ship = readShip(statePath);
	const pr = ship?.pr;
	if (!pr) return { ok: false, ready: false, reason: "no PR; run pr first" };
	const github = deps.github(cwd);
	const status = github.prStatus(pr.number);
	if (!status) return { ok: false, ready: false, reason: "could not read PR status" };
	const repo = github.repo()?.name;
	if (!repo) return { ok: false, ready: false, reason: "could not resolve GitHub repo" };
	const prior = ship.rounds.at(-1);
	const reusedRound = prior?.status === "completed" && prior.headSha === status.headSha;
	if (!reusedRound) {
		// CLI mode reviews local HEAD and the gate records the PR head: they must be the same commit.
		const local = deps.run(["git", "rev-parse", "HEAD"], { cwd });
		const head = local.exitCode === 0 ? local.stdout.trim() : "";
		if (head !== status.headSha) {
			return {
				ok: false,
				ready: false,
				reason: `local HEAD ${head.slice(0, 7) || "unknown"} differs from PR head ${status.headSha.slice(0, 7)}; push your commits (or pull) first`,
				next: "git push, then run review again",
			};
		}
	}
	if (usesNoReviewer(deps.config)) {
		// Reviewer "none": no review runs and no completed round is fabricated. An explicit waiver for this head is
		// recorded in the ship state, the attempt log, and the phase audit (`review-waiver:<sha>`), and only that
		// waiver lets reviewPasses/mergeGate pass the review side for this head.
		const now = deps.now();
		const waiver: ReviewWaiver = {
			reviewer: "none",
			headSha: status.headSha,
			at: now,
			reason: 'review skipped: ship.reviewer is "none" (explicit waiver; no review performed)',
		};
		const gate = mergeGate({ config: deps.config, status, waiver });
		const mergedPassing = status.state === "MERGED";
		const waiting = !gate.ok && status.state === "OPEN";
		const blockedReason =
			gate.ok || waiting || mergedPassing
				? undefined
				: status.state === "CLOSED"
					? "PR closed without merge"
					: MERGED_OUTSIDE;
		const phase = gate.ok || mergedPassing ? "ready" : waiting ? "pr-open" : "blocked";
		const alreadyWaived = isReviewWaiver(deps.config, ship.reviewWaiver, status.headSha);
		if (!alreadyWaived) {
			const logged = appendAttempts(
				statePath,
				[
					{
						at: now,
						step: "review",
						headSha: status.headSha,
						outcome: "waived",
						score: null,
						detail: waiver.reason,
					},
				],
				now,
			);
			if (!logged) return { ...stateWriteFailed(), ready: false };
		}
		if (
			!writeShip(statePath, { phase, blockedReason, pending: undefined, reviewWaiver: waiver }, now)
		)
			return { ...stateWriteFailed(), ready: false };
		const audited = recordReviewWaiverAudit(
			deps.phaseLoopDir,
			readRecord(statePath)?.sessionId ?? "",
			status.headSha,
			now,
		);
		if (audited !== undefined)
			return {
				ok: false,
				ready: false,
				error: audited,
				next: "fix the phase record so it can be written, then run review again",
			};
		return {
			ok: true,
			ready: gate.ok || mergedPassing,
			passed: true,
			waived: true,
			waiver,
			blocked: blockedReason !== undefined,
			status: "waived",
			score: null,
			comments: [],
			gate,
			round: ship.rounds.length,
			failedRounds: countFailedRounds(deps.config, ship.rounds),
			maxRounds: deps.config.maxRounds,
			next: gate.ok
				? "run merge"
				: mergedPassing
					? "PR already merged: run merge to finish the cleanup"
					: waiting
						? prWaitNext(gate.reason)
						: `stop: ${blockedReason}`,
		};
	}
	// Reviews of this head that failed or timed out are never resumed: the next call triggers a fresh one.
	const failedHere = ship.rounds.filter(
		(round) => isFailedReview(round) && round.headSha === status.headSha,
	);
	const staleReviewIds = failedHere.flatMap((round) => (round.reviewId ? [round.reviewId] : []));
	// One without an id cannot be marked stale: restart ignores every existing review of the head, unless the fresh
	// review it started is still pending (then it is resumed, not restarted again).
	const restart =
		failedHere.some((round) => !round.reviewId) && ship.pending?.headSha !== status.headSha;
	const threadProvider = usesCodeRabbitReviewer(deps.config) ? "coderabbit" : "greptile";
	let result: ReviewResult = reusedRound
		? prior
		: usesAppReviewer(deps.config)
			? await reviewWithApp({ cwd, headSha: status.headSha, now: deps.now })
			: usesClaudeReviewer(deps.config)
				? await reviewWithClaude({
						run: deps.run,
						cwd,
						repo,
						prNumber: pr.number,
						headSha: status.headSha,
						timeoutMs: CLAUDE_REVIEW_TIMEOUT_MS,
						now: deps.now,
					})
				: usesMuseReviewer(deps.config)
					? await (deps.museReview ?? reviewWithMuse)({
							run: deps.run,
							cwd,
							repo,
							prNumber: pr.number,
							headSha: status.headSha,
							timeoutMs: MUSE_REVIEW_TIMEOUT_MS,
							now: deps.now,
						})
					: usesHierarchyReviewer(deps.config)
						? await (deps.hierarchyReview ?? reviewWithHierarchy)({
								run: deps.run,
								cwd,
								repo,
								prNumber: pr.number,
								headSha: status.headSha,
								timeoutMs: MUSE_REVIEW_TIMEOUT_MS,
								openrouterModel: deps.config.openrouterModel,
								now: deps.now,
							})
						: usesCodeRabbitReviewer(deps.config)
							? await reviewWithCodeRabbit({
									headSha: status.headSha,
									reviewedHead: () =>
										coderabbitHead(github, pr.number, status.headSha, {
											deadlineMs: threadDeadline,
											now: deps.now,
										}),
									reviewThreads: () =>
										github.reviewThreads(pr.number, {
											deadlineMs: threadDeadline,
											now: deps.now,
											provider: "coderabbit",
										}),
									now: deps.now,
								})
							: await deps.review({
									config: deps.config,
									client: deps.greptile(),
									run: deps.run,
									cwd,
									repo,
									base: pr.base,
									prNumber: pr.number,
									headSha: status.headSha,
									reviewThreads: () =>
										github.reviewThreads(pr.number, { deadlineMs: threadDeadline, now: deps.now }),
									staleReviewIds,
									...(restart ? { restart: true } : {}),
								});
	if (reusedRound && result.source === "pr") {
		// Threads resolved since the round (non-actionable findings) close without a new commit. A failed refresh must not
		// fall back to the stored snapshot: a finding posted since then would be missed, so report not ready and persist nothing.
		const threads = github.reviewThreads(pr.number, {
			deadlineMs: threadDeadline,
			now: deps.now,
			provider: threadProvider,
		});
		if (!threads.ok) {
			return {
				ok: false,
				ready: false,
				reason: `could not read review threads: ${threads.error}`,
				next: "run review again",
			};
		}
		const comments = openThreadComments(threads.threads);
		result = {
			...result,
			comments,
			...(result.verdict !== undefined
				? { verdict: (comments.length === 0 ? "pass" : "fail") as "pass" | "fail" }
				: {}),
		};
	}
	if (result.status === "unverified") {
		// The completed review remains reusable. Only its thread scan failed, so no round or retry is consumed.
		const recorded = writeShip(statePath, { phase: "pr-open", pending: undefined }, deps.now());
		if (!recorded) return { ...stateWriteFailed(), ready: false };
		return {
			ok: false,
			ready: false,
			status: "unverified",
			reviewId: result.reviewId,
			reason: `could not read review threads: ${result.error ?? "verification unavailable"}`,
			round: ship.rounds.length,
			next: "run review again",
		};
	}
	if (result.status === "blocked") {
		// Greptile is unusable as configured: no round is recorded and the flow stops until the user fixes the setup.
		const reason = result.error ?? "Greptile review blocked";
		const recorded = writeShip(
			statePath,
			{ phase: "blocked", blockedReason: reason, pending: undefined },
			deps.now(),
		);
		if (!recorded) return { ...stateWriteFailed(), ready: false };
		return {
			ok: false,
			ready: false,
			blocked: true,
			status: "blocked",
			reason,
			round: ship.rounds.length,
			next: `stop: ${reason}`,
		};
	}
	const maxRounds = deps.config.maxRounds;
	if (result.status === "pending") {
		const same = ship.pending?.headSha === status.headSha ? ship.pending : undefined;
		const since = same?.since ?? deps.now();
		if (deps.now() - since <= deps.config.reviewTimeoutMs) {
			const runId = result.reviewId ?? same?.runId;
			const pending = {
				headSha: status.headSha,
				source: result.source,
				since,
				...(runId ? { runId } : {}),
			};
			if (!writeShip(statePath, { pending }, deps.now()))
				return { ...stateWriteFailed(), ready: false };
			const error = result.error ? { error: result.error } : {};
			return {
				ok: true,
				ready: false,
				status: "pending",
				pending,
				round: ship.rounds.length,
				maxRounds,
				next: NEXT_PENDING,
				...error,
			};
		}
		const cause = result.error ? ` (last error: ${result.error})` : "";
		const runId = result.reviewId ?? same?.runId;
		result = {
			...result,
			status: "timeout",
			error: `review still pending after ${deps.config.reviewTimeoutMs}ms${cause}`,
			...(runId ? { reviewId: runId } : {}),
		};
	}
	// Reviewer "muse" fixes in-process: after each non-passing review the Omp-backed
	// fixer applies the findings, commits them, and the new head is re-reviewed, until
	// the loop converges under its hard round cap. Every other reviewer keeps today's single review.
	let loop: MuseFixLoopOutcome | undefined;
	// Rounds already written to the persisted ship state during this loop
	// (identity-held), so a crash mid-loop resumes the cap count from
	// ship.rounds instead of resetting it, and the post-loop writes below
	// do not duplicate them.
	const persistedRounds = new Set<ReviewResult>();
	let fixerSkipped = false;
	if (
		usesMuseReviewer(deps.config) &&
		!reusedRound &&
		result.status === "completed" &&
		!reviewPasses(deps.config, result) &&
		status.state === "OPEN"
	) {
		// The fix loop restores, cleans and stages whole paths, so anything uncommitted would be lost or committed.
		const tree = deps.run(["git", "status", "--porcelain", "--untracked-files=normal"], { cwd });
		if (tree.exitCode !== 0 || tree.stdout.trim() !== "") fixerSkipped = true;
		else {
			// Persist the initial round before the loop starts and each
			// re-review as it lands: ship.rounds is file-backed (readShip
			// at stepReview entry), so a crash mid-loop resumes the cap
			// count from those recorded rounds instead of resetting it.
			// Cumulative per PR, seeded from this ship session's recorded
			// rounds before this run (the local lane's ledger, mirroring the
			// CI lane's startRound - 1), excluding `result` itself: `ship`
			// is the entry snapshot, and on re-entry after a crash `result`
			// may already be in it (the reused round - the same object), in
			// which case counting it here too would cap one round early,
			// since the loop counts `initial` itself. The pre-loop write
			// below persists `result` to the file but does not mutate this
			// snapshot, so this stays the pre-run count on the fresh path.
			// Explicit persisted flag by identity only (F-25): this path is
			// `!reusedRound`, so `result` is a fresh review object created
			// after the `ship` snapshot was read and cannot be a re-parsed
			// copy of a persisted round. Matching on at/headSha/status
			// falsely excluded a prior DISTINCT round for the same head at
			// the same ms, undercounting priorRounds by one past the cap.
			// Only an identical object is already persisted; the pre-loop
			// write then replaces that entry in place instead of appending.
			const alreadyPersisted = ship.rounds.some((round) => round === result);
			const priorRounds = alreadyPersisted ? ship.rounds.length - 1 : ship.rounds.length;
			if (
				!writeReviewRound(
					statePath,
					{ result, replaces: alreadyPersisted ? result : undefined },
					{ pending: undefined },
					deps.now(),
				)
			)
				return { ...stateWriteFailed(), ready: false };
			persistedRounds.add(result);
			loop = await runMuseFixLoop({
				// Same explicit resolution as the CI lane (no injection
				// on this lane): env ULTRATHINK_REVIEW_MAX_ROUNDS or the
				// shared default, fail-loud on a malformed value.
				maxRounds: resolveFixLoopMaxRounds(),
				priorRounds,
				run: deps.run,
				cwd,
				initial: result,
				headSha: status.headSha,
				now: deps.now,
				review: async (headSha) => {
					const round = await reviewWithMuse({
						run: deps.run,
						cwd,
						repo,
						prNumber: pr.number,
						headSha,
						timeoutMs: MUSE_REVIEW_TIMEOUT_MS,
						now: deps.now,
					});
					if (
						!writeReviewRound(statePath, { result: round }, { pending: undefined }, deps.now())
					)
						throw new FixLoopStateWriteError();
					persistedRounds.add(round);
					return round;
				},
				passes: (round) => reviewPasses(deps.config, round),
				detail: (round) =>
					round.error ??
					mergeGate({
						config: deps.config,
						status: { ...status, headSha: round.headSha ?? status.headSha },
						latest: round,
					}).reason,
			});
		}
		// F-15: a re-review round that could not be persisted surfaces as
		// the loop's terminal reason; convert it to the same controlled
		// state-write failure as the direct writes above, never a crash.
		if (loop?.stateWriteFailed) return { ...stateWriteFailed(), ready: false };
		if (loop?.reviewFailed) {
			// Generic re-review failure (F-18): propagate unscored. The stale
			// pre-fix round in loop.rounds must never be written or scored as
			// the current result; the initial round was already persisted
			// pre-loop, so only its attempts and the blocked phase are recorded.
			const reason = loop.reason ?? "review failed";
			if (!appendAttempts(statePath, loop.attempts, deps.now()))
				return { ...stateWriteFailed(), ready: false };
			if (
				!writeShip(
					statePath,
					{ phase: "blocked", blockedReason: reason, pending: undefined, reviewWaiver: undefined },
					deps.now(),
				)
			)
				return { ...stateWriteFailed(), ready: false };
			return {
				ok: false,
				ready: false,
				passed: false,
				blocked: true,
				status: "blocked",
				score: null,
				comments: [],
				reason,
				error: reason,
				next: `stop: ${reason}`,
			};
		}
		result = loop?.rounds.at(-1) ?? result;
	}
	const now = deps.now();
	const freshRounds = loop?.rounds ?? [result];
	const rounds: ReviewResult[] = reusedRound
		? [...ship.rounds.slice(0, -1), result]
		: [...ship.rounds, ...freshRounds];
	const gate = mergeGate({ config: deps.config, status, latest: result });
	const failedRounds = countFailedRounds(deps.config, rounds);
	const passed = reviewPasses(deps.config, result);
	// A failed or timed-out review is re-triggered up to reviewRetries times per head; `used` includes this one.
	const failure = isFailedReview(result)
		? result.status === "timeout"
			? "timed out"
			: "failed"
		: undefined;
	const used = failure ? failedHere.length + 1 : 0;
	const retries = deps.config.reviewRetries;
	const errorSuffix = result.error ? `: ${result.error}` : "";
	// A PR merged outside the flow is ready only for cleanup, and only when its review passed.
	const mergedPassing = status.state === "MERGED" && passed;
	const waiting =
		!gate.ok && status.state === "OPEN" && result.headSha === status.headSha && passed;
	const loopBlocked =
		loop !== undefined && loop.status === "blocked"
			? (loop.reason ?? "muse fix loop blocked")
			: undefined;
	const blockedReason =
		gate.ok || waiting || mergedPassing || loop?.status === "passed"
			? undefined
			: (loopBlocked ??
				(status.state === "MERGED"
					? MERGED_OUTSIDE
					: status.state === "CLOSED"
						? "PR closed without merge"
						: failure
							? used > retries
								? `Greptile review ${failure} ${used} times on ${status.headSha.slice(0, 7)} (ship.reviewRetries ${retries})${errorSuffix}`
								: undefined
							: failedRounds >= maxRounds
								? `max rounds reached: ${gate.reason}`
								: undefined));
	const phase =
		gate.ok || mergedPassing
			? "ready"
			: waiting
				? "pr-open"
				: blockedReason
					? "blocked"
					: "needs-fixes";
	let attempts = ship.attempts ?? [];
	if (!reusedRound) {
		const freshAttempts: ShipAttempt[] = loop?.attempts ?? [
			{
				at: now,
				step: "review",
				headSha: status.headSha,
				outcome:
					result.status === "failed" || result.status === "timeout"
						? result.status
						: passed
							? "passed"
							: "needs-fixes",
				score: result.score,
				detail: result.error ?? gate.reason,
			},
		];
		const logged = appendAttempts(statePath, freshAttempts, now);
		if (!logged) return { ...stateWriteFailed(), ready: false };
		attempts = logged.attempts ?? [...attempts, ...freshAttempts];
	}
	// The loop's intermediate rounds join the state's rounds before the final round below,
	// so every reviewed head is recorded; the final write carries the step's phase.
	if (loop !== undefined) {
		for (const round of loop.rounds.slice(0, -1)) {
			if (persistedRounds.has(round)) continue;
			if (!writeReviewRound(statePath, { result: round }, { pending: undefined }, now))
				return { ...stateWriteFailed(), ready: false };
		}
	}
	// The round is recorded before the stop comment: a failed write posts no comment for a stop the state lacks.
	if (
		!writeReviewRound(
			statePath,
			{
				result,
				replaces: reusedRound ? prior : persistedRounds.has(result) ? result : undefined,
			},
			{ phase, blockedReason, pending: undefined, reviewWaiver: undefined },
			now,
		)
	)
		return { ...stateWriteFailed(), ready: false };
	if (result.status === "completed") {
		// The review stage's audit: a merge of this head cites it in the phase record (LIFE-02).
		const audited = recordReviewAudit(
			deps.phaseLoopDir,
			readRecord(statePath)?.sessionId ?? "",
			result.headSha ?? status.headSha,
			passed,
			now,
		);
		if (audited !== undefined)
			return {
				ok: false,
				ready: false,
				error: audited,
				next: "fix the phase record so it can be written, then run review again",
			};
	}
	// REQ-MR-05: a terminal Muse verdict is published as a check run on the
	// reviewed head. A failed post is reported in the result, never swallowed;
	// the CI driver treats it as fatal, the local gate keeps its state record.
	let checkPost: { ok: boolean; error?: string } | undefined;
	if (usesMuseReviewer(deps.config) && !reusedRound) {
		const posted = postMuseCheck({
			run: deps.run,
			cwd,
			repo,
			headSha: result.headSha ?? status.headSha,
			review: result,
		});
		checkPost = posted.ok ? { ok: true } : { ok: false, error: posted.error };
	}
	let commented: boolean | undefined;
	if (blockedReason && status.state === "OPEN" && !reusedRound && ship.phase !== "blocked") {
		const body = stoppedComment({
			reason: blockedReason,
			score: result.score,
			failedRounds,
			findings: result.comments,
			attempts,
		});
		commented = github.comment(pr.number, body).ok;
	}
	const next = gate.ok
		? "run merge"
		: mergedPassing
			? "PR already merged: run merge to finish the cleanup"
			: waiting
				? prWaitNext(gate.reason)
				: blockedReason
					? `stop: ${blockedReason}`
					: failure
						? `Greptile review ${failure}${errorSuffix}; run review again to re-trigger it (retry ${used} of ${retries})`
						: fixerSkipped
							? `the local fixer needs a clean tree (commit, stash or remove local changes and untracked files); ${NEXT_FIX}`
							: NEXT_FIX;
	return {
		ok: true,
		ready: gate.ok || mergedPassing,
		passed,
		blocked: blockedReason !== undefined,
		reused: reusedRound,
		status: result.status,
		score: result.score,
		comments: result.comments,
		...(result.confidence !== undefined ? { confidence: result.confidence } : {}),
		...(result.model !== undefined ? { model: result.model } : {}),
		gate,
		round: rounds.length,
		failedRounds,
		maxRounds,
		next,
		...(commented === undefined ? {} : { commented }),
		...(checkPost === undefined ? {} : { checkPost }),
	};
}

/** One merge poll's outcome. */
type MergeStep =
	| {
			kind: "merged";
			headSha: string;
			score: number | null | undefined;
			method: ShipConfig["mergeMethod"];
			alreadyMerged: boolean;
	  }
	/** Clears on its own: poll again. `retry` marks a failed GitHub merge call. */
	| { kind: "transient"; reason: string; headSha?: string; retry?: boolean }
	/** Only a new commit and review fix it: back to the agent. */
	| { kind: "needs-agent"; reason: string; next: string; headSha: string }
	/** A human must act; `comment` posts the stopped comment (open PRs only). */
	| { kind: "blocked"; reason: string; headSha: string; comment: boolean }
	/** A passing Claude review waits for the operator's `--approve`; nothing is merged or recorded. */
	| { kind: "needs-approval"; headSha: string };

/** A merge-gate refusal after the review passed: pending CI and mergeability are retried, the rest go back to the agent. */
function classifyGateReason(reason: string, headSha: string): MergeStep {
	if (TRANSIENT_GATE[reason] === true) return { kind: "transient", reason, headSha };
	return {
		kind: "needs-agent",
		reason,
		next: GATE_NEXT[reason] ?? `${reason}; run review again`,
		headSha,
	};
}

/** A failed GitHub merge: refused for good (a human must act), fixable by the agent with a new commit, or retried. */
function classifyMergeError(error: string, headSha: string): MergeStep {
	const transient = {
		kind: "transient",
		reason: `merge failed: ${error}`,
		headSha,
		retry: true,
	} as const;
	if (TRANSIENT_MERGE_ERROR.test(error)) return transient;
	if (TERMINAL_MERGE_ERROR.test(error))
		return { kind: "blocked", reason: `merge refused by GitHub: ${error}`, headSha, comment: true };
	if (AGENT_MERGE_ERROR.test(error))
		return { kind: "needs-agent", reason: error, next: `${error}; run review again`, headSha };
	return transient;
}

/** Why the stored review alone refuses the merge (none, or not passing), or undefined when it passed or is waived. No GitHub read. */
function storedReviewRefusal(
	config: ShipConfig,
	latest: ReviewResult | undefined,
	url: string,
	waiver?: ReviewWaiver,
): string | undefined {
	// Captured before the guard, whose false branch narrows `waiver` away: a non-waiving waiver's head still names the gated head below.
	const waiverHeadSha = waiver?.headSha;
	if (isReviewWaiver(config, waiver)) return undefined;
	if (latest && reviewPasses(config, latest)) return undefined;
	// The review side of the gate alone: a mergeable, check-free stand-in for the PR at the stored head.
	const standIn: PrStatus = {
		state: "OPEN",
		headSha: latest?.headSha ?? waiverHeadSha ?? "",
		mergeable: "MERGEABLE",
		checks: "none",
		url,
	};
	return mergeGate({ config, status: standIn, latest, waiver }).reason;
}

/** The phase record id of the review of `headSha`: the audit a merge of that head cites (LIFE-02). */
const reviewRecordId = (headSha: string): string => `review:${headSha}`;

/** The phase record id of the reviewer-"none" waiver for `headSha`; distinct from a review, so no completed round is implied. */
const reviewWaiverRecordId = (headSha: string): string => `review-waiver:${headSha}`;

/**
 * After a merge, cleans up a completed, audited phase record. A record without a close, or one already
 * cleaned up, is skipped: a PR merged outside this flow does not make `cleanupPhaseLoop` a failure.
 */
function cleanupPhaseRecord(deps: ShipDeps, statePath: string, now: number): Output {
	const sessionId = readRecord(statePath)?.sessionId ?? "";
	if (!sessionId) return { phaseCleanup: "skipped" };
	const store = deps.phaseLoopStore ?? fileStore(deps.phaseLoopDir);
	try {
		const loaded = store.load(sessionId);
		if (loaded.status !== "found") return { phaseCleanup: "skipped" };
		if (loaded.record.closedBy === undefined || loaded.record.cleanedUpAt !== undefined)
			return { phaseCleanup: "skipped" };
		cleanupPhaseLoop(store, sessionId, "ship", new Date(now).toISOString(), {
			actor: "ship",
			reason: "merge completed",
			allowedActors: ["ship"],
		});
		return {
			phaseCleanup: "completed",
			phaseCleanupBy: "ship",
			phaseCleanupReason: "merge completed",
		};
	} catch (error) {
		if (error instanceof FsmError && error.kind === "rejection") return { phaseCleanup: "skipped" };
		return { phaseCleanupError: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * The review stage's audit (LIFE-02): records the completed review of `headSha` in the phase record, passed or not, so
 * a merge of that head can cite it. Returns why it was not recorded, or undefined when it was.
 */
function recordReviewAudit(
	dir: string,
	sessionId: string,
	headSha: string,
	passed: boolean,
	at: number,
): string | undefined {
	if (!sessionId) return "session id missing from the state file";
	try {
		const outcome = recordAudit(
			sessionId,
			{
				id: reviewRecordId(headSha),
				kind: "validation",
				result: passed ? "pass" : "fail",
				recordedAt: new Date(at).toISOString(),
				evidenceRef: reviewRecordId(headSha),
			},
			fileStore(dir),
			{
				at: new Date(at).toISOString(),
				source: "ship",
				traceId: `${sessionId}:recordAudit(${reviewRecordId(headSha)})`,
				recordRefusals: true,
			},
		);
		return outcome.accepted ? undefined : outcome.refusals.join("; ");
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return `phase record unavailable: ${detail}`;
	}
}

/**
 * The waiver stage's phase audit: records the reviewer-"none" waiver for `headSha` under `review-waiver:<sha>`,
 * so a merge of that head cites the waiver - not a fabricated completed review. The audit's "pass" result means
 * the waiver was recorded; its distinct id keeps it from ever being read as a review result.
 */
function recordReviewWaiverAudit(
	dir: string,
	sessionId: string,
	headSha: string,
	at: number,
): string | undefined {
	if (!sessionId) return "session id missing from the state file";
	try {
		const outcome = recordAudit(
			sessionId,
			{
				id: reviewWaiverRecordId(headSha),
				kind: "validation",
				result: "pass",
				recordedAt: new Date(at).toISOString(),
				evidenceRef: reviewWaiverRecordId(headSha),
			},
			fileStore(dir),
			{
				at: new Date(at).toISOString(),
				source: "ship",
				traceId: `${sessionId}:recordAudit(${reviewWaiverRecordId(headSha)})`,
				recordRefusals: true,
			},
		);
		return outcome.accepted ? undefined : outcome.refusals.join("; ");
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return `phase record unavailable: ${detail}`;
	}
}

/** What a merge confirmation is checked against: the session's record, the reviewed head, and the owner override if given. */
interface PhaseMergeInput {
	cwd: string;
	dir: string;
	sessionId: string;
	headSha: string;
	now: number;
	override: ShipOverride | undefined;
	/** Explicit reviewer-"none" waiver for this head, when the config still selects "none". */
	waiver?: ReviewWaiver;
	store?: PhaseLoopStore;
}

/**
 * The phase record gates the merge: the session's record confirms a reviewed head once, and a head that moved after that
 * confirmation is blocked for a human. The close cites the audit the review stage recorded for the head, or, with an owner
 * override, the override, which the record keeps with its reason. The close's connection is the record's
 * runtimeSessionId, which an accepted attempt under this session wrote. An unreadable or unwritable record
 * blocks, so GitHub is never asked to merge on a record the CLI could not read or write.
 */
function confirmPhaseMerge(input: PhaseMergeInput): MergeStep | undefined {
	const { cwd, dir, sessionId, headSha, now, override, waiver } = input;
	const blocked = (reason: string): MergeStep => ({
		kind: "blocked",
		reason,
		headSha,
		comment: false,
	});
	if (!sessionId) return blocked("session id missing from the state file");
	const recordId = reviewRecordId(headSha);
	const waiverId = reviewWaiverRecordId(headSha);
	const decisionId = `override:${headSha}`;
	const store = input.store ?? fileStore(dir);
	try {
		const stored = store.load(sessionId);
		if (stored.status === "quarantined")
			return blocked(`phase record is corrupt; set aside at ${stored.quarantinedAs}`);
		// LIFE-05: a human_needed phase whose verification was written after its settle-time record is opened here,
		// before the same-head check below, so a re-merge of a confirmed head sees the entries too. This reconcile is the
		// only caller that records on a Ship-closed loop.
		openHtilEntries(
			cwd,
			sessionId,
			store,
			{ afterShip: true, severity: "high" },
			{
				at: new Date(now).toISOString(),
				source: "ship",
				traceId: `${sessionId}:open(HTIL)`,
			},
		);
		const reconciled = store.load(sessionId);
		const record = reconciled.status === "found" ? reconciled.record : undefined;
		const closedBy = record?.closedBy;
		if (closedBy !== undefined) {
			if (
				closedBy.recordId === recordId ||
				closedBy.recordId === decisionId ||
				closedBy.recordId === waiverId
			) {
				const open = (record?.humanItems ?? []).filter((item) => item.state === "open");
				if (open.length === 0) return undefined;
				const reason = open.map((item) => `open HTIL entry ${item.id}`).join("; ");
				return {
					kind: "needs-agent",
					reason,
					next: `${reason}; resolve it in the phase record, then run merge again`,
					headSha,
				};
			}
			return blocked(
				`phase was confirmed for ${closedBy.recordId}; the head moved, so a human must confirm ${recordId}`,
			);
		}
		const afterVerify = record?.phaseOrder.at(-1) === "Verify";
		let closing: ShipConfirmationInput;
		if (override !== undefined) {
			closing = {
				afterVerify,
				override: {
					decisionId,
					owner: override.owner,
					decidedAt: new Date(now).toISOString(),
					reason: override.reason,
				},
			};
		} else if (waiver?.reviewer === "none" && waiver.headSha === headSha) {
			const audit = record?.audits?.find((item) => item.id === waiverId);
			if (audit === undefined || audit.result !== "pass") {
				const reason =
					audit === undefined
						? `no recorded review waiver for ${waiverId}`
						: `review waiver ${waiverId} did not pass`;
				return { kind: "needs-agent", reason, next: `${reason}; run review again`, headSha };
			}
			closing = { afterVerify, audit, auditId: waiverId, evidenceRef: waiverId };
		} else {
			const audit = record?.audits?.find((item) => item.id === recordId);
			if (audit === undefined || audit.result !== "pass") {
				const reason =
					audit === undefined
						? `no recorded audit for ${recordId}`
						: `audit ${recordId} did not pass`;
				return { kind: "needs-agent", reason, next: `${reason}; run review again`, headSha };
			}
			closing = { afterVerify, audit, auditId: recordId, evidenceRef: recordId };
		}
		// The close is connected only when this session's record carries the runtime marker an accepted attempt wrote.
		const outcome = confirmShip(
			sessionId,
			closing,
			() => record?.runtimeSessionId === sessionId,
			store,
			{
				at: new Date(now).toISOString(),
				source: "ship",
				traceId: `${sessionId}:confirmShip`,
				recordRefusals: true,
			},
		);
		if (outcome.accepted) return undefined;
		const reason = outcome.refusals.join("; ");
		return {
			kind: "needs-agent",
			reason,
			next: `${reason}; resolve it in the phase record, then run merge again`,
			headSha,
		};
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		if (error instanceof FsmError && error.kind === "transient")
			return {
				kind: "transient",
				reason: `phase record unavailable: ${detail}`,
				headSha,
				retry: true,
			};
		return blocked(`phase record unavailable: ${detail}`);
	}
}

/**
 * One merge poll: merges only when the latest review passed for the PR's exact head commit. A closed PR, or one merged
 * outside the flow, blocks; a stored review that does not pass goes back to the agent and never waits, even when the
 * PR cannot be read.
 */
function coderabbitHead(
	github: Github,
	prNumber: number,
	headSha: string,
	opts: ReviewThreadsOptions,
): HeadReview {
	return (
		github.coderabbitReviewed?.(prNumber, headSha, opts) ?? {
			ok: false,
			error: "cannot verify that CodeRabbit reviewed this head",
		}
	);
}

function mergeOnce(
	config: ShipConfig,
	github: Github,
	ship: ShipState,
	pr: PrRef,
	confirm: (headSha: string) => MergeStep | undefined,
	ciUnregistered: (headSha: string, checks: PrStatus["checks"]) => boolean,
	threadOpts?: ReviewThreadsOptions,
	approved = false,
): MergeStep {
	let latest = ship.rounds.at(-1);
	const waiver = ship.reviewWaiver;
	// After a recorded merge the stored review no longer matters: an unreadable PR is simply retried for the cleanup.
	const refusal =
		ship.phase === "merged" ? undefined : storedReviewRefusal(config, latest, pr.url, waiver);
	const status = github.prStatus(pr.number);
	if (!status) {
		if (!refusal) return { kind: "transient", reason: "could not read PR status" };
		return {
			kind: "needs-agent",
			reason: refusal,
			next: `${refusal}; run review again`,
			headSha: latest?.headSha ?? waiver?.headSha ?? "",
		};
	}
	const headSha = status.headSha;
	if (status.state === "CLOSED")
		return { kind: "blocked", reason: "PR closed without merge", headSha, comment: false };
	if (status.state === "MERGED") {
		// Cleanup only for a merge this flow made or one whose exact head passed review; anything else is reported, never recorded.
		if (
			ship.phase === "merged" ||
			((latest?.headSha === headSha || isReviewWaiver(config, waiver, headSha)) && !refusal)
		) {
			return {
				kind: "merged",
				headSha,
				score: latest?.score,
				method: config.mergeMethod,
				alreadyMerged: true,
			};
		}
		return { kind: "blocked", reason: MERGED_OUTSIDE, headSha, comment: false };
	}
	// Asked on every poll, so checks that appear in between restart the absence clock.
	const awaitingCi = ciUnregistered(headSha, status.checks);
	const waived = isReviewWaiver(config, waiver, headSha);
	if (!waived) {
		if (refusal || !latest) {
			const reason = refusal ?? "no review has run";
			return { kind: "needs-agent", reason, next: `${reason}; run review again`, headSha };
		}
		if (latest.headSha !== headSha) {
			const reason = "PR head changed since last review";
			return { kind: "needs-agent", reason, next: `${reason}; run review again`, headSha };
		}
		if (latest.source === "pr") {
			const head: HeadReview =
				config.reviewer === "coderabbit"
					? coderabbitHead(github, pr.number, headSha, threadOpts ?? {})
					: { ok: true, reviewed: true };
			// Merge on the PR's current threads, never on the stored snapshot; an unreadable thread list refuses this poll.
			const threads = github.reviewThreads(pr.number, {
				...(threadOpts ?? {}),
				provider: config.reviewer === "coderabbit" ? "coderabbit" : "greptile",
			});
			if (!threads.ok)
				return {
					kind: "transient",
					reason: `could not read review threads: ${threads.error}`,
					headSha,
				};
			const comments = openThreadComments(threads.threads);
			if (comments.length === 0 && !(head.ok && head.reviewed)) {
				const reason = head.ok
					? "CodeRabbit has not finished reviewing this head"
					: `could not verify the CodeRabbit review: ${head.error}`;
				return { kind: "transient", reason, headSha };
			}
			latest = {
				...latest,
				comments,
				...(latest.verdict !== undefined
					? { verdict: (comments.length === 0 ? "pass" : "fail") as "pass" | "fail" }
					: {}),
			};
		}
	}
	const gate = mergeGate({ config, status, latest, waiver: waived ? waiver : undefined });
	if (!reviewPasses(config, latest, waived ? waiver : undefined))
		return {
			kind: "needs-agent",
			reason: gate.reason,
			next: `${gate.reason}; run review again`,
			headSha,
		};
	if (!gate.ok) return classifyGateReason(gate.reason, headSha);
	if (awaitingCi) return { kind: "transient", reason: "no CI checks reported yet", headSha };
	// A passing local-CLI review (Claude or Muse) never merges on its own: the operator approves the merge with --approve.
	if (usesLocalReviewer(config) && !approved) return { kind: "needs-approval", headSha };
	// The phase record gates the merge: this head is confirmed there before GitHub is asked to merge.
	const refused = confirm(headSha);
	if (refused) return refused;
	const allowed = github.mergeMethods();
	const method =
		allowed.length > 0 && !allowed.includes(config.mergeMethod)
			? (allowed[0] ?? config.mergeMethod)
			: config.mergeMethod;
	const merged = github.merge({ number: pr.number, method, headSha });
	if (merged.ok)
		return { kind: "merged", headSha, score: latest?.score ?? null, method, alreadyMerged: false };
	return classifyMergeError(merged.error ?? "unknown", headSha);
}

/** Stops the ship: phase blocked, a "blocked" attempt, and on an open PR the stopped comment once. */
function blockMerge(
	ctx: Ctx,
	github: Github,
	ship: ShipState,
	pr: PrRef,
	block: { reason: string; headSha: string; comment: boolean },
	now: number,
): Output & { ok: boolean } {
	const { deps, statePath } = ctx;
	const attempt: ShipAttempt = {
		at: now,
		step: "merge",
		headSha: block.headSha,
		outcome: "blocked",
		detail: block.reason,
	};
	const logged = appendAttempts(statePath, [attempt], now);
	// The stop is recorded before its comment: a failed write posts nothing for a stop the state lacks.
	// A later merge of this head (after a new review) starts a fresh bound instead of blocking again at once.
	const recorded = writeShip(
		statePath,
		{ phase: "blocked", blockedReason: block.reason, waiting: undefined },
		now,
	);
	if (!logged || !recorded)
		return { ...stateWriteFailed(), merged: false, blocked: true, reason: block.reason };
	const attempts = logged.attempts ?? [...(ship.attempts ?? []), attempt];
	let commented: boolean | undefined;
	if (block.comment && ship.phase !== "blocked") {
		const body = stoppedComment({
			reason: block.reason,
			score: ship.rounds.at(-1)?.score,
			failedRounds: countFailedRounds(deps.config, ship.rounds),
			findings: [],
			attempts,
		});
		commented = github.comment(pr.number, body).ok;
	}
	return {
		ok: false,
		merged: false,
		blocked: true,
		reason: block.reason,
		next: `stop: ${block.reason}`,
		...(commented === undefined ? {} : { commented }),
	};
}

/** After the merge (by this flow or already on GitHub): branch cleanup, phase merged, a "merged" attempt. */
function finishMerge(
	ctx: Ctx,
	github: Github,
	ship: ShipState,
	pr: PrRef,
	merged: Extract<MergeStep, { kind: "merged" }>,
	now: number,
): Output & { ok: boolean } {
	const { deps, statePath } = ctx;
	const cleanup: Output = {};
	if (deps.config.deleteBranch) {
		const deleted = github.deleteRemoteBranch(pr.head, merged.headSha);
		// The merged head lets syncBase delete a squash/rebase-merged branch whose tip is exactly what landed.
		const synced = github.syncBase({ base: pr.base, branch: pr.head, headSha: merged.headSha });
		Object.assign(cleanup, { remoteDeleted: deleted.ok, synced: synced.ok });
		if (deleted.error) cleanup.deleteError = deleted.error;
		if (synced.error) cleanup.syncError = synced.error;
	} else {
		// The remote branch stays, so only the local copy goes, and only when its tip is exactly what landed.
		const local = github.deleteLocalBranch({ branch: pr.head, headSha: merged.headSha });
		if (!local.ok) cleanup.localBranch = `error: ${local.error}`;
		else cleanup.localBranch = local.kept === undefined ? "deleted" : `kept: ${local.kept}`;
	}
	const detail = merged.alreadyMerged ? { detail: "PR already merged" } : {};
	const logged = appendAttempts(
		statePath,
		[
			{
				at: now,
				step: "merge",
				headSha: merged.headSha,
				outcome: "merged",
				score: merged.score,
				...detail,
			},
		],
		now,
	);
	const recorded = writeShip(
		statePath,
		{ phase: "merged", mergedAt: ship.mergedAt ?? now, waiting: undefined },
		now,
	);
	const phaseCleanup = logged && recorded ? cleanupPhaseRecord(deps, statePath, now) : undefined;
	const { method } = merged;
	const outcome: Output = {
		merged: true,
		alreadyMerged: merged.alreadyMerged,
		pr,
		method,
		...(method !== deps.config.mergeMethod
			? { methodSubstituted: `${deps.config.mergeMethod} not allowed; used ${method}` }
			: {}),
		...cleanup,
		...(phaseCleanup ?? {}),
	};
	// The merge already happened on GitHub: a failed write is reported with the merge, not as a failed merge.
	if (!logged || !recorded)
		return {
			...outcome,
			ok: false,
			error: MERGED_STATE_WRITE_ERROR,
			next: NEXT_MERGED_STATE_WRITE,
		};
	return { ...outcome, ok: true, next: "run ultrathink-sync" };
}

/**
 * Merges once the latest review passed for the PR's exact head, retrying transient refusals (pending CI, uncomputed
 * mergeability, unreadable PR state, transient GitHub errors) within `budgetMs`, and blocking after
 * `ship.mergeTimeoutMs` on one head commit.
 */
async function stepMerge(
	ctx: Ctx,
	budgetMs: number = ctx.deps.config.waitMs,
): Promise<Output & { ok: boolean }> {
	const { deps, statePath, cwd } = ctx;
	const { config } = deps;
	if (!config.autoMerge) return { ok: false, merged: false, reason: "autoMerge disabled" };
	const ship = readShip(statePath);
	const pr = ship?.pr;
	if (!pr) return { ok: false, merged: false, reason: "no PR; run pr first" };
	const github = deps.github(cwd);
	const started = deps.now();
	const sessionId = readRecord(statePath)?.sessionId ?? "";
	const confirm = (headSha: string) =>
		confirmPhaseMerge({
			cwd,
			dir: deps.phaseLoopDir,
			sessionId,
			headSha,
			now: deps.now(),
			override: ctx.override,
			waiver: config.reviewer === "none" ? ship.reviewWaiver : undefined,
			store: deps.phaseLoopStore,
		});
	let waiting = ship.waiting;
	let delay = config.pollMs;
	// True while "no checks" may only mean GitHub has not registered them yet, or when that cannot be recorded.
	const ciUnregistered = (headSha: string, checks: PrStatus["checks"]): boolean => {
		const now = deps.now();
		const same = waiting?.headSha === headSha ? waiting : undefined;
		const since = checks === "none" ? (same?.noChecksSince ?? now) : undefined;
		if (since !== same?.noChecksSince) {
			// Kept only once written, so a failed write is retried and never ages into an established absence.
			const next = { headSha, since: same?.since ?? now, noChecksSince: since };
			if (!writeShip(statePath, { waiting: next }, now)) return true;
			waiting = next;
		}
		return since !== undefined && now - since < NO_CHECKS_MIN_MS;
	};
	for (let polls = 1; ; polls++) {
		const step = mergeOnce(
			config,
			github,
			ship,
			pr,
			confirm,
			ciUnregistered,
			{ deadlineMs: started + budgetMs, now: deps.now },
			ctx.approve,
		);
		const now = deps.now();
		if (step.kind === "merged") return finishMerge(ctx, github, ship, pr, step, now);
		if (step.kind === "blocked") return blockMerge(ctx, github, ship, pr, step, now);
		if (step.kind === "needs-approval")
			return {
				ok: false,
				merged: false,
				reason: "needs human approval",
				pr,
				next: `needs human approval: ${pr.url}; review the PR, then run merge with --approve`,
			};
		if (step.kind === "needs-agent") {
			const logged = appendAttempts(
				statePath,
				[
					{
						at: now,
						step: "merge",
						headSha: step.headSha,
						outcome: "needs-agent",
						detail: step.reason,
					},
				],
				now,
			);
			if (!logged) return { ...stateWriteFailed(), merged: false };
			return { ok: false, merged: false, reason: step.reason, next: step.next };
		}
		// An unreadable PR status has no head: count against the reviewed head, never a stale persisted `waiting` head.
		const headSha = step.headSha ?? ship.rounds.at(-1)?.headSha ?? waiting?.headSha ?? "";
		if (
			step.retry &&
			!appendAttempts(
				statePath,
				[{ at: now, step: "merge", headSha, outcome: "retry", detail: step.reason }],
				now,
			)
		)
			return { ...stateWriteFailed(), merged: false };
		if (waiting?.headSha !== headSha) {
			waiting = { headSha, since: now };
			if (!writeShip(statePath, { waiting }, now)) return { ...stateWriteFailed(), merged: false };
		}
		const waitedMs = now - waiting.since;
		if (waitedMs >= config.mergeTimeoutMs) {
			const reason = `merge still not possible after ${minutes(waitedMs)} min on ${headSha.slice(0, 7)}: ${step.reason}`;
			return blockMerge(ctx, github, ship, pr, { reason, headSha, comment: true }, now);
		}
		const remaining = budgetMs - (now - started);
		if (remaining <= 0) {
			const detail = `${step.reason} (${polls} poll(s))`;
			if (
				!appendAttempts(
					statePath,
					[{ at: now, step: "merge", headSha, outcome: "waiting", detail }],
					now,
				)
			)
				return { ...stateWriteFailed(), merged: false };
			const progress = `waited ${minutes(waitedMs)} of ${minutes(config.mergeTimeoutMs)} min on this commit`;
			return {
				ok: false,
				merged: false,
				waiting: true,
				reason: step.reason,
				polls,
				waitedMs,
				next: `run merge again: ${step.reason} (${progress}; it keeps retrying until the PR merges)`,
			};
		}
		await deps.sleep(Math.min(delay, remaining));
		delay = Math.min(delay * 1.5, MAX_POLL_MS);
	}
}

/**
 * The owner allowlist (`ship.owners`, user files only): an owner decision names only a listed owner. `resolve --owner`
 * and `--owner-override` both check it before any stage or record write. Undefined when the owner may decide.
 */
function ownerRefusal(owners: readonly string[], owner: string): string | undefined {
	if (owners.includes(owner.trim())) return undefined;
	const none = owners.length === 0 ? "; no owner is configured" : "";
	return `owner "${owner}" is not in ship.owners in your user config${none}`;
}

/**
 * Resolves the phase's open HTIL entry `verification:<phase directory>` (LIFE-05) with the owner's evidence and the
 * time. An entry that is not open is refused and nothing is written.
 */
function stepResolve(ctx: Ctx, resolution: Resolution | undefined): Output {
	const { deps, statePath } = ctx;
	if (resolution === undefined)
		return { ok: false, error: "resolve needs a phase, --owner and --evidence" };
	const { phase, owner, evidence } = resolution;
	const sessionId = readRecord(statePath)?.sessionId ?? "";
	if (!sessionId) return { ok: false, error: "session id missing from the state file" };
	const directory = findPhaseDirectory(phase, join(ctx.cwd, ".planning", "phases"));
	if (directory === null)
		return { ok: false, error: `no phase directory matches ${phase} under .planning/phases` };
	const entryId = verificationEntryId(directory);
	const resolvedAt = new Date(deps.now()).toISOString();
	try {
		const outcome = resolveHumanItem(
			sessionId,
			entryId,
			{ state: "done", evidenceId: evidence, resolvedBy: owner, resolvedAt },
			deps.phaseLoopStore ?? fileStore(deps.phaseLoopDir),
			{
				at: resolvedAt,
				source: "ship",
				traceId: `${sessionId}:resolve(HTIL ${entryId})`,
				recordRefusals: true,
			},
		);
		if (!outcome.accepted) return { ok: false, entryId, error: outcome.refusals.join("; ") };
		return { ok: true, entryId, resolvedBy: owner, resolvedAt, next: "run merge" };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, entryId, error: `phase record unavailable: ${detail}` };
	}
}

/** The owner's repair input: the phase the owner names, the session whose record is repaired, and the owner's reason. */
interface RepairInput {
	deps: ShipDeps;
	cwd: string;
	phase: string;
	sessionId: string;
	reason: string;
}

/**
 * The owner's repair (F5) of a phase record written before the runtime marker. Sets
 * runtimeSessionId to the session and keeps the owner's reason and time as runtimeRepair. Refused, and nothing written,
 * unless the record exists, has no marker yet, is at Verify, and names --phase when it names a phase. A record names
 * its phases through its verification entries (verificationEntryId).
 */
function stepRepairRuntime(input: RepairInput): Output {
	const { deps, cwd, phase, sessionId, reason } = input;
	const dir = deps.phaseLoopDir;
	const store = deps.phaseLoopStore ?? fileStore(dir);
	const refuse = (error: string): Output => ({ ok: false, error: `${error}; nothing repaired` });
	try {
		const outcome = store.load(sessionId);
		if (outcome.status === "absent") return refuse(`no phase record for session ${sessionId}`);
		if (outcome.status === "quarantined")
			return refuse(`phase record is corrupt; set aside at ${outcome.quarantinedAs}`);
		const { record } = outcome;
		if (record.runtimeSessionId !== undefined)
			return refuse(`phase record already has the runtime marker ${record.runtimeSessionId}`);
		const last = record.phaseOrder.at(-1);
		if (last !== "Verify")
			return refuse(`the record is not at Verify: last recorded phase is ${last ?? "none"}`);
		const named = record.humanItems.filter((item) => item.id.startsWith("verification:"));
		if (named.length > 0) {
			const directory = findPhaseDirectory(phase, join(cwd, ".planning", "phases"));
			if (directory === null)
				return refuse(`no phase directory matches ${phase} under .planning/phases`);
			if (!named.some((item) => item.id === verificationEntryId(directory)))
				return refuse(`the record names ${named.map((item) => item.id).join(", ")}, not ${phase}`);
		}
		const repairedAt = new Date(deps.now()).toISOString();
		const repairOutcome = repairRuntimeMarker(
			store,
			sessionId,
			{ reason, at: repairedAt },
			{
				at: repairedAt,
				source: "ship",
				traceId: `${sessionId}:repairRuntime`,
				recordRefusals: true,
			},
		);
		if (!repairOutcome.accepted) return refuse(repairOutcome.refusals.join("; "));
		return { ok: true, sessionId, phase, repairedAt, next: "run merge" };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `phase record unavailable: ${detail}` };
	}
}
/**
 * Read-only check of a session's phase record (no writes): loads via
 * `fileStore(deps.phaseLoopDir)` + `restorePhaseLoop` and checks transition-seq
 * contiguity (seqs run without gaps or duplicates over the bounded ring, accounting
 * for eviction via `transitionStats`), `transitionStats` internal consistency
 * (`attempts == accepted + refused`; when `transitionSeq` is present,
 * `stats.attempts == transitionSeq`), and quarantined-vs-found reporting. Always
 * exits 0; only usage errors exit 2.
 */
function stepVerifyPhase(input: { deps: ShipDeps; sessionId: string }): Output {
	const { deps, sessionId } = input;
	const store = deps.phaseLoopStore ?? fileStore(deps.phaseLoopDir);
	let report: RestoreReport;
	try {
		report = restorePhaseLoop(store, sessionId);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			verified: false,
			sessionId,
			checks: [{ name: "record-readable", ok: false, detail }],
		};
	}
	if (report.quarantined)
		return {
			ok: false,
			verified: false,
			sessionId,
			quarantined: true,
			quarantinedAs: report.quarantinedAs ?? "",
			checks: [
				{
					name: "record-readable",
					ok: false,
					detail: `phase record is corrupt; set aside at ${report.quarantinedAs ?? ""}`,
				},
			],
		};
	if (!report.restored)
		return {
			ok: false,
			verified: false,
			sessionId,
			checks: [
				{
					name: "record-present",
					ok: false,
					detail: `no phase record for session ${sessionId}`,
				},
			],
		};
	const { state } = report;
	const transitions = state.transitions ?? [];
	const seqs = transitions
		.map((item) => item.seq)
		.filter((seq): seq is number => typeof seq === "number");
	const stats = state.transitionStats;
	const seqCheck =
		seqs.length === 0
			? {
					name: "transition-seq-contiguous",
					ok: true,
					detail: "no sequenced transitions recorded",
				}
			: (() => {
					const sorted = [...seqs].sort((a, b) => a - b);
					const duplicates = sorted.filter((seq, index) => index > 0 && seq === sorted[index - 1]);
					const total = stats?.attempts ?? state.transitionSeq ?? sorted[sorted.length - 1] ?? 0;
					const start = total - sorted.length + 1;
					const expected =
						Number.isInteger(total) && total >= sorted.length && start >= 1
							? Array.from({ length: sorted.length }, (_, index) => start + index)
							: Array.from({ length: sorted.length }, (_, index) => index + 1);
					const missing = expected.filter((seq) => !sorted.includes(seq));
					const extra = sorted.filter((seq) => !expected.includes(seq));
					const ok = duplicates.length === 0 && missing.length === 0 && extra.length === 0;
					return {
						name: "transition-seq-contiguous",
						ok,
						...(ok
							? { detail: `seqs ${sorted[0]}..${sorted[sorted.length - 1]} contiguous` }
							: {
									detail: [
										...(missing.length > 0 ? [`missing seq ${missing.join(", ")}`] : []),
										...(extra.length > 0 ? [`unexpected seq ${extra.join(", ")}`] : []),
										...(duplicates.length > 0
											? [`duplicate seq ${[...new Set(duplicates)].join(", ")}`]
											: []),
									].join("; "),
								}),
					};
				})();
	const statsCheck =
		stats === undefined
			? { name: "transition-stats-consistent", ok: true, detail: "no cumulative stats recorded" }
			: (() => {
					const sumOk = stats.attempts === stats.accepted + stats.refused;
					const seqOk = state.transitionSeq === undefined || stats.attempts === state.transitionSeq;
					const ok = sumOk && seqOk;
					return {
						name: "transition-stats-consistent",
						ok,
						...(ok
							? {
									detail: `attempts ${stats.attempts} = accepted ${stats.accepted} + refused ${stats.refused}`,
								}
							: {
									detail: [
										...(sumOk
											? []
											: [
													`attempts ${stats.attempts} != accepted ${stats.accepted} + refused ${stats.refused}`,
												]),
										...(seqOk
											? []
											: [`attempts ${stats.attempts} != transitionSeq ${state.transitionSeq}`]),
									].join("; "),
								}),
					};
				})();
	const checks = [
		{ name: "record-present", ok: true, detail: "phase record found" },
		seqCheck,
		statsCheck,
	];
	const ok = checks.every((check) => check.ok);
	return { ok, verified: ok, sessionId, checks };
}

async function stepRun(ctx: Ctx): Promise<Output> {
	const { config } = ctx.deps;
	const started = ctx.deps.now();
	const assess = await stepAssess(ctx);
	if (assess.error !== undefined) return { ok: false, assess, next: NEXT_STATE_WRITE };
	if (!assess.done)
		return { ok: true, assess, next: "task not done: finish the listed gaps, then run again" };
	const pr = await stepPr(ctx);
	if (!pr.ok)
		return { ok: false, assess, pr, next: String(pr.next ?? `stop: ${String(pr.reason)}`) };
	const review = await stepReview(ctx);
	// A passed review merges now, or waits on the PR (CI, mergeability) inside the merge loop; blocked means closed.
	const passed = review.ready || (review.passed === true && review.blocked !== true);
	if (!passed || !config.autoMerge) {
		const next = review.ready
			? "autoMerge disabled: merge manually"
			: (review.next ?? `stop: ${String(review.reason)}`);
		return { ok: review.ok !== false && review.blocked !== true, assess, pr, review, next };
	}
	const merge = await stepMerge(ctx, Math.max(0, config.waitMs - (ctx.deps.now() - started)));
	const next = merge.ok
		? "run ultrathink-sync"
		: String(merge.next ?? `stop: ${String(merge.reason)}`);
	return { ok: merge.ok, assess, pr, review, merge, next };
}

/**
 * Binding writes are confined to session state files: the canonical state path must sit directly in a
 * real (non-symlink) `sessions` directory. Fail closed on any lstat/realpath error (missing dir/file,
 * EACCES, ELOOP, ...): bind/mark-merged require an existing state file, so a missing path is refused,
 * never passed through. The realpath containment check catches a symlinked file or parent component
 * that resolves outside the canonical sessions directory.
 */
/** Trusted sessions root: only `<defaultStateDir>/sessions` (realpath). A directory merely named `sessions` anywhere else is not a sessions dir. */
// Pinned on first successful resolution per lexical path (realpath + dev/ino via an
// open fd) and never re-derived from the candidate pathname: a whole-call rename
// swap of the sessions dir fails the inode check until the real dir is restored.
// A pinned dir that was deleted (not renamed - /proc fd link shows "(deleted)")
// may be legitimately recreated and re-pinned.
interface SessionsPin {
	real: string;
	dev: number;
	ino: number;
	fd: number;
}
interface SessionsAnchor {
	dev: number;
	ino: number;
	real: string;
	pdev: number;
	pino: number;
	mac?: string;
}
/** Lexicals whose pin was proven deleted/replaced mid-invocation: latched failed for the rest of this invocation, never re-pinned to whatever now sits at the pathname (F-6). Cleared at the invocation boundary. */
const poisonedPins = new Set<string>();
function anchorMac(
	key: Buffer,
	core: { dev: number; ino: number; real: string; pdev: number; pino: number },
): string {
	return createHmac("sha256", key)
		.update(`${core.dev}:${core.ino}:${core.real}:${core.pdev}:${core.pino}`)
		.digest("hex");
}
const sessionsPins = new Map<string, SessionsPin>();
/** One-shot operator reset (F-5/F-6): consumed by the first successful re-anchor in an invocation, cleared at the invocation boundary in closeSessionsPins, so an inherited env var cannot re-anchor on every later swap. */
let anchorResetConsumed = false;
/** Pins from earlier calls with their fds retained (F-4): replacement needs fd deletion proof, which a renamed-aside (still linked) dir never gives - unlike the old unconditional dev/ino memory. */
const lastSessionsPins = new Map<string, SessionsPin>();
function retainLastPin(lexical: string, pin: SessionsPin, boundary = false): void {
	const prev = lastSessionsPins.get(lexical);
	if (prev && prev !== pin) {
		try {
			closeSync(prev.fd);
		} catch {
			/* already closed */
		}
	}
	lastSessionsPins.set(lexical, pin);
	if (boundary) lastPinAtBoundary.add(lexical);
	else lastPinAtBoundary.delete(lexical);
}
function closeSessionsPins(): void {
	for (const [lexical, pin] of sessionsPins) {
		if (pinWasDeleted(pin))
			provenDeletedPins.set(lexical, { dev: pin.dev, ino: pin.ino, boundary: true });
		// F-5: close the fd instead of retaining it in lastSessionsPins (leaked one fd
		// per distinct lexical for process life in long-lived importers). Deletion
		// proof, when any, is already captured in provenDeletedPins above.
		try {
			closeSync(pin.fd);
		} catch {
			/* already closed */
		}
		lastSessionsPins.delete(lexical);
		lastPinAtBoundary.delete(lexical);
	}
	// F-6: also close pins dropped mid-invocation into lastSessionsPins (missing/inode-changed pathname) - they are no longer in sessionsPins, so without this their fds leak past the invocation boundary, one per distinct lexical path.
	for (const [lexical, pin] of lastSessionsPins) {
		if (pinWasDeleted(pin))
			provenDeletedPins.set(lexical, { dev: pin.dev, ino: pin.ino, boundary: true });
		try {
			closeSync(pin.fd);
		} catch {
			/* already closed */
		}
	}
	lastSessionsPins.clear();
	lastPinAtBoundary.clear();
	sessionsPins.clear();
	poisonedPins.clear();
	// F-6: clear stale anchor-failure so a later symlink failure cannot surface it.
	sessionsPinFailure = undefined;
	// F-8: do NOT clear anchorResetConsumed here - the one-shot reset stays consumed
	// for the process while the env var remains set; runShip clears it only when the
	// env var is no longer "1" at invocation start (fresh operator action in a new process).
}
/** Operator-explicit anchor recovery (F-6): a legit delete/recreate or migration in a fresh process re-anchors only when the operator opts in for one run. */
function sessionsAnchorReset(): boolean {
	if (process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET !== "1") {
		anchorResetConsumed = false;
		return false;
	}
	return !anchorResetConsumed;
}
/** Lexicals whose retained last pin was retained at an invocation boundary (closeSessionsPins), not mid-invocation. */
const lastPinAtBoundary = new Set<string>();
/** Last anchor-failure reason from sessionsPin, surfaced to operators with the recovery hint (F-6). */
let sessionsPinFailure: string | undefined;
const ANCHOR_RECOVERY =
	"sessions anchor (.sessions-anchor.json) is missing, corrupt, or mismatched; recover by verifying the sessions directory is the legitimate one, removing .sessions-anchor.json if it is corrupt or mismatched, and re-running with ULTRATHINK_SESSIONS_ANCHOR_RESET=1; if the anchor key file (.sessions-anchor-<hash>.key in the state directory's parent) is wrong-mode or unreadable, repair it to mode 0600 or restore it from backup - do NOT delete the key file while sealed records or the .dir.json sidecar exist (deleting it destroys the trust root, bootstrap is then refused, and genuine seals under the old key are lost); for a deleted-and-recreated sessions directory keep the key and the sidecar: a sidecar exactly naming the current directory re-anchors under the existing key on reset, and removing the sidecar never substitutes for that proof (seals bind record content, not the directory); first anchoring with no key, no sidecar and no sealed records additionally requires the operator to set ULTRATHINK_SESSIONS_ANCHOR_BOOTSTRAP=1 alongside the reset flag";
/** Burns the one-shot anchor reset for this process (F-6): any surfaced/missing/symlink failure consumes it, so a long-lived importer's inherited env cannot later re-anchor an attacker-swapped mirror. */
function burnAnchorReset(): void {
	// Burn the one-shot reset for this process: a surfaced/missing/symlink
	// failure consumes it, so a later mirror swap in the same long-lived
	// process cannot re-anchor. Recovery needs a fresh operator action
	// (env unset at runShip start re-arms, then set again).
	// F-5: only an armed reset (env currently "1") can be burned. A failure
	// surfaced while the env var is unset burns nothing, so the documented
	// unset-then-set fresh operator action in this process can still re-arm
	// and re-anchor instead of seeing a stale consumed flag.
	if (process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET !== "1") {
		anchorResetConsumed = false;
		return;
	}
	anchorResetConsumed = true;
}
function sessionsFailureOutput(reason: string): Output {
	// Consume the failure so a later unrelated refusal in the same invocation cannot surface it (F-6).
	const failure = sessionsPinFailure;
	sessionsPinFailure = undefined;
	// F-6: surfacing a failure burns the one-shot reset for this process -
	// otherwise it stays armed until a successful pin and a later attacker
	// mirror (anchor deleted, dir swapped) could re-anchor and stick.
	// Recovery needs a fresh operator action (env unset, then set again).
	burnAnchorReset();
	return failure
		? { ok: false, done: false, reason: `${reason}: ${failure}`, next: failure }
		: { ok: false, done: false, reason };
}
/** Anchors (dev/ino) this process proved deleted via its fd; only boundary-proven deletions (boundary=true, recorded at an invocation end) may replace the persistent anchor - a deletion proven mid-invocation from an active pin never does (F-4). */
const provenDeletedPins = new Map<string, { dev: number; ino: number; boundary: boolean }>();
function anchorPath(lexical: string): string {
	return join(dirname(lexical), ".sessions-anchor.json");
}
/** F-4: sidecar of the anchor identity in the state dir's parent (with the key, outside the writable state/sessions dirs), MACed under the same key: a writer confined to those dirs can neither forge nor delete it, so a replacement sessions dir cannot impersonate the genuine dir's dev/ino after .sessions-anchor.json is deleted. */
function externalAnchorPath(lexical: string): string {
	return anchorKeyPath(lexical).replace(/\.key$/, ".dir.json");
}
/** Persistent anchor (F-7): null = absent, undefined = corrupt/unreadable (fail closed, never overwrite). */
function readAnchorAt(path: string, lexical: string): SessionsAnchor | null | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, (constants.O_RDONLY ?? 0) | (constants.O_NOFOLLOW ?? 0));
		const st = fstatSync(fd);
		if (constants.O_NOFOLLOW === undefined) {
			// F-8 fallback (e.g. Windows): bind the plain open to its lstat inode.
			try {
				const lst = lstatSync(path);
				if (lst.isSymbolicLink() || lst.dev !== st.dev || lst.ino !== st.ino) return undefined;
			} catch {
				return undefined;
			}
		}
		if (!st.isFile() || st.size > 4096) return undefined;
		const buf = Buffer.alloc(st.size);
		let off = 0;
		while (off < st.size) {
			const n = readSync(fd, buf, off, st.size - off, off);
			if (n <= 0) return undefined;
			off += n;
		}
		const parsed: unknown = JSON.parse(buf.toString("utf8", 0, off));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const { dev, ino, real, pdev, pino, mac } = parsed as SessionsAnchor;
		if (typeof dev !== "number" || typeof ino !== "number" || typeof real !== "string" || !real)
			return undefined;
		if (typeof pdev !== "number" || typeof pino !== "number" || typeof mac !== "string" || !mac)
			return undefined;
		// F-5: an unauthenticated (or legacy mac-less) anchor is never trusted.
		const key = readTrustedAnchorKey(lexical);
		if (!key) return undefined;
		const expected = Buffer.from(anchorMac(key, { dev, ino, real, pdev, pino }), "utf8");
		const given = Buffer.from(mac, "utf8");
		if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
		return { dev, ino, real, pdev, pino, mac };
	} catch (error) {
		return (error as { code?: string })?.code === "ENOENT" ? null : undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
function readAnchor(lexical: string): SessionsAnchor | null | undefined {
	return readAnchorAt(anchorPath(lexical), lexical);
}
function readExternalAnchor(lexical: string): SessionsAnchor | null | undefined {
	return readAnchorAt(externalAnchorPath(lexical), lexical);
}
function writeAnchorFile(
	target: string,
	lexical: string,
	anchor: SessionsAnchor,
	replace: boolean,
): boolean {
	// F-8: without O_NOFOLLOW (e.g. Windows) fall back to the O_EXCL temp
	// below (a fresh unique name, never a pre-existing symlink).
	// F-7: atomic temp+rename/link with full-write verification - never ftruncate the live anchor,
	// so a partial write or crash cannot leave a truncated anchor and concurrent readers never see one.
	const dir = dirname(target);
	const tmp = join(dir, `.sessions-anchor.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	let fd: number | undefined;
	let landed = false;
	try {
		fd = openSync(
			tmp,
			(constants.O_WRONLY ?? 0) | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		const key = readTrustedAnchorKey(lexical);
		if (!key) return false;
		const bytes = Buffer.from(
			`${JSON.stringify({ ...anchor, mac: anchorMac(key, anchor) })}\n`,
			"utf8",
		);
		let off = 0;
		while (off < bytes.length) {
			const n = writeSync(fd, bytes, off, bytes.length - off, off);
			if (n <= 0) throw new Error("anchor short write");
			off += n;
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		if (replace) {
			renameSync(tmp, target);
			landed = true;
		} else {
			try {
				linkSync(tmp, target);
				landed = true;
			} catch (error) {
				if ((error as { code?: string })?.code !== "EEXIST") throw error;
				const existing = readAnchorAt(target, lexical);
				return (
					existing !== null &&
					existing !== undefined &&
					existing.dev === anchor.dev &&
					existing.ino === anchor.ino &&
					existing.real === anchor.real &&
					existing.pdev === anchor.pdev &&
					existing.pino === anchor.pino
				);
			}
			// F-5: the linked temp name is redundant but must not be left behind;
			// retry the unlink and, if it still exists, report failure (landed
			// stays false so the finally block retries cleanup).
			let cleaned = false;
			for (let attempt = 0; attempt < 3 && !cleaned; attempt++) {
				try {
					unlinkSync(tmp);
					cleaned = true;
				} catch (error) {
					if ((error as { code?: string })?.code === "ENOENT") cleaned = true;
				}
			}
			if (!cleaned) {
				landed = false;
				return false;
			}
		}
		try {
			const dfd = openSync(dir, constants.O_RDONLY ?? 0);
			try {
				fsyncSync(dfd);
			} catch {
				/* best effort */
			}
			closeSync(dfd);
		} catch {
			/* best effort */
		}
		return true;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
		if (!landed) {
			try {
				unlinkSync(tmp);
			} catch {
				/* temp already gone */
			}
		}
	}
}
function writeAnchor(lexical: string, anchor: SessionsAnchor, replace: boolean): boolean {
	if (!writeAnchorFile(anchorPath(lexical), lexical, anchor, replace)) return false;
	// F-4: mirror the same MACed identity to the state-parent sidecar so a later missing-anchor recovery can distinguish this dir from a replacement holding copied records.
	return writeAnchorFile(externalAnchorPath(lexical), lexical, anchor, true);
}
/** F-7: first anchoring (no anchor key) requires this separate operator bootstrap flag in addition to the reset flag, so the self-serve reset alone never pins whatever dir sits at the pathname. */
function sessionsAnchorBootstrap(): boolean {
	return process.env.ULTRATHINK_SESSIONS_ANCHOR_BOOTSTRAP === "1";
}
/** F-4: with an existing key, the seal proof alone does not prove dir identity (the seal binds stem+content, not dev/ino), so a missing-anchor re-anchor additionally requires the MACed state-parent sidecar to name exactly this candidate dir. No key (null) is the fresh-bootstrap case, gated by {@link sessionsAnchorBootstrap}; a corrupt key or absent/corrupt/mismatched sidecar fails closed (operator recovery removes the key+sidecar for a fresh bootstrap). */
/** F-5/F-7: a prior trust root for the null-key bootstrap gate is the MACed sidecar file (it names a dir identity under the lost key). Sealed records alone are NOT a root when no key remains to verify them under: they are orphaned seals under a lost key, and blocking bootstrap on them forced deleting genuine sealed+legacy records as the only recovery. Records that cannot even be bound still block (fail closed). */
function hasPriorTrustRoot(lexical: string): boolean {
	try {
		lstatSync(externalAnchorPath(lexical));
		return true;
	} catch {
		/* no sidecar file */
	}
	// F-86: a leftover establishment marker/marker key in the state
	// parent is also a prior trust root: a key+sidecar removed by
	// recovery over a planted empty mirror must not bootstrap it.
	for (const prior of [establishedMarkerPath(lexical), establishedMarkerKeyPath(lexical)]) {
		try {
			lstatSync(prior);
			return true;
		} catch {
			/* no marker file */
		}
	}
	try {
		for (const name of readdirSync(lexical)) {
			if (!name.endsWith(".json") || name === "last.json") continue;
			// F-64: only a sealed record is a prior trust root blocking the
			// null-key bootstrap; seal-absent records written before any key
			// existed carry no trust and must not block first anchoring.
			// Records that cannot even be bound still block (fail closed).
			const bound = readRecordNoFollowBound(join(lexical, name));
			if (!bound) return true;
			if ((bound.record as { originSeal?: unknown }).originSeal !== undefined) return true;
		}
	} catch {
		return true;
	}
	return false;
}
/**
 * F-7: in-code legitimacy proof for a reset re-anchor of a missing-anchor dir.
 * The env var alone is caller-set and the one-shot guard is per-process, so a
 * swapped mirror dir with the anchor deleted must not re-anchor on env alone:
 * when a genuine anchor key exists (in the state parent, outside the writable
 * sessions dir), every session record in the dir must verify its origin seal
 * under that key (a planter confined to the sessions dir cannot forge one).
 * With no usable key there is no trust root to prove against (first anchoring):
 * the rotation path creates a fresh key, so the proof is vacuous.
 */
function sessionsDirResetProven(
	lexical: string,
	candidate?: SessionsAnchor,
	recreatedDeletionProven = false,
	allowSidecarShortcut = true,
	anchored?: SessionsAnchor | null,
): boolean {
	const key = readTrustedAnchorKey(lexical);
	// F-5: last.json is the never-stamped mirror (stem "last"), so it can
	// neither prove nor disprove the directory; every other .json is a
	// candidate proof record.
	let names: string[];
	try {
		names = readdirSync(lexical);
	} catch {
		return false;
	}
	const records = names.filter((name) => name.endsWith(".json") && name !== "last.json");
	if (key === null) {
		// F-5: no key file at all is fresh bootstrap ONLY when no prior
		// trust root exists (no sidecar, no sealed records). A deleted key
		// over sealed records/a sidecar must not vacously anchor the
		// current directory under a fresh key.
		// F-86: an empty (record-free) mirror proves nothing either:
		// bootstrap requires at least one bound record alongside the
		// operator flags and no prior trust root.
		return sessionsAnchorBootstrap() && records.length > 0 && !hasPriorTrustRoot(lexical);
	}
	if (key === undefined) {
		// A corrupt/unreadable key fails closed: ensureAnchorKey refuses it
		// (replaceCorrupt=false), so no bootstrap/rotation over it is
		// reachable. Recovery is the manual key removal in ANCHOR_RECOVERY.
		return false;
	}
	// F-5: with an existing key an empty (or seal-less) replacement mirror
	// proves nothing and must not re-anchor/rotate the key: require at
	// least one sealed record verifying under the key, require every
	// sealed record to verify, and ignore unsealed legacy records (they
	// carry no proof either way) plus the never-stamped last.json.
	// F-6: a sidecar match alone must never satisfy identity proof - its MAC
	// verifies under the very key whose provenance is in doubt on a reset,
	// so a planted key+sidecar pair naming a swapped-in dir would pass with
	// no sealed-record proof and then overwrite the genuine sidecar. The
	// sidecar only relaxes stray-file strictness (below) when allowed, and
	// at least one record must still verify its seal under the key.
	// F-5: a sidecar match never shortcuts stray/unverifiable records.
	// F-6: honour allowSidecarShortcut - a MACed sidecar exactly naming THIS
	// candidate dir shortcuts stray/unverifiable records on the missing-anchor
	// path (still requiring proven>0 below), as ANCHOR_RECOVERY documents.
	// Mismatched-anchor replaces pass allowSidecarShortcut=false and keep the
	// strict recreatedDeletionProven && proven>0 && unsealed===0 rule.
	const externalBefore = readExternalAnchor(lexical);
	try {
		let proven = 0;
		let unsealed = 0;
		for (const name of records) {
			const bound = readRecordNoFollowBound(join(lexical, name));
			if (!bound) return false;
			if ((bound.record as { originSeal?: unknown }).originSeal === undefined) {
				unsealed++;
				continue;
			}
			if (!verifyOriginSeal(bound.record, stemOfPath(name), dirname(lexical))) return false;
			proven++;
		}
		const external = externalBefore;
		if (external === undefined) return false;
		if (proven === 0) return false;
		// Seal-absent records (legacy, or a genuine record whose seal was
		// stripped) carry no proof either way and must not block recovery:
		// proven>0 plus the sidecar checks below are the proof. Present-but-
		// invalid seals already returned false above.
		// F-7/F-8: unsealed records are NOT ignored: a replacement dir
		// holding one copied sealed record plus unsealed plantings must
		// not re-anchor. Every return below requires unsealed===0.
		// F-5: a PRESENT sidecar naming a DIFFERENT dir vetoes re-anchor outright,
		// even with boundary deletion proof: seals bind stem+content, not dev/ino,
		// so a replacement dir holding copied genuine records + deletion proof of
		// the genuine dir must not overwrite anchor+sidecar onto the replacement.
		const sidecarNamesCandidate =
			external !== null &&
			candidate !== undefined &&
			external.dev === candidate.dev &&
			external.ino === candidate.ino &&
			external.real === candidate.real &&
			external.pdev === candidate.pdev &&
			external.pino === candidate.pino;
		// F-6: on the mismatched-anchor replace path writeAnchor wrote anchor and
		// sidecar with the identical (old) core, so the sidecar names the anchored
		// dir the boundary deletion proof proved deleted - never the recreated
		// candidate. Requiring it to name the candidate made sequential recovery
		// unreachable (absent a crash split between the two writes). Accept the
		// sidecar naming the anchored dir instead, tied to that deletion proof.
		// F-78: never default anchoredId to the external sidecar itself on
		// the missing-anchor path (anchored undefined): sidecarNamesAnchored
		// would be tautological and deletionReplace would admit any new-inode
		// mirror holding one copied sealed record.
		const anchoredId = anchored;
		const sidecarNamesAnchored =
			external !== null &&
			anchoredId != null &&
			external.dev === anchoredId.dev &&
			external.ino === anchoredId.ino &&
			external.real === anchoredId.real &&
			external.pdev === anchoredId.pdev &&
			external.pino === anchoredId.pino;
		// F-7 fresh-process: sidecar naming the OLD anchored dir + candidate at a NEW dev/ino (recreated) is cross-process proof; an inode-reused mirror (candidate == anchored) is not (F-8).
		void sidecarNamesAnchored;
		// F-6 (fresh process): boundary deletion proof is in-memory only and
		// necessarily empty on the first pin of a fresh operator-reset
		// invocation, so requiring it makes a legitimately
		// deleted-and-recreated dir unrecoverable. The MACed state-parent
		// sidecar naming the anchored dir (verified above, with every
		// sealed record verifying and no unsealed record) plus the
		// one-shot operator reset is the cross-process proof instead.
		// F-70: a recreated dir at a NEW inode is cross-process proof when
		// the sidecar names the anchored (old) identity, proven seals verify
		// and unsealed===0 (missing path needs no in-memory deletion proof);
		// on the mismatched path boundary deletion proof is still required.
		// F-71: a candidate reusing the anchored identity (inode reuse) is
		// NOT new, so neither this nor a candidate-naming sidecar shortcuts.
		const candidateIsNew =
			anchoredId != null &&
			candidate !== undefined &&
			(candidate.dev !== anchoredId.dev ||
				candidate.ino !== anchoredId.ino ||
				candidate.real !== anchoredId.real ||
				candidate.pdev !== anchoredId.pdev ||
				candidate.pino !== anchoredId.pino);
		// F-78/F-80: deletionReplace admitted a mirror (copied seals bind
		// stem+content, not dev/ino; boundary proof is attacker-creatable
		// via a retained pin fd). Only a sidecar exactly naming THIS
		// candidate binds dev/ino identity, so no deletion shortcut admits.
		void sidecarNamesAnchored;
		void candidateIsNew;
		// F-85: no early veto here: a sidecar naming the old anchored
		// identity plus deletion proof is the legitimate recreated-dir
		// recovery; the endings below decide every case.
		// F-7/F-8: EVERY key-present return requires recreated deletion
		// proof (or an in-process pin this process proved deleted for the
		// sidecar/anchored identity) AND zero unsealed records. Seals bind
		// only stem+content and a candidate-naming sidecar can be
		// inherited by a mirror dir that reuses the genuine inode after
		// delete/recreate, so neither proven>0 nor sidecarNamesCandidate
		// alone may shortcut past deletion proof on either path.
		const provenPin = provenDeletedPins.get(lexical);
		const lastPin = lastSessionsPins.get(lexical);
		const anchoredIdentity = anchored ?? external;
		const pinDeletionProven =
			anchoredIdentity !== null &&
			anchoredIdentity !== undefined &&
			((provenPin !== undefined &&
				provenPin.boundary &&
				provenPin.dev === anchoredIdentity.dev &&
				provenPin.ino === anchoredIdentity.ino) ||
				(lastPin !== undefined &&
					lastPinAtBoundary.has(lexical) &&
					lastPin.dev === anchoredIdentity.dev &&
					lastPin.ino === anchoredIdentity.ino &&
					pinWasDeleted(lastPin)));
		// F-7: an in-process deletion pin matching the anchored identity by dev/ino
		// alone must not bless a candidate reusing that identity (a recreated
		// mirror can reuse the genuine dev/ino and inherit the sidecar naming
		// it): pin proof counts only for a NEW candidate inode, or via the
		// explicit recreatedDeletionProven caller proof above.
		const deletionOk =
			recreatedDeletionProven ||
			(pinDeletionProven &&
				(candidate === undefined ||
					anchoredIdentity == null ||
					candidate.dev !== anchoredIdentity.dev ||
					candidate.ino !== anchoredIdentity.ino));
		if (unsealed !== 0) return false;
		// F-7: on the missing-anchor path seal proof alone never suffices:
		// seals bind stem+content, not candidate dev/ino/real, so a
		// replacement dir holding one copied genuine sealed record (with no
		// contrary sidecar) must not re-anchor. Require the MACed sidecar
		// to name THIS candidate, exactly as on the mismatched-anchor path.
		// F-5: the sidecar shortcut is itself the cross-process proof on
		// this path (MACed parent sidecar naming this exact candidate, all
		// seals verified, unsealed===0 enforced above); requiring in-memory
		// deletionOk made anchor-deleted genuine dirs unrecoverable fresh.
		// F-71: a candidate-naming sidecar (incl. inode-reused mirror) requires deletionOk.
		// F-77: on the missing-anchor path a MACed sidecar exactly naming
		// this candidate is the cross-process proof (fresh processes have
		// no in-memory deletion pin), so deletionOk must not gate it.
		// F-85: every ending requires recreated-deletion proof. A
		// recreated mirror reusing the anchored/sidecar identity after
		// this process proved that identity deleted (pinDeletionProven)
		// inheriting a candidate-naming sidecar + copied seals must
		// fail; an intact candidate-naming dir with no deletion proof
		// for its identity is the missing-anchor recovery. A recreated
		// dir at a new inode under a sidecar naming the old identity
		// passes only with deletionOk.
		const candidateReusesAnchored =
			anchoredIdentity != null &&
			candidate !== undefined &&
			candidate.dev === anchoredIdentity.dev &&
			candidate.ino === anchoredIdentity.ino &&
			candidate.real === anchoredIdentity.real &&
			candidate.pdev === anchoredIdentity.pdev &&
			candidate.pino === anchoredIdentity.pino;
		if (allowSidecarShortcut) {
			if (sidecarNamesCandidate) return !pinDeletionProven;
			const sidecarNamesExternalOld =
				external !== null &&
				candidate !== undefined &&
				(candidate.dev !== external.dev || candidate.ino !== external.ino);
			return deletionOk && (sidecarNamesAnchored || sidecarNamesExternalOld);
		}
		if (candidateReusesAnchored && pinDeletionProven) return false;
		// F-6: on the mismatched-anchor path require boundary deletion proof of
		// the anchored dir plus the MACed sidecar naming that anchored dir (the
		// identity writeAnchor actually wrote), or naming this candidate if a
		// crash split the anchor/sidecar writes. Seals already verified above.
		// F-45: a sidecar naming only the OLD anchored dir plus boundary deletion
		// proof never binds THIS candidate (seals bind stem+content, not dev/ino),
		// so it must not re-anchor a replacement dir under the genuine key.
		return deletionOk && (sidecarNamesCandidate || (sidecarNamesAnchored && candidateIsNew));
	} catch {
		return false;
	}
}
/** Portable deleted-dir proof (F-4): an unlinked dir's open fd has nlink 0 on Linux and macOS alike (no /proc needed). */
function pinWasDeleted(pin: SessionsPin): boolean {
	try {
		if (fstatSync(pin.fd).nlink === 0) return true;
	} catch {
		/* fall through to the /proc probe */
	}
	try {
		return readlinkSync(`/proc/self/fd/${pin.fd}`).endsWith("(deleted)");
	} catch {
		return false;
	}
}
/** F-4: establishment marker (state parent, beside key+sidecar): written only when production establishes the key (fresh bootstrap, proven reuse, or rotation). A key+anchor+sidecar planted before first genuine anchoring has no marker, so the matching-anchor path rotates it away even after genuine records were sealed under it - instead of pinning it as the permanent trust root. Once a production-established key carries the marker, matching anchors pin stably. */
function establishedMarkerPath(lexical: string): string {
	return externalAnchorPath(lexical).replace(/\.dir\.json$/, ".established");
}
/** F-4: dedicated marker key, separate from the anchor key: knowing/planting the anchor key alone no longer suffices to forge an establishment marker. Production-generated 0600 beside the key+sidecar. */
function establishedMarkerKeyPath(lexical: string): string {
	return externalAnchorPath(lexical).replace(/\.dir\.json$/, ".established.key");
}
/**
 * Marker keys this process has pinned (dev/ino and hash): the ones it generated
 * at establishment, and the established one it first read from disk.
 */
const productionEstablishedMarkerKeys = new Map<
	string,
	{ dev: number; ino: number; hash: string }
>();
function ensureEstablishedMarkerKey(lexical: string): Buffer | undefined {
	// F-5: NEVER adopt a bound-valid pre-existing marker key at the
	// predictable path: a marker key planted before first genuine
	// establishment is attacker-known, and adopting/pinning it would
	// legitimize a forged marker over the planted anchor key. Always
	// generate a fresh key (atomically rename over the target, no unlink
	// gap) that only this process knows; fresh processes then pin it on
	// first bound read (trustedEstablishedMarkerKey) like the anchor key.
	const target = establishedMarkerKeyPath(lexical);
	const markerKey = randomBytes(32);
	const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	let fd: number | undefined;
	let landed = false;
	try {
		fd = openSync(
			tmp,
			(constants.O_WRONLY ?? 0) | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		const bytes = Buffer.from(`${markerKey.toString("hex")}\n`, "utf8");
		let off = 0;
		while (off < bytes.length) {
			const n = writeSync(fd, bytes, off, bytes.length - off, off);
			if (n <= 0) return undefined;
			off += n;
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(tmp, target);
		landed = true;
		let kfd: number | undefined;
		try {
			kfd = openSync(target, (constants.O_RDONLY ?? 0) | (constants.O_NOFOLLOW ?? 0));
			const kst = fstatSync(kfd);
			if (!kst.isFile() || (kst.mode & 0o077) !== 0) return undefined;
			const buf = Buffer.alloc(kst.size);
			let loff = 0;
			while (loff < kst.size) {
				const n = readSync(kfd, buf, loff, kst.size - loff, loff);
				if (n <= 0) return undefined;
				loff += n;
			}
			const landedKey = Buffer.from(buf.toString("utf8", 0, loff).trim(), "hex");
			if (landedKey.length !== 32 || !landedKey.equals(markerKey)) return undefined;
			productionEstablishedMarkerKeys.set(lexical, {
				dev: kst.dev,
				ino: kst.ino,
				hash: createHash("sha256").update(landedKey).digest("hex"),
			});
			return landedKey;
		} finally {
			if (kfd !== undefined) closeSync(kfd);
		}
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
		if (!landed) {
			try {
				unlinkSync(tmp);
			} catch {
				/* gone */
			}
		}
	}
}
/** Bound read of the marker key file (0600, nlink 1, exact hex); null = absent, undefined = corrupt. */
function readEstablishedMarkerKeyFileBound(
	lexical: string,
): { key: Buffer; dev: number; ino: number } | null | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(
			establishedMarkerKeyPath(lexical),
			(constants.O_RDONLY ?? 0) | (constants.O_NOFOLLOW ?? 0),
		);
		const st = fstatSync(fd);
		if (
			!st.isFile() ||
			st.nlink !== 1 ||
			(st.mode & 0o077) !== 0 ||
			(st.size !== 64 && st.size !== 65)
		)
			return undefined;
		const buf = Buffer.alloc(st.size);
		let off = 0;
		while (off < st.size) {
			const n = readSync(fd, buf, off, st.size - off, off);
			if (n <= 0) return undefined;
			off += n;
		}
		const k = Buffer.from(buf.toString("utf8", 0, off).trim(), "hex");
		if (k.length !== 32) return undefined;
		return { key: k, dev: st.dev, ino: st.ino };
	} catch (error) {
		return (error as { code?: string })?.code === "ENOENT" ? null : undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
function trustedEstablishedMarkerKey(lexical: string): Buffer | undefined {
	// Trust on first bound read, exactly like readTrustedAnchorKey: each CLI
	// call is a new process, so requiring an in-process pin made every call
	// rotate the genuine anchor key and orphan every seal under it (F-59).
	// The read is bound and validated (regular file, 0600, 32 byte hex) and
	// pinned by dev/ino and hash, so a later replacement fails closed.
	//
	// Accepted risk, decided by the repository owner on 2026-12-23: a key, anchor
	// and marker planted together before the first genuine establishment is
	// also trusted. Planting them takes write access to the state directory,
	// which the anchor key's own first-read trust already assumes is absent.
	const bound = readEstablishedMarkerKeyFileBound(lexical);
	if (!bound) return undefined;
	const hash = createHash("sha256").update(bound.key).digest("hex");
	const pin = productionEstablishedMarkerKeys.get(lexical);
	if (!pin) {
		productionEstablishedMarkerKeys.set(lexical, { dev: bound.dev, ino: bound.ino, hash });
		return bound.key;
	}
	if (pin.dev !== bound.dev || pin.ino !== bound.ino || pin.hash !== hash) return undefined;
	return bound.key;
}
function establishedMarkerMac(markerKey: Buffer, core: SessionsAnchor, keyHash: string): string {
	return createHmac("sha256", markerKey)
		.update(`established:${core.dev}:${core.ino}:${core.real}:${core.pdev}:${core.pino}:${keyHash}`)
		.digest("hex");
}
function hasEstablishedMarker(lexical: string, candidate: SessionsAnchor): boolean {
	// F-5: the marker is its OWN MACed file (labelled MAC over the anchor
	// core), never a hardlink/copy of the anchor file: a planter who copied
	// or linked the MACed anchor to the marker path (exactly what the old
	// production code did) therefore does NOT verify. Only production,
	// writing the labelled marker after establishing the key, counts - so a
	// pre-planted key+anchor+sidecar+marker-copy never gates rotation.
	try {
		const key = readTrustedAnchorKey(lexical);
		if (!key) return false;
		// F-88: bound O_NOFOLLOW read with a size cap, like every other
		// trust-root file: a symlink at the predictable marker path is
		// never followed and an unbounded plant is never parsed.
		const markerFd = openSync(
			establishedMarkerPath(lexical),
			(constants.O_RDONLY ?? 0) | (constants.O_NOFOLLOW ?? 0),
		);
		let parsed: Record<string, unknown> | undefined;
		try {
			const mst = fstatSync(markerFd);
			if (!mst.isFile() || mst.size === 0 || mst.size > 4096) return false;
			const mbuf = Buffer.alloc(mst.size);
			let moff = 0;
			while (moff < mst.size) {
				const n = readSync(markerFd, mbuf, moff, mst.size - moff, moff);
				if (n <= 0) return false;
				moff += n;
			}
			parsed = JSON.parse(mbuf.toString("utf8", 0, moff)) as Record<string, unknown>;
		} finally {
			closeSync(markerFd);
		}
		if (!parsed) return false;
		if (parsed.marker !== "established-v1") return false;
		// The marker key must still be the one this process pinned.
		const markerKey = trustedEstablishedMarkerKey(lexical);
		if (!markerKey) return false;
		if (
			typeof parsed.keyHash !== "string" ||
			typeof parsed.keyDev !== "number" ||
			typeof parsed.keyIno !== "number"
		)
			return false;
		if (parsed.keyHash !== createHash("sha256").update(key).digest("hex")) return false;
		const boundKey = readAnchorKeyFileBound(lexical);
		if (
			!boundKey ||
			!boundKey.key.equals(key) ||
			parsed.keyDev !== boundKey.dev ||
			parsed.keyIno !== boundKey.ino
		)
			return false;
		const core: SessionsAnchor = {
			dev: parsed.dev as number,
			ino: parsed.ino as number,
			real: parsed.real as string,
			pdev: parsed.pdev as number,
			pino: parsed.pino as number,
		};
		if (
			typeof core.dev !== "number" ||
			typeof core.ino !== "number" ||
			typeof core.real !== "string" ||
			typeof core.pdev !== "number" ||
			typeof core.pino !== "number"
		)
			return false;
		// The marker counts only for THIS candidate dir: a marker core
		// naming any other dir (planted with a MAC computed under a planted
		// key over arbitrary fields) never establishes the candidate.
		if (
			core.dev !== candidate.dev ||
			core.ino !== candidate.ino ||
			core.real !== candidate.real ||
			core.pdev !== candidate.pdev ||
			core.pino !== candidate.pino
		)
			return false;
		const expected = establishedMarkerMac(
			markerKey,
			core,
			createHash("sha256").update(key).digest("hex"),
		);
		const got = typeof parsed.mac === "string" ? parsed.mac : "";
		return (
			got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected))
		);
	} catch {
		return false;
	}
}
/** Test seam: generate+pinned-by-this-process marker key and write the established marker for a test-seeded anchor (see seedSession in cli.test.ts). */
export function establishMarkerForTest(lexical: string, candidate: SessionsAnchor): boolean {
	const markerKey = ensureEstablishedMarkerKey(lexical);
	if (!markerKey) return false;
	const anchorBound = readAnchorKeyFileBound(lexical);
	if (!anchorBound) return false;
	const keyHash = createHash("sha256").update(anchorBound.key).digest("hex");
	writeFileAtomic(
		establishedMarkerPath(lexical),
		`${JSON.stringify({ ...candidate, marker: "established-v1", keyHash, keyDev: anchorBound.dev, keyIno: anchorBound.ino, mac: establishedMarkerMac(markerKey, candidate, keyHash) })}\n`,
	);
	return hasEstablishedMarker(lexical, candidate);
}
/** Test seam (F-47): drop this process's marker-key pin to simulate a fresh CLI process. */
export function resetEstablishedMarkerPinForTest(lexical?: string): void {
	if (lexical === undefined) productionEstablishedMarkerKeys.clear();
	else productionEstablishedMarkerKeys.delete(lexical);
}
/** dev/ino of path, null when absent, undefined on any other lstat error. */
function fileIdentity(path: string): { dev: number; ino: number } | null | undefined {
	try {
		const s = lstatSync(path);
		return { dev: s.dev, ino: s.ino };
	} catch (error) {
		return (error as { code?: string })?.code === "ENOENT" ? null : undefined;
	}
}
/** Bootstrap key creation is rolled back when the anchor write fails, so a later attempt still sees the vacuous no-key case instead of an orphan key that rejects pre-existing unsealed records. */
function writeAnchorWithBootstrapKey(
	lexical: string,
	candidate: SessionsAnchor,
	rotatePreexisting = false,
): boolean {
	const existing = readTrustedAnchorKey(lexical);
	// F-9: a corrupt/unreadable key fails closed here too — never rotate or
	// adopt over it on this path (operator recovery removes it manually).
	if (existing === undefined) return false;
	// Rotation callers pass rotatePreexisting only after deciding the key
	// is unestablished (no production marker pin); a verifying seal under
	// such a key (host writers seal under any present key) must not pin
	// it, so no verifying-seal guard may veto the rotation here.
	// F-5: rotation is opt-in per caller. The reset paths pass false: their
	// proof (sessionsDirResetProven) verified genuine seals under the
	// existing key, so that key is the trust root and is REUSED — rotating
	// would invalidate every genuine seal the proof relied on and leave
	// existing sessions unbindable (host writers cannot re-stamp an
	// unverified prior). The matching-anchor path passes true only where
	// no seal proof is being relied on (operator reset, or no record
	// verifies under the first-read key), so a key+anchor+sidecar planted
	// before first genuine anchoring is rotated away instead of becoming
	// the permanent trust root (F-4).
	const rotated = rotatePreexisting && existing !== null;
	const keyTarget = anchorKeyPath(lexical);
	// F-5: the marker key is backed up too: ensureEstablishedMarkerKey
	// rename-overwrites it, so without a backup rollback would restore the
	// old marker file under a new unrelated marker key that never verifies.
	const markerKeyTarget = establishedMarkerKeyPath(lexical);
	const backupTargets = [
		keyTarget,
		anchorPath(lexical),
		externalAnchorPath(lexical),
		establishedMarkerPath(lexical),
		markerKeyTarget,
	];
	const backupSuffix = `.bak-${process.pid}-${randomBytes(4).toString("hex")}`;
	const backups = new Map<string, string>();
	const preExisting = new Map<string, { dev: number; ino: number } | null>();
	const landed = new Map<string, { dev: number; ino: number }>();
	const boundKey = existing !== null ? readAnchorKeyFileBound(lexical) : null;
	const boundMarkerKey = readEstablishedMarkerKeyFileBound(lexical);
	for (const target of backupTargets) {
		const pre = fileIdentity(target);
		if (pre === undefined) {
			for (const b of backups.values()) {
				try {
					unlinkSync(b);
				} catch {
					/* best effort */
				}
			}
			return false;
		}
		preExisting.set(target, pre);
		if (pre === null) continue;
		const backup = `${target}${backupSuffix}`;
		try {
			// F-9: never hardlink the key file (nlink=2 breaks every concurrent
			// nlink===1 key reader for the whole rotation); back it up by copy.
			const secretHex =
				target === keyTarget && boundKey
					? boundKey.key.toString("hex")
					: target === markerKeyTarget && boundMarkerKey
						? boundMarkerKey.key.toString("hex")
						: null;
			if (secretHex !== null) {
				// F-6/F-5: key files (anchor + marker) are backed up by verified
				// 0600 copy, never hardlink (nlink=2 would break nlink===1 key
				// readers mid-rotation); a failed/partial copy must not leave an
				// untracked (possibly world-readable) secret.
				try {
					writeFileAtomic(backup, `${secretHex}\n`, { mode: 0o600 });
					const bst = lstatSync(backup);
					const text = readFileSync(backup, "utf8").trim();
					if (
						bst.isSymbolicLink() ||
						!bst.isFile() ||
						(bst.mode & 0o077) !== 0 ||
						text !== secretHex
					)
						throw new Error("key backup verification failed");
				} catch (error) {
					try {
						unlinkSync(backup);
					} catch {
						/* already gone */
					}
					throw error;
				}
			} else linkSync(target, backup);
			backups.set(target, backup);
		} catch {
			for (const b of backups.values()) {
				try {
					unlinkSync(b);
				} catch {
					/* best effort */
				}
			}
			return false;
		}
	}
	// Record the dev/ino this call actually landed at target (only when it
	// differs from whatever was there before), so rollback undoes only this
	// call's writes and never deletes/replaces a concurrent process's files.
	const recordLanded = (target: string): void => {
		const cur = fileIdentity(target);
		const pre = preExisting.get(target);
		if (cur && (pre === null || pre === undefined || cur.dev !== pre.dev || cur.ino !== pre.ino))
			landed.set(target, cur);
	};
	const restoreBackups = (): void => {
		for (const target of backupTargets) {
			const backup = backups.get(target);
			const pre = preExisting.get(target);
			const cur = fileIdentity(target);
			try {
				// Cannot tell whose file this is; leave target and backup.
				if (cur === undefined) continue;
				if (backup) {
					const isOriginal =
						cur !== null && pre != null && cur.dev === pre.dev && cur.ino === pre.ino;
					const mine = landed.get(target);
					const isMine =
						cur !== null && mine !== undefined && cur.dev === mine.dev && cur.ino === mine.ino;
					if (cur === null || (isMine && !isOriginal)) renameSync(backup, target);
					else unlinkSync(backup);
				} else if (cur !== null) {
					const mine = landed.get(target);
					if (mine && cur.dev === mine.dev && cur.ino === mine.ino) unlinkSync(target);
				}
			} catch {
				/* best effort: operator recovery removes orphaned files */
			}
		}
		// The key backup is a copy (new inode): pin the restored file's
		// ACTUAL dev/ino, verified against the original key bytes, or the
		// in-process trust pin would reject the correctly restored key.
		// F-87: never re-pin the restored anchor-key copy (new inode):
		// rollback must fail closed (F-39), not silently repair trust
		// state in-process. The stale pin naming the pre-rotation inode
		// rejects the copy, forcing operator recovery.
		// F-5: re-pin the marker-key trust to the restored file's actual
		// identity (the backup is a copy, new inode), or drop the pin when
		// the pre-existing marker key could not be restored, so a stale pin
		// naming this call's overwritten marker key never rejects it.
		// F-39: never re-pin the restored marker-key copy (new inode) or
		// rewrite the marker to name it: rollback must fail closed, not
		// silently repair trust state.
		// F-73: re-pin the restored marker-key copy (new inode) when it is
		// the exact pre-rotation key, else drop the pin; and re-point the
		// restored marker's keyDev/keyIno at the restored anchor-key copy
		// (MAC covers core+keyHash only, so it still verifies), restoring
		// the previously established state instead of forcing rotation.
		// F-87: never re-pin the restored marker-key copy (new inode).
		productionEstablishedMarkerKeys.delete(lexical);
		// F-87: never rewrite the restored marker's keyDev/keyIno to the
		// restored anchor copy's inode; leave it naming the original
		// inode so hasEstablishedMarker fails closed after rollback.
		// F-6: the restored anchor key is a copy (new inode) while the
		// restored marker file (hardlink backup) still names the
		// pre-rotation key inode in keyDev/keyIno, so hasEstablishedMarker
		// would reject the genuine marker and the next fresh sessionsPin
		// would rotate the genuine key. Re-point the restored marker at
		// the restored key's actual dev/ino (its MAC covers only the
		// anchor core + key hash, both unchanged, so it still verifies).
		// F-39: do not rewrite the restored marker's keyDev/keyIno to the
		// restored anchor copy's inode; leave it naming the original inode
		// so hasEstablishedMarker fails closed after rollback.
	};
	if (ensureAnchorKey(lexical, rotated ? true : false) === undefined) {
		// F-5: record a key landed by rename before a read-back failure as
		// this call's write BEFORE rollback, or restoreBackups would unlink
		// the old-key backup and leave the new key under the old pin.
		recordLanded(keyTarget);
		restoreBackups();
		return false;
	}
	recordLanded(keyTarget);
	const anchorOk = writeAnchor(lexical, candidate, true);
	recordLanded(anchorPath(lexical));
	recordLanded(externalAnchorPath(lexical));
	if (anchorOk) {
		// Establish the authenticated marker BEFORE dropping the backups:
		// if it cannot be established (link failure, or a planted invalid
		// marker that cannot be replaced), roll back rather than silently
		// leaving an unmarked key that the next invocation re-rotates.
		if (!hasEstablishedMarker(lexical, candidate)) {
			let markerOk = true;
			try {
				unlinkSync(establishedMarkerPath(lexical));
			} catch (error) {
				if ((error as { code?: string })?.code !== "ENOENT") markerOk = false;
			}
			if (markerOk) {
				try {
					// F-5: write the labelled marker as its own file (see
					// hasEstablishedMarker), never a link/copy of the anchor.
					const markerKey = ensureEstablishedMarkerKey(lexical);
					recordLanded(markerKeyTarget);
					const anchorBound = readAnchorKeyFileBound(lexical);
					if (!markerKey || !anchorBound) markerOk = false;
					else {
						const keyHash = createHash("sha256").update(anchorBound.key).digest("hex");
						writeFileAtomic(
							establishedMarkerPath(lexical),
							`${JSON.stringify({ ...candidate, marker: "established-v1", keyHash, keyDev: anchorBound.dev, keyIno: anchorBound.ino, mac: establishedMarkerMac(markerKey, candidate, keyHash) })}\n`,
						);
						recordLanded(establishedMarkerPath(lexical));
					}
				} catch {
					markerOk = false;
				}
			}
			if (!markerOk || !hasEstablishedMarker(lexical, candidate)) {
				restoreBackups();
				return false;
			}
		}
		for (const backup of backups.values()) {
			try {
				unlinkSync(backup);
			} catch {
				/* best effort */
			}
		}
		return true;
	}
	// Roll back via the hardlink backups: fresh creations unlink the new
	// key/anchor/sidecar/marker (no backup existed), rotations restore the
	// previous files from their backup inodes. No orphan key is left for a
	// retry, and no genuine key is unlinked over its restoring backup.
	restoreBackups();
	return false;
}
function sessionsPin(): SessionsPin | undefined {
	sessionsPinFailure = undefined;
	const lexical = resolve(join(defaultStateDir(), "sessions"));
	let cached = sessionsPins.get(lexical);
	// F-7: a pin proven deleted mid-invocation latches for the rest of the invocation
	// even when the operator reset is armed - falling through to re-anchor whatever now
	// sits at the pathname is exactly the mid-call mirror swap the latch exists to stop.
	// The reset recovers at the next invocation boundary (poisonedPins cleared there).
	if (poisonedPins.has(lexical)) return undefined;
	if (cached && pinWasDeleted(cached)) {
		// F-6: a pin proven deleted mid-invocation poisons this invocation; never re-pin whatever replaced it at the pathname.
		poisonedPins.add(lexical);
		provenDeletedPins.set(lexical, { dev: cached.dev, ino: cached.ino, boundary: false });
		try {
			closeSync(cached.fd);
		} catch {
			/* already closed */
		}
		sessionsPins.delete(lexical);
		cached = undefined;
		// F-7: latched above - never fall through to re-pin/re-anchor in this invocation.
		return undefined;
	}
	let lst: ReturnType<typeof lstatSync>;
	try {
		lst = lstatSync(lexical);
	} catch {
		// F-9: a missing pathname drops the stale pin instead of failing closed forever;
		// remember it so delete/recreate (any FS) can replace its own anchor next call.
		if (cached) {
			// F-7: a momentarily missing pathname (rename-aside) is not deletion
			// proof; only an fd-proven deletion may later replace the anchor.
			if (pinWasDeleted(cached))
				provenDeletedPins.set(lexical, { dev: cached.dev, ino: cached.ino, boundary: false });
			retainLastPin(lexical, cached);
			sessionsPins.delete(lexical);
		}
		burnAnchorReset();
		return undefined;
	}
	if (cached) {
		if (
			!lst.isSymbolicLink() &&
			lst.isDirectory() &&
			lst.dev === cached.dev &&
			lst.ino === cached.ino
		) {
			// F-5: any successful pin consumes an armed reset, so it cannot stay armed indefinitely in a long-lived importer.
			if (sessionsAnchorReset()) anchorResetConsumed = true;
			return cached;
		}
		// F-9: pathname inode changed - drop the stale pin (fd closed, F-10) and
		// remember it for anchor replacement; do not pin the old inode forever.
		if (pinWasDeleted(cached))
			provenDeletedPins.set(lexical, { dev: cached.dev, ino: cached.ino, boundary: false });
		retainLastPin(lexical, cached);
		sessionsPins.delete(lexical);
		return undefined;
	}
	if (lst.isSymbolicLink() || !lst.isDirectory()) {
		sessionsPinFailure = undefined;
		burnAnchorReset();
		return undefined;
	}
	// F-6: no symlink component (except exact OS links) anywhere, ancestors included -
	// a pre-planted ancestor symlink makes lexical/real/anchor all resolve to the attacker dir.
	// A symlink refusal is not an anchor failure: clear any reason explicitly (F-6).
	if (hasSymlinkComponent(lexical)) {
		// F-12: actionable PATH diagnostic instead of clearing the failure.
		const comp = symlinkComponentOf(lexical);
		let target = "";
		if (comp) {
			try {
				target = ` -> ${readlinkSync(comp)}`;
			} catch {
				/* diagnostic only */
			}
		}
		sessionsPinFailure = comp
			? `state path traverses a symlinked component ${comp}${target}; resolve or remove the symlink (or point the state dir elsewhere) and retry`
			: undefined;
		burnAnchorReset();
		return undefined;
	}
	let fd: number | undefined;
	try {
		const real = realpathSync(lexical);
		fd = openSync(lexical, constants.O_RDONLY ?? 0);
		const st = fstatSync(fd);
		if (!st.isDirectory() || st.dev !== lst.dev || st.ino !== lst.ino) {
			closeSync(fd);
			fd = undefined;
			return undefined;
		}
		// F-7: anchor also binds the parent (state) dir identity, so swapping/synthesizing
		// only the sessions dir + anchor file does not self-consistently validate.
		const plst = lstatSync(dirname(lexical));
		if (plst.isSymbolicLink() || !plst.isDirectory()) {
			closeSync(fd);
			fd = undefined;
			return undefined;
		}
		const candidate: SessionsAnchor = {
			dev: st.dev,
			ino: st.ino,
			real,
			pdev: plst.dev,
			pino: plst.ino,
		};
		const anchor = readAnchor(lexical);
		if (anchor === undefined) {
			// F-5/F-6: a present corrupt anchor is never re-anchored by env alone (it carries no identity to prove deletion against, so a swapped mirror would stick); the operator removes the anchor file after verifying the dir, then the one-shot reset re-anchors the missing-anchor case below.
			sessionsPinFailure = ANCHOR_RECOVERY;
			closeSync(fd);
			fd = undefined;
			return undefined;
		} else if (anchor) {
			// A whole-call swap completed before this process started mismatches the
			// persistent anchor and fails closed (F-7); only an anchor this process
			// proved deleted via its fd (legit delete/recreate, F-4) may be replaced.
			if (
				!(
					anchor.dev === candidate.dev &&
					anchor.ino === candidate.ino &&
					anchor.real === candidate.real &&
					anchor.pdev === candidate.pdev &&
					anchor.pino === candidate.pino
				)
			) {
				const proven = provenDeletedPins.get(lexical);
				const last = lastSessionsPins.get(lexical);
				// F-4: a retained pin replaces the anchor only when its fd proves
				// deletion; a renamed-aside dir (still linked) never does. F-6:
				// the operator reset env is the fresh-process recovery path.
				// F-4: both proven paths require the parent check and a boundary-proven deletion;
				// a pin deleted mid-invocation (active-pin proof) never repoints the anchor.
				// F-6: proven deletion never licenses re-anchoring whatever now sits at the pathname (an attacker deleting the pinned dir during a GitHub call must not poison the persistent anchor); only the operator reset replaces a mismatched anchor.
				const deletionProven =
					(proven !== undefined &&
						proven.boundary &&
						proven.dev === anchor.dev &&
						proven.ino === anchor.ino) ||
					(last !== undefined &&
						lastPinAtBoundary.has(lexical) &&
						last.dev === anchor.dev &&
						last.ino === anchor.ino &&
						pinWasDeleted(last));
				// F-5: never rotate the key here. The existing key is the trust root that verified both the anchor MAC and the seal proof; rotating before (or after) the anchor write would invalidate every genuine seal the proof just relied on. writeAnchor MACs under the existing key. F-4: boundary deletion proof does not substitute for sidecar identity here: the candidate dir must also be the dir the MACed state-parent sidecar names, as on the missing-anchor path.
				const mayReplace =
					sessionsAnchorReset() &&
					sessionsDirResetProven(lexical, candidate, deletionProven, false, anchor);
				// F-72: rotate an unestablished pre-existing key here too (as on
				// the missing path): seals/sidecar MACed under that very key are
				// circular proof, so a planted key must not be laundered into
				// the established trust root by a proven reset re-anchor.
				if (
					!mayReplace ||
					// F-79: never rotate on a reset path: the proof verified
					// genuine seals under the existing key, and the marker
					// names the old anchored dir, so rotating would
					// invalidate the very seals that proved this dir.
					!writeAnchorWithBootstrapKey(lexical, candidate, false)
				) {
					sessionsPinFailure = ANCHOR_RECOVERY;
					closeSync(fd);
					fd = undefined;
					return undefined;
				}
				anchorResetConsumed = true;
			} else if (sessionsAnchorReset()) {
				// F-4: a matching anchor under a first-read key gets the same
				// bootstrap/rotation check as the missing path: on an operator
				// reset, rotate the pre-existing (possibly planted) key and
				// rewrite anchor+sidecar under the fresh key, so a key planted
				// before first genuine anchoring never becomes a permanent
				// trust root.
				// F-5/F-8: rotate on a reset only when production has not
				// established the key (a verifying seal under a planted key
				// must not pin it); consume the one-shot reset ONLY after the
				// write below succeeds, so a transient write failure does not
				// burn the operator reset for this process.
				if (
					!writeAnchorWithBootstrapKey(
						lexical,
						candidate,
						// F-4: rotate on reset whenever production has not
						// established the key - a verifying seal under a
						// planted key must never pin it.
						!hasEstablishedMarker(lexical, candidate),
					)
				) {
					sessionsPinFailure = ANCHOR_RECOVERY;
					closeSync(fd);
					fd = undefined;
					return undefined;
				}
				anchorResetConsumed = true;
				// F-4: gate on production ESTABLISHMENT, not on verifying seals: a
				// planted key+anchor+sidecar acquires a verifying genuine record as
				// soon as host writers seal under it, so a verifying
				// seal must not be what keeps it pinned forever. No marker = never
				// established by production = rotate once (and mark established).
			} else if (!hasEstablishedMarker(lexical, candidate)) {
				// F-4: on the default path a matching anchor whose key has
				// verified no seal yet is indistinguishable from a key+anchor
				// +sidecar planted before first genuine anchoring. Rotate it
				// away (rewriting anchor+sidecar under a fresh key) instead
				// of pinning it as the permanent trust root writers then seal
				// under. No verifying seal exists to invalidate, so genuine
				// (unsealed) records lose nothing; once a record verifies
				// under the key, the matching anchor pins as established.
				// F-4: a pre-marker upgraded install (no marker file/key at
				// all) whose records genuinely verify under the existing
				// key is established in place (marker written, key reused)
				// instead of rotating the key and invalidating its seals;
				// every other unestablished key rotates as before.
				// A verifying seal never pins an unestablished key: host
				// writers seal under any present key, so a planted key
				// acquires verifying seals before first genuine anchoring.
				// Always rotate an unestablished matching-anchor key.
				if (!writeAnchorWithBootstrapKey(lexical, candidate, true)) {
					sessionsPinFailure = ANCHOR_RECOVERY;
					closeSync(fd);
					fd = undefined;
					return undefined;
				}
			}
			// F-5: a missing anchor is never bootstrapped from whatever dir sits at the
			// pathname (empty or not) - only the operator reset re-anchors (F-6);
			// deleting the anchor + installing an empty mirror cannot self-anchor.
		} else if (
			!sessionsAnchorReset() ||
			// F-7: env alone never re-anchors a swapped mirror: the dir must
			// prove itself against the existing anchor key (see
			// sessionsDirResetProven) before a fresh anchor is written.
			!sessionsDirResetProven(lexical, candidate) ||
			// F-5: the operator reset also re-anchors a NON-empty dir (anchor
			// deleted/corrupt after records were written, or host writers wrote
			// before first anchoring) - otherwise ANCHOR_RECOVERY is a dead end.
			// F-4: never rotate a pre-existing key on this path. The proof
			// above passed only because this dir's records verify under that
			// key, yet a seal binds stem+content, not this dir's dev/ino: a
			// replacement dir holding one copied genuine record passes the
			// same proof. Rotating would invalidate every genuine seal and
			// lock out the legitimate dir, so an existing key is reused as
			// the trust root (ensureAnchorKey(false)); only an absent key is
			// created fresh, and a corrupt key still fails closed here.
			// F-7: reuse the existing key here — the proof above verified
			// seals under it (or no key exists to reuse), so rotating would
			// invalidate the very seals that proved this directory.
			// F-5: never reuse+establish an unestablished pre-existing key
			// here: proven seals/sidecar MACed under that very key are
			// circular proof for a key planted before first genuine
			// anchoring. Rotate it (like the matching-anchor path) unless
			// production already established it (valid marker); an absent
			// key is created fresh by ensureAnchorKey regardless.
			// F-79: never rotate on a reset path (see mismatched path above).
			!writeAnchorWithBootstrapKey(lexical, candidate, false)
		) {
			// F-5/F-6: a missing anchor is never auto-bootstrapped from whatever dir sits at the pathname (a mirror planted before first genuine use would stick); only the one-shot operator reset after verifying the dir anchors it.
			sessionsPinFailure = ANCHOR_RECOVERY;
			closeSync(fd);
			fd = undefined;
			return undefined;
		} else {
			// Consume the one-shot reset only on this create re-anchor path (and the replace path above, F-4):
			// a plain anchor match below must not burn it before any recovery is needed.
			anchorResetConsumed = true;
		}
		const pin: SessionsPin = { real, dev: st.dev, ino: st.ino, fd };
		fd = undefined;
		sessionsPins.set(lexical, pin);
		provenDeletedPins.delete(lexical);
		const prevLast = lastSessionsPins.get(lexical);
		if (prevLast && prevLast !== pin) {
			try {
				closeSync(prevLast.fd);
			} catch {
				/* already closed */
			}
			lastSessionsPins.delete(lexical);
			lastPinAtBoundary.delete(lexical);
		}
		return pin;
	} catch {
		if (fd !== undefined) closeSync(fd);
		return undefined;
	}
}
function trustedSessionsReal(): string | undefined {
	return sessionsPin()?.real;
}
/** True when `dir` is the pinned trusted sessions dir itself (same dev/ino), not a look-alike at the same pathname. */
function isPinnedSessionsDir(dir: string): boolean {
	const pin = sessionsPin();
	if (!pin) return false;
	try {
		const lst = lstatSync(dir);
		return !lst.isSymbolicLink() && lst.isDirectory() && lst.dev === pin.dev && lst.ino === pin.ino;
	} catch {
		return false;
	}
}

/**
 * True when any component of `resolved` is a symlink, walking every component from the
 * filesystem root (sep-joined) - never stopping at the first matching root. The only
 * exempt symlinks are ancestors of (or equal to) the trusted state dir in lexical or
 * real form (OS-level links such as macOS `/var` -> `/private/var`); a symlinked
 * ancestor at/above cwd/HOME/tmpdir therefore cannot launder a path into the trusted
 * sessions dir, and no other root (cwd, home, tmpdir) is trusted.
 */
/** F-12: the first non-exempt symlinked component of `resolved`, for diagnostics. */
function symlinkComponentOf(resolved: string): string | undefined {
	const OS_LINKS: Record<string, string> = {
		"/var": "/private/var",
		"/tmp": "/private/tmp",
		"/etc": "/private/etc",
	};
	const parts = resolved.split(sep).filter((part) => part !== "");
	let current = resolved.startsWith(sep) ? sep : "";
	for (const part of parts) {
		current = join(current, part);
		try {
			if (!lstatSync(current).isSymbolicLink()) continue;
			const expected = OS_LINKS[resolve(current)];
			if (expected !== undefined) {
				try {
					if (realpathSync(current) === expected) continue;
				} catch {
					/* not exempt */
				}
			}
			return current;
		} catch {
			/* missing component: no symlink at/below it */
		}
	}
	return undefined;
}

function hasSymlinkComponent(resolved: string): boolean {
	// Only known OS-level links are exempt, matched by exact lexical prefix AND
	// exact resolved target (macOS /var, /tmp, /etc). Deriving exemption from
	// realpath(trustedRoot) would exempt an attacker-planted symlink at any
	// proper ancestor, since that realpath traverses the same link.
	const OS_LINKS: Record<string, string> = {
		"/var": "/private/var",
		"/tmp": "/private/tmp",
		"/etc": "/private/etc",
	};
	const isExempt = (prefix: string) => {
		const expected = OS_LINKS[resolve(prefix)];
		if (expected === undefined) return false;
		try {
			return realpathSync(prefix) === expected;
		} catch {
			return false;
		}
	};
	// F-6: no ancestor exemption. Deriving trust from realpath(trusted) exempts an
	// attacker-planted symlink at any proper ancestor (HOME/state-dir parent), since
	// lexical, real and anchor paths all resolve through that same link. Only the
	// exact known OS links above are exempt; every other symlink component fails closed.
	const parts = resolved.split(sep).filter((part) => part !== "");
	let current = resolved.startsWith(sep) ? sep : "";
	for (const part of parts) {
		current = current === sep || current === "" ? join(current, part) : join(current, part);
		try {
			if (lstatSync(current).isSymbolicLink() && !isExempt(current)) return true;
		} catch {
			// Missing component (dir/file not created yet): no symlink at/below it
			// can exist; callers fail closed via their realpath/containment checks.
		}
	}
	return false;
}

/**
 * GitHub head verification against the authoritative status head SHA: both heads 7-64 hex
 * and either exactly equal or the shorter an exact prefix of the longer. The prefix form is
 * the legacy migration path only: callers store GitHub's full head, and bindShip's exact
 * `sameHead` reset means expanded state never inherits the short head's review state.
 */
function headVerified(status: PrStatus | undefined, boundHead: unknown): boolean {
	// Strict: both heads must be 7-64 hex and exact/prefix-compatible
	// (headsCompatible requires hex on both sides). A legacy branch-style
	// (non-hex) bound head names no GitHub head, so it must never pass
	// bind/bound/mark-merged on PR identity alone; non-hex entries
	// corroborate only in find, via attemptHeadOk, where a recorded
	// attempt must itself name GitHub's authoritative head.
	if (!status) return false;
	if (headsCompatible(status.headSha, boundHead)) return true;
	// F-61: a legacy branch-style bound head names no SHA and is never
	// GitHub-verified here; it corroborates only via attemptHeadOk, where
	// the attempt itself must name GitHub's authoritative head.
	return false;
}

/**
 * F-7: one head-compatibility rule for find's attempt checks, matching
 * headVerified: exact/prefix SHA forms always count; for a legacy
 * branch-style (non-hex) entry head — which headVerified accepts on
 * GitHub's full head alone, as bound/mark-merged do — the attempt must
 * name that GitHub head (prefix-compatible), so genuine legacy history
 * matches in find exactly where it matches elsewhere.
 */
function attemptHeadOk(
	attemptHead: unknown,
	entryHead: unknown,
	status: PrStatus | undefined,
): boolean {
	// F-7: exact-string equality alone never corroborates: two matching
	// non-hex (branch-style) strings name no GitHub head at all. A hex
	// attempt/entry pair corroborates by headsCompatible; a legacy
	// non-hex entry head corroborates only when the attempt names
	// GitHub's authoritative head (prefix-compatible with status).
	// Both corroboration paths require the attempt to name GitHub's
	// authoritative head (prefix-compatible with status.headSha): a hex
	// attempt/entry pair that merely matches each other but not GitHub's
	// head is a forged mismatched head with a matching failed attempt and
	// must never pass find. A hex entry additionally must itself be
	// prefix-compatible with both the attempt and GitHub's head (the
	// legacy abbreviated-entry migration form).
	if (
		typeof attemptHead !== "string" ||
		typeof entryHead !== "string" ||
		!status ||
		!headsCompatible(attemptHead, status.headSha)
	)
		return false;
	if (headsCompatible(entryHead, status.headSha)) return headsCompatible(attemptHead, entryHead);
	// F-46: a legacy non-hex entry head corroborates only via an attempt that
	// itself names GitHub's head (checked above); a hex entry incompatible
	// with GitHub's head never corroborates.
	return !isValidHead(entryHead);
}

/** True when GitHub does not prove this is a non-fork PR in `repo`. */
function forkUnproven(status: PrStatus | undefined, repo: string): boolean {
	if (!status) return true;
	if (status.isCrossRepository === true) return true;
	// headRepo === repo proves non-fork even when gh omits isCrossRepository (old gh).
	// An empty headRepo is unproven (empty !== repo).
	if (status.headRepo !== undefined) return status.headRepo.toLowerCase() !== repo.toLowerCase();
	return status.isCrossRepository !== false;
}

/** The trusted sessions directory only (see trustedSessionsReal), or undefined on any doubt. */
function realSessionsDir(sessionsDir: string): string | undefined {
	// F-6: clear stale failure; a symlink failure below returns before sessionsPin() can reset it.
	sessionsPinFailure = undefined;
	const resolved = resolve(sessionsDir);
	try {
		if (!lstatSync(resolved).isDirectory()) return undefined;
		if (hasSymlinkComponent(resolved)) return undefined;
		const real = realpathSync(resolved);
		const trusted = trustedSessionsReal();
		return trusted !== undefined && real === trusted && isPinnedSessionsDir(resolved)
			? real
			: undefined;
	} catch {
		return undefined;
	}
}

function inSessionsDir(statePath: string): boolean {
	// F-6: clear stale failure; a symlink failure below returns before sessionsPin() can reset it.
	sessionsPinFailure = undefined;
	const resolved = resolve(statePath);
	const dir = dirname(resolved);
	try {
		if (hasSymlinkComponent(resolved)) {
			const comp = symlinkComponentOf(resolved);
			if (comp) {
				let target = "";
				try {
					target = ` -> ${readlinkSync(comp)}`;
				} catch {
					/* diagnostic only */
				}
				sessionsPinFailure = `state path traverses a symlinked component ${comp}${target}; resolve or remove the symlink (or point the state dir elsewhere) and retry`;
			}
			return false;
		}
		const realDir = realpathSync(dir);
		const trusted = trustedSessionsReal();
		if (trusted === undefined || realDir !== trusted || !isPinnedSessionsDir(dir)) return false;
		// F-12: re-walk lexical components after realpath - a symlink ancestor
		// planted between the first walk and realpathSync is not trusted.
		if (hasSymlinkComponent(resolved)) return false;
		// Physical containment of the raw path: resolve() above collapses `..`
		// lexically, so `link/../outside.json` (link -> elsewhere/sessions) would
		// pass while the OS traverses to elsewhere/outside.json. realpathSync on
		// the un-normalized absolute path follows the symlink then `..`.
		const rawAbs = statePath.startsWith(sep) ? statePath : `${process.cwd()}${sep}${statePath}`;
		if (dirname(realpathSync(rawAbs)) !== trusted) return false;
		return dirname(realpathSync(resolved)) === realDir;
	} catch {
		return false;
	}
}

function stepBind(ctx: Ctx, pr: PrRef, replace: boolean): Output {
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	// Every bind is GitHub-verified first - first bind, bind after a finished ship, same-PR rebind
	// and `--replace` alike - so a format-valid but nonexistent/mismatched PR can never be bound,
	// archived into history, or used to evict the legitimate entry. The prior-PR snapshot is always
	// handed to bindShip as the locked re-check (null when the snapshot had none), so a bind landing
	// between this read and the locked write mismatches instead of being silently displaced/upated.
	const snapshot = readBoundSnapshot(ctx.statePath);
	const record = snapshot?.record;
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	// A corrupt/partial ship section can carry `pr: null` (or any non-object): normalize
	// it to no prior PR, exactly as bindShip does under the lock, so the same-PR checks
	// below never dereference null and the locked re-check expects no prior.
	const rawPriorPr = record?.ship?.pr;
	const priorPr =
		rawPriorPr && typeof rawPriorPr === "object" && !Array.isArray(rawPriorPr)
			? rawPriorPr
			: undefined;
	// Verify against the caller-named repo explicitly (`gh --repo`), never the cwd's repo: a cwd an
	// attacker controls must not make the check tautological, and a documented invocation with no
	// --cwd must work outside that repo's checkout. When the session record proves the repos it
	// worked in, the named repo must be one of them.
	const github = ctx.deps.github(ctx.cwd);
	const authUser = authenticatedGhUser(github);
	const status = github.prStatus(pr.number, pr.repo);
	// F-7: recheck confinement immediately after the GitHub call, as stepBound does: a
	// sessions dir deleted/replaced mid-call must surface here, before the verified
	// status is used for anything.
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	const urlRepo = statusUrlRepo(status?.url);
	if (
		pr.repo === undefined ||
		originMismatch(record, pr.repo, ctx.statePath) ||
		!status ||
		status.state !== "OPEN" ||
		forkUnproven(status, pr.repo) ||
		!status.author ||
		// F-5: a first bind requires an authenticated user: with no user endpoint
		// (authUser undefined) any GitHub author would be accepted and recorded,
		// self-certifying for later bound/mark-merged continuity checks. Refuse
		// (as cli.test expects) instead of recording GitHub's author unchecked.
		authUser === undefined ||
		authUser === null ||
		(authUser !== undefined && status.author.toLowerCase() !== authUser.toLowerCase()) ||
		(pr.author !== undefined && status.author.toLowerCase() !== pr.author.toLowerCase()) ||
		urlRepo === undefined ||
		urlRepo.toLowerCase() !== pr.repo.toLowerCase() ||
		!/^[0-9a-f]{7,64}$/i.test(pr.head) ||
		!headVerified(status, pr.head)
	)
		return {
			ok: false,
			done: false,
			reason:
				originInvalidReason(record, ctx.statePath) ??
				(replace ? "replacement PR not verified on GitHub" : "PR not verified on GitHub"),
		};
	// Store GitHub's exact head SHA (verified against the caller's possibly abbreviated
	// head by `headVerified`): stored heads are full (`sameHead`), never a short prefix.
	// Base: GitHub's reported base wins; otherwise preserve the prior bound base when
	// re-binding the same PR, so omitting --base never overwrites it with the 'main' default.
	const priorRepo = priorPr !== undefined ? prRepo(priorPr) : undefined;
	const samePriorPr =
		priorPr !== undefined &&
		priorPr.number === pr.number &&
		priorRepo !== undefined &&
		priorRepo.toLowerCase() === (pr.repo ?? "").toLowerCase();
	// Base must be GitHub-proven (or the same prior PR's proven base): never persist the
	// '--base' default/'main' fallback silently, even on a same-PR rebind whose prior
	// base is missing/empty/unusable.
	const priorBase =
		samePriorPr && typeof priorPr.base === "string" && priorPr.base ? priorPr.base : undefined;
	const provenBase = status?.base ? status.base : priorBase;
	if (!provenBase)
		return {
			ok: false,
			done: false,
			reason: replace ? "replacement PR not verified on GitHub" : "PR not verified on GitHub",
		};
	const boundPr: PrRef = {
		...pr,
		head: status?.headSha ?? pr.head,
		base: provenBase,
		author: status?.author,
	};
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	const result = bindShip(
		resolve(ctx.statePath),
		boundPr,
		{
			replace,
			expectedPriorPr: priorPr ?? null,
			expectedOrigins: sessionOriginRepos(record, ctx.statePath),
			confine: (p) => inSessionsDir(p),
			...(snapshot
				? { expectedDev: snapshot.dev, expectedIno: snapshot.ino, expectedHash: snapshot.hash }
				: {}),
		},
		ctx.deps.now(),
	);
	switch (result.outcome) {
		case "bound":
			return {
				ok: true,
				done: true,
				pr: boundPr,
				...(result.archivedPr ? { archived: result.archivedPr } : {}),
				...(result.displaced ? { displaced: result.displaced } : {}),
			};
		case "updated":
			return { ok: true, done: true, pr: boundPr, updated: true };
		case "mismatch":
			return {
				ok: false,
				done: false,
				reason: "bound PR changed before the bind was recorded; run bind again",
			};
		case "refused":
			return { ok: false, done: false, reason: result.reason ?? "session is bound to another PR" };
		case "invalid":
			return { ok: false, done: false, reason: "invalid PR reference" };
		case "missing":
			return { ok: false, done: false, reason: "state file missing or unreadable" };
		default:
			return { ok: false, done: false, reason: STATE_WRITE_ERROR };
	}
}

/** A stored PR validated as a PrRef (the state-layer invariant set), or null for any corrupt value. */
function validatedPrRef(value: unknown): PrRef | null {
	// F-9: legacy refs with a non-hex (branch-style) head stay visible for
	// GitHub-verified migration (bound/find/mark-merged); every other
	// invariant (number, canonical url naming it, base, valid repo/author
	// when present) still applies. GitHub verification decides them.
	if (isValidPrRef(value))
		return {
			number: value.number,
			url: value.url,
			head: value.head,
			base: value.base,
			...(value.repo !== undefined ? { repo: value.repo } : {}),
			...(value.author !== undefined ? { author: value.author } : {}),
		};
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const pr = value as Record<string, unknown>;
	if (typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0) return null;
	// F-7: legacy branch-style heads (e.g. feat/x, accepted by isLegacyPrRef
	// in state.ts) stay visible; GitHub verification (headVerified) decides.
	if (typeof pr.head !== "string" || pr.head === "" || /\s/.test(pr.head)) return null;
	if (typeof pr.base !== "string" || !pr.base) return null;
	if (
		pr.author !== undefined &&
		(typeof pr.author !== "string" ||
			!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(pr.author))
	)
		return null;
	if (typeof pr.url !== "string") return null;
	const match = pr.url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/);
	if (!match || Number(match[3]) !== pr.number) return null;
	if (
		pr.repo !== undefined &&
		(typeof pr.repo !== "string" ||
			pr.repo.toLowerCase() !== `${match[1]}/${match[2]}`.toLowerCase())
	)
		return null;
	return {
		number: pr.number,
		url: pr.url,
		head: pr.head,
		base: pr.base,
		...(pr.repo !== undefined ? { repo: pr.repo as string } : {}),
		...(pr.author !== undefined ? { author: pr.author as string } : {}),
	};
}

/** Reads a record via an O_NOFOLLOW fd with explicit-position reads (a symlink swapped in after lstat checks fails the open, never followed), bound to that fd's dev/ino; undefined on any doubt. */
function readRecordNoFollowBound(
	path: string,
): { record: ShipRecord; dev: number; ino: number; hash: string } | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, (constants.O_RDONLY ?? 0) | (constants.O_NOFOLLOW ?? 0));
		const st = fstatSync(fd);
		if (constants.O_NOFOLLOW === undefined) {
			// F-8 fallback (e.g. Windows): bind the plain open to its lstat
			// inode; the stability re-reads below still apply.
			try {
				const lst = lstatSync(path);
				if (lst.isSymbolicLink() || lst.dev !== st.dev || lst.ino !== st.ino) return undefined;
			} catch {
				return undefined;
			}
		}
		if (!st.isFile()) return undefined;
		const size = st.size;
		const buf = Buffer.alloc(size);
		let off = 0;
		while (off < size) {
			const n = readSync(fd, buf, off, size - off, off);
			if (n <= 0) return undefined;
			off += n;
		}
		if (off !== size) return undefined;
		// Growth/shrink/concurrent replace: inode identity and size must be unchanged,
		// and no extra byte may be readable past the fstat size.
		const after = fstatSync(fd);
		if (
			!after.isFile() ||
			after.size !== size ||
			after.dev !== st.dev ||
			after.ino !== st.ino ||
			after.mtimeMs !== st.mtimeMs ||
			after.ctimeMs !== st.ctimeMs
		)
			return undefined;
		const extra = Buffer.alloc(1);
		if (readSync(fd, extra, 0, 1, size) > 0) return undefined;
		// Size stability alone misses a torn in-place rewrite that shrinks back:
		// re-read and require byte-identical content and unchanged stat.
		const verify = Buffer.alloc(size);
		let voff = 0;
		while (voff < size) {
			const n = readSync(fd, verify, voff, size - voff, voff);
			if (n <= 0) return undefined;
			voff += n;
		}
		if (!verify.equals(buf)) return undefined;
		const final = fstatSync(fd);
		if (
			!final.isFile() ||
			final.size !== size ||
			final.dev !== st.dev ||
			final.ino !== st.ino ||
			final.mtimeMs !== st.mtimeMs ||
			final.ctimeMs !== st.ctimeMs
		)
			return undefined;
		const parsed: unknown = JSON.parse(buf.toString("utf8", 0, off));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return {
			record: parsed as ShipRecord,
			dev: st.dev,
			ino: st.ino,
			hash: createHash("sha256").update(buf.subarray(0, off)).digest("hex"),
		};
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * Snapshot read tied to its inode (F-5): lstat before and after the O_NOFOLLOW
 * read must name the same non-symlink file the bytes came from, so a replacement
 * of the state file inside the pinned dir between confinement and read cannot
 * substitute an attacker-chosen record. Callers thread dev/ino into the locked
 * writers (F-6) so the lock-time read must be this same inode.
 */
function readBoundSnapshot(
	statePath: string,
): { record: ShipRecord; dev: number; ino: number; hash: string } | undefined {
	const resolved = resolve(statePath);
	let pre: ReturnType<typeof lstatSync>;
	try {
		pre = lstatSync(resolved);
		if (pre.isSymbolicLink() || !pre.isFile()) return undefined;
	} catch {
		return undefined;
	}
	const bound = readRecordNoFollowBound(resolved);
	if (!bound || bound.dev !== pre.dev || bound.ino !== pre.ino) return undefined;
	try {
		const post = lstatSync(resolved);
		if (post.isSymbolicLink() || !post.isFile() || post.dev !== bound.dev || post.ino !== bound.ino)
			return undefined;
	} catch {
		return undefined;
	}
	return bound;
}

/** The session → PR direction of the binding: the PR recorded in the session's ship section, or null. */
function stepBound(ctx: Ctx): Output {
	try {
		lstatSync(resolve(ctx.statePath));
	} catch {
		return { ok: false, done: false, reason: "state file missing or unreadable" };
	}
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	const snapshot = readBoundSnapshot(ctx.statePath);
	const record = snapshot?.record;
	if (!record) return { ok: false, done: false, reason: "state file missing or unreadable" };
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	// F-8: a snapshot PR alone proves nothing - verify it on GitHub (repo/head/author
	// continuity + session origin) before reporting it, so a trusted-looking mirror
	// record cannot launder a format-valid forged PR through `bound`.
	const pr = validatedPrRef(record.ship?.pr);
	if (!pr) {
		// F-10: a present-but-invalid stored PR is not "no PR bound" - fail so
		// callers probing `bound` can detect a corrupt/forged binding.
		const rawPr = record.ship?.pr;
		if (rawPr !== undefined && rawPr !== null)
			return { ok: false, done: false, reason: "PR not verified on GitHub" };
		return { ok: true, done: true, pr: null };
	}
	const repo = prRepo(pr);
	const github = ctx.deps.github(ctx.cwd);
	const authUser = authenticatedGhUser(github);
	const status = repo !== undefined ? github.prStatus(pr.number, repo) : undefined;
	if (
		!status ||
		repo === undefined ||
		originMismatch(record, repo, ctx.statePath) ||
		forkUnproven(status, repo) ||
		!(
			headVerified(status, pr.head) ||
			(Array.isArray(record.ship?.attempts) &&
				record.ship.attempts.some((a) => attemptHeadOk(a.headSha, pr.head, status)))
		) ||
		statusUrlRepo(status.url)?.toLowerCase() !== repo.toLowerCase() ||
		!status.author ||
		!authorOk(status.author, pr.author, authUser) ||
		// F-11: when an author was recorded it must continue (authorOk);
		// an author-less legacy ref verifies only via authorOk's
		// status.author === authenticatedUser requirement above — never
		// on head/url/public author alone.
		(pr.author !== undefined && status.author.toLowerCase() !== pr.author.toLowerCase())
	)
		return { ok: false, done: false, reason: "PR not verified on GitHub" };
	// F-5: recheck confinement after the GitHub call: a sessions dir deleted/replaced
	// mid-call must surface here (poisoning the pin mid-invocation), not be recorded
	// later at closeSessionsPins as a boundary-proven deletion licensing re-anchor.
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	return { ok: true, done: true, pr };
}

/**
 * The PR → session direction of the binding: every session in the directory whose live ship, or any archived
 * ship in its history, names this PR. The session id is the state file's name without `.json`. Files that do
 * not parse are skipped and counted, never fatal.
 */
function stepFind(sessionsDir: string, repo: string, prNumber: number, github?: Github): Output {
	try {
		lstatSync(resolve(sessionsDir));
	} catch {
		return { ok: false, done: false, reason: "sessions directory missing or unreadable" };
	}
	if (!realSessionsDir(sessionsDir))
		return sessionsFailureOutput("sessions path is not a sessions directory");
	let names: string[];
	try {
		names = readdirSync(sessionsDir);
	} catch {
		return { ok: false, done: false, reason: "sessions directory missing or unreadable" };
	}
	const matches: { session: string; where: "current" | "history" }[] = [];
	let skipped = 0;
	// F-8: verify GitHub once per find (status + authenticated user are pure
	// functions of repo/prNumber for this run), not once per matching file.
	let verifyCache:
		| { status: PrStatus | undefined; authUser: string | undefined | null }
		| undefined;
	const cachedVerify = () => {
		// F-13: cache only a successful verification; a failed first call
		// (undefined status) must not poison every later genuine match.
		if (!verifyCache || verifyCache.status === undefined)
			verifyCache = github
				? { status: github.prStatus(prNumber, repo), authUser: authenticatedGhUser(github) }
				: { status: undefined, authUser: undefined };
		return verifyCache;
	};
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		let preSt: ReturnType<typeof lstatSync>;
		try {
			preSt = lstatSync(join(sessionsDir, name));
			if (preSt.isSymbolicLink() || !preSt.isFile()) {
				skipped++;
				continue;
			}
		} catch {
			skipped++;
			continue;
		}
		const bound = readRecordNoFollowBound(join(sessionsDir, name));
		const record = bound?.record;
		if (!record || !bound || bound.dev !== preSt.dev || bound.ino !== preSt.ino) {
			skipped++;
			continue;
		}
		// Parent-swap TOCTOU revalidation: dir still trusted and same inode as pre-read lstat.
		if (!realSessionsDir(sessionsDir)) {
			skipped++;
			continue;
		}
		try {
			const again = lstatSync(join(sessionsDir, name));
			if (
				again.isSymbolicLink() ||
				!again.isFile() ||
				again.dev !== bound.dev ||
				again.ino !== bound.ino ||
				again.dev !== preSt.dev ||
				again.ino !== preSt.ino
			) {
				skipped++;
				continue;
			}
		} catch {
			skipped++;
			continue;
		}
		const ship =
			record.ship && typeof record.ship === "object" && !Array.isArray(record.ship)
				? record.ship
				: undefined;
		const session = name.slice(0, -".json".length);
		const livePr = ship?.pr && typeof ship.pr === "object" ? ship.pr : undefined;
		const validatedLive = livePr ? validatedPrRef(livePr) : null;
		const liveMatches =
			validatedLive !== null &&
			validatedLive.number === prNumber &&
			prRepo(validatedLive)?.toLowerCase() === repo.toLowerCase();
		const historyMatches =
			Array.isArray(ship?.history) &&
			ship.history.some((entry) => {
				const entryPr =
					entry && typeof entry === "object" && entry.pr && typeof entry.pr === "object"
						? entry.pr
						: undefined;
				const validatedEntry = entryPr ? validatedPrRef(entryPr) : null;
				return (
					validatedEntry !== null &&
					validatedEntry.number === prNumber &&
					prRepo(validatedEntry)?.toLowerCase() === repo.toLowerCase()
				);
			});
		// F-8: never report a match from snapshot bytes alone - the named PR must
		// verify on GitHub (head + url repo) when a GitHub client is available.
		let liveOk = false;
		let historyOk = false;
		let liveState: string | undefined;
		if ((liveMatches || historyMatches) && github) {
			// F-9: verify the matched entry's own head - the live PR's head when
			// the live slot matches, else every matching history entry's head.
			// A null/different live PR must neither skip nor spuriously fail it.
			const { status, authUser } = cachedVerify();
			liveState = status?.state;
			const historyEntries: { entry: Record<string, unknown>; pr: PrRef }[] = [];
			if (Array.isArray(ship?.history))
				for (const entry of ship.history) {
					const entryPr =
						entry && typeof entry === "object" && entry.pr && typeof entry.pr === "object"
							? entry.pr
							: undefined;
					const validatedEntry = entryPr ? validatedPrRef(entryPr) : null;
					if (
						validatedEntry !== null &&
						validatedEntry.number === prNumber &&
						prRepo(validatedEntry)?.toLowerCase() === repo.toLowerCase()
					)
						historyEntries.push({ entry: entry as Record<string, unknown>, pr: validatedEntry });
				}
			// F-8: verify the reported entry like bind/mark-merged - head, author
			// continuity, authenticated user, non-fork, and record-proven origin.
			// F-4: GitHub only reports the current head, so with several archived binds of this PR ([A,B]) at least one matching entry must verify (some, not every); the live slot is verified on its own so a verified history entry never launders an unverified live claim (and vice versa below).
			// F-6: verify against GitHub's authoritative full head with the legacy
			// prefix form (headsCompatible, as headVerified does elsewhere): a
			// pre-existing abbreviated (7-char) entry head still verifies, instead of
			// silently vanishing from find. Author continuity below still required.
			const verifyEntry = (entry: PrRef, _attempts: readonly { headSha?: unknown }[] = []) =>
				status !== undefined &&
				(headsCompatible(status.headSha, entry.head) ||
					_attempts.some((a) => attemptHeadOk(a.headSha, entry.head, status))) &&
				status.author !== undefined &&
				authorOk(status.author, entry.author, authUser) &&
				// F-11: authorOk already requires status.author === authUser
				// for author-less entries and recorded-author continuity
				// otherwise; this clause is the recorded-author restatement.
				(entry.author === undefined || status.author.toLowerCase() === entry.author.toLowerCase());
			liveOk =
				liveMatches && validatedLive
					? verifyEntry(validatedLive, Array.isArray(ship?.attempts) ? ship.attempts : [])
					: false;
			// F-5: the live slot gets the same merge-provenance gate as history: a merged claim requires GitHub MERGED, and any present mergedAt / merge-SHA token must corroborate. Placement (live vs history) must not change the GitHub proof required.
			if (liveOk && ship) {
				const liveAttempts = Array.isArray(ship.attempts) ? ship.attempts : [];
				const liveMergeAttempts = liveAttempts.filter(
					(a) => a?.step === "merge" && a?.outcome === "passed",
				);
				const liveClaimsMerged =
					ship.phase === "merged" || ship.mergedAt !== undefined || liveMergeAttempts.length > 0;
				const liveGhMergedMs = status?.mergedAt ? Date.parse(status.mergedAt) : undefined;
				const liveGhSha = status?.mergeSha ?? status?.mergeCommitSha;
				// F-4: absent provenance is not fatal (a producer whose gh omits
				// mergedAt/mergeSha stamps no mergedAt and a tokenless passed
				// attempt, and legacy/stripped entries may carry neither);
				// present provenance must corroborate when gh names a value,
				// and is excused when gh omits that field.
				const liveNeedsCorroboration = liveClaimsMerged || status?.state === "MERGED";
				if (liveNeedsCorroboration && status?.state !== "MERGED") liveOk = false;
				// F-10: one provenance rule for live and history: a merged
				// claim requires GitHub MERGED (above); provenance that is
				// present must corroborate when gh names the field, and
				// absent recorded/gh fields are excused (the seal covers
				// ship). The former strict block here required present gh
				// mergedAt/mergeSha + recorded mergedAt + a matching token,
				// making the gh-omission excuses below dead code and
				// failing genuine legacy/older-gh entries. An author-less
				// merged claim still fails: no bind-time author continuity.
				// F-8: an author-less merged claim fails only when authorOk could
				// not migrate it (no authenticated user to match status.author);
				// with authUser present verifyEntry already required equality.
				if (
					liveOk &&
					liveNeedsCorroboration &&
					validatedLive?.author === undefined &&
					authUser === undefined
				)
					liveOk = false;
				// F-8: a merged claim needs corroborated provenance, not ref fields alone.
				// F-9: public mergedAt/mergeSha are not origin proof (the seal
				// is); absence in either record or gh is not fatal, only a
				// present-value contradiction (below) fails.
				if (
					liveOk &&
					ship.mergedAt !== undefined &&
					(typeof ship.mergedAt !== "number" ||
						!Number.isFinite(ship.mergedAt) ||
						status?.state !== "MERGED" ||
						// F-7: gh omission of mergedAt excuses a present recorded
						// value, exactly as verifyHistory does; only a present
						// gh value that contradicts fails.
						(liveGhMergedMs !== undefined &&
							(!Number.isFinite(liveGhMergedMs) || ship.mergedAt !== liveGhMergedMs)))
				)
					liveOk = false;
				if (liveOk)
					for (const a of liveMergeAttempts) {
						if (!validatedLive || !attemptHeadOk(a.headSha, validatedLive.head, status)) {
							liveOk = false;
							break;
						}
						const tok =
							typeof a.detail === "string" ? a.detail.match(/^merge\s+(\S+)/)?.[1] : undefined;
						if (
							tok !== undefined &&
							(!/^[0-9a-f]{7,64}$/i.test(tok) ||
								// F-7: gh omission of the merge SHA excuses a present
								// token (history parity); a present gh SHA must match.
								(liveGhSha !== undefined && !headsCompatible(tok, liveGhSha)))
						) {
							liveOk = false;
							break;
						}
					}
			}
			// F-9: verify the live slot and history independently - a live slot naming this PR but failing verification (stale/author-less) must not suppress a history entry that verifies; report whichever slot verified.
			// F-5: a finished history entry's recorded merge provenance must match GitHub
			// when present - a forged mergedAt/merge attempt copying a genuine PR ref
			// must not verify on ref fields (incl. public author) alone.
			const verifyHistory = (h: { entry: Record<string, unknown>; pr: PrRef }): boolean => {
				// F-4: like the live slot, a genuine author-less legacy entry
				// verifies on head/url + status.author === authenticated user
				// (verifyEntry, plus the outer gate below), and a local-now
				// mergedAt stamped when GitHub omitted mergedAt verifies too.
				// The origin seal MAC-covers ship/history, so requiring the
				// public author/mergedAt fields adds no protection against a
				// planter who copies them.
				if (
					!verifyEntry(
						h.pr,
						Array.isArray(h.entry.attempts) ? (h.entry.attempts as Record<string, unknown>[]) : [],
					)
				)
					return false;
				const e = h.entry;
				// F-4/F-7: phase is unauthenticated file content, so it never
				// selects the corroboration required. Any claim of merge
				// provenance (phase merged, mergedAt present, or a passed
				// merge attempt) - and any entry for a PR GitHub reports
				// MERGED - requires full corroboration regardless of the
				// stored phase: MERGED state, mergedAt exactly equal to
				// GitHub's, and a passed merge attempt for this head whose
				// recorded merge SHA (when present, and when GitHub names
				// one) matches GitHub's. A non-merged entry for a PR GitHub
				// does not report merged must carry no merge provenance.
				const attempts = Array.isArray(e.attempts) ? (e.attempts as Record<string, unknown>[]) : [];
				const mergeAttempts = attempts.filter(
					(a) => a?.step === "merge" && a?.outcome === "passed",
				);
				// F-4: a merged claim (phase merged, mergedAt, or a passed merge
				// attempt) requires GitHub MERGED plus full corroboration below;
				// a merged-phase entry omitting mergedAt or a passed merge SHA
				// token (or with a tokenless passed attempt) never verifies.
				const claimsMerged =
					e.phase === "merged" || e.mergedAt !== undefined || mergeAttempts.length > 0;
				if (claimsMerged && status?.state !== "MERGED") return false;
				// F-4: absent mergedAt / passed attempt / SHA token is not fatal: a producer whose GitHub call omitted mergedAt/mergeCommit stamps a merged phase with a tokenless attempt and no mergedAt, and legacy stripped entries carry neither. Provenance that IS present must corroborate below.
				// F-5/F-8 policy: legacy/archived entries may carry no mergedAt
				// or merge attempts; absence of merge provenance is not a
				// failure (author continuity + verifyEntry above are the gate).
				// Provenance that IS present must agree with GitHub when gh
				// names the field: a recorded mergedAt must exactly equal
				// GitHub's reported mergedAt, and a passed merge attempt's SHA
				// token must match GitHub's merge SHA. When gh omits a field
				// (older gh, or mergeCommit dropped by the prStatus fallback)
				// present recorded values are excused, not refuted.
				const ghMergedMs = status?.mergedAt ? Date.parse(status.mergedAt) : undefined;
				if (e.mergedAt !== undefined) {
					if (
						status?.state !== "MERGED" ||
						typeof e.mergedAt !== "number" ||
						!Number.isFinite(e.mergedAt) ||
						// F-9: present mergedAt must not contradict GitHub's
						// when gh names one; gh omission excuses it.
						(ghMergedMs !== undefined &&
							(!Number.isFinite(ghMergedMs) || e.mergedAt !== ghMergedMs))
					)
						return false;
				}
				const ghSha = status?.mergeSha ?? status?.mergeCommitSha;
				// F-10: same rule as the live slot: present provenance must
				// corroborate when gh names it (checks above/below); absent
				// recorded or gh fields are excused, not fatal. An
				// author-less merged claim fails (no author continuity).
				// F-8: as the live slot - author-less fails only when no
				// authenticated user could migrate it via status.author.
				if (
					(claimsMerged || status?.state === "MERGED") &&
					h.pr.author === undefined &&
					authUser === undefined
				)
					return false;
				for (const a of mergeAttempts) {
					if (!a || typeof a !== "object") return false;
					if (!attemptHeadOk(a.headSha, h.pr.head, status)) return false;
					const tok =
						typeof a.detail === "string" ? a.detail.match(/^merge\s+(\S+)/)?.[1] : undefined;
					if (tok !== undefined) {
						if (!/^[0-9a-f]{7,64}$/i.test(tok)) return false;
						// F-9: present token must not contradict GitHub's SHA
						// when gh names one; gh omission excuses it.
						if (ghSha && !headsCompatible(tok, ghSha)) return false;
					}
				}
				// F-9: no mergedAt/token corroboration required - origin is the
				// seal (outer gate), not public GitHub mergedAt/mergeSha.
				return true;
			};
			historyOk = historyEntries.some(verifyHistory);
			const entriesOk = liveOk || historyOk;
			if (
				!status ||
				!entriesOk ||
				forkUnproven(status, repo) ||
				!status.author ||
				originMismatch(record, repo, join(sessionsDir, name)) ||
				statusUrlRepo(status.url)?.toLowerCase() !== repo.toLowerCase()
			) {
				skipped++;
				continue;
			}
		}
		// F-6: with no GitHub client, report snapshot matches symmetrically:
		// a live match is "current" (not silently dropped), a history match "history".
		// V3-3 (SEC-3): with no GitHub client the seal is the only origin proof -
		// it is local, so it applies in this path too: a match whose record's
		// seal-verified origins do not name the repo is no verified match.
		const sealOriginOk = !originMismatch(record, repo, join(sessionsDir, name));
		const effectiveLive = github ? liveOk : liveMatches && sealOriginOk;
		const effectiveHistory = github ? historyOk : historyMatches && sealOriginOk;
		// A finished live PR (merged/blocked, not yet archived by a rebind) is history, not the active binding.
		if (effectiveLive && ship && !isFinished(ship) && liveState !== "MERGED")
			matches.push({ session, where: "current" });
		else if (effectiveLive || effectiveHistory) matches.push({ session, where: "history" });
	}
	return { ok: true, done: true, matches, ...(skipped > 0 ? { skipped } : {}) };
}

function stepMarkMerged(ctx: Ctx, opts: { mergedAt?: number; mergeSha?: string }): Output {
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	const snapshot = readBoundSnapshot(ctx.statePath);
	const boundRecord = snapshot?.record;
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	const boundShip = boundRecord?.ship;
	const rawPr: unknown = boundShip?.pr;
	if (
		rawPr &&
		(typeof rawPr !== "object" ||
			Array.isArray(rawPr) ||
			typeof (rawPr as { number?: unknown }).number !== "number" ||
			typeof (rawPr as { head?: unknown }).head !== "string")
	)
		return { ok: false, done: false, reason: "no PR is bound to this session" };
	const pr = rawPr ? validatedPrRef(rawPr) : null;
	if (rawPr && pr === null)
		return { ok: false, done: false, reason: "no PR is bound to this session" };
	// No bound PR in the snapshot: never call markShipMerged without expectedPr,
	// or a concurrent bind could race the unverified locked write.
	if (!pr) return { ok: false, done: false, reason: "no PR is bound to this session" };
	let effectiveMergedAt: number | undefined;
	let effectiveMergeSha: string | undefined;
	let effectiveHeadSha: string | undefined;
	// Always re-verify on GitHub, merged phase or not: phase alone (a partial/corrupt
	// write with no recorded merge) is never authoritative here.
	if (pr) {
		// Gate on externally verified evidence: GitHub must report this PR MERGED, in the bound
		// repo queried explicitly (never the cwd's repo, which the caller controls), at this head
		// (full SHA or an explicit sha-like prefix of it). A session-proven origin repo must also
		// name the bound repo.
		const github = ctx.deps.github(ctx.cwd);
		// Bot-token merges: a recorded author matching GitHub's author is continuity proof;
		// only legacy author-less refs need the extra `gh api user` call (avoids forcing it
		// where the token identity has no user endpoint).
		const authUser = authenticatedGhUser(github);
		const boundRepo = prRepo(pr);
		const status = github.prStatus(pr.number, boundRepo);
		const headMatches =
			headVerified(status, pr.head) ||
			(Array.isArray(boundShip?.attempts) &&
				boundShip.attempts.some((a) => attemptHeadOk(a.headSha, pr.head, status)));
		const urlRepo = statusUrlRepo(status?.url);
		// Authorship continuity, as at bind: the status author must be the authenticated user and,
		// when recorded, the author bound. A legacy author-less bound PR therefore still requires
		// status author == authenticated user (never any author), so a (possibly short-prefix)
		// head match alone cannot stamp a third party's merged PR.
		if (
			!status ||
			status.state !== "MERGED" ||
			boundRepo === undefined ||
			originMismatch(boundRecord, boundRepo, ctx.statePath) ||
			forkUnproven(status, boundRepo) ||
			!status.author ||
			!authorOk(status.author, pr.author, authUser) ||
			urlRepo === undefined ||
			urlRepo.toLowerCase() !== boundRepo.toLowerCase() ||
			!headMatches
		)
			return { ok: false, done: false, reason: "PR merge not verified on GitHub" };
		const ghMergedMs = status.mergedAt ? Date.parse(status.mergedAt) : undefined;
		const ghMergeSha = status.mergeSha ?? status.mergeCommitSha;
		if (
			opts.mergedAt !== undefined &&
			(ghMergedMs === undefined || !Number.isFinite(ghMergedMs) || opts.mergedAt !== ghMergedMs)
		)
			return { ok: false, done: false, reason: "PR merge not verified on GitHub" };
		if (
			opts.mergeSha !== undefined &&
			(ghMergeSha === undefined ||
				!/^[0-9a-f]{40,64}$/i.test(ghMergeSha) ||
				!/^[0-9a-f]{40,64}$/i.test(opts.mergeSha) ||
				!sameHead(ghMergeSha, opts.mergeSha))
		)
			return { ok: false, done: false, reason: "PR merge not verified on GitHub" };
		effectiveMergedAt =
			opts.mergedAt ??
			(ghMergedMs !== undefined && Number.isFinite(ghMergedMs) ? ghMergedMs : undefined);
		// F-11/F-9: always persist GitHub's full merge SHA, never the caller's form (a short prefix-matching caller SHA is not merge proof, and a missing/invalid GitHub SHA persists nothing).
		effectiveMergeSha =
			ghMergeSha !== undefined && /^[0-9a-f]{40,64}$/i.test(ghMergeSha) ? ghMergeSha : undefined;
		// F-9: GitHub's head SHA for the state layer, so a legacy branch-style
		// pr.head is not stamped on the merge attempt (find would reject it).
		effectiveHeadSha =
			typeof status.headSha === "string" && /^[0-9a-f]{7,64}$/i.test(status.headSha)
				? status.headSha
				: undefined;
	}
	if (!inSessionsDir(ctx.statePath))
		return sessionsFailureOutput("state path is not in a sessions directory");
	const result = markShipMerged(
		resolve(ctx.statePath),
		{
			...opts,
			...(effectiveMergedAt !== undefined ? { mergedAt: effectiveMergedAt } : {}),
			...(effectiveMergeSha !== undefined ? { mergeSha: effectiveMergeSha } : {}),
			...(effectiveHeadSha !== undefined ? { githubHeadSha: effectiveHeadSha } : {}),
			...(pr ? { expectedPr: pr } : {}),
			expectedOrigins: sessionOriginRepos(boundRecord, ctx.statePath),
			confine: (p) => inSessionsDir(p),
			...(snapshot
				? { expectedDev: snapshot.dev, expectedIno: snapshot.ino, expectedHash: snapshot.hash }
				: {}),
		},
		ctx.deps.now(),
	);
	switch (result.outcome) {
		case "merged":
			return { ok: true, done: true, mergedAt: result.mergedAt };
		case "already-merged":
			return { ok: true, done: true, mergedAt: result.mergedAt, already: true };
		case "mismatch":
			return {
				ok: false,
				done: false,
				reason: "bound PR changed before the merge was recorded; run mark-merged again",
			};
		case "unbound":
			return { ok: false, done: false, reason: "no PR is bound to this session" };
		default:
			return { ok: false, done: false, reason: "state file missing or unreadable" };
	}
}

export async function runShip(
	argv: string[],
	deps: ShipDeps,
): Promise<{ code: number; output: Output }> {
	// F-8: a fresh operator action can re-arm the reset only after the env var was unset.
	if (process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET !== "1") anchorResetConsumed = false;
	// F-10: close cached sessions-pin fds at the end of every top-level run so
	// long-lived in-process importers/tests do not leak a pin fd for process life.
	try {
		return await runShipInner(argv, deps);
	} finally {
		closeSessionsPins();
	}
}

async function runShipInner(
	argv: string[],
	deps: ShipDeps,
): Promise<{ code: number; output: Output }> {
	const [command, ...afterCommand] = argv;
	// `phase` has the `repair-runtime` and `verify` subcommands, which come before their flags.
	const subcommand = command === "phase" ? afterCommand[0] : undefined;
	const rest = command === "phase" ? afterCommand.slice(1) : afterCommand;
	let state: string | undefined;
	let cwd = process.cwd();
	let ignoreGsd = false;
	let approve = false;
	let strictPreflight = false;
	let phase: string | undefined;
	let owner: string | undefined;
	let evidence: string | undefined;
	let overrideReason: string | undefined;
	let repairPhase: string | undefined;
	let repairSession: string | undefined;
	let repairReason: string | undefined;
	let repo: string | undefined;
	let prNumber: string | undefined;
	let head: string | undefined;
	let base: string | undefined;
	let url: string | undefined;
	let replace = false;
	let sessionsDir: string | undefined;
	let mergedAt: string | undefined;
	let mergeSha: string | undefined;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === "--state") state = rest[++i] ?? "";
		else if (arg === "--cwd") cwd = rest[++i] ?? "";
		else if (arg === "--ignore-gsd") ignoreGsd = true;
		else if (arg === "--approve") approve = true;
		else if (arg === "--strict-preflight") strictPreflight = true;
		else if (arg === "--owner") owner = rest[++i] ?? "";
		else if (arg === "--evidence") evidence = rest[++i] ?? "";
		else if (arg === "--owner-override") overrideReason = rest[++i] ?? "";
		else if (arg === "--phase") repairPhase = rest[++i] ?? "";
		else if (arg === "--session") repairSession = rest[++i] ?? "";
		else if (arg === "--reason") repairReason = rest[++i] ?? "";
		else if (arg === "--repo") repo = rest[++i] ?? "";
		else if (arg === "--pr") prNumber = rest[++i] ?? "";
		else if (arg === "--head") head = rest[++i] ?? "";
		else if (arg === "--base") base = rest[++i] ?? "";
		else if (arg === "--url") url = rest[++i] ?? "";
		else if (arg === "--replace") replace = true;
		else if (arg === "--sessions-dir") sessionsDir = rest[++i] ?? "";
		else if (arg === "--merged-at") mergedAt = rest[++i] ?? "";
		else if (arg === "--merge-sha") mergeSha = rest[++i] ?? "";
		else if (command === "resolve" && phase === undefined && arg && !arg.startsWith("--"))
			phase = arg;
		else return { code: 2, output: { ok: false, error: `unknown argument ${arg}`, usage: USAGE } };
	}
	const usageError = (error: string): { code: number; output: Output } => ({
		code: 2,
		output: { ok: false, error, usage: USAGE },
	});
	const present = (value: string | undefined): value is string =>
		value !== undefined && value.trim() !== "";
	// F-9: a value flag with a missing/empty value, or one that swallowed the
	// next flag as its value, is a usage error - never a silent default.
	for (const [flag, value] of [
		["--state", state],
		["--cwd", cwd === process.cwd() ? undefined : cwd],
		["--owner", owner],
		["--evidence", evidence],
		["--owner-override", overrideReason],
		["--phase", repairPhase],
		["--session", repairSession],
		["--reason", repairReason],
		["--repo", repo],
		["--pr", prNumber],
		["--head", head],
		["--base", base],
		["--url", url],
		["--sessions-dir", sessionsDir],
		["--merged-at", mergedAt],
		["--merge-sha", mergeSha],
	] as [string, string | undefined][]) {
		// F-20: preserve legacy messages for --state / --owner-override (their
		// command-specific checks below emit '--state is required' /
		// '--owner-override needs a non-empty reason'); a swallowed next flag
		// still errors here with the legacy wording for --state.
		if (flag === "--state" && value?.startsWith("--")) return usageError("--state is required");
		// F-18: a swallowed next flag is a usage error for --owner-override
		// too; empty/whitespace keeps the legacy semantic message below.
		if (flag === "--owner-override" && value?.startsWith("--"))
			return usageError("--owner-override needs a non-empty reason");
		if (
			(flag === "--state" || flag === "--owner-override") &&
			value !== "" &&
			!value?.startsWith("--")
		)
			continue;
		if (value === "" || value?.startsWith("--")) return usageError(`${flag} needs a value`);
	}
	if (command === "phase") {
		if (
			repo !== undefined ||
			prNumber !== undefined ||
			head !== undefined ||
			base !== undefined ||
			url !== undefined ||
			replace ||
			sessionsDir !== undefined ||
			mergedAt !== undefined ||
			mergeSha !== undefined ||
			ignoreGsd ||
			approve ||
			strictPreflight ||
			state !== undefined
		)
			return usageError(
				subcommand === "verify"
					? "phase verify takes --session only"
					: "phase repair-runtime takes --phase, --session, --reason and --owner only",
			);
		if (subcommand === "verify") {
			if (!present(repairSession)) return usageError("phase verify needs --session <sessionId>");
			if (repairPhase !== undefined || repairReason !== undefined || owner !== undefined)
				return usageError("phase verify takes --session only");
			if (evidence !== undefined || overrideReason !== undefined)
				return usageError("phase verify takes --session only");
			return { code: 0, output: stepVerifyPhase({ deps, sessionId: repairSession }) };
		}
		if (subcommand !== "repair-runtime")
			return usageError("phase needs one of the subcommands: repair-runtime, verify");
		if (!present(repairPhase)) return usageError("phase repair-runtime needs --phase <phase>");
		if (!present(repairSession))
			return usageError("phase repair-runtime needs --session <sessionId>");
		if (!present(repairReason))
			return usageError("phase repair-runtime needs a non-empty --reason <text>");
		if (!present(owner)) return usageError("phase repair-runtime needs --owner <name>");
		if (evidence !== undefined || overrideReason !== undefined)
			return usageError("phase repair-runtime takes --phase, --session, --reason and --owner only");
		const refusal = ownerRefusal(deps.config.owners, owner);
		if (refusal !== undefined) return { code: 0, output: { ok: false, error: refusal } };
		const output = stepRepairRuntime({
			deps,
			cwd: resolve(cwd),
			phase: repairPhase,
			sessionId: repairSession,
			reason: repairReason,
		});
		return { code: 0, output };
	}
	const parsePrNumber = (value: string | undefined): number | undefined => {
		if (value === undefined || !/^[1-9]\d*$/.test(value)) return undefined;
		const parsed = Number(value);
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
	};
	if (command === "find") {
		if (state !== undefined) return usageError("find takes --sessions-dir, not --state");
		if (
			head !== undefined ||
			base !== undefined ||
			url !== undefined ||
			replace ||
			mergedAt !== undefined ||
			mergeSha !== undefined ||
			repairPhase !== undefined ||
			repairSession !== undefined ||
			repairReason !== undefined ||
			ignoreGsd ||
			approve ||
			strictPreflight ||
			owner !== undefined ||
			overrideReason !== undefined ||
			evidence !== undefined
		)
			return usageError("find takes --sessions-dir, --repo and --pr only");
		if (!present(sessionsDir)) return usageError("find needs --sessions-dir <dir>");
		if (!present(repo)) return usageError("find needs --repo <owner/repo>");
		if (!isValidRepo(repo)) return usageError("find --repo must be <owner/repo>");
		const wanted = parsePrNumber(prNumber);
		if (wanted === undefined) return usageError("find needs --pr <number>");
		return { code: 0, output: stepFind(resolve(sessionsDir), repo, wanted, deps.github(cwd)) };
	}
	if (!state) return { code: 2, output: { ok: false, error: "--state is required", usage: USAGE } };
	if (repairPhase !== undefined || repairSession !== undefined || repairReason !== undefined)
		return usageError("--phase, --session and --reason apply to phase repair-runtime");
	const bindFlagsUsed =
		repo !== undefined ||
		prNumber !== undefined ||
		head !== undefined ||
		base !== undefined ||
		url !== undefined ||
		replace ||
		sessionsDir !== undefined ||
		mergedAt !== undefined ||
		mergeSha !== undefined;
	let bindPr: PrRef | undefined;
	let mergedAtMs: number | undefined;
	if (command === "bind") {
		if (!present(repo)) return usageError("bind needs --repo <owner/repo>");
		if (!isValidRepo(repo)) return usageError("bind --repo must be <owner/repo>");
		const wanted = parsePrNumber(prNumber);
		if (wanted === undefined) return usageError("bind needs --pr <number>");
		if (!present(head)) return usageError("bind needs --head <sha>");
		if (!/^[0-9a-f]{7,64}$/i.test(head)) return usageError("bind --head must be a sha");
		if (sessionsDir !== undefined || mergedAt !== undefined || mergeSha !== undefined)
			return usageError(
				"bind takes --state, --repo, --pr, --head, --base, --url and --replace only",
			);
		const defaultUrl = `https://github.com/${repo}/pull/${wanted}`;
		if (present(url) && url !== defaultUrl && url !== `${defaultUrl}/`)
			return usageError("bind --url must be the https GitHub pull URL for --repo and --pr");
		bindPr = {
			number: wanted,
			url: defaultUrl,
			head,
			base: present(base) ? base : "main",
			repo,
		};
	} else if (command === "bound") {
		if (bindFlagsUsed) return usageError("bound takes --state only");
	} else if (command === "mark-merged") {
		if (
			repo !== undefined ||
			prNumber !== undefined ||
			head !== undefined ||
			base !== undefined ||
			url !== undefined ||
			replace ||
			sessionsDir !== undefined
		)
			return usageError("mark-merged takes --state, --merged-at and --merge-sha only");
		if (mergedAt !== undefined) {
			if (!/^[1-9]\d*$/.test(mergedAt)) return usageError("--merged-at must be epoch milliseconds");
			const parsed = Number(mergedAt);
			if (!Number.isSafeInteger(parsed) || parsed <= 0)
				return usageError("--merged-at must be epoch milliseconds");
			mergedAtMs = parsed;
		}
		if (mergeSha !== undefined && !/^[0-9a-f]{7,64}$/i.test(mergeSha))
			return usageError("--merge-sha must be a sha");
	} else if (bindFlagsUsed) {
		return usageError(
			"--repo, --pr, --head, --base, --url, --replace, --sessions-dir, --merged-at and --merge-sha apply to bind, find and mark-merged",
		);
	}
	// F-9: pipeline flags on bind/bound/mark-merged/resolve are usage errors, not silently ignored.
	if (
		(command === "bind" ||
			command === "bound" ||
			command === "mark-merged" ||
			command === "resolve") &&
		(ignoreGsd || approve || strictPreflight)
	)
		return usageError(
			"--ignore-gsd, --approve and --strict-preflight apply to assess, pr, review, merge, run and status",
		);
	let resolution: Resolution | undefined;
	if (command === "resolve") {
		if (!present(phase))
			return usageError("resolve needs a phase: resolve <phase> --owner <name> --evidence <text>");
		if (!present(owner)) return usageError("resolve needs --owner <name>");
		if (!present(evidence)) return usageError("resolve needs a non-empty --evidence <text>");
		resolution = { phase, owner, evidence };
	} else if (evidence !== undefined) {
		return usageError("--evidence applies to resolve");
	}
	let override: ShipOverride | undefined;
	if (overrideReason !== undefined) {
		if (command !== "merge" && command !== "run")
			return usageError("--owner-override applies to merge and run");
		if (!present(overrideReason)) return usageError("--owner-override needs a non-empty reason");
		if (!present(owner)) return usageError("--owner-override needs --owner <name>");
		override = { owner, reason: overrideReason };
	} else if (owner !== undefined && command !== "resolve") {
		return usageError("--owner applies to resolve and --owner-override");
	}
	if (resolution !== undefined || override !== undefined) {
		const refusal = ownerRefusal(deps.config.owners, owner ?? "");
		if (refusal !== undefined) return { code: 0, output: { ok: false, error: refusal } };
	}
	const ctx: Ctx = {
		deps,
		statePath: resolve(state),
		cwd: resolve(cwd),
		ignoreGsd,
		approve,
		override,
		strictPreflight,
	};
	try {
		switch (command) {
			case "assess":
				return { code: 0, output: await stepAssess(ctx) };
			case "pr": {
				const output = await stepPr(ctx);
				// Only a strict-preflight refusal exits nonzero; every other `pr` outcome keeps the exit-0 contract.
				return { code: output.preflightBlocked === true ? 1 : 0, output };
			}
			case "review":
				return { code: 0, output: await stepReview(ctx) };
			case "merge":
				return { code: 0, output: await stepMerge(ctx) };
			case "run":
				return { code: 0, output: await stepRun(ctx) };
			case "resolve":
				return { code: 0, output: stepResolve(ctx, resolution) };
			case "status": {
				const ship = readShip(ctx.statePath);
				if (!ship) return { code: 0, output: { ok: false, reason: "no ship state" } };
				const sessionId = readRecord(ctx.statePath)?.sessionId ?? "";
				const report = sessionId
					? restorePhaseLoop(fileStore(deps.phaseLoopDir), sessionId)
					: undefined;
				const phaseLoop =
					report?.quarantined === true
						? { lifecycle: "failed" as const, quarantinedAs: report.quarantinedAs ?? "" }
						: report?.restored
							? phaseLoopStatus(report.state, report.checkpoint, new Date().toISOString())
							: undefined;
				return {
					code: 0,
					output: { ok: true, ship, ...(phaseLoop ? { phaseLoop } : {}) },
				};
			}
			case "bind": {
				if (!bindPr) return usageError("bind needs --repo, --pr and --head");
				return { code: 0, output: stepBind(ctx, bindPr, replace) };
			}
			case "bound":
				return { code: 0, output: stepBound(ctx) };
			case "mark-merged":
				return { code: 0, output: stepMarkMerged(ctx, { mergedAt: mergedAtMs, mergeSha }) };
			default:
				return {
					code: 2,
					output: { ok: false, error: `unknown command ${command ?? ""}`, usage: USAGE },
				};
		}
	} catch (error) {
		return {
			code: 0,
			output: { ok: false, error: error instanceof Error ? error.message : String(error) },
		};
	}
}

/**
 * The session model the ship judge routes on (`selectJudgeEngine`). A Hermes session that plans on Grok saves its
 * transport and model id but no provider, so a Grok transport supplies the `grok/` prefix that `engineForSessionModel`
 * maps to Grok even when the model id names no family (for example `route-xhigh`).
 */
export function judgeSessionModel(
	modelResolution: SessionRecord["modelResolution"],
): string | undefined {
	const modelId = modelResolution?.modelId;
	if (!modelId) return undefined;
	const provider = modelResolution?.provider;
	if (provider) return `${provider}/${modelId}`;
	if (modelResolution?.transport?.startsWith("grok")) return `grok/${modelId}`;
	return modelId;
}

async function main(): Promise<number> {
	const argv = process.argv.slice(2);
	const cwdIndex = argv.indexOf("--cwd");
	const cwd = resolve(cwdIndex >= 0 ? (argv[cwdIndex + 1] ?? process.cwd()) : process.cwd());
	const stateIndex = argv.indexOf("--state");
	// The session record lives at <stateDir>/sessions/<id>.json; without it the host's default state dir applies.
	const stateFile = stateIndex >= 0 ? argv[stateIndex + 1] : undefined;
	const stateDir = stateFile ? dirname(dirname(resolve(stateFile))) : defaultStateDir();
	const configPaths = claudeConfigPaths(cwd);
	// The loader skips a layer it cannot parse, which would drop that layer's opt-outs (autoMerge, deleteBranch).
	for (const source of configPaths) {
		const path = typeof source === "string" ? source : source.path;
		if (!existsSync(path)) continue;
		try {
			// The loader also ignores a layer that parses to anything but an object.
			const layer: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (typeof layer !== "object" || layer === null || Array.isArray(layer))
				throw new Error("not a JSON object");
		} catch (error) {
			const message = `invalid config ${path}: ${error instanceof Error ? error.message : String(error)}`;
			process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
			return 1;
		}
	}
	const config = loadConfig(configPaths);
	let client: McpClient | undefined;
	const deps: ShipDeps = {
		config: config.ship,
		run: defaultRun,
		now: Date.now,
		github: (dir) => createGithub({ cwd: dir, run: defaultRun }),
		review: runReview,
		museReview: reviewWithMuse,
		hierarchyReview: reviewWithHierarchy,
		assess: assessDone,
		signals: collectSignals,
		diff: gatherDiff,
		engine: async (record) => {
			if (!stateFile) return undefined;
			// The judge chooses its route from the session's model.
			const sessionModel = judgeSessionModel(record.modelResolution);
			const selected = await selectJudgeEngine(config, readControl(stateDir), cwd, sessionModel);
			if ("skipped" in selected) return undefined;
			return { complete: selected.complete, label: selected.label, answering: selected.answering };
		},
		greptile: () => {
			// No stored Greptile credential means no MCP mode; review then needs a signed-in greptile CLI.
			client ??= createMcpClientIfCredentialed("greptile", { storePath: storePath() });
			return client;
		},
		sleep,
		phaseLoopDir: join(stateDir, "phase-loop"),
		decisions: (record) =>
			createDecisions({ config: config.decisions, sessionId: record.sessionId, stateDir }),
	};
	const { code, output } = await runShip(argv, deps);
	client?.close();
	process.stdout.write(`${JSON.stringify(output)}\n`);
	return code;
}

if (import.meta.main) {
	process.exit(await main());
}
