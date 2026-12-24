// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Shared vocabulary for the Ultrathink review GitHub App control plane (Program VII).
 * The mode ladder earns privileges one rung at a time; every phase lands dark behind it.
 */

/** Mode ladder: off -> shadow (ingest only) -> check (publish) -> fix (bounded commits) -> merge. */
export const REVIEW_MODES = ["off", "shadow", "check", "fix", "merge"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

/** Identifier of the one-click "Fix with Muse" action offered on a completed scored check run. */
export const FIX_WITH_CLAUDE_ACTION_ID = "fix_with_claude";

/** Job FSM states. Phase 168 creates `queued` and `superseded` rows; later phases drive the rest. */
export type JobState =
	| "queued"
	| "leased"
	| "reviewing"
	| "fixing"
	| "awaiting_ci"
	| "gate_ready"
	| "merging"
	| "merged"
	| "superseded"
	| "cancelled"
	| "needs_human"
	| "terminal_failed";

/** States in which a job still owns its PR; at most one active job per PR (partial unique index). */
export const ACTIVE_JOB_STATES: readonly JobState[] = [
	"queued",
	"leased",
	"reviewing",
	"fixing",
	"awaiting_ci",
	"gate_ready",
	"merging",
];

/** One review job: one (installation, repo, PR, head, round) unit of work. */
export interface ReviewJob {
	id: string;
	installationId: number;
	repoId: number;
	repoFullName: string;
	prNumber: number;
	headSha: string;
	baseSha: string | null;
	round: number;
	state: JobState;
	leaseOwner: string | null;
	/** Unique per-claim fencing token; a reclaimed lease gets a new one, fencing the stale holder. */
	leaseToken: string | null;
	leaseExpiresAt: number | null;
	attempts: number;
	score: number | null;
	checkRunId: number | null;
	reviewId: number | null;
	terminalReason: string | null;
	/** A retrying job is not claimed before this time. */
	heldUntil: number | null;
	createdAt: number;
	updatedAt: number;
}

/** One GitHub App installation as the control plane last reconciled it. */
export interface InstallationRecord {
	id: number;
	accountLogin: string;
	accountType: string;
	status: "active" | "suspended" | "deleted";
	permissions: Record<string, string>;
	updatedAt: number;
}
