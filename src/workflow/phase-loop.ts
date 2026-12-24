// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import type { DecisionProvenance } from "../decisions/provenance.ts";
import { commitGraphPointer } from "../think/graph-expand.ts";
import { progressOf, type StepState, type StepStateStore } from "../pstack/ingest.ts";
import type { Workbook } from "../pstack/workbook.ts";
import {
	type CodedRefusal,
	executeVerifyCommandRefusals,
	type RefusalCode,
	refusalCodeForMessage,
	shipEvidenceRefusals,
	verifyTestCitationRefusals,
} from "./gates.ts";
import {
	budgetHtilId,
	createBudgetLedger,
	type BudgetLedger,
	type FallbackReason,
	type NodeBudget,
} from "./budgets.ts";
import {
	appendCheckpoint,
	initialCursor,
	openBranch,
	type Cursor,
	type CursorJournal,
} from "./cursor.ts";
import {
	FsmError,
	gateTransition as gateFsmTransition,
	type FsmEvent,
	type FsmState,
} from "./fsm-strict.ts";
import {
	evaluatePrecondition,
	type PreconditionOutcome,
	type PreconditionOutcomeMap,
} from "./preconditions.ts";
import { assessTrainProof, type TrainProof } from "./train-proof.ts";

export { FsmError } from "./fsm-strict.ts";
import {
	continuumEnabled,
	currentPhaseOf,
	initContinuumAdapter,
	mirrorBlocked,
	mirrorCheckpoint,
	mirrorRecordDiff,
	mirrorRestore,
	mirrorShipClose,
} from "./continuum-adapter.ts";
import type {
	Checkpoint,
	CheckpointReason,
	LoadOutcome,
	PhaseLoopRecord,
	PhaseLoopStore,
} from "./phase-loop-store.ts";

/** Canonical GSD phase order. The recorded order walks its edges (E4 adds the Verify -> Execute loop-back); see `isVisitedPhaseSequence`. */
const PHASE_ORDER = ["Discuss", "Plan", "Execute", "Verify", "Ship"] as const;

export type PhaseName = (typeof PHASE_ORDER)[number];

/** Reports whether a runtime is connected. Injected by the caller; this module reads no inventory. */
export type RuntimeConnectedCheck = (runtimeId: string) => boolean;

export interface PhaseAttemptInput {
	phase: PhaseName;
	completeUpliftCount: number;
	unansweredBlockingClarifications: number;
	/** Node the attempt runs for; an open `budget:<nodeId>` HTIL entry gates its Execute attempts. Absent means any open budget entry gates. */
	nodeId?: string;
	/** Verification command for the Execute unit (sequence-verifiable-units). Absent refuses unless `allowAbsentVerificationCommand` is set. */
	verificationCommand?: string;
	/** Test run covering the changed behavior, cited by a Verify attempt (test-behaviour-not-implementation). Absent refuses unless `allowAbsentTestRunId` is set. */
	testRunId?: string;
	/** Explicit grandfathering escape (gates.ts): a pre-gate Execute input without a verification command still attempts. */
	allowAbsentVerificationCommand?: boolean;
	/** Explicit grandfathering escape (gates.ts): a pre-gate Verify input without a test-run citation still attempts. */
	allowAbsentTestRunId?: boolean;
}

export interface ShipConfirmationInput {
	afterVerify: boolean;
	/** The audit or validation record the close presents. Its result must be "pass". */
	audit?: AuditRecord;
	/** The id the close cites. The audit passes only when audit.id equals it. */
	auditId?: string;
	/** Owner decision that closes the phase without a passing audit. */
	override?: OverrideDecision;
	/** Evidence reference the close presents (prove-it-works). Must match the cited audit's recorded evidenceRef. Absent refuses unless `allowAbsentEvidenceRef` is set. */
	evidenceRef?: string;
	/** Explicit grandfathering escape (gates.ts): a pre-evidence close without an evidenceRef still closes. */
	allowAbsentEvidenceRef?: boolean;
}

/** A recorded audit or validation result. The close cites it by id (LIFE-02). */
export interface AuditRecord {
	id: string;
	kind: "audit" | "validation";
	result: "pass" | "fail";
	recordedAt: string;
	/** Reference to the Verify evidence (e.g. test run or artifact id) this result was verified against (prove-it-works). Absent on records written before the evidence rule; a close citing one refuses unless it passes `allowAbsentEvidenceRef`. */
	evidenceRef?: string;
}

/**
 * A recorded owner decision that closes a phase without a passing audit (LIFE-02).
 *
 * Quorum and lifetime are optional, so records written before them stay loadable and
 * still close: a decision without `expiresAt` never expires, one without
 * `quorumRequired`/`approvals` counts its owner as the single approval, and one
 * without revocation fields is not revoked.
 * - `expiresAt` is the ISO 8601 time the decision stops closing or deferring
 *   anything. Expiry is enforced only against a caller-supplied clock
 *   (`TransitionOptions.at`); without one the decision reads as live for
 *   direct/preview calls, but mutating call sites refuse a stored decision
 *   with a valid `expiresAt` when no clock is supplied (fail-closed).
 * - `quorumRequired` is how many distinct approver ids the decision needs (default 1).
 * - `approvals` are the distinct approver ids collected for the decision.
 * - `revokedAt`/`revokedBy`/`revokeReason` mark a withdrawn decision: it never
 *   closes or defers again, but a close it already made stands.
 */
export interface OverrideDecision {
	decisionId: string;
	owner: string;
	decidedAt: string;
	reason: string;
	expiresAt?: string;
	quorumRequired?: number;
	approvals?: string[];
	revokedAt?: string;
	revokedBy?: string;
	revokeReason?: string;
}

/** Severity of a human-verification or owner-gated item; drives its SLA (P4). */
type HtilSeverity = "critical" | "high" | "normal";

/** A human-verification or owner-gated item (LIFE-05). An open entry blocks close. */
export interface HtilEntry {
	id: string;
	owner: string;
	state: "open" | "done" | "deferred";
	evidenceId?: string;
	decisionId?: string;
	/** Who resolved a done entry, and when (ISO 8601). Set by `resolve` when the caller gives them. */
	resolvedBy?: string;
	resolvedAt?: string;
	/** Set when the merge gate's reconcile opened the entry on a Ship-closed loop. `resolve` may then act on it after Ship. */
	afterShip?: true;
	/** When the entry was opened (ISO 8601), from `TransitionOptions.at`. Absent on legacy records and opens without `at`. */
	createdAt?: string;
	/** SLA deadline derived from `createdAt` and `severity`. Absent on legacy records and opens without `at`. */
	dueAt?: string;
	severity?: HtilSeverity;
	/** Latest escalation target (P4). */
	escalatedTo?: string;
	/** How many times the entry was escalated. Absent on legacy records. */
	escalationCount?: number;
	/** Workbook and step context (manual-gate steps only): where the human answer lands. Absent on legacy records and entries without step context. */
	stepContext?: HtilStepContext;
	/** The declared exit a budget entry was resolved by (UT-9). Absent on non-budget entries and on budget entries resolved before the exit discipline existed. */
	budgetExit?: BudgetExit;
}

/**
 * How a budget entry (`budget:<nodeId>`) leaves the open set (UT-9): exactly
 * two exits, each with its record. An `extension` is the HTIL-approved raise
 * of the node's budget (at least one limit named; `resolve` refuses one that
 * does not raise the budget the ledger holds). A `scope-cut` is the recorded
 * owner decision that removes the node from the loop's scope: the node's
 * Execute attempts refuse permanently in this loop.
 */
type BudgetExit =
	| { kind: "extension"; tokenLimit?: number; costLimitUsd?: number }
	| { kind: "scope-cut"; decisionId: string };

/** How an open HTIL entry leaves the open set. Each resolution needs its record. */
export type HtilResolution =
	| {
			state: "done";
			evidenceId: string;
			resolvedBy?: string;
			resolvedAt?: string;
			/** The declared exit a budget entry leaves by (UT-9). Required for budget entries; refused on any other entry. */
			budgetExit?: BudgetExit;
	  }
	| { state: "deferred"; decisionId: string };

/** Outcome of a gated call. A refusal names every reason and changes nothing. */
export interface GateOutcome {
	accepted: boolean;
	state: PhaseLoopState;
	refusals: readonly string[];
	/** Stable code per refusal, parallel to `refusals`; empty when accepted. */
	refusalCodes: readonly RefusalCode[];
}

/** Outcome of confirmShip: accepted, or refused with each reason named. */
export type ShipConfirmation = GateOutcome;

export interface ClosedBy {
	kind: "audit" | "validation" | "override";
	/** The audit or validation id, or the override's decision id. */
	recordId: string;
	recordedAt: string;
}

/** The owner's repair (F5) of a record written before the runtime marker: the owner's reason and the time it was made (ISO 8601). */
export interface RuntimeRepair {
	reason: string;
	at: string;
}

/**
 * Declared workbook guard for one transition (options-carried, never reached
 * from Swarm): the bound workbook plus the unit's step-state store it reads.
 * `Execute -> Verify` and `Verify -> Ship` refuse while any step is not
 * complete (check-passed with evidence attached) when a guard is declared;
 * without one those transitions behave exactly as before.
 */
interface WorkbookGuardInput {
	workbook: Workbook;
	stepStateStore?: StepStateStore;
}

/**
 * One Verify -> Execute loop-back assignment. `failedStepIds` are the steps
 * re-opened for re-execution (failed or never completed); `carriedStepIds`
 * passed with evidence, cited `carriedEvidenceByStepId` standing - they are
 * not re-executed.
 */
export interface AttemptDelta {
	/** Execute attempt number: `executeStarts` after the loop-back increment. */
	attempt: number;
	phase: "Execute";
	workbookDigest: string;
	failedStepIds: string[];
	carriedStepIds: string[];
	carriedEvidenceByStepId: Record<string, string>;
	/** Caller-supplied timestamp, when supplied. */
	at?: string;
}

/** The pure half of {@link AttemptDelta}: the rework plan for one loop-back. */
export interface AttemptPlan {
	workbookDigest: string;
	failedStepIds: string[];
	carriedStepIds: string[];
	carriedEvidenceByStepId: Record<string, string>;
}

/** Workbook and step context on an HTIL entry raised for a manual-check step. */
export interface HtilStepContext {
	workbookDigest: string;
	workbookId: string;
	stepId: string;
	artifact: string;
	digestField: string;
}

export interface PhaseLoopState {
	runtimeId: string;
	phaseOrder: PhaseName[];
	executeStarts: number;
	shipStarts: number;
	operatorConfirmations: number;
	humanItems: HtilEntry[];
	/** The record the accepted close cites (LIFE-02). Absent until a close is accepted. */
	closedBy?: ClosedBy;
	/** Every audit or validation result recorded for the loop, by id (LIFE-02). Absent until one is recorded. */
	audits?: AuditRecord[];
	/** The owner decisions an accepted close was made on, with their reasons (LIFE-02). Absent until one is accepted. */
	overrides?: OverrideDecision[];
	/** The runtime session an accepted attempt ran under. The close's connection check reads it, so a record without it is refused as not connected. Absent until an attempt is accepted. */
	runtimeSessionId?: string;
	/** The owner's repair that set runtimeSessionId on a record written before the marker: its reason and time. Absent unless a repair ran. */
	runtimeRepair?: RuntimeRepair;
	/** Persisted-schema version. Absent on records written before the version field existed; set to `FSM_SCHEMA_VERSION` by the first accepted transition. */
	schemaVersion?: number;
	/** Structured history of transition attempts (bounded). Absent until a caller passes a timestamp to a transition. */
	transitions?: TransitionRecord[];
	/** Monotonic sequence of the last recorded transition. Absent on legacy records; derived from the transition ring when first needed. */
	transitionSeq?: number;
	/** Cumulative attempt counts across the whole loop, including attempts whose records aged out of the bounded ring. Absent on legacy records; derived from the transition ring when first needed. */
	transitionStats?: TransitionMetrics;
	/** When the loop was cleaned up, and by whom. Only set after a closed, audited Ship. */
	cleanedUpAt?: string;
	cleanedUpBy?: string;
	/** Why the loop was cleaned up. Absent before cleanup and on legacy cleaned-up records. */
	cleanedUpReason?: string;
	/** Stable graph id the loop is associated with (spike A; makes the STATE.md claim true). Set on the first accepted transition that carries graph options; absent until then. */
	graphId?: string;
	/** Graph-level correlation id for the loop. Set on the first accepted transition that carries one; absent until then (and on legacy records). */
	correlationId?: string;
	/** Loop-back rework history (append-only): one delta per Verify -> Execute attempt carrying a declared workbook guard. Absent until one is recorded. */
	attemptHistory?: AttemptDelta[];
	/** Digest handle of the workbook a guarded transition last bound the loop to (schema v3). First-write-wins, like the graph id; absent until a guarded transition is accepted and on migrated v2 records with no loop-back history. */
	workbookRef?: string;
	/** Latest evaluation outcome per precondition name (schema v3): pass/fail plus the failing reason. Merged on every committed transition that evaluated the registry; absent until one does and on migrated v2 records. */
	preconditionOutcomes?: PreconditionOutcomeMap;
	/** Where each graph node's decision came from (`jev` / `default` / `local-rubric`), by node id, set by `attachProvenance`. Absent on records written before U2. */
	decisionProvenanceByNode?: Partial<Record<string, DecisionProvenance>>;
	/** Micro-step cursor for the cursor/checkpoint layer (phase 145): the current position in the journal. Absent until the first accepted transition records one. */
	cursor?: Cursor;
	/** Append-only cursor journal (phase 145): one checkpoint entry per accepted transition and step-store write, plus one branch entry per rework delta. Only ever extended, never rewritten. Absent until the first accepted transition records one. */
	cursorJournal?: CursorJournal;
}

/** Current persisted-schema version. Records without it are legacy and migrate to this on first accepted transition. */
export const FSM_SCHEMA_VERSION = 3;

/** Harness lifecycle state derived from a recorded loop. `paused` needs the stored checkpoint; `failed` is never derived from state alone - it is the quarantined/corrupt path (`PhaseLoopCorruptError` / restore). */
export type PhaseLifecycle =
	| "ready"
	| "discussing"
	| "planning"
	| "executing"
	| "verifying"
	| "awaiting-decision"
	| "blocked"
	| "paused"
	| "failed"
	| "completed"
	| "cleaned-up";

/** Origin of a transition call: the OMP host, the ship CLI, or a direct in-process call. */
type TransitionSource = "omp" | "ship" | "direct";

/**
 * Snapshot pointer written on an accepted transition only when the loop and the
 * graph store commit together (spike prototype A). `loopSeq` is the sequence the
 * transition was recorded under; `at` is the caller-supplied timestamp of that
 * transition. `graphDigest` pins the graph digest alongside the id, so a resume
 * can tell an edited graph from the paused one.
 */
export interface GraphStatePtr {
	graphId: string;
	loopSeq: number;
	at: string;
	/** Pinned graph digest. Absent when the caller pinned none; then no staleness check applies. */
	graphDigest?: string;
}

/** Graph side of one joint loop⇔graph-store commit. */
interface GraphTransitionOptions {
	/** Stable graph id the accepted transition ran against. */
	graphId: string;
	/** Graph digest to pin alongside the id. */
	graphDigest?: string;
	/**
	 * Durably commits the pointer to the graph store. Must be idempotent: a lost
	 * CAS race replays the loop mutation (up to `CAS_ATTEMPTS` times). True means
	 * the graph store accepted, so the pointer is persisted on the transition;
	 * false or a throw means skew, so the pointer is omitted and only the loop commits.
	 */
	commit: (pointer: GraphStatePtr) => boolean;
}

/**
 * Ambient graph context for one runtime (Wave C wiring). While set, accepted
 * transitions with no explicit `opts.graph` joint-commit through it: the loop
 * pins `{ graphId, graphDigest }` and `commitGraphPointer(outDir, pointer)`
 * persists the pointer into the expansion's manifest. Absent - or blank
 * `graphId`/`outDir` - the loop commits alone, exactly as before.
 */
export interface ActiveGraphContext {
	/** Stable graph id accepted transitions pin while this context is active. */
	graphId: string;
	/** Expansion directory the pointer is pinned into. */
	outDir: string;
	/** Graph digest to pin alongside the id. */
	graphDigest?: string;
}

const activeGraphContexts = new Map<string, ActiveGraphContext>();

/**
 * Sets (or, with `undefined`, clears) the ambient graph context for a runtime.
 * Explicit `opts.graph` always wins; this only supplies the default.
 */
export function setActiveGraphContext(
	runtimeId: string,
	context: ActiveGraphContext | undefined,
): void {
	if (context === undefined) {
		activeGraphContexts.delete(runtimeId);
		return;
	}
	activeGraphContexts.set(runtimeId, { ...context });
}

/**
 * Single choke point for the transition path: explicit `opts.graph` wins, else
 * the runtime's ambient context supplies `{ graphId, graphDigest, commit }`,
 * else the loop commits alone (`undefined`). Call sites pass `opts?.graph`
 * through untouched; only `transition()` resolves the default here.
 */
