// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Step execution protocol (E3): ingestion of per-step lifecycle events
 * against a bound workbook (E1). A running unit reports each workbook
 * step's progress as `started`, `check-passed`, `check-failed`, or
 * `evidence-attached`; a step is complete only when its check passed
 * and its evidence is attached, in that order. Refusals are typed
 * values, never throws: callers turn an `ok: false` result into their
 * own fail-closed / fail-open policy without parsing error text.
 *
 * Pure: no I/O, no clocks except the caller-supplied `at` timestamp
 * recorded verbatim on each accepted transition.
 */
import type { Workbook } from "./workbook.ts";

/** Lifecycle transitions a running unit may report for one workbook step. */
type StepTransition = "started" | "check-passed" | "check-failed" | "evidence-attached";

/** One step lifecycle event: which workbook, which step, which transition, when, and (for evidence) its digest. */
export interface StepEvent {
	/** Digest of the workbook the event claims to belong to; must equal `workbook.digest`. */
	workbookDigest: string;
	stepId: string;
	transition: StepTransition;
	evidenceDigest?: string;
	/** Caller-supplied timestamp (ISO string), recorded verbatim. */
	at: string;
}

/** Live status of one step: `pending` until its first event, then the last accepted transition, `complete` once check-passed + evidence-attached. */
type StepStatus =
	| "pending"
	| "started"
	| "check-passed"
	| "check-failed"
	| "evidence-attached"
	| "complete";

/** One accepted transition, in ingest order. */
interface StepTransitionRecord {
	transition: StepTransition;
	at: string;
	evidenceDigest?: string;
}

/** Recorded state of one step of one workbook. */
export interface StepState {
	workbookDigest: string;
	stepId: string;
	status: StepStatus;
	/** Accepted transitions in ingest order. */
	transitions: StepTransitionRecord[];
	evidenceDigest?: string;
	/** True only when the step's check passed and its evidence is attached. */
	complete: boolean;
}

/** Reason codes for a refused step event. */
export type IngestReason =
	| "invalid-event"
	| "stale-digest"
	| "unknown-step"
	| "out-of-order"
	| "duplicate"
	| "skip-check"
	| "complete-with-failing-check";

/** Typed refusal for a rejected step event. */
export class IngestError extends Error {
	readonly code = "E-INGEST" as const;
	readonly reason: IngestReason;
	readonly stepId: string;
	constructor(reason: IngestReason, stepId: string, detail: string) {
		super(`E-INGEST (${reason}): step ${JSON.stringify(stepId)}: ${detail}`);
		this.name = "IngestError";
		this.reason = reason;
		this.stepId = stepId;
	}
}

/** Result of {@link ingestStepEvent}: the updated step state, or the typed refusal. */
export type IngestResult = { ok: true; state: StepState } | { ok: false; error: IngestError };

/**
 * Store of per-step states, keyed by workbook digest + step id. `get` /
 * `set` also accept a bare step id as the first argument (single-workbook
 * stores), so ingest works across one workbook without a digest prefix.
 */
export interface StepStateStore {
	get(workbookDigest: string, stepId?: string): StepState | undefined;
	set(workbookDigest: string, stepId: string, state: StepState): void;
	has(workbookDigest: string, stepId?: string): boolean;
	list(workbookDigest: string): StepState[];
	clear(workbookDigest?: string): void;
}

/** In-memory {@link StepStateStore}: a Map keyed `<digest>:<stepId>`. */
export class InMemoryStepStateStore implements StepStateStore {
	private readonly map = new Map<string, StepState>();

	private key(workbookDigest: string, stepId: string): string {
		return `${workbookDigest}:${stepId}`;
	}

	get(workbookDigest: string, stepId?: string): StepState | undefined {
		if (stepId !== undefined) return this.map.get(this.key(workbookDigest, stepId));
		for (const state of this.map.values()) {
			if (state.stepId === workbookDigest) return state;
		}
		return undefined;
	}

	set(workbookDigest: string, stepId: string, state: StepState): void {
		this.map.set(this.key(workbookDigest, stepId), state);
	}

	has(workbookDigest: string, stepId?: string): boolean {
		if (stepId !== undefined) return this.map.has(this.key(workbookDigest, stepId));
		for (const state of this.map.values()) {
			if (state.stepId === workbookDigest) return true;
		}
		return false;
	}

	list(workbookDigest: string): StepState[] {
		return [...this.map.values()].filter((state) => state.workbookDigest === workbookDigest);
	}

	clear(workbookDigest?: string): void {
		if (workbookDigest === undefined) {
			this.map.clear();
			return;
		}
		for (const key of [...this.map.keys()]) {
			if (key.startsWith(`${workbookDigest}:`)) this.map.delete(key);
		}
	}
}

/** Live progress view of one step: its id, status, and accepted transition history. */
export interface StepProgress {
	stepId: string;
	status: StepStatus;
	complete: boolean;
	transitions: StepTransitionRecord[];
	evidenceDigest?: string;
}

/**
 * Live progress view of a workbook: per-step states in workbook step
 * order, read from `store`. Steps with no events read as `pending`;
 * without a store every step reads as `pending`.
 */
export function progressOf(workbook: Workbook, store?: StepStateStore): StepProgress[] {
	return workbook.steps.map((step) => {
		const state = store?.get(workbook.digest, step.id);
		if (!state) return { stepId: step.id, status: "pending", complete: false, transitions: [] };
		const progress: StepProgress = {
			stepId: step.id,
			status: state.status,
			complete: state.complete,
			transitions: state.transitions.map((entry) => ({ ...entry })),
		};
		if (state.evidenceDigest !== undefined) progress.evidenceDigest = state.evidenceDigest;
		return progress;
	});
}

