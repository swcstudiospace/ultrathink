// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Runs a graph of nodes so that a killed run picks up where it left off (ADR-0029, docs/continuum-runs.md). Call
 * {@link runGraph} with the same run id and the same graph again: landed nodes keep their stored result, recorded
 * effects return what they gave, and only the rest runs.
 */
import { type GraphNode, runGraphActors, type RunPorts } from "./kernel/graph-run.machine.ts";
import { type NodeSpec, type NodeView, RunJournal } from "./run-journal.ts";
import { type Json, RunLogError, type RunLogOptions } from "./run-log.ts";

/** Hold reason of a node whose run stopped under it. The next run resumes these and no other held node. */
const INTERRUPTED = "interrupted";

interface EffectOptions<T> {
	/** Doing it twice is harmless, as for a read or a model call, so an attempt without a receipt is simply repeated. */
	repeatable?: boolean;
	/**
	 * Finds out whether an earlier attempt without a receipt took hold, usually by looking for `key` where the effect
	 * would have left it. Returns what it gave, or undefined when it never happened and may run now.
	 */
	recover?: (key: string) => Promise<{ value: T } | undefined>;
}

export interface NodeContext {
	/** Aborted when the run stops. */
	readonly signal: AbortSignal;
	/** The result of each node this one needs, by node id. */
	readonly inputs: Readonly<Record<string, Json>>;
	/**
	 * Does something outside this process at most once per run. `name` identifies it within the node. The intent is on
	 * disk before `perform` starts and its value is on disk before this returns; a resumed run gets the recorded value.
	 * `perform` receives a key that stays the same across attempts, for services that accept an idempotency key.
	 */
	effect<T extends Json>(
		name: string,
		perform: (key: string) => Promise<T>,
		options?: EffectOptions<T>,
	): Promise<T>;
}

export interface NodeDefinition extends NodeSpec {
	/** Does the node's work and returns its result. After an interruption it runs again from the top. */
	run(context: NodeContext): Promise<Json>;
	/**
	 * The nodes that follow from the result, for graphs that unfold as they go: a failed review round is followed by a
	 * fix node, a fix by the next round. A resumed run calls it again with the stored result, so it must depend on
	 * nothing else.
	 */
	next?(result: Json): readonly NodeDefinition[];
}

export interface GraphRunOptions extends RunLogOptions {
	/** Directory that holds the run logs. */
	dir: string;
	runId: string;
	nodes: readonly NodeDefinition[];
	/** Stops the run: working nodes are held as interrupted and the next run resumes them. */
	signal?: AbortSignal;
	/** Most nodes working at once (default: no limit). */
	concurrency?: number;
	/** Held nodes to try again, for example after a person fixed the cause. */
	release?: readonly string[];
}

export interface GraphOutcome {
	/** `landed` when every node landed. `held` otherwise; there is no failed state. */
	status: "landed" | "held";
	nodes: ReadonlyMap<string, NodeView>;
}

/** An effect may have happened in an earlier attempt and nothing says whether it did. The node is held. */
class UnsettledEffectError extends Error {
	constructor(node: string, effect: string) {
		super(`effect ${effect} of ${node} started earlier and its outcome was not recorded`);
		this.name = "UnsettledEffectError";
	}
}

/**
 * Runs or resumes the graph and resolves once nothing more can start. Rejects with `RunBusyError` when another
 * process is running it, and with `RunLogError` when the log is damaged, cannot be written, or belongs to a different
 * graph. Work that is still under way when the run stops is waited for, so that its receipts are kept.
 */
export async function runGraph(options: GraphRunOptions): Promise<GraphOutcome> {
	const { concurrency = Number.POSITIVE_INFINITY } = options;
	if (!(concurrency >= 1)) {
		throw new RangeError(`concurrency must be at least 1, got ${concurrency}`);
	}
	const journal = new RunJournal(options.dir, options.runId, options);
	const run = new GraphRun(journal, options.release ?? []);
	try {
		const nodes = run.restore(options.nodes);
		await runGraphActors({ nodes, ports: run, concurrency }, options.signal);
		return run.outcome();
	} finally {
		await run.drain();
		journal.close();
	}
}

class GraphRun implements RunPorts {
	readonly #journal: RunJournal;
	readonly #release: ReadonlySet<string>;
	readonly #definitions = new Map<string, NodeDefinition>();
	readonly #underWay = new Set<Promise<void>>();
	/** Reaches work whose actor ended with the run instead of being stopped by it. */
	readonly #ended = new AbortController();

	constructor(journal: RunJournal, release: Iterable<string>) {
		this.#journal = journal;
		this.#release = new Set(release);
	}

