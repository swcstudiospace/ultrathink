// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Posts the Muse review verdict as a GitHub check run, so the PR shows the
 * review next to CI. The check is named `MUSE_CHECK_NAME`; its conclusion is
 * "success" only for a score of 5 and "failure" otherwise, and its summary
 * embeds the score (`x/5`) and the finding count. `parseMuseScore` reads a
 * Muse review body back into a score with the same `d / 5` shape as Greptile's
 * `parseScore`; anything unparseable is null, never a guess. A failing review
 * with findings carries the Fix with Muse check-run action
 * (MUSE_FIX_ACTION_ID): GitHub renders it as a button on the check, and
 * clicking it delivers `check_run.requested_action` to the App webhook.
 *
 * `buildMuseCheckPayload` is exported separately for tests and the driver's
 * in-memory retry; it is NEVER logged - a complete re-postable verdict body
 * (score, findings, work-order/KB text) in CI logs would hand anyone with
 * log access a forgery/replay kit for the same head_sha.
 */
import { defaultRun } from "./run.ts";
import { GREPTILE_MAX_SCORE, type ReviewResult, type Run } from "./types.ts";

/** Check-run name for the Muse review verdict. */
export const MUSE_CHECK_NAME = "Ultrathink Muse Review";

/** Identifier of the Fix with Muse action offered on a failing check run. */
export const MUSE_FIX_ACTION_ID = "fix-with-muse";

/** Everything a verdict check-run POST carries, head included. */
export interface MuseCheckPostInput {
	cwd: string;
	/** owner/repo */
	repo: string;
	headSha: string;
	review: Pick<ReviewResult, "score" | "comments">;
	/**
	 * Session Lane escalation text (DESIGN §7): when the driver marks a work
	 * order on this verdict, the text rides in the check output - the surface
	 * the review host receives as check_run webhooks and turns into the
	 * queued order. Absent for an ordinary verdict.
	 */
	workOrderText?: string;
	/**
	 * KB context request text (Greptile-Parity Phase 3): the
	 * `muse:kb-request:v1` marker line rides in the same check output as
	 * the work-order text - the surface the review host receives as
	 * check_run webhooks and assembles the Substrate context pack from.
	 * Absent when the run could not list the PR's files.
	 */
	kbRequestText?: string;
	timeoutMs?: number;
}

/** Outcome of a verdict check-run POST. `authFailure` marks a credential rejection. */
export type MuseCheckResult = { ok: true } | { ok: false; error: string; authFailure?: boolean };

/**
 * Matches GitHub's credential-rejection replies: the 401 "Bad credentials" a
 * lapsed/expired App installation token returns mid-run (runs #49576356261 /
 * #49576528801), plus the neighbouring shapes of a revoked or unusable
 * credential. Used to label a posting failure as an auth loss so the driver
 * can mint a fresh token and retry, and so the orchestrator can tell a
 * re-runnable posting loss from a genuine review failure.
 */
// F-12: narrowed to gh's exact credential-rejection shape. Broad
// "401 … unauthorized" shapes matched echoed/PR-controlled bodies.
const AUTH_FAILURE_PATTERN = /\bbad credentials\b(?:\s*\(http\s*401\))?/i;

/** First non-empty line, for display and for auth classification. */
function firstLine(text: string): string {
	return text.split("\n").find((l) => l.trim().length > 0) ?? "";
}

/**
 * True when a failed `gh` reply reads as the posting credential being
 * rejected. F-11/F-10: the first non-empty line counts in full (a long
 * prefix before "Bad credentials" still counts). Later lines count only
 * when they are gh's own structured error - a `gh:`/`GraphQL:` line or a
 * JSON `"message": "Bad credentials"` body (pretty-printed JSON puts that
 * on line 2+) - never bare echoed text, which may echo PR-controlled
 * content and must not drive credential remint/retry.
 */
export function isCheckAuthFailure(text: string): boolean {
	if (AUTH_FAILURE_PATTERN.test(firstLine(text))) return true;
	return text.split("\n").some((line) => {
		const trimmed = line.trim();
		if (/^(?:gh|GraphQL):/i.test(trimmed) && AUTH_FAILURE_PATTERN.test(trimmed)) return true;
		if (/"message"\s*:\s*"[^"]*\bbad credentials\b/i.test(line)) return true;
		if (trimmed.startsWith("{") && AUTH_FAILURE_PATTERN.test(trimmed)) return true;
		return false;
	});
}

/**
 * Matches git's HTTPS credential-failure wording on a push ("Authentication
 * failed", "Invalid username or password"), which carries no HTTP status -
 * the gh-oriented pattern above misses the common expired-token push case.
 */
const GIT_AUTH_FAILURE_PATTERN = /(?:authentication failed|invalid username or password)/i;