const TRANSITIONS: Readonly<Record<string, true>> = {
	started: true,
	"check-passed": true,
	"check-failed": true,
	"evidence-attached": true,
};

function hasTransition(state: StepState | undefined, transition: StepTransition): boolean {
	return state?.transitions.some((entry) => entry.transition === transition) ?? false;
}

function statusOf(transitions: readonly StepTransitionRecord[]): StepStatus {
	if (transitions.length === 0) return "pending";
	const has = (t: StepTransition) => transitions.some((entry) => entry.transition === t);
	if (has("check-passed") && has("evidence-attached")) return "complete";
	return transitions[transitions.length - 1]!.transition;
}

function copyState(state: StepState): StepState {
	return { ...state, transitions: state.transitions.map((entry) => ({ ...entry })) };
}

/**
 * Ingests one step event against `workbook`, recording accepted progress
 * in `store`. Returns the updated step state, or a typed
 * {@link IngestError} as a value; never throws.
 *
 * Refusals: a malformed event (`invalid-event`), an event citing a
 * different workbook than the one bound (`stale-digest`), an event for a
 * step the workbook does not have (`unknown-step`), a transition that
 * breaks the per-step order or the workbook step order (`out-of-order`),
 * the same transition twice (`duplicate`), evidence attached before any
 * check ran (`skip-check` — completing without a check), and evidence
 * attached after a failed check (`complete-with-failing-check`).
 */
export function ingestStepEvent(
	event: StepEvent,
	store: StepStateStore,
	workbook: Workbook,
): IngestResult {
	// reason: an ingester must never throw past its caller; hostile input is a refusal.
	try {
		const stepId = typeof event?.stepId === "string" ? event.stepId : "";
		if (
			!event ||
			typeof event.workbookDigest !== "string" ||
			typeof event.at !== "string" ||
			event.at.trim().length === 0 ||
			TRANSITIONS[event.transition] !== true
		) {
			return {
				ok: false,
				error: new IngestError(
					"invalid-event",
					stepId,
					"event needs workbookDigest, stepId, a known transition, and an at timestamp",
				),
			};
		}
		if (event.workbookDigest !== workbook.digest) {
			return {
				ok: false,
				error: new IngestError(
					"stale-digest",
					stepId,
					`expected digest ${workbook.digest}, event cites ${event.workbookDigest}`,
				),
			};
		}
		const index = workbook.steps.findIndex((step) => step.id === stepId);
		if (index === -1) {
			return {
				ok: false,
				error: new IngestError("unknown-step", stepId, "step is not in the workbook"),
			};
		}
		const state = store.get(workbook.digest, stepId);
		const transition = event.transition;
		if (hasTransition(state, transition)) {
			return {
				ok: false,
				error: new IngestError("duplicate", stepId, `transition ${transition} already ingested`),
			};
		}
		const started = hasTransition(state, "started");
		const checked = hasTransition(state, "check-passed") || hasTransition(state, "check-failed");
		const failed = hasTransition(state, "check-failed");
		const evidenced = hasTransition(state, "evidence-attached");
		if (transition === "started") {
			if (state && state.transitions.length > 0) {
				return {
					ok: false,
					error: new IngestError("out-of-order", stepId, "started must be the first transition"),
				};
			}
			for (const prior of workbook.steps.slice(0, index)) {
				if (!store.get(workbook.digest, prior.id)?.complete) {
					return {
						ok: false,
						error: new IngestError(
							"out-of-order",
							stepId,
							`prior step ${prior.id} is not complete`,
						),
					};
				}
			}
		} else if (transition === "check-passed" || transition === "check-failed") {
			if (!started) {
				return {
					ok: false,
					error: new IngestError("out-of-order", stepId, "check before started"),
				};
			}
			if (evidenced) {
				return {
					ok: false,
					error: new IngestError("out-of-order", stepId, "check after evidence-attached"),
				};
			}
			if (checked) {
				return {
					ok: false,
					error: new IngestError(
						"out-of-order",
						stepId,
						"a second check result after one was already ingested",
					),
				};
			}
		} else if (transition === "evidence-attached") {
			if (event.evidenceDigest === undefined || event.evidenceDigest.trim().length === 0) {
				return {
					ok: false,
					error: new IngestError(
						"invalid-event",
						stepId,
						"evidence-attached needs an evidenceDigest",
					),
				};
			}
			if (!started) {
				return {
					ok: false,
					error: new IngestError("out-of-order", stepId, "evidence before started"),
				};
			}
			if (!checked) {
				return {
					ok: false,
					error: new IngestError("skip-check", stepId, "evidence attached without a passed check"),
				};
			}
			if (failed) {
				return {
					ok: false,
					error: new IngestError(
						"complete-with-failing-check",
						stepId,
						"cannot complete a step whose check failed",
					),
				};
			}
		}
		const record: StepTransitionRecord = { transition, at: event.at };
		if (event.evidenceDigest !== undefined) record.evidenceDigest = event.evidenceDigest;
		const transitions = [...(state?.transitions ?? []), record];
		const updated: StepState = {
			workbookDigest: workbook.digest,
			stepId,
			status: statusOf(transitions),
			transitions,
			...(event.evidenceDigest !== undefined
				? { evidenceDigest: event.evidenceDigest }
				: state?.evidenceDigest !== undefined
					? { evidenceDigest: state.evidenceDigest }
					: {}),
			complete: statusOf(transitions) === "complete",
		};
		store.set(workbook.digest, stepId, updated);
		return { ok: true, state: copyState(updated) };
	} catch {
		return {
			ok: false,
			error: new IngestError(
				"invalid-event",
				String((event as StepEvent | undefined)?.stepId ?? ""),
				"could not ingest event",
			),
		};
	}
}
