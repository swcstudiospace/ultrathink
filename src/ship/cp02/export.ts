// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CP02 exporter (VEYRA Wave 2): builds the CP02 envelope for one PR from
 * the review driver's existing records. The only impure-by-design module
 * in the subpackage - and even here all I/O arrives injected, as plain
 * source records, so the assembly is unit-testable on fixtures.
 *
 * Sources (PORT-PLAN-W2 §4):
 * - task revision = the findings ledger's `lastRound` for the PR (the
 *   post-#538 ledger carries it; the living verdict comment is its home);
 * - task artifact digest = SHA-256 over the PR diff bytes for the current
 *   head; rubric digest = SHA-256 over the reviewer template + the gate
 *   config literals (the byte recipe is the caller's, frozen and
 *   versioned there - a rubric change must change the digest);
 * - build attempts = every head-producing push on the PR branch, author
 *   pushes and fix-loop pushes alike (the fix-loop leg is a distinct
 *   principal from the reviewer leg);
 * - review attempts = every review run against the PR, including
 *   cancelled and failed rounds - a run present in one source and absent
 *   in another is exactly what reconciliation exists to surface, so the
 *   exporter records what each source shows and lets
 *   `inventory_complete` carry the honesty;
 * - billing = one row per attempt ONLY where a real attributed cash
 *   figure exists (metered API legs). Subscription legs (Max / app-pool)
 *   get no billing row: cash, subscription usage units and API tokens are
 *   separate quantities, never conflated - those attempts surface in the
 *   reconciliation's missing_billing, so usd_per_accepted_task stays null
 *   rather than printing a false $0.
 */
import type {
	Cp02Attempt,
	Cp02BillingRow,
	Cp02Export,
	Cp02Reconciliation,
	Cp02Review,
} from "./types.ts";
import { isIdent, requireCp02 } from "./validate.ts";

/** One enumerated attempt from the caller's sources, pre-envelope. */
interface Cp02AttemptSource {
	attemptId: string;
	revision: number;
	artifactDigest: string | null;
	principal: string;
	kind: "build" | "review";
	state: "completed" | "failed" | "cancelled" | "running";
	tokens: number | null;
}

interface Cp02ReviewSource {
	reviewId: string;
	buildAttemptId: string;
	reviewAttemptId: string;
	rubricDigest: string;
	artifactDigest: string;
	evidenceDigest: string;
	verdict: "pass" | "fail";
}

interface Cp02BillingSource {
	attemptId: string;
	billingId: string;
	usdMicros: number;
	source: string;
}

/** Everything the exporter needs for one PR, injected by the caller. */
export interface Cp02PrSources {
	/** owner/repo, e.g. "swcstudiospace/claude-ultrathink". */
	repo: string;
	prNumber: number;
	/** Ledger `lastRound` for the PR (post-#538 findings ledger). */
	ledgerLastRound: number;
	/** SHA-256 over the current head's diff bytes. */
	artifactDigest: string;
	/** SHA-256 over the rubric actually used (template + gate literals). */
	rubricDigest: string;
	buildAttempts: readonly Cp02AttemptSource[];
	reviewAttempts: readonly Cp02AttemptSource[];
	reviews: readonly Cp02ReviewSource[];
	billing: readonly Cp02BillingSource[];
	/**
	 * True only when the caller's enumeration is itself complete: no
	 * review-workflow run for the PR is queued/in-progress, the Actions
	 * enumeration and the ledger round history agree on the round count,
	 * and every enumerated attempt has a terminal state. Anything less is
	 * declared false here and the reconciler withholds the per-accepted
	 * figure, as designed.
	 */
	inventoryComplete: boolean;
}

function cp02ScopeFor(repo: string, prNumber: number): string {
	// Ident-safe per the pilot's charset ([A-Za-z0-9_.:/-]): no "#".
	return `pr:${repo}:${prNumber}`;
}

function cp02TaskIdFor(prNumber: number): string {
	return `pr-${prNumber}`;
}

/**
 * Assemble the envelope for one PR. The PR-source scalars are validated
 * here - repo as an ident, the ledger round as a non-negative safe
 * integer, and the composed scope as an ident - so a bad source refuses
 * at assembly with an accurate error instead of surfacing later inside
 * reconcileCp02 as a misleading scope/revision refusal. Row-level
 * validation remains reconcileCp02's, and callers who want the full
 * fail-closed check run it on the result (the verdict hook does).
 */
export function buildCp02ExportForPr(sources: Cp02PrSources): Cp02Export {
	requireCp02(
		Number.isSafeInteger(sources.prNumber) && sources.prNumber >= 1,
		"cp02 export: invalid PR number",
	);
	requireCp02(isIdent(sources.repo), "cp02 export: invalid repo");
	requireCp02(
		Number.isSafeInteger(sources.ledgerLastRound) && sources.ledgerLastRound >= 0,
		"cp02 export: invalid ledger round",
	);
	requireCp02(
		isIdent(cp02ScopeFor(sources.repo, sources.prNumber)),
		"cp02 export: invalid scope",
	);
	const taskId = cp02TaskIdFor(sources.prNumber);
	const toAttempt = (s: Cp02AttemptSource): Cp02Attempt => ({
		attempt_id: s.attemptId,
		task_id: taskId,
		revision: s.revision,
		artifact: s.artifactDigest,
		principal: s.principal,
		kind: s.kind,
		state: s.state,
		tokens: s.tokens,
	});
	const reviews: Cp02Review[] = sources.reviews.map((r) => ({
		review_id: r.reviewId,
		build_id: r.buildAttemptId,
		review_attempt_id: r.reviewAttemptId,
		rubric: r.rubricDigest,
		artifact: r.artifactDigest,
		evidence: r.evidenceDigest,
		verdict: r.verdict,
	}));
	const billing: Cp02BillingRow[] = sources.billing.map((b) => ({
		attempt_id: b.attemptId,
		billing_id: b.billingId,
		usd_micros: b.usdMicros,
		source: b.source,
	}));
	return {
		scope: cp02ScopeFor(sources.repo, sources.prNumber),
		inventory_complete: sources.inventoryComplete,
		tasks: [
			{
				task_id: taskId,
				// The ledger's first round is round 1; a PR with no completed
				// round yet still declares revision 1 (attempts bind to >= 1).
				revision: Math.max(1, sources.ledgerLastRound),
				artifact: sources.artifactDigest,
				rubric: sources.rubricDigest,
			},
		],
		attempts: [...sources.buildAttempts.map(toAttempt), ...sources.reviewAttempts.map(toAttempt)],
		reviews,
		billing,
	};
}

/** The additive verdict-comment section data for a reconciliation. */
export interface Cp02VerdictInfo {
	attemptCount: number;
	acceptedTasks: number;
	contestedTasks: number;
	missingBilling: number;
	missingTokens: number;
	runningAttempts: number;
	/** Decimal string when computed; null = honestly not computable. */
	usdPerAcceptedTask: string | null;
	billingComplete: boolean;
}

export function cp02VerdictInfo(rec: Cp02Reconciliation): Cp02VerdictInfo {
	return {
		attemptCount: rec.attempt_count,
		acceptedTasks: rec.accepted_tasks.length,
		contestedTasks: rec.contested_tasks.length,
		missingBilling: rec.missing_billing.length,
		missingTokens: rec.missing_tokens.length,
		runningAttempts: rec.running_attempts.length,
		usdPerAcceptedTask: rec.usd_per_accepted_task,
		billingComplete: rec.billing_complete_for_declared_scope,
	};
}