/**
 * F-21/F-11: git's own `fatal:`/`remote:` lines count (anywhere in the
 * line, so a credential-helper prompt echo embedding the marker counts),
 * as does a bare auth phrase or one right after a username/password
 * prompt. Other echoed content never counts.
 */
export function isGitAuthFailure(text: string): boolean {
	return text.split("\n").some((line) => {
		if (!GIT_AUTH_FAILURE_PATTERN.test(line)) return false;
		const trimmed = line.trim();
		return (
			/\b(?:fatal|remote):/i.test(line) ||
			/^(?:authentication failed|invalid username or password)\b/i.test(trimmed) ||
			/(?:username|password)[^:]*:\s*(?:authentication failed|invalid username or password)/i.test(
				line,
			)
		);
	});
}

const MUSE_SCORE_PATTERN = new RegExp(
	String.raw`score\s*:?\s*(?:<[^>]*>\s*)*(\d+)\s*\/\s*${GREPTILE_MAX_SCORE}\b`,
	"i",
);

/**
 * Parses a Muse review body into a score 0..5. Accepts `score: 4/5`,
 * `Score 4/5`, or bold/HTML-wrapped variants; malformed bodies are null.
 */
export function parseMuseScore(body: string): number | null {
	const match = MUSE_SCORE_PATTERN.exec(body.replace(/\*\*/g, ""));
	if (!match) return null;
	const n = Number(match[1]);
	return n >= 0 && n <= GREPTILE_MAX_SCORE ? n : null;
}

/** Check conclusion for a score: success only for a full 5, failure otherwise (including null). */
export function museCheckConclusion(score: number | null): "success" | "failure" {
	return score === GREPTILE_MAX_SCORE ? "success" : "failure";
}

/** One-line summary embedding the score (`x/5`) and the finding count. */
export function museCheckSummary(review: Pick<ReviewResult, "score" | "comments">): string {
	const score = review.score === null ? "no score" : `${review.score}/${GREPTILE_MAX_SCORE}`;
	const n = review.comments.length;
	return `Muse review: ${score}, ${n} finding${n === 1 ? "" : "s"}`;
}

/**
 * The exact `gh api POST /repos/<repo>/check-runs` body for one verdict.
 * Exported so the driver's resilience path can re-send or surface it after a
 * posting failure; byte-identical to what postMuseCheck sends.
 */
export function buildMuseCheckPayload(input: MuseCheckPostInput): string {
	const conclusion = museCheckConclusion(input.review.score);
	const summary = museCheckSummary(input.review);
	const title =
		input.review.score === null
			? "Muse review failed"
			: `Muse review ${input.review.score}/${GREPTILE_MAX_SCORE}`;
	const checkText = [input.workOrderText, input.kbRequestText]
		.filter((text) => text !== undefined && text.length > 0)
		.join("\n");
	return JSON.stringify({
		name: MUSE_CHECK_NAME,
		head_sha: input.headSha,
		status: "completed",
		conclusion,
		output: {
			title,
			summary,
			...(checkText.length > 0 ? { text: checkText } : {}),
		},
		...(conclusion === "failure" && input.review.comments.length > 0
			? {
					actions: [
						{
							label: "Fix with Muse",
							description: "Run the Muse fix loop on this PR",
							identifier: MUSE_FIX_ACTION_ID,
						},
					],
				}
			: {}),
	});
}

/**
 * Posts the review verdict as a completed check run on `headSha`. Fails closed:
 * a non-zero `gh api` exit returns ok:false with the first line of stderr, and
 * `authFailure: true` when that reply is a credential rejection - the driver's
 * retry path (muse-ci.ts) mints a fresh installation token and re-posts on
 * that signal; callers who cannot retry surface it as a re-runnable loss.
 */
export function postMuseCheck(input: MuseCheckPostInput & { run?: Run }): MuseCheckResult {
	const run = input.run ?? defaultRun;
	const payload = buildMuseCheckPayload(input);
	const result = run(
		["gh", "api", `repos/${input.repo}/check-runs`, "--method", "POST", "--input", "-"],
		{
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
			stdin: payload,
		},
	);
	if (result.exitCode !== 0) {
		// Classify on gh's own first error line only (stderr, else stdout):
		// anything later may echo PR-controlled content in an error body.
		// Classify on the FULL first line (F-12): truncating to 200 chars
		// first lost a "Bad credentials" after a long prefix. Only the
		// displayed error is truncated.
		const output = `${result.stderr}\n${result.stdout}`;
		const rawLine = firstLine(output);
		const line = rawLine.replace(/\s+/g, " ").trim();
		const error = line.slice(0, 200) || "gh api check-runs failed";
		return {
			ok: false,
			error,
			...(isCheckAuthFailure(output) ? { authFailure: true } : {}),
		};
	}
	return { ok: true };
}
