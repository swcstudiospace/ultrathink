// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ResolvedGateway } from "../gateway/settings.ts";
import { guardCatalogueNames } from "../workflow/guard-catalogue.ts";
import {
	buildLoopTransitionEvent,
	buildStepTransitionEvent,
	emitEnvelopeEvent,
	projectWorkbookSteps,
	validateEnvelopeEvent,
	type EnvelopeEvent,
} from "./envelope.ts";
import { InMemoryStepStateStore, ingestStepEvent, type StepEvent } from "./ingest.ts";
import {
	compileWorkbook,
	validateWorkbook,
	type CompileWorkbookInput,
	type Workbook,
} from "./workbook.ts";

const GATEWAY: ResolvedGateway = {
	url: "https://gateway.example/desk",
	seat: "lead",
	token: "ut6-fixture-token",
	tokenSource: "DESK_GATEWAY_TOKEN",
	timeoutMs: 8_000,
};

const GRAPH_ID = "ut-ut6fix-0123abcd";
/** Digest of the uncited fixture workbook, computed with the compiler as it was before step citations existed (UT-6 pin). */
const UNCITED_DIGEST = "1de40acc22a1db317eca51bf6b3ee61f42e8eb988f3409f4027ef52929beeac6";

function fixtureInput(cited: boolean): CompileWorkbookInput {
	return {
		playbook: {
			name: "poteto-mode",
			version: "1",
			digest: createHash("sha256").update("poteto-mode@1").digest("hex"),
		},
		node: {
			graphId: GRAPH_ID,
			nodeId: "node-ut6",
			phase: "Execute",
			correlationId: "ut6-fixture:run-1",
		},
		steps: [
			{
				id: "step-1",
				instructionRef: "playbook:poteto-mode#step-1",
				requiredTools: [],
				requiredSkills: [],
				...(cited ? { guards: ["budget-gate", "workbook-complete"] } : {}),
				check: { kind: "command", command: "bun run test" },
				evidenceSlot: { artifact: "dispatch:step-1", digestField: "digest" },
				exitCriteria: "tests green",
			},
			{
				id: "step-2",
				instructionRef: "playbook:poteto-mode#step-2",
				requiredTools: [],
				requiredSkills: [],
				check: { kind: "manual" },
				evidenceSlot: { artifact: "dispatch:step-2", digestField: "digest" },
				exitCriteria: "operator confirms",
			},
		],
		context: {
			graphPosition: { phase: "Execute", nodeId: "node-ut6" },
			dependencies: [],
			acceptanceCriteria: ["envelope events emitted"],
		},
	};
}

interface Sent {
	body: { params?: { name?: string; arguments?: Record<string, unknown> } };
}

function scripted(handler: (sent: Sent) => Response): { fetchImpl: typeof fetch; sent: Sent[] } {
	const sent: Sent[] = [];
	const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as Sent["body"];
		sent.push({ body });
		return handler({ body });
	}) as typeof fetch;
	return { fetchImpl, sent };
}

function toolReply(payload: unknown): Response {
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false },
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

describe("guard citations in the workbook compiler (SPE-45181)", () => {
	test("an uncited workbook compiles to the pre-citation digest", () => {
		const workbook = compileWorkbook(fixtureInput(false));
		expect(workbook.digest).toBe(UNCITED_DIGEST);
		expect(workbook.steps[0]?.guards).toBeUndefined();
	});

	test("a cited workbook compiles against the live catalogue and keeps its citations", () => {
		const workbook = compileWorkbook({ ...fixtureInput(true), knownGuards: guardCatalogueNames() });
		expect(workbook.steps[0]?.guards).toEqual(["budget-gate", "workbook-complete"]);
		expect(workbook.steps[1]?.guards).toBeUndefined();
		expect(workbook.digest).not.toBe(UNCITED_DIGEST);
	});

	test("an unknown citation refuses compilation when the catalogue is supplied", () => {
		const input = fixtureInput(true);
		const step = input.steps[0];
		if (!step) throw new Error("fixture step missing");
		step.guards = ["no-such-guard"];
		expect(() => compileWorkbook({ ...input, knownGuards: guardCatalogueNames() })).toThrow(
			/unknown guard/,
		);
	});

	test("validation names an unknown citation and a malformed one", () => {
		const workbook = compileWorkbook({ ...fixtureInput(true), knownGuards: guardCatalogueNames() });
		const tampered: Workbook = {
			...workbook,
			steps: workbook.steps.map((step, index) =>
				index === 0 ? { ...step, guards: ["bogus"] } : step,
			),
		};
		const result = validateWorkbook(tampered, { knownGuards: guardCatalogueNames() });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.errors.join(" ")).toContain("unknown guard");
		const malformed = {
			...workbook,
			steps: workbook.steps.map((step, index) =>
				index === 0 ? { ...step, guards: "budget-gate" } : step,
			),
		};
		const shape = validateWorkbook(malformed);
		expect(shape.ok).toBe(false);
		if (!shape.ok) expect(shape.errors.join(" ")).toContain("guards must be an array");
	});
});

