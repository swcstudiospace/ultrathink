// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import {
	type DriverScoreGateMode,
	GREPTILE_MAX_SCORE,
	type PrStatus,
	type ReviewResult,
	type ReviewWaiver,
	type ShipConfig,
} from "./types.ts";

/**
 * Env var that forces driver-score SHADOW mode for a run (Wave 2, SPE-47511):
 * `MUSE_DRIVER_SCORE_SHADOW=on` (also 1/true/yes/shadow) logs both scores but
 * gates on the reviewer's self-assessed score - the pre-flip behaviour, kept
 * for one release as the rollback. `off` (also 0/false/no/gate) forces gating
 * on the driver score. Unset or malformed falls back to
 * `ShipConfig.driverScoreGate`, whose default is "gate".
 */
export const DRIVER_SCORE_SHADOW_ENV = "MUSE_DRIVER_SCORE_SHADOW";

const SHADOW_ON_VALUES: { [value: string]: boolean } = {
	on: true,
	"1": true,
	true: true,
	yes: true,
	shadow: true,
};
const SHADOW_OFF_VALUES: { [value: string]: boolean } = {
	off: true,
	"0": true,
	false: true,
	no: true,
	gate: true,
};

/**
 * The effective driver-score gate mode: the env shadow switch wins when it
 * carries a recognised value, then the config field, then the "gate" default.
 */
export function driverScoreGateMode(
	config: Pick<ShipConfig, "driverScoreGate">,
	// Required, deliberately no process.env default (F-6): every gating
	// decision in a run must be judged under the SAME env the run was
	// given. A default anywhere in this family let one surface judge by
	// an injected env while another silently judged by process.env.
	env: Record<string, string | undefined>,
): DriverScoreGateMode {
	const raw = env[DRIVER_SCORE_SHADOW_ENV]?.trim().toLowerCase();
	if (raw !== undefined && raw !== "") {
		if (SHADOW_ON_VALUES[raw] === true) return "shadow";
		if (SHADOW_OFF_VALUES[raw] === true) return "gate";
	}
	return config.driverScoreGate ?? "gate";
}

/** The score the verdict CHECK judges (ULTRATHINK-56): exactly the score
 * the merge gate judges (`gatingScore`), in gate and shadow modes alike.
 * The check is the surface branch protection acts on, so in gate mode
 * its conclusion never diverges from the gate's decision in the same
 * run: both judge the driver-computed score. Shadow mode is the one
 * deliberate divergence, by owner ruling (F-19, 2026-12-31): the gate
 * still judges the reviewer's self-assessed score (driver score logged
 * only), but the check fails closed - postMuseCheck posts a failure
 * conclusion in shadow, so the self-assessed number is never posted as
 * a passing check. Fail-closed like the gate: a review that produced
 * no self-assessed score has no judged score, however the ledger
 * scored it. */
export function checkScore(
	config: Pick<ShipConfig, "driverScoreGate">,
	review: Pick<ReviewResult, "score" | "driverScore">,
	// Required, deliberately no `process.env` default (F-6): the score this
	// returns must be judged by the SAME env the merge gate in the same run
	// was given. A default here let a caller pass an injected env to the
	// gate and silently judge the check by `process.env` instead.
	env: Record<string, string | undefined>,
): number | null {
	return gatingScore(config, review, env);
}

/** Which score `gatingScore` judges: the ledger driver score, or the
 * reviewer's self-assessed score. Named by the mode that produced the
 * judged score, never inferred from its value - the two can be equal,
 * and only the source says which count (ledger or comments) belongs
 * with it. Null exactly when there is no judged score (fail-closed). */
export type GatingScoreSource = "driver" | "reviewer";

export function gatingScoreSource(
	config: Pick<ShipConfig, "driverScoreGate">,
	review: Pick<ReviewResult, "score" | "driverScore">,
	// Required for the same F-6 reason as `checkScore`: the source must be
	// named under the same env that produced the judged score.
	env: Record<string, string | undefined>,
): GatingScoreSource | null {
	if (review.score === null) return null;
	if (driverScoreGateMode(config, env) === "gate" && review.driverScore !== undefined) {
		return "driver";
	}
	return "reviewer";
}

/**
 * The score the gate judges for a review: the driver-computed score when one
 * was recorded and the mode is "gate"; otherwise the reviewer's self-assessed
 * score. A score-less native verdict (CodeRabbit) is never judged by score -
 * callers check `verdict` before consulting this.
 */
