// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { createHash } from "node:crypto";
import { buildGuardCatalogue } from "./guard-catalogue.ts";
import type { PhaseLifecycle, PhaseStateTransition } from "./phase-loop.ts";
import { FSM_SCHEMA_VERSION, PHASE_LIFECYCLES, phaseStateTransitions } from "./phase-loop.ts";

/**
 * The F1 Loop Contract (UT-3): the phase-loop FSM published as a
 * machine-readable contract artefact, generated from the live FSM code:
 * the canonical phase order is derived by walking the state matrix, the
 * transition table is the matrix flattened, the transition-event envelope
 * declares the recorded-transition shape, and the guard catalogue is
 * composed by reference (its own artefact, cited by digest). Building the
 * contract validates the derivation against the code and throws rather
 * than publish a contract that disagrees with it; the committed JSON is
 * compared against a fresh build in tests, and CI runs the drift check
 * (scripts/check-loop-contract.ts) as a named step.
 */

/** One field of the transition-event envelope. */
interface EnvelopeFieldSpec {
	readonly name: string;
	readonly type: string;
	readonly required: boolean;
	readonly note: string;
}

/** The envelope fields, mirroring the recorded transition shape in phase-loop.ts (TransitionRecord). */
const ENVELOPE_FIELDS: readonly EnvelopeFieldSpec[] = [
	{
		name: "at",
		type: "string (ISO 8601)",
		required: true,
		note: "Caller-supplied timestamp of the attempt; the decision stays clock-free.",
	},
	{
		name: "from",
		type: "PhaseLifecycle",
		required: true,
		note: "Lifecycle state the attempt was made from.",
	},
	{
		name: "event",
		type: "string",
		required: true,
		note: "The matrix event name, for example attempt(Verify) or confirmShip.",
	},
	{
		name: "to",
		type: "PhaseLifecycle",
		required: true,
		note: "Lifecycle state the attempt is recorded as moving to.",
	},
	{
		name: "accepted",
		type: "boolean",
		required: true,
		note: "Whether the transition was accepted.",
	},
	{
		name: "refusals",
		type: "string[]",
		required: true,
		note: "Refusal prose from the guard catalogue; empty on accepted records.",
	},
	{
		name: "seq",
		type: "number",
		required: false,
		note: "Monotonic sequence within the loop, assigned on append; absent on legacy records.",
	},
	{
		name: "source",
		type: '"omp" | "ship" | "direct"',
		required: false,
		note: "Origin of the call, when the caller supplied it.",
	},
	{
		name: "traceId",
		type: "string",
		required: false,
		note: "Caller-supplied correlation id; the F4 trace joins on it.",
	},
	{
		name: "refusalCodes",
		type: "string[]",
		required: false,
		note: "Refusal reasons as codes, on refused records recorded with recordRefusals.",
	},
	{
		name: "graphPtr",
		type: "GraphStatePtr",
		required: false,
		note: "Snapshot pointer; present only on accepted transitions whose joint loop and graph-store commit succeeded.",
	},
];

/** The fields of the GraphStatePtr a transition record may carry. */
const POINTER_FIELDS: readonly EnvelopeFieldSpec[] = [
	{
		name: "graphId",
		type: "string",
		required: true,
		note: "Stable graph id the transition ran against.",
	},
	{
		name: "loopSeq",
		type: "number",
		required: true,
		note: "The loop sequence the transition was recorded under.",
	},
	{
		name: "at",
		type: "string (ISO 8601)",
		required: true,
		note: "Caller-supplied timestamp of that transition.",
	},
	{
		name: "graphDigest",
		type: "string",
		required: false,
		note: "Pinned graph digest; absent when the caller pinned none, and then no staleness check applies.",
	},
];

/** One phase of the canonical order, with the lifecycle state it runs in. */
interface ContractPhase {
	readonly name: string;
	readonly lifecycle: PhaseLifecycle;
}

/** One legal transition of the contract table. */
interface ContractTransition {
	readonly from: PhaseLifecycle;
	readonly event: string;
	readonly to: readonly PhaseLifecycle[];
	readonly requiresAnswerId?: true;
	readonly recorded: true;
}

