// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Posts the Muse review verdict as a GitHub check run, so the PR shows the
 * review next to CI. The check is named `MUSE_CHECK_NAME`; its conclusion is
 * "success" only for a score of 5 and "failure" otherwise, and its summary
 * embeds the score (`x/5`) and the finding count. One truth (ULTRATHINK-56):
 * when the caller supplies the score the merge gate judges (`gateScore` -
 * the gating score: driver-computed in gate mode, self-assessed in shadow
 * mode), the conclusion, title and summary are all computed from THAT
 * score, so the status context can never carry a different number from
 * the gate's; any divergence from the reviewer's self-assessed score is
 * named in the summary and the finding count follows the ledger the
 * judged score was computed from, never the raw comments alone. F-19
 * (owner ruling, 2026-12-31): shadow mode fails closed - when the caller
 * names the mode as shadow, the conclusion is failure whatever the judged
 * score, because in shadow that score is the reviewer's self-assessed
 * number and it is never posted as a passing check; the shadow switch
 * itself stays (SPE-47511), and the driver score remains on the run log.
 * `parseMuseScore` reads a
 * Muse review body back into a score with the same `d / 5` shape as Greptile's
 * `parseScore`; anything unparseable is null, never a guess. A failing review
 * with findings carries the Fix with Muse check-run action
 * (MUSE_FIX_ACTION_ID): GitHub renders it as a button on the check, and
 * clicking it delivers `check_run.requested_action` to the App webhook.
 */
import { redactSecrets } from "../redact.ts";
import { defaultRun } from "./run.ts";
import { GREPTILE_MAX_SCORE, type ReviewResult, type Run } from "./types.ts";

/** Check-run name for the Muse review verdict. */
export const MUSE_CHECK_NAME = "Ultrathink Muse Review";

/** Identifier of the Fix with Muse action offered on a failing check run. */
export const MUSE_FIX_ACTION_ID = "fix-with-muse";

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

/** One-line summary embedding the score (`x/5`) and the finding count.
 * `findingCount` overrides the reviewer-comment count when the judged
 * score was computed from the findings ledger (driver score), whose open
 * count - not the raw comment count - is what the score was derived from. */
export function museCheckSummary(
	review: Pick<ReviewResult, "score" | "comments"> & { findingCount?: number },
): string {
	const score = review.score === null ? "no score" : `${review.score}/${GREPTILE_MAX_SCORE}`;
	const n = review.findingCount ?? review.comments.length;
	return `Muse review: ${score}, ${n} finding${n === 1 ? "" : "s"}`;
}

/** Check title for a review skipped before it ran because no reviewer leg was credentialed. */
export const MUSE_SKIPPED_TITLE = "Muse review skipped - manual review required";

/**
 * One-line degraded summary: names why the review was skipped and states the
 * absence of a score, so the outcome can never be read as a pass. `action_required`
 * is the only honest conclusion here: the repo's own check classifier counts it as
 * failing (github.ts FAILED_CONCLUSIONS) and branch protection never satisfies a
 * required check with it, so a skipped review blocks the merge exactly like a
 * failed one - it just says why.
 */
export function museSkippedSummary(reason: string): string {
	return `review skipped: ${reason} - no score was produced and this check is not a passing review. Manual review required.`;
}

/**
 * Posts the degraded verdict for a run that refused to review for missing
 * credentials, as a completed `action_required` check run on `headSha`. Same
 * fail-closed contract as postMuseCheck: a non-zero `gh api` exit returns
 * ok:false with the first line of stderr; no score is ever fabricated.
 */