export function gatingScore(
	config: Pick<ShipConfig, "driverScoreGate">,
	review: Pick<ReviewResult, "score" | "driverScore">,
	env: Record<string, string | undefined>,
): number | null {
	// Fail closed on a missing self-assessed score, as the gate always has:
	// a driver score never substitutes for a review that produced no score.
	if (review.score === null) return null;
	if (driverScoreGateMode(config, env) === "gate" && review.driverScore !== undefined) {
		return review.driverScore.score;
	}
	return review.score;
}

/**
 * One log line naming BOTH scores and the mode that judged them. Emitted by
 * the CI driver per reconciled round, so shadow mode's "log both scores"
 * contract (and the gate mode's audit trail) is on the run log either way.
 */
export function gateScoreLogLine(
	config: Pick<ShipConfig, "driverScoreGate">,
	review: Pick<ReviewResult, "score" | "driverScore">,
	env: Record<string, string | undefined>,
): string {
	const mode = driverScoreGateMode(config, env);
	const selfAssessed =
		review.score === null || review.score === undefined
			? "none"
			: `${review.score}/${GREPTILE_MAX_SCORE}`;
	const driver =
		review.driverScore === undefined ? "none" : `${review.driverScore.score}/${GREPTILE_MAX_SCORE}`;
	const judged =
		mode === "gate" && review.driverScore !== undefined ? "driver" : "reviewer self-assessed";
	return `driver-score gate [${mode}]: reviewer self-assessed ${selfAssessed}, driver-computed ${driver}; gating on ${judged}`;
}

/** True when `waiver` is an explicit reviewer-"none" waiver (only honoured while the config still says "none"). */
export function isReviewWaiver(
	config: Pick<ShipConfig, "reviewer">,
	waiver: ReviewWaiver | undefined,
	headSha?: string,
): waiver is ReviewWaiver {
	return (
		config.reviewer === "none" &&
		waiver?.reviewer === "none" &&
		(headSha === undefined || waiver.headSha === headSha)
	);
}

/**
 * True only for a genuinely score-less native-verdict review (CodeRabbit):
 * a verdict is present AND no score of either kind was produced. A review
 * carrying a verdict alongside a score is judged by its gating score -
 * never by the verdict - so the gate and the check can never diverge on a
 * self-asserted "pass" (F-10/F-14/F-16). Producers honour this shape
 * (CodeRabbit's base is score: null with no driverScore; scored providers
 * never set verdict); this predicate makes the gate enforce the shape
 * rather than trust it.
 */
function isScoreLessVerdictReview(
	review: Pick<ReviewResult, "score" | "driverScore" | "verdict">,
): boolean {
	return review.verdict !== undefined && review.score === null && review.driverScore === undefined;
}

/**
 * The review side of the gate: a completed review whose GATING score (see
 * `gatingScore`: the driver-computed score by default, the reviewer's
 * self-assessed score in shadow mode or when no driver score was recorded)
 * is at or above minScore, with no open comments (when required).
 * A score-less native verdict (CodeRabbit) is judged by its verdict, never by a synthesized score. An explicit
 * reviewer-"none" waiver for the review's head (or, with no review, for the gated head) also passes this side;
 * without a review or a waiver it fails.
 */

export function reviewPasses(
	config: ShipConfig,
	review: ReviewResult | undefined,
	waiver: ReviewWaiver | undefined,
	env: Record<string, string | undefined>,
): boolean {
	if (isReviewWaiver(config, waiver, review?.headSha)) return true;
	if (!review || review.status !== "completed") return false;
	if (isScoreLessVerdictReview(review)) {
		return review.verdict === "pass" && (!config.requireNoComments || review.comments.length === 0);
	}
	const score = gatingScore(config, review, env);
	if (score === null || score < config.minScore) return false;
	return !config.requireNoComments || review.comments.length === 0;
}

