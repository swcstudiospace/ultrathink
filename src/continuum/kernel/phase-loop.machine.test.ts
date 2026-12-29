// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	PHASE_LIFECYCLES,
	PHASE_STATE_MATRIX,
	type PhaseLifecycle,
	type PhaseName,
} from "../../workflow/phase-loop.ts";
import { createPhaseLoopChart, isPhaseWalk, type PhaseLoopMove } from "./phase-loop.machine.ts";

const WALK: readonly PhaseName[] = ["Discuss", "Plan", "Execute", "Verify", "Ship"];
const OPEN = { id: "q", state: "open" };
const DONE = { id: "d", state: "done" };
const FAIL = { id: "a", result: "fail" } as const;
const PASS = { id: "b", result: "pass" } as const;

interface Facts {
	phaseOrder: PhaseName[];
	humanItems: { id: string; state: string }[];
	audits: { id: string; result: "pass" | "fail" }[];
	cleanedUpAt?: string;
}

/** Every combination of the facts a lifecycle depends on, with and without a checkpoint. */
function everyLoop(): { facts: Facts; paused: boolean }[] {
	const orders = [
		...WALK.map((_, index) => WALK.slice(0, index)),
		[...WALK],
		[...WALK.slice(0, 4), "Execute" as const],
		[...WALK.slice(0, 4), "Execute" as const, "Verify" as const],
	];
	return orders.flatMap((phaseOrder) =>
		[[], [OPEN], [DONE], [DONE, OPEN]].flatMap((humanItems) =>
			[[], [FAIL], [PASS], [FAIL, PASS]].flatMap((audits) =>
				[undefined, "2026-12-30T00:00:00.000Z"].flatMap((cleanedUpAt) =>
					[false, true].map((paused) => ({
						facts: { phaseOrder, humanItems, audits, ...(cleanedUpAt ? { cleanedUpAt } : {}) },
						paused,
					})),
				),
			),
		),
	);
}

/** The rule the loop used before the statechart, kept as the independent answer to compare with. */
function formerLifecycle({ phaseOrder, humanItems, audits, cleanedUpAt }: Facts, paused: boolean) {
	const last = phaseOrder.at(-1);
	if (cleanedUpAt !== undefined) return "cleaned-up";
	if (last === "Ship") return "completed";
	if (paused) return "paused";
	if (humanItems.some((item) => item.state === "open")) return "awaiting-decision";
	if (last === undefined) return "ready";
	if (last !== "Verify") {
		return { Discuss: "discussing", Plan: "planning", Execute: "executing" }[last];
	}
	const failed = audits.some((audit) => audit.result === "fail");
	return failed && !audits.some((audit) => audit.result === "pass") ? "blocked" : "verifying";
}

/** A loop in each lifecycle that a chart can be in, and the moves that name its matrix events. */
const IN: Partial<Record<PhaseLifecycle, { facts: Partial<Facts>; paused?: boolean }>> = {
	ready: { facts: {} },
	discussing: { facts: { phaseOrder: ["Discuss"] } },
	planning: { facts: { phaseOrder: ["Discuss", "Plan"] } },
	executing: { facts: { phaseOrder: ["Discuss", "Plan", "Execute"] } },
	verifying: { facts: { phaseOrder: WALK.slice(0, 4) } },
	"awaiting-decision": { facts: { phaseOrder: ["Discuss"], humanItems: [OPEN] } },
	blocked: { facts: { phaseOrder: WALK.slice(0, 4), audits: [FAIL] } },
	paused: { facts: { phaseOrder: ["Discuss"] }, paused: true },
	completed: { facts: { phaseOrder: [...WALK] } },
	"cleaned-up": { facts: { phaseOrder: [...WALK], cleanedUpAt: "2026-12-30T00:00:00.000Z" } },
};

function loopIn(lifecycle: PhaseLifecycle) {
	const at = IN[lifecycle];
	if (at === undefined) throw new Error(`no loop is in ${lifecycle}`);
	return createPhaseLoopChart(
		{ phaseOrder: [], humanItems: [], audits: [], ...at.facts },
		at.paused,
	);
}

/** `lifecycle` decides the audit result: a blocked loop stays blocked only when the audit fails again. */
function moveFor(event: string, lifecycle: PhaseLifecycle): PhaseLoopMove {
	const phase = /^attempt\((\w+)\)$/.exec(event)?.[1];
	if (phase !== undefined) return { type: "ATTEMPT", phase: phase as PhaseName };
	const moves: Record<string, PhaseLoopMove> = {
		confirmShip: { type: "CONFIRM_SHIP" },
		recordAudit: {
			type: "RECORD_AUDIT",
			id: "a",
			result: lifecycle === "blocked" ? "fail" : "pass",
		},
		"open(HTIL)": { type: "OPEN", id: "new" },
		"resolve(HTIL)": { type: "RESOLVE", id: OPEN.id },
		"escalate(HTIL)": { type: "ESCALATE", id: OPEN.id },
		restore: { type: "RESTORE" },
		cleanup: { type: "CLEANUP" },
	};
	const move = moves[event];
	if (move === undefined) throw new Error(`no move for ${event}`);
	return move;
}