describe("workbook -> envelope events -> trace layer round trip (SPE-45182, SPE-45184)", () => {
	test("the round trip", async () => {
		const workbook = compileWorkbook({ ...fixtureInput(true), knownGuards: guardCatalogueNames() });
		const store = new InMemoryStepStateStore();
		const { fetchImpl, sent } = scripted(() => toolReply({ ok: true }));
		const events: EnvelopeEvent[] = [];
		let seq = 0;
		const evidenceDigest = createHash("sha256").update("ut6-evidence-step-1").digest("hex");

		const drive = async (event: StepEvent): Promise<void> => {
			const prior = store.get(workbook.digest, event.stepId);
			const result = ingestStepEvent(event, store, workbook);
			if (!result.ok)
				throw new Error(
					`ingest refused ${event.stepId} ${event.transition}: ${result.error.message}`,
				);
			const built = buildStepTransitionEvent({
				workbook,
				stepId: event.stepId,
				fromState: prior?.status ?? "pending",
				toState: result.state.status,
				at: event.at,
				seq: seq++,
				...(event.evidenceDigest ? { evidenceDigest: event.evidenceDigest } : {}),
			});
			if (!built.ok)
				throw new Error(`build refused ${event.stepId} ${event.transition}: ${built.reason}`);
			expect(await emitEnvelopeEvent(GATEWAY, built.event, fetchImpl)).toBe(true);
			events.push(built.event);
		};

		await drive({
			workbookDigest: workbook.digest,
			stepId: "step-1",
			transition: "started",
			at: "2026-12-07T00:00:01.000Z",
		});
		await drive({
			workbookDigest: workbook.digest,
			stepId: "step-1",
			transition: "check-passed",
			at: "2026-12-07T00:00:02.000Z",
		});
		await drive({
			workbookDigest: workbook.digest,
			stepId: "step-1",
			transition: "evidence-attached",
			evidenceDigest,
			at: "2026-12-07T00:00:03.000Z",
		});
		await drive({
			workbookDigest: workbook.digest,
			stepId: "step-2",
			transition: "started",
			at: "2026-12-07T00:00:04.000Z",
		});
		await drive({
			workbookDigest: workbook.digest,
			stepId: "step-2",
			transition: "check-failed",
			at: "2026-12-07T00:00:05.000Z",
		});

		// Every accepted transition reached the fabric as a note event.
		expect(sent).toHaveLength(5);
		const payloads = sent.map((call) => {
			expect(call.body.params?.name).toBe("desk_event_emit");
			const args = call.body.params?.arguments ?? {};
			expect(args.kind).toBe("note");
			expect(args.graph_id).toBe(GRAPH_ID);
			return args.payload as Record<string, unknown>;
		});

		// The first payload is the conformance vector, field by field (the
		// gateway adds its own summary field to the payload; it is not part
		// of the event).
		const { summary: _summary, ...first } = payloads[0] as Record<string, unknown>;
		expect(first).toEqual({
			action: "loop.transition",
			source: "emitted",
			schema_version: "1",
			graph_id: GRAPH_ID,
			node_id: "node-ut6",
			phase: "execute",
			from_state: "pending",
			to_state: "started",
			correlation_id: "ut6-fixture:run-1",
			actor: "ultrathink",
			evidence_refs: [`wb:${workbook.digest}`],
			idempotency_key: `ut6.${createHash("sha256")
				.update(["step", workbook.digest, "step-1", "0", "started"].join("\n"))
				.digest("hex")
				.slice(0, 48)}`,
			wall_ts: "2026-12-07T00:00:01.000Z",
			seq: 0,
			step_id: "step-1",
			workbook: `wb:${workbook.digest}`,
			guards: ["budget-gate", "workbook-complete"],
		});

		// Every emitted payload passes the fabric parser mirror.
		for (const payload of payloads) {
			const { summary: _s, ...eventOnly } = payload;
			expect(validateEnvelopeEvent(eventOnly)).toEqual({ ok: true });
		}

		// The workbook-steps trace layer reconstructs both steps from the
		// emitted events alone.
		const projection = projectWorkbookSteps(events, workbook.digest);
		expect(projection).toEqual({
			workbook: `wb:${workbook.digest}`,
			graphId: GRAPH_ID,
			nodeId: "node-ut6",
			steps: [
				{
					stepId: "step-1",
					guards: ["budget-gate", "workbook-complete"],
					transitions: [
						{ seq: 0, fromState: "pending", toState: "started", at: "2026-12-07T00:00:01.000Z" },
						{
							seq: 1,
							fromState: "started",
							toState: "check-passed",
							at: "2026-12-07T00:00:02.000Z",
						},
						{
							seq: 2,
							fromState: "check-passed",
							toState: "complete",
							at: "2026-12-07T00:00:03.000Z",
						},
					],
				},
				{
					stepId: "step-2",
					guards: [],
					transitions: [
						{ seq: 3, fromState: "pending", toState: "started", at: "2026-12-07T00:00:04.000Z" },
						{
							seq: 4,
							fromState: "started",
							toState: "check-failed",
							at: "2026-12-07T00:00:05.000Z",
						},
					],
				},
			],
		});
		expect(projectWorkbookSteps(events, "0".repeat(64))).toBeUndefined();

		// The evidence-attached event cites the evidence digest.
		expect(events[2]?.evidence_refs).toEqual([`wb:${workbook.digest}`, evidenceDigest]);
	});

	test("emission is fail-open: a down gateway returns false, never throws", async () => {
		const workbook = compileWorkbook(fixtureInput(false));
		const built = buildStepTransitionEvent({
			workbook,
			stepId: "step-1",
			fromState: "pending",
			toState: "started",
			at: "2026-12-07T00:00:01.000Z",
			seq: 0,
		});
		if (!built.ok) throw new Error(built.reason);
		const { fetchImpl } = scripted(() => new Response("down", { status: 503 }));
		expect(await emitEnvelopeEvent(GATEWAY, built.event, fetchImpl)).toBe(false);
	});
});

