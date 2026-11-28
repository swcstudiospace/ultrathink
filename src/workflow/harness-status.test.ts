// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import {
	formatPhaseStatusPlain,
	htilHITLPayload,
	htilQueue,
	isTerminalOrchestrationState,
	ORCHESTRATION_ORDER,
	orchestrationSummary,
	proposeSteering,
	repairPlan,
	type OrchestrationState,
	type ReadinessHead,
	verifyReadiness,
} from "./harness-status.ts";
import {
	phaseLoopStatus,
	type HtilEntry,
	type PhaseLoopState,
	type PhaseLoopStatus,
} from "./phase-loop.ts";

const SECRET_REASON = "super-secret-owner-reason-9f2c";
const SECRET_EVIDENCE = "top-secret-evidence-text-7a1d";

function minimalStatus(): PhaseLoopStatus {
	return {
		lifecycle: "ready",
		completedStages: [],
		blocker: undefined,
		attempts: { execute: 0, ship: 0, operatorConfirmations: 0 },
		transitionMetrics: { attempts: 0, accepted: 0, refused: 0 },
		recentTransitions: [],
		signals: {},
		nextEvents: ["attempt(Discuss)"],
	};
}

describe("orchestration states", () => {
	test("order holds the nine run states then the three terminal states", () => {
		expect([...ORCHESTRATION_ORDER]).toEqual([
			"IDLE",
			"DISCOVERING",
			"ISSUE_PROGRAMMING",
			"DISCUSSING",
			"PLANNING",
			"EXECUTING",
			"VERIFYING",
			"MERGING",
			"AUDITING",
			"FAILED",
			"BLOCKED",
			"DONE",
		]);
	});

	test("terminal guard accepts only FAILED, BLOCKED and DONE", () => {
		const terminal: OrchestrationState[] = ["FAILED", "BLOCKED", "DONE"];
		for (const state of terminal) expect(isTerminalOrchestrationState(state)).toBe(true);
		const live: OrchestrationState[] = [
			"IDLE",
			"DISCOVERING",
			"ISSUE_PROGRAMMING",
			"DISCUSSING",
			"PLANNING",
			"EXECUTING",
			"VERIFYING",
			"MERGING",
			"AUDITING",
		];
		for (const state of live) expect(isTerminalOrchestrationState(state)).toBe(false);
	});
});