/** The published Loop Contract: identity, semantics, envelope, guards, digest. */
export interface LoopContract {
	readonly contract: "loop-contract";
	readonly artefact: "loop-contract";
	readonly version: 1;
	readonly fsmSchemaVersion: number;
	readonly phases: readonly ContractPhase[];
	readonly lifecycles: readonly PhaseLifecycle[];
	readonly transitions: readonly ContractTransition[];
	readonly envelope: {
		readonly fields: readonly EnvelopeFieldSpec[];
		readonly pointerFields: readonly EnvelopeFieldSpec[];
	};
	readonly guardCatalogue: {
		readonly artefact: "guard-catalogue";
		readonly digest: string;
		readonly guards: readonly string[];
	};
	/** sha256 of the canonical JSON of every field above except this one. */
	readonly digest: string;
}

const ATTEMPT_PREFIX = "attempt(";

/** The phase an `attempt(<Phase>)` event names, or undefined for other events. */
function attemptPhaseName(event: string): string | undefined {
	if (!event.startsWith(ATTEMPT_PREFIX) || !event.endsWith(")")) return undefined;
	return event.slice(ATTEMPT_PREFIX.length, -1);
}

/**
 * Derives the canonical phase order by walking the matrix from `ready`:
 * each unvisited attempt event names the next phase and its single
 * destination is the state the walk continues from. The walk ends at the
 * state whose `confirmShip` cell closes the loop; that close is the Ship
 * phase. Throws when the matrix no longer has this shape.
 */
function derivePhases(): ContractPhase[] {
	const phases: ContractPhase[] = [];
	const seen = new Set<string>();
	let current: PhaseLifecycle = "ready";
	for (;;) {
		const cell: PhaseStateTransition | undefined = phaseStateTransitions(current).find(
			(candidate) => {
				const name = attemptPhaseName(candidate.event);
				return name !== undefined && !seen.has(name);
			},
		);
		if (cell === undefined) break;
		const name = attemptPhaseName(cell.event) as string;
		const destination: PhaseLifecycle | undefined = cell.to[0];
		if (destination === undefined) {
			throw new Error(
				`loop contract: attempt cell ${cell.event} from ${current} has no destination`,
			);
		}
		seen.add(name);
		phases.push({ name, lifecycle: destination });
		current = destination;
	}
	const close = phaseStateTransitions(current).find(
		(candidate) => candidate.event === "confirmShip",
	);
	if (close === undefined || close.to[0] === undefined) {
		throw new Error(
			`loop contract: no confirmShip close from ${current}; the phase walk cannot close`,
		);
	}
	phases.push({ name: "Ship", lifecycle: close.to[0] });
	if (phases.length !== 5 || seen.size !== 4) {
		throw new Error(
			`loop contract: derived phase order ${phases.map((phase) => phase.name).join(", ")} is not the five-phase order`,
		);
	}
	return phases;
}

/**
 * Builds the Loop Contract from the live FSM code. Validates as it builds:
 * every transition destination is a known lifecycle, terminal states have
 * no outgoing cells, and the composed guard catalogue carries a well-formed
 * digest. Throws on the first disagreement.
 */
export function buildLoopContract(): LoopContract {
	const lifecycles = [...PHASE_LIFECYCLES];
	const known = new Set<string>(lifecycles);
	const transitions: ContractTransition[] = [];
	for (const from of lifecycles) {
		for (const cell of phaseStateTransitions(from)) {
			for (const destination of cell.to) {
				if (!known.has(destination)) {
					throw new Error(
						`loop contract: transition [${from}, ${cell.event}] names unknown lifecycle ${destination}`,
					);
				}
			}
			transitions.push({
				from,
				event: cell.event,
				to: [...cell.to],
				...(cell.requiresAnswerId === true ? { requiresAnswerId: true as const } : {}),
				recorded: true,
			});
		}
	}
	for (const terminal of ["failed", "cleaned-up"] as const) {
		if (phaseStateTransitions(terminal).length !== 0) {
			throw new Error(`loop contract: terminal state ${terminal} has outgoing transitions`);
		}
	}
	const catalogue = buildGuardCatalogue();
	if (!/^[0-9a-f]{64}$/.test(catalogue.digest)) {
		throw new Error("loop contract: guard catalogue digest is not a sha256 hex digest");
	}
	const body = {
		contract: "loop-contract" as const,
		artefact: "loop-contract" as const,
		version: 1 as const,
		fsmSchemaVersion: FSM_SCHEMA_VERSION,
		phases: derivePhases(),
		lifecycles,
		transitions,
		envelope: { fields: ENVELOPE_FIELDS, pointerFields: POINTER_FIELDS },
		guardCatalogue: {
			artefact: "guard-catalogue" as const,
			digest: catalogue.digest,
			guards: catalogue.guards.map((guard) => guard.name),
		},
	};
	const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	return { ...body, digest };
}