function resolveGraph(
	runtimeId: string,
	explicit: GraphTransitionOptions | undefined,
): GraphTransitionOptions | undefined {
	if (explicit !== undefined) return explicit;
	const context = activeGraphContexts.get(runtimeId);
	if (context === undefined) return undefined;
	if (context.graphId.trim() === "" || context.outDir.trim() === "") return undefined;
	if (context.graphDigest !== undefined && context.graphDigest.trim() === "") return undefined;
	const graphId = context.graphId;
	const outDir = context.outDir;
	const graphDigest = context.graphDigest;
	return {
		graphId,
		...(graphDigest === undefined ? {} : { graphDigest }),
		commit: (pointer) => commitGraphPointer(outDir, pointer),
	};
}

/** One transition attempt as recorded for audit. Timestamps are caller-supplied, so the pure decision stays I/O- and clock-free. */
interface TransitionRecord {
	/** Caller-supplied ISO 8601 timestamp of the attempt. */
	at: string;
	from: PhaseLifecycle;
	event: string;
	to: PhaseLifecycle;
	accepted: boolean;
	refusals: readonly string[];
	/** Monotonic sequence within the loop, assigned when the record is appended. Absent on legacy records. */
	seq?: number;
	/** Where the attempt originated, when the caller supplied it. */
	source?: TransitionSource;
	/** Caller-supplied correlation id, when supplied. */
	traceId?: string;
	/** Refusal reasons as codes, on refused records recorded via `recordRefusals`. Absent on accepted and legacy records. */
	refusalCodes?: readonly string[];
	/** Snapshot pointer, present only on accepted transitions whose joint loop⇔graph-store commit succeeded. Absent on skew, refusals, and legacy records. */
	graphPtr?: GraphStatePtr;
}

/** FSM error types live in `fsm-strict.ts` and are re-exported above, so this module can gate on that module without a cycle. */

/** Bounded summary of transition attempts persisted for a loop. */
interface TransitionMetrics {
	attempts: number;
	accepted: number;
	refused: number;
}

/** One persisted transition attempt, exposed for operator visibility and tracing. */
interface PhaseTransitionSummary {
	at: string;
	from: PhaseLifecycle;
	event: string;
	to: PhaseLifecycle;
	accepted: boolean;
	refusals: readonly string[];
	seq?: number;
	source?: TransitionSource;
	traceId?: string;
	refusalCodes?: readonly string[];
	/** Snapshot pointer on joint-commit transitions. Absent on skew, refusals, and legacy records. */
	graphPtr?: GraphStatePtr;
}

/**
 * Output-only per-decision liveness and quorum derived from a recorded owner
 * decision (FSM Slice 1). Additive and never persisted: absent when the loop
 * records no overrides.
 */
interface PhaseDecisionSignal {
	decisionId: string;
	live: boolean;
	quorumHave: number;
	quorumRequired: number;
	/** Echo of the decision's `expiresAt`, when one was recorded. */
	expiresAt?: string;
	revoked: boolean;
	/**
	 * Every reason the decision cannot close or defer at the status clock.
	 * Empty means the decision is live and holds quorum.
	 */
	refusals: string[];
}

/** Views the read-only reconciler compares (program Phase 2). */
type ReconcileView = "projection" | "linear" | "notion";

/**
 * One secret-free drift finding: ids + enum values only (no titles, bodies, prompts).
 * Structural match for the reconciler's finding shape, so the CLI/scheduler can
 * register reconciler output here without this module importing it.
 */
interface ReconcileFinding {
	loopId: string;
	view: ReconcileView;
	field: string;
	fsmValue: string;
	viewValue: string;
}

/** In-memory reconcile result for one runtime. Never persisted into the record. */
export interface ReconcileResult {
	findings: readonly ReconcileFinding[];
}

/**
 * In-memory reconcile results keyed by runtime id. Populated by the CLI/scheduler
 * via {@link setReconcileResult}; `phaseLoopStatus` derives the signal from it.
 * Never persisted: `resetPhaseLoopStateForTests` clears it with the other process state.
 */
const reconcileResults = new Map<string, ReconcileResult>();

/** Registers (or replaces) the in-memory reconcile result for a runtime. */
export function setReconcileResult(runtimeId: string, result: ReconcileResult): void {
	reconcileResults.set(runtimeId, { findings: result.findings.map((finding) => ({ ...finding })) });
}

/** Clears the in-memory reconcile result for a runtime, hiding the signal again. */
export function clearReconcileResult(runtimeId: string): void {
	reconcileResults.delete(runtimeId);
}

/**
 * In-memory per-runtime budget ledgers (Wave 2 wiring over the B1 contract in
 * `./budgets.ts`). Hosts record spend through {@link budgetLedgerFor}; the
 * wrapper only observes node ids so `phaseLoopStatus` can derive warn/block
 * signals via `summarizeNode`. Never persisted: `resetPhaseLoopStateForTests`
 * (and `clearBudgetLedgers`) drops them with the other process state.
 */
const budgetLedgers = new Map<string, BudgetLedger>();
const budgetNodeIds = new Map<string, Set<string>>();

function trackBudgetNode(runtimeId: string, nodeId: string): void {
	let nodes = budgetNodeIds.get(runtimeId);
	if (nodes === undefined) {
		nodes = new Set<string>();
		budgetNodeIds.set(runtimeId, nodes);
	}
	nodes.add(nodeId);
}

/**
 * Returns the budget ledger for a runtime, creating it on first use. The
 * returned ledger is the B1 ledger in full; the wrapper only remembers which
 * node ids recorded spend or fallbacks so status can summarize them. When a
 * `recordSpend` crosses `block100` for a node, the wrapper auto-opens the
 * node's HTIL entry (`budget:<nodeId>`, owner `operator`) through the
 * existing `open` path; the ledger fires `block100` once per node, so the
 * entry opens once. Resolving the entry unblocks Execute again - the gate
 * follows the open entry, not the spend signal, which stays on.
 */
export function budgetLedgerFor(runtimeId: string): BudgetLedger {
	const existing = budgetLedgers.get(runtimeId);
	if (existing !== undefined) return existing;
	const ledger = createBudgetLedger();
	const tracked: BudgetLedger = {
		recordSpend(innerRuntimeId, nodeId, spend, budget) {
			trackBudgetNode(innerRuntimeId, nodeId);
			const signal = ledger.recordSpend(innerRuntimeId, nodeId, spend, budget);
			if (signal.kind === "block100") {
				open(innerRuntimeId, { id: budgetHtilId(nodeId), owner: "operator" });
			}
			return signal;
		},
		getSpend(innerRuntimeId, nodeId) {
			return ledger.getSpend(innerRuntimeId, nodeId);
		},
		getBudget(innerRuntimeId, nodeId) {
			return ledger.getBudget(innerRuntimeId, nodeId);
		},
		recordFallback(innerRuntimeId, nodeId, provider, reason) {
			trackBudgetNode(innerRuntimeId, nodeId);
			ledger.recordFallback(innerRuntimeId, nodeId, provider, reason);
		},
		listFallbacks(innerRuntimeId) {
			return ledger.listFallbacks(innerRuntimeId);
		},
		summarizeNode(innerRuntimeId, nodeId) {
			return ledger.summarizeNode(innerRuntimeId, nodeId);
		},
		extendBudget(innerRuntimeId, nodeId, patch) {
			return ledger.extendBudget(innerRuntimeId, nodeId, patch);
		},
		listBudgetEvents(innerRuntimeId) {
			return ledger.listBudgetEvents(innerRuntimeId);
		},
	};
	budgetLedgers.set(runtimeId, tracked);
	return tracked;
}

/** Clears budget ledgers (all runtimes, or one when given) so tests start clean. */
export function clearBudgetLedgers(runtimeId?: string): void {
	if (runtimeId === undefined) {
		budgetLedgers.clear();
		budgetNodeIds.clear();
		return;
	}
	budgetLedgers.delete(runtimeId);
	budgetNodeIds.delete(runtimeId);
}

function countFindingsByView(findings: readonly ReconcileFinding[]): Record<ReconcileView, number> {
	const counts: Record<ReconcileView, number> = { projection: 0, linear: 0, notion: 0 };
	for (const finding of findings) counts[finding.view] = (counts[finding.view] ?? 0) + 1;
	return counts;
}

/** Derived operator signals from the persisted transition history. */
interface PhaseLoopSignals {
	duplicateAccepted?: { event: string; count: number; at: string };
	stuck?: { lifecycle: PhaseLifecycle; since: string };
	/** Open entries past their SLA deadline, when `now` is supplied to `phaseLoopStatus`. */
	overdue?: { entryId: string; owner: string; severity: HtilSeverity; dueAt: string }[];
	/** Per-decision liveness/quorum. Present only when the loop records overrides. */
	decisions?: readonly PhaseDecisionSignal[];
	/**
	 * Derived drift signal. Present only when an in-memory reconcile result is
	 * registered for the runtime; never persisted into the record.
	 */
	reconcile?: { drifted: boolean; counts: Record<ReconcileView, number> };
	/**
	 * Derived per-node token/cost budget signals. Present only when at least one
	 * tracked node warns, blocks, or records a fallback; never persisted.
	 */
	budget?: {
		warned: string[];
		blocked: string[];
		fallbacks: { nodeId: string; provider: string; reason: FallbackReason }[];
	};
}

/** Additive FSM summary derived from the bounded transition history (E2). Counts mirror `transitionMetrics`; `recentRefusals` holds the newest refused attempts in the ring (reasons plus stable codes, `[]` when a legacy record carries none). Empty-safe: a legacy record without `transitions` yields zero counts and no refusals. */
interface PhaseLoopFsmSummary {
	attempts: number;
	accepted: number;
	refused: number;
	recentRefusals: readonly {
		at: string;
		event: string;
		refusals: readonly string[];
		refusalCodes: readonly string[];
	}[];
}

/** Operator status of a loop: current state, completed stages, active blocker, attempts, metrics, signals and next legal events. */
export interface PhaseLoopStatus {
	lifecycle: PhaseLifecycle;
	completedStages: readonly PhaseName[];
	blocker: { id: string; owner: string } | undefined;
	attempts: { execute: number; ship: number; operatorConfirmations: number };
	transitionMetrics: TransitionMetrics;
	fsm?: PhaseLoopFsmSummary;
	recentTransitions: readonly PhaseTransitionSummary[];
	signals: PhaseLoopSignals;
	nextEvents: readonly string[];
	/** Echo of the record the accepted close was recorded against. Absent until a close is accepted. */
	closedBy?: ClosedBy;
	/** Echo of the loop's graph-level correlation id. Absent until the first accepted transition carries one. */
	correlationId?: string;
}

/** Options for transition calls that should record a transition. `at` is the caller-supplied timestamp; without it nothing is recorded. Accepted transitions always record when `at` is present; refused ones record only when `recordRefusals` is true. `source` names the caller (host, ship, or direct) and `traceId` correlates the attempt. */
export interface TransitionOptions {
	at?: string;
	recordRefusals?: boolean;
	source?: TransitionSource;
	traceId?: string;
	/**
	 * Wave C strict FSM gate opt-in (gated APIs: `attemptPhase`,
	 * `confirmShip`, `resolve`, `approveDecision`, `revokeDecision`, and the
	 * FSM-gated paths of `open` / `escalateHtilEntry`): when true, an
	 * FSM-illegal attempt throws `InvalidTransitionError` instead of returning
	 * a refusal `GateOutcome`.
	 * Absent/false keeps the record-first refusal outcome.
	 */
	strict?: boolean;
	/**
	 * Graph side of a joint loop⇔graph-store commit. Accepted transitions set
	 * `row.graphId`; the transition carries a `GraphStatePtr` only when the
	 * graph store commit succeeds, else the pointer is omitted (skew).
	 */
	graph?: GraphTransitionOptions;
	/**
	 * Graph-level correlation id stamped onto the loop by the first accepted
	 * transition that carries one (first-write-wins; a blank value is ignored).
	 * Absent until then. Never a gate: refused transitions stamp nothing.
	 */
	correlationId?: string;
	/**
	 * Declared workbook guard (E4): when set, `Execute -> Verify` (an
	 * `attemptPhase(Verify)`) and `Verify -> Ship` (`confirmShip`) additionally
	 * require every workbook step complete (check-passed with evidence
	 * attached) as read from `stepStateStore`. An incomplete workbook refuses
	 * and, without `recordRefusals`, leaves persisted state byte-identical.
	 * A Verify -> Execute loop-back with a guard also records the rework
	 * delta and re-opens the failed steps in the store.
	 */
	workbookGuard?: WorkbookGuardInput;
	/**
	 * Ship proof in the Stack Release Train format (UT-8): when set,
	 * `confirmShip` verifies the presented closeout against its
	 * joint-root citation (registry `train-proof`). A failed inclusion or
	 * joint verdict refuses unless the close is by a recorded override
	 * decision; a closeout hash that does not recompute from its record
	 * never closes. Absent, closes behave exactly as before.
	 */
	trainProof?: TrainProof;
}

/** Result of a resume (LIFE-04): what was restored, and whether an unreadable record was set aside. */
export interface RestoreReport {
	restored: boolean;
	quarantined: boolean;
	/** Location of the moved-aside copy, when quarantined. */
	quarantinedAs?: string;
	state: PhaseLoopState;
	/** Reason and time of the checkpoint the stored record holds, when one exists. */
	checkpoint?: Checkpoint;
	/**
	 * Lifecycle of the restored state. Additive and derived only: with a
	 * `digestOf` lookup this is `resumeLifecycle(record, checkpoint, digestOf)`
	 * (a stale graph pointer reports `blocked`); without one it is
	 * `deriveLifecycle(state, checkpoint)`, exactly today's behaviour.
	 */
	lifecycle?: PhaseLifecycle;
}

/**
 * Thrown by attemptPhase, confirmShip, open, resolve, and checkpointPhaseLoop when the stored
 * record is quarantined. Nothing is written and the quarantined copy stays where it is.
 * restorePhaseLoop does not throw; it reports `quarantined` instead.
 */
export class PhaseLoopCorruptError extends Error {
	readonly runtimeId: string;
	readonly quarantinedAs: string;

	constructor(runtimeId: string, quarantinedAs: string) {
		super(`phase loop record for ${runtimeId} is corrupt; quarantined at ${quarantinedAs}`);
		this.name = "PhaseLoopCorruptError";
		this.runtimeId = runtimeId;
		this.quarantinedAs = quarantinedAs;
	}
}

/**
 * Per-process phase state keyed by runtime id, used when a call passes no store. Nothing here
 * is persisted. resetPhaseLoopStateForTests clears it between tests.
 */
const loops = new Map<string, PhaseLoopState>();

function emptyState(runtimeId: string): PhaseLoopState {
	return {
		runtimeId,
		phaseOrder: [],
		executeStarts: 0,
		shipStarts: 0,
		operatorConfirmations: 0,
		humanItems: [],
	};
}

function rowFor(runtimeId: string): PhaseLoopState {
	let row = loops.get(runtimeId);
	if (!row) {
		row = emptyState(runtimeId);
		loops.set(runtimeId, row);
	}
	return row;
}

/**
 * Legal successors in the recorded phase walk (E4): Discuss -> Plan ->
 * Execute -> Verify, with the Verify -> Execute loop-back (rework) and
 * Verify -> Ship. The recorded order is a walk along these edges starting
 * from no phase; Ship is terminal.
 */
const PHASE_SUCCESSORS: Readonly<Record<PhaseName, readonly PhaseName[]>> = {
	Discuss: ["Plan"],
	Plan: ["Execute"],
	Execute: ["Verify"],
	Verify: ["Execute", "Ship"],
	Ship: [],
};

/** Whether `phaseOrder` walks legal phase edges (prefixes included). */
export function isVisitedPhaseSequence(order: readonly PhaseName[]): boolean {
	let prev: PhaseName | undefined;
	for (const phase of order) {
		if (prev !== undefined && !PHASE_SUCCESSORS[prev].includes(phase)) return false;
		if (prev === undefined && phase !== "Discuss") return false;
		prev = phase;
	}
	return true;
}

/**
 * Copies the state fields only. Callers cannot mutate a row or a store's copy, and a checkpoint
 * is never carried into a transition.
 */