describe("formatPhaseStatusPlain", () => {
	test("renders lifecycle, stages, next events, counts and last transition", () => {
		const status: PhaseLoopStatus = {
			...minimalStatus(),
			lifecycle: "executing",
			completedStages: ["Discuss", "Plan"],
			attempts: { execute: 2, ship: 0, operatorConfirmations: 1 },
			transitionMetrics: { attempts: 5, accepted: 4, refused: 1 },
			recentTransitions: [
				{
					at: "2026-11-27T10:00:00.000Z",
					from: "planning",
					event: "attempt(Execute)",
					to: "executing",
					accepted: true,
					refusals: [],
				},
			],
			nextEvents: ["attempt(Verify)", "open(HTIL)"],
		};
		const out = formatPhaseStatusPlain(status);
		expect(out).toContain("lifecycle executing");
		expect(out).toContain("completed Discuss,Plan");
		expect(out).toContain("next attempt(Verify),open(HTIL)");
		expect(out).toContain("execute=2");
		expect(out).toContain("attempts=5");
		expect(out).toContain("attempt(Execute) planning->executing");
	});

	test("renders overdue entries with owner, severity and dueAt", () => {
		const status: PhaseLoopStatus = {
			...minimalStatus(),
			blocker: { id: "htil-1", owner: "owner-1" },
			signals: {
				overdue: [
					{
						entryId: "htil-1",
						owner: "owner-1",
						severity: "critical",
						dueAt: "2026-11-27T04:00:00.000Z",
					},
				],
			},
		};
		const out = formatPhaseStatusPlain(status);
		expect(out).toContain("overdue 1");
		expect(out).toContain("overdue htil-1 owner=owner-1 severity=critical");
		expect(out).toContain("dueAt=2026-11-27T04:00:00.000Z");
		expect(out).toContain("blocker htil-1 owner=owner-1");
	});

	test("renders per-decision liveness without leaking reason text", () => {
		const status: PhaseLoopStatus = {
			...minimalStatus(),
			signals: {
				decisions: [
					{
						decisionId: "dec-1",
						live: true,
						quorumHave: 2,
						quorumRequired: 2,
						revoked: false,
						refusals: [],
					},
					{
						decisionId: "dec-2",
						live: false,
						quorumHave: 0,
						quorumRequired: 1,
						expiresAt: "2026-11-20T00:00:00.000Z",
						revoked: false,
						refusals: ["override dec-2 is expired"],
					},
				],
			},
		};
		const out = formatPhaseStatusPlain(status);
		expect(out).toContain("decisions 2");
		expect(out).toContain("decision dec-1 live=true quorum=2/2");
		expect(out).toContain("expired=false revoked=false");
		expect(out).toContain("decision dec-2 live=false");
		expect(out).toContain("expired=true");
		expect(out).toContain("expiresAt=2026-11-20T00:00:00.000Z");
	});

	test("never emits reason, evidence, refusal or path text", () => {
		const status: PhaseLoopStatus = {
			...minimalStatus(),
			lifecycle: "awaiting-decision",
			blocker: { id: "htil-9", owner: "owner-9" },
			transitionMetrics: { attempts: 2, accepted: 1, refused: 1 },
			recentTransitions: [
				{
					at: "2026-11-27T10:00:00.000Z",
					from: "executing",
					event: "confirmShip",
					to: "executing",
					accepted: false,
					refusals: [`missing audit ${SECRET_EVIDENCE}`, `/etc/secret/path/key.pem`],
				},
			],
			signals: {
				overdue: [
					{
						entryId: "htil-9",
						owner: "owner-9",
						severity: "high",
						dueAt: "2026-11-26T00:00:00.000Z",
					},
				],
				decisions: [
					{
						decisionId: "dec-9",
						live: true,
						quorumHave: 1,
						quorumRequired: 1,
						revoked: false,
						refusals: [`needs work: ${SECRET_REASON}`],
					},
				],
			},
			nextEvents: [],
		};
		const out = formatPhaseStatusPlain(status);
		expect(out).not.toContain(SECRET_REASON);
		expect(out).not.toContain(SECRET_EVIDENCE);
		expect(out).not.toContain("/etc/secret/path/key.pem");
		expect(out).not.toContain("missing audit");
		// Ids already present on the status are fine to emit.
		expect(out).toContain("htil-9");
		expect(out).toContain("dec-9");
	});

	test("derives overdue and decisions from a real phaseLoopStatus without leaking the override reason", () => {
		const row: PhaseLoopState = {
			runtimeId: "harness-test",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [
				{
					id: "htil-1",
					owner: "owner-1",
					state: "open",
					severity: "critical",
					createdAt: "2026-11-27T00:00:00.000Z",
					dueAt: "2026-11-27T04:00:00.000Z",
				},
			],
			overrides: [
				{
					decisionId: "dec-1",
					owner: "owner-1",
					decidedAt: "2026-11-27T01:00:00.000Z",
					reason: SECRET_REASON,
				},
			],
		};
		const status = phaseLoopStatus(row, undefined, "2026-11-27T05:00:00.000Z");
		const out = formatPhaseStatusPlain(status);
		expect(out).toContain("overdue htil-1 owner=owner-1");
		expect(out).toContain("decision dec-1 live=true");
		expect(out).not.toContain(SECRET_REASON);
	});
});