	/** Declares the graph and checks that it is the one the log was written for. */
	restore(definitions: readonly NodeDefinition[]): GraphNode[] {
		this.#validate(definitions);
		const nodes = this.#declare(definitions);
		for (const id of [...this.#journal.nodes(), ...this.#release]) {
			if (!this.#definitions.has(id)) {
				throw new RunLogError(this.#journal.runId, `the graph no longer defines node ${id}`);
			}
		}
		return nodes;
	}

	async work(id: string, signal: AbortSignal): Promise<void> {
		const work = this.#perform(id, AbortSignal.any([signal, this.#ended.signal]));
		const settled = work.then(
			() => undefined,
			() => undefined,
		);
		this.#underWay.add(settled);
		await settled;
		this.#underWay.delete(settled);
		return work;
	}

	recordStart(id: string): void {
		const { phase } = this.#journal.view(id);
		this.#journal.step(id, { type: phase === "held" ? "RESUME" : "ACTIVATE" });
	}

	recordLanded(id: string): void {
		this.#journal.land(id);
	}

	recordFailed(id: string, error: unknown): void {
		const why = error instanceof Error ? error.message : String(error);
		this.#journal.step(id, { type: "HOLD", reason: `failed: ${why}` });
	}

	recordInterrupted(id: string): void {
		this.#journal.step(id, { type: "HOLD", reason: INTERRUPTED });
	}

	expand(id: string): GraphNode[] {
		return this.#declare(this.#followers(id));
	}

	outcome(): GraphOutcome {
		const nodes = new Map(this.#journal.nodes().map((id) => [id, this.#journal.view(id)]));
		const landed = [...nodes.values()].every((node) => node.phase === "landed");
		return { status: landed ? "landed" : "held", nodes };
	}

	/** Aborts what is left and waits for it: a receipt that arrives late is still worth keeping. */
	async drain(): Promise<void> {
		this.#ended.abort();
		await Promise.all(this.#underWay);
	}

	#definition(id: string): NodeDefinition {
		return this.#definitions.get(id) as NodeDefinition;
	}

	#followers(id: string): readonly NodeDefinition[] {
		const result = this.#journal.view(id).result;
		return (result && this.#definition(id).next?.(result.value)) ?? [];
	}

	/** Throws unless every id is new and every need can land before the node that has it. */
	#validate(definitions: readonly NodeDefinition[]): void {
		const known = new Set(this.#definitions.keys());
		let waiting = [...definitions];
		while (waiting.length > 0) {
			const ready = waiting.filter(({ needs = [] }) => needs.every((need) => known.has(need)));
			if (ready.length === 0) {
				const ids = waiting.map(({ id }) => id).join(", ");
				throw new Error(`nodes need each other or an unknown node: ${ids}`);
			}
			for (const { id } of ready) {
				if (known.has(id)) throw new Error(`node ${id} is defined twice`);
				known.add(id);
			}
			waiting = waiting.filter((definition) => !ready.includes(definition));
		}
	}

	/** Records the nodes and, for those that landed in an earlier run, the ones that followed from them. */
	#declare(definitions: readonly NodeDefinition[]): GraphNode[] {
		return definitions.flatMap((definition) => {
			const { id, needs = [] } = definition;
			this.#definitions.set(id, definition);
			this.#journal.open(definition);
			const state = this.#restoredState(id);
			const node: GraphNode = { id, needs, state };
			if (state !== "landed") return [node];
			const followers = this.#followers(id);
			this.#validate(followers);
			return [node, ...this.#declare(followers)];
		});
	}

	#restoredState(id: string): GraphNode["state"] {
		// Only a process that died leaves a node active: a run that ends in order holds it.
		if (this.#journal.view(id).phase === "active") this.recordInterrupted(id);
		const { phase, holdReason } = this.#journal.view(id);
		if (phase === "landed") return "landed";
		if (phase === "proposed") return "ready";
		const resumes = phase === "held" && (holdReason === INTERRUPTED || this.#release.has(id));
		return resumes ? "ready" : "parked";
	}

	async #perform(id: string, signal: AbortSignal): Promise<void> {
		const definition = this.#definition(id);
		// A result without a landing means the process died between the two.
		if (this.#journal.view(id).result === undefined) {
			this.#journal.result(id, await definition.run(this.#context(definition, signal)));
		}
		// Checked before the node lands, because a landed node cannot be held.
		this.#validate(this.#followers(id));
	}

	#context({ id, needs = [] }: NodeDefinition, signal: AbortSignal): NodeContext {
		return {
			signal,
			inputs: Object.fromEntries(
				needs.map((need) => [need, this.#journal.view(need).result?.value ?? null]),
			),
			effect: (name, perform, options) => this.#effect(id, name, signal, perform, options),
		};
	}

	async #effect<T extends Json>(
		node: string,
		name: string,
		signal: AbortSignal,
		perform: (key: string) => Promise<T>,
		{ repeatable = false, recover }: EffectOptions<T> = {},
	): Promise<T> {
		signal.throwIfAborted();
		const key = `${this.#journal.runId}/${node}/${name}`;
		const earlier = this.#journal.effect(node, name);
		if (earlier?.receipt) return earlier.receipt.value as T;
		if (earlier && !repeatable) {
			if (!recover) throw new UnsettledEffectError(node, name);
			const found = await recover(key);
			if (found) return this.#journal.receipt(node, name, found.value) as T;
			signal.throwIfAborted();
		}
		this.#journal.intent(node, name);
		return this.#journal.receipt(node, name, await perform(key)) as T;
	}
}
