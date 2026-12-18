// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CP02 reconciler (VEYRA Wave 2) - a faithful port of the pilot's
 * reconcile.py semantics, in pilot order. Pure: takes a pre-normalised
 * export, validates it fail-closed (validate.ts), and computes the
 * accepted/contested outcome sets plus cost-per-accepted-outcome.
 *
 * Accounting, not a gate: the result is descriptive. It never feeds
 * computeDriverScore and never changes a verdict. Missing billing and
 * missing tokens are reported as missing, never as zero; a per-accepted
 * USD figure is produced only when billing is complete for the declared
 * scope and at least one task is accepted.
 */
import { CP02_TRUST_BOUNDARY, type Cp02Export, type Cp02Reconciliation } from "./types.ts";
import {
	ATTEMPT_FIELDS,
	BILLING_FIELDS,
	type Cp02AttemptRow,
	type Cp02BillingRowIndexed,
	type Cp02ReviewRow,
	type Cp02TaskRow,
	REVIEW_FIELDS,
	TASK_FIELDS,
	indexed,
	isAmount,
	isDigest,
	isIdent,
	isRecord,
	requireCp02,
} from "./validate.ts";

/**
 * Exact decimal quantisation (the pilot's Decimal.quantize, ROUND_HALF_EVEN)
 * over a bigint rational: renders numerator/denominator with exactly `dp`
 * decimal places, never via float division.
 */
export function quantiseDecimal(numerator: bigint, denominator: bigint, dp: number): string {
	requireCp02(
		Number.isSafeInteger(dp) && dp >= 0,
		"decimal: dp must be a non-negative integer",
	);
	requireCp02(denominator > 0n, "decimal: denominator must be positive");
	const negative = numerator < 0n;
	const absNum = negative ? -numerator : numerator;
	const scale = 10n ** BigInt(dp);
	const scaled = absNum * scale;
	let q = scaled / denominator;
	const r = scaled % denominator;
	const twice = r * 2n;
	if (twice > denominator || (twice === denominator && q % 2n === 1n)) q += 1n;
	const intPart = q / scale;
	const fracPart = q % scale;
	const sign = negative ? "-" : "";
	if (dp === 0) return `${sign}${intPart.toString()}`;
	return `${sign}${intPart.toString()}.${fracPart.toString().padStart(dp, "0")}`;
}