describe("htilHITLPayload", () => {
	test("critical SLA is 4h and reports negative remaining when overdue", () => {
		const payload = htilHITLPayload(
			{
				id: "htil-1",
				owner: "owner-1",
				state: "open",
				severity: "critical",
				createdAt: "2026-11-27T00:00:00.000Z",
			},
			"2026-11-27T05:00:00.000Z",
		);
		expect(payload.entryId).toBe("htil-1");
		expect(payload.owner).toBe("owner-1");
		expect(payload.severity).toBe("critical");
		expect(payload.state).toBe("open");
		expect(payload.dueAt).toBe("2026-11-27T04:00:00.000Z");
		expect(payload.slaMsRemaining).toBe(-3_600_000);
		expect(payload.escalationCount).toBe(0);
		expect(payload.escalatedTo).toBeUndefined();
		expect(payload.allowedActions).toEqual(["resolve-done", "resolve-deferred", "escalate"]);
	});

	test("high SLA is 24h and normal defaults to 72h", () => {
		const high = htilHITLPayload(
			{
				id: "h",
				owner: "o",
				state: "open",
				severity: "high",
				createdAt: "2026-11-27T00:00:00.000Z",
			},
			"2026-11-27T01:00:00.000Z",
		);
		expect(high.dueAt).toBe("2026-11-28T00:00:00.000Z");
		expect(high.slaMsRemaining).toBe(23 * 3_600_000);

		const normal = htilHITLPayload(
			{ id: "n", owner: "o", state: "open", createdAt: "2026-11-27T00:00:00.000Z" },
			"2026-11-27T00:00:00.000Z",
		);
		expect(normal.severity).toBe("normal");
		expect(normal.dueAt).toBe("2026-11-30T00:00:00.000Z");
		expect(normal.slaMsRemaining).toBe(72 * 3_600_000);
	});

	test("explicit dueAt wins and escalation fields pass through", () => {
		const payload = htilHITLPayload(
			{
				id: "htil-2",
				owner: "owner-2",
				state: "open",
				severity: "critical",
				createdAt: "2026-11-20T00:00:00.000Z",
				dueAt: "2026-11-28T00:00:00.000Z",
				escalationCount: 2,
				escalatedTo: "owner-3",
			},
			"2026-11-28T01:00:00.000Z",
		);
		expect(payload.dueAt).toBe("2026-11-28T00:00:00.000Z");
		expect(payload.slaMsRemaining).toBe(-3_600_000);
		expect(payload.escalationCount).toBe(2);
		expect(payload.escalatedTo).toBe("owner-3");
	});

	test("closed entries offer no actions", () => {
		for (const state of ["done", "deferred"] as const) {
			const payload = htilHITLPayload(
				{
					id: "htil-3",
					owner: "owner-3",
					state,
					severity: "normal",
					createdAt: "2026-11-27T00:00:00.000Z",
				},
				"2026-11-27T01:00:00.000Z",
			);
			expect(payload.allowedActions).toEqual([]);
			expect(payload.state).toBe(state);
		}
	});
});

describe("orchestrationSummary", () => {
	test("renders state alone and state with detail", () => {
		expect(orchestrationSummary("EXECUTING")).toBe("EXECUTING");
		expect(orchestrationSummary("EXECUTING", "phase 2 of 5")).toBe("EXECUTING: phase 2 of 5");
		expect(orchestrationSummary("IDLE", "   ")).toBe("IDLE");
	});

	test("flattens detail to one line", () => {
		expect(orchestrationSummary("PLANNING", "line one\nline two\r\nline three")).toBe(
			"PLANNING: line one line two line three",
		);
	});

	test("caps output at 200 chars", () => {
		const out = orchestrationSummary("VERIFYING", "x".repeat(500));
		expect(out.length).toBeLessThanOrEqual(200);
		expect(out.startsWith("VERIFYING:")).toBe(true);
	});
});

function readyStatus(): PhaseLoopStatus {
	return {
		lifecycle: "verifying",
		completedStages: [],
		blocker: undefined,
		attempts: { execute: 1, ship: 0, operatorConfirmations: 1 },
		transitionMetrics: { attempts: 2, accepted: 2, refused: 0 },
		recentTransitions: [
			{
				at: "2026-11-27T01:00:00.000Z",
				from: "executing",
				event: "verify",
				to: "verifying",
				accepted: true,
				refusals: [],
			},
		],
		signals: {},
		nextEvents: ["confirmShip"],
		closedBy: { kind: "audit", recordId: "audit-1", recordedAt: "2026-11-27T02:00:00.000Z" },
	};
}