export function mergeGate(input: {
	config: ShipConfig;
	status: PrStatus;
	latest?: ReviewResult;
	waiver?: ReviewWaiver;
	// Required (F-6): see driverScoreGateMode - no process.env fallback.
	env: Record<string, string | undefined>;
	/**
	 * The findings-return exemption (owner review-flow ruling, 2026-12-29):
	 * the ledger's recorded final score of a completed final scoring pass.
	 * The record carries the head it was scored on, and the exemption is
	 * applied only when the review being gated is of that head - the
	 * binding is verified here, not trusted to the caller. When it
	 * applies, the score and open-comments checks do not gate (the
	 * recorded score is reported in the reason, exactly as achieved),
	 * while every other condition (a completed review of this head, PR
	 * open, mergeable, CI checks) still applies in full.
	 */
	findingsReturn?: { score: number; headSha: string };
	/**
	 * The Candidate B acceptance (VEYRA W4 pilot; adopted as the estate
	 * review policy 2027-01-01): the absolute check's verdict for the head
	 * being gated, computed by the caller (mergeGate judges no CI itself).
	 * The record carries the head it was evaluated at, and the acceptance
	 * is applied only when the review being gated is a completed scored
	 * review of that head - the binding is verified here, not trusted to
	 * the caller. When it applies and the verdict passed, the score and
	 * open-comments checks do not gate (the score is recorded exactly as
	 * achieved), and the plain CI checks condition is replaced by the
	 * verdict: the absolute check is the CI judgement for this head, its
	 * baseline-red exclusions included. Every other condition (a completed
	 * review of this head, PR open, mergeable) still applies in full.
	 */
	candidateB?: { headSha: string; passed: boolean };
}): {
	ok: boolean;
	reason: string;
} {
	const { config, status, latest, waiver } = input;
	const env = input.env;
	const fail = (reason: string) => ({ ok: false, reason });
	const waived = isReviewWaiver(config, waiver, status.headSha);
	// The findings-return exemption, bound to the head the final pass
	// scored (see the input doc): defined only for the muse driver's own
	// scored reviews of exactly that head.
	const returned =
		!waived &&
		latest !== undefined &&
		latest.verdict === undefined &&
		input.findingsReturn !== undefined &&
		(latest.headSha ?? status.headSha) === input.findingsReturn.headSha
			? input.findingsReturn
			: undefined;
	// The Candidate B acceptance, bound to the head its absolute check
	// evaluated (see the input doc): defined only for a passed verdict on
	// a completed scored review of exactly that head.
	const bAccepted =
		!waived &&
		latest !== undefined &&
		latest.verdict === undefined &&
		input.candidateB !== undefined &&
		input.candidateB.passed &&
		(latest.headSha ?? status.headSha) === input.candidateB.headSha
			? input.candidateB
			: undefined;
	if (!waived) {
		if (!latest) return fail("no review has run");
		if (latest.status !== "completed") return fail(`review ${latest.status}`);
		if (latest.headSha && latest.headSha !== status.headSha)
			return fail("review is for an older commit");
		if (isScoreLessVerdictReview(latest)) {
			if (latest.verdict === "fail")
				return fail(
					latest.comments.length > 0
						? `CodeRabbit reported ${latest.comments.length} open finding(s)`
						: "CodeRabbit verdict: fail",
				);
			if (config.requireNoComments && latest.comments.length > 0) {
				return fail(`${latest.comments.length} open review comment(s)`);
			}
		} else {
			const score = gatingScore(config, latest, env);
			if (score === null) return fail("review has no score");
			// With the exemption in force the final pass's score is the
			// record, not a bar: neither it nor the comments it left open
			// hold the merge. Candidate B's acceptance is the same shape:
			// the quiet round's score is recorded as achieved, and the
			// absolute check - not the score - judged this head.
			if (returned === undefined && bAccepted === undefined) {
				if (score < config.minScore) {
					const onDriver =
						driverScoreGateMode(config, env) === "gate" && latest.driverScore !== undefined;
					return fail(
						onDriver
							? `driver score ${score}/${GREPTILE_MAX_SCORE} is below ${config.minScore}/${GREPTILE_MAX_SCORE} (reviewer self-assessed ${latest.score}/${GREPTILE_MAX_SCORE})`
							: `review score ${score}/${GREPTILE_MAX_SCORE} is below ${config.minScore}/${GREPTILE_MAX_SCORE}`,
					);
				}
				if (config.requireNoComments && latest.comments.length > 0) {
					return fail(`${latest.comments.length} open review comment(s)`);
				}
			}
		}
	}
	if (status.state !== "OPEN") return fail(`PR is ${status.state.toLowerCase()}`);
	if (status.mergeable === "CONFLICTING") return fail("merge conflicts");
	if (status.mergeable === "UNKNOWN") return fail("GitHub has not computed mergeability yet");
	// Under a Candidate B acceptance the plain CI rollup is not the
	// judgement: the caller's absolute check at this head - baseline-red
	// legs excluded under the corrected section 5 - already judged the
	// checks, and a baseline-red leg failing is exactly what it excludes.
	if (bAccepted === undefined) {
		if (status.checks === "failing") return fail("CI checks failing");
		if (status.checks === "pending") return fail("CI checks pending");
	}
	return {
		ok: true,
		reason: waived
			? "ready to merge (review waived: reviewer none)"
			: returned !== undefined
				? `ready to merge (final score ${returned.score}/${GREPTILE_MAX_SCORE} recorded after findings return; the score does not gate - owner ruling 2026-12-29)`
				: bAccepted !== undefined
					? "ready to merge (candidate B: quiet round; the absolute check passed at this head and the score is recorded as achieved - owner adoption 2027-01-01)"
					: "ready to merge",
	};
}