const EVENTS = [
	...new Set(PHASE_LIFECYCLES.flatMap((from) => PHASE_STATE_MATRIX[from].map((row) => row.event))),
];

describe("phase loop statechart", () => {
	test("names the same lifecycle as the rule it replaced, for every combination of facts", () => {
		const loops = everyLoop();
		expect(loops.length).toBe(512);
		for (const { facts, paused } of loops) {
			expect({ facts, paused, is: createPhaseLoopChart(facts, paused).lifecycle() }).toEqual({
				facts,
				paused,
				is: formerLifecycle(facts, paused) as PhaseLifecycle,
			});
		}
	});

	test("takes every row of the published matrix to a destination that row allows", () => {
		for (const from of PHASE_LIFECYCLES) {
			for (const row of PHASE_STATE_MATRIX[from]) {
				const chart = loopIn(from);
				expect(chart.lifecycle()).toBe(from);
				expect(chart.send(moveFor(row.event, from))).toBe(true);
				expect(row.to).toContain(chart.lifecycle());
			}
		}
	});

	test("accepts beside the matrix only what the loop has always accepted", () => {
		const beside: Record<string, string[]> = {};
		for (const from of PHASE_LIFECYCLES) {
			if (from === "failed") continue;
			const listed = PHASE_STATE_MATRIX[from].map((row) => row.event);
			const extra = EVENTS.filter(
				(event) => !listed.includes(event) && loopIn(from).can(moveFor(event, from)),
			);
			if (extra.length > 0) beside[from] = extra;
		}
		expect(beside).toEqual({
			ready: ["recordAudit", "open(HTIL)"],
			discussing: ["recordAudit", "open(HTIL)"],
			planning: ["recordAudit", "open(HTIL)"],
			executing: ["recordAudit", "open(HTIL)"],
			"awaiting-decision": ["attempt(Plan)", "recordAudit", "open(HTIL)"],
			blocked: ["attempt(Execute)"],
			completed: ["open(HTIL)"],
			"cleaned-up": ["open(HTIL)"],
		});
	});

	test("a pause keeps the phase, the open question and the audit verdict", () => {
		const chart = createPhaseLoopChart({
			phaseOrder: WALK.slice(0, 4),
			humanItems: [OPEN],
			audits: [FAIL],
		});
		expect(chart.send({ type: "CHECKPOINT" })).toBe(true);
		expect(chart.lifecycle()).toBe("paused");
		expect(chart.send({ type: "RESOLVE", id: OPEN.id })).toBe(false);
		expect(chart.send({ type: "RESTORE" })).toBe(true);
		expect(chart.lifecycle()).toBe("awaiting-decision");
		expect(chart.send({ type: "RESOLVE", id: OPEN.id })).toBe(true);
		expect(chart.lifecycle()).toBe("blocked");
	});

	test("waits for a person until the last of several questions is settled", () => {
		const chart = createPhaseLoopChart();
		chart.send({ type: "OPEN", id: "one" });
		chart.send({ type: "OPEN", id: "two" });
		expect(chart.send({ type: "OPEN", id: "two" })).toBe(false);
		chart.send({ type: "RESOLVE", id: "one" });
		expect(chart.lifecycle()).toBe("awaiting-decision");
		chart.send({ type: "RESOLVE", id: "two" });
		expect(chart.lifecycle()).toBe("ready");
	});

	test("counts every audit of a record, also two with one id, until the id is recorded again", () => {
		const twice = [PASS, { id: PASS.id, result: "fail" }] as const;
		const chart = createPhaseLoopChart({
			phaseOrder: WALK.slice(0, 4),
			humanItems: [],
			audits: twice,
		});
		expect(chart.lifecycle()).toBe("verifying");
		chart.send({ type: "RECORD_AUDIT", id: PASS.id, result: "fail" });
		expect(chart.lifecycle()).toBe("blocked");
	});

	test("does not close over an open question", () => {
		const chart = createPhaseLoopChart({ phaseOrder: WALK.slice(0, 4), humanItems: [OPEN] });
		expect(chart.send({ type: "CONFIRM_SHIP" })).toBe(false);
		expect(chart.lifecycle()).toBe("awaiting-decision");
	});

	test("a phase walk starts at Discuss, may go back from Verify to Execute, and ends at Ship", () => {
		expect(isPhaseWalk([])).toBe(true);
		expect(isPhaseWalk(WALK)).toBe(true);
		expect(isPhaseWalk([...WALK.slice(0, 4), "Execute", "Verify", "Ship"])).toBe(true);
		for (const order of [
			["Plan"],
			["Discuss", "Execute"],
			[...WALK, "Discuss"],
			["Discuss", "Review"],
		]) {
			expect(isPhaseWalk(order as PhaseName[])).toBe(false);
		}
	});
});
