// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { createHash } from "node:crypto";
import type { PhaseLifecycle, PhaseReplayStep } from "./phase-loop.ts";
import {
	FSM_SCHEMA_VERSION,
	PHASE_LIFECYCLES,
	phaseStateTransitions,
	replayPhaseLifecycle,
} from "./phase-loop.ts";

/**
 * The F3 conformance corpus seed (UT-3): transition walks generated from
 * the reference FSM's state matrix, in a project-agnostic shape every
 * project's FSM tables will be tested against. Legal walks name the final
 * state a replay must reach; illegal walks name the step a replay must
 * reject. The walks generalise the hand-picked illegal cases of the
 * fsm-properties suite into the full matrix cross-product, plus named
 * scenario walks for the paths the loop actually lives on (the golden
 * path, the Verify loop-back, HTIL round trips, restore). Building the
 * corpus executes every walk against the FSM's own replay engine and
 * throws rather than publish a walk the reference FSM disagrees with.
 * Substrate's SB-3 hosts this corpus when it lands; until then it lives
 * here as a published artefact under the same drift discipline as the
 * rest of the contract.
 */

/** One walk of the corpus: steps to replay from an initial state, and what must happen. */
interface CorpusWalk {
	readonly id: string;
	readonly kind: "legal" | "illegal";
	readonly initial: PhaseLifecycle;
	readonly steps: readonly PhaseReplayStep[];
	readonly expect: { readonly finalState: PhaseLifecycle } | { readonly rejectionAtStep: number };
}

/** The published corpus: identity, the walks, and a content digest. */
export interface ConformanceCorpus {
	readonly contract: "loop-contract";
	readonly artefact: "conformance-corpus";
	readonly version: 1;
	readonly fsmSchemaVersion: number;
	readonly walks: readonly CorpusWalk[];
	/** sha256 of the canonical JSON of every field above except this one. */
	readonly digest: string;
}

