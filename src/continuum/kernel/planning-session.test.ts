// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { type GateState, planGateAllowed } from "../../host/completion-gate.ts";
import { createPlanningSession, type PlanningSession } from "./planning-driver.ts";
import {
	GATE_PROJECTION,
	PLANNING_LIMITS,
	type PlanningCommand,
	type PlanningState,
} from "./planning-session.machine.ts";

function fakeClock() {
	let now = 0;
	let next = 0;
	const timers = new Map<number, { at: number; run: () => void }>();
	return {
		setTimeout(run: (...args: unknown[]) => void, ms: number): number {
			timers.set(++next, { at: now + ms, run });
			return next;
		},
		clearTimeout(id: number): void {
			timers.delete(id);
		},
		advance(ms: number): void {
			now += ms;
			for (const [id, timer] of [...timers]) {
				if (timer.at <= now && timers.delete(id)) timer.run();
			}
		},
	};
}

let eventId = 0;
const send = (session: PlanningSession, event: PlanningCommand) =>
	session.send(`e${++eventId}`, event);

function apply(session: PlanningSession, ...events: PlanningCommand[]): void {
	for (const event of events) expect(send(session, event)).toBe("applied");
}

const GRAPH: PlanningCommand = {
	type: "GRAPHED",
	nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }],
};

/** Every command, with each node command for each node of GRAPH. */
const ALPHABET: PlanningCommand[] = [
	{ type: "NEEDS_MODEL" },
	{ type: "MODEL_ANSWERED" },
	{ type: "UPLIFTED" },
	GRAPH,
	{ type: "CLARIFIED" },
	{ type: "DISTILLED" },
	{ type: "EXECUTE" },
	{ type: "VALIDATE" },
	{ type: "PASS", evidence: "suite green" },
	{ type: "INCOMPLETE" },
	{ type: "REPLAN" },
	{ type: "CANCEL" },
	...["a", "b"].flatMap((nodeId): PlanningCommand[] => [
		{ type: "NODE_START", nodeId },
		{ type: "NODE_NEEDS_MODEL", nodeId },
		{ type: "NODE_MODEL_ANSWERED", nodeId },
		{ type: "NODE_DONE", nodeId },
	]),
];

/** The one gate state a single chart step passes through without stopping (what `submitPlan` does). */
const TRANSIT: Partial<Record<string, GateState>> = { "waiting_for_plan>ready": "plan_validated" };

function gatePath(from: GateState, to: GateState): GateState[] {
	if (from === to) return [from];
	const via = TRANSIT[`${from}>${to}`];
	return via ? [from, via, to] : [from, to];
}