describe("envelope builder refusals", () => {
	test("an unmappable phase refuses", () => {
		const input = fixtureInput(false);
		input.node = { ...input.node, phase: "Deploy" };
		const workbook = compileWorkbook(input);
		const built = buildStepTransitionEvent({
			workbook,
			stepId: "step-1",
			fromState: "pending",
			toState: "started",
			at: "2026-12-07T00:00:01.000Z",
			seq: 0,
		});
		expect(built.ok).toBe(false);
		if (!built.ok) expect(built.reason).toContain("names no loop phase");
	});

	test("a missing correlation id refuses: it is never invented", () => {
		const input = fixtureInput(false);
		input.node = { graphId: GRAPH_ID, nodeId: "node-ut6", phase: "Execute" };
		const workbook = compileWorkbook(input);
		const built = buildStepTransitionEvent({
			workbook,
			stepId: "step-1",
			fromState: "pending",
			toState: "started",
			at: "2026-12-07T00:00:01.000Z",
			seq: 0,
		});
		expect(built.ok).toBe(false);
		if (!built.ok) expect(built.reason).toContain("no correlation id");
	});

	test("an unknown step refuses", () => {
		const workbook = compileWorkbook(fixtureInput(false));
		const built = buildStepTransitionEvent({
			workbook,
			stepId: "step-9",
			fromState: "pending",
			toState: "started",
			at: "2026-12-07T00:00:01.000Z",
			seq: 0,
		});
		expect(built.ok).toBe(false);
	});
});

