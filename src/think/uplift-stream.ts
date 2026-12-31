// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Uplift streaming (Ultrathink 40 feature 37). Pure: no I/O,
 * deterministic.
 *
 * The spec and graph stream node-by-node as they form, so the
 * plan is watchable live. This module owns the EVENT MODEL: a
 * finished (or forming) graph rendered as an ordered event
 * sequence — nodes proposed in dependency order, then filled with
 * their conclusions (or marked degraded), then the graph
 * complete. A live producer emits the same events as nodes
 * actually fill; a replay emits them from the recorded graph. The
 * consumer — a chat surface, a Space, a log — renders one
 * transcript either way, which is what makes the plan watchable
 * in the first place: the watcher cannot tell, and does not need
 * to tell, live from replayed.
 */
import type { ThoughtGraph } from "./types.ts";

export type StreamEventType =
	"node-proposed" | "node-filled" | "node-degraded" | "node-unfilled" | "graph-complete";

export interface StreamEvent {
	seq: number;
	type: StreamEventType;
	nodeId?: string;
	detail: string;
}

/** Render a graph as its stream of events, in dependency order. */
export function streamGraph(graph: ThoughtGraph): StreamEvent[] {
	const byId = new Map(graph.nodes.map((n) => [n.id, n]));
	const ordered: string[] = [];
	const visited = new Set<string>();
	const inStack = new Set<string>();
	const visit = (id: string): void => {
		// Unknown ids (a dependsOn naming a pruned node) are skipped:
		// the graph's own nodes are the universe, and a historical
		// plan must stream without crashing on its gaps.
		if (!byId.has(id)) return;
		// The cycle check comes FIRST: a node on the current stack
		// is also in `visited` (it was added on entry), so checking
		// visited first would swallow the cycle silently.
		if (inStack.has(id)) {
			throw new Error(`plan graph contains a dependency cycle at node ${id}`);
		}
		if (visited.has(id)) return;
		inStack.add(id);
		visited.add(id);
		for (const dep of byId.get(id)?.dependsOn ?? []) visit(dep);
		inStack.delete(id);
		ordered.push(id);
	};
	for (const node of graph.nodes) visit(node.id);

	const events: StreamEvent[] = [];
	let seq = 0;
	for (const id of ordered) {
		const node = byId.get(id) as NonNullable<ReturnType<typeof byId.get>>;
		events.push({
			seq: seq++,
			type: "node-proposed",
			nodeId: id,
			detail: `${node.kind}: ${node.title} — ${node.question}`,
		});
		if (node.degraded) {
			events.push({
				seq: seq++,
				type: "node-degraded",
				nodeId: id,
				detail: "every fill attempt failed — the node is marked degraded in the spec",
			});
		} else if (node.conclusion !== undefined) {
			events.push({
				seq: seq++,
				type: "node-filled",
				nodeId: id,
				detail: node.conclusion.split("\n")[0] as string,
			});
		} else {
			// Proposed but never filled: the stream says so — a
			// graph-complete over silent gaps would imply a finished
			// plan that does not exist.
			events.push({
				seq: seq++,
				type: "node-unfilled",
				nodeId: id,
				detail: "proposed but not filled — no conclusion on record",
			});
		}
	}
	const filled = events.filter((e) => e.type === "node-filled").length;
	const degradedCount = events.filter((e) => e.type === "node-degraded").length;
	const unfilled = events.filter((e) => e.type === "node-unfilled").length;
	events.push({
		seq,
		type: "graph-complete",
		detail: `${graph.nodes.length} node(s): ${filled} filled, ${degradedCount} degraded, ${unfilled} unfilled — ${graph.goal}`,
	});
	return events;
}

/** The watchable transcript: one line per event, in stream order. */
export function renderStream(events: readonly StreamEvent[]): string[] {
	return events.map((event) => {
		switch (event.type) {
			case "node-proposed":
				return `○ ${event.nodeId} proposed — ${event.detail}`;
			case "node-filled":
				return `● ${event.nodeId} — ${event.detail}`;
			case "node-degraded":
				return `✕ ${event.nodeId} degraded — ${event.detail}`;
			case "node-unfilled":
				return `◌ ${event.nodeId} unfilled — ${event.detail}`;
			case "graph-complete":
				return `■ graph complete — ${event.detail}`;
		}
	});
}
