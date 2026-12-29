// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The actor system (ULTRATHINK-163): both wrapped machines emit the
 * one transition record shape through the one door, applied events
 * only, refused events silent, sink failures swallowed.
 */
import { describe, expect, test } from "bun:test";
import {
	createContinuumActorSystem,
	createMemoryTransitionSink,
	stateValueName,
	type TransitionSink,
} from "./actor-system.ts";

const AT = "2026-12-29T00:00:00.000Z";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

describe("phase node through the actor system", () => {
	test("applied transitions emit records in order; refused events emit nothing", async () => {
		const memory = createMemoryTransitionSink();
		const system = createContinuumActorSystem([memory]);
		const node = system.spawnPhaseNode({ nodeId: "n-1", title: "Wave 3", owner: "programme" });
		expect(node.send({ type: "ACTIVATE", at: AT })?.to).toBe("active");
		expect(node.send({ type: "GATE", at: AT, question: "ship it?" })?.to).toBe("gated");
		// LAND from gated is not a transition the kernel allows: refused, no record.
		expect(node.send({ type: "LAND", at: AT, evidenceRef: "pr#1" })).toBeNull();
		expect(node.send({ type: "GATE_APPROVE", at: AT })?.to).toBe("active");
		expect(node.send({ type: "LAND", at: AT, evidenceRef: "pr#1" })?.to).toBe("landed");
		await system.flush();
		expect(memory.records.map((r) => [r.from, r.to, r.eventType])).toEqual([
			["proposed", "active", "ACTIVATE"],
			["active", "gated", "GATE"],
			["gated", "active", "GATE_APPROVE"],
			["active", "landed", "LAND"],
		]);
		expect(memory.records[0]).toMatchObject({
			machine: "phase-state",
			machineVersion: "1.1.0",
			instanceId: "n-1",
			at: AT,
			contextRefs: { title: "Wave 3", owner: "programme" },
		});
	});
});

describe("review continuum through the actor system (the proof consumer)", () => {
	test("rounds, escalation and merge emit one record per applied event", async () => {
		const memory = createMemoryTransitionSink();
		const system = createContinuumActorSystem([memory]);
		const review = system.spawnReviewContinuum({
			repo: "swcstudiospace/ultrathink",
			pr: 704,
			headSha: HEAD_A,
			originatorPresent: true,
		});
		for (let round = 1; round <= 5; round++) {
			const done = review.send({
				type: "ROUND_COMPLETED",
				eventId: `round-${round}`,
				at: AT,
				round,
				passed: false,
				score: 3,
				findingsCount: 2,
				originatorPresent: true,
			});
			expect(done.applied).toBe(true);
		}
		// At the cap the chart is escalated; a duplicate event id is refused and emits nothing.
		const duplicate = review.send({
			type: "ROUND_COMPLETED",
			eventId: "round-5",
			at: AT,
			round: 5,
			passed: false,
			score: 3,
		});
		expect(duplicate).toMatchObject({ applied: false, duplicate: true });
		expect(
			review.send({ type: "FIX_PUSHED", eventId: "fix-1", at: AT, headSha: HEAD_B }).applied,
		).toBe(true);
		expect(
			review.send({ type: "FINAL_SCORE", eventId: "score-1", at: AT, headSha: HEAD_B, score: 4 })
				.applied,
		).toBe(true);
		expect(
			review.send({ type: "CI_UPDATED", eventId: "ci-1", at: AT, headSha: HEAD_B, green: true })
				.applied,
		).toBe(true);
		expect(review.send({ type: "MERGE", eventId: "merge-1", at: AT }).applied).toBe(true);
		await system.flush();
		const transitions = memory.records.map((r) => [r.from, r.to]);
		expect(transitions).toContainEqual(["reviewing", "escalated"]);
		expect(transitions).toContainEqual(["escalated", "finalScoring"]);
		expect(transitions.at(-1)).toEqual(["scoreRecorded", "merged"]);
		// The duplicate round-5 event produced no second escalation record.
		expect(memory.records.filter((r) => r.eventId === "round-5")).toHaveLength(1);
		expect(memory.records[0]).toMatchObject({
			machine: "review-continuum",
			machineVersion: "1.0.0",
			instanceId: "swcstudiospace/ultrathink:704",
			contextRefs: { repo: "swcstudiospace/ultrathink", pr: 704, headSha: HEAD_A },
		});
	});
});

describe("sink discipline", () => {
	test("a throwing sink loses its record and never fails the transition", async () => {
		const broken: TransitionSink = {
			name: "broken",
			async recordTransition() {
				throw new Error("ledger down");
			},
		};
		const memory = createMemoryTransitionSink();
		const system = createContinuumActorSystem([broken, memory]);
		const node = system.spawnPhaseNode({ nodeId: "n-2", title: "t", owner: "o" });
		expect(node.send({ type: "ACTIVATE", at: AT })?.to).toBe("active");
		await system.flush();
		expect(memory.records).toHaveLength(1);
	});

	test("emit() is the join point for machines the layer does not wrap", async () => {
		const memory = createMemoryTransitionSink();
		const system = createContinuumActorSystem([memory]);
		system.emit({
			machine: "future-machine",
			instanceId: "x-1",
			from: "a",
			to: "b",
			eventType: "GO",
			at: AT,
			contextRefs: {},
		});
		await system.flush();
		expect(memory.records).toHaveLength(1);
		expect(memory.records[0]?.machine).toBe("future-machine");
	});
});

describe("stateValueName", () => {
	test("a string value is itself; nested and parallel values fold to leaf paths", () => {
		expect(stateValueName("reviewing")).toBe("reviewing");
		expect(stateValueName({ reviewing: { round: "fixing" } })).toBe("reviewing.round.fixing");
		expect(stateValueName({ a: "x", b: "y" })).toBe("a.x+b.y");
		expect(stateValueName({ reviewing: {} })).toBe("reviewing");
	});
});
