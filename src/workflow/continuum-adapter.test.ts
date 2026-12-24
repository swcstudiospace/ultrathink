// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	continuumEnabled,
	currentPhaseOf,
	deriveGraphId,
	deriveNodeId,
	flushOutbox,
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

describe("continuum adapter enabled path (vendored kernel, stand-in plane)", () => {
	test("only legal transitions with resolved evidence reach the ledger, and the password never reaches argv", () => {
		const dir = mkdtempSync(join(tmpdir(), "continuum-test-"));
		const log = join(dir, "argv.log");
		const script = (name: string, body: string) => {
			const path = join(dir, name);
			writeFileSync(path, `#!/bin/sh\n${body}\n`);
			chmodSync(path, 0o755);
			return path;
		};
		writeFileSync(join(dir, "pass"), "pw-only-in-env");
		const env = {
			CONTINUUM_ADAPTER: "on",
			CONTINUUM_BENDSQL: script("bendsql", `printf '%s\\n' "$*" >> '${log}'`),
			CONTINUUM_PYTHON: script("python", "echo seq=1"),
			CONTINUUM_PASS_FILE: join(dir, "pass"),
		};
		const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
		Object.assign(process.env, env);
		try {
			expect(initContinuumAdapter(dir)).toBe(true);
			const node = `test-${process.pid}/execute`;
			const at = "2026-12-23T00:00:00.000Z";
			expect(mirrorEvent(node, { type: "GATE_APPROVE", at })).toMatchObject({ refused: true });
			expect(mirrorEvent(node, { type: "ACTIVATE", at })).toMatchObject({
				refused: false,
				toState: "active",
			});
			expect(
				mirrorEvent(node, { type: "LAND", at, evidenceRef: "ledger://receipts/none" }),
			).toMatchObject({ refused: true, why: expect.stringContaining("does not resolve") });
			const argv = readFileSync(log, "utf8");
			expect(argv.match(/INSERT INTO continuum_transitions/g)).toHaveLength(1);
			expect(argv).not.toContain("pw-only-in-env");
		} finally {
			for (const [key, value] of Object.entries(before)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		}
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
		expect(
			existsSync(join(stateDir, "continuum-outbox.jsonl"))
				? readFileSync(join(stateDir, "continuum-outbox.jsonl"), "utf8")
				: "",
		).toBe("");
	});
});

describe("continuum adapter outbox replay", () => {
	test("flushOutbox replays a write queued by an earlier run and empties the outbox", () => {
		const dir = mkdtempSync(join(tmpdir(), "continuum-replay-"));
		const log = join(dir, "argv.log");
		const script = (name: string, body: string) => {
			const path = join(dir, name);
			writeFileSync(path, `#!/bin/sh\n${body}\n`);
			chmodSync(path, 0o755);
			return path;
		};
		writeFileSync(join(dir, "pass"), "pw-only-in-env");
		const outbox = join(dir, "continuum-outbox.jsonl");
		writeFileSync(
			outbox,
			`${JSON.stringify({ op: "seedReceipt", args: { id: "r-1", tool: "t", outcome: "ok", detail: "d" } })}\n`,
		);
		const env = {
			CONTINUUM_ADAPTER: "on",
			CONTINUUM_BENDSQL: script("bendsql", `printf '%s\\n' "$*" >> '${log}'`),
			CONTINUUM_PYTHON: script("python", "echo seq=1"),
			CONTINUUM_PASS_FILE: join(dir, "pass"),
		};
		const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
		Object.assign(process.env, env);
		try {
			expect(initContinuumAdapter(dir)).toBe(true);
			expect(flushOutbox()).toEqual({ flushed: 1, remaining: 0 });
			expect(readFileSync(log, "utf8")).toContain("INSERT INTO continuum_receipts");
			expect(readFileSync(outbox, "utf8")).toBe("");
		} finally {
			for (const [key, value] of Object.entries(before)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
