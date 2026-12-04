// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The deterministic local rubric: the fallback used when the Jev rail is unavailable and the pre-defined default
 * alone is not conservative enough.
 *
 * It may only do two things, never a third: `safer-default` (take the pre-defined conservative default: the least
 * action, fail-open) or `defer-to-htil` (hand the question to a human). It never computes which option is cheaper
 * or preferable on the user's behalf: that would be inventing a preference. Capability-based: the rubric can
 * *recognise* a budget/spend/data-loss/identity dimension in the question text, and for those it defers, because
 * only a human can weigh the trade-off. Benign, reversible questions take the safer default.
 *
 * Every output of this module is labelled by provenance (`local-rubric` in provenance.ts) wherever it lands.
 */
import type { DecisionQuestion } from "./types.ts";

export type LocalRubricMove = "safer-default" | "defer-to-htil";

/** The only moves this rubric can ever make, in one place so a test can prove it. */
export const LOCAL_RUBRIC_MOVES: readonly LocalRubricMove[] = ["safer-default", "defer-to-htil"];

/**
 * Words marking a question with a budget/spend, data-loss, identity or ship-to-production dimension: deferring is
 * the only conservative move, because taking a default would spend, lose or expose something.
 */
const CONSEQUENTIAL =
	/\b(budget|spend|spending|cost|price|money|credit|payment|pay|buy|purchase|refund|charge|data[- ]?loss|los(e|ing)|delete|deletion|destroy|erase|drop|irreversible|overwrite|truncate|identity|auth|credential|password|secret|token|production|prod\b|deploy|launch|ship\s+to|merge\s+to|publish|publicly|force[- ]?push|wipe|purge)\b/i;

/** The question's whole text: instructions plus every criterion's text. A bare string is its own text. */
function questionText(question: DecisionQuestion | string): string {
	if (typeof question === "string") return question;
	const parts = [question.instructions];
	if (question.type === "noul") {
		parts.push(question.criteria?.true ?? "", question.criteria?.false ?? "");
	} else if (question.type === "choice") {
		for (const text of Object.values(question.criteria)) parts.push(text);
	} else {
		for (const criterion of question.criteria) parts.push(criterion);
	}
	return parts.join(" ");
}

/**
 * The rubric's move for `question`: `defer-to-htil` when the question has a budget/spend, data-loss, identity or
 * ship dimension, else `safer-default`. Deterministic and pure; never any other value.
 */
export function chooseSaferDefault(question: DecisionQuestion | string): LocalRubricMove {
	return CONSEQUENTIAL.test(questionText(question)) ? "defer-to-htil" : "safer-default";
}
