// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expandGraphXml } from "../think/graph-expand.ts";
import {
	appendAuditLogToRecord,
	fileStore,
	isV3,
	migrateRecordToV2,
	migrateRecordToV3,
	type PhaseLoopRecord,
} from "./phase-loop-store.ts";
import {
	attemptPhase,
	clearReconcileResult,
	deriveLifecycle,
	isGraphPointerStale,
	phaseLoopStatus,
	resetPhaseLoopStateForTests,
	restorePhaseLoop,
	resumeLifecycle,
	setActiveGraphContext,
	setReconcileResult,
	type GraphStatePtr,
	type PhaseLoopState,
} from "./phase-loop.ts";

const STATE: PhaseLoopRecord = {
	runtimeId: "claude",
	phaseOrder: ["Discuss", "Plan", "Execute"],
	executeStarts: 1,
	shipStarts: 0,
	operatorConfirmations: 0,
	humanItems: [],
	schemaVersion: 3,
};

/** Returns values[index]; throws when it is missing, so an indexed read stays a string. */
function nth(values: readonly string[], index: number): string {
	const value = values[index];
	if (value === undefined) throw new Error(`no value at index ${index}`);
	return value;
}

describe("file phase loop store", () => {
	let root: string;
	let stateDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "phase-loop-store-"));
		stateDir = join(root, "state");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function recordFiles(): string[] {
		return readdirSync(stateDir).filter((name) => name.endsWith(".json"));
	}

	test("round trip returns the saved record", () => {
		fileStore(stateDir).save("claude", STATE);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record: STATE });
	});

	test("a record with a checkpoint round trips", () => {
		const record: PhaseLoopRecord = {
			...STATE,
			checkpoint: { reason: "kill", at: "2026-11-17T10:00:00.000Z" },
		};
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("a second save replaces the first and leaves no temp file behind", () => {
		const store = fileStore(stateDir);
		store.save("claude", STATE);
		store.save("claude", { ...STATE, executeStarts: 2 });
		const outcome = store.load("claude");
		expect(outcome.status === "found" && outcome.record.executeStarts).toBe(2);
		expect(readdirSync(stateDir)).toHaveLength(1);
	});

	test("a missing record is absent, including before the directory exists", () => {
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "absent" });
		fileStore(stateDir).save("claude", STATE);
		expect(fileStore(stateDir).load("other")).toEqual({ status: "absent" });
	});

	test("strict ISO: a date-only expiresAt quarantines on load", () => {
		const store = fileStore(stateDir);
		const record: PhaseLoopRecord = {
			...STATE,
			overrides: [
				{
					decisionId: "d1",
					owner: "a",
					decidedAt: "2026-11-17T10:00:00Z",
					reason: "r",
					expiresAt: "2026-11-18",
				},
			],
		};
		store.save("claude", record);
		expect(store.load("claude").status).toBe("quarantined");
	});

	test("strict ISO: canonical timestamps load; impossible dates quarantine", () => {
		const store = fileStore(stateDir);
		const canonical: PhaseLoopRecord = {
			...STATE,
			overrides: [
				{
					decisionId: "d1",
					owner: "a",
					decidedAt: "2026-11-17T10:00:00Z",
					reason: "r",
					expiresAt: "2026-11-18T10:00Z",
				},
			],
		};
		store.save("claude", canonical);
		expect(store.load("claude")).toEqual({ status: "found", record: canonical });
		const impossible: PhaseLoopRecord = {
			...STATE,
			runtimeId: "other",
			overrides: [
				{
					decisionId: "d1",
					owner: "a",
					decidedAt: "2026-11-17T10:00:00Z",
					reason: "r",
					expiresAt: "2026-13-18T10:00:00Z",
				},
			],
		};
		store.save("other", impossible);
		expect(store.load("other").status).toBe("quarantined");
	});

	test("strict ISO: a date-only HTIL createdAt quarantines on load", () => {
		const store = fileStore(stateDir);
		const record: PhaseLoopRecord = {
			...STATE,
			humanItems: [
				{
					id: "h1",
					owner: "a",
					state: "open",
					createdAt: "2026-11-17",
				},
			],
		};
		store.save("claude", record);
		expect(store.load("claude").status).toBe("quarantined");
	});

	test("phaseOrder longer than the canonical prefix quarantines on load", () => {
		const store = fileStore(stateDir);
		store.save("claude", {
			...STATE,
			phaseOrder: ["Discuss", "Plan", "Execute", "Verify", "Ship", "Ship"],
		});
		expect(store.load("claude").status).toBe("quarantined");
	});

	test("a corrupt record is quarantined: renamed aside, bytes kept, and the block is sticky", () => {
		const store = fileStore(stateDir);
		store.save("claude", STATE);
		const record = nth(recordFiles(), 0);
		writeFileSync(join(stateDir, record), "{not json");
		const outcome = store.load("claude");
		expect(outcome.status).toBe("quarantined");
		if (outcome.status !== "quarantined") throw new Error("expected a quarantined record");
		expect(readFileSync(outcome.quarantinedAs, "utf8")).toBe("{not json");
		expect(basename(outcome.quarantinedAs).startsWith(`${record}.corrupt-`)).toBe(true);
		expect(recordFiles()).toEqual([]);
		expect(store.load("claude")).toEqual({
			status: "quarantined",
			quarantinedAs: outcome.quarantinedAs,
		});
		expect(fileStore(stateDir).load("other")).toEqual({ status: "absent" });
	});

	test("a valid record written over a quarantined one is found, and the copy stays", () => {
		const store = fileStore(stateDir);
		store.save("claude", STATE);
		writeFileSync(join(stateDir, nth(recordFiles(), 0)), "{not json");
		const outcome = store.load("claude");
		if (outcome.status !== "quarantined") throw new Error("expected a quarantined record");
		store.save("claude", STATE);
		expect(store.load("claude")).toEqual({ status: "found", record: STATE });
		expect(readFileSync(outcome.quarantinedAs, "utf8")).toBe("{not json");
	});

	test("two quarantines of the same record keep both copies", () => {
		const store = fileStore(stateDir);
		const quarantined: string[] = [];
		for (let i = 0; i < 2; i++) {
			store.save("claude", STATE);
			writeFileSync(join(stateDir, nth(recordFiles(), 0)), `{not json ${i}`);
			const outcome = store.load("claude");
			if (outcome.status !== "quarantined") throw new Error("expected a quarantined record");
			quarantined.push(outcome.quarantinedAs);
		}
		const [first, second] = [nth(quarantined, 0), nth(quarantined, 1)];
		expect(first).not.toBe(second);
		expect(readFileSync(first, "utf8")).toBe("{not json 0");
		expect(readFileSync(second, "utf8")).toBe("{not json 1");
	});

	test("two concurrent quarantines of one corrupt record both report the copy that won the rename", () => {
		const store = fileStore(stateDir);
		store.save("claude", STATE);
		const corrupt = join(stateDir, nth(recordFiles(), 0));
		writeFileSync(corrupt, "{not json");
		const winner = `${corrupt}.corrupt-winner`;
		// The other load's rename wins: it moves the record aside, then this load's rename finds nothing at the path.
		const losing = fileStore(stateDir, {
			renameSync(from) {
				renameSync(from, winner);
				throw Object.assign(new Error(`ENOENT: no such file or directory, rename '${from}'`), {
					code: "ENOENT",
				});
			},
		});
		expect(losing.load("claude")).toEqual({ status: "quarantined", quarantinedAs: winner });
		expect(store.load("claude")).toEqual({ status: "quarantined", quarantinedAs: winner });
		expect(readFileSync(winner, "utf8")).toBe("{not json");
	});

	test("valid JSON of the wrong shape is quarantined, including a malformed checkpoint", () => {
		const store = fileStore(stateDir);
		const wrongShapes = [
			JSON.stringify({ runtimeId: "claude" }),
			JSON.stringify({ ...STATE, checkpoint: { reason: "sleep", at: "x" } }),
		];
		for (const bytes of wrongShapes) {
			store.save("claude", STATE);
			writeFileSync(join(stateDir, nth(recordFiles(), 0)), bytes);
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("unsupported schema versions quarantine the record", () => {
		const store = fileStore(stateDir);
		for (const schemaVersion of [0, 4, "1", "2", null]) {
			store.save("claude", STATE);
			writeFileSync(
				join(stateDir, nth(recordFiles(), 0)),
				JSON.stringify({ ...STATE, schemaVersion }),
			);
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("out-of-order or non-prefix phaseOrder records quarantine", () => {
		const store = fileStore(stateDir);
		const phaseOrders: string[][] = [
			["Plan"],
			["Discuss", "Ship"],
			["Verify", "Discuss"],
			["Discuss", "Plan", "Execute", "Verify", "Ship", "Discuss"],
		];
		for (const phaseOrder of phaseOrders) {
			store.save("claude", STATE);
			writeFileSync(
				join(stateDir, nth(recordFiles(), 0)),
				JSON.stringify({ ...STATE, phaseOrder }),
			);
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("unknown top-level fields and invalid transition lifecycles quarantine", () => {
		const store = fileStore(stateDir);
		const at = "2026-11-17T10:00:00.000Z";
		const malformed: unknown[] = [
			{ ...STATE, futureField: true },
			{
				...STATE,
				transitions: [
					{
						at,
						from: "staging",
						event: "attempt(Plan)",
						to: "planning",
						accepted: true,
						refusals: [],
					},
				],
			},
		];
		for (const record of malformed) {
			store.save("claude", STATE);
			writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify(record));
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("saveIfUnchanged only writes over the digest it was read from", () => {
		const store = fileStore(stateDir);
		store.save("claude", STATE);
		const digest = store.digest?.("claude");
		if (digest === undefined || store.saveIfUnchanged === undefined)
			throw new Error("fileStore provides digest and saveIfUnchanged");
		store.save("claude", { ...STATE, executeStarts: 9 });
		expect(store.saveIfUnchanged("claude", { ...STATE, executeStarts: 2 }, digest)).toBe(false);
		const current = store.load("claude");
		expect(current.status === "found" && current.record.executeStarts).toBe(9);
		const freshDigest = store.digest?.("claude");
		if (freshDigest === undefined) throw new Error("fileStore digest is present");
		expect(store.saveIfUnchanged("claude", { ...STATE, executeStarts: 2 }, freshDigest)).toBe(true);
		const saved = store.load("claude");
		expect(saved.status === "found" && saved.record.executeStarts).toBe(2);
	});

	test("a temp file left by a crash does not replace the record", () => {
		fileStore(stateDir).save("claude", STATE);
		const record = nth(recordFiles(), 0);
		writeFileSync(
			join(stateDir, `${record}.4242.deadbeef.tmp`),
			JSON.stringify({ ...STATE, executeStarts: 9 }),
		);
		writeFileSync(join(stateDir, `${record}.4243.partial.tmp`), '{"runtimeId":"clau');
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record: STATE });
	});

	test("the directory is created 0o700 and the record is written 0o600", () => {
		fileStore(stateDir).save("claude", STATE);
		expect(statSync(stateDir).mode & 0o777).toBe(0o700);
		expect(statSync(join(stateDir, nth(recordFiles(), 0))).mode & 0o777).toBe(0o600);
	});

	test("save throws when the directory cannot be written", () => {
		const blocker = join(root, "blocker");
		writeFileSync(blocker, "a file, not a directory");
		expect(() => fileStore(join(blocker, "state")).save("claude", STATE)).toThrow();
	});

	test("load throws on an I/O failure other than a missing file", () => {
		const blocker = join(root, "blocker");
		writeFileSync(blocker, "a file, not a directory");
		expect(() => fileStore(join(blocker, "state")).load("claude")).toThrow();
	});

	test("humanItems round trip in every state", () => {
		const record: PhaseLoopRecord = {
			...STATE,
			humanItems: [
				{ id: "h1", owner: "alice", state: "open" },
				{ id: "h2", owner: "bob", state: "done", evidenceId: "e1" },
				{ id: "h3", owner: "carol", state: "deferred", decisionId: "d1" },
			],
		};
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("budget exits on HTIL entries round trip (UT-9)", () => {
		const record: PhaseLoopRecord = {
			...STATE,
			humanItems: [
				{
					id: "budget:node-a",
					owner: "operator",
					state: "done",
					evidenceId: "e1",
					budgetExit: { kind: "extension", tokenLimit: 2000 },
				},
				{
					id: "budget:node-b",
					owner: "operator",
					state: "done",
					evidenceId: "e2",
					budgetExit: { kind: "scope-cut", decisionId: "d1" },
				},
			],
		};
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("malformed budget exits quarantine the record (UT-9)", () => {
		const store = fileStore(stateDir);
		const malformed: unknown[] = [
			[{ id: "budget:n", owner: "operator", state: "done", budgetExit: { kind: "extension" } }],
			[
				{
					id: "budget:n",
					owner: "operator",
					state: "done",
					budgetExit: { kind: "extension", tokenLimit: -5 },
				},
			],
			[
				{
					id: "budget:n",
					owner: "operator",
					state: "done",
					budgetExit: { kind: "extension", tokenLimit: 10, decisionId: "d1" },
				},
			],
			[{ id: "budget:n", owner: "operator", state: "done", budgetExit: { kind: "scope-cut" } }],
			[
				{
					id: "budget:n",
					owner: "operator",
					state: "done",
					budgetExit: { kind: "scope-cut", decisionId: "  " },
				},
			],
			[{ id: "budget:n", owner: "operator", state: "done", budgetExit: { kind: "refund" } }],
		];
		for (const humanItems of malformed) {
			store.save("claude", STATE);
			writeFileSync(
				join(stateDir, nth(recordFiles(), 0)),
				JSON.stringify({ ...STATE, humanItems }),
			);
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("a record without humanItems, written before phase 111, loads with an empty list", () => {
		fileStore(stateDir).save("claude", STATE);
		writeFileSync(
			join(stateDir, nth(recordFiles(), 0)),
			JSON.stringify({
				runtimeId: "claude",
				phaseOrder: ["Discuss", "Plan", "Execute"],
				executeStarts: 1,
				shipStarts: 0,
				operatorConfirmations: 0,
			}),
		);
		expect(fileStore(stateDir).load("claude")).toEqual({
			status: "found",
			record: { ...STATE, schemaVersion: 3, preconditionOutcomes: {} },
		});
	});

	test("a record with a correlationId round trips", () => {
		const record: PhaseLoopRecord = { ...STATE, correlationId: "corr_m3k7qx9a1_2b8f" };
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("a record without correlationId loads with no correlationId key", () => {
		fileStore(stateDir).save("claude", STATE);
		const outcome = fileStore(stateDir).load("claude");
		expect(outcome).toEqual({ status: "found", record: STATE });
		if (outcome.status !== "found") throw new Error("expected a stored record");
		expect("correlationId" in outcome.record).toBe(false);
	});

	test("a blank or non-string correlationId quarantines the record", () => {
		const store = fileStore(stateDir);
		const malformed: unknown[] = [
			{ ...STATE, correlationId: "" },
			{ ...STATE, correlationId: "   " },
			{ ...STATE, correlationId: 42 },
		];
		for (const record of malformed) {
			store.save("claude", STATE);
			writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify(record));
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("malformed HTIL entries quarantine the record", () => {
		const store = fileStore(stateDir);
		const malformed: unknown[] = [
			"none",
			[{ id: "h1", owner: "alice", state: "pending" }],
			[{ id: 3, owner: "alice", state: "open" }],
			[{ id: "h1", owner: "alice", state: "done", evidenceId: 7 }],
			[{ id: "h1", owner: "alice", state: "open", decisionId: null }],
		];
		for (const humanItems of malformed) {
			store.save("claude", STATE);
			writeFileSync(
				join(stateDir, nth(recordFiles(), 0)),
				JSON.stringify({ ...STATE, humanItems }),
			);
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("a closedBy record round trips", () => {
		const record: PhaseLoopRecord = {
			...STATE,
			closedBy: { kind: "override", recordId: "d1", recordedAt: "2026-11-17T10:00:00.000Z" },
		};
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("a malformed closedBy quarantines the record", () => {
		const store = fileStore(stateDir);
		const at = "2026-11-17T10:00:00.000Z";
		const malformed: unknown[] = [
			null,
			{ kind: "pass", recordId: "audit-1", recordedAt: at },
			{ kind: "audit", recordId: 7, recordedAt: at },
			{ kind: "audit", recordId: "audit-1" },
		];
		for (const closedBy of malformed) {
			store.save("claude", STATE);
			writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify({ ...STATE, closedBy }));
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("audits, overrides, and resolution metadata round trip", () => {
		const at = "2026-11-17T10:00:00.000Z";
		const record: PhaseLoopRecord = {
			...STATE,
			humanItems: [
				{
					id: "h1",
					owner: "alice",
					state: "done",
					evidenceId: "e1",
					resolvedBy: "alice",
					resolvedAt: at,
				},
			],
			audits: [{ id: "review:abc", kind: "validation", result: "pass", recordedAt: at }],
			overrides: [{ decisionId: "override:abc", owner: "alice", decidedAt: at, reason: "ship" }],
		};
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("malformed audits or overrides quarantine the record", () => {
		const store = fileStore(stateDir);
		const at = "2026-11-17T10:00:00.000Z";
		const malformed: Record<string, unknown>[] = [
			{ audits: [{ id: "review:abc", kind: "validation", result: "maybe", recordedAt: at }] },
			{ audits: [{ id: 7, kind: "audit", result: "pass", recordedAt: at }] },
			{ audits: "none" },
			{ overrides: [{ decisionId: "d1", owner: "alice", decidedAt: at }] },
		];
		for (const fields of malformed) {
			store.save("claude", STATE);
			writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify({ ...STATE, ...fields }));
			expect(store.load("claude").status).toBe("quarantined");
		}
	});
	test("a non-string evidenceRef quarantines the record", () => {
		const store = fileStore(stateDir);
		const at = "2026-11-17T10:00:00.000Z";
		const base = { id: "audit-1", kind: "audit", result: "pass", recordedAt: at };
		const malformed: unknown[] = [
			{ ...base, evidenceRef: 42 },
			{ ...base, evidenceRef: null },
			{ ...base, evidenceRef: { ref: "ev-1" } },
			{ ...base, evidenceRef: ["ev-1"] },
			{ ...base, evidenceRef: "ev-1", futureField: true },
		];
		for (const audit of malformed) {
			store.save("claude", STATE);
			writeFileSync(
				join(stateDir, nth(recordFiles(), 0)),
				JSON.stringify({ ...STATE, audits: [audit] }),
			);
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("a string evidenceRef round trips", () => {
		const at = "2026-11-17T10:00:00.000Z";
		const record: PhaseLoopRecord = {
			...STATE,
			audits: [
				{ id: "audit-1", kind: "audit", result: "pass", recordedAt: at, evidenceRef: "ev-1" },
			],
		};
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("a non-ISO resolvedAt quarantines the record", () => {
		const store = fileStore(stateDir);
		const done = { id: "h1", owner: "alice", state: "done", evidenceId: "e1", resolvedBy: "alice" };
		const malformed: unknown[] = [
			{ ...done, resolvedAt: "not-a-date" },
			{ ...done, resolvedAt: "" },
			{ ...done, resolvedAt: 123 },
			{ ...done, resolvedAt: null },
		];
		for (const entry of malformed) {
			store.save("claude", STATE);
			writeFileSync(
				join(stateDir, nth(recordFiles(), 0)),
				JSON.stringify({ ...STATE, humanItems: [entry] }),
			);
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("valid legacy schemaVersion 1 records still load via the migration path", () => {
		const at = "2026-11-17T10:00:00.000Z";
		// Pre-evidenceRef audit (no evidenceRef) and pre-resolvedAt HTIL entry
		// (no resolvedAt): both optional on legacy records, so they must load.
		const legacy = {
			...STATE,
			schemaVersion: 1 as const,
			audits: [{ id: "audit-1", kind: "audit" as const, result: "pass" as const, recordedAt: at }],
			humanItems: [
				{ id: "h1", owner: "alice", state: "done" as const, evidenceId: "e1" },
				{
					id: "h2",
					owner: "bob",
					state: "done" as const,
					evidenceId: "e2",
					resolvedBy: "bob",
					resolvedAt: at,
				},
			],
		};
		fileStore(stateDir).save("claude", STATE);
		writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify(legacy));
		expect(fileStore(stateDir).load("claude")).toEqual({
			status: "found",
			record: { ...legacy, schemaVersion: 3, preconditionOutcomes: {} },
		});
	});

	test("P3 transition counters and transition provenance round trip", () => {
		const at = "2026-11-17T10:00:00.000Z";
		const record = {
			...STATE,
			transitionSeq: 3,
			transitionStats: { attempts: 3, accepted: 2, refused: 1 },
			transitions: [
				{
					at,
					from: "ready",
					event: "attempt(Discuss)",
					to: "discussing",
					accepted: true,
					refusals: [],
					seq: 1,
					source: "omp",
					traceId: "trace-1",
					refusalCodes: [],
				},
				{
					at,
					from: "discussing",
					event: "attempt(Plan)",
					to: "planning",
					accepted: true,
					refusals: [],
					seq: 2,
					source: "direct",
					refusalCodes: [],
				},
				{
					at,
					from: "planning",
					event: "attempt(Execute)",
					to: "planning",
					accepted: false,
					refusals: ["not connected"],
					seq: 3,
					source: "ship",
					traceId: "trace-3",
					refusalCodes: ["not-connected"],
				},
			],
			cleanedUpReason: "done",
		} as PhaseLoopRecord;
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("legacy v1 transitions migrate to v3 on load without rewriting the file", () => {
		const at = "2026-11-17T10:00:00.000Z";
		const legacy: PhaseLoopRecord = {
			...STATE,
			schemaVersion: 1,
			transitions: [
				{
					at,
					from: "ready",
					event: "attempt(Discuss)",
					to: "discussing",
					accepted: true,
					refusals: [],
				},
			],
		};
		fileStore(stateDir).save("claude", STATE);
		writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify(legacy));

		const outcome = fileStore(stateDir).load("claude");
		const [first] = legacy.transitions ?? [];
		if (first === undefined) throw new Error("legacy transition is present");
		expect(outcome).toEqual({
			status: "found",
			record: {
				...legacy,
				schemaVersion: 3,
				transitionSeq: 1,
				transitionStats: { attempts: 1, accepted: 1, refused: 0 },
				transitions: [{ ...first, refusalCodes: [] }],
				preconditionOutcomes: {},
			},
		});
	});

	test("partial P3 fields round trip", () => {
		const at = "2026-11-17T10:00:00.000Z";
		const base = {
			at,
			from: "ready",
			event: "attempt(Discuss)",
			to: "discussing",
			accepted: true,
			refusals: [] as string[],
		};
		const cases: Record<string, unknown>[] = [
			{ transitionSeq: 0 },
			{ transitionStats: { attempts: 0, accepted: 0, refused: 0 } },
			{
				transitions: [{ ...base, seq: 0, source: "omp", traceId: "t", refusalCodes: ["a"] }],
				transitionSeq: 1,
				transitionStats: { attempts: 1, accepted: 1, refused: 0 },
			},
			{ transitionSeq: 2, transitionStats: { attempts: 2, accepted: 1, refused: 1 } },
		];
		for (const fields of cases) {
			const record = { ...STATE, ...fields } as PhaseLoopRecord;
			fileStore(stateDir).save("claude", record);
			expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
		}
	});

	test("malformed P3 fields quarantine the record", () => {
		const store = fileStore(stateDir);
		const at = "2026-11-17T10:00:00.000Z";
		const base = {
			at,
			from: "ready",
			event: "attempt(Discuss)",
			to: "discussing",
			accepted: true,
			refusals: [] as string[],
		};
		const malformed: Record<string, unknown>[] = [
			{ futureField: true, transitionSeq: 1 },
			{ transitionSeq: -1 },
			{ transitionSeq: 1.5 },
			{ transitionSeq: "3" },
			{ transitionStats: null },
			{ transitionStats: { attempts: -1, accepted: 0, refused: 0 } },
			{ transitionStats: { attempts: 2, accepted: 1, refused: 0 } },
			{ transitionStats: { attempts: 1, accepted: 1 } },
			{ transitionStats: { attempts: 3, accepted: 2, refused: 1 }, transitionSeq: 2 },
			{
				transitionStats: { attempts: 1, accepted: 1, refused: 0 },
				transitions: [base, { ...base, seq: 2 }],
			},
			{ transitions: [{ ...base, seq: -1 }] },
			{ transitions: [{ ...base, seq: 0.5 }] },
			{ transitions: [{ ...base, source: "cli" }] },
			{ transitions: [{ ...base, traceId: "" }] },
			{ transitions: [{ ...base, traceId: "   " }] },
			{ transitions: [{ ...base, refusalCodes: "x" }] },
			{ transitions: [{ ...base, refusalCodes: [7] }] },
			{ transitions: [{ ...base, refusalCodes: [""] }] },
			{ transitions: [{ ...base, seq: 5 }], transitionSeq: 3 },
		];
		for (const fields of malformed) {
			store.save("claude", STATE);
			writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify({ ...STATE, ...fields }));
			expect(store.load("claude").status).toBe("quarantined");
		}
	});
	test("P4 HTIL fields round trip", () => {
		const record = {
			...STATE,
			humanItems: [
				{
					id: "h1",
					owner: "alice",
					state: "open",
					createdAt: "2026-11-17T10:00:00.000Z",
					dueAt: "2026-11-17T14:00:00.000Z",
					severity: "critical",
					escalatedTo: "bob",
					escalationCount: 2,
				},
				{
					id: "h2",
					owner: "carol",
					state: "open",
					createdAt: "2026-11-17T10:00:00.000Z",
					dueAt: "2026-11-18T10:00:00.000Z",
					severity: "high",
					escalationCount: 0,
				},
			],
		} as PhaseLoopRecord;
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("legacy HTIL entries without P4 fields load unchanged", () => {
		const legacy: PhaseLoopRecord = {
			...STATE,
			humanItems: [{ id: "h1", owner: "alice", state: "done", evidenceId: "e1" }],
		};
		fileStore(stateDir).save("claude", STATE);
		writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify(legacy));
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record: legacy });
	});

	test("malformed P4 HTIL fields quarantine the record", () => {
		const store = fileStore(stateDir);
		const at = "2026-11-17T10:00:00.000Z";
		const open = { id: "h1", owner: "alice", state: "open" };
		const malformed: unknown[] = [
			[{ ...open, createdAt: 123 }],
			[{ ...open, createdAt: "" }],
			[{ ...open, createdAt: "not-a-date" }],
			[{ ...open, dueAt: null }],
			[{ ...open, dueAt: "not-a-date" }],
			[{ ...open, severity: "urgent" }],
			[{ ...open, severity: "LOW" }],
			[{ ...open, severity: 1 }],
			[{ ...open, escalatedTo: "" }],
			[{ ...open, escalatedTo: "   " }],
			[{ ...open, escalatedTo: 7 }],
			[{ ...open, escalationCount: -1 }],
			[{ ...open, escalationCount: 1.5 }],
			[{ ...open, escalationCount: "2" }],
			[{ ...open, futureField: true }],
			[{ ...open, createdAt: at, severity: "normal", escalationCount: null }],
		];
		for (const humanItems of malformed) {
			store.save("claude", STATE);
			writeFileSync(
				join(stateDir, nth(recordFiles(), 0)),
				JSON.stringify({ ...STATE, humanItems }),
			);
			expect(store.load("claude").status).toBe("quarantined");
		}
	});
	test("override decisions with quorum, expiry, and revocation fields round trip", () => {
		const at = "2026-11-17T10:00:00.000Z";
		const record: PhaseLoopRecord = {
			...STATE,
			overrides: [
				{
					decisionId: "override:abc",
					owner: "alice",
					decidedAt: at,
					reason: "ship",
					expiresAt: "2026-11-18T00:00:00.000Z",
					quorumRequired: 2,
					approvals: ["alice", "bob"],
				},
				{
					decisionId: "override:revoked",
					owner: "alice",
					decidedAt: at,
					reason: "stale",
					revokedAt: at,
					revokedBy: "alice",
					revokeReason: "superseded",
				},
			],
		};
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("a legacy override without new fields loads unchanged", () => {
		const legacy = {
			...STATE,
			overrides: [
				{ decisionId: "d1", owner: "alice", decidedAt: "2026-11-17T10:00:00.000Z", reason: "ship" },
			],
		};
		fileStore(stateDir).save("claude", STATE);
		writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify(legacy));
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record: legacy });
	});

	test("malformed quorum, expiry, or revocation fields quarantine the record", () => {
		const store = fileStore(stateDir);
		const at = "2026-11-17T10:00:00.000Z";
		const base = { decisionId: "d1", owner: "alice", decidedAt: at, reason: "ship" };
		const malformed: unknown[] = [
			{ ...base, expiresAt: 7 },
			{ ...base, expiresAt: "" },
			{ ...base, expiresAt: "not-a-date" },
			{ ...base, quorumRequired: 0 },
			{ ...base, quorumRequired: -2 },
			{ ...base, quorumRequired: 1.5 },
			{ ...base, quorumRequired: "2" },
			{ ...base, approvals: "alice" },
			{ ...base, approvals: ["alice", 7] },
			{ ...base, approvals: ["alice", " "] },
			{ ...base, approvals: [""] },
			{ ...base, revokedAt: at },
			{ ...base, revokedBy: "alice" },
			{ ...base, revokeReason: "stale" },
			{ ...base, revokedAt: at, revokedBy: "alice" },
			{ ...base, revokedAt: "not-a-date", revokedBy: "alice", revokeReason: "stale" },
			{ ...base, revokedAt: at, revokedBy: " ", revokeReason: "stale" },
			{ ...base, revokedAt: at, revokedBy: "alice", revokeReason: "" },
		];
		for (const override of malformed) {
			store.save("claude", STATE);
			writeFileSync(
				join(stateDir, nth(recordFiles(), 0)),
				JSON.stringify({ ...STATE, overrides: [override] }),
			);
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("per-record saves leave other records alone and no guard residue", () => {
		const store = fileStore(stateDir);
		const a: PhaseLoopRecord = { ...STATE, runtimeId: "a" };
		const b: PhaseLoopRecord = { ...STATE, runtimeId: "b" };
		store.save("a", a);
		store.save("b", b);
		store.save("a", { ...a, executeStarts: 2 });
		expect(store.load("a")).toEqual({ status: "found", record: { ...a, executeStarts: 2 } });
		expect(store.load("b")).toEqual({ status: "found", record: b });
		expect(
			readdirSync(stateDir).filter((name) => name.includes("guard") || name.includes("lock")),
		).toEqual([]);
	});

	test("saveIfUnchanged refuses a stale digest and commits a fresh one", () => {
		const store = fileStore(stateDir);
		store.save("claude", STATE);
		const digest = store.digest?.("claude");
		expect(store.saveIfUnchanged?.("claude", { ...STATE, executeStarts: 2 }, "stale")).toBe(false);
		expect(store.saveIfUnchanged?.("claude", { ...STATE, executeStarts: 2 }, digest)).toBe(true);
		expect(store.load("claude")).toEqual({
			status: "found",
			record: { ...STATE, executeStarts: 2 },
		});
	});

	test("schema v1 and v2 records dual-read as v3", () => {
		const at = "2026-11-17T10:00:00.000Z";
		const transitions: NonNullable<PhaseLoopRecord["transitions"]> = [
			{
				at,
				from: "ready",
				event: "attempt(Discuss)",
				to: "discussing",
				accepted: true,
				refusals: [] as string[],
			},
		];
		const v1 = { ...STATE, schemaVersion: 1, transitions };
		const firstTransition = transitions[0];
		if (firstTransition === undefined) throw new Error("no transition at index 0");
		const v2 = {
			...STATE,
			schemaVersion: 2,
			transitionSeq: 1,
			transitionStats: { attempts: 1, accepted: 1, refused: 0 },
			transitions: [{ ...firstTransition, refusalCodes: [] as string[] }],
		};
		const v3 = { ...v2, schemaVersion: 3, preconditionOutcomes: {} as Record<string, never> };
		for (const seed of [v1, v2]) {
			fileStore(stateDir).save("claude", STATE);
			writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify(seed));
			const outcome = fileStore(stateDir).load("claude");
			expect(outcome).toEqual({ status: "found", record: v3 });
		}
	});

	test("migrateRecordToV2 derives counters, stamps v2, and leaves domain fields alone", () => {
		const at = "2026-11-17T10:00:00.000Z";
		const stored: PhaseLoopRecord = {
			...STATE,
			schemaVersion: 1,
			checkpoint: { reason: "pause", at },
			runtimeSessionId: "claude",
			transitions: [
				{
					at,
					from: "ready",
					event: "attempt(Discuss)",
					to: "discussing",
					accepted: true,
					refusals: [],
				},
				{
					at,
					from: "discussing",
					event: "attempt(Plan)",
					to: "discussing",
					accepted: false,
					refusals: ["Plan is not the next phase"],
				},
			],
		};
		const frozen = JSON.stringify(stored);
		const migrated = migrateRecordToV2(stored);
		expect(migrated.schemaVersion).toBe(2);
		expect(migrated.transitionStats).toEqual({ attempts: 2, accepted: 1, refused: 1 });
		expect(migrated.transitionSeq).toBe(2);
		expect(migrated.transitionStats?.attempts).toBe(migrated.transitionSeq);
		expect(migrated.checkpoint).toEqual({ reason: "pause", at });
		expect(migrated.transitions?.map((item) => item.refusalCodes)).toEqual([
			[],
			["PHASE_NOT_NEXT"],
		]);
		const { schemaVersion, transitionStats, transitionSeq, transitions, ...domain } = migrated;
		const {
			schemaVersion: _v,
			transitions: _t,
			...storedDomain
		} = stored as unknown as Record<string, unknown>;
		expect(storedDomain).toEqual(domain);
		expect(JSON.stringify(stored)).toBe(frozen);
		expect(migrateRecordToV2(migrated)).toEqual(migrated);
	});

	test("load migrates in memory only: the file is untouched until the next save", () => {
		const legacy: PhaseLoopRecord = { ...STATE };
		delete (legacy as unknown as Record<string, unknown>).schemaVersion;
		fileStore(stateDir).save("claude", legacy);
		const path = join(stateDir, nth(recordFiles(), 0));
		const before = readFileSync(path, "utf8");
		const first = fileStore(stateDir).load("claude");
		const second = fileStore(stateDir).load("claude");
		expect(first).toEqual(second);
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(JSON.parse(before).schemaVersion).toBeUndefined();
		if (first.status !== "found") throw new Error("expected a found record");
		expect(first.record.schemaVersion).toBe(3);
	});
	describe("graph state pointer (spike A)", () => {
		const AT = "2026-11-17T10:00:00.000Z";
		const GRAPH_ID = "gsd-n6-18-plugin-connection";

		function jointCommit(runtimeId: string, commit: (pointer: GraphStatePtr) => boolean) {
			return attemptPhase(
				runtimeId,
				{ phase: "Discuss", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
				() => true,
				fileStore(stateDir),
				{
					at: AT,
					graph: { graphId: GRAPH_ID, graphDigest: "abc123", commit },
				},
			);
		}

		test("joint commit writes the pointer and graphId with no quarantine on load", () => {
			const seen: GraphStatePtr[] = [];
			const outcome = jointCommit("claude", (pointer) => {
				seen.push(pointer);
				return true;
			});
			expect(outcome.accepted).toBe(true);
			expect(seen).toEqual([{ graphId: GRAPH_ID, loopSeq: 1, at: AT, graphDigest: "abc123" }]);
			const loaded = fileStore(stateDir).load("claude");
			if (loaded.status !== "found") throw new Error("expected a found record");
			expect(loaded.record.graphId).toBe(GRAPH_ID);
			expect(loaded.record.transitionSeq).toBe(1);
			expect(loaded.record.transitions?.at(-1)?.graphPtr).toEqual({
				graphId: GRAPH_ID,
				loopSeq: 1,
				at: AT,
				graphDigest: "abc123",
			});
		});

		test("skew omits the pointer but keeps the loop transition", () => {
			const store = fileStore(stateDir);
			const commits: Array<(pointer: GraphStatePtr) => boolean> = [
				() => false,
				() => {
					throw new Error("graph store down");
				},
			];
			commits.forEach((commit, index) => {
				const runtimeId = `claude-${index}`;
				const outcome = attemptPhase(
					runtimeId,
					{ phase: "Discuss", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
					() => true,
					store,
					{ at: AT, graph: { graphId: GRAPH_ID, graphDigest: "abc123", commit } },
				);
				expect(outcome.accepted).toBe(true);
				const loaded = store.load(runtimeId);
				if (loaded.status !== "found") throw new Error("expected a found record");
				expect(loaded.record.phaseOrder).toEqual(["Discuss"]);
				expect(loaded.record.graphId).toBe(GRAPH_ID);
				expect(loaded.record.transitions?.at(-1)?.graphPtr).toBeUndefined();
			});
		});

		test("digest-mismatch resume is BLOCKED; match resumes the derived lifecycle", () => {
			const store = fileStore(stateDir);
			expect(jointCommit("claude", () => true).accepted).toBe(true);
			const report = restorePhaseLoop(store, "claude");
			if (!report.restored) throw new Error("expected a restored record");
			expect(deriveLifecycle(report.state, report.checkpoint)).toBe("discussing");
			expect(isGraphPointerStale(report.state, () => "abc123")).toBe(false);
			expect(resumeLifecycle(report.state, report.checkpoint, () => "abc123")).toBe("discussing");
			expect(isGraphPointerStale(report.state, () => "def456")).toBe(true);
			expect(isGraphPointerStale(report.state, () => undefined)).toBe(true);
			expect(resumeLifecycle(report.state, report.checkpoint, () => "def456")).toBe("blocked");
			expect(resumeLifecycle(report.state, report.checkpoint)).toBe("discussing");
		});

		test("graphId and pointers round trip through the file store", () => {
			const record = {
				...STATE,
				graphId: GRAPH_ID,
				transitionSeq: 1,
				transitionStats: { attempts: 1, accepted: 1, refused: 0 },
				transitions: [
					{
						at: AT,
						from: "ready",
						event: "attempt(Discuss)",
						to: "discussing",
						accepted: true,
						refusals: [],
						refusalCodes: [],
						graphPtr: { graphId: GRAPH_ID, loopSeq: 1, at: AT, graphDigest: "abc123" },
					},
				],
			} as PhaseLoopRecord;
			fileStore(stateDir).save("claude", record);
			expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
		});

		test("malformed graphId or pointers quarantine the record", () => {
			const store = fileStore(stateDir);
			const base = {
				at: AT,
				from: "ready",
				event: "attempt(Discuss)",
				to: "discussing",
				accepted: true,
				refusals: [],
			};
			const malformed: unknown[] = [
				{ ...STATE, graphId: "" },
				{ ...STATE, graphId: "   " },
				{ ...STATE, graphId: 7 },
				{ ...STATE, transitions: [{ ...base, graphPtr: null }] },
				{ ...STATE, transitions: [{ ...base, graphPtr: { graphId: "", loopSeq: 1, at: AT } }] },
				{
					...STATE,
					transitions: [{ ...base, graphPtr: { graphId: GRAPH_ID, loopSeq: -1, at: AT } }],
				},
				{
					...STATE,
					transitions: [
						{ ...base, graphPtr: { graphId: GRAPH_ID, loopSeq: 1, at: AT, future: true } },
					],
				},
				{
					...STATE,
					transitions: [
						{ ...base, graphPtr: { graphId: GRAPH_ID, loopSeq: 1, at: AT, graphDigest: "" } },
					],
				},
			];
			for (const fields of malformed) {
				store.save("claude", STATE);
				writeFileSync(join(stateDir, nth(recordFiles(), 0)), JSON.stringify(fields));
				expect(store.load("claude").status).toBe("quarantined");
			}
		});
	});

	describe("ambient graph context (Wave C wiring)", () => {
		const AT = "2026-11-17T10:00:00.000Z";
		const GRAPH_ID = "gsd-wire-test";
		const WIRE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GRAPH_OF_THOUGHT id="gsd-wire-test" version="1">
  <NODE id="n2" kind="decompose" stateBinding="planning">
    <QUESTION>What is the boundary?</QUESTION>
    <RATIONALE>One module owns the FSM.</RATIONALE>
    <CONCLUSION>Split states, events, guards out.</CONCLUSION>
  </NODE>
  <NODE id="n1" kind="understand">
    <QUESTION>What exists today?</QUESTION>
    <DEPENDS_ON></DEPENDS_ON>
    <RATIONALE>Read the loop first.</RATIONALE>
    <CONCLUSION>Phase loop has no graphId.</CONCLUSION>
  </NODE>
  <EDGE from="n1" to="n2" guard="state_persisted(n1)" />
  <EDGE from="n2" to="merged" guard="verified" />
  <TERMINAL id="merged" />
  <TERMINAL id="failed" />
</GRAPH_OF_THOUGHT>
`;

		let outDirs: string[] = [];

		beforeEach(() => {
			outDirs = [];
		});

		afterEach(() => {
			resetPhaseLoopStateForTests();
			for (const dir of outDirs) rmSync(dir, { recursive: true, force: true });
		});

		function expandWire(): { outDir: string; digest: string } {
			const outDir = mkdtempSync(join(tmpdir(), "graph-wire-"));
			outDirs.push(outDir);
			const result = expandGraphXml(WIRE_XML, { outDir, cursor: "n1", lifecycle: "PLANNING" });
			if (!result.ok) throw new Error(`expected success: ${result.reason}`);
			return { outDir, digest: result.digest };
		}

		function manifestPointer(outDir: string): unknown {
			const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as Record<
				string,
				unknown
			>;
			return manifest.pointer;
		}

		test("ambient context joint-commits the pointer into the expansion manifest", () => {
			const { outDir, digest } = expandWire();
			setActiveGraphContext("claude", { graphId: GRAPH_ID, outDir, graphDigest: digest });
			const outcome = attemptPhase(
				"claude",
				{ phase: "Discuss", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
				() => true,
				fileStore(stateDir),
				{ at: AT },
			);
			expect(outcome.accepted).toBe(true);
			const loaded = fileStore(stateDir).load("claude");
			if (loaded.status !== "found") throw new Error("expected a found record");
			expect(loaded.record.graphId).toBe(GRAPH_ID);
			const expected = { graphId: GRAPH_ID, loopSeq: 1, at: AT, graphDigest: digest };
			expect(loaded.record.transitions?.at(-1)?.graphPtr).toEqual(expected);
			expect(manifestPointer(outDir)).toEqual(expected);
			const report = restorePhaseLoop(fileStore(stateDir), "claude");
			if (!report.restored) throw new Error("expected a restored record");
			expect(isGraphPointerStale(report.state, () => digest)).toBe(false);
			expect(isGraphPointerStale(report.state, () => "def456")).toBe(true);
			expect(resumeLifecycle(report.state, report.checkpoint, () => "def456")).toBe("blocked");
			expect(resumeLifecycle(report.state, report.checkpoint, () => digest)).toBe("discussing");
		});

		test("no ambient context and no explicit graph commits the loop alone", () => {
			const outcome = attemptPhase(
				"claude",
				{ phase: "Discuss", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
				() => true,
				fileStore(stateDir),
				{ at: AT },
			);
			expect(outcome.accepted).toBe(true);
			const loaded = fileStore(stateDir).load("claude");
			if (loaded.status !== "found") throw new Error("expected a found record");
			expect("graphId" in loaded.record).toBe(false);
			expect(loaded.record.transitions?.at(-1)?.graphPtr).toBeUndefined();
			expect("graphPtr" in (loaded.record.transitions?.at(-1) ?? {})).toBe(false);
		});

		test("explicit opts.graph wins over the ambient context", () => {
			const { digest } = expandWire();
			setActiveGraphContext("claude", {
				graphId: "ambient-graph",
				outDir: "/nonexistent-dir",
				graphDigest: "zzz",
			});
			const seen: GraphStatePtr[] = [];
			const outcome = attemptPhase(
				"claude",
				{ phase: "Discuss", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
				() => true,
				fileStore(stateDir),
				{
					at: AT,
					graph: {
						graphId: GRAPH_ID,
						graphDigest: digest,
						commit: (pointer) => {
							seen.push(pointer);
							return true;
						},
					},
				},
			);
			expect(outcome.accepted).toBe(true);
			expect(seen).toEqual([{ graphId: GRAPH_ID, loopSeq: 1, at: AT, graphDigest: digest }]);
			const loaded = fileStore(stateDir).load("claude");
			if (loaded.status !== "found") throw new Error("expected a found record");
			expect(loaded.record.graphId).toBe(GRAPH_ID);
		});

		test("ambient skew omits the pointer but keeps the loop transition", () => {
			const { outDir } = expandWire();
			setActiveGraphContext("claude", { graphId: GRAPH_ID, outDir, graphDigest: "stale-digest" });
			const outcome = attemptPhase(
				"claude",
				{ phase: "Discuss", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
				() => true,
				fileStore(stateDir),
				{ at: AT },
			);
			expect(outcome.accepted).toBe(true);
			const loaded = fileStore(stateDir).load("claude");
			if (loaded.status !== "found") throw new Error("expected a found record");
			expect(loaded.record.graphId).toBe(GRAPH_ID);
			expect(loaded.record.transitions?.at(-1)?.graphPtr).toBeUndefined();
			expect(manifestPointer(outDir)).toBeUndefined();
		});
	});
	describe("reconcile signal (R3 derivation only)", () => {
		const ROW: PhaseLoopState = {
			runtimeId: "recon-test",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};

		afterEach(() => {
			resetPhaseLoopStateForTests();
		});

		test("signal is absent with no registered result", () => {
			const status = phaseLoopStatus(ROW);
			expect("reconcile" in status.signals).toBe(false);
			expect(status.signals.reconcile).toBeUndefined();
		});

		test("signal is present with correct counts after register", () => {
			setReconcileResult("recon-test", {
				findings: [
					{
						loopId: "recon-test",
						view: "projection",
						field: "phaseOrder",
						fsmValue: "Execute",
						viewValue: "Plan",
					},
					{
						loopId: "recon-test",
						view: "linear",
						field: "state",
						fsmValue: "executing",
						viewValue: "planning",
					},
					{
						loopId: "recon-test",
						view: "linear",
						field: "stage",
						fsmValue: "Execute",
						viewValue: "Verify",
					},
				],
			});
			const status = phaseLoopStatus(ROW);
			expect(status.signals.reconcile).toEqual({
				drifted: true,
				counts: { projection: 1, linear: 2, notion: 0 },
			});
		});

		test("empty result registers a clean signal, clear hides it again", () => {
			setReconcileResult("recon-test", { findings: [] });
			expect(phaseLoopStatus(ROW).signals.reconcile).toEqual({
				drifted: false,
				counts: { projection: 0, linear: 0, notion: 0 },
			});
			clearReconcileResult("recon-test");
			const status = phaseLoopStatus(ROW);
			expect("reconcile" in status.signals).toBe(false);
			expect(status.signals.reconcile).toBeUndefined();
		});

		test("results are keyed by runtime and never persisted into the record", () => {
			setReconcileResult("other-runtime", {
				findings: [
					{
						loopId: "other-runtime",
						view: "notion",
						field: "state",
						fsmValue: "ready",
						viewValue: "blocked",
					},
				],
			});
			expect(phaseLoopStatus(ROW).signals.reconcile).toBeUndefined();
			fileStore(stateDir).save("recon-test", { ...ROW });
			const loaded = fileStore(stateDir).load("recon-test");
			if (loaded.status !== "found") throw new Error("expected a found record");
			expect("reconcile" in loaded.record).toBe(false);
			expect(phaseLoopStatus(loaded.record).signals.reconcile).toBeUndefined();
		});
	});
});

describe("schema v3 records and migration (E5)", () => {
	let root: string;
	let stateDir: string;

	beforeEach(() => {
		resetPhaseLoopStateForTests();
		root = mkdtempSync(join(tmpdir(), "phase-loop-v3-"));
		stateDir = join(root, "state");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function recordPath(): string {
		const found = readdirSync(stateDir).find((name) => name.endsWith(".json"));
		if (found === undefined) throw new Error("no record file");
		return join(stateDir, found);
	}

	const AT = "2026-11-17T10:00:00.000Z";

	/**
	 * A real-history v2 record: the shape a v2 writer actually produced -- a
	 * transition audit trail (accepted and refused, with provenance), a
	 * loop-back rework delta, an open HTIL entry with step context.
	 */
	function realHistoryV2(): PhaseLoopRecord {
		return {
			runtimeId: "e5-history",
			phaseOrder: ["Discuss", "Plan", "Execute", "Verify", "Execute"],
			executeStarts: 2,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [
				{
					id: "budget:node-1",
					owner: "alice",
					state: "open",
					severity: "normal",
					createdAt: AT,
					dueAt: "2026-11-20T10:00:00.000Z",
				},
			],
			audits: [
				{ id: "audit-1", kind: "audit", result: "pass", recordedAt: AT, evidenceRef: "ev-1" },
			],
			runtimeSessionId: "e5-history",
			schemaVersion: 2,
			transitionSeq: 4,
			transitionStats: { attempts: 4, accepted: 3, refused: 1 },
			transitions: [
				{
					at: AT,
					from: "ready",
					event: "attempt(Discuss)",
					to: "discussing",
					accepted: true,
					refusals: [],
					seq: 1,
					source: "omp",
					refusalCodes: [],
				},
				{
					at: AT,
					from: "discussing",
					event: "attempt(Execute)",
					to: "discussing",
					accepted: false,
					refusals: ["Execute is not the next phase"],
					seq: 2,
					source: "direct",
					refusalCodes: ["PHASE_NOT_NEXT"],
				},
				{
					at: AT,
					from: "discussing",
					event: "attempt(Plan)",
					to: "planning",
					accepted: true,
					refusals: [],
					seq: 3,
					traceId: "trace-3",
					refusalCodes: [],
				},
				{
					at: AT,
					from: "verifying",
					event: "attempt(Execute)",
					to: "executing",
					accepted: true,
					refusals: [],
					seq: 4,
					source: "omp",
					refusalCodes: [],
				},
			],
			attemptHistory: [
				{
					attempt: 2,
					phase: "Execute",
					workbookDigest: "wb-history-digest",
					failedStepIds: ["step-6", "step-7"],
					carriedStepIds: ["step-1"],
					carriedEvidenceByStepId: { "step-1": "a".repeat(64) },
					at: AT,
				},
			],
		};
	}

	test("migrateRecordToV3 is lossless over the recorded transition ring", () => {
		const stored = realHistoryV2();
		const frozen = JSON.stringify(stored);
		const migrated = migrateRecordToV3(stored);
		expect(isV3(migrated)).toBe(true);
		expect(isV3(stored)).toBe(false);
		// The ring and its counters survive byte-for-byte.
		expect(migrated.transitions).toEqual(stored.transitions);
		expect(migrated.transitionStats).toEqual(stored.transitionStats);
		expect(migrated.transitionSeq).toBe(stored.transitionSeq);
		// The loop-back history seeds the digest handle; outcomes start empty.
		expect(migrated.workbookRef).toBe("wb-history-digest");
		expect(migrated.preconditionOutcomes).toEqual({});
		// Observable lifecycle is unchanged.
		expect(deriveLifecycle(migrated)).toBe(deriveLifecycle(stored));
		// The input is never mutated, and migration is idempotent.
		expect(JSON.stringify(stored)).toBe(frozen);
		expect(migrateRecordToV3(migrated)).toBe(migrated);
	});

	test("v2 records without loop-back history gain no workbookRef", () => {
		const stored: PhaseLoopRecord = { ...realHistoryV2(), attemptHistory: undefined };
		const migrated = migrateRecordToV3(stored);
		expect(isV3(migrated)).toBe(true);
		expect(migrated.workbookRef).toBeUndefined();
		expect(migrated.preconditionOutcomes).toEqual({});
	});

	test("migrating twice equals migrating once", () => {
		const once = migrateRecordToV3(realHistoryV2());
		expect(migrateRecordToV3(once)).toEqual(once);
		expect(JSON.stringify(migrateRecordToV3(once))).toBe(JSON.stringify(once));
	});

	test("a v2 record loads migrated in memory only, with the file untouched", () => {
		fileStore(stateDir).save("e5-history", realHistoryV2());
		const before = readFileSync(recordPath(), "utf8");
		const outcome = fileStore(stateDir).load("e5-history");
		expect(outcome.status).toBe("found");
		if (outcome.status !== "found") throw new Error("expected a found record");
		expect(isV3(outcome.record)).toBe(true);
		expect(outcome.record.workbookRef).toBe("wb-history-digest");
		expect(outcome.record.preconditionOutcomes).toEqual({});
		expect(readFileSync(recordPath(), "utf8")).toBe(before);
		expect(JSON.parse(before).schemaVersion).toBe(2);
	});

	test("a v3 record with outcomes and workbookRef round trips exactly", () => {
		const record: PhaseLoopRecord = {
			...realHistoryV2(),
			schemaVersion: 3,
			workbookRef: "wb-history-digest",
			preconditionOutcomes: {
				"plan-gate": { ok: true },
				quorum: { ok: false, reason: "override d-1 needs 2 approvals for quorum (1 recorded)" },
			},
		};
		fileStore(stateDir).save("e5-history", record);
		expect(fileStore(stateDir).load("e5-history")).toEqual({ status: "found", record });
	});

	test("quarantine is preserved for future versions and malformed v3 fields", () => {
		const store = fileStore(stateDir);
		const malformed = [
			{ ...realHistoryV2(), schemaVersion: 4 },
			{ ...realHistoryV2(), schemaVersion: 3, workbookRef: " " },
			{
				...realHistoryV2(),
				schemaVersion: 3,
				preconditionOutcomes: { "plan-gate": { ok: "yes" } },
			},
			{
				...realHistoryV2(),
				schemaVersion: 3,
				preconditionOutcomes: { "plan-gate": { ok: true, extra: 1 } },
			},
			{
				...realHistoryV2(),
				schemaVersion: 3,
				preconditionOutcomes: { "plan-gate": { reason: "x" } },
			},
		];
		for (const seed of malformed) {
			store.save("e5-history", realHistoryV2());
			writeFileSync(recordPath(), JSON.stringify(seed));
			expect(store.load("e5-history").status).toBe("quarantined");
		}
	});
});

describe("phase-loop-store coverage gaps", () => {
	let root: string;
	let stateDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "phase-loop-store-cov-"));
		stateDir = join(root, "state");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** The exact record path fileStore addresses for a runtime id. */
	function recordPath(runtimeId: string): string {
		return join(stateDir, `${Buffer.from(runtimeId, "utf8").toString("hex")}.json`);
	}

	const AT = "2026-11-17T10:00:00.000Z";
	const AUDIT_INPUT = {
		from: "ready",
		to: "discussing",
		event: "attempt(Discuss)",
		actor: "test",
		phaseId: "phase-1",
		at: AT,
	} as const;

	test("appendAuditLogToRecord refuses a log that is not an append-only sequence", () => {
		const record: PhaseLoopRecord = {
			...STATE,
			// A seq gap makes the extended log invalid, so the append-only check fails.
			auditLog: [
				{ seq: 1, ...AUDIT_INPUT },
				{ seq: 3, ...AUDIT_INPUT, to: "planning" },
			],
		};
		expect(() => appendAuditLogToRecord(record, AUDIT_INPUT)).toThrow(
			"audit log for claude is not append-only",
		);
	});

	test("an HTIL entry with a full stepContext round trips", () => {
		const record: PhaseLoopRecord = {
			...STATE,
			humanItems: [
				{
					id: "gate:step-1",
					owner: "alice",
					state: "open",
					stepContext: {
						workbookDigest: "d".repeat(64),
						workbookId: "wb-1",
						stepId: "step-1",
						artifact: "analysis",
						digestField: "digest",
					},
				},
			],
		};
		fileStore(stateDir).save("claude", record);
		expect(fileStore(stateDir).load("claude")).toEqual({ status: "found", record });
	});

	test("an incomplete or mis-keyed stepContext quarantines the record", () => {
		const store = fileStore(stateDir);
		const base = { id: "gate:step-1", owner: "alice", state: "open" };
		const context = {
			workbookDigest: "d",
			workbookId: "w",
			stepId: "s",
			artifact: "a",
			digestField: "f",
		};
		const malformed: unknown[] = [
			{ ...base, stepContext: "ctx" },
			{ ...base, stepContext: { ...context, extra: 1 } },
			{ ...base, stepContext: { workbookId: "w", stepId: "s", artifact: "a", digestField: "f" } },
			{ ...base, stepContext: { ...context, artifact: 42 } },
		];
		for (const item of malformed) {
			store.save("claude", STATE);
			writeFileSync(recordPath("claude"), JSON.stringify({ ...STATE, humanItems: [item] }));
			expect(store.load("claude").status).toBe("quarantined");
		}
	});

	test("a non-map decisionProvenanceByNode quarantines the record", () => {
		const store = fileStore(stateDir);
		for (const value of [42, "jev", null]) {
			store.save("claude", STATE);
			writeFileSync(
				recordPath("claude"),
				JSON.stringify({ ...STATE, decisionProvenanceByNode: value }),
			);
			expect(store.load("claude").status).toBe("quarantined");
		}
		store.save("claude", STATE);
		writeFileSync(
			recordPath("claude"),
			JSON.stringify({ ...STATE, decisionProvenanceByNode: { "node-1": "oracle" } }),
		);
		expect(store.load("claude").status).toBe("quarantined");
	});

	test("digest rethrows when the record path is a directory", () => {
		const store = fileStore(stateDir);
		const digest = store.digest;
		if (digest === undefined) throw new Error("fileStore provides digest");
		store.save("claude", STATE);
		rmSync(recordPath("claude"));
		mkdirSync(recordPath("claude"));
		expect(() => digest("claude")).toThrow();
	});

	test("save throws and leaves no temp file when the record path is a directory", () => {
		const store = fileStore(stateDir);
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(recordPath("claude"));
		expect(() => store.save("claude", STATE)).toThrow();
		expect(readdirSync(stateDir)).toEqual([
			`${Buffer.from("claude", "utf8").toString("hex")}.json`,
		]);
	});

	// A guard directory holding one owner file for this (live) process: the
	// dead-owner reaper never reclaims it, so every locked save attempt stays busy.
	function holdGuard(runtimeId: string): void {
		mkdirSync(stateDir, { recursive: true });
		const guard = `${recordPath(runtimeId)}.guard`;
		mkdirSync(guard);
		writeFileSync(join(guard, `${process.pid}.${"a".repeat(32)}`), "");
	}

	test("save reports locked while another holder keeps the guard", () => {
		const store = fileStore(stateDir);
		holdGuard("claude");
		expect(() => store.save("claude", STATE)).toThrow("is locked");
		expect(readdirSync(stateDir).filter((name) => name.endsWith(".json"))).toEqual([]);
	});

	test("appendAuditLog reports locked while another holder keeps the guard", () => {
		const store = fileStore(stateDir);
		const append = store.appendAuditLog;
		if (append === undefined) throw new Error("fileStore provides appendAuditLog");
		store.save("claude", STATE);
		holdGuard("claude");
		expect(() => append("claude", AUDIT_INPUT)).toThrow("audit append not recorded");
		const outcome = store.load("claude");
		expect(outcome.status === "found" && outcome.record.auditLog).toBeUndefined();
	});
});
