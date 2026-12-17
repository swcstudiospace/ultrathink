// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CP02 paired-cohort comparator (VEYRA Wave 2) - a faithful port of the
 * pilot's compare.py semantics. An offline evaluation utility beside the
 * driver: it reconciles both arms with the exact CP02 reconciler and
 * reports per-family accepted counts, lost tasks and family regressions.
 * It never claims acceptance: READY means ready for evaluator review.
 * The pilot's CLI concerns (frozen cohort file hash, process exit codes)
 * stay with the offline caller, not this pure function.
 */
import {
	CP02_LIMITS,
	type Cp02Cohort,
	type Cp02Comparison,
	type Cp02Export,
	type Cp02FamilyResult,
} from "./types.ts";
import { quantiseDecimal, reconcileCp02 } from "./reconcile.ts";
import { isDigest, isIdent, isRecord, requireCp02 } from "./validate.ts";

export function compareCp02(
	cohort: Cp02Cohort,
	baseline: Cp02Export,
	candidate: Cp02Export,
): Cp02Comparison {
	requireCp02(
		isRecord(cohort) &&
			Object.keys(cohort).length === 2 &&
			Object.hasOwn(cohort, "cohort_id") &&
			Object.hasOwn(cohort, "tasks"),
		"invalid cohort",
	);
	requireCp02(
		isIdent(cohort.cohort_id) && Array.isArray(cohort.tasks) && cohort.tasks.length > 0,
		"empty/invalid cohort",
	);
	const expected = new Map<string, { rubric: string; family: string }>();
	for (const t of cohort.tasks) {
		requireCp02(
			isRecord(t) &&
				Object.keys(t).length === 3 &&
				Object.hasOwn(t, "task_id") &&
				Object.hasOwn(t, "rubric") &&
				Object.hasOwn(t, "family"),
			"invalid cohort row",
		);
		requireCp02(
			isIdent(t.task_id) && isDigest(t.rubric) && isIdent(t.family),
			"invalid cohort identity",
		);
		requireCp02(!expected.has(t.task_id), "duplicate cohort task");
		expected.set(t.task_id, { rubric: t.rubric, family: t.family });
	}

	const b = reconcileCp02(baseline);
	const c = reconcileCp02(candidate);
	requireCp02(b.scope !== c.scope, "arms must have distinct scopes");
	for (const arm of [baseline, candidate]) {
		const actual = new Map(arm.tasks.map((t) => [t.task_id, t.rubric]));
		requireCp02(
			actual.size === expected.size &&
				[...expected.entries()].every(([k, v]) => actual.get(k) === v.rubric),
			"cohort/rubric mismatch",
		);
	}
	const billRefs = (arm: Cp02Export) =>
		new Set(arm.billing.map((r) => JSON.stringify([r.source, r.billing_id])));
	const bRefs = billRefs(baseline);
	requireCp02(
		[...billRefs(candidate)].every((r) => !bRefs.has(r)),
		"billing reference shared between arms",
	);

	const complete = b.billing_complete_for_declared_scope && c.billing_complete_for_declared_scope;
	const ba = new Set(b.accepted_tasks);
	const ca = new Set(c.accepted_tasks);
	// Object.fromEntries defines own properties, so a "__proto__" family is
	// a real key instead of setting the prototype on a plain {}.
	const families: Record<string, Cp02FamilyResult> = Object.fromEntries(
		[...new Set([...expected.values()].map((t) => t.family))]
			.sort()
			.map((f) => [
				f,
				{
					tasks: [...expected.values()].filter((t) => t.family === f).length,
					baseline_accepted: [...ba].filter((k) => expected.get(k)?.family === f).length,
					candidate_accepted: [...ca].filter((k) => expected.get(k)?.family === f).length,
				},
			]),
	);
	const regressions = Object.keys(families)
		.filter(
			(f) =>
				(families[f] as Cp02FamilyResult).candidate_accepted <
				(families[f] as Cp02FamilyResult).baseline_accepted,
		)
		.sort();
	const lost = [...ba].filter((k) => !ca.has(k)).sort();

	// Declared change in billing cost per accepted task: exact rational
	// arithmetic (pilot Decimal): old = b_micros/|ba|, new = c_micros/|ca|,
	// pct = (new/old - 1) * 100, quantised to 2 dp. Only when both arms'
	// accounting is complete, both accepted sets are non-empty, and the
	// baseline per-accepted figure is non-zero.
	let delta: string | null = null;
	if (complete && ba.size > 0 && ca.size > 0) {
		const bMicros = BigInt(b.known_billing_usd_micros);
		const cMicros = BigInt(c.known_billing_usd_micros);
		if (bMicros !== 0n) {
			// (new/old - 1) * 100 = (cMicros*|ba| - bMicros*|ca|) * 100 / (bMicros*|ca|)
			const numerator = (cMicros * BigInt(ba.size) - bMicros * BigInt(ca.size)) * 100n;
			const denominator = bMicros * BigInt(ca.size);
			delta = quantiseDecimal(numerator, denominator, 2);
		}
	}

	let status: Cp02Comparison["status"];
	if (!complete) status = "BLOCKED_INCOMPLETE_ACCOUNTING";
	else if (ba.size === 0 || ca.size === 0) status = "BLOCKED_NO_COMPARABLE_ACCEPTED_OUTPUT";
	else if (
		lost.length > 0 ||
		regressions.length > 0 ||
		b.contested_tasks.length > 0 ||
		c.contested_tasks.length > 0
	)
		status = "HOLD_REGRESSION_OR_CONTESTED";
	else status = "READY_FOR_EVALUATOR_REVIEW";

	return {
		status,
		cohort_id: cohort.cohort_id,
		tasks: expected.size,
		baseline: b,
		candidate: c,
		families,
		lost_baseline_tasks: lost,
		regressed_families: regressions,
		declared_billing_cost_per_accepted_change_pct: delta,
		limits: CP02_LIMITS,
	};
}
