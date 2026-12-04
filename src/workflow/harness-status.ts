// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import type { HtilEntry, PhaseLifecycle, PhaseLoopStatus } from "./phase-loop.ts";

/**
 * Run-level orchestration states for harness/Substrate steering (SPE-40093 n3).
 * The first nine are the nominal run progression; FAILED, BLOCKED and DONE are
 * terminal. This module adapts the phase-loop FSM for display and steering only:
 * it persists nothing and changes no existing behavior.
 */
export const ORCHESTRATION_ORDER = [
	"IDLE",
	"DISCOVERING",
	"ISSUE_PROGRAMMING",
	"DISCUSSING",
	"PLANNING",
	"EXECUTING",
	"VERIFYING",
	"MERGING",
	"AUDITING",
	"FAILED",
	"BLOCKED",
	"DONE",
] as const;

export type OrchestrationState = (typeof ORCHESTRATION_ORDER)[number];

export type TerminalOrchestrationState = "FAILED" | "BLOCKED" | "DONE";

/** Reports whether a run-level state is terminal (no further transitions expected). */
export function isTerminalOrchestrationState(
	state: OrchestrationState,
): state is TerminalOrchestrationState {
	return state === "FAILED" || state === "BLOCKED" || state === "DONE";
}

/** Severity of a human-verification item; mirrors the phase-loop SLA driver. Local so this module imports types only. */
type HtilSeverity = "critical" | "high" | "normal";

/** Max lines listed per section so the rendering stays bounded. */
const MAX_LISTED_OVERDUE = 20;
const MAX_LISTED_DECISIONS = 20;
/** Hard cap on the rendered status text. */
const MAX_PLAIN_CHARS = 8000;

/**
 * Bounded plain-text rendering of a phase-loop status for harness/Substrate
 * steering. Emits ids, counts, timestamps and booleans only: never
 * reason/evidence text, never refusal strings, never file paths, never secrets.
 * Owners appear only as the ids already present on the status.
 */
export function formatPhaseStatusPlain(status: PhaseLoopStatus): string {
	const lines: string[] = [];
	lines.push(`lifecycle ${status.lifecycle}`);
	lines.push(
		`completed ${status.completedStages.length === 0 ? "none" : status.completedStages.join(",")}`,
	);
	lines.push(`next ${status.nextEvents.length === 0 ? "none" : status.nextEvents.join(",")}`);
	lines.push(
		status.blocker === undefined
			? "blocker none"
			: `blocker ${status.blocker.id} owner=${status.blocker.owner}`,
	);
	lines.push(
		`attempts execute=${status.attempts.execute} ship=${status.attempts.ship} ` +
			`confirmations=${status.attempts.operatorConfirmations}`,
	);
	lines.push(
		`transitions attempts=${status.transitionMetrics.attempts} ` +
			`accepted=${status.transitionMetrics.accepted} refused=${status.transitionMetrics.refused}`,
	);
	const last = status.recentTransitions.at(-1);
	lines.push(
		last === undefined
			? "last none"
			: `last ${last.event} ${last.from}->${last.to} accepted=${last.accepted} at=${last.at}`,
	);
	if (status.closedBy !== undefined) {
		lines.push(
			`closedBy ${status.closedBy.kind} ${status.closedBy.recordId} at=${status.closedBy.recordedAt}`,
		);
	}
	const duplicate = status.signals.duplicateAccepted;
	lines.push(
		duplicate === undefined
			? "duplicateAccepted none"
			: `duplicateAccepted ${duplicate.event} count=${duplicate.count} at=${duplicate.at}`,
	);
	const stuck = status.signals.stuck;
	lines.push(stuck === undefined ? "stuck none" : `stuck ${stuck.lifecycle} since=${stuck.since}`);
	const overdue = status.signals.overdue ?? [];
	lines.push(`overdue ${overdue.length}`);
	for (const item of overdue.slice(0, MAX_LISTED_OVERDUE)) {
		lines.push(
			`overdue ${item.entryId} owner=${item.owner} severity=${item.severity} dueAt=${item.dueAt}`,
		);
	}
	if (overdue.length > MAX_LISTED_OVERDUE) {
		lines.push(`overdue +${overdue.length - MAX_LISTED_OVERDUE} more`);
	}
	const decisions = status.signals.decisions ?? [];
	lines.push(`decisions ${decisions.length}`);
	for (const decision of decisions.slice(0, MAX_LISTED_DECISIONS)) {
		// Derived internally from the refusal set; the refusal text itself is never emitted.
		const expired = decision.refusals.some((refusal) => refusal.includes("expired"));
		const expires = decision.expiresAt === undefined ? "" : ` expiresAt=${decision.expiresAt}`;
		lines.push(
			`decision ${decision.decisionId} live=${decision.live} ` +
				`quorum=${decision.quorumHave}/${decision.quorumRequired} ` +
				`expired=${expired} revoked=${decision.revoked}${expires}`,
		);
	}
	if (decisions.length > MAX_LISTED_DECISIONS) {
		lines.push(`decisions +${decisions.length - MAX_LISTED_DECISIONS} more`);
	}
	const out = lines.join("\n");
	return out.length > MAX_PLAIN_CHARS ? out.slice(0, MAX_PLAIN_CHARS) : out;
}

