// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * F1 envelope emission (UT-6): workbook step transitions and phase-loop
 * transitions published as Loop Contract envelope events, so the fabric
 * has real Ultrathink-layer events to assemble and the five-layer trace
 * (F4) includes workbook steps natively.
 *
 * The wire is Substrate's frozen loop vocabulary: a transition is never
 * a new event kind. It rides a `note` event whose payload carries
 * `action: "loop.transition"`, validated fabric-side by the loop-event
 * parser at schema_version "1". The builders here produce exactly that
 * payload and run it through a local mirror of the parser's rules
 * before returning it, so an event this module builds is an event the
 * fabric accepts. `source` is declared "emitted": an event is only
 * called emitted when its producer says so, and this module's producers
 * are the FSM record and the step protocol themselves.
 *
 * Pure builders plus one fail-open emit helper: nothing here is wired
 * into the phase-loop FSM (which stays clock-free and I/O-free) or into
 * the ingest protocol. Emission is the caller's seam, the
 * reference-client pattern UT-5 set for the HTIL bus.
 */
import { createHash } from "node:crypto";
import type { ResolvedGateway } from "../gateway/settings.ts";
import { gatewayEmit } from "../gateway/substrate.ts";
import type { PhaseLoopState } from "../workflow/phase-loop.ts";
import { workbookHandle, type Workbook } from "./workbook.ts";

/** The `payload.action` a loop transition maps onto. No new event kind is added. */
const LOOP_TRANSITION_ACTION = "loop.transition";

/** The wire version of the transition schema; the fabric parser refuses any other major. */
const LOOP_TRANSITION_SCHEMA_VERSION = "1";

/** The phases a GSPL node can be in when it transitions (the fabric parser's closed set). */
const LOOP_PHASES = ["discuss", "plan", "execute", "verify", "ship"] as const;

/** One phase of the fabric parser's closed set. */
type LoopPhase = (typeof LOOP_PHASES)[number];

/** A swarm-run correlation id: 1..200 characters of `[A-Za-z0-9._:-]` (the fabric rule). */
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

/** An idempotency key: 8..128 characters of `[A-Za-z0-9._:-]` (the fabric rule). */
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/** ISO 8601 datetime shape, the wall_ts rule; Date.parse settles the calendar. */
const ISO_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * One envelope event: the fabric parser's transition fields, plus the
 * declared extras a trace layer joins on. `step_id`, `workbook` and
 * `guards` mark a workbook step transition (F4 layer 3); `event`,
 * `accepted`, `refusals` and `refusalCodes` carry a phase-loop record's
 * own fields (F4 layer 1). Extras ride the payload alongside the
 * validated fields; the parser validates the fields it knows.
 */
export interface EnvelopeEvent {
	readonly action: typeof LOOP_TRANSITION_ACTION;
	readonly source: "emitted";
	readonly schema_version: string;
	readonly graph_id: string;
	readonly node_id: string;
	readonly phase: LoopPhase;
	readonly from_state: string;
	readonly to_state: string;
	readonly correlation_id: string;
	readonly actor: string;
	readonly evidence_refs: readonly string[];
	readonly idempotency_key: string;
	readonly wall_ts: string;
	readonly seq: number;
	readonly step_id?: string;
	readonly workbook?: string;
	readonly guards?: readonly string[];
	readonly event?: string;
	readonly accepted?: boolean;
	readonly refusals?: readonly string[];
	readonly refusalCodes?: readonly string[];
}

/** Result of an envelope builder: the event, or the reason none could be built. Never a throw. */
export type EnvelopeBuildResult =
	| { ok: true; event: EnvelopeEvent }
	| { ok: false; reason: string };

function refused(reason: string): EnvelopeBuildResult {
	return { ok: false, reason };
}

/** Maps a phase name (any case: Discuss, EXECUTE, ship) onto the fabric phase set; undefined when it names none. */
function mapLoopPhase(name: string): LoopPhase | undefined {
	const lowered = name.trim().toLowerCase();
	return (LOOP_PHASES as readonly string[]).includes(lowered) ? (lowered as LoopPhase) : undefined;
}

/**
 * Deterministic idempotency key over the event's identity parts, so
 * re-emitting the same transition produces the same key and the fabric
 * dedups it. Pattern-safe by construction (hex plus the `ut6.` prefix).
 */