export function postMuseSkippedCheck(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	headSha: string;
	reason: string;
	timeoutMs?: number;
}): { ok: true } | { ok: false; error: string } {
	const run = input.run ?? defaultRun;
	const payload = JSON.stringify({
		name: MUSE_CHECK_NAME,
		head_sha: input.headSha,
		status: "completed",
		conclusion: "action_required",
		output: {
			title: MUSE_SKIPPED_TITLE,
			summary: museSkippedSummary(input.reason),
		},
	});
	const result = run(
		["gh", "api", `repos/${input.repo}/check-runs`, "--method", "POST", "--input", "-"],
		{
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
			stdin: payload,
		},
	);
	if (result.exitCode !== 0) {
		const line = (result.stderr || result.stdout).replace(/\s+/g, " ").trim().slice(0, 200);
		return { ok: false, error: line || "gh api check-runs failed" };
	}
	return { ok: true };
}

/**
 * Posts the review verdict as a completed check run on `headSha`. Fails closed:
 * a non-zero `gh api` exit returns ok:false with the first line of stderr.
 */
export function postMuseCheck(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	headSha: string;
	review: Pick<ReviewResult, "score" | "comments" | "error" | "driverScore" | "verdict">;
	/**
	 * The judged score for this review (`checkScore` in merge.ts: the
	 * driver-computed score in gate mode, the reviewer's self-assessed
	 * score in shadow mode - and the self-assessed score when no driver
	 * score was computed; fail-closed null when the review itself
	 * failed). REQUIRED - there
	 * is deliberately no fallback to the reviewer's self-assessed score:
	 * an omitted judged score was the F-5 divergence, where an un-updated
	 * caller silently re-authorised the model-controlled number as the
	 * check's conclusion. The check's conclusion, title and summary are
	 * computed from this score alone (ULTRATHINK-56: one truth).
	 */
	gateScore: number | null;
	/**
	 * Which score `gateScore` is (`gatingScoreSource` in merge.ts):
	 * "driver" when the ledger driver score judged it, "reviewer" when
	 * the reviewer's self-assessed score did (shadow mode). Carried
	 * explicitly because the two can be equal by value, and equality
	 * cannot tell them apart: only a driver-judged score may take the
	 * ledger's open count as its finding count. Absent or null never
	 * takes the ledger count.
	 */
	gateScoreSource?: "driver" | "reviewer" | null;
	/**
	 * The driver-score gate mode the judged score was produced under
	 * (`driverScoreGateMode` in merge.ts), named by the caller under the
	 * same env that produced the score. F-19 (owner ruling, 2026-12-31):
	 * "shadow" fails this check closed - the conclusion is failure
	 * whatever the judged score, because in shadow mode that score is
	 * the reviewer's self-assessed score, and the self-assessed number
	 * is never posted as a passing check. Absent names no mode and keeps
	 * the score-judged behaviour (the typed callers in muse-ci/cli
	 * always pass it).
	 */
	gateMode?: "gate" | "shadow";
	/**
	 * The gate's open-comments condition (`ShipConfig.requireNoComments`),
	 * forwarded by the caller so the check mirrors the gate exactly
	 * (F-18): with it set, a review carrying open comments fails this
	 * check even at a judged 5/5, exactly as `reviewPasses` fails it -
	 * a success conclusion the gate contradicts would be a second truth
	 * on the surface branch protection acts on. Absent for callers that
	 * judge no gate (the score-only behaviour).
	 */
	requireNoComments?: boolean;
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
}): { ok: true } | { ok: false; error: string } {
	const run = input.run ?? defaultRun;
	// One truth: the judged score drives the conclusion, the title and
	// the summary - never a second number, and never a fallback. An
	// untyped caller that omits it passes undefined at runtime: normalise
	// to the fail-closed null, never to the reviewer's self-assessed score.
	const judgedScore = input.gateScore ?? null;
	// F-19 (owner ruling, 2026-12-31): shadow mode fails closed. In
	// shadow the judged score is the reviewer's self-assessed score;
	// it is logged on the run log, never posted as a passing check.
	const shadowClosed = input.gateMode === "shadow";
	// F-20: a genuinely score-less verdict review (a native verdict with
	// no score of either kind) is judged by its verdict at the gate -
	// the same shape `isScoreLessVerdictReview` confines the verdict
	// branch to in merge.ts. Judging it here by the absent score would
	// fail a review the gate passes: the same divergence, in the fail
	// direction.
	const verdictJudged =
		input.review.score === null &&
		input.review.driverScore === undefined &&
		input.review.verdict !== undefined
			? input.review.verdict
			: undefined;
	// F-18: the gate's open-comments condition, mirrored.
	const commentsBlock = input.requireNoComments === true && input.review.comments.length > 0;
	const conclusion = shadowClosed
		? "failure"
		: verdictJudged !== undefined
			? verdictJudged === "pass" && !commentsBlock
				? "success"
				: "failure"
			: commentsBlock
				? "failure"
				: museCheckConclusion(judgedScore);
	// A failed review says why on the check: the leg errors, redacted.
	const failure =
		judgedScore === null && input.review.error
			? `\n\n${redactSecrets(input.review.error).slice(0, 2000)}`
			: "";
	// F-4: when the judged score came from the ledger, the count must be
	// the ledger's open count that produced it (a self-assessed 5/5 with
	// raw comments, or 0 comments with a security-stage finding, must not
	// pair the driver score with an incoherent comment count); when it
	// diverges from the self-assessment, name that assessment in the
	// summary so the failure/success conclusion cannot be misread.
	// The ledger count is taken from the score's SOURCE, never from
	// value equality: in shadow mode a self-assessed score that happens
	// to equal the driver score came from the reviewer, and pairing it
	// with the ledger count would misstate the judged score's findings.
	const driverOpen =
		input.gateScoreSource === "driver" &&
		judgedScore !== null &&
		input.review.driverScore !== undefined
			? input.review.driverScore.openBlockers +
				input.review.driverScore.openMajors +
				input.review.driverScore.openMinors +
				input.review.driverScore.openNits
			: undefined;
	const divergence =
		input.review.score !== null && judgedScore !== input.review.score
			? ` (reviewer self-assessed ${input.review.score}/${GREPTILE_MAX_SCORE})`
			: "";
	const summaryInput = {
		score: judgedScore,
		comments: input.review.comments,
		...(driverOpen !== undefined ? { findingCount: driverOpen } : {}),
	};
	const summary =
		(verdictJudged !== undefined
			? `Muse review: verdict ${verdictJudged} (no score), ${input.review.comments.length} finding${input.review.comments.length === 1 ? "" : "s"}${failure}`
			: `${museCheckSummary(summaryInput)}${divergence}${failure}`) +
		(commentsBlock ? " - open comments block the gate (requireNoComments)" : "") +
		(shadowClosed
			? " - shadow mode: this check fails closed (owner ruling, F-19); the judged score is the reviewer's self-assessed score, which is never posted as a passing check"
			: "");
	const title =
		verdictJudged !== undefined
			? `Muse review verdict: ${verdictJudged}${shadowClosed ? " (shadow - fails closed)" : ""}`
			: judgedScore === null
				? "Muse review failed"
				: `Muse review ${judgedScore}/${GREPTILE_MAX_SCORE}${shadowClosed ? " (shadow - fails closed)" : ""}`;
	const checkText = [input.workOrderText, input.kbRequestText]
		.filter((text) => text !== undefined && text.length > 0)
		.join("\n");
	const payload = JSON.stringify({
		name: MUSE_CHECK_NAME,
		head_sha: input.headSha,
		status: "completed",
		conclusion,
		output: {
			title,
			summary,
			...(checkText.length > 0 ? { text: checkText } : {}),
		},
		...(conclusion === "failure" &&
		(input.review.comments.length > 0 || (driverOpen !== undefined && driverOpen > 0))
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
	const result = run(
		["gh", "api", `repos/${input.repo}/check-runs`, "--method", "POST", "--input", "-"],
		{
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
			stdin: payload,
		},
	);
	if (result.exitCode !== 0) {
		const line = (result.stderr || result.stdout).replace(/\s+/g, " ").trim().slice(0, 200);
		return { ok: false, error: line || "gh api check-runs failed" };
	}
	return { ok: true };
}
