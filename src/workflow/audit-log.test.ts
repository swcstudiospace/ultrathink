// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendAuditEntry,
	auditInputFromAuditRecord,
	auditInputFromGateOutcome,
	createAuditLog,
	isAppendOnlyExtension,
	isValidAuditLog,
	nextAuditSeq,
	type AuditLogInput,
} from "./audit-log.ts";
import { formatPhaseStatusPlain } from "./harness-status.ts";
import { appendAuditLogToRecord, fileStore, type PhaseLoopRecord } from "./phase-loop-store.ts";
import type { PhaseLoopState, PhaseLoopStatus } from "./phase-loop.ts";

const AT = "2026-12-01T10:00:00.000Z";

function input(overrides: Partial<AuditLogInput> = {}): AuditLogInput {
	return {
		from: "ready",
		to: "discussing",
		event: "attempt(Discuss)",
		actor: "omp",
		phaseId: "phase-1",
		at: AT,
		...overrides,
	};
}

const STATE: PhaseLoopRecord = {
	runtimeId: "claude",
	phaseOrder: ["Discuss"],
	executeStarts: 0,
	shipStarts: 0,
	operatorConfirmations: 0,
	humanItems: [],
	schemaVersion: 2,
};

function minimalStatus(): PhaseLoopStatus {
	return {
		lifecycle: "discussing",
		completedStages: [],
		blocker: undefined,
		attempts: { execute: 0, ship: 0, operatorConfirmations: 0 },
		transitionMetrics: { attempts: 0, accepted: 0, refused: 0 },
		recentTransitions: [],
		signals: {},
		nextEvents: ["attempt(Discuss)"],
	};
}

describe("audit log append", () => {
	test("assigns monotonic seq in append order, never by timestamp", () => {
		let log = createAuditLog();
		log = appendAuditEntry(log, input({ at: "2026-12-01T12:00:00.000Z" }));
		log = appendAuditEntry(log, input({ at: "2026-12-01T09:00:00.000Z" }));
		log = appendAuditEntry(
			log,
			input({ at: "2026-12-01T10:00:00.000Z", linearId: "LIN-1", graphId: "g-1" }),
		);
		expect(log.map((entry) => entry.seq)).toEqual([1, 2, 3]);
		expect(nextAuditSeq(log)).toBe(4);
		expect(log[2]?.linearId).toBe("LIN-1");
		expect(log[2]?.graphId).toBe("g-1");
		expect(isValidAuditLog(log)).toBe(true);
	});

	test("never mutates prior entries or the input array", () => {
		const first = createAuditLog();
		const log1 = appendAuditEntry(first, input());
		const snapshot = JSON.stringify(log1[0]);
		const log2 = appendAuditEntry(log1, input({ event: "attempt(Plan)" }));
		expect(first).toHaveLength(0);
		expect(log1).toHaveLength(1);
		expect(log2).toHaveLength(2);
		expect(JSON.stringify(log2[0])).toBe(snapshot);
		expect(Object.isFrozen(log2[0])).toBe(true);
		expect(Object.isFrozen(log2)).toBe(true);
		// Mutating the caller's input objects after create does not leak in.
		const raw = [{ ...log1[0]! }];
		const log = createAuditLog(raw);
		raw[0]!.event = "tampered";
		expect(log[0]?.event).toBe("attempt(Discuss)");
	});

	test("detects truncation, edits, and seq gaps as non-append-only", () => {
		let log = createAuditLog();
		log = appendAuditEntry(log, input());
		log = appendAuditEntry(log, input({ event: "attempt(Plan)" }));
		expect(isAppendOnlyExtension(log, log)).toBe(true);
		expect(isAppendOnlyExtension(log, log.slice(1))).toBe(false);
		expect(
			isAppendOnlyExtension(log, [
				{ ...log[0]!, event: "edited" },
				log[1]!,
				{ ...log[1]!, seq: 3 },
			]),
		).toBe(false);
		expect(isValidAuditLog([log[0]!, { ...log[1]!, seq: 5 }])).toBe(false);
	});

	test("redacts secret-bearing reasons on append", () => {
		const log = appendAuditEntry(
			createAuditLog(),
			input({ reason: "refused: api_key=supersecretvalue123456" }),
		);
		expect(log[0]?.reason).not.toContain("supersecretvalue123456");
		expect(log[0]?.reason).toContain("[redacted]");
	});

	test("builds entries from GateOutcome and AuditRecord shapes", () => {
		const state: PhaseLoopState = {
			runtimeId: "claude",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};
		const refused = auditInputFromGateOutcome(
			{
				accepted: false,
				state,
				refusals: ["bad: token=supersecretvalue123456"],
				refusalCodes: [],
			},
			{ ...input(), from: "ready", to: "ready" },
		);
		expect(refused.reason).not.toContain("supersecretvalue123456");
		const accepted = auditInputFromGateOutcome(
			{ accepted: true, state, refusals: [], refusalCodes: [] },
			{ ...input(), from: "ready", to: "discussing" },
		);
		expect(accepted.reason).toBeUndefined();
		const audited = auditInputFromAuditRecord(
			{ id: "audit-1", kind: "audit", result: "pass", recordedAt: AT },
			input(),
		);
		expect(audited.reason).toContain("audit-1 audit pass");
	});
});

