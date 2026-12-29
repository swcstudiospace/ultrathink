// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * What a run log means: its events, the state they fold to, and the only way to add one. Phase events go through the
 * kernel, so the transition table stays in one place. An event the current state does not allow is refused before it
 * is written; a log that holds one does not open.
 */
import { isDeepStrictEqual } from "node:util";
import { createPhaseNode, type PhaseNode, type PhaseState } from "./kernel/driver.ts";
import type { PhaseEvent } from "./kernel/phase-state.machine.ts";
import {
	type Json,
	type LogEntry,
	openRunLog,
	readRunLog,
	type RunLog,
	RunLogError,
	type RunLogOptions,
} from "./run-log.ts";

export interface NodeSpec {
	id: string;
	title: string;
	/** Who answers for the node, for example a programme or wave. */
	owner: string;
	/** Nodes that must land before this one starts. */
	needs?: readonly string[];
}

/** A phase event without its time, which the log entry carries. */
type WithoutTime<E> = E extends PhaseEvent ? Omit<E, "at"> : never;
type PhaseStep = WithoutTime<PhaseEvent>;

type RunEvent =
	| { kind: "open"; node: string; title: string; owner: string; needs: readonly string[] }
	| { kind: "phase"; node: string; step: PhaseStep }
	/** A side effect is about to run. */
	| { kind: "intent"; node: string; effect: string }
	/** The side effect ran and gave this. */
	| { kind: "receipt"; node: string; effect: string; value: Json }
	/** The node's own result, which landing cites as its evidence. */
	| { kind: "result"; node: string; value: Json };

interface EffectState {
	/** Times the effect was about to run. More than zero without a receipt: it may or may not have happened. */
	attempts: number;
	receipt?: { value: Json };
}

interface NodeState {
	spec: Required<NodeSpec>;
	phase: PhaseNode;
	/** Accepted phase events so far. */
	steps: number;
	/** Starts since the last recorded answer of an effect. */
	idleStarts: number;
	effects: Map<string, EffectState>;
	result?: { value: Json; evidence: string };
}

export interface NodeView {
	readonly phase: PhaseState;
	readonly holdReason: string | undefined;
	readonly result: { readonly value: Json } | undefined;
	/** How often the node started since an effect last recorded a value. It climbs when the stored values stop it. */
	readonly idleStarts: number;
}

type Nodes = Map<string, NodeState>;

/** An id that names the event itself, so recording it twice is one entry. */
function eventId(kind: RunEvent["kind"], ...parts: (string | number)[]): string {
	return [kind, ...parts.map((part) => encodeURIComponent(part))].join("/");
}

/** Why `event` may not follow the current state, or undefined when it may. */
function refusal(nodes: Nodes, event: RunEvent): string | undefined {
	const node = nodes.get(event.node);
	if (event.kind === "open") return node && `node ${event.node} is already open`;
	if (!node) return `node ${event.node} is not open`;
	if (event.kind === "phase") {
		const { step } = event;
		if (!node.phase.can({ ...step, at: "" } as PhaseEvent)) {
			return `node ${event.node} is ${node.phase.state()} and refuses ${step.type}`;
		}
		if (step.type === "LAND" && step.evidenceRef !== node.result?.evidence) {
			return `node ${event.node} has no result ${step.evidenceRef} to land on`;
		}
	}
	if (event.kind === "intent" && node.effects.get(event.effect)?.receipt) {
		return `effect ${event.effect} of ${event.node} already has a receipt`;
	}
	if (event.kind === "receipt" && !node.effects.has(event.effect)) {
		return `effect ${event.effect} of ${event.node} has a receipt but no intent`;
	}
	return undefined;
}

/** Applies an event that {@link refusal} allowed. */
function apply(nodes: Nodes, id: string, event: RunEvent, at: string): void {
	if (event.kind === "open") {
		const { node: nodeId, title, owner, needs } = event;
		nodes.set(nodeId, {
			spec: { id: nodeId, title, owner, needs },
			phase: createPhaseNode({ nodeId, title, owner }),
			steps: 0,
			idleStarts: 0,
			effects: new Map(),
		});
		return;
	}
	const node = nodes.get(event.node) as NodeState;
	switch (event.kind) {
		case "phase":
			node.phase.send({ ...event.step, at } as PhaseEvent);
			node.steps++;
			if (event.step.type === "ACTIVATE" || event.step.type === "RESUME") node.idleStarts++;
			break;
		case "intent": {
			const attempts = node.effects.get(event.effect)?.attempts ?? 0;
			node.effects.set(event.effect, { attempts: attempts + 1 });
			break;
		}
		case "receipt":
			(node.effects.get(event.effect) as EffectState).receipt = { value: event.value };
			node.idleStarts = 0;
			break;
		case "result":
			node.result = { value: event.value, evidence: id };
			break;
	}
}