/** Filesystem-safe slug for an event name: attempt(Verify) becomes attempt-verify. */
function slug(event: string): string {
	return event
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

const ANSWER_ID = "answer-1";

/** Named scenario walks: the paths the loop lives on, with their intended final states declared. */
const SCENARIOS: readonly CorpusWalk[] = [
	{
		id: "scenario-golden-path",
		kind: "legal",
		initial: "ready",
		steps: [
			{ event: "attempt(Discuss)", to: "discussing" },
			{ event: "attempt(Plan)", to: "planning" },
			{ event: "attempt(Execute)", to: "executing" },
			{ event: "attempt(Verify)", to: "verifying" },
			{ event: "confirmShip", to: "completed" },
			{ event: "cleanup", to: "cleaned-up" },
		],
		expect: { finalState: "cleaned-up" },
	},
	{
		id: "scenario-verify-loop-back",
		kind: "legal",
		initial: "ready",
		steps: [
			{ event: "attempt(Discuss)", to: "discussing" },
			{ event: "attempt(Plan)", to: "planning" },
			{ event: "attempt(Execute)", to: "executing" },
			{ event: "attempt(Verify)", to: "verifying" },
			{ event: "attempt(Execute)", to: "executing" },
			{ event: "attempt(Verify)", to: "verifying" },
			{ event: "confirmShip", to: "completed" },
		],
		expect: { finalState: "completed" },
	},
	{
		id: "scenario-htil-round-trip",
		kind: "legal",
		initial: "verifying",
		steps: [
			{ event: "open(HTIL)", to: "awaiting-decision" },
			{ event: "resolve(HTIL)", to: "verifying", answerId: ANSWER_ID },
			{ event: "confirmShip", to: "completed" },
		],
		expect: { finalState: "completed" },
	},
	{
		id: "scenario-htil-escalation",
		kind: "legal",
		initial: "awaiting-decision",
		steps: [
			{ event: "escalate(HTIL)", to: "awaiting-decision" },
			{ event: "resolve(HTIL)", to: "blocked", answerId: ANSWER_ID },
			{ event: "recordAudit", to: "blocked" },
			{ event: "confirmShip", to: "completed" },
		],
		expect: { finalState: "completed" },
	},
	{
		id: "scenario-blocked-close",
		kind: "legal",
		initial: "blocked",
		steps: [
			{ event: "recordAudit", to: "blocked" },
			{ event: "confirmShip", to: "completed" },
		],
		expect: { finalState: "completed" },
	},
	{
		id: "scenario-pause-restore",
		kind: "legal",
		initial: "paused",
		steps: [
			{ event: "restore", to: "executing" },
			{ event: "attempt(Verify)", to: "verifying" },
			{ event: "confirmShip", to: "completed" },
		],
		expect: { finalState: "completed" },
	},
	{
		id: "discipline-unrecorded-step-never-moves",
		kind: "legal",
		initial: "ready",
		steps: [{ event: "attempt(Discuss)", recorded: false }],
		expect: { finalState: "ready" },
	},
];

/** Discipline walks for the replay rules that are not matrix cells: answer-id re-entry and claimed destinations. */
const DISCIPLINE_ILLEGAL: readonly CorpusWalk[] = [
	{
		id: "illegal-resolve-htil-without-answer-id",
		kind: "illegal",
		initial: "awaiting-decision",
		steps: [{ event: "resolve(HTIL)" }],
		expect: { rejectionAtStep: 0 },
	},
	{
		id: "illegal-claimed-destination",
		kind: "illegal",
		initial: "ready",
		steps: [{ event: "attempt(Discuss)", to: "planning" }],
		expect: { rejectionAtStep: 0 },
	},
];

/** Every distinct event the matrix names, in first-seen matrix order. */
function eventVocabulary(): string[] {
	const vocabulary: string[] = [];
	for (const from of PHASE_LIFECYCLES) {
		for (const cell of phaseStateTransitions(from)) {
			if (!vocabulary.includes(cell.event)) vocabulary.push(cell.event);
		}
	}
	return vocabulary;
}

/** One legal walk per matrix cell: the event from its state, claiming the cell's first destination. */
function cellWalks(): CorpusWalk[] {
	const walks: CorpusWalk[] = [];
	for (const from of PHASE_LIFECYCLES) {
		for (const cell of phaseStateTransitions(from)) {
			const destination = cell.to[0];
			if (destination === undefined) {
				throw new Error(`conformance corpus: cell [${from}, ${cell.event}] has no destination`);
			}
			walks.push({
				id: `cell-${from}-${slug(cell.event)}`,
				kind: "legal",
				initial: from,
				steps: [
					{
						event: cell.event,
						to: destination,
						...(cell.requiresAnswerId === true ? { answerId: ANSWER_ID } : {}),
					},
				],
				expect: { finalState: destination },
			});
		}
	}
	return walks;
}

/** One illegal walk per (state, event) pair the matrix does not allow. */
function illegalWalks(): CorpusWalk[] {
	const walks: CorpusWalk[] = [];
	const vocabulary = eventVocabulary();
	for (const from of PHASE_LIFECYCLES) {
		const legal = new Set(phaseStateTransitions(from).map((cell) => cell.event));
		for (const event of vocabulary) {
			if (legal.has(event)) continue;
			walks.push({
				id: `illegal-${from}-${slug(event)}`,
				kind: "illegal",
				initial: from,
				steps: [{ event }],
				expect: { rejectionAtStep: 0 },
			});
		}
	}
	return walks;
}

/**
 * Executes one walk against the reference replay engine and throws when
 * the outcome disagrees with the walk's expectation: a legal walk must
 * reach its final state; an illegal walk's prefix must replay cleanly and
 * its named step must be rejected.
 */
function validateWalk(walk: CorpusWalk): void {
	if (walk.kind === "legal") {
		const expected = (walk.expect as { finalState: PhaseLifecycle }).finalState;
		const final = replayPhaseLifecycle(walk.initial, walk.steps);
		if (final !== expected) {
			throw new Error(`conformance corpus: walk ${walk.id} ends at ${final}, expected ${expected}`);
		}
		return;
	}
	const step = (walk.expect as { rejectionAtStep: number }).rejectionAtStep;
	replayPhaseLifecycle(walk.initial, walk.steps.slice(0, step));
	let rejected = false;
	try {
		replayPhaseLifecycle(walk.initial, walk.steps.slice(0, step + 1));
	} catch {
		rejected = true;
	}
	if (!rejected) {
		throw new Error(`conformance corpus: walk ${walk.id} step ${step} was not rejected`);
	}
}

/**
 * Builds the corpus from the live state matrix and validates every walk
 * against the replay engine before publishing. Duplicate walk ids throw:
 * the corpus is a registry other projects pin by id.
 */
export function buildConformanceCorpus(): ConformanceCorpus {
	const walks = [...SCENARIOS, ...cellWalks(), ...illegalWalks(), ...DISCIPLINE_ILLEGAL];
	const ids = new Set<string>();
	for (const walk of walks) {
		if (ids.has(walk.id)) {
			throw new Error(`conformance corpus: duplicate walk id ${walk.id}`);
		}
		ids.add(walk.id);
		validateWalk(walk);
	}
	const body = {
		contract: "loop-contract" as const,
		artefact: "conformance-corpus" as const,
		version: 1 as const,
		fsmSchemaVersion: FSM_SCHEMA_VERSION,
		walks,
	};
	const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	return { ...body, digest };
}