/** SLA hours per severity; mirrors the phase-loop HTIL SLA. Local so this module imports types only. */
const HTIL_SLA_HOURS: Record<HtilSeverity, number> = { critical: 4, high: 24, normal: 72 };
const MS_PER_HOUR = 60 * 60 * 1000;

type HtilAllowedAction = "resolve-done" | "resolve-deferred" | "escalate";

/** Decision-ready plain-data packet for one HTIL entry. Ids and timestamps only; no reason/evidence text. */
export interface HtilHitlPayload {
	entryId: string;
	owner: string;
	severity: HtilSeverity;
	state: "open" | "done" | "deferred";
	createdAt: string | undefined;
	dueAt: string | undefined;
	/** Milliseconds from `now` to the deadline; negative when overdue, NaN when no deadline is computable. */
	slaMsRemaining: number;
	escalationCount: number;
	escalatedTo: string | undefined;
	allowedActions: HtilAllowedAction[];
}

/**
 * Builds the decision-ready packet for one HTIL entry at `now` (ISO 8601).
 * `dueAt` is the entry's own deadline when present, else `createdAt` plus the
 * severity SLA (critical 4h, high 24h, normal 72h). Open entries offer all three
 * actions; closed entries offer none.
 */
export function htilHITLPayload(entry: HtilEntry, now: string): HtilHitlPayload {
	const severity: HtilSeverity = entry.severity ?? "normal";
	const createdMs = entry.createdAt === undefined ? Number.NaN : Date.parse(entry.createdAt);
	const derivedDueAt =
		entry.dueAt ??
		(entry.createdAt !== undefined && Number.isFinite(createdMs)
			? new Date(createdMs + HTIL_SLA_HOURS[severity] * MS_PER_HOUR).toISOString()
			: undefined);
	const nowMs = Date.parse(now);
	const dueMs = derivedDueAt === undefined ? Number.NaN : Date.parse(derivedDueAt);
	const slaMsRemaining =
		Number.isFinite(nowMs) && Number.isFinite(dueMs) ? dueMs - nowMs : Number.NaN;
	return {
		entryId: entry.id,
		owner: entry.owner,
		severity,
		state: entry.state,
		createdAt: entry.createdAt,
		dueAt: derivedDueAt,
		slaMsRemaining,
		escalationCount: entry.escalationCount ?? 0,
		escalatedTo: entry.escalatedTo,
		allowedActions: entry.state === "open" ? ["resolve-done", "resolve-deferred", "escalate"] : [],
	};
}

/** Hard cap on the one-line run summary. */
const MAX_SUMMARY_CHARS = 200;