export function reconcileCp02(data: Cp02Export): Cp02Reconciliation {
	requireCp02(
		isRecord(data) &&
			Object.keys(data).length === 6 &&
			["scope", "inventory_complete", "tasks", "attempts", "reviews", "billing"].every((k) =>
				Object.hasOwn(data, k),
			),
		"invalid export envelope",
	);
	requireCp02(
		isIdent(data.scope) && typeof data.inventory_complete === "boolean",
		"invalid scope/inventory declaration",
	);
	const tasks = indexed<Cp02TaskRow>(data.tasks, "task_id", TASK_FIELDS);
	const attempts = indexed<Cp02AttemptRow>(data.attempts, "attempt_id", ATTEMPT_FIELDS);
	const reviews = indexed<Cp02ReviewRow>(data.reviews, "review_id", REVIEW_FIELDS);
	const bill = indexed<Cp02BillingRowIndexed>(data.billing, "attempt_id", BILLING_FIELDS);

	for (const t of tasks.values()) {
		requireCp02(
			Number.isSafeInteger(t.revision) &&
				t.revision >= 1 &&
				isDigest(t.artifact) &&
				isDigest(t.rubric),
			"invalid task revision/digest",
		);
	}
	for (const a of attempts.values()) {
		const task = tasks.get(a.task_id);
		requireCp02(
			isIdent(a.task_id) && task !== undefined && isIdent(a.principal),
			"invalid attempt attribution",
		);
		requireCp02(
			Number.isSafeInteger(a.revision) &&
				a.revision >= 1 &&
				task !== undefined &&
				a.revision <= task.revision,
			"invalid attempt revision",
		);
		requireCp02(
			(a.kind === "build" || a.kind === "review") &&
				(a.state === "completed" ||
					a.state === "failed" ||
					a.state === "cancelled" ||
					a.state === "running"),
			"invalid attempt kind/state",
		);
		requireCp02(a.artifact === null || isDigest(a.artifact), "invalid attempt artifact");
		requireCp02(
			a.state !== "completed" || isDigest(a.artifact),
			"completed attempt without artifact",
		);
		requireCp02(a.tokens === null || isAmount(a.tokens), "invalid token count");
	}
	const refs = new Set<string>();
	for (const [aid, b] of bill) {
		requireCp02(
			attempts.has(aid) && isIdent(b.billing_id) && isIdent(b.source) && isAmount(b.usd_micros),
			"invalid billing row",
		);
		const k = JSON.stringify([b.source, b.billing_id]);
		requireCp02(!refs.has(k), "billing reference reused across attempts");
		refs.add(k);
	}

	const producers = new Map<string, Set<string>>();
	const producerKey = (taskId: string, revision: number, artifact: string | null) =>
		JSON.stringify([taskId, revision, artifact]);
	for (const a of attempts.values()) {
		if (a.kind === "build" && a.state === "completed") {
			const key = producerKey(a.task_id, a.revision, a.artifact);
			let set = producers.get(key);
			if (!set) {
				set = new Set();
				producers.set(key, set);
			}
			set.add(a.principal);
		}
	}

	const valid = new Map<string, Set<string>>();
	const ignored: string[] = [];
	const reviewRuns = new Set<string>();
	for (const rid of [...reviews.keys()].sort()) {
		const r = reviews.get(rid) as Cp02ReviewRow;
		requireCp02(
			isIdent(r.build_id) &&
				isIdent(r.review_attempt_id) &&
				attempts.has(r.build_id) &&
				attempts.has(r.review_attempt_id),
			"orphan review",
		);
		const a = attempts.get(r.build_id) as Cp02AttemptRow;
		const v = attempts.get(r.review_attempt_id) as Cp02AttemptRow;
		requireCp02(
			!reviewRuns.has(v.attempt_id),
			"one review attempt cannot issue multiple verdict records",
		);
		reviewRuns.add(v.attempt_id);
		requireCp02(
			a.kind === "build" &&
				v.kind === "review" &&
				a.task_id === v.task_id &&
				a.revision === v.revision,
			"review/build linkage mismatch",
		);
		requireCp02(
			(r.verdict === "pass" || r.verdict === "fail") &&
				isDigest(r.rubric) &&
				isDigest(r.artifact) &&
				isDigest(r.evidence),
			"malformed review",
		);
		const t = tasks.get(a.task_id) as Cp02TaskRow;
		requireCp02(
			a.state === "completed" &&
				v.state === "completed" &&
				a.artifact === v.artifact &&
				a.artifact === r.artifact,
			"review not bound to completed artifact",
		);
		const producerSet = producers.get(producerKey(a.task_id, a.revision, a.artifact));
		requireCp02(
			producerSet !== undefined && !producerSet.has(v.principal),
			"producer cannot review own artifact",
		);
		if (a.revision !== t.revision || r.artifact !== t.artifact || r.rubric !== t.rubric) {
			ignored.push(rid);
			continue;
		}
		let verdicts = valid.get(a.task_id);
		if (!verdicts) {
			verdicts = new Set();
			valid.set(a.task_id, verdicts);
		}
		verdicts.add(r.verdict);
	}

	const accepted = [...valid.entries()]
		.filter(([, v]) => v.size === 1 && v.has("pass"))
		.map(([t]) => t)
		.sort();
	const contested = [...valid.entries()]
		.filter(([, v]) => v.size === 2 && v.has("pass") && v.has("fail"))
		.map(([t]) => t)
		.sort();
	const unknownBilling = [...attempts.keys()].filter((aid) => !bill.has(aid)).sort();
	const unknownTokens = [...attempts.values()]
		.filter((a) => a.tokens === null)
		.map((a) => a.attempt_id)
		.sort();
	const running = [...attempts.values()]
		.filter((a) => a.state === "running")
		.map((a) => a.attempt_id)
		.sort();
	let subtotal = 0n;
	for (const b of bill.values()) subtotal += BigInt(b.usd_micros);
	// known_* are numbers in the result contract: a sum past the safe-integer
	// range cannot be represented exactly there (and compareCp02 reads it back
	// with BigInt(...)), so refuse it rather than silently round.
	requireCp02(
		subtotal <= BigInt(Number.MAX_SAFE_INTEGER),
		"billing total exceeds safe integer range",
	);
	const knownTokens = [...attempts.values()].reduce((sum, a) => sum + BigInt(a.tokens ?? 0), 0n);
	requireCp02(
		knownTokens <= BigInt(Number.MAX_SAFE_INTEGER),
		"token total exceeds safe integer range",
	);
	const complete = data.inventory_complete && unknownBilling.length === 0 && running.length === 0;
	return {
		scope: data.scope,
		inventory_declared_complete: data.inventory_complete,
		task_count: tasks.size,
		attempt_count: attempts.size,
		accepted_tasks: accepted,
		contested_tasks: contested,
		stale_reviews: ignored,
		known_billing_usd_micros: Number(subtotal),
		missing_billing: unknownBilling,
		running_attempts: running,
		known_tokens: Number(knownTokens),
		missing_tokens: unknownTokens,
		billing_complete_for_declared_scope: complete,
		tokens_complete_for_declared_scope:
			data.inventory_complete && unknownTokens.length === 0 && running.length === 0,
		usd_per_accepted_task:
			complete && accepted.length > 0
				? quantiseDecimal(subtotal, 1_000_000n * BigInt(accepted.length), 6)
				: null,
		trust_boundary: CP02_TRUST_BOUNDARY,
	};
}