function fold(runId: string, entries: readonly LogEntry<RunEvent>[]): Nodes {
	const nodes: Nodes = new Map();
	for (const { seq, id, event, at } of entries) {
		const why = refusal(nodes, event);
		if (why !== undefined) throw new RunLogError(runId, `entry ${seq} does not fold: ${why}`);
		apply(nodes, id, event, at);
	}
	return nodes;
}

function view(node: NodeState): NodeView {
	return {
		phase: node.phase.state(),
		holdReason: node.phase.holdReason(),
		result: node.result && { value: node.result.value },
		idleStarts: node.idleStarts,
	};
}

/** The state of a run as its log tells it, for status views: takes no lock and changes no file. */
export function readRun(dir: string, runId: string): Map<string, NodeView> {
	const nodes = fold(runId, readRunLog<RunEvent>(dir, runId));
	return new Map([...nodes].map(([id, node]) => [id, view(node)]));
}

/** The one writer of a run. Every method that changes state returns after the change is on disk. */
export class RunJournal {
	readonly runId: string;
	readonly #log: RunLog<RunEvent>;
	readonly #nodes: Nodes;

	constructor(dir: string, runId: string, options?: RunLogOptions) {
		this.runId = runId;
		this.#log = openRunLog<RunEvent>(dir, runId, options);
		try {
			this.#nodes = fold(runId, this.#log.entries);
		} catch (error) {
			this.#log.close();
			throw error;
		}
	}

	nodes(): string[] {
		return [...this.#nodes.keys()];
	}

	view(node: string): NodeView {
		return view(this.#node(node));
	}

	effect(node: string, effect: string): Readonly<EffectState> | undefined {
		return this.#node(node).effects.get(effect);
	}

	/** Declares a node. Declaring it again changes nothing; a different declaration under the same id throws. */
	open({ id, title, owner, needs = [] }: NodeSpec): void {
		const spec = { id, title, owner, needs };
		const known = this.#nodes.get(id)?.spec;
		if (known === undefined) {
			this.#record(eventId("open", id), { kind: "open", node: id, title, owner, needs });
		} else if (!isDeepStrictEqual(known, spec)) {
			throw new RunLogError(this.runId, `node ${id} was recorded with a different declaration`);
		}
	}

	/** Records a kernel event, then applies it. A refused one throws and leaves no entry. */
	step(node: string, step: PhaseStep): void {
		const id = eventId("phase", node, this.#node(node).steps + 1, step.type);
		this.#record(id, { kind: "phase", node, step });
	}

	/** Records that the effect is about to run, before it does. */
	intent(node: string, effect: string): void {
		const attempt = (this.effect(node, effect)?.attempts ?? 0) + 1;
		this.#record(eventId("intent", node, effect, attempt), { kind: "intent", node, effect });
	}

	/** Records what the effect gave. The first receipt wins and is returned. */
	receipt(node: string, effect: string, value: Json): Json {
		const id = eventId("receipt", node, effect);
		this.#record(id, { kind: "receipt", node, effect, value: value ?? null });
		return this.effect(node, effect)?.receipt?.value ?? null;
	}

	/** Records the node's result. The first result wins and is returned. */
	result(node: string, value: Json): Json {
		this.#record(eventId("result", node), { kind: "result", node, value: value ?? null });
		return this.#node(node).result?.value ?? null;
	}

	/** Lands the node on its recorded result. */
	land(node: string): void {
		this.step(node, { type: "LAND", evidenceRef: this.#node(node).result?.evidence ?? "" });
	}

	close(): void {
		this.#log.close();
	}

	#node(id: string): NodeState {
		const node = this.#nodes.get(id);
		if (!node) throw new RunLogError(this.runId, `node ${id} is not open`);
		return node;
	}

	#record(id: string, event: RunEvent): void {
		if (this.#log.get(id)) return;
		const why = refusal(this.#nodes, event);
		if (why !== undefined) throw new RunLogError(this.runId, why);
		const entry = this.#log.append(id, event);
		apply(this.#nodes, id, entry.event, entry.at);
	}
}