function snapshot(row: PhaseLoopState): PhaseLoopState {
	// Load validation: the recorded order must walk legal phase edges (E4 adds
	// the Verify -> Execute loop-back), so anything else was not written by
	// this loop and must not be trusted.
	if (!isVisitedPhaseSequence(row.phaseOrder)) {
		throw new PhaseLoopCorruptError(row.runtimeId, "phase-loop:corrupt-phase-order");
	}
	return {
		runtimeId: row.runtimeId,
		phaseOrder: [...row.phaseOrder],
		executeStarts: row.executeStarts,
		shipStarts: row.shipStarts,
		operatorConfirmations: row.operatorConfirmations,
		humanItems: row.humanItems.map((item) => ({
			...item,
			...(item.stepContext === undefined ? {} : { stepContext: { ...item.stepContext } }),
			...(item.budgetExit === undefined ? {} : { budgetExit: { ...item.budgetExit } }),
		})),
		...(row.closedBy === undefined ? {} : { closedBy: { ...row.closedBy } }),
		...(row.audits === undefined ? {} : { audits: row.audits.map((item) => ({ ...item })) }),
		...(row.overrides === undefined
			? {}
			: {
					overrides: row.overrides.map((item) => ({
						...item,
						...(item.approvals === undefined ? {} : { approvals: [...item.approvals] }),
					})),
				}),
		...(row.runtimeSessionId === undefined ? {} : { runtimeSessionId: row.runtimeSessionId }),
		...(row.runtimeRepair === undefined ? {} : { runtimeRepair: { ...row.runtimeRepair } }),
		...(row.schemaVersion === undefined ? {} : { schemaVersion: row.schemaVersion }),
		...(row.transitions === undefined
			? {}
			: {
					transitions: row.transitions.map((item) => ({
						...item,
						refusals: [...item.refusals],
						...(item.refusalCodes === undefined ? {} : { refusalCodes: [...item.refusalCodes] }),
						...(item.graphPtr === undefined ? {} : { graphPtr: { ...item.graphPtr } }),
					})),
				}),
		...(row.transitionSeq === undefined ? {} : { transitionSeq: row.transitionSeq }),
		...(row.transitionStats === undefined ? {} : { transitionStats: { ...row.transitionStats } }),
		...(row.cleanedUpAt === undefined ? {} : { cleanedUpAt: row.cleanedUpAt }),
		...(row.cleanedUpBy === undefined ? {} : { cleanedUpBy: row.cleanedUpBy }),
		...(row.cleanedUpReason === undefined ? {} : { cleanedUpReason: row.cleanedUpReason }),
		...(row.graphId === undefined ? {} : { graphId: row.graphId }),
		...(row.correlationId === undefined ? {} : { correlationId: row.correlationId }),
		...(row.attemptHistory === undefined
			? {}
			: {
					attemptHistory: row.attemptHistory.map((item) => ({
						...item,
						failedStepIds: [...item.failedStepIds],
						carriedStepIds: [...item.carriedStepIds],
						carriedEvidenceByStepId: { ...item.carriedEvidenceByStepId },
					})),
				}),
		...(row.workbookRef === undefined ? {} : { workbookRef: row.workbookRef }),
		...(row.preconditionOutcomes === undefined
			? {}
			: {
					preconditionOutcomes: Object.fromEntries(
						Object.entries(row.preconditionOutcomes).map(([name, outcome]) => [
							name,
							{ ...outcome },
						]),
					) as PreconditionOutcomeMap,
				}),
		...(row.cursor === undefined ? {} : { cursor: { ...row.cursor } }),
		...(row.cursorJournal === undefined
			? {}
			: {
					cursorJournal: row.cursorJournal.map((entry) =>
						entry.kind === "checkpoint" ? { ...entry, cursor: { ...entry.cursor } } : { ...entry },
					),
				}),
	};
}

/** Derives the harness lifecycle state from a recorded loop. `checkpoint` (from the stored record) yields `paused`; `failed` is never derived here - it is the quarantined/corrupt path (`PhaseLoopCorruptError` / restore). */
export function deriveLifecycle(row: PhaseLoopState, checkpoint?: Checkpoint): PhaseLifecycle {
	if (row.cleanedUpAt !== undefined) return "cleaned-up";
	if (isClosed(row)) return "completed";
	if (checkpoint !== undefined) return "paused";
	if (row.humanItems.some((item) => item.state === "open")) return "awaiting-decision";
	const last = row.phaseOrder[row.phaseOrder.length - 1];
	if (last === undefined) return "ready";
	if (last === "Discuss") return "discussing";
	if (last === "Plan") return "planning";
	if (last === "Execute") return "executing";
	if (last === "Verify") {
		const audits = row.audits ?? [];
		if (
			audits.some((audit) => audit.result === "fail") &&
			!audits.some((audit) => audit.result === "pass")
		) {
			return "blocked";
		}
		return "verifying";
	}
	return "blocked";
}

/** Legal FSM events for a lifecycle state. Terminal states accept none. */
export function nextEvents(lifecycle: PhaseLifecycle): readonly string[] {
	switch (lifecycle) {
		case "ready":
			return ["attempt(Discuss)"];
		case "discussing":
			return ["attempt(Plan)"];
		case "planning":
			return ["attempt(Execute)"];
		case "executing":
			return ["attempt(Verify)"];
		case "verifying":
			return ["attempt(Execute)", "confirmShip", "recordAudit", "open(HTIL)"];
		case "blocked":
			return ["confirmShip", "recordAudit", "open(HTIL)"];
		case "awaiting-decision":
			return ["resolve(HTIL)", "escalate(HTIL)"];
		case "paused":
			return ["restore"];
		case "completed":
			return ["cleanup"];
		case "failed":
		case "cleaned-up":
			return [];
	}
}

/** Every harness lifecycle state, in `deriveLifecycle` order. Exported for matrix enumeration. */
export const PHASE_LIFECYCLES: readonly PhaseLifecycle[] = [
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
 * One legal phase-state transition: the event, the lifecycle state(s) it may
 * move to, and whether re-entry needs a HITL answer id. Every entry is a
 * recorded transition (`recorded: true`): state never moves without recording.
 * `to` is a list because some events (restore, HITL resolve) re-enter whichever
 * progression state the recorded `phaseOrder` names.
 */
export interface PhaseStateTransition {
	readonly event: string;
	readonly to: readonly PhaseLifecycle[];
	/** True only for re-entry from blocked-on-HITL: the step must cite an answer id (evidence or decision id). */
	readonly requiresAnswerId?: boolean;
	readonly recorded: true;
}

/**
 * Phase-state matrix (E5): legal events per `PhaseLifecycle`, consistent with
 * `nextEvents`. Terminals accept none: `failed` (corrupt/quarantine path) and
 * `cleaned-up` (durable cleanup done) map to `[]`. `completed` is the audited
 * terminal equivalent: Ship closed against a cited audit/decision, so its only
 * move is `cleanup` into the terminal `cleaned-up`. Re-entry after a block is
 * legal only from `awaiting-decision` (blocked on an open HTIL entry) through
 * `resolve(HTIL)`, and only with an answer id. Self-loops (`recordAudit`,
 * `escalate(HTIL)`) record without advancing the lifecycle.
 */
export const PHASE_STATE_MATRIX: Record<PhaseLifecycle, readonly PhaseStateTransition[]> = {
	ready: [{ event: "attempt(Discuss)", to: ["discussing"], recorded: true }],
	discussing: [{ event: "attempt(Plan)", to: ["planning"], recorded: true }],
	planning: [{ event: "attempt(Execute)", to: ["executing"], recorded: true }],
	executing: [{ event: "attempt(Verify)", to: ["verifying"], recorded: true }],
	verifying: [
		{ event: "attempt(Execute)", to: ["executing"], recorded: true },
		{ event: "confirmShip", to: ["completed"], recorded: true },
		{ event: "recordAudit", to: ["verifying"], recorded: true },
		{ event: "open(HTIL)", to: ["awaiting-decision"], recorded: true },
	],
	blocked: [
		{ event: "confirmShip", to: ["completed"], recorded: true },
		{ event: "recordAudit", to: ["blocked"], recorded: true },
		{ event: "open(HTIL)", to: ["awaiting-decision"], recorded: true },
	],
	"awaiting-decision": [
		{
			event: "resolve(HTIL)",
			to: ["ready", "discussing", "planning", "executing", "verifying", "blocked"],
			requiresAnswerId: true,
			recorded: true,
		},
		{ event: "escalate(HTIL)", to: ["awaiting-decision"], recorded: true },
	],
	paused: [
		{
			event: "restore",
			to: [
				"ready",
				"discussing",
				"planning",
				"executing",
				"verifying",
				"awaiting-decision",
				"blocked",
			],
			recorded: true,
		},
	],
	failed: [],
	completed: [{ event: "cleanup", to: ["cleaned-up"], recorded: true }],
	"cleaned-up": [],
};

/** Alias of {@link PHASE_STATE_MATRIX}. */

/** Legal phase-state transitions for a lifecycle state. Terminals return `[]`. */
export function phaseStateTransitions(from: PhaseLifecycle): readonly PhaseStateTransition[] {
	return PHASE_STATE_MATRIX[from] ?? [];
}

/** Lifecycle states reachable in one recorded step from `from` (empty on terminals). */
export function nextPhaseStates(from: PhaseLifecycle): readonly PhaseLifecycle[] {
	return phaseStateTransitions(from).flatMap((entry) => entry.to);
}

/** Whether `event` is a legal cell for `from` in the phase-state matrix. */
export function isLegalPhaseTransition(from: PhaseLifecycle, event: string): boolean {
	return phaseStateTransitions(from).some((entry) => entry.event === event);
}

/** One step of a recorded phase history, as {@link replayPhaseLifecycle} consumes it. */
export interface PhaseReplayStep {
	readonly event: string;
	/** Claimed destination; when present it must be a legal `to` for the cell. */
	readonly to?: PhaseLifecycle;
	/** HITL answer id (evidence or decision id) for re-entry steps. */
	readonly answerId?: string;
	/** Recorded steps move; an explicitly unrecorded step (`false`) never moves state. */
	readonly recorded?: boolean;
}

/**
 * Legal replay over the phase-state matrix: walks recorded steps from
 * `initial` and returns the final lifecycle. State never moves without
 * recording: a step with `recorded: false` is skipped in place. An illegal
 * `[state, event]` cell, a re-entry without an answer id, or a claimed `to`
 * outside the cell's destinations throws an `FsmError` with
 * `kind="rejection"` naming the state, event and legal events. An unknown
 * initial state throws `PhaseLoopCorruptError`. Terminal states accept no
 * recorded step.
 */
export function replayPhaseLifecycle(
	initial: PhaseLifecycle,
	steps: readonly PhaseReplayStep[],
): PhaseLifecycle {
	if (typeof initial !== "string" || !(PHASE_LIFECYCLES as readonly string[]).includes(initial)) {
		throw new PhaseLoopCorruptError("unknown", `phase-loop:corrupt-lifecycle:${String(initial)}`);
	}
	let current: PhaseLifecycle = initial;
	for (const step of steps) {
		if (step.recorded === false) continue;
		const legal = phaseStateTransitions(current);
		const entry = legal.find((candidate) => candidate.event === step.event);
		if (entry === undefined) {
			throw new FsmError(
				"rejection",
				current,
				step.event,
				legal.map((candidate) => candidate.event),
				`illegal phase transition [${current}, ${step.event}]; allowed: ${legal.map((candidate) => candidate.event).join(", ") || "(none)"}`,
			);
		}
		if (
			entry.requiresAnswerId === true &&
			(step.answerId === undefined || step.answerId.trim() === "")
		) {
			throw new FsmError(
				"rejection",
				current,
				step.event,
				legal.map((candidate) => candidate.event),
				`phase re-entry [${current}, ${step.event}] needs an answer id`,
			);
		}
		if (step.to !== undefined && !entry.to.includes(step.to)) {
			throw new FsmError(
				"rejection",
				current,
				step.event,
				legal.map((candidate) => candidate.event),
				`illegal phase destination [${current}, ${step.event}] -> ${step.to}; allowed: ${entry.to.join(", ")}`,
			);
		}
		const next = step.to ?? entry.to[0];
		if (next === undefined) continue;
		current = next;
	}
	return current;
}

/**
 * One strict-FSM gate for a gated mutation: the FSM event the API's action
 * maps to (fixed, or resolved from the pre-transition row - a Verify ->
 * Execute loop-back is `verify_fail` from VERIFYING where a first Execute
 * is `node_start` from READY), and how to derive the pre-transition FSM
 * state from the row. `state` returning `undefined` leaves that call
 * ungated. Resolving the event stays pure: no I/O, no writes.
 */
interface FsmGateSpec {
	readonly event: FsmEvent | ((row: PhaseLoopState) => FsmEvent);
	readonly state: (row: PhaseLoopState) => FsmState | undefined;
}

/**
 * Explicit reverse of `TO_LIFECYCLE` in `fsm-strict.ts`. The `ready`
 * ambiguity (IDLE vs READY) is resolved from record context: an empty
 * `phaseOrder` is IDLE, a recorded order is the planned READY. `paused`
 * has no decomposition state, so it returns `undefined` (ungated).
 * `cleaned-up` follows `completed` and keeps its terminal MERGED state.
 */
function fsmStateForLifecycle(
	row: PhaseLoopState,
	lifecycle: PhaseLifecycle,
): FsmState | undefined {
	switch (lifecycle) {
		case "ready":
			return row.phaseOrder.length === 0 ? "IDLE" : "READY";
		case "discussing":
			return "PLANNING";
		case "planning":
			return "READY";
		case "executing":
			return "EXECUTING";
		case "verifying":
			return "VERIFYING";
		case "awaiting-decision":
		case "blocked":
			return "BLOCKED";
		case "completed":
			return "MERGED";
		case "failed":
			return "FAILED";
		case "cleaned-up":
			return "MERGED";
		case "paused":
			return undefined;
	}
}

/**
 * FSM state from the recorded phase progression alone. Phase attempts and
 * the Ship close are gated on this, not on `deriveLifecycle`, so the HTIL /
 * audit-fail overlays (`awaiting-decision` / `blocked`) that `deriveLifecycle`
 * folds in do not turn a sequential phase advance into a spurious refusal.
 */
function fsmStateForPhaseRow(row: PhaseLoopState): FsmState {
	switch (row.phaseOrder[row.phaseOrder.length - 1]) {
		case "Discuss":
			return "PLANNING";
		case "Plan":
			return "READY";
		case "Execute":
			return "EXECUTING";
		case "Verify":
			return "VERIFYING";
		case "Ship":
			return "MERGED";
		default:
			return "IDLE";
	}
}

/** Closest FSM event for a phase attempt. `Ship` has none here: it starts only through `confirmShip`, so attemptPhase(Ship) stays ungated. */
function fsmEventForAttemptPhase(phase: PhaseName): FsmEvent | undefined {
	switch (phase) {
		case "Discuss":
			return "graph_validated";
		case "Plan":
			return "node_done";
		case "Execute":
			return "node_start";
		case "Verify":
			return "ingest_acked";
		case "Ship":
			return undefined;
	}
}

/** Restores a row in place from a snapshot, dropping fields the snapshot lacks. Used to undo a would-be-accepted mutation the FSM gate refuses. */
function restoreRowInPlace(row: PhaseLoopState, saved: PhaseLoopState): void {
	const copy = snapshot(saved);
	const target = row as unknown as Record<string, unknown>;
	for (const key of Object.keys(row)) {
		if (!(key in copy)) delete target[key];
	}
	Object.assign(row, copy);
}

/**
 * Conditionally gated (E1): `open` maps to `blocker_raised`, a self-loop on
 * every non-terminal progression state (IDLE/PLANNING/READY as well as
 * EXECUTING/VERIFYING - an open HTIL entry never advances the lifecycle),
 * so it is gated from every `fsmStateForPhaseRow` state (MERGED-terminal
 * makes terminal loops FSM-refuse). Only `afterShip` entries, which
 * legitimately open on a Ship-closed loop, are left ungated. `escalateHtilEntry` has no
 * dedicated FSM event: an open entry puts the loop in BLOCKED, whose closest
 * HTIL event is `hitl_resolved`, used only as a legality probe (the entry
 * stays open); terminal (MERGED) loops FSM-refuse, `afterShip` entries stay
 * ungated, and missing/already-resolved entries keep their own refusals.
 * `approveDecision` gates on `hitl_resolved` the same legality-probe way
 * as `escalateHtilEntry`: a decision-ledger write is legal in every
 * non-terminal state, so the probe gates only terminal loops (MERGED
 * refuses) and BLOCKED while an entry awaits decision; unknown, revoked
 * or expired decisions keep their own refusals ungated. Terminal loops
 * refuse by the lifecycle guard (`loop is <lifecycle>;
 * override <id> approval is not recorded`), recorded when `at` plus
 * `recordRefusals` are passed.
 * `revokeDecision` has no `fsmGate` (no honest FSM event exists for it:
 * adding MERGED to `hitl_resolved` would admit illegal resolves, escalates
 * and approvals, and a dedicated event legal from MERGED would break the
 * terminals-accept-none rule), but the lifecycle guard refuses terminal loops
 * (`loop is <lifecycle>; override <id> revocation is not recorded`), so a
 * revocation can never be recorded after close. The close itself still
 * stands; unknown/already-revoked decisions keep their own refusals.
 * `recordAudit` gates on `audit_recorded` (an EXECUTING/VERIFYING FSM
 * self-loop, since an audit write never advances the FSM): terminal loops
 * FSM-refuse (`strict` throws; non-strict keeps the closed-loop refusal
 * first), audits at Execute/Verify are legal, and pre-Execute audits -
 * which have no legal `audit_recorded` source state - stay ungated rather
 * than refusing legal behaviour. Terminal-loops-without-Ship (`failed`,
 * `cleaned-up` on a non-closed record) refuse by the lifecycle guard.
 */

/** Operator status of a loop: current state, completed stages, active blocker, attempt counts, metrics, signals and next legal events. */
export function phaseLoopStatus(
	row: PhaseLoopState,
	checkpoint?: Checkpoint,
	now?: string,
): PhaseLoopStatus {
	const lifecycle = deriveLifecycle(row, checkpoint);
	const open = row.humanItems.find((item) => item.state === "open");
	const transitions = row.transitions ?? [];
	const ringAccepted = transitions.filter((item) => item.accepted).length;
	// Cumulative stats survive ring eviction; legacy rows without them derive metrics from the ring.
	const transitionMetrics: TransitionMetrics =
		row.transitionStats !== undefined
			? {
					attempts: row.transitionStats.attempts,
					accepted: row.transitionStats.accepted,
					refused: row.transitionStats.refused,
				}
			: {
					attempts: transitions.length,
					accepted: ringAccepted,
					refused: transitions.length - ringAccepted,
				};
	const recentTransitions = transitions.slice(-5).map((item) => ({
		...item,
		refusals: [...item.refusals],
		...(item.refusalCodes === undefined ? {} : { refusalCodes: [...item.refusalCodes] }),
		...(item.graphPtr === undefined ? {} : { graphPtr: { ...item.graphPtr } }),
	}));
	const acceptedByEvent = new Map<string, { count: number; at: string }>();
	for (const item of transitions) {
		if (!item.accepted) continue;
		const current = acceptedByEvent.get(item.event);
		acceptedByEvent.set(item.event, {
			count: (current?.count ?? 0) + 1,
			at: item.at,
		});
	}
	const duplicate = [...acceptedByEvent.entries()].filter(([, value]) => value.count > 1).at(-1);
	const lastAt = transitions.at(-1)?.at ?? checkpoint?.at;
	const nowMs = now === undefined ? Number.NaN : Date.parse(now);
	const lastMs = lastAt === undefined ? Number.NaN : Date.parse(lastAt);
	const terminal: readonly PhaseLifecycle[] = ["failed", "completed", "cleaned-up"];
	const stuck =
		Number.isFinite(nowMs) &&
		Number.isFinite(lastMs) &&
		nowMs - lastMs > 24 * 60 * 60 * 1_000 &&
		!terminal.includes(lifecycle) &&
		lastAt !== undefined
			? { lifecycle, since: lastAt }
			: undefined;
	const overdue =
		now !== undefined && Number.isFinite(nowMs)
			? row.humanItems
					.filter(
						(item) =>
							item.state === "open" &&
							item.dueAt !== undefined &&
							Number.isFinite(Date.parse(item.dueAt)) &&
							Date.parse(item.dueAt) < nowMs,
					)
					.map((item) => ({
						entryId: item.id,
						owner: item.owner,
						severity: item.severity ?? ("normal" as HtilSeverity),
						dueAt: item.dueAt as string,
					}))
			: [];
	const overrides = row.overrides;
	const decisions =
		overrides === undefined
			? undefined
			: overrides.map((decision) => {
					const quorum = quorumStatus(decision);
					return {
						decisionId: decision.decisionId,
						live: isDecisionLive(decision, now),
						quorumHave: quorum.have,
						quorumRequired: quorum.required,
						...(decision.expiresAt === undefined ? {} : { expiresAt: decision.expiresAt }),
						revoked: isRevoked(decision),
						refusals: decisionRefusals(decision, now),
					};
				});
	const storedReconcile = reconcileResults.get(row.runtimeId);
	const reconcile =
		storedReconcile === undefined
			? undefined
			: {
					drifted: storedReconcile.findings.length > 0,
					counts: countFindingsByView(storedReconcile.findings),
				};
	const budgetLedger = budgetLedgers.get(row.runtimeId);
	const budgetNodes = budgetNodeIds.get(row.runtimeId);
	const budgetFallbacks =
		budgetLedger === undefined
			? []
			: budgetLedger.listFallbacks(row.runtimeId).map((entry) => ({ ...entry }));
	const budgetWarned: string[] = [];
	const budgetBlocked: string[] = [];
	if (budgetLedger !== undefined && budgetNodes !== undefined) {
		for (const nodeId of budgetNodes) {
			const ratio = budgetLedger.summarizeNode(row.runtimeId, nodeId).ratio;
			if (ratio >= 1) budgetBlocked.push(nodeId);
			else if (ratio >= 0.8) budgetWarned.push(nodeId);
		}
	}
	const budget =
		budgetWarned.length === 0 && budgetBlocked.length === 0 && budgetFallbacks.length === 0
			? undefined
			: { warned: budgetWarned, blocked: budgetBlocked, fallbacks: budgetFallbacks };
	const fsm: PhaseLoopFsmSummary = {
		attempts: transitionMetrics.attempts,
		accepted: transitionMetrics.accepted,
		refused: transitionMetrics.refused,
		recentRefusals: transitions
			.filter((item) => !item.accepted)
			.slice(-5)
			.map((item) => ({
				at: item.at,
				event: item.event,
				refusals: [...item.refusals],
				refusalCodes: [...(item.refusalCodes ?? [])],
			})),
	};
	return {
		lifecycle,
		completedStages: [...row.phaseOrder],
		blocker: open === undefined ? undefined : { id: open.id, owner: open.owner },
		...(row.closedBy === undefined ? {} : { closedBy: { ...row.closedBy } }),
		...(row.correlationId === undefined ? {} : { correlationId: row.correlationId }),
		attempts: {
			execute: row.executeStarts,
			ship: row.shipStarts,
			operatorConfirmations: row.operatorConfirmations,
		},
		transitionMetrics,
		fsm,
		recentTransitions,
		signals: {
			...(duplicate === undefined
				? {}
				: {
						duplicateAccepted: {
							event: duplicate[0],
							count: duplicate[1].count,
							at: duplicate[1].at,
						},
					}),
			...(stuck === undefined ? {} : { stuck }),
			...(overdue.length === 0 ? {} : { overdue }),
			...(decisions === undefined ? {} : { decisions }),
			...(reconcile === undefined ? {} : { reconcile }),
			...(budget === undefined ? {} : { budget }),
		},
		nextEvents: nextEvents(lifecycle),
	};
}

/** Max transition records kept: the oldest are dropped, so the log stays bounded. */
const MAX_TRANSITIONS = 50;

/** Derives cumulative counters from the ring for a row written before they existed. */
function migrateTransitionCounters(row: PhaseLoopState): void {
	const existing = row.transitions ?? [];
	if (row.transitionStats === undefined) {
		const accepted = existing.filter((item) => item.accepted).length;
		row.transitionStats = {
			attempts: existing.length,
			accepted,
			refused: existing.length - accepted,
		};
	}
	if (row.transitionSeq === undefined) {
		let maxSeq = 0;
		for (const item of existing) {
			if (typeof item.seq === "number" && item.seq > maxSeq) maxSeq = item.seq;
		}
		row.transitionSeq = Math.max(maxSeq, existing.length);
	}
}

/** Appends one transition record with the next sequence, keeping the last MAX_TRANSITIONS. Counters count every recorded attempt, including ones the ring later evicts. */
function appendTransition(row: PhaseLoopState, record: TransitionRecord): void {
	migrateTransitionCounters(row);
	const seq = (row.transitionSeq ?? 0) + 1;
	row.transitionSeq = seq;
	const stats = row.transitionStats ?? { attempts: 0, accepted: 0, refused: 0 };
	stats.attempts += 1;
	if (record.accepted) stats.accepted += 1;
	else stats.refused += 1;
	row.transitionStats = stats;
	row.transitions = [
		...(row.transitions ?? []).slice(-(MAX_TRANSITIONS - 1)),
		{
			...record,
			refusals: [...record.refusals],
			...(record.refusalCodes === undefined ? {} : { refusalCodes: [...record.refusalCodes] }),
			seq,
		},
	];
}

/** How many times a store mutation reloads and reapplies after a lost CAS race. */
const CAS_ATTEMPTS = 3;

/** Wraps a raw store failure as a structured transient failure; corrupt records stay `PhaseLoopCorruptError`. */
function transientFailure(row: PhaseLoopState, event: string, error: unknown): FsmError {
	if (error instanceof FsmError && error.kind === "transient") return error;
	const lifecycle = deriveLifecycle(row);
	const detail = error instanceof Error ? error.message : String(error);
	return new FsmError(
		"transient",
		lifecycle,
		event,
		nextEvents(lifecycle),
		`phase transition could not be persisted: ${detail}`,
		error,
	);
}

/**
 * Loads, builds and commits one store mutation. A store with CAS reloads and reapplies when another
 * writer wins the race, so a duplicate event is refused on the fresh row rather than committed twice.
 */
function commitStoreMutation<T>(
	runtimeId: string,
	store: PhaseLoopStore,
	event: string,
	build: (row: PhaseLoopState) => { value: T; shouldCommit: boolean; record?: PhaseLoopRecord },
): T {
	let lastRow: PhaseLoopState | undefined;
	for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
		let expectedDigest: string | undefined;
		try {
			expectedDigest = store.digest?.(runtimeId);
		} catch (error) {
			throw transientFailure(lastRow ?? emptyState(runtimeId), event, error);
		}
		let outcome: LoadOutcome | undefined;
		try {
			outcome = store.load(runtimeId);
		} catch (error) {
			throw transientFailure(lastRow ?? emptyState(runtimeId), event, error);
		}
		if (outcome.status === "quarantined") {
			throw new PhaseLoopCorruptError(runtimeId, outcome.quarantinedAs);
		}
		const row = outcome.status === "found" ? snapshot(outcome.record) : emptyState(runtimeId);
		lastRow = row;
		const built = build(row);
		if (!built.shouldCommit) return built.value;
		let saved: boolean;
		try {
			if (store.saveIfUnchanged) {
				saved = store.saveIfUnchanged(runtimeId, built.record ?? row, expectedDigest);
			} else {
				store.save(runtimeId, built.record ?? row);
				saved = true;
			}
		} catch (error) {
			throw transientFailure(row, event, error);
		}
		if (saved) return built.value;
	}
	const lifecycle = deriveLifecycle(lastRow ?? emptyState(runtimeId));
	throw new FsmError(
		"transient",
		lifecycle,
		event,
		nextEvents(lifecycle),
		`phase transition could not be persisted: record changed ${CAS_ATTEMPTS} times`,
	);
}

