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
 * judged score was computed from, never the raw comments alone. `parseMuseScore` reads a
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
	review: Pick<ReviewResult, "score" | "comments" | "error" | "driverScore">;
	/**
	 * The gating score for this review (`checkScore` in merge.ts: exactly
	 * `gatingScore` - driver-computed in gate mode, self-assessed in
	 * shadow mode). When supplied, the check's conclusion, title and
	 * summary are computed from it instead of the reviewer's self-assessed
	 * score, so the check run and the gate state one truth (ULTRATHINK-56)
	 * in BOTH modes. Every driver call site supplies it; absent only where
	 * no judged score exists, where the self-assessed score is used.
	 */
	gateScore?: number | null;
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
	// One truth: the judged score (the gate's score, when supplied) drives
	// the conclusion, the title and the summary - never a second number.
	const judgedScore = input.gateScore !== undefined ? input.gateScore : input.review.score;
	const conclusion = museCheckConclusion(judgedScore);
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
	const driverOpen =
		input.review.driverScore !== undefined &&
		input.gateScore !== undefined &&
		input.gateScore === input.review.driverScore.score
			? input.review.driverScore.openBlockers +
				input.review.driverScore.openMajors +
				input.review.driverScore.openMinors +
				input.review.driverScore.openNits
			: undefined;
	const divergence =
		input.review.score !== null && judgedScore !== input.review.score
			? ` (reviewer self-assessed ${input.review.score}/${GREPTILE_MAX_SCORE})`
			: "";
	const summary = `${museCheckSummary({ score: judgedScore, comments: input.review.comments, ...(driverOpen !== undefined ? { findingCount: driverOpen } : {}) })}${divergence}${failure}`;
	const title =
		judgedScore === null
			? "Muse review failed"
			: `Muse review ${judgedScore}/${GREPTILE_MAX_SCORE}`;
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
