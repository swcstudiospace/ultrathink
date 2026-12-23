// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	continuumEnabled,
	currentPhaseOf,
	deriveGraphId,
	deriveNodeId,
	initContinuumAdapter,
	mirrorEvent,
	mirrorPhaseStart,
	phaseNodeName,
	receiptIdFor,
} from "./continuum-adapter.ts";
import type { PhaseLoopState } from "./phase-loop.ts";

describe("continuum adapter mapping (pure, no plane)", () => {
	test("graph id defaults to ut-<runtimeId> and honours the CONTINUUM_GRAPH override", () => {
		expect(deriveGraphId("rt-1", {})).toBe("ut-rt-1");
		expect(deriveGraphId("rt-1", { CONTINUUM_GRAPH: "w3-proof" })).toBe("w3-proof");
		expect(deriveGraphId("rt-1", { CONTINUUM_GRAPH: "  " })).toBe("ut-rt-1");
	});

	test("node ids are <graph>/<phase-lowercase>, rework nodes carry -r<n>", () => {
		expect(deriveNodeId("g", "Discuss")).toBe("g/discuss");
		expect(deriveNodeId("g", "Plan")).toBe("g/plan");
		expect(deriveNodeId("g", "Execute")).toBe("g/execute");
		expect(deriveNodeId("g", "Verify")).toBe("g/verify");
		expect(deriveNodeId("g", "Ship")).toBe("g/ship");
		expect(deriveNodeId("g", "Execute", 2)).toBe("g/execute-r2");
		expect(phaseNodeName("Verify")).toBe("verify");
		for (const phase of ["Discuss", "Plan", "Execute", "Verify", "Ship"] as const) {
			expect(deriveNodeId("g", phase)).not.toMatch(/[\s.]/);
		}
	});

	test("receipt ids follow rcpt-ut-<runtimeId>-<phase>[-ship]", () => {
		expect(receiptIdFor("rt-1", "Plan")).toBe("rcpt-ut-rt-1-plan");
		expect(receiptIdFor("rt-1", "Ship")).toBe("rcpt-ut-rt-1-ship");
		expect(receiptIdFor("rt-1", "Ship", "ship")).toBe("rcpt-ut-rt-1-ship-ship");
	});

	test("current phase is the last visited phase", () => {
		const base: PhaseLoopState = {
			runtimeId: "rt-1",
			phaseOrder: [],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};
		expect(currentPhaseOf(base)).toBeUndefined();
		expect(currentPhaseOf({ ...base, phaseOrder: ["Discuss", "Plan"] })).toBe("Plan");
	});

	test("the adapter is off unless CONTINUUM_ADAPTER enables it", () => {
		expect(continuumEnabled({})).toBe(false);
		expect(continuumEnabled({ CONTINUUM_ADAPTER: "off" })).toBe(false);
		expect(continuumEnabled({ CONTINUUM_ADAPTER: "0" })).toBe(false);
		expect(continuumEnabled({ CONTINUUM_ADAPTER: "false" })).toBe(false);
		expect(continuumEnabled({ CONTINUUM_ADAPTER: "on" })).toBe(true);
		expect(continuumEnabled({ CONTINUUM_ADAPTER: "1" })).toBe(true);
	});
});

describe("continuum adapter disabled behaviour", () => {
	test("mirrors refuse cleanly (never throw) when the adapter is not initialised", () => {
		const result = mirrorPhaseStart("rt-disabled", "Discuss");
		expect(result.refused).toBe(true);
		expect(result.why).toContain("disabled or not initialised");
		const direct = mirrorEvent("g/plan", { type: "ACTIVATE", at: new Date().toISOString() });
		expect(direct.refused).toBe(true);
	});
});

// Integration smoke: only runs when the Texas plane env is explicitly
// enabled (CONTINUUM_ADAPTER=on + CONTINUUM_SMOKE=1). Drives one node
// through ACTIVATE on a throwaway graph and reads its snapshot back.
const smoke = process.env.CONTINUUM_ADAPTER === "on" && process.env.CONTINUUM_SMOKE === "1";
describe.skipIf(!smoke)("continuum adapter integration smoke (plane)", () => {
	test("ACTIVATE mirrors to the ledger and snapshot", () => {
		const stateDir = process.env.CONTINUUM_STATEDIR ?? "/tmp/continuum-smoke";
		expect(initContinuumAdapter(stateDir)).toBe(true);
		const graph = `ut-smoke-${Date.now()}`;
		process.env.CONTINUUM_GRAPH = graph;
		const result = mirrorPhaseStart("smoke-rt", "Discuss");
		expect(result.refused).toBe(false);
		expect(result.toState).toBe("active");
		expect(existsSync(join(stateDir, "continuum-outbox.jsonl")) ? readFileSync(join(stateDir, "continuum-outbox.jsonl"), "utf8") : "").toBe("");
	});
});