/**
 * One-line `state[: detail]` renderer for run-level state. The detail is
 * flattened to a single line and the whole summary is capped at 200 chars.
 */
export function orchestrationSummary(state: OrchestrationState, detail?: string): string {
	const clean = (detail ?? "").replace(/\s+/g, " ").trim();
	const out = clean === "" ? state : `${state}: ${clean}`;
	return out.length > MAX_SUMMARY_CHARS ? out.slice(0, MAX_SUMMARY_CHARS) : out;
}

/** Hard cap on queue/unmet lists so every view stays bounded. */
const MAX_QUEUE_ITEMS = 20;
const MAX_UNMET_ITEMS = 20;
/** Hard cap on generated reason/note strings. */
const MAX_NOTE_CHARS = 200;

/** Severity rank for queue ordering: critical first, then high, then normal. */
const HTIL_SEVERITY_RANK: Record<HtilSeverity, number> = { critical: 0, high: 1, normal: 2 };

/** Truncates a generated string to the 200-char bound. */
function capNote(value: string): string {
	return value.length > MAX_NOTE_CHARS ? value.slice(0, MAX_NOTE_CHARS) : value;
}

/**
 * Tree/audit head the caller attests for a readiness check. Ids only; no
 * reason/evidence text, never secrets.
 */
export interface ReadinessHead {
	/** Current tree sha the caller attests; blank means unattested. */
	headSha: string;
	/** Audit id the caller recorded; the close must cite it. */
	recordedAuditId?: string;
	/** Alias echo of the record the accepted close cites. */
	closedByRecordId?: string;
}

/** Result of `verifyReadiness`: ready only when no unmet condition remains. */
export interface ReadinessResult {
	ready: boolean;
	/** Bounded (20) machine-readable unmet conditions; ids only, no prose. */
	unmet: string[];
}

/**
 * Pure readiness check over a `PhaseLoopStatus` plus the caller's head echo.
 * Reports every unmet condition (capped at 20 entries, each capped at 200
 * chars): `missing-audit` (no close record anywhere), `stale-audit:<id>` (the
 * caller-cited audit is not the one the close cites), `open-htil:<id>` (overdue
 * entries and the active blocker), `head-moved-since-confirm` (blank head sha,
 * or any transition recorded after the close), `verify-not-last` (no accepted
 * transition, or the last accepted one does not end in verifying). Emits ids
 * and timestamps only: never reason/evidence text, never secrets.
 */
export function verifyReadiness(status: PhaseLoopStatus, head: ReadinessHead): ReadinessResult {
	const unmet: string[] = [];
	const push = (value: string): void => {
		if (unmet.length < MAX_UNMET_ITEMS) unmet.push(capNote(value));
	};
	const expectedAuditId = head.recordedAuditId ?? head.closedByRecordId;
	if (expectedAuditId !== undefined && status.closedBy?.recordId !== expectedAuditId) {
		push(`stale-audit:${expectedAuditId}`);
	} else if (expectedAuditId === undefined && status.closedBy === undefined) {
		push("missing-audit");
	}
	const seen = new Set<string>();
	for (const item of status.signals.overdue ?? []) {
		const key = `open-htil:${item.entryId}`;
		if (!seen.has(key)) {
			seen.add(key);
			push(key);
		}
	}
	if (status.blocker !== undefined) {
		const key = `open-htil:${status.blocker.id}`;
		if (!seen.has(key)) {
			seen.add(key);
			push(key);
		}
	}
	const closedAt =
		status.closedBy === undefined ? Number.NaN : Date.parse(status.closedBy.recordedAt);
	const movedAfterConfirm =
		head.headSha.trim() === "" ||
		(Number.isFinite(closedAt) &&
			status.recentTransitions.some((t) => {
				const at = Date.parse(t.at);
				return Number.isFinite(at) && at > (closedAt as number);
			}));
	if (status.closedBy !== undefined && movedAfterConfirm) {
		push("head-moved-since-confirm");
	}
	let lastAcceptedTo: string | undefined;
	for (const t of status.recentTransitions) {
		if (t.accepted) lastAcceptedTo = t.to;
	}
	if (lastAcceptedTo !== "verifying") {
		push("verify-not-last");
	}
	return { ready: unmet.length === 0, unmet };
}