/** Counts of the conformance corpus, as the README reports them. */
export interface CorpusSummary {
	readonly walks: number;
	readonly legal: number;
	readonly illegal: number;
}

/**
 * Renders the human-readable contract text (contracts/loop-contract/README.md)
 * from a built contract and the corpus counts. Deterministic: the same
 * contract renders the same bytes, so the drift check covers this file too.
 */
export function renderLoopContractReadme(contract: LoopContract, corpus: CorpusSummary): string {
	const lines: string[] = [];
	lines.push("# Loop Contract (F1)");
	lines.push("");
	lines.push(
		"Generated from the FSM code in src/workflow/phase-loop.ts by `bun run gen:loop-contract`. Do not edit by hand: the drift check (`bun run check:loop-contract`, and the Loop contract drift step in CI) fails when this file or the JSON artefacts diverge from the code.",
	);
	lines.push("");
	lines.push(`- Contract: ${contract.contract}, artefact version ${contract.version}`);
	lines.push(`- FSM schema version: ${contract.fsmSchemaVersion}`);
	lines.push(`- Contract digest: ${contract.digest}`);
	lines.push(`- Guard catalogue digest: ${contract.guardCatalogue.digest}`);
	lines.push("");
	lines.push("## Phases");
	lines.push("");
	lines.push("| Phase | Runs in lifecycle |");
	lines.push("| --- | --- |");
	for (const phase of contract.phases) {
		lines.push(`| ${phase.name} | ${phase.lifecycle} |`);
	}
	lines.push("");
	lines.push("## Lifecycles");
	lines.push("");
	lines.push(contract.lifecycles.join(", "));
	lines.push("");
	lines.push("## Transitions");
	lines.push("");
	lines.push("| From | Event | To | Answer id required | Recorded |");
	lines.push("| --- | --- | --- | --- | --- |");
	for (const transition of contract.transitions) {
		lines.push(
			`| ${transition.from} | ${transition.event} | ${transition.to.join(", ")} | ${transition.requiresAnswerId === true ? "yes" : "no"} | yes |`,
		);
	}
	lines.push("");
	lines.push(
		"Terminal states (failed, cleaned-up) accept no transitions and so have no rows above.",
	);
	lines.push("");
	lines.push("## Transition event envelope");
	lines.push("");
	lines.push("| Field | Type | Required | Notes |");
	lines.push("| --- | --- | --- | --- |");
	for (const field of contract.envelope.fields) {
		lines.push(
			`| ${field.name} | ${field.type} | ${field.required ? "yes" : "no"} | ${field.note} |`,
		);
	}
	lines.push("");
	lines.push("The graphPtr field, when present, carries a GraphStatePtr:");
	lines.push("");
	lines.push("| Field | Type | Required | Notes |");
	lines.push("| --- | --- | --- | --- |");
	for (const field of contract.envelope.pointerFields) {
		lines.push(
			`| ${field.name} | ${field.type} | ${field.required ? "yes" : "no"} | ${field.note} |`,
		);
	}
	lines.push("");
	lines.push("## Guards");
	lines.push("");
	lines.push(
		`The guard catalogue is its own artefact (guard-catalogue.json, digest ${contract.guardCatalogue.digest}): ${contract.guardCatalogue.guards.join(", ")}. Regenerate it with 'bun run gen:guard-catalogue'.`,
	);
	lines.push("");
	lines.push("## Conformance corpus");
	lines.push("");
	lines.push(
		`conformance-corpus.json holds ${corpus.walks} transition walks (${corpus.legal} legal, ${corpus.illegal} illegal) generated from the state matrix by ` +
			"`bun run gen:conformance-corpus`. Every project's FSM tables run this corpus (F3): legal walks must reach their named final state, illegal walks must be rejected at the named step. " +
			"This repo's reference runner is src/workflow/conformance-corpus.test.ts, which executes the walks against the FSM's own replay engine.",
	);
	lines.push("");
	lines.push("## Regenerating");
	lines.push("");
	lines.push("- `bun run gen:guard-catalogue` writes guard-catalogue.json");
	lines.push("- `bun run gen:loop-contract` writes loop-contract.json and this README");
	lines.push("- `bun run gen:conformance-corpus` writes conformance-corpus.json");
	lines.push(
		"- `bun run check:loop-contract` rebuilds all three artefacts and fails with a diff on any divergence",
	);
	lines.push("");
	return `${lines.join("\n")}\n`;
}