describe("phase-loop transition events (F4 layer 1)", () => {
	const graphDigest = "d".repeat(64);

	test("an accepted record builds with its graph digest cited", () => {
		const built = buildLoopTransitionEvent(
			{
				at: "2026-12-07T00:01:00.000Z",
				from: "ready",
				event: "attempt(Execute)",
				to: "executing",
				accepted: true,
				refusals: [],
				seq: 7,
				traceId: "corr-loop-1",
				graphPtr: { graphId: GRAPH_ID, loopSeq: 7, at: "2026-12-07T00:01:00.000Z", graphDigest },
			},
			{ graphId: GRAPH_ID, nodeId: "node-ut6", phase: "Execute" },
		);
		if (!built.ok) throw new Error(built.reason);
		expect(built.event.phase).toBe("execute");
		expect(built.event.from_state).toBe("ready");
		expect(built.event.to_state).toBe("executing");
		expect(built.event.evidence_refs).toEqual([graphDigest]);
		expect(built.event.event).toBe("attempt(Execute)");
		expect(built.event.accepted).toBe(true);
		expect(built.event.seq).toBe(7);
		expect(validateEnvelopeEvent(built.event)).toEqual({ ok: true });
	});

	test("a refused record carries its refusals and codes", () => {
		const built = buildLoopTransitionEvent(
			{
				at: "2026-12-07T00:02:00.000Z",
				from: "ready",
				event: "attempt(Execute)",
				to: "ready",
				accepted: false,
				refusals: ["runtime is not connected"],
				refusalCodes: ["RUNTIME_NOT_CONNECTED"],
				seq: 8,
				traceId: "corr-loop-1",
			},
			{ graphId: GRAPH_ID, nodeId: "node-ut6", phase: "Execute" },
		);
		if (!built.ok) throw new Error(built.reason);
		expect(built.event.accepted).toBe(false);
		expect(built.event.refusals).toEqual(["runtime is not connected"]);
		expect(built.event.refusalCodes).toEqual(["RUNTIME_NOT_CONNECTED"]);
		expect(built.event.evidence_refs).toEqual([]);
	});

	test("a legacy record needs the caller's sequence and correlation", () => {
		const record = {
			at: "2026-12-07T00:03:00.000Z",
			from: "ready" as const,
			event: "attempt(Plan)",
			to: "executing" as const,
			accepted: true,
			refusals: [],
		};
		const bare = buildLoopTransitionEvent(record, {
			graphId: GRAPH_ID,
			nodeId: "node-ut6",
			phase: "Plan",
		});
		expect(bare.ok).toBe(false);
		const supplied = buildLoopTransitionEvent(record, {
			graphId: GRAPH_ID,
			nodeId: "node-ut6",
			phase: "Plan",
			correlationId: "corr-legacy-1",
			seq: 3,
		});
		if (!supplied.ok) throw new Error(supplied.reason);
		expect(supplied.event.seq).toBe(3);
		expect(supplied.event.correlation_id).toBe("corr-legacy-1");
	});
});

describe("validateEnvelopeEvent: the parser mirror", () => {
	const valid = (): Record<string, unknown> => ({
		action: "loop.transition",
		source: "emitted",
		schema_version: "1",
		graph_id: GRAPH_ID,
		node_id: "node-ut6",
		phase: "execute",
		from_state: "pending",
		to_state: "started",
		correlation_id: "ut6-fixture:run-1",
		actor: "ultrathink",
		evidence_refs: [],
		idempotency_key: "ut6.0123456789abcdef",
		wall_ts: "2026-12-07T00:00:01.000Z",
		seq: 0,
	});

	test("accepts a well-formed event", () => {
		expect(validateEnvelopeEvent(valid())).toEqual({ ok: true });
	});

	test("an unknown schema major is refused at the version gate, never upgraded", () => {
		const result = validateEnvelopeEvent({ ...valid(), schema_version: "2" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe("unknown-schema-version");
			expect(result.field).toBe("schema_version");
		}
	});

	test("a tampered idempotency key fails the pattern check", () => {
		const result = validateEnvelopeEvent({ ...valid(), idempotency_key: "short" });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.field).toBe("idempotency_key");
	});

	test("a phase outside the closed set is refused", () => {
		const result = validateEnvelopeEvent({ ...valid(), phase: "deploy" });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.field).toBe("phase");
	});
});
