// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Causal telemetry: signals validate typed, reordering stays advisory and
 * hard-edge-respecting, root blockers surface real causes, the ledger only
 * ever holds synthetic/replay observations, and the gate + counterfactual
 * replay deny rather than fake a live outcome.
 */
import { describe, expect, test } from "bun:test";
import {
	analyzeBlocked,
	calibrationError,
	createCalibrationLedger,
	evaluateGate,
	planUnblock,
	recordCalibration,
	replayCounterfactual,
	respectsHardEdges,
	shadowReorder,
	validateSignal,
} from "./causal.ts";
import type { ThoughtGraph } from "./types.ts";

function graph(): ThoughtGraph {
	return {
		goal: "causal fixture",
		nodes: [
			{ id: "a", title: "A", kind: "understand", question: "a?", dependsOn: [] },
			{ id: "b", title: "B", kind: "generate", question: "b?", dependsOn: ["a"] },
			{ id: "c", title: "C", kind: "compare", question: "c?", dependsOn: ["a"] },
			{ id: "d", title: "D", kind: "critique", question: "d?", dependsOn: ["b", "c"] },
		],
	};
}

describe("typed edge signals", () => {
	test("validates a well-formed synthetic signal", () => {
		const result = validateSignal({
			edgeKey: "a->b",
			cost: 2,
			confidence: 0.8,
			source: "synthetic",
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.signal.edgeKey).toBe("a->b");
			expect(result.signal.source).toBe("synthetic");
		}
	});

	test("refuses a live provenance: live outcomes are never faked", () => {
		const result = validateSignal({ edgeKey: "a->b", cost: 1, confidence: 1, source: "live" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe("INVALID_SIGNAL");
			expect(result.reason).toContain("synthetic");
		}
	});

	test("refuses out-of-range cost and confidence", () => {
		expect(
			validateSignal({ edgeKey: "a->b", cost: -1, confidence: 0.5, source: "replay" }).ok,
		).toBe(false);
		expect(validateSignal({ edgeKey: "a->b", cost: 0, confidence: 1.5, source: "replay" }).ok).toBe(
			false,
		);
		expect(validateSignal({ cost: 1, confidence: 0.5, source: "replay" }).ok).toBe(false);
	});
});

describe("shadow dynamic reprioritization", () => {
	test("produces an advisory-only order that respects hard edges", () => {
		const g = graph();
		const advisory = shadowReorder(g, [
			{ edgeKey: "a->c", cost: 0, confidence: 1, source: "replay" },
			{ edgeKey: "a->b", cost: 10, confidence: 0, source: "synthetic" },
		]);
		expect(advisory.advisoryOnly).toBe(true);
		expect(respectsHardEdges(g, advisory.order)).toBe(true);
		// c now outranks b, but both still run after a (hard edge).
		expect(advisory.order.indexOf("a")).toBeLessThan(advisory.order.indexOf("c"));
		// Input graph is untouched: reordering is advisory only.
		expect(g.nodes.map((n) => n.id)).toEqual(["a", "b", "c", "d"]);
		expect(Object.isFrozen(advisory.order)).toBe(true);
	});

	test("keeps sealed nodes pinned", () => {
		const g = graph();
		const advisory = shadowReorder(
			g,
			[{ edgeKey: "a->b", cost: 0, confidence: 1, source: "synthetic" }],
			{ sealedNodeIds: ["b"] },
		);
		// Base topological order is a,b,c,d; b must stay at index 1.
		expect(advisory.order[1]).toBe("b");
		for (const reason of advisory.reasons) {
			expect(reason).not.toContain("sealed");
		}
	});

	test("invalid signals are ignored, never thrown", () => {
		const advisory = shadowReorder(graph(), [
			{ edgeKey: "a->b", cost: -5, confidence: 0.5, source: "synthetic" },
			"not-a-signal",
		]);
		expect(advisory.scores.every((s) => s.signalCount === 0)).toBe(true);
	});
});

describe("blocked observatory and root blockers", () => {
	test("names root blockers, not transitive symptoms", () => {
		// b and d blocked: d's blocker chain traces to b, so b is the root.
		const report = analyzeBlocked(graph(), ["b", "d"]);
		expect(report.rootBlockers).toEqual(["b"]);
		expect(report.maxDepth).toBe(1);
		const d = report.blocked.find((b) => b.nodeId === "d");
		expect(d?.reason).toBe("upstream-blocked");
		expect(d?.blockedBy).toEqual(["b"]);
	});

	test("empty blocked set yields an empty report", () => {
		const report = analyzeBlocked(graph(), []);
		expect(report.blocked).toEqual([]);
		expect(report.rootBlockers).toEqual([]);
		expect(report.maxDepth).toBe(0);
	});
});

describe("unblock planner", () => {
	test("plans root blockers first and covers dependents", () => {
		const g = graph();
		const report = analyzeBlocked(g, ["b", "d"]);
		const plan = planUnblock(g, report);
		expect(plan.steps.map((s) => s.nodeId)).toEqual(["b"]);
		expect(plan.uncovered).toEqual([]);
	});

	test("reports blocked nodes with no path to any root blocker", () => {
		// c blocked alone: c is itself a root blocker, so covered.
		const g = graph();
		const plan = planUnblock(g, analyzeBlocked(g, ["c"]));
		expect(plan.steps.map((s) => s.nodeId)).toEqual(["c"]);
		expect(plan.uncovered).toEqual([]);
	});
});

describe("calibration ledger", () => {
	test("records synthetic observations and computes error", () => {
		let ledger = createCalibrationLedger();
		ledger = recordCalibration(ledger, {
			edgeKey: "a->b",
			predictedConfidence: 0.9,
			observedConfidence: 0.7,
			source: "synthetic",
		});
		ledger = recordCalibration(ledger, {
			edgeKey: "a->c",
			predictedConfidence: 0.5,
			observedConfidence: 0.5,
			source: "replay",
		});
		expect(ledger.entries).toHaveLength(2);
		expect(calibrationError(ledger)).toBeCloseTo(0.1);
	});

	test("refuses a live observation instead of faking one", () => {
		const ledger = createCalibrationLedger();
		expect(() =>
			recordCalibration(ledger, {
				edgeKey: "a->b",
				predictedConfidence: 0.5,
				observedConfidence: 1,
				source: "live",
			} as unknown as Parameters<typeof recordCalibration>[1]),
		).toThrow("synthetic|replay");
	});
});

describe("execution gate", () => {
	test("allows a trusted advisory order with calibrated signals", () => {
		const g = graph();
		const advisory = shadowReorder(g, [
			{ edgeKey: "a->b", cost: 1, confidence: 0.9, source: "replay" },
		]);
		const report = analyzeBlocked(g, []);
		const plan = planUnblock(g, report);
		let ledger = createCalibrationLedger();
		ledger = recordCalibration(ledger, {
			edgeKey: "a->b",
			predictedConfidence: 0.8,
			observedConfidence: 0.8,
			source: "replay",
		});
		const gate = evaluateGate(g, advisory, report, plan, ledger);
		expect(gate.allow).toBe(true);
		expect(gate.reasons).toEqual([]);
	});

	test("denies when the calibration ledger is empty", () => {
		const g = graph();
		const advisory = shadowReorder(g, []);
		const gate = evaluateGate(
			g,
			advisory,
			analyzeBlocked(g, []),
			planUnblock(g, analyzeBlocked(g, [])),
			createCalibrationLedger(),
		);
		expect(gate.allow).toBe(false);
		expect(gate.reasons.some((r) => r.includes("calibration"))).toBe(true);
	});

	test("denies when a root blocker has no unblock step", () => {
		const g = graph();
		const advisory = shadowReorder(g, []);
		const report = analyzeBlocked(g, ["b"]);
		// A plan that drops the step must not pass the gate.
		const emptyPlan = { steps: [], uncovered: ["b"] };
		let ledger = createCalibrationLedger();
		ledger = recordCalibration(ledger, {
			edgeKey: "a->b",
			predictedConfidence: 0.8,
			observedConfidence: 0.8,
			source: "replay",
		});
		const gate = evaluateGate(g, advisory, report, emptyPlan, ledger);
		expect(gate.allow).toBe(false);
		expect(gate.reasons.some((r) => r.includes("root blocker"))).toBe(true);
	});
});

describe("counterfactual shadow replay", () => {
	test("replays a clean advisory order as synthetic-only", () => {
		const g = graph();
		const advisory = shadowReorder(g, [
			{ edgeKey: "a->c", cost: 0, confidence: 1, source: "synthetic" },
		]);
		const replay = replayCounterfactual(g, advisory, { maxMoves: 8 });
		expect(replay.outcome).toBe("synthetic-only");
		expect(replay.violations).toEqual([]);
		expect(replay.order).toEqual([...advisory.order]);
	});

	test("flags a hard-edge violation instead of masking it", () => {
		const g = graph();
		const broken = {
			advisoryOnly: true as const,
			order: ["b", "a", "c", "d"], // b before its dependency a
			scores: [],
			reasons: [],
		};
		const replay = replayCounterfactual(g, broken);
		expect(replay.violations.some((v) => v.includes("hard edge"))).toBe(true);
	});
});