describe("planning session chart", () => {
	test("a graph the chart could never finish is refused, and the id stays usable", () => {
		const session = createPlanningSession({ inactivityMs: 0 });
		apply(session, { type: "UPLIFTED" });
		const graphs = [
			[],
			[{ id: "a" }, { id: "a" }],
			[{ id: "a", dependsOn: ["missing"] }],
			[{ id: "a", dependsOn: ["a"] }],
			[
				{ id: "a", dependsOn: ["b"] },
				{ id: "b", dependsOn: ["a"] },
			],
			Array.from({ length: PLANNING_LIMITS.nodes + 1 }, (_, i) => ({ id: `n${i}` })),
		];
		for (const nodes of graphs)
			expect(session.send("graph", { type: "GRAPHED", nodes })).toBe("refused");
		expect(session.send("graph", GRAPH)).toBe("applied");
		session.stop();
	});

	test("cancelling while a model call is open fails the session", () => {
		const session = createPlanningSession({ inactivityMs: 0 });
		apply(session, { type: "NEEDS_MODEL" }, { type: "CANCEL" });
		expect(session.state()).toBe("failed");
		expect(session.needsModel()).toBe(false);
		session.stop();
	});

	test("a pass needs bounded, non-empty evidence", () => {
		const session = createPlanningSession({ inactivityMs: 0 });
		apply(session, { type: "UPLIFTED" }, { type: "GRAPHED", nodes: [{ id: "a" }] });
		apply(session, { type: "NODE_START", nodeId: "a" }, { type: "NODE_DONE", nodeId: "a" });
		apply(
			session,
			{ type: "CLARIFIED" },
			{ type: "DISTILLED" },
			{ type: "EXECUTE" },
			{ type: "VALIDATE" },
		);
		expect(send(session, { type: "PASS", evidence: "  " })).toBe("refused");
		expect(
			send(session, { type: "PASS", evidence: "x".repeat(PLANNING_LIMITS.evidence + 1) }),
		).toBe("refused");
		apply(session, { type: "PASS", evidence: "suite green" });
		expect(session.state()).toBe("complete");
		session.stop();
	});

	test("a malformed stored session is refused", () => {
		const first = createPlanningSession({ inactivityMs: 0 });
		const stored = first.persist();
		first.stop();
		expect(() => createPlanningSession({ restore: { ...stored, version: "0.9.0" } })).toThrow(
			"version",
		);
		expect(() => createPlanningSession({ restore: { ...stored, snapshot: {} as never } })).toThrow(
			"malformed",
		);
	});

	test("a stored session the chart could not have written is refused", () => {
		const first = createPlanningSession({ inactivityMs: 0 });
		apply(first, { type: "UPLIFTED" }, GRAPH);
		const stored = JSON.stringify(first.persist());
		first.stop();
		type Stored = {
			applied: unknown[];
			snapshot: {
				value: unknown;
				status: string;
				children: Record<string, { snapshot: { value: unknown } }>;
				context: { settled: string[]; inactivityMs: number; nodes: Record<string, string[]> };
			};
		};
		const forgeries: ((s: Stored) => void)[] = [
			// Skips every node, and the pass that needs evidence.
			(s) => {
				s.snapshot.value = "complete";
				s.snapshot.status = "done";
				s.snapshot.children = {};
			},
			(s) => {
				s.snapshot.value = "ready";
				s.snapshot.children = {};
			},
			(s) => s.snapshot.context.settled.push("a"),
			(s) => {
				(s.snapshot.children["node:b"] as Stored["snapshot"]["children"][string]).snapshot.value =
					"thinking";
			},
			(s) => {
				s.snapshot.context.inactivityMs = -1;
			},
			(s) => {
				s.snapshot.context.nodes.a = ["b"];
			},
			(s) => {
				s.applied = Array.from({ length: 1025 }, (_, i) => `x${i}`);
			},
			(s) => {
				s.applied = [1];
			},
		];
		for (const forge of forgeries) {
			const forged = JSON.parse(stored);
			forge(forged);
			expect(() => createPlanningSession({ restore: forged })).toThrow("malformed");
		}
	});

	test("editing a persisted snapshot does not change the running session", () => {
		const session = createPlanningSession({ inactivityMs: 0 });
		apply(session, { type: "UPLIFTED" }, GRAPH);
		const stored = session.persist() as unknown as {
			snapshot: { context: { settled: string[] } };
		};
		stored.snapshot.context.settled.push("a");
		expect(session.nodeState("a")).toBe("waiting");
		session.stop();
	});

	test("a negative or non-numeric watchdog window is refused", () => {
		for (const inactivityMs of [-1, Number.NaN])
			expect(() => createPlanningSession({ inactivityMs })).toThrow(RangeError);
	});

	test("a replan-loop event stays a duplicate however many events follow it", () => {
		const session = createPlanningSession({ inactivityMs: 0 });
		apply(session, { type: "UPLIFTED" }, { type: "GRAPHED", nodes: [{ id: "a" }] });
		apply(session, { type: "NODE_START", nodeId: "a" }, { type: "NODE_DONE", nodeId: "a" });
		apply(session, { type: "CLARIFIED" });
		expect(session.send("distilled-1", { type: "DISTILLED" })).toBe("applied");
		apply(session, { type: "REPLAN" });
		for (let i = 0; i < 520; i++)
			apply(session, { type: "NEEDS_MODEL" }, { type: "MODEL_ANSWERED" });
		const restored = createPlanningSession({ restore: session.persist() });
		for (const each of [session, restored]) {
			expect(each.send("distilled-1", { type: "DISTILLED" })).toBe("duplicate");
			each.stop();
		}
	});

	test("replanning stops once the remembered loop events reach their bound", () => {
		const session = createPlanningSession({ inactivityMs: 0 });
		apply(session, { type: "UPLIFTED" }, { type: "GRAPHED", nodes: [{ id: "a" }] });
		apply(session, { type: "NODE_START", nodeId: "a" }, { type: "NODE_DONE", nodeId: "a" });
		apply(session, { type: "CLARIFIED" }, { type: "DISTILLED" });
		let replans = 0;
		while (replans < 2000 && send(session, { type: "REPLAN" }) === "applied") {
			replans++;
			apply(session, { type: "DISTILLED" });
		}
		expect(replans).toBeLessThan(2000);
		apply(session, { type: "EXECUTE" });
		createPlanningSession({ restore: session.persist() }).stop();
		session.stop();
	});

	test("every reachable step follows the CompletionGate transition table", () => {
		const clock = fakeClock();
		const first = createPlanningSession({ clock });
		const queue = [first.persist()];
		first.stop();
		const seen = new Set([JSON.stringify(queue[0]?.snapshot)]);
		const reached = new Set<PlanningState>(["uplift"]);
		const illegal: string[] = [];
		// Breadth first: states found on the way are appended and visited in turn.
		for (let next = 0; next < queue.length; next++) {
			const from = queue[next] as (typeof queue)[number];
			for (const event of ALPHABET) {
				const session = createPlanningSession({ clock, restore: from });
				const before = session.state();
				if (send(session, event) === "applied") {
					const after = session.state();
					reached.add(after);
					const path = gatePath(GATE_PROJECTION[before], GATE_PROJECTION[after]);
					for (let i = 1; i < path.length; i++) {
						if (!planGateAllowed(path[i - 1] as GateState).has(path[i] as GateState))
							illegal.push(`${before} -${event.type}-> ${after}`);
					}
					if (before === "complete" || before === "failed") illegal.push(`left ${before}`);
					const { applied: _applied, kept: _kept, ...persisted } = session.persist();
					const key = JSON.stringify(persisted.snapshot);
					if (!seen.has(key)) {
						seen.add(key);
						queue.push({ ...persisted, applied: [], kept: [] });
					}
				}
				session.stop();
			}
		}
		expect(illegal).toEqual([]);
		expect([...reached].sort()).toEqual((Object.keys(GATE_PROJECTION) as PlanningState[]).sort());
	});

	test("a stage waiting on a model does not advance until it is answered", () => {
		const session = createPlanningSession({ inactivityMs: 0 });
		apply(session, { type: "NEEDS_MODEL" });
		expect(session.needsModel()).toBe(true);
		expect(send(session, { type: "UPLIFTED" })).toBe("refused");
		apply(session, { type: "MODEL_ANSWERED" }, { type: "UPLIFTED" });
		expect(session.state()).toBe("graph");
		session.stop();
	});

	test("nodes respect dependencies and the stage advances once all have settled", () => {
		const session = createPlanningSession({ inactivityMs: 0 });
		apply(session, { type: "UPLIFTED" }, GRAPH);
		expect(send(session, { type: "NODE_START", nodeId: "b" })).toBe("refused");
		expect(send(session, { type: "NODE_DONE", nodeId: "a" })).toBe("refused"); // not started
		apply(session, { type: "NODE_START", nodeId: "a" }, { type: "NODE_NEEDS_MODEL", nodeId: "a" });
		expect(send(session, { type: "NODE_DONE", nodeId: "a" })).toBe("refused"); // only a fallback closes an open call
		apply(session, { type: "NODE_DONE", nodeId: "a", fallback: true });
		expect(session.state()).toBe("tot");
		expect(send(session, { type: "NODE_DONE", nodeId: "a" })).toBe("refused");
		apply(session, { type: "NODE_START", nodeId: "b" }, { type: "NODE_DONE", nodeId: "b" });
		expect(session.state()).toBe("clarify");
		expect(session.degradedNodes()).toEqual(["a"]);
		session.stop();
	});

	test("a stopped or orphaned node is marked and its siblings continue, across a restore", () => {
		const first = createPlanningSession({ inactivityMs: 0 });
		apply(
			first,
			{ type: "UPLIFTED" },
			{ type: "GRAPHED", nodes: [{ id: "a" }, { id: "b" }, { id: "c" }] },
			{ type: "NODE_START", nodeId: "a" },
			{ type: "NODE_STOPPED", nodeId: "a" },
			{ type: "NODE_ORPHANED", nodeId: "b" },
		);
		const session = createPlanningSession({ restore: JSON.parse(JSON.stringify(first.persist())) });
		first.stop();
		expect(["a", "b", "c"].map((id) => session.nodeState(id))).toEqual([
			"stopped",
			"orphaned",
			"waiting",
		]);
		apply(session, { type: "NODE_START", nodeId: "c" }, { type: "NODE_DONE", nodeId: "c" });
		expect(session.state()).toBe("clarify");
		expect(session.nodeState("a")).toBe("stopped");
		session.stop();
	});

	test("restores mid-flight from JSON, keeping node actors and applied event ids", () => {
		const before = createPlanningSession({ inactivityMs: 0 });
		apply(before, { type: "UPLIFTED" }, GRAPH, { type: "NODE_START", nodeId: "a" });
		expect(before.send("ask-a", { type: "NODE_NEEDS_MODEL", nodeId: "a" })).toBe("applied");
		const stored = JSON.stringify(before.persist());
		before.stop();

		const session = createPlanningSession({ restore: JSON.parse(stored) });
		expect(session.state()).toBe("tot");
		expect(session.nodeState("a")).toBe("needsModel");
		expect(session.nodeState("b")).toBe("waiting");
		expect(session.send("ask-a", { type: "NODE_NEEDS_MODEL", nodeId: "a" })).toBe("duplicate");
		apply(
			session,
			{ type: "NODE_MODEL_ANSWERED", nodeId: "a" },
			{ type: "NODE_DONE", nodeId: "a" },
			{ type: "NODE_START", nodeId: "b" },
			{ type: "NODE_DONE", nodeId: "b" },
		);
		expect(session.state()).toBe("clarify");
		session.stop();
	});

	test("the watchdog fails a stalled plan, and any applied event restarts its window", () => {
		const clock = fakeClock();
		const session = createPlanningSession({ inactivityMs: 100, clock });
		clock.advance(99);
		apply(session, { type: "UPLIFTED" });
		clock.advance(99);
		expect(session.state()).toBe("graph");
		clock.advance(1);
		expect(session.state()).toBe("failed");
		session.stop();
	});

	test("the watchdog is re-armed after a restore and is off once the plan is ready", () => {
		const clock = fakeClock();
		const first = createPlanningSession({ inactivityMs: 100, clock });
		apply(first, { type: "UPLIFTED" });
		const stored = first.persist();
		first.stop();

		const stalled = createPlanningSession({ clock, restore: stored });
		clock.advance(100);
		expect(stalled.state()).toBe("failed");
		stalled.stop();

		const planned = createPlanningSession({ clock, restore: stored });
		apply(
			planned,
			{ type: "GRAPHED", nodes: [{ id: "a" }] },
			{ type: "NODE_START", nodeId: "a" },
			{ type: "NODE_DONE", nodeId: "a" },
			{ type: "CLARIFIED" },
			{ type: "DISTILLED" },
		);
		clock.advance(1_000);
		expect(planned.state()).toBe("ready");
		planned.stop();
	});
});