/** A refusal as a producer returns it: coded from `gates.ts`, or plain prose coded by `refusalCodeForMessage`. */
type RefusalInput = string | CodedRefusal;

/** Splits mixed refusals into the parallel prose and stable-code lists a `GateOutcome` carries. */
function normalizeRefusals(input: readonly RefusalInput[]): {
	refusals: string[];
	refusalCodes: RefusalCode[];
} {
	const refusals: string[] = [];
	const refusalCodes: RefusalCode[] = [];
	for (const item of input) {
		if (typeof item === "string") {
			refusals.push(item);
			refusalCodes.push(refusalCodeForMessage(item));
		} else {
			refusals.push(item.message);
			refusalCodes.push(item.code);
		}
	}
	return { refusals, refusalCodes };
}

/** Whether one step's progress is complete: check passed, evidence attached (non-blank digest). */
function stepIsComplete(progress: { complete: boolean; evidenceDigest?: string }): boolean {
	return progress.complete && !isBlank(progress.evidenceDigest);
}

/** Step ids of `guard`'s workbook that are not check-passed with evidence attached. Pure read of the declared store. */
function incompleteWorkbookStepIds(guard: WorkbookGuardInput): string[] {
	return progressOf(guard.workbook, guard.stepStateStore)
		.filter((progress) => !stepIsComplete(progress))
		.map((progress) => progress.stepId);
}

/**
 * The rework plan for a Verify -> Execute loop-back over `workbook` at its
 * declared `stepStateStore`: complete steps are carried (evidence standing
 * by digest); failed and pending steps are re-opened. Pure.
 */
export function planAttemptDelta(workbook: Workbook, stepStateStore?: StepStateStore): AttemptPlan {
	const progress = progressOf(workbook, stepStateStore);
	const carriedStepIds: string[] = [];
	const failedStepIds: string[] = [];
	const carriedEvidenceByStepId: Record<string, string> = {};
	for (const entry of progress) {
		if (stepIsComplete(entry) && entry.evidenceDigest !== undefined) {
			carriedStepIds.push(entry.stepId);
			carriedEvidenceByStepId[entry.stepId] = entry.evidenceDigest;
		} else {
			failedStepIds.push(entry.stepId);
		}
	}
	return {
		workbookDigest: workbook.digest,
		failedStepIds,
		carriedStepIds,
		carriedEvidenceByStepId,
	};
}

/**
 * Records one precondition evaluation for the current transition: the first
 * failure wins, so a name maps to `{ok: true}` only when every evaluation of
 * it in this transition passed. `transition` merges the map into the row
 * only when it commits, so a refused-and-unrecorded attempt leaves the row
 * untouched even though its evaluations were collected.
 */
function collectPreconditionOutcome(
	map: PreconditionOutcomeMap | undefined,
	name: string,
	outcome: PreconditionOutcome,
): void {
	if (map === undefined) return;
	const prior = map[name];
	if (!outcome.ok) {
		if (prior?.ok !== false) map[name] = { ok: false, reason: outcome.reason };
		return;
	}
	if (prior === undefined) map[name] = { ok: true };
}

/** Fresh pending state like the one ingest opens with: no transitions, not complete. */
function pendingStepState(workbookDigest: string, stepId: string): StepState {
	return { workbookDigest, stepId, status: "pending", transitions: [], complete: false };
}

/**
 * Records one micro-step cursor checkpoint on `row` (phase 145): every
 * accepted transition and every step-store write appends exactly one
 * checkpoint entry, and `row.cursor` advances to it. The cursor's step
 * index is the recorded phase count, which only grows (loop-backs append),
 * so the cursor never moves backwards on its branch.
 */
function recordCursorCheckpoint(
	row: PhaseLoopState,
	nodeId: string | undefined,
	step?: string,
): void {
	const current = row.cursor ?? initialCursor(row.graphId ?? "");
	const journal = row.cursorJournal ?? [];
	let tip = 0;
	for (const entry of journal) {
		if (entry.seq > tip) tip = entry.seq;
	}
	const next: Cursor = {
		graphId: row.graphId ?? current.graphId,
		nodeId: nodeId ?? current.nodeId,
		stepIndex: row.phaseOrder.length,
		journalSeq: tip + 1,
		branchId: current.branchId,
	};
	row.cursorJournal = appendCheckpoint(journal, next, step);
	const entry = row.cursorJournal[row.cursorJournal.length - 1];
	if (entry?.kind === "checkpoint") row.cursor = entry.cursor;
}

/**
 * Opens a cursor branch for one accepted Verify -> Execute rework delta
 * (phase 145, branch-on-rewind): the branch point is the cursor tip, the
 * old branch is preserved as reachable history, and the cursor resumes on
 * the new branch. A row with no journal yet (a legacy record) has no
 * branch point, so it opens none; its journal starts with the transition
 * checkpoint that follows.
 */
function openCursorBranch(row: PhaseLoopState): void {
	const journal = row.cursorJournal;
	const cursor = row.cursor;
	if (journal === undefined || journal.length === 0 || cursor === undefined) return;
	const opened = openBranch(journal, cursor.journalSeq, `delta-${row.executeStarts}`);
	row.cursorJournal = opened.journal;
	row.cursor = opened.cursor;
}

/**
 * Re-opens the failed steps of one accepted loop-back in its declared store:
 * each failed step with a recorded state resets to pending (carried steps
 * are never touched, so their evidence stands). Runs post-acceptance only.
 */