function deriveIdempotencyKey(parts: readonly string[]): string {
	const digest = createHash("sha256").update(parts.join("\n")).digest("hex");
	return `ut6.${digest.slice(0, 48)}`;
}

function isIsoDatetime(value: string): boolean {
	return ISO_DATETIME_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

/** Input to {@link buildStepTransitionEvent}: one accepted step transition of a bound workbook. */
export interface StepTransitionEventInput {
	workbook: Workbook;
	stepId: string;
	/** The step's status before the transition (pending, started, check-passed, check-failed, evidence-attached, complete). */
	fromState: string;
	/** The step's status after the transition; the transition name when it is not yet a status. */
	toState: string;
	/** Caller-supplied timestamp of the transition, recorded verbatim (the ingest protocol's `at`). */
	at: string;
	/** Per-graph logical sequence of this event; assigned by the caller in emission order. */
	seq: number;
	/** Who performed the transition; defaults to the emitting system, "ultrathink". */
	actor?: string;
	/** Correlation override; defaults to the workbook node's bound correlation id. */
	correlationId?: string;
	/** The step's evidence digest, cited in evidence_refs when the transition attaches it. */
	evidenceDigest?: string;
}

/**
 * Builds the envelope event for one workbook step transition. Refusals
 * are typed values: an unknown step, an unmappable phase, a missing or
 * malformed correlation id (never invented), or a bad sequence. The
 * built event is run through {@link validateEnvelopeEvent} before it is
 * returned, so `ok: true` means the fabric parser accepts it.
 */
export function buildStepTransitionEvent(input: StepTransitionEventInput): EnvelopeBuildResult {
	const { workbook } = input;
	const step = workbook.steps.find((candidate) => candidate.id === input.stepId);
	if (!step) return refused(`step ${JSON.stringify(input.stepId)} is not in the workbook`);
	const phase = mapLoopPhase(workbook.node.phase);
	if (!phase) return refused(`phase ${JSON.stringify(workbook.node.phase)} names no loop phase`);
	const correlationId = input.correlationId ?? workbook.node.correlationId;
	if (!correlationId)
		return refused("no correlation id: the workbook node binds none and none was supplied");
	if (!CORRELATION_ID_PATTERN.test(correlationId))
		return refused(`correlation id ${JSON.stringify(correlationId)} breaks the fabric pattern`);
	if (!Number.isInteger(input.seq) || input.seq < 0)
		return refused(`seq must be a non-negative integer, got ${input.seq}`);
	if (!input.fromState || !input.toState)
		return refused("from_state and to_state must be non-empty");
	if (!isIsoDatetime(input.at))
		return refused(`wall_ts ${JSON.stringify(input.at)} is not an ISO datetime`);
	const handle = workbookHandle(workbook.digest);
	const event: EnvelopeEvent = {
		action: LOOP_TRANSITION_ACTION,
		source: "emitted",
		schema_version: LOOP_TRANSITION_SCHEMA_VERSION,
		graph_id: workbook.node.graphId,
		node_id: workbook.node.nodeId,
		phase,
		from_state: input.fromState,
		to_state: input.toState,
		correlation_id: correlationId,
		actor: input.actor ?? "ultrathink",
		evidence_refs: [handle, ...(input.evidenceDigest ? [input.evidenceDigest] : [])],
		idempotency_key: deriveIdempotencyKey([
			"step",
			workbook.digest,
			input.stepId,
			String(input.seq),
			input.toState,
		]),
		wall_ts: input.at,
		seq: input.seq,
		step_id: input.stepId,
		workbook: handle,
		...(step.guards && step.guards.length > 0 ? { guards: [...step.guards] } : {}),
	};
	const validation = validateEnvelopeEvent(event);
	return validation.ok ? { ok: true, event } : refused(validation.reason);
}

/** One recorded phase-loop transition, as carried on the loop state's bounded ring. */
type LoopTransitionRecord = NonNullable<PhaseLoopState["transitions"]>[number];

/** Context to {@link buildLoopTransitionEvent}: what the record does not carry itself. */
export interface LoopTransitionEventInput {
	graphId: string;
	/** The node the phase ran as (the graph node id the attempt was for). */
	nodeId: string;
	/** The phase the attempt ran in (a PhaseName, any case). */
	phase: string;
	/** Correlation fallback when the record carries no traceId. */
	correlationId?: string;
	/** Who performed the transition; defaults to the emitting system, "ultrathink". */
	actor?: string;
	/** Sequence fallback for legacy records that carry no seq of their own. */
	seq?: number;
}

/**
 * Builds the envelope event for one phase-loop transition record (F4
 * layer 1): from/to are the recorded lifecycles verbatim, wall_ts is the
 * record's own timestamp, and the record's matrix event name, acceptance
 * and refusals ride as extras so the trace loses nothing the loop
 * recorded. Same refusal discipline as the step builder: a correlation
 * id and a sequence are never invented.
 */
export function buildLoopTransitionEvent(
	record: LoopTransitionRecord,
	input: LoopTransitionEventInput,
): EnvelopeBuildResult {
	const phase = mapLoopPhase(input.phase);
	if (!phase) return refused(`phase ${JSON.stringify(input.phase)} names no loop phase`);
	const correlationId = record.traceId ?? input.correlationId;
	if (!correlationId)
		return refused("no correlation id: the record carries no traceId and none was supplied");
	if (!CORRELATION_ID_PATTERN.test(correlationId))
		return refused(`correlation id ${JSON.stringify(correlationId)} breaks the fabric pattern`);
	const seq = record.seq ?? input.seq;
	if (seq === undefined || !Number.isInteger(seq) || seq < 0)
		return refused("no sequence: the record carries no seq and none was supplied");
	if (!isIsoDatetime(record.at))
		return refused(`wall_ts ${JSON.stringify(record.at)} is not an ISO datetime`);
	const event: EnvelopeEvent = {
		action: LOOP_TRANSITION_ACTION,
		source: "emitted",
		schema_version: LOOP_TRANSITION_SCHEMA_VERSION,
		graph_id: input.graphId,
		node_id: input.nodeId,
		phase,
		from_state: record.from,
		to_state: record.to,
		correlation_id: correlationId,
		actor: input.actor ?? "ultrathink",
		evidence_refs: record.graphPtr?.graphDigest ? [record.graphPtr.graphDigest] : [],
		idempotency_key: deriveIdempotencyKey([
			"loop",
			input.graphId,
			String(seq),
			record.event,
			record.at,
		]),
		wall_ts: record.at,
		seq,
		event: record.event,
		accepted: record.accepted,
		...(record.refusals.length > 0 ? { refusals: [...record.refusals] } : {}),
		...(record.refusalCodes && record.refusalCodes.length > 0
			? { refusalCodes: [...record.refusalCodes] }
			: {}),
	};
	const validation = validateEnvelopeEvent(event);
	return validation.ok ? { ok: true, event } : refused(validation.reason);
}

/** A validation refusal, in the fabric parser's own refusal vocabulary. */
export interface EnvelopeValidationRefusal {
	ok: false;
	code: "invalid-event" | "unknown-schema-version";
	field?: string;
	reason: string;
}

/**
 * Validates an event against the fabric loop-event parser's rules,
 * re-implemented from the published schema (agent-substrate
 * loop-event.ts): required fields with their shapes, the correlation
 * and idempotency patterns, the closed phase set, and the version gate
 * that refuses an unknown major rather than guessing it. This is the
 * conformance mirror, not the parser: the fabric re-validates on
 * ingest, and a disagreement here is a contract drift finding.
 */
export function validateEnvelopeEvent(event: unknown): { ok: true } | EnvelopeValidationRefusal {
	const fail = (field: string | undefined, reason: string): EnvelopeValidationRefusal => ({
		ok: false,
		code: "invalid-event",
		...(field !== undefined ? { field } : {}),
		reason,
	});
	if (typeof event !== "object" || event === null || Array.isArray(event))
		return fail(undefined, "loop transition event must be an object");
	const rec = event as Record<string, unknown>;
	if (rec.action !== undefined && rec.action !== LOOP_TRANSITION_ACTION)
		return fail("action", `action must be "${LOOP_TRANSITION_ACTION}"`);
	if (rec.source !== undefined && rec.source !== "emitted" && rec.source !== "inferred")
		return fail("source", "source must be emitted or inferred");
	const version = rec.schema_version;
	if (typeof version === "string" && version.split(".")[0] !== LOOP_TRANSITION_SCHEMA_VERSION)
		return {
			ok: false,
			code: "unknown-schema-version",
			field: "schema_version",
			reason: `schema_version names a major this parser does not know, expected ${LOOP_TRANSITION_SCHEMA_VERSION}`,
		};
	if (typeof version !== "string" || version.length === 0)
		return fail("schema_version", "schema_version is required");
	for (const field of ["graph_id", "node_id", "from_state", "to_state", "actor"] as const) {
		if (typeof rec[field] !== "string" || (rec[field] as string).length === 0)
			return fail(field, `${field} must be a non-empty string`);
	}
	if (typeof rec.phase !== "string" || !(LOOP_PHASES as readonly string[]).includes(rec.phase))
		return fail("phase", `phase must be one of ${LOOP_PHASES.join(", ")}`);
	if (typeof rec.correlation_id !== "string" || !CORRELATION_ID_PATTERN.test(rec.correlation_id))
		return fail("correlation_id", "correlation_id breaks the fabric pattern");
	if (typeof rec.idempotency_key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(rec.idempotency_key))
		return fail("idempotency_key", "idempotency_key breaks the fabric pattern");
	if (typeof rec.wall_ts !== "string" || !isIsoDatetime(rec.wall_ts))
		return fail("wall_ts", "wall_ts must be an ISO 8601 datetime");
	if (typeof rec.seq !== "number" || !Number.isInteger(rec.seq) || rec.seq < 0)
		return fail("seq", "seq must be a non-negative integer");
	if (
		rec.evidence_refs !== undefined &&
		(!Array.isArray(rec.evidence_refs) || rec.evidence_refs.some((ref) => typeof ref !== "string"))
	)
		return fail("evidence_refs", "evidence_refs must be an array of strings");
	return { ok: true };
}

/**
 * Emits one envelope event to the fabric through desk_event_emit, as a
 * `note` event carrying the transition payload. Fail-open, like every
 * Ultrathink-to-fabric path: a false return means the fabric did not
 * take it and the caller's own record still governs.
 */
export async function emitEnvelopeEvent(
	gateway: ResolvedGateway,
	event: EnvelopeEvent,
	fetchImpl?: typeof fetch,
): Promise<boolean> {
	return gatewayEmit(
		gateway,
		{
			kind: "note",
			graphId: event.graph_id,
			summary: `loop transition: ${event.node_id} ${event.from_state} -> ${event.to_state}`,
			payload: { ...event },
		},
		fetchImpl,
	);
}

/** One step's timeline in the workbook-steps trace layer: its guard citations and its ordered transitions. */
interface WorkbookStepTimeline {
	readonly stepId: string;
	readonly guards: readonly string[];
	readonly transitions: readonly {
		readonly seq: number;
		readonly fromState: string;
		readonly toState: string;
		readonly at: string;
	}[];
}

/** The workbook-steps layer (F4 layer 3) of one node's trace, projected from envelope events alone. */
export interface WorkbookStepsProjection {
	readonly workbook: string;
	readonly graphId: string;
	readonly nodeId: string;
	readonly steps: readonly WorkbookStepTimeline[];
}

/**
 * Projects the workbook-steps trace layer for one workbook from its
 * emitted envelope events: filters to the workbook's handle, orders by
 * seq, and groups each step's from-to chain with the guards it cited.
 * This is the read the round-trip fixture proves and the shape SB-5's
 * assembly consumes; undefined when no event names the workbook.
 */
export function projectWorkbookSteps(
	events: readonly EnvelopeEvent[],
	workbookDigest: string,
): WorkbookStepsProjection | undefined {
	const handle = workbookHandle(workbookDigest);
	const mine = events
		.filter((event) => event.workbook === handle && event.step_id !== undefined)
		.sort((a, b) => a.seq - b.seq);
	const first = mine[0];
	if (!first) return undefined;
	const byStep = new Map<
		string,
		{ guards: readonly string[]; transitions: WorkbookStepTimeline["transitions"][number][] }
	>();
	for (const event of mine) {
		const stepId = event.step_id as string;
		const entry = byStep.get(stepId) ?? { guards: event.guards ?? [], transitions: [] };
		if (entry.guards.length === 0 && event.guards) entry.guards = event.guards;
		entry.transitions.push({
			seq: event.seq,
			fromState: event.from_state,
			toState: event.to_state,
			at: event.wall_ts,
		});
		byStep.set(stepId, entry);
	}
	return {
		workbook: handle,
		graphId: first.graph_id,
		nodeId: first.node_id,
		steps: [...byStep.entries()].map(([stepId, entry]) => ({
			stepId,
			guards: entry.guards,
			transitions: entry.transitions,
		})),
	};
}
