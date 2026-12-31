// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test, afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journalDir, writeMeta } from "../../../src/host/grokbot.ts";
import type { SessionRecord } from "../../../src/claude/state.ts";
import { clientPlanView } from "./plan-view.ts";
import {
	buildBranchEvidence,
	buildResultProvenance,
	canonicalPlanText,
	planDigestOf,
} from "./record-evidence.ts";

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CORRELATION_ID = "corr_000000001_ab12";

function plannedView(record: Record<string, unknown>) {
	const sessionId = record.sessionId as string;
	const stateDir = mkdtempSync(join(tmpdir(), "ut-record-evidence-"));
	dirs.push(stateDir);
	const dir = journalDir(stateDir, sessionId);
	mkdirSync(dir, { recursive: true });
	writeMeta(dir, { sessionId, status: "planned" });
	mkdirSync(join(stateDir, "sessions"), { recursive: true });
	writeFileSync(join(stateDir, "sessions", `${sessionId}.json`), JSON.stringify(record));
	const view = clientPlanView(stateDir, sessionId, "brief");
	expect(view.ok).toBe(true);
	if (!view.ok) throw new Error("expected an ok view");
	return view.data;
}

const richRecord = {
	sessionId: "22222222-3333-4444-5555-666666666666",
	at: 1,
	correlationId: CORRELATION_ID,
	result: {
		xml: `<BUILD_PROMPT corr="${CORRELATION_ID}"><ORIGINAL>do the thing</ORIGINAL><TASK>Build it</TASK></BUILD_PROMPT>`,
		original: "do the thing",
		root: "BUILD_PROMPT",
		source: "llm",
	},
	stageMetrics: {
		stages: [
			{ stage: "uplift", lines: 120 },
			{ stage: "graph", lines: 40 },
		],
		densityLossStage: "graph",
		finalPromptLanded: true,
	},
	graph: {
		goal: "Build the thing well",
		nodes: [
			{
				id: "n1",
				title: "Understand",
				kind: "understand",
				question: "What is being built?",
				dependsOn: [],
				thinking: "1. Read the request.\n2. Note the constraints.",
				conclusion: "The request is clear.",
				allocatedBranches: 3,
				branches: [
					{ thinking: "t", conclusion: "win conclusion", lens: "direct" },
					{ thinking: "t", conclusion: "lose conclusion", lens: "robust" },
				],
				selectedBranch: 0,
				totEvidence: {
					allocatedBranches: 3,
					branches: [
						{ index: 1, lens: "direct", steps: 5, conclusion: "win conclusion", survived: true },
						{ index: 2, lens: "robust", steps: 5, conclusion: "lose conclusion", survived: true },
						{
							index: 3,
							lens: "complete",
							steps: 4,
							conclusion: "third conclusion",
							survived: false,
						},
					],
					selectedBranch: {
						index: 1,
						lens: "direct",
						reason: "most direct",
						selectorMode: "per-node",
					},
				},
			},
			{
				id: "n2",
				title: "Plan",
				kind: "synthesize",
				question: "What is the plan?",
				dependsOn: ["n1"],
				thinking: "1. Sequence the work.",
				conclusion: "Plan ready.",
			},
		],
	},
};