function reopenFailedSteps(guard: WorkbookGuardInput, row: PhaseLoopState): void {
	const store = guard.stepStateStore;
	if (store === undefined) return;
	const delta = row.attemptHistory?.[row.attemptHistory.length - 1];
	if (delta === undefined || delta.workbookDigest !== guard.workbook.digest) return;
	for (const stepId of delta.failedStepIds) {
		if (store.has(delta.workbookDigest, stepId)) {
			store.set(delta.workbookDigest, stepId, pendingStepState(delta.workbookDigest, stepId));
			// Every step-store write records one cursor checkpoint (phase 145).
			recordCursorCheckpoint(row, undefined, stepId);
		}
	}
}
/** Applies one attempt to row in place. Returns the refusals; none means it was applied. Registry evaluations are collected into `outcomes` when given. */
function applyAttempt(
	runtimeId: string,
	row: PhaseLoopState,
	input: PhaseAttemptInput,
	isConnected: RuntimeConnectedCheck,
	guard?: WorkbookGuardInput,
	now?: string,
	outcomes?: PreconditionOutcomeMap,
): readonly RefusalInput[] {
	// Legal recorded-phase walk (E4): forwards plus the Verify -> Execute
	// loop-back. The refusal wording stays `is not the next phase`. The plan
	// gate (registry, E5) owns the connection, Ship, and order checks, in the
	// order this function always returned its first refusal.
	const last = row.phaseOrder[row.phaseOrder.length - 1];
	const isNext =
		last === undefined ? input.phase === "Discuss" : PHASE_SUCCESSORS[last].includes(input.phase);
	const planned = evaluatePrecondition({
		inputSource: "plan",
		runtimeConnected: isConnected(runtimeId),
		isNextPhase: isNext,
		phase: input.phase,
	});
	collectPreconditionOutcome(outcomes, "plan-gate", planned);
	if (!planned.ok) return [planned.reason];

	if (input.phase === "Execute") {
		// Budget gate (registry `budget-gate`, UT-9): an open budget entry
		// blocks the node's Execute; a recorded scope-cut refuses it
		// permanently. The gate engages only when budget state exists for
		// the attempt (an open entry, a recorded cut), exactly as the
		// workbook guard engages only when declared; the recorded-entry
		// reads stay pure inputs, the registry owns the refusal prose, and
		// this site maps the failing check to its stable code.
		const budgetEntry = row.humanItems.find(
			(item) =>
				item.state === "open" &&
				(input.nodeId === undefined
					? item.id.startsWith("budget:")
					: item.id === budgetHtilId(input.nodeId)),
		);
		if (budgetEntry !== undefined) {
			const blockedOutcome = evaluatePrecondition({
				inputSource: "budget",
				check: "blocked",
				nodeId: budgetEntry.id.slice("budget:".length),
				entryId: budgetEntry.id,
				openEntry: true,
			});
			collectPreconditionOutcome(outcomes, "budget-gate", blockedOutcome);
			if (!blockedOutcome.ok) {
				return [{ code: "BUDGET_BLOCKED", message: blockedOutcome.reason }];
			}
		}
		if (input.nodeId !== undefined) {
			const attemptedNode = input.nodeId;
			const cutEntry = row.humanItems.find(
				(item) =>
					item.id === budgetHtilId(attemptedNode) &&
					item.state !== "open" &&
					item.budgetExit?.kind === "scope-cut",
			);
			if (cutEntry?.budgetExit?.kind === "scope-cut") {
				const cutOutcome = evaluatePrecondition({
					inputSource: "budget",
					check: "scope-cut",
					nodeId: attemptedNode,
					decisionId: cutEntry.budgetExit.decisionId,
				});
				collectPreconditionOutcome(outcomes, "budget-gate", cutOutcome);
				if (!cutOutcome.ok) {
					return [{ code: "BUDGET_SCOPE_CUT", message: cutOutcome.reason }];
				}
			}
		}
		const gatesMet = input.completeUpliftCount >= 1 && input.unansweredBlockingClarifications === 0;
		if (!gatesMet) return ["Execute gates are unmet"];
		const state = last ?? "(none)";
		const commandRefusals = executeVerifyCommandRefusals(input, { state });
		if (commandRefusals.length > 0) return commandRefusals;
	}
	if (input.phase === "Verify") {
		const state = last ?? "(none)";
		const citationRefusals = verifyTestCitationRefusals(input, { state });
		if (citationRefusals.length > 0) return citationRefusals;
		// Declared workbook guard (E4): Execute -> Verify requires every step
		// check-passed with evidence attached. Refuses before any mutation.
		// The guard is a registry declaration (E5); the step-store read stays a
		// pure input.
		if (guard !== undefined) {
			const workbookOutcome = evaluatePrecondition({
				inputSource: "workbook",
				workbookDigest: guard.workbook.digest,
				incompleteStepIds: incompleteWorkbookStepIds(guard),
			});
			collectPreconditionOutcome(outcomes, "workbook-complete", workbookOutcome);
			if (!workbookOutcome.ok) return [workbookOutcome.reason];
		}
	}
	row.runtimeSessionId = runtimeId;
	row.phaseOrder.push(input.phase);
	if (input.phase === "Execute") {
		row.executeStarts += 1;
		// Verify -> Execute loop-back (E4): with a declared guard the accepted
		// attempt records the rework delta; failed steps are re-opened
		// post-acceptance (see `attemptPhase`), never here.
		if (last === "Verify" && guard !== undefined) {
			const plan = planAttemptDelta(guard.workbook, guard.stepStateStore);
			row.attemptHistory = [
				...(row.attemptHistory ?? []),
				{
					attempt: row.executeStarts,
					phase: "Execute",
					...(now === undefined ? {} : { at: now }),
					...plan,
				},
			];
			// Branch-on-rewind (phase 145): the delta opens a cursor branch at
			// the cursor tip; the old branch stays reachable as history.
			openCursorBranch(row);
		}
	}
	return [];
}

function isBlank(value: string | undefined): boolean {
	return value === undefined || value.trim() === "";
}

/** Once Ship is recorded the loop is closed: it takes no further HTIL or audit writes. */
function isClosed(row: PhaseLoopState): boolean {
	return row.phaseOrder[row.phaseOrder.length - 1] === "Ship";
}

/** Terminal lifecycles accept no further ledger writes: a completed, cleaned-up, or failed loop is closed. */
function isTerminalLifecycle(row: PhaseLoopState): boolean {
	const lifecycle = deriveLifecycle(row);
	return lifecycle === "failed" || lifecycle === "cleaned-up" || lifecycle === "completed";
}

/** A complete override has every field set. */
function overrideComplete(override: OverrideDecision): boolean {
	return ![override.decisionId, override.owner, override.decidedAt, override.reason].some(isBlank);
}
/** Strict ISO 8601 timestamp (`YYYY-MM-DDTHH:MM[:SS[.fff]](Z|±HH[:MM])`): lenient `Date.parse` forms (date-only, prose) are rejected; the parse guard still drops regex-passing impossible dates (month 13). */
const STRICT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
function isIsoTime(value: string): boolean {
	return STRICT_ISO_RE.test(value) && !Number.isNaN(Date.parse(value));
}

/** A stored copy of a decision with its own deduplicated approvals list. */
function copyDecision(decision: OverrideDecision): OverrideDecision {
	if (decision.approvals === undefined) return { ...decision };
	const seen = new Set<string>();
	const approvals: string[] = [];
	for (const approver of decision.approvals) {
		if (typeof approver !== "string") continue;
		const trimmed = approver.trim();
		if (trimmed === "" || seen.has(trimmed)) continue;
		seen.add(trimmed);
		approvals.push(trimmed);
	}
	return { ...decision, approvals };
}

/** Distinct approvals counted toward quorum and the required threshold. */
function quorumStatus(decision: OverrideDecision): {
	required: number;
	have: number;
	valid: boolean;
} {
	const required = decision.quorumRequired ?? 1;
	if (!Number.isInteger(required) || required < 1) return { required: 1, have: 0, valid: false };
	if (decision.approvals === undefined) return { required, have: 1, valid: true };
	const have = new Set(
		decision.approvals
			.filter((approver) => typeof approver === "string")
			.map((approver) => approver.trim())
			.filter((approver) => approver !== ""),
	).size;
	return { required, have, valid: true };
}

/** Whether a revocation marker is present: any one of the three withdraws the decision. */
function isRevoked(decision: OverrideDecision): boolean {
	return (
		!isBlank(decision.revokedAt) || !isBlank(decision.revokedBy) || !isBlank(decision.revokeReason)
	);
}

/**
 * Whether the decision may still close or defer at `now`. Revoked decisions never
 * are; an unparseable `expiresAt` never is; an expired one is not once `now`
 * reaches it.
 *
 * Legacy direct/preview behavior: with no caller-supplied clock (`now`
 * undefined) expiry cannot be evaluated, so a non-revoked decision with a valid
 * `expiresAt` reads as live. Mutating call sites fail closed instead: a stored
 * decision with a valid `expiresAt` and no clock is refused with
 * `override <id> requires a clock to check expiry` (see `decisionRefusals`,
 * `approveDecision`, `revokeDecision`).
 */
export function isDecisionLive(decision: OverrideDecision, now?: string): boolean {
	if (isRevoked(decision)) return false;
	if (decision.expiresAt === undefined) return true;
	if (!isIsoTime(decision.expiresAt)) return false;
	if (now === undefined) return true;
	if (!isIsoTime(now)) return false;
	return Date.parse(now) < Date.parse(decision.expiresAt);
}

/**
 * Whether the decision holds enough distinct approvals. A decision recorded
 * without `approvals` counts its owner as the one approval, so legacy decisions
 * meet the default quorum of one. An invalid `quorumRequired` never meets quorum.
 */
export function isQuorumMet(decision: OverrideDecision): boolean {
	const status = quorumStatus(decision);
	return status.valid && status.have >= status.required;
}

/**
 * Every reason a decision cannot close or defer: an invalid `expiresAt` or
 * `quorumRequired`, revocation, a missing clock for a stored decision with a
 * valid `expiresAt` (fail-closed), expiry against `now`, and a short quorum.
 * None means the decision is live and holds quorum.
 */
export function decisionRefusals(decision: OverrideDecision, now?: string): string[] {
	const id = decision.decisionId;
	const refusals: string[] = [];
	const expiryValid = decision.expiresAt === undefined || isIsoTime(decision.expiresAt);
	if (!expiryValid) refusals.push(`override ${id} has an invalid expiresAt`);
	const status = quorumStatus(decision);
	if (!status.valid) refusals.push(`override ${id} has an invalid quorumRequired`);
	if (isRevoked(decision)) {
		refusals.push(`override ${id} is revoked`);
	} else if (expiryValid && now === undefined) {
		// Fail closed: expiry cannot be evaluated without the caller's clock.
		refusals.push(`override ${id} requires a clock to check expiry`);
	} else if (expiryValid && !isDecisionLive(decision, now)) {
		refusals.push(`override ${id} is expired`);
	}
	if (status.valid && !isQuorumMet(decision)) {
		refusals.push(
			`override ${id} needs ${status.required} approvals for quorum (${status.have} recorded)`,
		);
	}
	return refusals;
}

/**
 * The authoritative decision for a close: a recorded decision with the same id
 * wins over the presented snapshot, so a revocation or expiry recorded after the
 * snapshot was taken still refuses the close.
 */
function effectiveDecision(row: PhaseLoopState, override: OverrideDecision): OverrideDecision {
	return row.overrides?.find((item) => item.decisionId === override.decisionId) ?? override;
}

/**
 * LIFE-02: the record a close is recorded against: a passing audit whose id the call cites AND that
 * was previously recorded in the loop's audit ledger (recordAudit), exactly as recorded, or a complete
 * owner override that is still live and holds its quorum. An audit that was never recorded, that was
 * re-recorded as a fail, whose presented snapshot differs from the recorded one (kind/recordedAt),
 * or whose cited evidenceRef does not match the recorded one (prove-it-works) is missing or stale
 * and never closes. A revoked, expired, quorum-short, or invalid override never closes.
 * `now` is the caller-supplied clock expiry is enforced against. Undefined when neither holds.
 */
function closeRecord(
	row: PhaseLoopState,
	input: ShipConfirmationInput,
	now?: string,
): ClosedBy | undefined {
	const { audit, auditId, override } = input;
	if (audit !== undefined && audit.result === "pass" && audit.id === auditId) {
		const stored = row.audits?.find((item) => item.id === audit.id);
		if (
			stored !== undefined &&
			stored.result === "pass" &&
			stored.kind === audit.kind &&
			stored.recordedAt === audit.recordedAt
		) {
			const state = row.phaseOrder[row.phaseOrder.length - 1] ?? "(none)";
			const evidenceRefusals = shipEvidenceRefusals(
				{ presented: audit, citedId: auditId, inputEvidenceRef: input.evidenceRef, stored },
				{ state, allowAbsentEvidenceRef: input.allowAbsentEvidenceRef },
			);
			if (evidenceRefusals.length === 0) {
				return { kind: stored.kind, recordId: stored.id, recordedAt: stored.recordedAt };
			}
		}
	}
	if (override !== undefined && overrideComplete(override)) {
		const effective = effectiveDecision(row, override);
		if (decisionRefusals(effective, now).length === 0) {
			return { kind: "override", recordId: override.decisionId, recordedAt: override.decidedAt };
		}
	}
	return undefined;
}

/**
 * The audit-ledger reasons a close with no record is refused for its
 * presented audit (at most one) -- the registry has no audit-ledger entry,
 * so the record derivation stays here. `applyShipConfirmation` composes
 * these after the registry's `ship-confirmation` "no passing audit or
 * override" and before its `quorum` reasons, in the order `closeRefusals`
 * always produced them.
 */
function closeAuditRefusals(row: PhaseLoopState, input: ShipConfirmationInput): RefusalInput[] {
	const { audit, auditId } = input;
	const refusals: RefusalInput[] = [];
	if (audit !== undefined && audit.id !== auditId) {
		refusals.push(`audit ${audit.id} does not match cited ${auditId ?? "(none)"}`);
	} else if (audit !== undefined && audit.result !== "pass") {
		refusals.push(`audit ${audit.id} did not pass`);
	} else if (audit !== undefined) {
		const stored = row.audits?.find((item) => item.id === audit.id);
		if (stored === undefined) {
			refusals.push(`audit ${audit.id} is not recorded`);
		} else if (stored.result !== "pass") {
			refusals.push(`audit ${audit.id} did not pass`);
		} else if (stored.kind !== audit.kind || stored.recordedAt !== audit.recordedAt) {
			refusals.push(`audit ${audit.id} is stale; it does not match the recorded audit`);
		} else {
			const state = row.phaseOrder[row.phaseOrder.length - 1] ?? "(none)";
			refusals.push(
				...shipEvidenceRefusals(
					{ presented: audit, citedId: auditId, inputEvidenceRef: input.evidenceRef, stored },
					{ state, allowAbsentEvidenceRef: input.allowAbsentEvidenceRef },
				),
			);
		}
	}
	return refusals;
}

/**
 * Appends every `quorum` reason for one effective decision, in
 * `decisionRefusals` order, collecting each evaluation into `outcomes`.
 * The `reported` set makes repeated evaluation walk the reasons without
 * repeating one, exactly as the close path always named them.
 */
function pushQuorumReasons(
	refusals: RefusalInput[],
	decision: OverrideDecision,
	now: string | undefined,
	outcomes: PreconditionOutcomeMap | undefined,
): void {
	const reported = new Set<string>();
	for (;;) {
		const outcome = evaluatePrecondition({ inputSource: "override", decision, now, reported });
		collectPreconditionOutcome(outcomes, "quorum", outcome);
		if (outcome.ok) return;
		refusals.push(outcome.reason);
		reported.add(outcome.reason);
	}
}

/**
 * Checks every gate of the close and collects each failing reason. The confirmation is applied
 * to row in place only when none fails. Returns the reasons; none means it was applied.
 * `now` is the caller-supplied clock override expiry is enforced against.
 */
function applyShipConfirmation(
	runtimeId: string,
	row: PhaseLoopState,
	input: ShipConfirmationInput,
	isConnected: RuntimeConnectedCheck,
	now?: string,
	guard?: WorkbookGuardInput,
	outcomes?: PreconditionOutcomeMap,
	trainProof?: TrainProof,
): readonly RefusalInput[] {
	const refusals: RefusalInput[] = [];
	// Ship-confirmation shape gates (registry, E5), in the order this
	// function always named them; each check names its own reason.
	for (const ctx of [
		{ inputSource: "ship", check: "after-verify", afterVerify: input.afterVerify } as const,
		{
			inputSource: "ship",
			check: "verify-last",
			verifyIsLast: row.phaseOrder[row.phaseOrder.length - 1] === "Verify",
		} as const,
		{
			inputSource: "ship",
			check: "runtime-connected",
			runtimeConnected: isConnected(runtimeId),
		} as const,
	]) {
		const outcome = evaluatePrecondition(ctx);
		collectPreconditionOutcome(outcomes, "ship-confirmation", outcome);
		if (!outcome.ok) refusals.push(outcome.reason);
	}
	const closedBy = closeRecord(row, input, now);
	if (closedBy === undefined) {
		// No close record (registry `ship-confirmation` "close-record" names
		// it), then the audit-ledger reasons, then the override's
		// completeness and `quorum` reasons -- the order `closeRefusals`
		// always produced.
		const noRecord = evaluatePrecondition({
			inputSource: "ship",
			check: "close-record",
			closedByPresent: false,
		});
		collectPreconditionOutcome(outcomes, "ship-confirmation", noRecord);
		if (!noRecord.ok) refusals.push(noRecord.reason);
		refusals.push(...closeAuditRefusals(row, input));
		if (input.override !== undefined) {
			if (!overrideComplete(input.override))
				refusals.push("override is missing an owner decision field");
			else pushQuorumReasons(refusals, effectiveDecision(row, input.override), now, outcomes);
		}
	}
	// Declared workbook guard (E4): Verify -> Ship requires every step
	// check-passed with evidence attached. The guard is a registry
	// declaration (E5); the step-store read stays a pure input.
	if (guard !== undefined) {
		const workbookOutcome = evaluatePrecondition({
			inputSource: "workbook",
			workbookDigest: guard.workbook.digest,
			incompleteStepIds: incompleteWorkbookStepIds(guard),
		});
		collectPreconditionOutcome(outcomes, "workbook-complete", workbookOutcome);
		if (!workbookOutcome.ok) refusals.push(workbookOutcome.reason);
	}
	// Train proof (UT-8): a presented ship proof in the train format is
	// assessed purely (train-proof.ts) and routed through the registry's
	// `train-proof` declaration. Engages only when a proof is presented, so
	// proof-free closes behave exactly as before. A close by a recorded
	// override decision is the HTIL override that records why a failed
	// verification shipped anyway; a malformed proof never closes.
	if (trainProof !== undefined) {
		const assessment = assessTrainProof(trainProof);
		const overridden = closedBy?.kind === "override";
		for (const ctx of [
			{
				inputSource: "train",
				check: "closeout-hash",
				closeoutHashValid: assessment.closeoutHashValid,
			} as const,
			{
				inputSource: "train",
				check: "inclusion",
				inclusion: assessment.inclusion,
				inclusionReason: assessment.inclusionReason,
				overridden,
			} as const,
			{
				inputSource: "train",
				check: "joint-verdict",
				jointVerdictFailed: assessment.jointVerdictFailed,
				jointRoot: trainProof.citation?.jointRoot ?? "",
				verdictAt: trainProof.citation?.verdict?.at ?? "",
				overridden,
			} as const,
		]) {
			const outcome = evaluatePrecondition(ctx);
			collectPreconditionOutcome(outcomes, "train-proof", outcome);
			if (!outcome.ok) refusals.push(outcome.reason);
		}
	}
	for (const item of row.humanItems) {
		if (item.state === "open") {
			const outcome = evaluatePrecondition({
				inputSource: "ship",
				check: "open-htil",
				htilId: item.id,
			});
			collectPreconditionOutcome(outcomes, "ship-confirmation", outcome);
			if (!outcome.ok) refusals.push(outcome.reason);
		}
	}
	if (closedBy === undefined || refusals.length > 0) return refusals;
	row.phaseOrder.push("Ship");
	row.shipStarts = 1;
	row.operatorConfirmations += 1;
	row.closedBy = closedBy;
	if (closedBy.kind === "override" && input.override !== undefined) {
		// A recorded decision with the same id is authoritative and already kept; only a
		// first-seen decision is appended, with its own approvals list.
		if (!row.overrides?.some((item) => item.decisionId === input.override?.decisionId)) {
			row.overrides = [...(row.overrides ?? []), copyDecision(input.override)];
		}
	}
	return [];
}

