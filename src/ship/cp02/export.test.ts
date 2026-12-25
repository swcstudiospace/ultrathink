// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Exporter fixture tests (PORT-PLAN-W2 §4): synthetic PR sources -
 * including a fix-loop push appearing as a build attempt and a cancelled
 * review round appearing as an attempt - assemble into an envelope the
 * reconciler accepts, and the accounting stays honest: subscription-leg
 * attempts carry no billing row, so the per-accepted figure is withheld
 * until every attempt has a real attributed cash figure.
 */
import { describe, expect, test } from "bun:test";
import { buildCp02ExportForPr, cp02VerdictInfo, type Cp02PrSources } from "./export.ts";
import { reconcileCp02 } from "./reconcile.ts";
import { Cp02Invalid } from "./validate.ts";

const ART = "a".repeat(64);
const RUB = "c".repeat(64);
const EV = "d".repeat(64);

function sources(overrides: Partial<Cp02PrSources> = {}): Cp02PrSources {
	return {
		repo: "swcstudiospace/claude-ultrathink",
		prNumber: 999,
		ledgerLastRound: 2,
		artifactDigest: ART,
		rubricDigest: RUB,
		buildAttempts: [
			{
				attemptId: "push-author-1",
				revision: 1,
				artifactDigest: ART,
				principal: "pr-author",
				kind: "build",
				state: "completed",
				tokens: null,
			},
			{
				attemptId: "push-fixloop-2",
				revision: 2,
				artifactDigest: ART,
				principal: "muse-fix-loop",
				kind: "build",
				state: "completed",
				tokens: null,
			},
		],
		reviewAttempts: [
			{
				attemptId: "run-101",
				revision: 1,
				artifactDigest: ART,
				principal: "muse-reviewer",
				kind: "review",
				state: "cancelled",
				tokens: null,
			},
			{
				attemptId: "run-102",
				revision: 2,
				artifactDigest: ART,
				principal: "muse-reviewer",
				kind: "review",
				state: "completed",
				tokens: 4200,
			},
		],
		reviews: [
			{
				reviewId: "round-2",
				buildAttemptId: "push-fixloop-2",
				reviewAttemptId: "run-102",
				rubricDigest: RUB,
				artifactDigest: ART,
				evidenceDigest: EV,
				verdict: "pass",
			},
		],
		billing: [
			{ attemptId: "run-102", billingId: "or-run-102", usdMicros: 25000, source: "openrouter" },
		],
		inventoryComplete: true,
		...overrides,
	};
}

describe("buildCp02ExportForPr", () => {
	test("assembles the envelope: scope, task id, revision from the ledger's lastRound", () => {
		const env = buildCp02ExportForPr(sources());
		expect(env.scope).toBe("pr:swcstudiospace/claude-ultrathink:999");
		expect(env.tasks).toEqual([{ task_id: "pr-999", revision: 2, artifact: ART, rubric: RUB }]);
		expect(env.attempts.map((a) => a.attempt_id)).toEqual([
			"push-author-1",
			"push-fixloop-2",
			"run-101",
			"run-102",
		]);
	});

	test("the cancelled round and the fix-loop push survive into the reconciliation", () => {
		const rec = reconcileCp02(buildCp02ExportForPr(sources()));
		expect(rec.attempt_count).toBe(4);
		expect(rec.accepted_tasks).toEqual(["pr-999"]);
		// The two build attempts and the cancelled round have no billing
		// rows (subscription legs / no attributed cash): reported missing,
		// and the per-accepted figure is withheld rather than faked.
		expect(rec.missing_billing).toEqual(["push-author-1", "push-fixloop-2", "run-101"]);
		expect(rec.usd_per_accepted_task).toBeNull();
		expect(rec.billing_complete_for_declared_scope).toBe(false);
	});

	test("fully billed: the per-accepted figure is computed in exact micros", () => {
		const billed = sources({
			billing: [
				{ attemptId: "push-author-1", billingId: "b-1", usdMicros: 10000, source: "fixture" },
				{ attemptId: "push-fixloop-2", billingId: "b-2", usdMicros: 10000, source: "fixture" },
				{ attemptId: "run-101", billingId: "b-3", usdMicros: 10000, source: "fixture" },
				{ attemptId: "run-102", billingId: "b-4", usdMicros: 25000, source: "openrouter" },
			],
		});
		const rec = reconcileCp02(buildCp02ExportForPr(billed));
		expect(rec.billing_complete_for_declared_scope).toBe(true);
		expect(rec.usd_per_accepted_task).toBe("0.055000");
		const info = cp02VerdictInfo(rec);
		expect(info).toEqual({
			attemptCount: 4,
			acceptedTasks: 1,
			contestedTasks: 0,
			missingBilling: 0,
			missingTokens: 3,
			runningAttempts: 0,
			usdPerAcceptedTask: "0.055000",
			billingComplete: true,
		});
	});

	test("fractional/infinite PR numbers refuse", () => {
		expect(() => buildCp02ExportForPr(sources({ prNumber: 1.5 }))).toThrow(Cp02Invalid);
		expect(() => buildCp02ExportForPr(sources({ prNumber: Number.POSITIVE_INFINITY }))).toThrow(
			Cp02Invalid,
		);
	});

	test("a repo outside the ident charset or a bad ledger round refuses at assembly", () => {
		expect(() => buildCp02ExportForPr(sources({ repo: "owner/re po" }))).toThrow(Cp02Invalid);
		expect(() => buildCp02ExportForPr(sources({ repo: "owner/re#po" }))).toThrow(Cp02Invalid);
		expect(() => buildCp02ExportForPr(sources({ ledgerLastRound: 1.5 }))).toThrow(Cp02Invalid);
		expect(() => buildCp02ExportForPr(sources({ ledgerLastRound: Number.NaN }))).toThrow(
			Cp02Invalid,
		);
		expect(() => buildCp02ExportForPr(sources({ ledgerLastRound: -1 }))).toThrow(Cp02Invalid);
	});

	test("a running attempt makes the inventory incomplete whatever the caller declared", () => {
		const running = sources({
			reviewAttempts: [
				{
					attemptId: "run-101",
					revision: 1,
					artifactDigest: ART,
					principal: "muse-reviewer",
					kind: "review",
					state: "cancelled",
					tokens: null,
				},
				{
					attemptId: "run-102",
					revision: 2,
					artifactDigest: ART,
					principal: "muse-reviewer",
					kind: "review",
					state: "running",
					tokens: null,
				},
			],
			reviews: [],
		});
		const rec = reconcileCp02(buildCp02ExportForPr(running));
		expect(rec.running_attempts).toEqual(["run-102"]);
		expect(rec.billing_complete_for_declared_scope).toBe(false);
	});
});