const READY_HEAD: ReadinessHead = { headSha: "abc123", recordedAuditId: "audit-1" };

describe("verifyReadiness", () => {
	test("ready fixture reports ready with no unmet conditions", () => {
		const result = verifyReadiness(readyStatus(), READY_HEAD);
		expect(result.ready).toBe(true);
		expect(result.unmet).toEqual([]);
	});

	test("lists every unmet condition on a realistic stale fixture", () => {
		const status = readyStatus();
		status.closedBy = {
			kind: "audit",
			recordId: "audit-1",
			recordedAt: "2026-11-27T02:00:00.000Z",
		};
		status.recentTransitions = [
			{
				at: "2026-11-27T01:00:00.000Z",
				from: "executing",
				event: "verify",
				to: "verifying",
				accepted: true,
				refusals: [],
			},
			{
				at: "2026-11-27T03:00:00.000Z",
				from: "verifying",
				event: "attempt(Execute)",
				to: "executing",
				accepted: true,
				refusals: [],
			},
		];
		status.blocker = { id: "htil-block", owner: "owner-9" };
		status.signals = {
			overdue: [
				{
					entryId: "htil-1",
					owner: "owner-1",
					severity: "critical",
					dueAt: "2026-11-27T04:00:00.000Z",
				},
			],
		};
		const result = verifyReadiness(status, { headSha: "def456", recordedAuditId: "audit-2" });
		expect(result.ready).toBe(false);
		expect(result.unmet).toContain("stale-audit:audit-2");
		expect(result.unmet).toContain("open-htil:htil-1");
		expect(result.unmet).toContain("open-htil:htil-block");
		expect(result.unmet).toContain("head-moved-since-confirm");
		expect(result.unmet).toContain("verify-not-last");
	});

	test("missing audit when neither status nor head cites a record", () => {
		const status = readyStatus();
		status.closedBy = undefined;
		const result = verifyReadiness(status, { headSha: "abc123" });
		expect(result.ready).toBe(false);
		expect(result.unmet).toContain("missing-audit");
	});

	test("closedByRecordId echo satisfies the audit check", () => {
		const result = verifyReadiness(readyStatus(), {
			headSha: "abc123",
			closedByRecordId: "audit-1",
		});
		expect(result.ready).toBe(true);
	});

	test("blank head sha reports head-moved-since-confirm", () => {
		const result = verifyReadiness(readyStatus(), { headSha: "  ", recordedAuditId: "audit-1" });
		expect(result.ready).toBe(false);
		expect(result.unmet).toEqual(["head-moved-since-confirm"]);
	});

	test("caps unmet entries at 20 with each entry at 200 chars", () => {
		const status = readyStatus();
		status.closedBy = undefined;
		status.recentTransitions = [];
		status.signals = {
			overdue: Array.from({ length: 25 }, (_, i) => ({
				entryId: `htil-${i}`,
				owner: "owner-1",
				severity: "critical" as const,
				dueAt: "2026-11-27T04:00:00.000Z",
			})),
		};
		const result = verifyReadiness(status, { headSha: "abc123" });
		expect(result.unmet.length).toBeLessThanOrEqual(20);
		for (const entry of result.unmet) expect(entry.length).toBeLessThanOrEqual(200);
	});

	test("never echoes reason or evidence text", () => {
		const result = verifyReadiness(readyStatus(), READY_HEAD);
		expect(JSON.stringify(result)).not.toContain(SECRET_REASON);
		expect(JSON.stringify(result)).not.toContain(SECRET_EVIDENCE);
	});
});