/**
 * Runs one gated transition. `apply` checks every gate, returns the reason for each failing one,
 * and changes the row only when there are none. With no store, the in-memory row is used. With a
 * store, the row is loaded from it and a recorded transition is saved, as one commit, before this
 * returns. The saved record carries no checkpoint, so an accepted transition clears one. A refused
 * transition without `recordRefusals` calls no save. A quarantined record throws
 * PhaseLoopCorruptError before any gate runs, so nothing is written.
 */
function transition(
	runtimeId: string,
	store: PhaseLoopStore | undefined,
	apply: (row: PhaseLoopState) => readonly RefusalInput[],
	log?: {
		event: string;
		at?: string;
		recordRefusals?: boolean;
		source?: TransitionSource;
		traceId?: string;
		graph?: GraphTransitionOptions;
		correlationId?: string;
		fsmGate?: FsmGateSpec;
		strict?: boolean;
		/**
		 * Registry evaluations collected for this transition (schema v3).
		 * Merged into the row's `preconditionOutcomes` only when the
		 * transition commits, so a refused-and-unrecorded attempt leaves the
		 * persisted state byte-identical.
		 */
		preconditionOutcomes?: PreconditionOutcomeMap;
		/** Workbook digest bound by this transition's guard, when it carries one (schema v3). Stamped first-write-wins on accepted transitions only. */
		workbookRef?: string;
		/** Graph node the accepted transition ran for (phase 145): stamped onto the transition's cursor checkpoint. Absent keeps the cursor's node. */
		cursorNodeId?: string;
		/**
		 * Post-acceptance step (side effects live here, never in `apply` or the
		 * FSM gate): runs once the row was accepted and the FSM gate passed,
		 * alongside the graph joint-commit. The workbook loop-back uses it to
		 * re-open failed steps in the declared step-state store.
		 */
		onAccepted?: (row: PhaseLoopState) => void;
	},
): GateOutcome {
	const run = (row: PhaseLoopState): { outcome: GateOutcome; recorded: boolean } => {
		// A CAS retry re-runs this transition on a fresh row: clear the
		// collected outcomes so a retry only commits its own evaluations.
		const collected = log?.preconditionOutcomes;
		if (collected !== undefined) {
			for (const name of Object.keys(collected)) delete collected[name];
		}
		const from = deriveLifecycle(row);
		// Wave C strict gate, evaluated on the pre-transition row. It is checked
		// record-first (`strict: false`): existing gate refusals keep their exact
		// outcome, and the FSM gate only converts a would-be acceptance into a
		// refusal (or, for strict callers, into an `InvalidTransitionError`).
		const gate = log?.fsmGate;
		const gateState = gate?.state(row);
		const gateEvent =
			gate === undefined
				? undefined
				: typeof gate.event === "function"
					? gate.event(row)
					: gate.event;
		const trimmedTraceId = log?.traceId?.trim();
		const gateOutcome =
			gate !== undefined && gateState !== undefined
				? gateFsmTransition(row, gateState, gateEvent as FsmEvent, { strict: false })
				: undefined;
		const gateRefused = gateOutcome !== undefined && !gateOutcome.accepted;
		const beforeGate = gateRefused ? snapshot(row) : undefined;
		let { refusals, refusalCodes } = normalizeRefusals(apply(row));
		let accepted = refusals.length === 0;
		if (
			!accepted &&
			gateRefused &&
			log?.strict === true &&
			gate !== undefined &&
			gateState !== undefined
		) {
			// Strict callers get the throw instead of the refusal outcome.
			gateFsmTransition(row, gateState, gateEvent as FsmEvent, { strict: true });
		}
		// Registry outcomes (schema v3) join the row only when the transition
		// commits; the map itself is deterministic, so a commit always writes
		// the same outcomes for the same evaluations.
		const commitOutcomes = (row: PhaseLoopState): void => {
			const collected = log?.preconditionOutcomes;
			if (collected === undefined || Object.keys(collected).length === 0) return;
			const merged: PreconditionOutcomeMap = { ...(row.preconditionOutcomes ?? {}) };
			for (const [name, outcome] of Object.entries(collected)) merged[name] = { ...outcome };
			row.preconditionOutcomes = merged;
		};
		if (accepted && gateRefused && gateOutcome !== undefined) {
			if (beforeGate !== undefined) restoreRowInPlace(row, beforeGate);
			if (log?.strict === true && gate !== undefined && gateState !== undefined) {
				gateFsmTransition(row, gateState, gateEvent as FsmEvent, { strict: true });
			}
			refusals = [...gateOutcome.refusals];
			refusalCodes = [...gateOutcome.refusalCodes];
			accepted = false;
			// Record exactly one refused attempt (when timestamped, as every
			// recorded attempt is), even without `recordRefusals`: this attempt
			// would otherwise have been recorded as accepted. Mutates nothing else.
			const gateAt = log?.at;
			if (gateAt !== undefined) {
				appendTransition(row, {
					at: gateAt,
					from,
					event: log?.event ?? "transition",
					to: deriveLifecycle(row),
					accepted: false,
					refusals: [...refusals],
					...(log?.source === undefined ? {} : { source: log.source }),
					...(trimmedTraceId === undefined || trimmedTraceId === ""
						? {}
						: { traceId: trimmedTraceId }),
					refusalCodes: [...refusalCodes],
				});
				commitOutcomes(row);
			}
			return {
				outcome: { accepted: false, state: snapshot(row), refusals, refusalCodes },
				recorded: gateAt !== undefined,
			};
		}
		const at = log?.at;
		// Accepted transitions always record when timestamped; refused ones only on opt-in.
		const recorded = at !== undefined && (accepted || log?.recordRefusals === true);
		if (recorded && at !== undefined) {
			appendTransition(row, {
				at,
				from,
				event: log?.event ?? "transition",
				to: deriveLifecycle(row),
				accepted,
				refusals: [...refusals],
				...(log?.source === undefined ? {} : { source: log.source }),
				...(trimmedTraceId === undefined || trimmedTraceId === ""
					? {}
					: { traceId: trimmedTraceId }),
				refusalCodes: [...refusalCodes],
			});
		}
		// Persisted outcomes ride the commit: only a transition that saves may
		// extend the row, so an unrecorded refusal writes nothing.
		if (accepted || recorded) commitOutcomes(row);
		if (accepted) {
			row.schemaVersion = FSM_SCHEMA_VERSION;
			// First-write-wins: the loop's graph-level id, stamped once by the first
			// accepted transition that carries one; later ids never overwrite it.
			if (
				row.correlationId === undefined &&
				log?.correlationId !== undefined &&
				log.correlationId.trim() !== ""
			) {
				row.correlationId = log.correlationId.trim();
			}
			// First-write-wins, like the graph id: the workbook digest handle
			// the first guard-bound accepted transition declared.
			if (
				row.workbookRef === undefined &&
				log?.workbookRef !== undefined &&
				log.workbookRef.trim() !== ""
			) {
				row.workbookRef = log.workbookRef.trim();
			}
			// Joint-commit rule: the pointer is persisted only when the graph store
			// accepts it too. Skew (false or throw) omits the pointer; the loop commits alone.
			// Explicit `opts.graph` wins; else the runtime's ambient context supplies
			// the default here - the single choke point, so call sites stay untouched.
			const graph = resolveGraph(runtimeId, log?.graph);
			if (graph !== undefined) {
				row.graphId = graph.graphId;
				const transitions = row.transitions;
				const last = transitions?.[transitions.length - 1];
				if (at !== undefined && last !== undefined && last.accepted) {
					const pointer: GraphStatePtr = {
						graphId: graph.graphId,
						loopSeq: row.transitionSeq ?? 0,
						at,
						...(graph.graphDigest === undefined ? {} : { graphDigest: graph.graphDigest }),
					};
					let committed = false;
					try {
						committed = graph.commit(pointer);
					} catch {
						committed = false;
					}
					if (committed) last.graphPtr = pointer;
				}
			}
			// Post-acceptance side effects (workbook step re-open) run here, after
			// the FSM gate passed - never inside `apply` or the gate itself.
			log?.onAccepted?.(row);
			// One cursor checkpoint per accepted transition (phase 145), after
			// the step-store writes so its sequence follows theirs.
			recordCursorCheckpoint(row, log?.cursorNodeId);
		}
		return { outcome: { accepted, state: snapshot(row), refusals, refusalCodes }, recorded };
	};
	if (!store) {
		return run(rowFor(runtimeId)).outcome;
	}
	// Continuum adapter (Wave 3 strangler seam): snapshot the record before
	// the commit so an accepted commit can be diffed and mirrored. Entirely
	// no-op unless CONTINUUM_ADAPTER enables the adapter; mirror failures
	// never throw into the loop (they land in the adapter outbox).
	const mirror = continuumEnabled();
	let beforeState: PhaseLoopState | undefined;
	if (mirror) {
		initContinuumAdapter();
		try {
			const prior = store.load(runtimeId);
			beforeState = prior.status === "found" ? snapshot(prior.record) : emptyState(runtimeId);
		} catch {
			beforeState = undefined;
		}
	}
	const outcome = commitStoreMutation(runtimeId, store, log?.event ?? "transition", (row) => {
		const result = run(row);
		return { value: result.outcome, shouldCommit: result.outcome.accepted || result.recorded };
	});
	if (mirror && outcome.accepted && beforeState !== undefined) {
		try {
			const after = store.load(runtimeId);
			if (after.status === "found") {
				mirrorRecordDiff(
					runtimeId,
					beforeState,
					snapshot(after.record),
					log?.event ?? "transition",
				);
			}
		} catch {
			// Mirroring is dual-write only; the loop's own commit already landed.
		}
	}
	return outcome;
}

/**
 * Attempt one phase. Order only grows as Discuss, Plan, Execute, Verify.
 * A refused attempt leaves state unchanged; the outcome names each refusal reason
 * and carries the current snapshot.
 * Refused when the runtime is not connected, the phase is not next in order,
 * Execute's gates are unmet, an open budget HTIL entry blocks the node's Execute
 * (`BUDGET_BLOCKED`), an Execute attempt names no verification command - absent
 * or blank (sequence-verifiable-units) - or a Verify attempt cites no test run -
 * absent or blank (test-behaviour-not-implementation). Execute needs one complete
 * uplift and zero unanswered blocking clarifications. Ship never starts here; only confirmShip starts it.
 * With a store, state is read from it and an accepted attempt is committed to it before
 * return. Without one, the in-memory row is used. A quarantined record throws
 * PhaseLoopCorruptError.
 * An accepted attempt also records runtimeId as the loop's runtimeSessionId, the marker the close's connection
 * check reads. A refused attempt writes no marker.
 */
export function attemptPhase(
	runtimeId: string,
	input: PhaseAttemptInput,
	isConnected: RuntimeConnectedCheck,
	store?: PhaseLoopStore,
	opts?: TransitionOptions,
): GateOutcome {
	const guard = opts?.workbookGuard;
	const outcomes: PreconditionOutcomeMap = {};
	return transition(
		runtimeId,
		store,
		(row) => applyAttempt(runtimeId, row, input, isConnected, guard, opts?.at, outcomes),
		{
			event: `attempt(${input.phase})`,
			at: opts?.at,
			recordRefusals: opts?.recordRefusals,
			source: opts?.source,
			traceId: opts?.traceId,
			graph: opts?.graph,
			correlationId: opts?.correlationId,
			preconditionOutcomes: outcomes,
			workbookRef: guard?.workbook.digest,
			cursorNodeId: input.nodeId,
			fsmGate:
				input.phase === "Ship"
					? undefined
					: {
							// Loop-back gates as `verify_fail` from VERIFYING; first
							// attempts gate on the usual node-start event.
							event: (row) =>
								input.phase === "Execute" && row.phaseOrder[row.phaseOrder.length - 1] === "Verify"
									? ("verify_fail" as FsmEvent)
									: (fsmEventForAttemptPhase(input.phase) as FsmEvent),
							state: (row) => fsmStateForPhaseRow(row),
						},
			strict: opts?.strict,
			onAccepted:
				guard === undefined || input.phase !== "Execute"
					? undefined
					: (row) => reopenFailedSteps(guard, row),
		},
	);
}

/**
 * Record the one operator confirmation, which closes the phase. Ship starts only when that
 * confirmation follows a recorded Verify (the current phase) on a connected runtime, cites by id an
 * audit that was previously recorded in the loop's ledger and still passes exactly as recorded
 * (a missing, re-recorded-fail, or snapshot-mismatched audit is refused as missing/stale), or
 * carries a complete owner override that is still live and holds its quorum (a revoked,
 * expired, quorum-short, or invalid override is refused with its reason; pass the clock as
 * `opts.at` to enforce expiry) (LIFE-02), and leaves no HTIL entry open (LIFE-05). A train
 * proof presented in `opts.trainProof` (UT-8) must verify: a failed inclusion or joint
 * verdict refuses unless the close is by that override, and a closeout hash that does not
 * recompute from its record never closes. An
 * accepted close records that audit or override in `closedBy` in the same save. An accepted
 * override is also kept in `overrides` with its reason, unless a decision with the same id
 * was already recorded. A refused
 * confirmation names each reason in `refusals`. A second confirmation after Ship is refused.
 * With a store, state is read from it and an accepted confirmation is committed before return.
 * A quarantined record throws PhaseLoopCorruptError.
 */
export function confirmShip(
	runtimeId: string,
	input: ShipConfirmationInput,
	isConnected: RuntimeConnectedCheck,
	store?: PhaseLoopStore,
	opts?: TransitionOptions,
): ShipConfirmation {
	const outcomes: PreconditionOutcomeMap = {};
	const outcome = transition(
		runtimeId,
		store,
		(row) =>
			applyShipConfirmation(
				runtimeId,
				row,
				input,
				isConnected,
				opts?.at,
				opts?.workbookGuard,
				outcomes,
				opts?.trainProof,
			),
		{
			event: "confirmShip",
			at: opts?.at,
			recordRefusals: opts?.recordRefusals,
			source: opts?.source,
			traceId: opts?.traceId,
			graph: opts?.graph,
			correlationId: opts?.correlationId,
			preconditionOutcomes: outcomes,
			workbookRef: opts?.workbookGuard?.workbook.digest,
			fsmGate: { event: "verify_pass", state: (row) => fsmStateForPhaseRow(row) },
			strict: opts?.strict,
		},
	);
	// Continuum adapter: an accepted close lands the ship node (receipt
	// seeded from the closing audit). No-op unless the adapter is enabled.
	if (outcome.accepted && store !== undefined && continuumEnabled()) {
		mirrorShipClose(runtimeId, input.audit, outcome.state.closedBy);
	}
	return outcome;
}

/** Options for `open`. `afterShip` is set only by the merge gate's reconcile, which records a verification entry on a Ship-closed loop (LIFE-05). `severity` drives the SLA deadline; it defaults to `normal`. */
export interface OpenHtilOptions {
	afterShip?: boolean;
	severity?: HtilSeverity;
	/**
	 * Workbook and step whose manual check raises this entry (E4): the step
	 * must exist in the workbook with a `manual` check. The entry carries the
	 * context, so the human answer (the done-resolution `evidenceId`) lands
	 * on the step's record.
	 */
	workbookStep?: { workbook: Workbook; stepId: string };
}

/** SLA hours per severity (P4). */
const HTIL_SLA_HOURS: Record<HtilSeverity, number> = { critical: 4, high: 24, normal: 72 };

/**
 * Record an open HTIL entry (LIFE-05). The entry starts in state open and blocks close until it
 * is resolved. A missing id or owner, or a duplicate id, is refused. Once Ship is recorded an entry is refused
 * unless `options.afterShip` is set. When `opts.at` is present it is recorded as `createdAt` and
 * `dueAt` is `createdAt` plus the severity SLA (critical 4h, high 24h, normal 72h).
 */