describe("record layer surfacing in the delivered result payload (F5 + enhancement 10)", () => {
	test("a record with branches/totEvidence/stageMetrics delivers all three plus a recomputable digest", () => {
		const data = plannedView(richRecord);
		expect(data.status).toBe("planned");
		// Enhancement (10): stageMetrics, same shape the host view projects.
		expect(data.stageMetrics).toEqual({
			stages: [
				{ stage: "uplift", lines: 120 },
				{ stage: "graph", lines: 40 },
			],
			densityLossStage: "graph",
		});
		// Provenance: the record's own correlation id, and a digest the test recomputes from the canonical text.
		expect(data.provenance?.correlationId).toBe(CORRELATION_ID);
		expect(data.provenance?.sessionId).toBeUndefined();
		const canonical = canonicalPlanText(richRecord as unknown as SessionRecord);
		expect(canonical).toBeDefined();
		const expected = createHash("sha256").update(canonical!, "utf8").digest("hex");
		expect(data.provenance?.planDigest).toBe(expected);
		expect(planDigestOf(richRecord as unknown as SessionRecord)).toBe(expected);
		// F5: branch evidence as persisted — selected branch in full, others as lens+verdict summaries.
		expect(data.branchEvidence?.source).toBe("persisted-record");
		expect(data.branchEvidence?.authenticated).toBe(false);
		expect(data.branchEvidence?.nodes).toHaveLength(1);
		const node = data.branchEvidence!.nodes[0]!;
		expect(node.nodeId).toBe("n1");
		expect(node.selectedBranch).toEqual({
			index: 1,
			lens: "direct",
			reason: "most direct",
			selectorMode: "per-node",
			conclusion: "win conclusion",
		});
		expect(node.totEvidence?.allocatedBranches).toBe(3);
		expect(node.totEvidence?.branches).toEqual([
			{ index: 1, lens: "direct", steps: 5, survived: true, conclusion: "win conclusion" },
			{ index: 2, lens: "robust", steps: 5, survived: true },
			{ index: 3, lens: "complete", steps: 4, survived: false },
		]);
		// The graph view itself still never renders persisted totEvidence (F-23 posture unchanged).
		expect(data.graph?.nodes[0]?.totEvidence).toBeUndefined();
	});

	test("a bare record omits evidence, metrics and provenance cleanly", () => {
		const data = plannedView({
			sessionId: "33333333-4444-5555-6666-777777777777",
			at: 1,
			result: { xml: "", original: "plain prompt", root: "BUILD_PROMPT", source: "llm" },
		});
		expect(data.status).toBe("planned");
		expect(data.stageMetrics).toBeUndefined();
		expect(data.provenance).toBeUndefined();
		expect(data.branchEvidence).toBeUndefined();
	});

	test("branches[] + selectedBranch without totEvidence still surfaces the winner in full", () => {
		const record = {
			...richRecord,
			sessionId: "44444444-5555-6666-7777-888888888888",
			graph: {
				goal: "Build the thing well",
				nodes: [
					{
						id: "n1",
						title: "Understand",
						kind: "understand",
						question: "What is being built?",
						dependsOn: [],
						thinking: "1. Read the request.",
						conclusion: "win conclusion",
						branches: [
							{ thinking: "t", conclusion: "win conclusion", lens: "direct" },
							{ thinking: "t", conclusion: "lose conclusion", lens: "robust" },
						],
						selectedBranch: 0,
					},
				],
			},
		};
		const evidence = buildBranchEvidence(record as unknown as SessionRecord);
		expect(evidence?.nodes).toHaveLength(1);
		expect(evidence?.nodes[0]?.selectedBranch).toEqual({
			index: 1,
			lens: "direct",
			conclusion: "win conclusion",
		});
		expect(evidence?.nodes[0]?.branches).toEqual([
			{ index: 1, lens: "direct", conclusion: "win conclusion" },
			{ index: 2, lens: "robust" },
		]);
	});

	test("provenance falls back to the session id, named as itself, when no correlation id exists", () => {
		const record = {
			sessionId: "55555555-6666-7777-8888-999999999999",
			at: 1,
			result: {
				xml: "<BUILD_PROMPT><TASK>x</TASK></BUILD_PROMPT>",
				original: "x",
				root: "BUILD_PROMPT",
				source: "llm",
			},
		} as unknown as SessionRecord;
		const provenance = buildResultProvenance(record, record.sessionId);
		expect(provenance?.correlationId).toBeUndefined();
		expect(provenance?.sessionId).toBe("55555555-6666-7777-8888-999999999999");
		expect(provenance?.planDigest).toMatch(/^[0-9a-f]{64}$/);
	});

	test("F-2: provenance is labelled unauthenticated, like the branch evidence", () => {
		const data = plannedView(richRecord);
		expect(data.provenance?.authenticated).toBe(false);
	});

	test("F-1: a fallback selectedBranch past the projected rows surfaces no evidence for the node", () => {
		const branches = Array.from({ length: 20 }, (_, i) => ({
			thinking: "t",
			conclusion: `c${i + 1}`,
			lens: "direct",
		}));
		const record = {
			sessionId: "77777777-8888-9999-0000-111111111111",
			at: 1,
			result: {
				xml: "<BUILD_PROMPT><TASK>x</TASK></BUILD_PROMPT>",
				original: "x",
				root: "BUILD_PROMPT",
				source: "llm",
			},
			graph: {
				goal: "g",
				nodes: [
					{
						id: "n1",
						title: "t",
						kind: "generate",
						question: "q",
						dependsOn: [],
						branches,
						selectedBranch: 19,
					},
				],
			},
		} as unknown as SessionRecord;
		expect(buildBranchEvidence(record)).toBeUndefined();
	});

	test("F-3: a deeply nested graph yields no digest instead of an unbounded walk", () => {
		let deep: Record<string, unknown> = { leaf: "x" };
		for (let i = 0; i < 200; i++) deep = { nested: deep };
		const record = {
			sessionId: "88888888-9999-0000-1111-222222222222",
			at: 1,
			result: {
				xml: "<BUILD_PROMPT><TASK>x</TASK></BUILD_PROMPT>",
				original: "x",
				root: "BUILD_PROMPT",
				source: "llm",
			},
			graph: { goal: "g", nodes: [], ...deep },
		} as unknown as SessionRecord;
		expect(canonicalPlanText(record)).toBeUndefined();
		expect(planDigestOf(record)).toBeUndefined();
		expect(buildResultProvenance(record, record.sessionId)).toBeUndefined();
	});

	test("malformed evidence and metrics are dropped, never guessed", () => {
		const record = {
			sessionId: "66666666-7777-8888-9999-000000000000",
			at: 1,
			result: {
				xml: "<BUILD_PROMPT><TASK>x</TASK></BUILD_PROMPT>",
				original: "x",
				root: "BUILD_PROMPT",
				source: "llm",
			},
			stageMetrics: { stages: [{ stage: "uplift", lines: -1 }, { stage: 7, lines: 3 }, "junk"] },
			graph: {
				goal: "g",
				nodes: [
					{
						id: "n1",
						title: "t",
						kind: "generate",
						question: "q",
						dependsOn: [],
						totEvidence: {
							allocatedBranches: "many",
							branches: [null, { index: "x" }],
							selectedBranch: { index: 0 },
						},
					},
				],
			},
		} as unknown as SessionRecord;
		expect(buildBranchEvidence(record)).toBeUndefined();
		const data = plannedView(record as unknown as Record<string, unknown>);
		expect(data.stageMetrics).toBeUndefined();
		expect(data.branchEvidence).toBeUndefined();
	});
});