/**
 * Queue-ready view of one HTIL entry: the `HtilHitlPayload` packet plus `ageMs`
 * (now minus createdAt) and `overdueMs` (now minus dueAt, positive when
 * overdue); NaN when the timestamp is missing or unparseable.
 */
export interface HtilQueueItem extends HtilHitlPayload {
	ageMs: number;
	overdueMs: number;
}

/**
 * Prioritized HTIL queue view over `entries` at `now` (ISO 8601): open entries
 * only, ordered by severity (critical, high, normal) then oldest dueAt first
 * (entries without a computable deadline sort last), capped at 20. Reuses
 * `htilHITLPayload` for the deadline and allowed actions; emits ids and
 * timestamps only.
 */
export function htilQueue(entries: readonly HtilEntry[], now: string): HtilQueueItem[] {
	const nowMs = Date.parse(now);
	const items: HtilQueueItem[] = [];
	for (const entry of entries) {
		if (entry.state !== "open") continue;
		const payload = htilHITLPayload(entry, now);
		const createdMs = entry.createdAt === undefined ? Number.NaN : Date.parse(entry.createdAt);
		const dueMs = payload.dueAt === undefined ? Number.NaN : Date.parse(payload.dueAt);
		items.push({
			...payload,
			ageMs: Number.isFinite(nowMs) && Number.isFinite(createdMs) ? nowMs - createdMs : Number.NaN,
			overdueMs: Number.isFinite(nowMs) && Number.isFinite(dueMs) ? nowMs - dueMs : Number.NaN,
		});
	}
	const rank = (severity: HtilSeverity): number => HTIL_SEVERITY_RANK[severity] ?? 2;
	const dueOf = (item: HtilQueueItem): number =>
		item.dueAt === undefined ? Number.NaN : Date.parse(item.dueAt);
	items.sort((a, b) => {
		const bySeverity = rank(a.severity) - rank(b.severity);
		if (bySeverity !== 0) return bySeverity;
		const aDue = dueOf(a);
		const bDue = dueOf(b);
		const aFinite = Number.isFinite(aDue);
		const bFinite = Number.isFinite(bDue);
		if (aFinite && bFinite && aDue !== bDue) return (aDue as number) - (bDue as number);
		if (aFinite !== bFinite) return aFinite ? -1 : 1;
		return 0;
	});
	return items.slice(0, MAX_QUEUE_ITEMS);
}

/**
 * Steering proposal computed from the current run state and a caller intent.
 * This function computes the transition only: it never mutates state and never
 * versions prompts. `versionedPrompt` is a bounded note naming the computed
 * transition for the caller to file under its own prompt version.
 */
export interface SteeringProposal {
	from: OrchestrationState;
	to: OrchestrationState;
	/** Bounded (200 chars) machine-readable reason; state ids only, no free text. */
	reason: string;
	/** Bounded (200 chars) note naming the computed transition. */
	versionedPrompt: string;
}

/**
 * Proposes the steering transition for `intent` (a state name) from `current`.
 * The only valid advance is the next state in `ORCHESTRATION_ORDER`; anything
 * else — unknown names, out-of-order jumps, repeats, or any intent from a
 * terminal state — quarantines to FAILED with a reason naming the expectation.
 * Unknown intent text is never echoed, so reasons stay secret-free.
 */