export function open(
	runtimeId: string,
	entry: Pick<HtilEntry, "id" | "owner">,
	store?: PhaseLoopStore,
	options: OpenHtilOptions = {},
	opts?: TransitionOptions,
): GateOutcome {
	// Ids and owners are trimmed on write; blanks still refuse below.
	const id = entry.id.trim();
	const owner = entry.owner.trim();
	const outcomes: PreconditionOutcomeMap = {};
	return transition(
		runtimeId,
		store,
		(row) => {
			// HTIL gates (registry `htil-sla`, E5), in the order this function
			// always checked them; the closed-loop check is the early refusal.
			const closedOutcome = evaluatePrecondition({
				inputSource: "htil",
				check: "closed-loop",
				closed: isClosed(row) && options.afterShip !== true,
				id,
			});
			collectPreconditionOutcome(outcomes, "htil-sla", closedOutcome);
			if (!closedOutcome.ok) return [closedOutcome.reason];
			const refusals: string[] = [];
			for (const ctx of [
				{ inputSource: "htil", check: "needs-id", id: entry.id } as const,
				{ inputSource: "htil", check: "needs-owner", id, owner: entry.owner } as const,
				{
					inputSource: "htil",
					check: "duplicate",
					id,
					exists: row.humanItems.some((item) => item.id === id),
				} as const,
			]) {
				const outcome = evaluatePrecondition(ctx);
				collectPreconditionOutcome(outcomes, "htil-sla", outcome);
				if (!outcome.ok) refusals.push(outcome.reason);
			}
			// Declared manual-gate step (E4): the step must exist with a manual
			// check, otherwise the declared context is refused. The workbook
			// step read stays a pure input.
			const stepContext: Pick<HtilEntry, "stepContext"> =
				options.workbookStep === undefined
					? {}
					: (() => {
							const { workbook, stepId } = options.workbookStep;
							const step = workbook.steps.find((candidate) => candidate.id === stepId);
							const stepOutcome = evaluatePrecondition({
								inputSource: "htil",
								check: "step",
								stepId,
								workbookDigest: workbook.digest,
								stepFound: step !== undefined,
								isManual: step?.check.kind === "manual",
							});
							collectPreconditionOutcome(outcomes, "htil-sla", stepOutcome);
							if (!stepOutcome.ok) {
								refusals.push(stepOutcome.reason);
								return {};
							}
							if (step === undefined) return {};
							return {
								stepContext: {
									workbookDigest: workbook.digest,
									workbookId: workbook.id,
									stepId,
									artifact: step.evidenceSlot.artifact,
									digestField: step.evidenceSlot.digestField,
								},
							};
						})();
			if (refusals.length > 0) return refusals;
			// Ship-closed here only through the reconcile (afterShip), so this origin marks exactly those entries.
			const origin: Pick<HtilEntry, "afterShip"> = isClosed(row) ? { afterShip: true } : {};
			const severity: HtilSeverity = options.severity ?? "normal";
			const createdAt = opts?.at;
			const createdMs = createdAt === undefined ? Number.NaN : Date.parse(createdAt);
			const timing: Pick<HtilEntry, "createdAt" | "dueAt"> =
				createdAt !== undefined && Number.isFinite(createdMs)
					? {
							createdAt,
							dueAt: new Date(createdMs + HTIL_SLA_HOURS[severity] * 60 * 60 * 1_000).toISOString(),
						}
					: {};
			row.humanItems.push({
				id,
				owner,
				state: "open",
				severity,
				...timing,
				...origin,
				...stepContext,
			});
			return [];
		},
		{
			event: `open(HTIL ${id})`,
			at: opts?.at,
			recordRefusals: opts?.recordRefusals,
			source: opts?.source,
			traceId: opts?.traceId,
			graph: opts?.graph,
			correlationId: opts?.correlationId,
			preconditionOutcomes: outcomes,
			fsmGate: {
				event: "blocker_raised",
				state: (row) => {
					// `afterShip` reconcile entries legitimately open on a
					// MERGED loop; leave them ungated. Every other
					// progression state (IDLE/PLANNING/READY included) has a
					// legal `blocker_raised` self-loop, so gate on it.
					if (options.afterShip === true) return undefined;
					return fsmStateForPhaseRow(row);
				},
			},
			strict: opts?.strict,
		},
	);
}

/**
 * The refusal a budget entry's declared exit earns, or undefined when the
 * exit is in order (UT-9). An extension must name a limit and, when the
 * runtime's ledger is in process, must raise the budget the ledger holds.
 * A scope-cut must cite a decision recorded on the loop, held to the same
 * liveness discipline a deferral is (not revoked, not expired, quorum met).
 */
function budgetExitRefusal(
	row: PhaseLoopState,
	entry: HtilEntry,
	exit: BudgetExit | undefined,
	runtimeId: string,
	at?: string,
): string | undefined {
	if (exit === undefined)
		return `budget entry ${entry.id} needs a declared budget exit: HTIL-approved extension or scope-cut`;
	const nodeId = entry.id.slice("budget:".length);
	if (exit.kind === "extension") {
		if (exit.tokenLimit === undefined && exit.costLimitUsd === undefined)
			return `budget extension for ${entry.id} names no raised limit`;
		if (
			(exit.tokenLimit !== undefined && !(exit.tokenLimit > 0)) ||
			(exit.costLimitUsd !== undefined && !(exit.costLimitUsd > 0))
		)
			return `budget extension for ${entry.id} names an invalid limit`;
		const ledger = budgetLedgers.get(runtimeId);
		if (ledger !== undefined) {
			const current = ledger.getBudget(runtimeId, nodeId);
			const raises =
				(exit.tokenLimit !== undefined && exit.tokenLimit > current.tokenLimit) ||
				(exit.costLimitUsd !== undefined && exit.costLimitUsd > current.costLimitUsd);
			if (!raises)
				return `budget extension for ${entry.id} does not raise the node's budget (tokenLimit ${current.tokenLimit}, costLimitUsd ${current.costLimitUsd})`;
		}
		return undefined;
	}
	const storedOverride = (row.overrides ?? []).find((item) => item.decisionId === exit.decisionId);
	if (storedOverride !== undefined) {
		if (isRevoked(storedOverride))
			return `budget scope-cut entry ${entry.id} cites revoked override ${exit.decisionId}`;
		if (!isDecisionLive(storedOverride, at))
			return `budget scope-cut entry ${entry.id} cites expired override ${exit.decisionId}`;
		if (!isQuorumMet(storedOverride)) {
			const status = quorumStatus(storedOverride);
			return `budget scope-cut entry ${entry.id} cites override ${exit.decisionId} without quorum (${status.have}/${status.required} approvals)`;
		}
		return undefined;
	}
	const recorded =
		(row.audits ?? []).some((audit) => audit.id === exit.decisionId) ||
		row.closedBy?.recordId === exit.decisionId;
	return recorded
		? undefined
		: `budget scope-cut entry ${entry.id} needs recorded decision ${exit.decisionId}`;
}

/**
 * Resolve an open HTIL entry (LIFE-05). `done` needs the evidence it was resolved by, plus a
 * nonblank `resolvedBy` and `resolvedAt`; `deferred` needs the recorded owner decision that
 * defers it (an audit id or an override decisionId recorded on the loop). A missing record is
 * refused and the entry stays open. Refused once Ship is recorded, unless the entry was opened
 * on the Ship-closed loop by the merge gate's reconcile (`afterShip`).
 *
 * Budget entries (`budget:<nodeId>`, UT-9) resolve only by a declared exit:
 * `deferred` is refused, `done` must carry a `budgetExit` (an HTIL-approved
 * extension or a scope-cut) that {@link budgetExitRefusal} accepts, and an
 * accepted extension is applied to the runtime's budget ledger.
 */
export function resolve(
	runtimeId: string,
	entryId: string,
	resolution: HtilResolution,
	store?: PhaseLoopStore,
	opts?: TransitionOptions,
): GateOutcome {
	return transition(
		runtimeId,
		store,
		(row) => {
			const entry = row.humanItems.find((item) => item.id === entryId);
			if (isClosed(row) && entry?.afterShip !== true)
				return [`loop is closed by Ship; HTIL entry ${entryId} is not resolved`];
			if (entry === undefined) return [`HTIL entry ${entryId} does not exist`];
			if (entry.state !== "open") return [`HTIL entry ${entryId} is already ${entry.state}`];
			const isBudgetEntry = entry.id.startsWith("budget:");
			if (resolution.state === "done") {
				if (isBlank(resolution.evidenceId)) return [`done HTIL entry ${entryId} needs evidenceId`];
				if (isBlank(resolution.resolvedBy)) {
					return [`done HTIL entry ${entryId} needs resolvedBy`];
				}
				if (isBlank(resolution.resolvedAt)) {
					return [`done HTIL entry ${entryId} needs resolvedAt`];
				}
				if (isBudgetEntry) {
					const exitRefusal = budgetExitRefusal(
						row,
						entry,
						resolution.budgetExit,
						runtimeId,
						opts?.at,
					);
					if (exitRefusal !== undefined) return [exitRefusal];
				} else if (resolution.budgetExit !== undefined) {
					return [
						`budget exit is only for budget entries; HTIL entry ${entryId} is not a budget entry`,
					];
				}
				entry.state = "done";
				entry.evidenceId = resolution.evidenceId;
				entry.resolvedBy = resolution.resolvedBy;
				entry.resolvedAt = resolution.resolvedAt;
				if (isBudgetEntry && resolution.budgetExit !== undefined) {
					entry.budgetExit = { ...resolution.budgetExit };
					if (resolution.budgetExit.kind === "extension") {
						const patch: Partial<NodeBudget> = {};
						if (resolution.budgetExit.tokenLimit !== undefined)
							patch.tokenLimit = resolution.budgetExit.tokenLimit;
						if (resolution.budgetExit.costLimitUsd !== undefined)
							patch.costLimitUsd = resolution.budgetExit.costLimitUsd;
						budgetLedgers
							.get(runtimeId)
							?.extendBudget(runtimeId, entry.id.slice("budget:".length), patch);
					}
				}
				return [];
			}
			if (isBudgetEntry)
				return [
					`budget entry ${entryId} does not defer; it leaves only by HTIL-approved extension or scope-cut`,
				];
			if (isBlank(resolution.decisionId))
				return [`deferred HTIL entry ${entryId} needs decisionId`];
			const storedOverride = (row.overrides ?? []).find(
				(item) => item.decisionId === resolution.decisionId,
			);
			if (storedOverride !== undefined) {
				// A recorded override defers only while it is live and holds its quorum; the
				// caller-supplied `at` is the clock expiry is enforced against.
				if (isRevoked(storedOverride))
					return [`deferred HTIL entry ${entryId} cites revoked override ${resolution.decisionId}`];
				if (!isDecisionLive(storedOverride, opts?.at))
					return [`deferred HTIL entry ${entryId} cites expired override ${resolution.decisionId}`];
				const status = quorumStatus(storedOverride);
				if (!isQuorumMet(storedOverride))
					return [
						`deferred HTIL entry ${entryId} cites override ${resolution.decisionId} without quorum (${status.have}/${status.required} approvals)`,
					];
				entry.state = "deferred";
				entry.decisionId = resolution.decisionId;
				return [];
			}
			const recorded =
				(row.audits ?? []).some((audit) => audit.id === resolution.decisionId) ||
				row.closedBy?.recordId === resolution.decisionId;
			if (!recorded)
				return [`deferred HTIL entry ${entryId} needs recorded decision ${resolution.decisionId}`];
			entry.state = "deferred";
			entry.decisionId = resolution.decisionId;
			return [];
		},
		{
			event: `resolve(HTIL ${entryId})`,
			at: opts?.at,
			recordRefusals: opts?.recordRefusals,
			source: opts?.source,
			traceId: opts?.traceId,
			graph: opts?.graph,
			correlationId: opts?.correlationId,
			fsmGate: {
				event: "hitl_resolved",
				state: (row) => {
					// Entries opened on a Ship-closed loop (`afterShip`, merge-gate
					// reconcile) resolve after MERGED by design, so they stay ungated.
					const entry = row.humanItems.find((item) => item.id === entryId);
					if (entry?.afterShip === true) return undefined;
					return fsmStateForLifecycle(row, deriveLifecycle(row));
				},
			},
			strict: opts?.strict,
		},
	);
}

/**
 * Escalate an open HTIL entry to a new owner (P4). Refused when the loop is closed by Ship,
 * the entry does not exist, the entry is not open, the target owner is blank, or the target
 * owner is the entry's current owner. An accepted escalation increments `escalationCount`,
 * sets `escalatedTo` and the owner to the target, and records `escalate(HTIL <entryId>)`.
 */
export function escalateHtilEntry(
	runtimeId: string,
	entryId: string,
	targetOwner: string,
	store?: PhaseLoopStore,
	opts?: TransitionOptions,
): GateOutcome {
	return transition(
		runtimeId,
		store,
		(row) => {
			const entry = row.humanItems.find((item) => item.id === entryId);
			if (isClosed(row) && entry?.afterShip !== true)
				return [`loop is closed by Ship; HTIL entry ${entryId} is not escalated`];
			if (entry === undefined) return [`HTIL entry ${entryId} does not exist`];
			if (entry.state !== "open") return [`HTIL entry ${entryId} is already ${entry.state}`];
			if (isBlank(targetOwner)) return [`HTIL entry ${entryId} needs a target owner`];
			if (targetOwner === entry.owner)
				return [`HTIL entry ${entryId} target owner is the same as its current owner`];
			entry.escalationCount = (entry.escalationCount ?? 0) + 1;
			entry.escalatedTo = targetOwner;
			entry.owner = targetOwner;
			return [];
		},
		{
			event: `escalate(HTIL ${entryId})`,
			at: opts?.at,
			recordRefusals: opts?.recordRefusals,
			source: opts?.source,
			traceId: opts?.traceId,
			graph: opts?.graph,
			correlationId: opts?.correlationId,
			fsmGate: {
				event: "hitl_resolved",
				state: (row) => {
					const entry = row.humanItems.find((item) => item.id === entryId);
					if (entry?.afterShip === true) return undefined;
					if (isClosed(row) || row.cleanedUpAt !== undefined) return "MERGED";
					// An open entry is the loop's BLOCKED state; no entry / a
					// resolved entry is refused by the checks above ungated.
					return entry?.state === "open" ? "BLOCKED" : undefined;
				},
			},
			strict: opts?.strict,
		},
	);
}

/**
 * LIFE-02: records one audit or validation result, so a later close can cite it by id. A record with the same id is
 * replaced, so the latest result for an id is the one a close reads. A blank id is refused, and so is any audit once Ship is recorded. Ids are trimmed on write; terminal loops refuse (lifecycle guard).
 */
export function recordAudit(
	runtimeId: string,
	audit: AuditRecord,
	store?: PhaseLoopStore,
	opts?: TransitionOptions,
): GateOutcome {
	// Ids are trimmed on write; blanks still refuse below.
	const id = audit.id.trim();
	return transition(
		runtimeId,
		store,
		(row) => {
			if (isClosed(row)) return [`loop is closed by Ship; audit ${id} is not recorded`];
			if (isTerminalLifecycle(row))
				return [`loop is ${deriveLifecycle(row)}; audit ${id} is not recorded`];
			if (isBlank(audit.id)) return ["audit record needs an id"];
			row.audits = [...(row.audits ?? []).filter((item) => item.id !== id), { ...audit, id }];
			return [];
		},
		{
			// Conditionally gated on `audit_recorded`: a ledger write legal
			// from EXECUTING/VERIFYING. Gated only in those states plus the
			// terminal MERGED (which FSM-refuses; `strict` throws, and
			// non-strict keeps the closed-loop refusal above first, since
			// `apply` refuses before the gate converts anything).
			// Pre-Execute audits have no legal `audit_recorded` source
			// state and stay ungated, as `open` does before Execute.
			event: `recordAudit(${id})`,
			at: opts?.at,
			recordRefusals: opts?.recordRefusals,
			source: opts?.source,
			traceId: opts?.traceId,
			graph: opts?.graph,
			correlationId: opts?.correlationId,
			fsmGate: {
				event: "audit_recorded",
				state: (row) => {
					const state = fsmStateForPhaseRow(row);
					return state === "EXECUTING" || state === "VERIFYING" || state === "MERGED"
						? state
						: undefined;
				},
			},
			strict: opts?.strict,
		},
	);
}

/**
 * Proposes one owner decision for the loop's ledger, so later approvals and the close
 * read the same recorded decision (LIFE-02). Refused once Ship is recorded, on terminal loops (lifecycle guard), when the
 * decision is incomplete or invalid, when it is already revoked, when it is expired
 * against `opts.at`, or when a decision with the same id is already recorded. Ids and owners are trimmed on write. An
 * accepted proposal is stored with a deduplicated approvals list and appends a
 * `recordOverride(<decisionId>)` transition.
 */
export function recordOverrideDecision(
	runtimeId: string,
	decision: OverrideDecision,
	store?: PhaseLoopStore,
	opts?: TransitionOptions,
): GateOutcome {
	const id = isBlank(decision.decisionId) ? "(missing id)" : decision.decisionId.trim();
	return transition(
		runtimeId,
		store,
		(row) => {
			if (isClosed(row)) return [`loop is closed by Ship; override ${id} is not recorded`];
			if (isTerminalLifecycle(row))
				return [`loop is ${deriveLifecycle(row)}; override ${id} is not recorded`];
			if (!overrideComplete(decision)) return [`override ${id} is missing an owner decision field`];
			if (decision.expiresAt !== undefined && !isIsoTime(decision.expiresAt))
				return [`override ${id} has an invalid expiresAt`];
			if (!quorumStatus(decision).valid) return [`override ${id} has an invalid quorumRequired`];
			if (isRevoked(decision)) return [`override ${id} is revoked`];
			if (!isDecisionLive(decision, opts?.at)) return [`override ${id} is expired`];
			if (row.overrides?.some((item) => item.decisionId === decision.decisionId.trim()))
				return [`override ${id} already exists`];
			row.overrides = [
				...(row.overrides ?? []),
				copyDecision({
					...decision,
					decisionId: decision.decisionId.trim(),
					owner: decision.owner.trim(),
				}),
			];
			return [];
		},
		{
			event: `recordOverride(${id})`,
			at: opts?.at,
			recordRefusals: opts?.recordRefusals,
			source: opts?.source,
			traceId: opts?.traceId,
			graph: opts?.graph,
			correlationId: opts?.correlationId,
		},
	);
}

