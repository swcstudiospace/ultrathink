// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CP02 evidence export envelope + reconciliation result types (VEYRA
 * Wave 2, Jermaine handover pilot). Field-for-field the pilot's envelope
 * (pilot-handoff/reconcile.py + compare.py): the reconciler is accounting,
 * not a gate - it validates a pre-normalised export of everything that
 * happened on a unit of work (every attempt, including fix-loop pushes
 * and cancelled rounds; every artefact; every independent review;
 * attributed cost) and computes the accepted/contested outcome sets plus
 * cost-per-accepted-outcome, with missing money/tokens reported as
 * missing, never as zero.
 *
 * Field names keep the pilot's snake_case: the envelope and the result
 * are a data contract shared with the pilot's fixtures, not internal
 * driver state. USD micros are integers in the envelope; money math in
 * reconcile.ts/compare.ts converts to bigint so no float ever touches a
 * cost figure.
 */

export interface Cp02Task {
	task_id: string;
	/** Current revision of the task (rounds are 1-based; attempts bind to a revision). */
	revision: number;
	/** SHA-256 (64 lowercase hex) of the task's current artifact. */
	artifact: string;
	/** SHA-256 (64 lowercase hex) of the rubric the task is judged under. */
	rubric: string;
}

type Cp02AttemptKind = "build" | "review";
type Cp02AttemptState = "completed" | "failed" | "cancelled" | "running";

export interface Cp02Attempt {
	attempt_id: string;
	task_id: string;
	revision: number;
	/** Artifact digest the attempt produced/judged; null unless completed. */
	artifact: string | null;
	/** Actor identity (a leg/role identity, e.g. the fix-loop leg vs the reviewer leg). */
	principal: string;
	kind: Cp02AttemptKind;
	state: Cp02AttemptState;
	/** Provider-reported tokens; null = unknown, never read as zero. */
	tokens: number | null;
}

export interface Cp02Review {
	review_id: string;
	/** The build attempt whose artifact this review judged. */
	build_id: string;
	/** The review-kind attempt that issued the verdict. */
	review_attempt_id: string;
	rubric: string;
	artifact: string;
	/** SHA-256 over the review's evidence (e.g. the round's verdict record). */
	evidence: string;
	verdict: "pass" | "fail";
}

export interface Cp02BillingRow {
	attempt_id: string;
	billing_id: string;
	/** Attributed cash cost in integer USD micros; only present where a real figure exists. */
	usd_micros: number;
	/** Billing source (provider name); (source, billing_id) is unique across the export. */
	source: string;
}

export interface Cp02Export {
	scope: string;
	inventory_complete: boolean;
	tasks: Cp02Task[];
	attempts: Cp02Attempt[];
	reviews: Cp02Review[];
	billing: Cp02BillingRow[];
}

export interface Cp02Reconciliation {
	scope: string;
	inventory_declared_complete: boolean;
	task_count: number;
	attempt_count: number;
	accepted_tasks: string[];
	contested_tasks: string[];
	/** Reviews ignored because they judge a superseded revision/artifact/rubric. */
	stale_reviews: string[];
	known_billing_usd_micros: number;
	missing_billing: string[];
	running_attempts: string[];
	known_tokens: number;
	missing_tokens: string[];
	billing_complete_for_declared_scope: boolean;
	tokens_complete_for_declared_scope: boolean;
	/** Decimal string (6 dp) when accounting is complete and any task is accepted; else null. */
	usd_per_accepted_task: string | null;
	trust_boundary: string;
}

interface Cp02CohortTask {
	task_id: string;
	rubric: string;
	family: string;
}

export interface Cp02Cohort {
	cohort_id: string;
	tasks: Cp02CohortTask[];
}

type Cp02CompareStatus =
	| "READY_FOR_EVALUATOR_REVIEW"
	| "HOLD_REGRESSION_OR_CONTESTED"
	| "BLOCKED_INCOMPLETE_ACCOUNTING"
	| "BLOCKED_NO_COMPARABLE_ACCEPTED_OUTPUT";

export interface Cp02FamilyResult {
	tasks: number;
	baseline_accepted: number;
	candidate_accepted: number;
}

export interface Cp02Comparison {
	status: Cp02CompareStatus;
	cohort_id: string;
	tasks: number;
	baseline: Cp02Reconciliation;
	candidate: Cp02Reconciliation;
	families: Record<string, Cp02FamilyResult>;
	lost_baseline_tasks: string[];
	regressed_families: string[];
	/** Decimal string (2 dp) percentage change, or null when not computable. */
	declared_billing_cost_per_accepted_change_pct: string | null;
	limits: string;
}

/** The pilot's trust-boundary caveat, carried verbatim into every result. */
export const CP02_TRUST_BOUNDARY =
	"Input provenance and principal authentication must be verified externally; distinct IDs do not prove independent judgment.";

/** The pilot comparator's limits statement, carried verbatim into every comparison. */
export const CP02_LIMITS =
	"Author-tested accounting only. External custodian must verify cohort, all attempts, bills, artifact truth, identities, independence, and time/human overhead. No acceptance or promotion.";
