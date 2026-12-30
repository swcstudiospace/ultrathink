// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	continuumEnabled,
	deriveGraphId,
	deriveNodeId,
	mirrorEvent,
	receiptIdFor,
} from "./continuum-adapter.ts";
import { attemptPhase, confirmShip, open, recordAudit, resolve } from "./phase-loop.ts";
import type { AuditRecord, PhaseName } from "./phase-loop.ts";
import { fileStore } from "./phase-loop-store.ts";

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
		for (const phase of ["Discuss", "Plan", "Execute", "Verify", "Ship"] as const) {
			expect(deriveNodeId("g", phase)).not.toMatch(/[\s.]/);
		}
	});

	test("receipt ids are unique per phase visit", () => {
		expect(receiptIdFor("rt-1", "Plan")).toBe("rcpt-ut-rt-1-plan");
		expect(receiptIdFor("rt-1", "Execute", 1)).toBe("rcpt-ut-rt-1-execute-r1");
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

// A stand-in bendsql that keeps snapshots and receipts between calls, as the plane would.
const FAKE_BENDSQL = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const dir = import.meta.dir;
const query = process.argv[2].replace("--query=SET ROLE omega_plane; USE kanbanos_bridge; ", "");
appendFileSync(dir + "/argv.log", query + "\\n");
writeFileSync(dir + "/dsn", process.env.BENDSQL_DSN ?? "");
const db = existsSync(dir + "/db.json")
	? JSON.parse(readFileSync(dir + "/db.json", "utf8"))
	: { snapshots: {}, receipts: [], transitions: [] };
const values = [...query.matchAll(/'((?:''|\\\\.|[^'\\\\])*)'/g)].map((m) =>
	m[1].replace(/''|\\\\(.)/g, (_, c) => c ?? "'"),
);
if (query.startsWith("INSERT INTO continuum_receipts")) db.receipts.push(values[0]);
if (query.startsWith("SELECT receipt_id") && db.receipts.includes(values[0])) console.log(values[0]);
if (query.startsWith("INSERT INTO continuum_snapshots")) db.snapshots[values[0]] = values[6];
if (query.startsWith("SELECT snapshot") && db.snapshots[values[0]]) console.log(db.snapshots[values[0]]);
if (query.startsWith("INSERT INTO continuum_transitions")) {
	db.transitions.push(values[0].split("/")[1] + " " + values[3]);
}
writeFileSync(dir + "/db.json", JSON.stringify(db));
`;

/** Run `body` with the mirror on against stand-in binaries in a fresh directory. */
function withPlane(body: (dir: string) => void, python = "echo seq=1"): void {
	const dir = mkdtempSync(join(tmpdir(), "continuum-test-"));
	const script = (name: string, source: string) => {
		const path = join(dir, name);
		writeFileSync(path, source);
		chmodSync(path, 0o755);
		return path;
	};
	writeFileSync(join(dir, "pass"), "pw@only:in/env");
	const env = {
		CONTINUUM_ADAPTER: "on",
		CONTINUUM_BENDSQL: script("bendsql", FAKE_BENDSQL),
		CONTINUUM_PYTHON: script("python", `#!/bin/sh\n${python}\n`),
		CONTINUUM_PASS_FILE: join(dir, "pass"),
	};
	const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	Object.assign(process.env, env);
	try {
		body(dir);
	} finally {
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

const transitionsIn = (dir: string): string[] =>
	JSON.parse(readFileSync(join(dir, "db.json"), "utf8")).transitions;

const at = "2026-12-23T00:00:00.000Z";

describe("continuum adapter enabled path (vendored kernel, stand-in plane)", () => {
	test("only legal transitions with resolved evidence reach the ledger, and the password travels only in the encoded DSN", () => {
		withPlane((dir) => {
			const node = `test-${process.pid}/execute`;
			expect(mirrorEvent(node, { type: "GATE_APPROVE", at })).toMatchObject({ refused: true });
			expect(mirrorEvent(node, { type: "ACTIVATE", at })).toMatchObject({
				refused: false,
				toState: "active",
			});
			expect(
				mirrorEvent(node, { type: "LAND", at, evidenceRef: "ledger://receipts/none" }),
			).toMatchObject({ refused: true, why: expect.stringContaining("does not resolve") });
			mirrorEvent(node, { type: "HOLD", at, reason: "it's \\' held" });
			const argv = readFileSync(join(dir, "argv.log"), "utf8");
			expect(argv.match(/INSERT INTO continuum_transitions/g)).toHaveLength(2);
			expect(argv).toContain("'it''s \\\\'' held'");
			expect(argv).not.toContain("only");
			expect(readFileSync(join(dir, "dsn"), "utf8")).toContain(":pw%40only%3Ain%2Fenv@");
		});
	});

	test("a failed publish leaves the node's state recorded, so the event is not written twice", () => {
		withPlane((dir) => {
			const node = "g/plan";
			expect(mirrorEvent(node, { type: "ACTIVATE", at })).toMatchObject({
				refused: true,
				why: expect.stringContaining("mirror failed"),
			});
			expect(mirrorEvent(node, { type: "ACTIVATE", at })).toMatchObject({
				why: "machine refused ACTIVATE in state active",
			});
			expect(transitionsIn(dir)).toEqual(["plan active"]);
		}, "exit 1");
	});

	test("the phase loop's own commits drive one node per phase visit through rework, gate and ship", () => {
		withPlane((dir) => {
			const store = fileStore(join(dir, "loop"));
			const connected = () => true;
			const attempt = (phase: PhaseName) =>
				expect(
					attemptPhase(
						"rt",
						{
							phase,
							completeUpliftCount: 1,
							unansweredBlockingClarifications: 0,
							verificationCommand: "bun test",
							testRunId: "run-1",
						},
						connected,
						store,
					).accepted,
				).toBe(true);
			attempt("Discuss");
			attempt("Plan");
			attempt("Execute");
			open("rt", { id: "h1", owner: "ove" }, store);
			resolve(
				"rt",
				"h1",
				{ state: "done", evidenceId: "ev", resolvedBy: "ove", resolvedAt: at },
				store,
			);
			attempt("Verify");
			attempt("Execute");
			attempt("Verify");
			const audit: AuditRecord = {
				id: "a1",
				kind: "audit",
				result: "pass",
				recordedAt: at,
				evidenceRef: "ev-a1",
			};
			recordAudit("rt", audit, store);
			expect(
				confirmShip(
					"rt",
					{ afterVerify: true, audit, auditId: audit.id, evidenceRef: audit.evidenceRef },
					connected,
					store,
				).accepted,
			).toBe(true);
			// `<node> <state entered>`: the failed verify node is held by the rework, never landed.
			expect(transitionsIn(dir)).toEqual([
				"discuss active",
				"discuss landed",
				"plan active",
				"plan landed",
				"execute active",
				"execute gated",
				"execute active",
				"execute landed",
				"verify active",
				"verify held",
				"execute-r1 active",
				"execute-r1 landed",
				"verify-r1 active",
				"verify-r1 landed",
				"ship active",
				"ship landed",
			]);
		});
	}, 30_000);
});

describe("continuum publisher", () => {
	test("sends only the token from CONTINUUM_NATS_TOKEN_FILE", () => {
		const dir = mkdtempSync(join(tmpdir(), "continuum-pub-"));
		try {
			writeFileSync(
				join(dir, "nats.py"),
				`class _Ack:
    seq = 1
    stream = "s"
class _Js:
    async def publish(self, subject, data):
        return _Ack()
class _Nc:
    def jetstream(self):
        return _Js()
    async def close(self):
        pass
async def connect(url, **opts):
    print("token=" + opts["token"])
    return _Nc()
`,
			);
			writeFileSync(join(dir, "payload.json"), "{}");
			writeFileSync(join(dir, "token"), "from-file\n");
			const run = (env: Record<string, string>) =>
				Bun.spawnSync(
					[
						"python3",
						join(import.meta.dir, "continuum-publish.py"),
						"s",
						join(dir, "payload.json"),
					],
					{ env: { PATH: process.env.PATH ?? "", PYTHONPATH: dir, ...env } },
				);
			expect(run({ CONTINUUM_NATS_TOKEN_FILE: join(dir, "token") }).stdout.toString()).toContain(
				"token=from-file",
			);
			expect(run({}).stderr.toString()).toContain("CONTINUUM_NATS_TOKEN_FILE is not set");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("continuum adapter disabled behaviour", () => {
	test("mirrors refuse cleanly (never throw) when the adapter is off", () => {
		const before = process.env.CONTINUUM_ADAPTER;
		delete process.env.CONTINUUM_ADAPTER;
		try {
			const result = mirrorEvent("g/plan", { type: "ACTIVATE", at });
			expect(result).toMatchObject({ refused: true, why: "continuum adapter disabled" });
		} finally {
			if (before !== undefined) process.env.CONTINUUM_ADAPTER = before;
		}
	});
});

// Integration smoke: only runs when the Texas plane env is explicitly
// enabled (CONTINUUM_ADAPTER=on + CONTINUUM_SMOKE=1). Drives one node
// through ACTIVATE on a throwaway graph and reads its snapshot back.
const smoke = process.env.CONTINUUM_ADAPTER === "on" && process.env.CONTINUUM_SMOKE === "1";
describe.skipIf(!smoke)("continuum adapter integration smoke (plane)", () => {
	test("ACTIVATE mirrors to the ledger and snapshot", () => {
		process.env.CONTINUUM_GRAPH = `ut-smoke-${Date.now()}`;
		const node = deriveNodeId(deriveGraphId("smoke-rt"), "Discuss");
		const result = mirrorEvent(node, { type: "ACTIVATE", at: new Date().toISOString() });
		expect(result.refused).toBe(false);
		expect(result.toState).toBe("active");
	});
});