/**
 * Adds one approval to a recorded owner decision, toward its quorum. Refused when
 * the approver is blank, the decision is not recorded, or it is revoked, on terminal
 * loops (lifecycle guard), or expired against `opts.at` (also refused - fail-closed -
 * when the stored decision has a valid `expiresAt` and no clock is supplied). Ids
 * and approvers are trimmed on write. An approver already recorded is accepted without duplicating
 * the entry, so retries do not inflate the quorum. An accepted approval appends an
 * `approveOverride(<decisionId>)` transition. FSM gate: `hitl_resolved` legality
 * probe - terminal loops refuse, an approval while an entry awaits decision probes
 * BLOCKED, and every other recorded decision (plus unknown ones, which keep their
 * own refusal) is ungated; `strict` throws on terminal loops.
 */
export function approveDecision(
	runtimeId: string,
	decisionId: string,
	approver: string,
	store?: PhaseLoopStore,
	opts?: TransitionOptions,
): GateOutcome {
	// Ids are trimmed on write; blanks still refuse below.
	const id = decisionId.trim();
	return transition(
		runtimeId,
		store,
		(row) => {
			if (isBlank(decisionId)) return ["approval needs a decisionId"];
			if (isBlank(approver)) return [`override ${id} needs an approver`];
			const stored = (row.overrides ?? []).find((item) => item.decisionId === id);
			if (stored === undefined) return [`override ${id} is not recorded`];
			if (isRevoked(stored)) return [`override ${id} is revoked`];
			if (isTerminalLifecycle(row))
				return [`loop is ${deriveLifecycle(row)}; override ${id} approval is not recorded`];
			if (stored.expiresAt !== undefined && isIsoTime(stored.expiresAt) && opts?.at === undefined)
				return [`override ${id} requires a clock to check expiry`];
			if (!isDecisionLive(stored, opts?.at)) return [`override ${id} is expired`];
			const trimmed = approver.trim();
			const approvals = stored.approvals ?? [];
			if (!approvals.some((item) => item.trim() === trimmed)) {
				stored.approvals = [...approvals, trimmed];
			}
			return [];
		},
		{
			event: `approveOverride(${id})`,
			at: opts?.at,
			recordRefusals: opts?.recordRefusals,
			source: opts?.source,
			traceId: opts?.traceId,
			graph: opts?.graph,
			correlationId: opts?.correlationId,
			fsmGate: {
				event: "hitl_resolved",
				state: (row) => {
					const stored = (row.overrides ?? []).find((item) => item.decisionId === id);
					if (stored === undefined) return undefined;
					if (isClosed(row) || row.cleanedUpAt !== undefined) return "MERGED";
					// An open entry is the loop's awaiting-decision (BLOCKED)
					// state; otherwise the approval is a ledger write legal in
					// every non-terminal state, so it is left ungated.
					return row.humanItems.some((item) => item.state === "open") ? "BLOCKED" : undefined;
				},
			},
			strict: opts?.strict,
		},
	);
}

/** Who withdraws a recorded owner decision, why, and when. */
export interface OverrideRevocation {
	revokedBy: string;
	revokeReason: string;
	/** When the revocation takes effect (ISO 8601); falls back to `TransitionOptions.at`. */
	revokedAt?: string;
}

/**
 * Withdraws a recorded owner decision: a revoked decision never closes or defers
 * again, but a close it already made stands. Refused when the decision is not
 * recorded, is already revoked, on terminal loops (lifecycle guard), when the
 * revocation names no owner, reason, or time, or - fail-closed - when the
 * stored decision has a valid `expiresAt` and neither `revokedAt` nor a clock
 * is supplied. Ids and the revoking owner are trimmed on write. An accepted
 * revocation appends a `revokeOverride(<decisionId>)` transition.
 * No `fsmGate`: revocation has no honest FSM event. `hitl_resolved` is legal
 * only from BLOCKED, so gating on it would FSM-refuse the revoke-stands case
 * the loop still needs to record (a close it already made stands; the
 * revocation itself is never recorded after close by the lifecycle guard of the
 * terminal check above, not by an FSM event), and `abort` would assert
 * FAILED. Unknown/already-revoked decisions keep their own refusals.
 */
export function revokeDecision(
	runtimeId: string,
	decisionId: string,
	revocation: OverrideRevocation,
	store?: PhaseLoopStore,
	opts?: TransitionOptions,
): GateOutcome {
	// Ids and owners are trimmed on write; blanks still refuse below.
	const id = decisionId.trim();
	return transition(
		runtimeId,
		store,
		(row) => {
			if (isBlank(decisionId)) return ["revocation needs a decisionId"];
			const stored = (row.overrides ?? []).find((item) => item.decisionId === id);
			if (stored === undefined) return [`override ${id} is not recorded`];
			if (isRevoked(stored)) return [`override ${id} is already revoked`];
			if (isTerminalLifecycle(row))
				return [`loop is ${deriveLifecycle(row)}; override ${id} revocation is not recorded`];
			if (isBlank(revocation.revokedBy)) return [`override ${id} revocation needs revokedBy`];
			if (isBlank(revocation.revokeReason))
				return [`override ${id} revocation needs a revokeReason`];
			const at = revocation.revokedAt ?? opts?.at;
			if (at === undefined && stored.expiresAt !== undefined && isIsoTime(stored.expiresAt))
				return [`override ${id} requires a clock to check expiry`];
			if (at === undefined || isBlank(at))
				return [`override ${id} revocation needs a revokedAt timestamp`];
			stored.revokedAt = at.trim();
			stored.revokedBy = revocation.revokedBy.trim();
			stored.revokeReason = revocation.revokeReason;
			return [];
		},
		{
			event: `revokeOverride(${id})`,
			at: opts?.at,
			recordRefusals: opts?.recordRefusals,
			source: opts?.source,
			traceId: opts?.traceId,
			graph: opts?.graph,
			correlationId: opts?.correlationId,
			// Intentionally ungated (no `fsmGate`): see the docstring above.
			strict: opts?.strict,
		},
	);
}

/**
 * Owner repair (F5) of a record written before the runtime marker: sets `runtimeSessionId` to
 * `runtimeId` and keeps the owner's reason and time as `runtimeRepair`, as one store commit. The
 * ship CLI keeps its phase/directory precheck and delegates only the marker write here. Refused,
 * with nothing written, when the reason or time is blank, when the marker is already set, or when
 * the loop is cleaned up. An accepted repair appends a `repairRuntime` transition.
 */
export function repairRuntimeMarker(
	store: PhaseLoopStore,
	runtimeId: string,
	repair: RuntimeRepair,
	opts?: TransitionOptions,
): GateOutcome {
	return commitStoreMutation<GateOutcome>(runtimeId, store, "repairRuntime", (row) => {
		const refusals: string[] = [];
		if (isBlank(repair.reason)) refusals.push("repair needs a reason");
		if (isBlank(repair.at)) refusals.push("repair needs an at timestamp");
		if (row.runtimeSessionId !== undefined)
			refusals.push(`runtime marker already set for ${row.runtimeSessionId}`);
		if (row.cleanedUpAt !== undefined) refusals.push("loop is cleaned-up");
		if (refusals.length > 0) {
			return {
				value: {
					accepted: false,
					state: snapshot(row),
					refusals,
					refusalCodes: refusals.map(refusalCodeForMessage),
				},
				shouldCommit: false,
			};
		}
		const from = deriveLifecycle(row);
		row.runtimeSessionId = runtimeId;
		row.runtimeRepair = { ...repair };
		appendTransition(row, {
			at: repair.at,
			from,
			event: "repairRuntime",
			to: deriveLifecycle(row),
			accepted: true,
			refusals: [],
			source: opts?.source,
			traceId: opts?.traceId,
		});
		row.schemaVersion = FSM_SCHEMA_VERSION;
		if (
			row.correlationId === undefined &&
			opts?.correlationId !== undefined &&
			opts.correlationId.trim() !== ""
		) {
			row.correlationId = opts.correlationId.trim();
		}
		return {
			value: { accepted: true, state: snapshot(row), refusals: [], refusalCodes: [] },
			shouldCommit: true,
		};
	});
}

/** Caller validation for a cleanup audit record. `actor` must equal `cleanedBy`; `allowedActors` is optional. */
export interface CleanupAuthorization {
	actor: string;
	reason: string;
	allowedActors?: readonly string[];
}

/**
 * Durably clean up historical artifacts for a loop. Guard: the loop is completed (Ship
 * recorded) with a recorded close (`closedBy`). Marks the loop `cleaned-up`, which is
 * terminal: no phase events are accepted afterwards. Throws `FsmError` (kind `guard`)
 * when the guard fails, and `PhaseLoopCorruptError` when the stored record is quarantined.
 */
export function cleanupPhaseLoop(
	store: PhaseLoopStore,
	runtimeId: string,
	cleanedBy: string,
	now: string,
	authorization: CleanupAuthorization,
): void {
	commitStoreMutation(runtimeId, store, "cleanup", (row) => {
		const lifecycle = deriveLifecycle(row);
		if (!isClosed(row)) {
			throw new FsmError(
				"guard",
				lifecycle,
				"cleanup",
				nextEvents(lifecycle),
				`cleanup requires a completed loop; loop is ${lifecycle}`,
			);
		}
		if (row.closedBy === undefined) {
			throw new FsmError(
				"guard",
				lifecycle,
				"cleanup",
				nextEvents(lifecycle),
				"cleanup requires a recorded close (closedBy)",
			);
		}
		if (row.cleanedUpAt !== undefined) {
			throw new FsmError(
				"rejection",
				lifecycle,
				"cleanup",
				nextEvents(lifecycle),
				"loop is already cleaned-up",
			);
		}
		if (isBlank(cleanedBy)) {
			throw new FsmError(
				"guard",
				lifecycle,
				"cleanup",
				nextEvents(lifecycle),
				"cleanup needs a cleanedBy owner",
			);
		}
		if (isBlank(authorization.actor)) {
			throw new FsmError(
				"guard",
				lifecycle,
				"cleanup",
				nextEvents(lifecycle),
				"cleanup needs an actor",
			);
		}
		if (authorization.actor !== cleanedBy) {
			throw new FsmError(
				"guard",
				lifecycle,
				"cleanup",
				nextEvents(lifecycle),
				"cleanup actor does not match cleanedBy owner",
			);
		}
		if (
			authorization.allowedActors !== undefined &&
			!authorization.allowedActors.includes(cleanedBy)
		) {
			throw new FsmError(
				"guard",
				lifecycle,
				"cleanup",
				nextEvents(lifecycle),
				"cleanup actor is not authorized",
			);
		}
		if (isBlank(authorization.reason)) {
			throw new FsmError(
				"guard",
				lifecycle,
				"cleanup",
				nextEvents(lifecycle),
				"cleanup needs a reason",
			);
		}
		appendTransition(row, {
			at: now,
			from: lifecycle,
			event: "cleanup",
			to: "cleaned-up",
			accepted: true,
			refusals: [],
		});
		row.cleanedUpAt = now;
		row.cleanedUpBy = cleanedBy;
		row.cleanedUpReason = authorization.reason;
		row.schemaVersion = FSM_SCHEMA_VERSION;
		return { value: undefined, shouldCommit: true };
	});
}

/**
 * Pause or catchable kill (LIFE-04): saves the current state with a checkpoint naming the reason
 * and the caller's time. With no readable record, the empty state is checkpointed. A quarantined
 * record throws PhaseLoopCorruptError: a checkpoint written over it would start from empty and
 * clear the quarantine. Terminal loops throw an `FsmError` with kind `guard`.
 */
export function checkpointPhaseLoop(
	store: PhaseLoopStore,
	runtimeId: string,
	reason: CheckpointReason,
	now: string,
): void {
	commitStoreMutation(runtimeId, store, "checkpoint", (row) => {
		// Terminal loops hold no resumable point: a guard failure, not a silent write.
		const lifecycle = deriveLifecycle(row);
		if (isTerminalLifecycle(row)) {
			throw new FsmError(
				"guard",
				lifecycle,
				"checkpoint",
				nextEvents(lifecycle),
				`checkpoint requires a non-terminal loop; loop is ${lifecycle}`,
			);
		}
		return {
			value: undefined,
			shouldCommit: true,
			record: { ...row, schemaVersion: FSM_SCHEMA_VERSION, checkpoint: { reason, at: now } },
		};
	});
	// Continuum adapter: a checkpoint pause/kill holds the current phase node.
	if (continuumEnabled()) {
		initContinuumAdapter();
		try {
			const after = store.load(runtimeId);
			if (after.status === "found") {
				const phase = currentPhaseOf(snapshot(after.record));
				if (phase !== undefined) mirrorCheckpoint(runtimeId, phase, reason);
			}
		} catch {
			// Dual-write only; the checkpoint commit already landed.
		}
	}
}

/**
 * Resume (LIFE-04): return the latest stored state for the runtime, with its checkpoint when one
 * exists. `restored` is false when no readable record exists; `state` is then the empty state a
 * new loop starts from. An unreadable record is set aside and reported as `quarantined`. This
 * never throws for a quarantined record.
 * The additive `lifecycle` is `resumeLifecycle(record, checkpoint, digestOf)` when a
 * `digestOf` lookup is supplied (a stale graph pointer reports `blocked`) and
 * `deriveLifecycle(state, checkpoint)` otherwise.
 */
export function restorePhaseLoop(
	store: PhaseLoopStore,
	runtimeId: string,
	digestOf?: (graphId: string) => string | undefined,
): RestoreReport {
	const lifecycleFor = (state: PhaseLoopState, checkpoint?: Checkpoint): PhaseLifecycle =>
		digestOf !== undefined
			? resumeLifecycle(state, checkpoint, digestOf)
			: deriveLifecycle(state, checkpoint);
	const outcome = store.load(runtimeId);
	if (outcome.status === "found") {
		const state = snapshot(outcome.record);
		const lifecycle = lifecycleFor(state, outcome.record.checkpoint);
		// Continuum adapter: restoring a checkpointed loop resumes its held
		// node; a stale-pointer (blocked) resume blocks the current node.
		if (continuumEnabled()) {
			initContinuumAdapter();
			const phase = currentPhaseOf(state);
			if (phase !== undefined && lifecycle === "blocked") {
				mirrorBlocked(runtimeId, phase, "stale graph pointer on resume");
			} else if (phase !== undefined && outcome.record.checkpoint !== undefined) {
				mirrorRestore(runtimeId, phase);
			}
		}
		return {
			restored: true,
			quarantined: false,
			state,
			checkpoint: outcome.record.checkpoint,
			lifecycle,
		};
	}
	if (outcome.status === "quarantined") {
		const state = emptyState(runtimeId);
		return {
			restored: false,
			quarantined: true,
			quarantinedAs: outcome.quarantinedAs,
			state,
			lifecycle: lifecycleFor(state),
		};
	}
	const state = emptyState(runtimeId);
	return { restored: false, quarantined: false, state, lifecycle: lifecycleFor(state) };
}

/**
 * Whether the loop's latest graph pointer is stale: its pinned digest differs from
 * the graph store's current digest for that graph id. Fail-closed: a graph the
 * store no longer knows (undefined digest) counts as stale when a digest was
 * pinned. Pointers without a pinned digest, and loops with no pointer, are never
 * stale. Reads only; `deriveLifecycle` is untouched.
 */
export function isGraphPointerStale(
	row: PhaseLoopState,
	digestOf: (graphId: string) => string | undefined,
): boolean {
	const transitions = row.transitions;
	if (transitions === undefined) return false;
	for (let index = transitions.length - 1; index >= 0; index--) {
		const pointer = transitions[index]?.graphPtr;
		if (pointer === undefined) continue;
		if (pointer.graphDigest === undefined) return false;
		return digestOf(pointer.graphId) !== pointer.graphDigest;
	}
	return false;
}

/**
 * Resume lifecycle with the stale-pointer guard folded in: a digest mismatch resumes
 * as `blocked` until the pointer is re-pinned, exactly the crash-resume rule in
 * `docs/fsm-decomposition.md` §5. Without a digest lookup this is `deriveLifecycle`.
 */
export function resumeLifecycle(
	row: PhaseLoopState,
	checkpoint?: Checkpoint,
	digestOf?: (graphId: string) => string | undefined,
): PhaseLifecycle {
	if (digestOf !== undefined && isGraphPointerStale(row, digestOf)) return "blocked";
	return deriveLifecycle(row, checkpoint);
}

/** Test-only: clears the per-process phase state, ambient graph contexts, and budget ledgers. */
export function resetPhaseLoopStateForTests(): void {
	loops.clear();
	activeGraphContexts.clear();
	reconcileResults.clear();
	budgetLedgers.clear();
	budgetNodeIds.clear();
}