describe("htilQueue", () => {
	test("orders severity then oldest dueAt first", () => {
		const items = htilQueue(
			[
				{
					id: "normal-early",
					owner: "o",
					state: "open",
					severity: "normal",
					createdAt: "2026-11-27T00:00:00.000Z",
				},
				{
					id: "high-late",
					owner: "o",
					state: "open",
					severity: "high",
					createdAt: "2026-11-27T00:00:00.000Z",
					dueAt: "2026-11-28T12:00:00.000Z",
				},
				{
					id: "critical-late",
					owner: "o",
					state: "open",
					severity: "critical",
					createdAt: "2026-11-27T00:00:00.000Z",
					dueAt: "2026-11-27T06:00:00.000Z",
				},
				{
					id: "critical-early",
					owner: "o",
					state: "open",
					severity: "critical",
					createdAt: "2026-11-27T00:00:00.000Z",
					dueAt: "2026-11-27T05:00:00.000Z",
				},
				{
					id: "high-early",
					owner: "o",
					state: "open",
					severity: "high",
					createdAt: "2026-11-27T00:00:00.000Z",
					dueAt: "2026-11-28T00:00:00.000Z",
				},
			],
			"2026-11-27T07:00:00.000Z",
		);
		expect(items.map((item) => item.entryId)).toEqual([
			"critical-early",
			"critical-late",
			"high-early",
			"high-late",
			"normal-early",
		]);
	});

	test("reports age and overdue ms with allowed actions", () => {
		const [item] = htilQueue(
			[
				{
					id: "htil-1",
					owner: "owner-1",
					state: "open",
					severity: "critical",
					createdAt: "2026-11-27T00:00:00.000Z",
				},
			],
			"2026-11-27T05:00:00.000Z",
		);
		expect(item!.ageMs).toBe(5 * 3_600_000);
		expect(item!.dueAt).toBe("2026-11-27T04:00:00.000Z");
		expect(item!.overdueMs).toBe(3_600_000);
		expect(item!.slaMsRemaining).toBe(-3_600_000);
		expect(item!.allowedActions).toEqual(["resolve-done", "resolve-deferred", "escalate"]);
	});

	test("skips closed entries and caps the queue at 20", () => {
		const entries: HtilEntry[] = Array.from({ length: 25 }, (_, i) => ({
			id: `htil-${i}`,
			owner: "o",
			state: "open",
			severity: "normal",
			createdAt: "2026-11-27T00:00:00.000Z",
		}));
		entries.push({
			id: "done-1",
			owner: "o",
			state: "done",
			severity: "critical",
			createdAt: "2026-11-27T00:00:00.000Z",
		});
		const items = htilQueue(entries, "2026-11-27T01:00:00.000Z");
		expect(items.length).toBe(20);
		expect(items.some((item) => item.entryId === "done-1")).toBe(false);
	});
});

describe("proposeSteering", () => {
	test("valid advance follows ORCHESTRATION_ORDER", () => {
		const proposal = proposeSteering("EXECUTING", "VERIFYING");
		expect(proposal.from).toBe("EXECUTING");
		expect(proposal.to).toBe("VERIFYING");
		expect(proposal.reason.length).toBeGreaterThan(0);
		expect(proposal.versionedPrompt.length).toBeGreaterThan(0);
	});

	test("out-of-order jump quarantines to FAILED", () => {
		const proposal = proposeSteering("EXECUTING", "DONE");
		expect(proposal.from).toBe("EXECUTING");
		expect(proposal.to).toBe("FAILED");
		expect(proposal.reason).toContain("expected:VERIFYING");
	});

	test("unknown intent quarantines to FAILED without echoing the intent", () => {
		const proposal = proposeSteering("EXECUTING", "launch the missiles");
		expect(proposal.to).toBe("FAILED");
		expect(proposal.reason).toContain("unknown-intent");
		expect(proposal.reason).not.toContain("missiles");
	});

	test("repeat intent quarantines to FAILED", () => {
		const proposal = proposeSteering("IDLE", "IDLE");
		expect(proposal.to).toBe("FAILED");
		expect(proposal.reason).toContain("out-of-order-intent");
	});

	test("any intent from a terminal state quarantines to FAILED", () => {
		for (const state of ["FAILED", "BLOCKED", "DONE"] as const) {
			const proposal = proposeSteering(state, "IDLE");
			expect(proposal.from).toBe(state);
			expect(proposal.to).toBe("FAILED");
			expect(proposal.reason).toContain("terminal-state");
		}
	});

	test("caps reason and versionedPrompt at 200 chars", () => {
		const proposal = proposeSteering("EXECUTING", "VERIFYING");
		expect(proposal.reason.length).toBeLessThanOrEqual(200);
		expect(proposal.versionedPrompt.length).toBeLessThanOrEqual(200);
		const quarantined = proposeSteering("EXECUTING", "x".repeat(500));
		expect(quarantined.reason.length).toBeLessThanOrEqual(200);
		expect(quarantined.versionedPrompt.length).toBeLessThanOrEqual(200);
	});
});