describe("audit log store path", () => {
	let root: string;
	let stateDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "audit-log-"));
		stateDir = join(root, "state");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("appendAuditLogToRecord extends without mutating the prior record", () => {
		const next = appendAuditLogToRecord(STATE, input());
		expect(STATE.auditLog).toBeUndefined();
		expect(next.auditLog?.map((entry) => entry.seq)).toEqual([1]);
		const again = appendAuditLogToRecord(next, input({ event: "attempt(Plan)" }));
		expect(next.auditLog).toHaveLength(1);
		expect(again.auditLog?.map((entry) => entry.seq)).toEqual([1, 2]);
		expect(again.auditLog?.[0]).toEqual(next.auditLog?.[0]);
	});

	test("file store appends durably in seq order and preserves prior entries", () => {
		const store = fileStore(stateDir);
		store.save("claude", STATE);
		const first = store.appendAuditLog!("claude", input());
		const second = store.appendAuditLog!(
			"claude",
			input({ event: "attempt(Plan)", at: "2026-12-01T09:00:00.000Z" }),
		);
		expect(first.seq).toBe(1);
		expect(second.seq).toBe(2);
		const loaded = store.load("claude");
		expect(loaded.status).toBe("found");
		if (loaded.status !== "found") return;
		expect(loaded.record.auditLog?.map((entry) => entry.seq)).toEqual([1, 2]);
		expect(loaded.record.auditLog?.[0]).toEqual(first);
	});

	test("append refuses absent and corrupt records instead of starting fresh", () => {
		const store = fileStore(stateDir);
		expect(() => store.appendAuditLog!("missing", input())).toThrow();
		store.save("claude", STATE);
		// Corrupt the record bytes on disk; the append must not overwrite them.
		const recordName = Buffer.from("claude", "utf8").toString("hex");
		writeFileSync(join(stateDir, `${recordName}.json`), "not json\n");
		expect(() => store.appendAuditLog!("claude", input())).toThrow();
	});
});

describe("status renderer audit signals", () => {
	test("surfaces stuck and duplicateAccepted for operators", () => {
		const out = formatPhaseStatusPlain({
			...minimalStatus(),
			signals: {
				duplicateAccepted: {
					event: "attempt(Discuss)",
					count: 2,
					at: AT,
				},
				stuck: { lifecycle: "discussing", since: AT },
			},
		});
		expect(out).toContain("duplicateAccepted attempt(Discuss) count=2");
		expect(out).toContain(`at=${AT}`);
		expect(out).toContain(`stuck discussing since=${AT}`);
	});

	test("renders none when no stuck or duplicate signal is present", () => {
		const out = formatPhaseStatusPlain(minimalStatus());
		expect(out).toContain("duplicateAccepted none");
		expect(out).toContain("stuck none");
	});
});