export function proposeSteering(current: OrchestrationState, intent: string): SteeringProposal {
	const want = intent.trim();
	const order: readonly string[] = ORCHESTRATION_ORDER;
	const terminal = isTerminalOrchestrationState(current);
	const at = order.indexOf(current);
	const expected: OrchestrationState | undefined =
		!terminal && at >= 0 && at + 1 < order.length
			? (order[at + 1] as OrchestrationState)
			: undefined;
	let to: OrchestrationState;
	let reason: string;
	if (expected !== undefined && want === expected) {
		to = expected;
		reason = `advance-to-next:${current}->${expected}`;
	} else if (terminal) {
		to = "FAILED";
		reason = `terminal-state:no-advance-from:${current}`;
	} else if (!order.includes(want)) {
		to = "FAILED";
		reason = `unknown-intent:expected:${expected}`;
	} else {
		to = "FAILED";
		reason = `out-of-order-intent:expected:${expected}:got:${want}`;
	}
	const cappedReason = capNote(reason);
	return {
		from: current,
		to,
		reason: cappedReason,
		versionedPrompt: capNote(`steering-note:${current}->${to}:${cappedReason}`),
	};
}

/**
 * Steering input for `repairPlan` (SPE-40311 n3). `intent` and `scope` are
 * free text used only for detection — never echoed — and
 * `approvedScopeExpansion` is the explicit owner flag required when the
 * repair would add phases/events outside the current `nextEvents`.
 */
export interface PlanRepairSteering {
	intent: string;
	scope: string;
	approvedScopeExpansion?: boolean;
}

/** One filed history version the repair versions against. Never mutated. */
export interface PlanRepairHistoryEntry {
	version: number;
	note: string;
}

/**
 * Versioned repair record. `version` is always `parentVersion + 1`;
 * `parentVersion` is the latest filed history version (0 when none).
 * `rollbackTo` is the latest history version whose referenced ids are a
 * subset of this repair (default `parentVersion`, null when history is
 * empty). Every string is capped at 200 chars; lists at 20 items.
 */
export interface PlanRepairResult {
	version: number;
	parentVersion: number;
	changes: string[];
	rollbackTo: number | null;
	warnings: string[];
}

/** Cap on repair change/warning lists so output stays bounded. */
const MAX_REPAIR_ITEMS = 20;

/** Every event `nextEvents` can name, used for inside/outside detection. */
const KNOWN_REPAIR_EVENTS: readonly string[] = [
	"attempt(Discuss)",
	"attempt(Plan)",
	"attempt(Execute)",
	"attempt(Verify)",
	"confirmShip",
	"recordAudit",
	"open(HTIL)",
	"resolve(HTIL)",
	"escalate(HTIL)",
	"restore",
	"cleanup",
];

/** Lifecycle ids, referenced in output only (word-boundary matched). */
const KNOWN_REPAIR_LIFECYCLES: readonly string[] = [
	"ready",
	"discussing",
	"planning",
	"executing",
	"verifying",
	"awaiting-decision",
	"blocked",
	"paused",
	"failed",
	"completed",
	"cleaned-up",
];

/**
 * Maps a phase-loop lifecycle onto the run-level orchestration order so
 * `repairPlan` can reuse `proposeSteering` for its from/to computation.
 * Pre-progress waits read as IDLE; post-close states read as DONE.
 */
function lifecycleToOrchestration(lifecycle: PhaseLifecycle): OrchestrationState {
	switch (lifecycle) {
		case "ready":
		case "paused":
			return "IDLE";
		case "discussing":
			return "DISCUSSING";
		case "planning":
			return "PLANNING";
		case "executing":
			return "EXECUTING";
		case "verifying":
			return "VERIFYING";
		case "awaiting-decision":
			return "AUDITING";
		case "blocked":
			return "BLOCKED";
		case "failed":
			return "FAILED";
		case "completed":
		case "cleaned-up":
			return "DONE";
	}
}

/** Known transition events named by free text, deduped and bounded. */
function requestedRepairEvents(combined: string): string[] {
	const found: string[] = [];
	for (const event of KNOWN_REPAIR_EVENTS) {
		if (combined.includes(event) && !found.includes(event)) {
			found.push(event);
		}
		if (found.length >= MAX_REPAIR_ITEMS) break;
	}
	return found;
}