describe("repairPlan", () => {
	test("minor reorder-only repair versions +1 with changelog", () => {
		const history = [
			{ version: 1, note: "steer:IDLE->DISCOVERING" },
			{ version: 2, note: "reorder attempt(Discuss)" },
		];
		const result = repairPlan(
			minimalStatus(),
			{ intent: "DISCOVERING", scope: "reorder attempt(Discuss)" },
			history,
		);
		expect(result.parentVersion).toBe(2);
		expect(result.version).toBe(3);
		expect(result.changes.length).toBeGreaterThan(0);
		expect(result.changes).toContain("lifecycle:ready");
		expect(result.changes).toContain("reorder:attempt(Discuss)");
		expect(result.rollbackTo).toBe(2);
		expect(result.warnings).toEqual([]);
	});

	test("scope-expanding intent without approval is refused", () => {
		const result = repairPlan(minimalStatus(), { intent: "cleanup now", scope: "add cleanup" }, [
			{ version: 1, note: "filed" },
		]);
		expect(result.parentVersion).toBe(1);
		expect(result.version).toBe(2);
		expect(result.changes).toEqual([]);
		expect(result.warnings).toContain("scope-expansion-requires-hitl");
	});

	test("scope-expanding intent with approval is accepted and flagged", () => {
		const result = repairPlan(
			minimalStatus(),
			{ intent: "cleanup now", scope: "add cleanup", approvedScopeExpansion: true },
			[{ version: 1, note: "filed" }],
		);
		expect(result.version).toBe(2);
		expect(result.changes).toContain("add:cleanup");
		expect(result.warnings).toContain("scope-expansion-approved");
	});

	test("rollbackTo resolves to latest subset version and null when empty", () => {
		const history = [
			{ version: 1, note: "reorder filed" },
			{ version: 2, note: "add:cleanup" },
		];
		const result = repairPlan(
			minimalStatus(),
			{ intent: "DISCOVERING", scope: "reorder" },
			history,
		);
		expect(result.parentVersion).toBe(2);
		expect(result.rollbackTo).toBe(1);
		const empty = repairPlan(minimalStatus(), { intent: "DISCOVERING", scope: "reorder" }, []);
		expect(empty.parentVersion).toBe(0);
		expect(empty.version).toBe(1);
		expect(empty.rollbackTo).toBeNull();
	});

	test("caps changes, warnings, and strings", () => {
		const big = "x".repeat(500);
		const history = Array.from({ length: 30 }, (_, index) => ({ version: index + 1, note: big }));
		const result = repairPlan(minimalStatus(), { intent: big, scope: big }, history);
		expect(result.version).toBe(31);
		expect(result.changes.length).toBeLessThanOrEqual(20);
		expect(result.warnings.length).toBeLessThanOrEqual(20);
		for (const entry of [...result.changes, ...result.warnings]) {
			expect(entry.length).toBeLessThanOrEqual(200);
		}
	});

	test("never echoes intent, scope, or history text", () => {
		const result = repairPlan(
			minimalStatus(),
			{ intent: `please include ${SECRET_REASON} now`, scope: `scope ${SECRET_EVIDENCE} here` },
			[{ version: 1, note: SECRET_REASON }],
		);
		const dumped = JSON.stringify(result);
		expect(dumped).not.toContain(SECRET_REASON);
		expect(dumped).not.toContain(SECRET_EVIDENCE);
	});

	test("leaves history untouched", () => {
		const history = [
			{ version: 1, note: "a" },
			{ version: 2, note: "b" },
		];
		const snapshot = JSON.stringify(history);
		repairPlan(minimalStatus(), { intent: "DISCOVERING", scope: "reorder" }, history);
		expect(JSON.stringify(history)).toBe(snapshot);
	});
});