/** Id-vocabulary tokens referenced by a history note; secrets never match. */
function referencedRepairIds(note: string): string[] {
	const ids: string[] = [];
	const push = (id: string): void => {
		if (!ids.includes(id)) ids.push(id);
	};
	for (const event of KNOWN_REPAIR_EVENTS) {
		if (note.includes(event)) push(event);
	}
	for (const lifecycle of KNOWN_REPAIR_LIFECYCLES) {
		if (new RegExp(`\\b${lifecycle}\\b`).test(note)) push(lifecycle);
	}
	for (const state of ORCHESTRATION_ORDER) {
		if (note.includes(state)) push(state);
	}
	return ids;
}

/**
 * Latest history version whose referenced ids are a subset of `changes`
 * (empty-note versions match vacuously); `parentVersion` when none
 * qualifies, null when history is empty.
 */
function resolveRepairRollback(
	changes: readonly string[],
	entries: readonly PlanRepairHistoryEntry[],
	parentVersion: number,
): number | null {
	if (entries.length === 0) return null;
	const joined = changes.join("\n");
	const ordered = entries.slice().sort((a, b) => a.version - b.version);
	let found: number | null = null;
	for (const entry of ordered) {
		if (!Number.isInteger(entry.version)) continue;
		if (referencedRepairIds(entry.note).every((id) => joined.includes(id))) {
			found = entry.version;
		}
	}
	return found ?? parentVersion;
}

/**
 * Pure versioned repair of the plan against `history` (read-only).
 * A repair that only reorders existing `nextEvents` is minor
 * (`parentVersion` = latest, `version` = latest + 1). A repair that would
 * add phases/events outside `nextEvents` is refused with
 * `scope-expansion-requires-hitl` unless the steering input carries
 * `approvedScopeExpansion: true`, in which case the additions land as
 * `add:<event>` changes with a `scope-expansion-approved` warning.
 * Output references only lifecycle/transition ids — never intent, scope,
 * or history text — and stays bounded (20 items, 200 chars per string).
 */
export function repairPlan(
	current: PhaseLoopStatus,
	steering: PlanRepairSteering,
	history: readonly PlanRepairHistoryEntry[],
): PlanRepairResult {
	const entries = history.slice();
	let latest = 0;
	for (const entry of entries) {
		if (Number.isInteger(entry.version) && entry.version > latest) {
			latest = entry.version;
		}
	}
	const parentVersion = latest;
	const version = latest + 1;
	const finish = (changes: string[], warnings: string[]): PlanRepairResult => ({
		version,
		parentVersion,
		changes: changes.slice(0, MAX_REPAIR_ITEMS).map(capNote),
		rollbackTo: resolveRepairRollback(
			changes.slice(0, MAX_REPAIR_ITEMS).map(capNote),
			entries,
			parentVersion,
		),
		warnings: warnings.slice(0, MAX_REPAIR_ITEMS).map(capNote),
	});
	const combined = `${steering.intent} ${steering.scope}`;
	const requested = requestedRepairEvents(combined);
	const allowed = new Set(current.nextEvents);
	const inside = requested.filter((event) => allowed.has(event));
	const outside = requested.filter((event) => !allowed.has(event));
	if (outside.length > 0 && steering.approvedScopeExpansion !== true) {
		return finish([], ["scope-expansion-requires-hitl"]);
	}
	// Reuse the harness steering transition so from/to stay consistent.
	const proposal = proposeSteering(lifecycleToOrchestration(current.lifecycle), steering.intent);
	const changes: string[] = [
		`steer:${proposal.from}->${proposal.to}`,
		`lifecycle:${current.lifecycle}`,
	];
	if (inside.length > 0) {
		for (const event of inside) changes.push(`reorder:${event}`);
	} else {
		changes.push(`reorder-next-events:${current.nextEvents.length}`);
	}
	const warnings: string[] = [];
	if (outside.length > 0) {
		for (const event of outside) changes.push(`add:${event}`);
		warnings.push("scope-expansion-approved");
	}
	return finish(changes, warnings);
}
