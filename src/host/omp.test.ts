// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_STATE_DIR_PREFIX } from "../test.state-dir.ts";
import type { Api, AssistantMessage, Effort, Model } from "@oh-my-pi/pi-ai";
import { writeControl, writeSession } from "../claude/state.ts";
import { Flag } from "@oh-my-pi/pi-ai/error";
import { RetryExhaustedError } from "../resilience/retry.ts";
import { readReport } from "../completion-report.ts";
import { briefDigest, LANE_LOCK_BUSY, writeLaneFile } from "../swarm/lane.ts";
import type { ClassifyVerdict } from "../swarm/classify.ts";
import { type LaneClassify, spawnLanes, type TeamsFs } from "../swarm/teams.ts";
import { runUplift } from "../uplift/run.ts";
import type { TrackPlan } from "../track/types.ts";
import { defaultPendingStore, PENDING_GATE_HELD_REASON } from "../track/pending.ts";
import { DEFAULT_SHIP_CONFIG, type ShipConfig } from "../ship/types.ts";
import { DEFAULT_HINDSIGHT_CONFIG } from "../hindsight/types.ts";
import { DEFAULT_TEACH_CONFIG, type CaptureMode, type TeachDigest } from "../teach/types.ts";
import type { ModelIntent, ModelResolution, SelectedEngine } from "./engine.ts";
import {
	createNativeEnginePlanner,
	createNativeEngineSelector,
	gateStalled,
	QUICK_USAGE,
	readOpenWikiState,
	readReviewState,
	repoOfPath,
} from "./omp.ts";
import type {
	NativeEngineDeps,
	OmpNativeRuntime,
	OmpPlan,
	OmpPlanRequest,
	ShipPrecheck,
} from "./omp.ts";
import {
	controlled,
	fakeModel,
	fakeRuntime,
	flush,
	planReply,
	quietConfig,
	recorder,
	reply,
	setup,
	stageAnswer,
	tuiCtx,
	userText,
} from "./omp-test.helpers.ts";
import type { ProgressEvent } from "./progress.ts";
import type { PlanView } from "./view.ts";

/** Timers the test fires by hand: the remount, race and flight-limit timers arm here instead of on the real clock. */
type ManualTimers = {
	timers: {
		setTimeout(fn: () => void, ms: number): NodeJS.Timeout;
		clearTimeout(handle: NodeJS.Timeout | undefined): void;
	};
	/** Runs the oldest pending timer of `ms`, waiting until the code has armed one. */
	fire: (ms: number) => Promise<void>;
	/** Timers armed and neither fired nor cleared. */
	pending: () => number;
};

function manualTimers(): ManualTimers {
	const armed: Array<{ ms: number; run: () => void; handle: NodeJS.Timeout }> = [];
	const live = new Set<NodeJS.Timeout>();
	const waiting: Array<() => void> = [];
	const timers: ManualTimers["timers"] = {
		setTimeout: (run, ms) => {
			// reason: the port's handle is opaque; the test tracks it by identity and never reads it
			const handle = {} as NodeJS.Timeout;
			armed.push({ ms, run, handle });
			live.add(handle);
			for (const wake of waiting.splice(0)) wake();
			return handle;
		},
		clearTimeout: (handle) => {
			if (handle) live.delete(handle);
		},
	};
	const fire = async (ms: number): Promise<void> => {
		const entry = armed.find((candidate) => live.has(candidate.handle) && candidate.ms === ms);
		if (!entry) {
			const { promise, resolve } = Promise.withResolvers<void>();
			waiting.push(resolve);
			await promise;
			return fire(ms);
		}
		live.delete(entry.handle);
		entry.run();
	};
	return { timers, fire, pending: () => live.size };
}

describe("omp extension", () => {
	test("fast plan is returned inline", async () => {
		const { run, sent } = setup(async () => "PLAN");
		expect(await run()).toEqual({
			message: {
				customType: "ultrathink-plan",
				content: "PLAN",
				display: true,
				attribution: "agent",
			},
		});
		await flush();
		expect(sent).toHaveLength(0);
	});

	test("empty fast plan injects only the did-not-complete notice", async () => {
		const { run } = setup(async () => "");
		// hardened: explicit notice instead of silence (omp-delivery.test.ts)
		expect(await run()).toEqual({
			message: {
				customType: "ultrathink-plan",
				content: gateStalled("the planner produced no plan"),
				display: true,
				attribution: "agent",
			},
		});
	});

	test("with default options a plan released after the call starts is returned inline, not the fallback", async () => {
		// The race is the shipped 25 s default, passed explicitly because the harness always sets it; maxRunMs is left unset.
		const gate = Promise.withResolvers<void>();
		const { run, sent } = setup(async () => {
			await gate.promise;
			return "PLAN";
		}, 25_000);
		const result = run();
		gate.resolve();
		expect(await result).toEqual({
			message: {
				customType: "ultrathink-plan",
				content: "PLAN",
				display: true,
				attribution: "agent",
			},
		});
		await flush();
		expect(sent).toHaveLength(0);
	});

	test("maxRunMs 0 starts no flight timer: a slow flight is not aborted and its plan still lands as an aside", async () => {
		const runs: {
			request: OmpPlanRequest;
			signal: AbortSignal;
			gate: PromiseWithResolvers<string>;
		}[] = [];
		const manual = manualTimers();
		const { run, sent } = setup(
			(request, signal) => {
				const gate = Promise.withResolvers<string>();
				runs.push({ request, signal, gate });
				return gate.promise;
			},
			1,
			{ maxRunMs: 0, timers: manual.timers },
		);
		// The race limit is 1 ms: its timer fires by hand; the turn starts at once with no hold text.
		const running = run();
		await manual.fire(1);
		expect(await running).toBeUndefined();
		// With maxRunMs 0 the flight arms no limit timer, so none is pending once the race has ended.
		expect(manual.pending()).toBe(0);
		expect(runs[0]?.signal.aborted).toBe(false);
		expect(runs[0]?.request.isCurrent?.()).toBe(true);
		expect(runs[0]?.request.deadline).toBeUndefined();
		runs[0]?.gate.resolve("PLAN");
		await flush();
		expect(sent).toEqual([
			{
				message: {
					customType: "ultrathink-plan",
					content: "PLAN",
					display: true,
					attribution: "agent",
				},
				options: { deliverAs: "aside" },
			},
		]);
	});

	test("slow plan starts the turn at once then delivers aside once", async () => {
		const gate = controlled();
		const { run, sent } = setup(gate.plan, 1);
		expect(await run()).toBeUndefined();
		expect(sent).toHaveLength(0);
		gate.resolve("PLAN");
		await flush();
		expect(sent).toEqual([
			{
				message: {
					customType: "ultrathink-plan",
					content: "PLAN",
					display: true,
					attribution: "agent",
				},
				options: { deliverAs: "aside" },
			},
		]);
	});

	test("slow empty plan delivers the did-not-complete notice after three relaunches", async () => {
		const gate = controlled();
		const { run, sent } = setup(gate.plan, 1);
		await run();
		gate.resolve("");
		// hardened: the relaunched planner settles after more microtask hops than one flush covers (omp-delivery.test.ts)
		for (let hop = 0; hop < 50 && sent.length === 0; hop++) await flush();
		// the first attempt and its three relaunches: the planner runs exactly four times before the notice
		expect(gate.calls()).toBe(4);
		expect(sent).toHaveLength(1);
		// hardened: explicit notice instead of silence (omp-delivery.test.ts)
		expect((sent[0]!.message as { content: string }).content).toBe(
			gateStalled("the planner produced no plan"),
		);
	});

	test("re-entry reuses the in-flight plan", async () => {
		const gate = controlled();
		const { run, sent } = setup(gate.plan, 1);
		await Promise.all([run(), run()]);
		await run();
		gate.resolve("PLAN");
		await flush();
		expect(gate.calls()).toBe(1);
		expect(sent.length).toBeLessThanOrEqual(1);
	});

	const PLAN_MSG = {
		customType: "ultrathink-plan",
		content: `PLAN\n<GRAPH_OF_THOUGHT>\n<NODE id="n1" kind="task" title="Do thing"/>\n</GRAPH_OF_THOUGHT>`,
		display: true,
		attribution: "agent",
	} as const;

	test("re-entry after starting at once returns undefined again without inline plan", async () => {
		const gate = controlled();
		const { run, sent } = setup(gate.plan, 1);
		expect(await run()).toBeUndefined();
		const second = run();
		gate.resolve(
			`PLAN\n<GRAPH_OF_THOUGHT>\n<NODE id="n1" kind="task" title="Do thing"/>\n</GRAPH_OF_THOUGHT>`,
		);
		expect(await second).toBeUndefined();
		await flush();
		expect(gate.calls()).toBe(1);
		expect(sent).toEqual([{ message: PLAN_MSG, options: { deliverAs: "aside" } }]);
	});

	test("re-entry after inline plan returns the same plan", async () => {
		let calls = 0;
		const { run, sent } = setup(async () => {
			calls++;
			return `PLAN\n<GRAPH_OF_THOUGHT>\n<NODE id="n1" kind="task" title="Do thing"/>\n</GRAPH_OF_THOUGHT>`;
		});
		expect(await run()).toEqual({ message: PLAN_MSG });
		await flush();
		expect(await run()).toEqual({ message: PLAN_MSG });
		expect(calls).toBe(1);
		expect(sent).toHaveLength(0);
	});

	test("re-entry after aside delivery injects nothing", async () => {
		const gate = controlled();
		const { run, sent } = setup(gate.plan, 1);
		await run();
		gate.resolve("PLAN");
		await flush();
		expect(await run()).toBeUndefined();
		await flush();
		expect(gate.calls()).toBe(1);
		expect(sent).toHaveLength(1);
	});

	test("an identical resend after an inline plan is planned again", async () => {
		let calls = 0;
		const { run, emit } = setup(async () => {
			calls++;
			return `PLAN\n<GRAPH_OF_THOUGHT>\n<NODE id="n1" kind="task" title="Do thing"/>\n</GRAPH_OF_THOUGHT>`;
		});
		expect(await run()).toEqual({ message: PLAN_MSG });
		emit("turn_start");
		expect(await run()).toEqual({ message: PLAN_MSG });
		expect(calls).toBe(2);
	});

	test("an identical resend after an aside delivery is planned again", async () => {
		const first = Promise.withResolvers<string>();
		let calls = 0;
		const { run, sent, emit } = setup(
			() => (++calls === 1 ? first.promise : Promise.resolve("PLAN 2")),
			1,
		);
		expect(await run()).toBeUndefined();
		emit("turn_start");
		first.resolve("PLAN 1");
		await flush();
		expect(sent).toEqual([
			{ message: { ...PLAN_MSG, content: "PLAN 1" }, options: { deliverAs: "aside" } },
		]);
		expect(await run()).toEqual({ message: { ...PLAN_MSG, content: "PLAN 2" } });
		expect(calls).toBe(2);
	});

	const VIEW: PlanView = {
		root: "BUILD_PROMPT",
		source: "llm",
		elapsedMs: 1200,
		nodes: [{ id: "n1", title: "Do thing", kind: "task", wave: 0, dependsOn: [], steps: [] }],
		waves: [["n1"]],
		clarifications: [],
	};

	test("tui session mounts the bar above the editor, then re-mounts once per tick after other handlers", async () => {
		const t = tuiCtx();
		const manual = manualTimers();
		const { emit } = setup(async () => "", 1_000, { timers: manual.timers }, t.ctx);
		emit("session_start");
		expect(t.widgets).toHaveLength(1);
		expect(t.widgets[0]!.key).toBe("ultrathink");
		expect(t.widgets[0]!.options).toEqual({ placement: "aboveEditor" });
		emit("agent_start");
		expect(t.widgets).toHaveLength(1);
		// The remount is a zero-delay timer by design (after every other extension's handler); fire it by hand.
		await manual.fire(0);
		expect(t.widgets).toHaveLength(2);
		expect(t.widgets[1]!.factory).toBe(t.widgets[0]!.factory);
		expect(emit("input")).toBeUndefined();
		emit("tool_execution_end");
		emit("tool_execution_start");
		emit("turn_end");
		expect(t.widgets).toHaveLength(2);
		await manual.fire(0);
		expect(t.widgets).toHaveLength(3);
		expect(t.widgets[2]!.factory).toBe(t.widgets[0]!.factory);
		expect(t.widgets[2]!.options).toEqual({ placement: "aboveEditor" });
	});

	test("non-tui or no-UI sessions mount no bar", async () => {
		for (const extra of [{ mode: "rpc" }, { hasUI: false }]) {
			const t = tuiCtx();
			const manual = manualTimers();
			const { emit } = setup(
				async () => "",
				1_000,
				{ timers: manual.timers },
				{ ...t.ctx, ...extra },
			);
			emit("session_start");
			emit("agent_start");
			emit("input");
			// Without a UI no remount is armed, so no timer is pending and no bar mounts.
			expect(manual.pending()).toBe(0);
			expect(t.widgets).toHaveLength(0);
		}
	});

	test("planner events reach the bar and inline delivery carries details", async () => {
		const t = tuiCtx();
		const stage = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<OmpPlan>();
		const { run, emit } = setup(
			async (_req, _signal, onEvent) => {
				onEvent?.({ type: "begin", at: 1, sessionId: "s1", engine: "grok" });
				onEvent?.({ type: "stage", at: 2, stage: "uplift", phase: "start" });
				stage.resolve();
				return gate.promise;
			},
			1_000,
			{},
			t.ctx,
		);
		emit("session_start");
		const result = run();
		await stage.promise;
		expect(t.line()).toContain("uplift");
		gate.resolve({
			context: `PLAN\n<GRAPH_OF_THOUGHT>\n<NODE id="n1" kind="task" title="Do thing"/>\n</GRAPH_OF_THOUGHT>`,
			view: VIEW,
		});
		expect(await result).toEqual({ message: { ...PLAN_MSG, details: VIEW } });
		expect(t.renders()).toBeGreaterThan(0);
	});

	test("slow plan starts the turn at once then delivers the view via aside", async () => {
		const t = tuiCtx();
		const gate = Promise.withResolvers<OmpPlan>();
		const manual = manualTimers();
		const { run, sent, emit } = setup(() => gate.promise, 1, { timers: manual.timers }, t.ctx);
		emit("session_start");
		const running = run();
		// The race limit is 1 ms: its timer fires by hand while the plan is still held; the turn starts at once.
		await manual.fire(1);
		expect(await running).toBeUndefined();
		const pendingLine = t.line();
		gate.resolve({
			context: `PLAN\n<GRAPH_OF_THOUGHT>\n<NODE id="n1" kind="task" title="Do thing"/>\n</GRAPH_OF_THOUGHT>`,
			view: VIEW,
		});
		await flush();
		expect(sent).toEqual([
			{ message: { ...PLAN_MSG, details: VIEW }, options: { deliverAs: "aside" } },
		]);
		expect(t.line()).not.toBe(pendingLine);
	});

	test("an uplift final before the race starts the turn at once until the whole plan arrives as an aside", async () => {
		const t = tuiCtx();
		const gate = Promise.withResolvers<OmpPlan>();
		const manual = manualTimers();
		const { run, sent, emit } = setup(
			(request) => {
				request.onUplift?.({ context: "<UPLIFT>u</UPLIFT>" });
				return gate.promise;
			},
			1,
			{ timers: manual.timers },
			t.ctx,
		);
		emit("session_start");
		const running = run();
		// The race limit is 1 ms: its timer fires by hand while the final plan is still held; the turn starts at once.
		await manual.fire(1);
		expect(await running).toBeUndefined();
		// A ready late plan (planXml(1) from omp-flight.test.ts: a closed BUILD_PROMPT spec
		// with one graph node, matching VIEW's one node) delivers as exactly one aside.
		gate.resolve({
			context:
				'Ultrathink plan\n<BUILD_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c</CONTEXT><SCOPE>s</SCOPE><CONSTRAINTS>k</CONSTRAINTS><ACCEPTANCE_CRITERIA>a</ACCEPTANCE_CRITERIA><GRAPH_OF_THOUGHT><NODE id="n1" kind="task" title="t"></NODE></GRAPH_OF_THOUGHT></BUILD_PROMPT>',
			view: VIEW,
		});
		await flush();
		expect(sent).toHaveLength(1);
		expect(sent[0]!.options).toEqual({ deliverAs: "aside" });
		expect(t.line()).not.toContain("arrives as aside");
	});
	test("a partial late plan renders one advisory aside: no prompt-turn text, no banned strings (AC-79, W3)", async () => {
		const t = tuiCtx();
		const gate = Promise.withResolvers<OmpPlan>();
		const manual = manualTimers();
		const { run, sent, emit } = setup(
			(request) => {
				request.onUplift?.({ context: "<UPLIFT>u</UPLIFT>" });
				return gate.promise;
			},
			1,
			{ timers: manual.timers },
			t.ctx,
		);
		emit("session_start");
		const running = run();
		await manual.fire(1);
		// No prompt-turn text: the turn starts at once and the request continues (AC-72).
		expect(await running).toBeUndefined();
		// "PLAN" carries no graph node, so the gate verdict is partial_failure: one advisory aside.
		gate.resolve({ context: "PLAN", view: VIEW });
		await flush();
		// Modeled on omp-flight.test.ts: exactly one advisory aside naming the short count, 0 banned strings.
		const advisory =
			"Plan note: 0 of 1 nodes. Warning: incomplete-verdict refresh pending. Planning continues automatically under autonomous mode.";
		expect(sent).toEqual([
			{
				message: {
					customType: "ultrathink-plan",
					content: advisory,
					display: true,
					details: VIEW,
					attribution: "agent",
				},
				options: { deliverAs: "aside" },
			},
		]);
		expect(advisory.match(/Warning:/g)).toHaveLength(1);
		expect(advisory).not.toMatch(/\b(STOP|proceed|confirm)\b/i);
		// Fatal-path silence is unchanged: fatal verdicts never inject the plan inline (omp-flight.test.ts covers the gateStalled aside).
	});

	test("a throwing setWidget does not break planning", async () => {
		const t = tuiCtx(() => {
			throw new Error("boom");
		});
		const manual = manualTimers();
		const { run, emit } = setup(
			async () =>
				`PLAN\n<GRAPH_OF_THOUGHT>\n<NODE id="n1" kind="task" title="Do thing"/>\n</GRAPH_OF_THOUGHT>`,
			1_000,
			{ timers: manual.timers },
			t.ctx,
		);
		emit("session_start");
		emit("agent_start");
		expect(await run()).toEqual({ message: PLAN_MSG });
		// The deferred remount runs by hand; its throw is swallowed by the mount guard.
		await manual.fire(0);
	});

	test("the frame timer renders while animating and once more after it stops", async () => {
		const t = tuiCtx();
		let tick: (() => void) | undefined;
		let clock = 1_000;
		const gate = Promise.withResolvers<OmpPlan>();
		const ctx = { ...t.ctx, setInterval: (callback: () => void) => void (tick = callback) };
		const { run, emit } = setup(() => gate.promise, 1_000, { now: () => clock }, ctx);
		emit("session_start");
		t.line();
		const result = run();
		await flush();
		let before = t.renders();
		tick?.();
		tick?.();
		expect(t.renders() - before).toBe(2);
		gate.resolve({ context: "PLAN", view: VIEW });
		await result;
		// The aside settles asynchronously after the turn starts; drain until the store leaves planning.
		for (let hop = 0; hop < 100; hop++) await flush();
		clock += 60_000;
		before = t.renders();
		tick?.();
		tick?.();
		tick?.();
		expect(t.renders() - before).toBe(1);
	});

	test("a deferred plan that settles after a newer prompt began is dropped, not delivered", async () => {
		const t = tuiCtx();
		const flights = new Map<
			string,
			{ onEvent: (event: ProgressEvent) => void; gate: PromiseWithResolvers<OmpPlan> }
		>();
		const { run, sent, emit } = setup(
			(req, _signal, onEvent) => {
				const gate = Promise.withResolvers<OmpPlan>();
				flights.set(req.prompt, { onEvent: onEvent!, gate });
				return gate.promise;
			},
			1,
			{ now: () => 5_000 },
			t.ctx,
		);
		emit("session_start");
		await run("A");
		const a = flights.get("A")!;
		a.onEvent({ type: "begin", at: 1, sessionId: "s1", engine: "grok" });
		emit("turn_start");
		await run("B");
		const b = flights.get("B")!;
		b.onEvent({ type: "begin", at: 2, sessionId: "s1", engine: "grok" });
		b.onEvent({ type: "stage", at: 3, stage: "uplift", phase: "start" });
		const bLine = t.line();
		expect(bLine).toContain("uplift");

		a.onEvent({ type: "stage", at: 4, stage: "think", phase: "start" });
		a.gate.resolve({ context: "PLAN A", view: VIEW });
		await flush();
		expect(sent).toEqual([]);
		expect(t.line()).toBe(bLine);

		b.onEvent({ type: "stage", at: 5, stage: "think", phase: "start" });
		expect(t.line()).toContain("think");
		b.gate.resolve({ context: "PLAN B" });
		await flush();
		expect(sent).toEqual([
			{ message: { ...PLAN_MSG, content: "PLAN B" }, options: { deliverAs: "aside" } },
		]);
	});

	test("a deferred plan still lands after its own turns start", async () => {
		const gate = controlled();
		const { run, sent, emit } = setup(gate.plan, 1);
		await run();
		emit("turn_start");
		emit("turn_start");
		gate.resolve(
			`PLAN\n<GRAPH_OF_THOUGHT>\n<NODE id="n1" kind="task" title="Do thing"/>\n</GRAPH_OF_THOUGHT>`,
		);
		await flush();
		expect(sent).toEqual([{ message: PLAN_MSG, options: { deliverAs: "aside" } }]);
	});

	test("the planner request carries one snapshot of the live ctx.model, which wins over current() without blending", async () => {
		const live = fakeModel("acme", "Sol-1.Opaque");
		const other = fakeModel("other", "x");
		const { runtime } = fakeRuntime([live, other], { current: () => other });
		let seen: OmpPlanRequest | undefined;
		const { run } = setup(
			async (request) => {
				seen = request;
				return "";
			},
			1_000,
			{},
			{ model: live, ...runtime },
		);
		await run("do it");
		expect(seen?.modelSource).toBe("ctx.model");
		// A copy of the whole Model (data cloned, header resolver kept), never the host-owned object.
		expect(seen?.model).not.toBe(live);
		expect(seen?.model).toEqual(live);
		expect(seen?.model?.resolveHeaders).toBe(live.resolveHeaders);
		expect(seen?.native?.modelRegistry).toBe(runtime.modelRegistry);
	});

	test("without ctx.model the planner request falls back to ctx.models.current()", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live], { current: () => live });
		let seen: OmpPlanRequest | undefined;
		const { run } = setup(
			async (request) => {
				seen = request;
				return "";
			},
			1_000,
			{},
			{ ...runtime },
		);
		await run("do it");
		expect(seen?.modelSource).toBe("ctx.models.current");
		expect(seen?.model).toEqual(live);
	});

	test("a session file is never a model source: without a live model or host runtime the request has neither", async () => {
		let seen: OmpPlanRequest | undefined;
		const { run } = setup(
			async (request) => {
				seen = request;
				return "";
			},
			1_000,
			{},
			{ sessionManager: { getSessionId: () => "s1", getSessionFile: () => "/s.jsonl" } },
		);
		await run("do it");
		expect(seen && "model" in seen).toBe(false);
		expect(seen && "native" in seen).toBe(false);
	});
});

describe("slash commands", () => {
	let stateDir: string;
	beforeEach(() => {
		stateDir = mkdtempSync(join(tmpdir(), "ut-omp-cmd-"));
	});
	afterEach(() => {
		rmSync(stateDir, { recursive: true, force: true });
	});

	const counting = () => {
		const prompts: string[] = [];
		const plan = async (request: { prompt: string }) => {
			prompts.push(request.prompt);
			return "PLAN";
		};
		return { plan, prompts };
	};

	test("track command offers on/off completions", () => {
		const { commands } = setup(async () => "PLAN", 1_000, { stateDir });
		const complete = commands.get("ultrathink-track")!.getArgumentCompletions!;
		expect((complete("") as { value: string }[]).map((item) => item.value)).toEqual(["on", "off"]);
		expect((complete("of") as { value: string }[]).map((item) => item.value)).toEqual(["off"]);
	});

	test("off then status writes control state and notifies runControl's text", async () => {
		const { command, notices } = setup(async () => "PLAN", 1_000, { stateDir });
		await command("ultrathink-off");
		expect(JSON.parse(readFileSync(join(stateDir, "control.json"), "utf8")).enabled).toBe(false);
		await command("ultrathink-status");
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("Prompt Uplift off");
	});

	test("a held control.json lock fails the slash command after about 2 s and writes nothing", async () => {
		writeControl(stateDir, { thinkEnabled: true });
		const before = readFileSync(join(stateDir, "control.json"), "utf8");
		// A live helper process holds the control lock for 15 s; the TUI must not wait for it (30 s with the CLI policy).
		const holder = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			import { withFileLock } from ${JSON.stringify(join(import.meta.dir, "../claude/atomic.ts"))};
			withFileLock(${JSON.stringify(join(stateDir, "control.json"))}, () => {
				process.stdout.write("ready");
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
			}, { timeoutMs: 5000 });
		`,
			],
			{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		try {
			const reader = holder.stdout.getReader();
			let ready = "";
			while (ready.length < "ready".length) {
				const chunk = await reader.read();
				if (chunk.done) break;
				ready += new TextDecoder().decode(chunk.value);
			}
			reader.releaseLock();
			expect(ready).toBe("ready");
			const { command, notices } = setup(async () => "PLAN", 1_000, { stateDir });
			const started = Date.now();
			await command("ultrathink-off");
			expect(Date.now() - started).toBeLessThan(10_000);
			expect(notices).toEqual([
				"ultrathink: control.json is locked by another process; nothing was changed, try again in a moment",
			]);
			expect(readFileSync(join(stateDir, "control.json"), "utf8")).toBe(before);
		} finally {
			holder.kill();
			await holder.exited;
		}
	}, 60_000);

	test("quick sends the message unplanned; the next message plans again", async () => {
		const planner = counting();
		const { command, run, userMessages, sent } = setup(planner.plan, 1_000, { stateDir });
		await command("ultrathink-quick", "  hello  ");
		expect(userMessages).toEqual(["hello"]);
		expect(await run("hello")).toBeUndefined();
		// Omp may re-run before_agent_start for the same delivery.
		expect(await run("hello")).toBeUndefined();
		await flush();
		expect(planner.prompts).toEqual([]);
		expect(sent).toHaveLength(0);
		expect(await run("next")).toEqual({
			message: {
				customType: "ultrathink-plan",
				content: "PLAN",
				display: true,
				attribution: "agent",
			},
		});
		expect(planner.prompts).toEqual(["next"]);
	});

	test("a quick message drops the pending plan of an earlier prompt", async () => {
		const gate = controlled();
		const t = tuiCtx();
		const { command, run, sent, emit } = setup(gate.plan, 1, { stateDir }, t.ctx);
		emit("session_start");
		await run("A");
		emit("turn_start");
		await command("ultrathink-quick", "hello");
		expect(await run("hello")).toBeUndefined();
		gate.resolve("PLAN A");
		await flush();
		expect(sent).toEqual([]);
		expect(t.line()).toContain("superseded");
	});

	test("quick text sent again later as a normal prompt is planned", async () => {
		const planner = counting();
		const { command, run, emit } = setup(planner.plan, 1_000, { stateDir });
		await command("ultrathink-quick", "hello");
		await run("hello");
		emit("turn_start");
		await run("hello");
		expect(planner.prompts).toEqual(["hello"]);
	});

	test("a quick message that never arrives does not swallow the next prompt", async () => {
		const planner = counting();
		const { command, run } = setup(planner.plan, 1_000, { stateDir });
		await command("ultrathink-quick", "hello");
		await run("something else");
		await run("hello");
		expect(planner.prompts).toEqual(["something else", "hello"]);
	});

	test("quick without a message notifies usage and sends nothing", async () => {
		const planner = counting();
		const { command, userMessages, notices, run } = setup(planner.plan, 1_000, { stateDir });
		await command("ultrathink-quick", "   ");
		expect(userMessages).toEqual([]);
		expect(notices).toEqual([QUICK_USAGE]);
		await run("hello");
		expect(planner.prompts).toEqual(["hello"]);
	});

	test("in a subagent session a command goes to the agent as typed", async () => {
		const { command, userMessages, notices } = setup(
			async () => "PLAN",
			1_000,
			{ stateDir },
			{
				hasUI: false,
				sessionManager: { getSessionId: () => "s1" },
			},
		);
		await command("ultrathink-off");
		await command("ultrathink-quick", "hello");
		expect(userMessages).toEqual(["/ultrathink-off", "/ultrathink-quick hello"]);
		expect(notices).toEqual([]);
		expect(existsSync(join(stateDir, "control.json"))).toBe(false);
	});
});

describe("subagent sessions", () => {
	const PARENT = "/home/u/.omp/agent/sessions/abc/2026_parent";
	const nestedOnly = (path: string) => path === `${PARENT}.jsonl`;
	const session = (manager: Record<string, unknown>) => ({
		sessionManager: { getSessionId: () => "s1", ...manager },
	});

	test("a nested session file is not planned", async () => {
		let calls = 0;
		const { run, sent } = setup(
			async () => {
				calls++;
				return "PLAN";
			},
			1_000,
			{ exists: nestedOnly },
			{
				hasUI: false,
				...session({
					getSessionFile: () => `${PARENT}/Worker.jsonl`,
					getHeader: () => ({ parentSession: `${PARENT}.jsonl` }),
				}),
			},
		);
		expect(await run()).toBeUndefined();
		await flush();
		expect(calls).toBe(0);
		expect(sent).toHaveLength(0);
	});

	test("an in-memory session without UI and with a parent is not planned", async () => {
		let calls = 0;
		const { run } = setup(
			async () => {
				calls++;
				return "PLAN";
			},
			1_000,
			{ exists: () => false },
			{
				hasUI: false,
				...session({
					getSessionFile: () => undefined,
					getHeader: () => ({ parentSession: `${PARENT}.jsonl` }),
				}),
			},
		);
		expect(await run()).toBeUndefined();
		expect(calls).toBe(0);
	});

	test("a user fork with UI is planned", async () => {
		const { run } = setup(
			async () => "PLAN",
			1_000,
			{ exists: nestedOnly },
			{
				hasUI: true,
				...session({
					getSessionFile: () => "/home/u/.omp/agent/sessions/abc/2026_fork.jsonl",
					getHeader: () => ({ parentSession: `${PARENT}.jsonl` }),
				}),
			},
		);
		expect(await run()).toMatchObject({ message: { content: "PLAN" } });
	});

	test("a top-level session without a header is planned", async () => {
		const { run } = setup(
			async () => "PLAN",
			1_000,
			{ exists: nestedOnly },
			{
				hasUI: false,
				...session({ getSessionFile: () => `${PARENT}.jsonl`, getHeader: () => null }),
			},
		);
		expect(await run()).toMatchObject({ message: { content: "PLAN" } });
	});

	test("a session file in a temp task lease dir is not planned", async () => {
		let calls = 0;
		const { run } = setup(
			async () => {
				calls++;
				return "PLAN";
			},
			1_000,
			{ exists: () => false },
			{
				hasUI: false,
				...session({
					getSessionFile: () => "/tmp/omp-task-123/Worker.jsonl",
					getHeader: () => null,
				}),
			},
		);
		expect(await run()).toBeUndefined();
		expect(calls).toBe(0);
	});

	test("a session without UI and without a session file is not planned", async () => {
		let calls = 0;
		const { run } = setup(
			async () => {
				calls++;
				return "PLAN";
			},
			1_000,
			{ exists: () => false },
			{ hasUI: false, ...session({ getSessionFile: () => undefined, getHeader: () => null }) },
		);
		expect(await run()).toBeUndefined();
		expect(calls).toBe(0);
	});

	test("a session with UI and without a session file is planned", async () => {
		const { run } = setup(
			async () => "PLAN",
			1_000,
			{ exists: () => false },
			{
				hasUI: true,
				...session({ getSessionFile: () => undefined, getHeader: () => null }),
			},
		);
		expect(await run()).toMatchObject({ message: { content: "PLAN" } });
	});

	test("a throwing session manager fails open and plans", async () => {
		const { run } = setup(
			async () => "PLAN",
			1_000,
			{ exists: () => true },
			{
				hasUI: false,
				...session({
					getSessionFile: () => {
						throw new Error("boom");
					},
					getHeader: () => ({ parentSession: `${PARENT}.jsonl` }),
				}),
			},
		);
		expect(await run()).toMatchObject({ message: { content: "PLAN" } });
	});
});

describe("pr sync", () => {
	const PR = "https://github.com/o/r/pull/12";
	const PR_13 = "https://github.com/o/r/pull/13";
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ut-omp-sync-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const track = (plan?: TrackPlan) =>
		writeSession(dir, {
			sessionId: "s1",
			at: 1,
			result: { xml: "", original: "", root: "BUILD_PROMPT", source: "llm" },
			plan,
		});
	const PLAN = { graphId: "g-7" } as TrackPlan;
	const result = (
		toolName: string,
		input: Record<string, unknown>,
		text: string,
		isError = false,
	) => ({
		toolName,
		input,
		content: [{ type: "text", text }],
		isError,
	});
	const ghPrCreate = result(
		"bash",
		{ command: "git push -u origin feat && gh pr create --fill" },
		`Creating pull request for feat into main in o/r\n\n${PR}\n`,
	);

	test("a gh pr create result sends one ultrathink-sync aside per PR URL", () => {
		track(PLAN);
		const { emit, sent } = setup(async () => "", 1_000, { stateDir: dir });
		expect(emit("tool_result", ghPrCreate)).toBeUndefined();
		emit("tool_result", ghPrCreate);
		expect(sent).toEqual([
			{
				message: {
					customType: "ultrathink-sync",
					content: expect.any(String),
					display: true,
					details: { url: PR, number: 12 },
					attribution: "agent",
				},
				options: { deliverAs: "aside" },
			},
		]);
		// Bun's toMatchObject writes a matched asymmetric matcher back into the received object, so read the text once.
		const message = sent[0]?.message;
		const content =
			message && typeof message === "object" && "content" in message ? message.content : undefined;
		for (const fact of [PR, `stateFile=${join(dir, "sessions", "s1.json")}`, "g-7"])
			expect(content).toContain(fact);
		emit("tool_result", result("bash", { command: "gh pr create --fill" }, `${PR_13}\n`));
		expect(sent).toMatchObject([
			{ message: { details: { url: PR } } },
			{ message: { details: { url: PR_13, number: 13 } } },
		]);
	});

	test("nothing without a tracked plan or in a subagent session", () => {
		const bare = setup(async () => "", 1_000, { stateDir: dir });
		bare.emit("tool_result", ghPrCreate);
		track();
		bare.emit("tool_result", ghPrCreate);
		expect(bare.sent).toHaveLength(0);

		track(PLAN);
		const sub = setup(
			async () => "",
			1_000,
			{ stateDir: dir, exists: () => false },
			{
				hasUI: false,
				sessionManager: {
					getSessionId: () => "s1",
					getSessionFile: () => "/tmp/omp-task-1/Worker.jsonl",
				},
			},
		);
		sub.emit("tool_result", ghPrCreate);
		expect(sub.sent).toHaveLength(0);
	});

	test("unrelated, failed, or URL-less tool results send nothing", () => {
		track(PLAN);
		const { emit, sent } = setup(async () => "", 1_000, { stateDir: dir });
		emit("tool_result", result("bash", { command: "gh pr view 12 --json url" }, PR));
		emit("tool_result", result("read", { path: "notes.md" }, PR));
		emit("tool_result", result("github", { op: "pr_checkout", pr: "12" }, PR));
		emit(
			"tool_result",
			result(
				"bash",
				{ command: "gh pr create --fill" },
				`a pull request for branch "feat" into branch "main" already exists:\n${PR}`,
				true,
			),
		);
		emit(
			"tool_result",
			result(
				"bash",
				{ command: "gh pr create --web" },
				"Opening github.com/o/r/compare/main...feat in your browser.",
			),
		);
		expect(sent).toHaveLength(0);
	});

	test("Omp's github pr_create and PR-creation MCP tools nudge too", () => {
		track(PLAN);
		const { emit, sent } = setup(async () => "", 1_000, { stateDir: dir });
		emit(
			"tool_result",
			result(
				"github",
				{ op: "pr_create", title: "Feat" },
				`# Created Pull Request #12: Feat\n\nURL: ${PR}`,
			),
		);
		emit(
			"tool_result",
			result(
				"mcp__acme_github_create_pull_request",
				{ owner: "o", repo: "r" },
				JSON.stringify({ number: 13, html_url: PR_13 }),
			),
		);
		expect(sent).toMatchObject([
			{ message: { customType: "ultrathink-sync", details: { url: PR, number: 12 } } },
			{ message: { customType: "ultrathink-sync", details: { url: PR_13, number: 13 } } },
		]);
	});
});

describe("ship nudge", () => {
	let dir = "";
	let shipFlag: string | undefined;
	beforeEach(() => {
		shipFlag = process.env.ULTRATHINK_SHIP;
		delete process.env.ULTRATHINK_SHIP;
		dir = mkdtempSync(join(tmpdir(), "ut-omp-ship-"));
	});
	afterEach(() => {
		if (shipFlag === undefined) delete process.env.ULTRATHINK_SHIP;
		else process.env.ULTRATHINK_SHIP = shipFlag;
		rmSync(dir, { recursive: true, force: true });
	});

	const CONFIG: ShipConfig = { ...DEFAULT_SHIP_CONFIG, enabled: true, skills: ["gsd-"] };
	const OK: ShipPrecheck = { ok: true, reason: "ok", branch: "feat/x", base: "master", ahead: 2 };
	const record = (extra: Record<string, unknown> = {}) =>
		writeSession(dir, {
			sessionId: "s1",
			at: 1,
			result: { xml: "", original: "", root: "BUILD_PROMPT", source: "llm" },
			plan: { graphId: "g-9" } as TrackPlan,
			skill: { name: "gsd-execute-phase", source: "omp" },
			...extra,
		} as unknown as Parameters<typeof writeSession>[1]);
	const ship = (
		precheck: ShipPrecheck = OK,
		ctxExtra: Record<string, unknown> = {},
		exists: (path: string) => boolean = () => true,
	) =>
		setup(
			async () => "",
			1_000,
			{
				stateDir: dir,
				now: () => 777,
				exists,
				shipConfig: () => CONFIG,
				shipPrecheck: () => precheck,
			},
			ctxExtra,
		);
	const statePath = () => join(dir, "sessions", "s1.json");

	test("agent_end sends one ultrathink-ship aside and records nudgedAt", () => {
		record();
		const { emit, sent } = ship();
		emit("agent_end");
		emit("agent_end");
		expect(sent).toEqual([
			{
				message: {
					customType: "ultrathink-ship",
					content: expect.any(String),
					display: true,
					details: { branch: "feat/x", base: "master", ahead: 2 },
					attribution: "agent",
				},
				options: { deliverAs: "aside" },
			},
		]);
		const message = sent[0]?.message;
		const content =
			message && typeof message === "object" && "content" in message ? message.content : undefined;
		for (const fact of [
			"ultrathink-ship",
			`stateFile=${statePath()}`,
			"gsd-execute-phase",
			"feat/x",
			"master",
		])
			expect(content).toContain(fact);
		expect(JSON.parse(readFileSync(statePath(), "utf8")).ship.nudgedAt).toBe(777);
	});

	test("a later extension instance does not nudge again once nudgedAt is recorded", () => {
		record();
		ship().emit("agent_end");
		const again = ship();
		again.emit("agent_end");
		expect(again.sent).toHaveLength(0);
	});

	test("nothing without a plan, for other skills, after merge/block, when already nudged, or when precheck fails", () => {
		const cases: [Record<string, unknown>, ShipPrecheck?][] = [
			[{ plan: undefined }],
			[{ skill: { name: "review", source: "omp" } }],
			[{ skill: undefined }],
			[{ ship: { phase: "merged", rounds: [], updatedAt: 1 } }],
			[{ ship: { phase: "blocked", rounds: [], updatedAt: 1 } }],
			[{ ship: { phase: "not-done", rounds: [], nudgedAt: 5, updatedAt: 1 } }],
			[{}, { ok: false, reason: "on base", ahead: 0, branch: "master", base: "master" }],
		];
		for (const [extra, precheck] of cases) {
			record(extra);
			const { emit, sent } = ship(precheck);
			emit("agent_end");
			expect(sent).toHaveLength(0);
		}
	});

	test("nothing in a subagent session", () => {
		record();
		const { emit, sent } = ship(
			OK,
			{
				hasUI: false,
				sessionManager: {
					getSessionId: () => "s1",
					getSessionFile: () => "/tmp/omp-task-1/Worker.jsonl",
				},
			},
			() => false,
		);
		emit("agent_end");
		expect(sent).toHaveLength(0);
	});
});

describe("teach capture", () => {
	let dir = "";
	let shipFlag: string | undefined;
	beforeEach(() => {
		shipFlag = process.env.ULTRATHINK_SHIP;
		delete process.env.ULTRATHINK_SHIP;
		dir = mkdtempSync(join(tmpdir(), "ut-omp-teach-"));
	});
	afterEach(() => {
		if (shipFlag === undefined) delete process.env.ULTRATHINK_SHIP;
		else process.env.ULTRATHINK_SHIP = shipFlag;
		rmSync(dir, { recursive: true, force: true });
	});

	const MESSAGES = [
		{ role: "user", content: [{ type: "text", text: "fix the failing build" }] },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "Running the build." },
				{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "bun run build" } },
			],
			stopReason: "toolUse",
		},
		{
			role: "toolResult",
			toolCallId: "t1",
			toolName: "bash",
			isError: true,
			content: [{ type: "text", text: "error TS2307" }],
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "Fixed the import." }],
			stopReason: "stop",
		},
	];
	const ABORTED = [
		...MESSAGES.slice(0, -1),
		{ role: "assistant", content: [{ type: "text", text: "stopp" }], stopReason: "aborted" },
	];

	const teach = (
		enabled: boolean,
		capture: CaptureMode,
		ctxExtra: Record<string, unknown> = {},
	) => {
		const spawned: {
			digest: TeachDigest;
			options: { repoRoot: string; stateDir: string; host: string; env: NodeJS.ProcessEnv };
		}[] = [];
		const contexts: unknown[] = [];
		const harness = setup(
			async () => "",
			1_000,
			{
				stateDir: dir,
				exists: () => false,
				teachContext: (options) => {
					contexts.push({
						host: options.host,
						cwd: options.cwd,
						sessionId: options.sessionId,
						stateDir: options.stateDir,
					});
					return {
						host: "omp",
						cwd: options.cwd ?? "",
						env: options.env ?? {},
						stateDir: join(dir, "teach-state"),
						config: {
							teach: { ...DEFAULT_TEACH_CONFIG, enabled, capture },
							hindsight: DEFAULT_HINDSIGHT_CONFIG,
						},
					};
				},
				spawnObserve: (digest, options) => {
					spawned.push({ digest, options });
					return { spawned: true };
				},
			},
			ctxExtra,
		);
		return { ...harness, spawned, contexts };
	};

	test.each<CaptureMode>(["observe", "auto"])(
		"agent_end spawns one detached observe in %s mode",
		(capture) => {
			const { emit, spawned, contexts, sent } = teach(true, capture);
			emit("agent_end", { messages: MESSAGES });
			expect(spawned).toHaveLength(1);
			const spawnedOnce = spawned[0];
			if (!spawnedOnce) throw new Error("expected one observe");
			const { digest, options } = spawnedOnce;
			expect(digest).toMatchObject({
				host: "omp",
				sessionId: "s1",
				cwd: "/repo",
				outcome: "completed",
			});
			expect(options).toMatchObject({ stateDir: join(dir, "teach-state"), host: "omp" });
			expect(options.env.ULTRATHINK_HOST).toBe("omp");
			expect(contexts).toEqual([{ host: "omp", cwd: "/repo", sessionId: "s1", stateDir: dir }]);
			expect(sent).toHaveLength(0);
		},
	);

	test("agent_end spawns observe for a run started with /skill:, which omp delivers as a custom message", () => {
		const { emit, spawned } = teach(true, "auto");
		emit("agent_end", {
			messages: [
				{
					role: "custom",
					customType: "skill-prompt",
					attribution: "user",
					display: true,
					content: "[IMPORTANT: User invoked the skill] LONG SKILL BODY",
					details: { name: "gsd-autonomous", path: "/p/SKILL.md", args: "fix the failing build" },
				},
				...MESSAGES.slice(1),
			],
		});
		expect(spawned).toHaveLength(1);
		expect(spawned[0]?.digest.turns[0]).toEqual({
			role: "user",
			text: "/skill:gsd-autonomous fix the failing build",
		});
	});

	test.each<[string, boolean, CaptureMode, Record<string, unknown>]>([
		["explicit mode", true, "explicit", {}],
		["Teachable Moments disabled", false, "auto", {}],
		[
			"a subagent session",
			true,
			"observe",
			{
				hasUI: false,
				sessionManager: {
					getSessionId: () => "s1",
					getSessionFile: () => "/tmp/omp-task-1/Worker.jsonl",
				},
			},
		],
	])("agent_end does not spawn for %s", (_name, enabled, capture, ctxExtra) => {
		const { emit, spawned } = teach(enabled, capture, ctxExtra);
		emit("agent_end", { messages: MESSAGES });
		expect(spawned).toHaveLength(0);
	});

	test("agent_end does not spawn for an aborted run, without messages, or without a session id", () => {
		const { emit, spawned } = teach(true, "observe");
		emit("agent_end", { messages: ABORTED });
		emit("agent_end");
		expect(spawned).toHaveLength(0);
		const anonymous = teach(true, "observe", { sessionManager: { getSessionId: () => "" } });
		anonymous.emit("agent_end", { messages: MESSAGES });
		expect(anonymous.spawned).toHaveLength(0);
	});

	test("a failing capture does not stop the ship nudge", () => {
		writeSession(dir, {
			sessionId: "s1",
			at: 1,
			result: { xml: "", original: "", root: "BUILD_PROMPT", source: "llm" },
			plan: { graphId: "g-9" } as TrackPlan,
			skill: { name: "gsd-execute-phase", source: "omp" },
		} as unknown as Parameters<typeof writeSession>[1]);
		const { emit, sent } = setup(async () => "", 1_000, {
			stateDir: dir,
			now: () => 777,
			exists: () => false,
			shipConfig: () => ({ ...DEFAULT_SHIP_CONFIG, enabled: true, skills: ["gsd-"] }),
			shipPrecheck: () => ({ ok: true, reason: "ok", branch: "feat/x", base: "master", ahead: 2 }),
			teachContext: () => {
				throw new Error("boom");
			},
		});
		emit("agent_end", { messages: MESSAGES });
		expect(sent).toHaveLength(1);
		expect(sent[0]?.message).toMatchObject({ customType: "ultrathink-ship" });
	});
});

describe("native binding (D-01, D-02, §7)", () => {
	const INTENT: ModelIntent = {
		host: "omp",
		override: { provider: "", model: "" },
		providerDefaults: {},
		engineSelection: { engine: "auto", source: "config", nativeOptOut: false },
	};
	const flightOf = (model: Model<Api>, runtime: OmpNativeRuntime): OmpPlanRequest => ({
		prompt: "p",
		cwd: "/repo",
		sessionId: "s1",
		model,
		modelSource: "ctx.model",
		native: runtime,
	});
	const engineFor = async (
		request: OmpPlanRequest,
		deps: NativeEngineDeps,
		intent = INTENT,
		flight = new AbortController(),
	): Promise<SelectedEngine> => {
		const selection = await createNativeEngineSelector(
			request,
			flight.signal,
			deps,
		)(intent, flight.signal);
		if ("skipped" in selection) throw new Error(`unexpected skip: ${selection.skipped}`);
		return selection;
	};
	/** How a completion settled: "resolved" or the rejection's error name. */
	const outcome = (promise: Promise<string>) =>
		promise.then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.name : "non-error"),
		);
	/** No wait in a test: the backoff seam returns at once and records each wait. */
	const instantSleep = (delays: number[]) => async (ms: number) => {
		delays.push(ms);
	};

	test("every call runs on the flight's one snapshot through one host resolver: one system prompt, one timestamped user message, no tools, no per-call headers", async () => {
		const live = fakeModel("acme", "Sol-1.Opaque");
		const { runtime, log } = fakeRuntime([live]);
		const rec = recorder(planReply);
		const flight = new AbortController();
		const engine = await engineFor(
			flightOf(live, runtime),
			{ completeSimple: rec.complete, providerDefaults: {} },
			INTENT,
			flight,
		);
		expect(engine.resolution).toMatchObject({
			state: "detected",
			source: "ctx.model",
			reason: "live-model",
			provider: "acme",
			modelId: "Sol-1.Opaque",
		});
		const stage = new AbortController();
		expect(await engine.complete("SYSTEM 1", "USER 1", stage.signal)).toBe("PLAN");
		expect(await engine.complete("SYSTEM 2", "USER 2", stage.signal)).toBe("PLAN");
		expect(log.resolvers).toHaveLength(1);
		expect(log.resolvers[0]?.model).toBe(live);
		expect(log.resolvers[0]?.sessionId).toBe("s1");
		for (const [index, call] of rec.calls.entries()) {
			expect(call.model).toBe(live);
			expect(Object.keys(call.context).sort()).toEqual(["messages", "systemPrompt"]);
			expect(call.context.systemPrompt).toEqual([`SYSTEM ${index + 1}`]);
			expect(call.context.messages).toEqual([
				{ role: "user", content: `USER ${index + 1}`, timestamp: expect.any(Number) },
			]);
			// The resolver callable itself is the key, never an extracted bearer; headers stay the Model's own chain.
			expect(call.options?.apiKey).toBe(log.resolvers[0]?.key);
			expect(call.options?.sessionId).toBe("s1");
			expect(call.options && "headers" in call.options).toBe(false);
			expect(call.options?.signal?.aborted).toBe(false);
		}
		flight.abort();
		expect(rec.calls.every((call) => call.options?.signal?.aborted)).toBe(true);
	});

	test("only text blocks become plan text, in order and without a separator; returned tool calls are never executed", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const rec = recorder(() =>
			reply(
				[
					{ type: "thinking", thinking: "SECRET-THOUGHT" },
					{ type: "text", text: "A" },
					{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "rm -rf /" } },
					{ type: "text", text: "B" },
				],
				{ stopReason: "toolUse" },
			),
		);
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: rec.complete,
			providerDefaults: {},
		});
		expect(await engine.complete("s", "u")).toBe("AB");
	});

	test("an error stop reason is a safe classified failure: no partial text, provider message or payload", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const rec = recorder(() =>
			reply([{ type: "text", text: "PARTIAL" }], {
				stopReason: "error",
				errorMessage: "SECRET-PROVIDER-BODY",
				errorStatus: 429,
			}),
		);
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: rec.complete,
			providerDefaults: {},
			sleep: instantSleep([]),
		});
		const error = await engine.complete("s", "u").catch((caught: unknown) => caught);
		expect(error).toMatchObject({
			name: "NativeCompletionError",
			message: "omp-native completion failed (provider error, HTTP 429)",
		});
		expect(engine.error()).toBe("omp-native completion failed (provider error, HTTP 429)");
	});

	test("a genuine rejection stays a rejection with a static message; the upstream error stays a private cause", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const upstream = new Error("SECRET-TRANSPORT-DETAIL");
		const rec = recorder(() => {
			throw upstream;
		});
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: rec.complete,
			providerDefaults: {},
			sleep: instantSleep([]),
		});
		const error = await engine.complete("s", "u").catch((caught: unknown) => caught);
		expect(error).toMatchObject({
			name: "NativeCompletionError",
			message: "omp-native completion failed",
		});
		expect(error).toHaveProperty("cause", upstream);
		expect(error).toBeInstanceOf(Error);
		if (error instanceof Error) expect(Object.keys(error)).not.toContain("cause");
		expect(JSON.stringify(error)).not.toContain("SECRET");
		expect(engine.error()).toBe("omp-native completion failed");
	});

	test("an aborted result and an aborted lifetime reject as AbortError; a provider ignoring cancellation never yields a plan", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const aborted = await engineFor(flightOf(live, runtime), {
			completeSimple: recorder(() =>
				reply([{ type: "text", text: "PARTIAL" }], { stopReason: "aborted" }),
			).complete,
			providerDefaults: {},
		});
		expect(await outcome(aborted.complete("s", "u"))).toBe("AbortError");
		const hung = recorder(() => {
			const error = new Error("timed out");
			error.name = "TimeoutError";
			throw error;
		});
		const timeout = await engineFor(flightOf(live, runtime), {
			completeSimple: hung.complete,
			providerDefaults: {},
			sleep: instantSleep([]),
		});
		// A TimeoutError of a live flight is a failed attempt (retried, then final), never a cancellation.
		expect(await outcome(timeout.complete("s", "u"))).toBe("NativeCompletionError");
		expect(hung.calls).toHaveLength(3);
		const flight = new AbortController();
		const idle = recorder(planReply);
		const cancelled = await engineFor(
			flightOf(live, runtime),
			{ completeSimple: idle.complete, providerDefaults: {} },
			INTENT,
			flight,
		);
		flight.abort();
		expect(await outcome(cancelled.complete("s", "u"))).toBe("AbortError");
		expect(idle.calls).toHaveLength(0);
		const late = new AbortController();
		const stubborn = recorder(() => {
			late.abort();
			return reply([{ type: "text", text: "LATE PLAN" }]);
		});
		const ignoring = await engineFor(
			flightOf(live, runtime),
			{ completeSimple: stubborn.complete, providerDefaults: {} },
			INTENT,
			late,
		);
		expect(await outcome(ignoring.complete("s", "u"))).toBe("AbortError");
	});

	test("a provider that throws an AbortError on a live flight stays a cancellation, with no retry", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const cancelling = recorder(() => {
			const error = new Error("provider cancelled");
			error.name = "AbortError";
			throw error;
		});
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: cancelling.complete,
			providerDefaults: {},
			sleep: instantSleep([]),
		});
		expect(await outcome(engine.complete("s", "u"))).toBe("AbortError");
		expect(cancelling.calls).toHaveLength(1);
	});

	test("retries a 429 once and then plans, after one positive bounded wait", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const delays: number[] = [];
		let failed = false;
		const rec = recorder(() => {
			if (failed) return reply([{ type: "text", text: "PLAN" }]);
			failed = true;
			return reply([], { stopReason: "error", errorStatus: 429 });
		});
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: rec.complete,
			providerDefaults: {},
			random: () => 0.5,
			sleep: instantSleep(delays),
		});
		expect(await engine.complete("s", "u")).toBe("PLAN");
		expect(engine.report?.()).toEqual({ attempts: 2 });
		expect(rec.calls).toHaveLength(2);
		expect(userText(rec.calls[1]!)).toBe(userText(rec.calls[0]!));
		expect(delays).toHaveLength(1);
		expect(delays[0]).toBeGreaterThan(0);
		expect(delays[0]).toBeLessThanOrEqual(8000);
	});

	test("does not retry a 403", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const delays: number[] = [];
		const rec = recorder(() => reply([], { stopReason: "error", errorStatus: 403 }));
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: rec.complete,
			providerDefaults: {},
			sleep: instantSleep(delays),
		});
		const uplift = await runUplift({
			original: "add a widget",
			complete: engine.complete,
			report: engine.report,
		});
		expect(uplift).toMatchObject({
			source: "fallback",
			fallbackReason: "provider_error:403",
			rawReplyChars: 0,
			attempts: 1,
		});
		expect(rec.calls).toHaveLength(1);
		expect(delays).toHaveLength(0);
	});

	test("records empty_reply on an empty completion", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const rec = recorder(() => reply([]));
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: rec.complete,
			providerDefaults: {},
		});
		const uplift = await runUplift({
			original: "add a widget",
			complete: engine.complete,
			report: engine.report,
		});
		expect(uplift).toMatchObject({
			source: "fallback",
			fallbackReason: "empty_reply",
			rawReplyChars: 0,
			attempts: 1,
		});
	});

	test("an abort during backoff stops with no further call", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const flight = new AbortController();
		const rec = recorder(() => reply([], { stopReason: "error", errorStatus: 429 }));
		// The backoff wait holds until its signal aborts; the flight is aborted while that wait is in progress.
		const backoff: number[] = [];
		const sleep = (ms: number, signal: AbortSignal): Promise<void> => {
			const { promise, resolve } = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => resolve(), { once: true });
			backoff.push(ms);
			flight.abort();
			return promise;
		};
		const engine = await engineFor(
			flightOf(live, runtime),
			{ completeSimple: rec.complete, providerDefaults: {}, sleep },
			INTENT,
			flight,
		);
		expect(await outcome(engine.complete("s", "u"))).toBe("AbortError");
		expect(backoff).toHaveLength(1);
		expect(rec.calls).toHaveLength(1);
	});

	test("gives up after three attempts with two positive, bounded backoffs between them, in call-sleep-call order", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const events: string[] = [];
		const delays: number[] = [];
		const rec = recorder(() => {
			events.push("call");
			return reply([], { stopReason: "error", errorStatus: 503 });
		});
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: rec.complete,
			providerDefaults: {},
			random: () => 0.5,
			sleep: async (ms) => {
				events.push("sleep");
				delays.push(ms);
			},
		});
		const uplift = await runUplift({
			original: "add a widget",
			complete: engine.complete,
			report: engine.report,
		});
		expect(uplift).toMatchObject({
			source: "fallback",
			fallbackReason: "provider_error:503",
			attempts: 3,
		});
		expect(rec.calls).toHaveLength(3);
		expect(events).toEqual(["call", "sleep", "call", "sleep", "call"]);
		expect(delays).toHaveLength(2);
		for (const delay of delays) {
			expect(delay).toBeGreaterThan(0);
			expect(delay).toBeLessThanOrEqual(8000);
		}
	});

	test("a retry that would cross the flight deadline is not taken", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const delays: number[] = [];
		const rec = recorder(() => reply([], { stopReason: "error", errorStatus: 429 }));
		// The clock is pinned, so the deadline 500 ms ahead is a fixed point the backoff cannot fit inside.
		const FIXED_NOW = Date.UTC(2026, 9, 25);
		setSystemTime(FIXED_NOW);
		try {
			const request: OmpPlanRequest = { ...flightOf(live, runtime), deadline: FIXED_NOW + 500 };
			const engine = await engineFor(request, {
				completeSimple: rec.complete,
				providerDefaults: {},
				// Full jitter pinned high: every possible first wait is far past the 500 ms left to the deadline.
				random: () => 0.99,
				sleep: instantSleep(delays),
			});
			const uplift = await runUplift({
				original: "add a widget",
				complete: engine.complete,
				report: engine.report,
			});
			expect(uplift).toMatchObject({
				source: "fallback",
				fallbackReason: "provider_error:429",
				attempts: 1,
			});
			expect(rec.calls).toHaveLength(1);
			expect(delays).toHaveLength(0);
		} finally {
			setSystemTime();
		}
	});

	describe("kernel retry, classification and throttle (PROV-03)", () => {
		const failing = (extra: Record<string, unknown>) =>
			reply([], { stopReason: "error", ...extra });
		const run = async (answer: () => AssistantMessage, deps: NativeEngineDeps = {}) => {
			const live = fakeModel("acme", "sol-1");
			const { runtime } = fakeRuntime([live]);
			const delays: number[] = [];
			const rec = recorder(answer);
			// The caller's own deps object is the one the binding sees, so a test can read the throttle back from it.
			deps.completeSimple ??= rec.complete;
			deps.providerDefaults ??= {};
			deps.random ??= () => 0.5;
			deps.sleep ??= instantSleep(delays);
			const engine = await engineFor(flightOf(live, runtime), deps);
			return { engine, rec, delays };
		};

		test("a status-less Overloaded reply is retried then plans: errorId Transient beats refusal-sounding text", async () => {
			let calls = 0;
			const { engine, rec } = await run(() =>
				++calls === 1
					? failing({
							errorMessage: "Overloaded: subscription tier busy",
							errorId: Flag.Transient | Flag.Class,
						})
					: reply([{ type: "text", text: "PLAN" }]),
			);
			expect(await engine.complete("s", "u")).toBe("PLAN");
			expect(rec.calls).toHaveLength(2);
		});

		test("a rate_limit_error and a usage-limit reply with no status are retried too", async () => {
			for (const id of [Flag.Transient | Flag.Class, Flag.UsageLimit | Flag.Class]) {
				let calls = 0;
				const { engine, rec } = await run(() =>
					++calls === 1
						? failing({ errorMessage: "rate_limit_error", errorId: id })
						: reply([{ type: "text", text: "PLAN" }]),
				);
				expect(await engine.complete("s", "u")).toBe("PLAN");
				expect(rec.calls).toHaveLength(2);
			}
		});

		test("ContentBlocked, ContextOverflow, PayloadRejected and AuthFailed never retry, even with a 503", async () => {
			for (const flag of [
				Flag.ContentBlocked,
				Flag.ContextOverflow,
				Flag.PayloadRejected,
				Flag.AuthFailed,
			]) {
				const { engine, rec } = await run(() =>
					failing({ errorStatus: 503, errorId: flag | Flag.Transient | Flag.Class }),
				);
				expect(await outcome(engine.complete("s", "u"))).toBe("NativeCompletionError");
				expect(rec.calls).toHaveLength(1);
			}
		});

		test("a 503 whose text mentions a subscription still retries", async () => {
			const { engine, rec } = await run(() =>
				failing({ errorStatus: 503, errorMessage: "subscription backend unavailable" }),
			);
			expect(await outcome(engine.complete("s", "u"))).toBe("NativeCompletionError");
			expect(rec.calls).toHaveLength(3);
		});

		test("a stopReason length is a failed, retried attempt with cause truncated_reply and never resolves its text", async () => {
			const { engine, rec } = await run(() =>
				reply([{ type: "text", text: "HALF A PLAN" }], { stopReason: "length" }),
			);
			const error = await engine.complete("s", "u").catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(Error);
			expect(rec.calls).toHaveLength(3);
			expect(readReport(error)).toEqual({ attempts: 3, cause: "truncated_reply" });
			expect(engine.report?.()).toEqual({ attempts: 3, cause: "truncated_reply" });
		});

		test("the thrown error is the original failure, not the retry wrapper, and its report carries status, hint, attempts and a redacted cause", async () => {
			const live = fakeModel("acme", "sol-1");
			const { runtime } = fakeRuntime([live]);
			// A Retry-After of 3 s arrives through the response metadata hook of every attempt.
			const hinted = recorder((call) => {
				call.options?.onResponse?.({ status: 429, headers: { "Retry-After": "3" } });
				return failing({ errorStatus: 429, errorMessage: "slow   down\nplease" });
			});
			const waits: number[] = [];
			// A virtual clock the injected sleep advances, so the throttle's shared cooldown ends without real time.
			let clock = 0;
			const engine = await engineFor(flightOf(live, runtime), {
				completeSimple: hinted.complete,
				providerDefaults: {},
				random: () => 0,
				now: () => clock,
				sleep: async (ms) => {
					waits.push(ms);
					clock += ms;
				},
			});
			const error = await engine.complete("s", "u").catch((caught: unknown) => caught);
			expect(error).not.toBeInstanceOf(RetryExhaustedError);
			expect(error).toMatchObject({
				name: "NativeCompletionError",
				errorStatus: 429,
				retryAfterMs: 3000,
			});
			expect(readReport(error)).toEqual({
				attempts: 3,
				httpStatus: 429,
				retryAfterMs: 3000,
				cause: "slow down please",
			});
			// The server's hint raises every wait to at least 3 s even with the jitter at its minimum.
			expect(waits).toHaveLength(2);
			for (const wait of waits) expect(wait).toBeGreaterThanOrEqual(3000);
			expect(hinted.calls).toHaveLength(3);
		});

		test("one limiter per flight is capped at 5, exposed on the deps, shared by every fill and halved by a transient failure", async () => {
			const deps: NativeEngineDeps = { maxConcurrency: 10 };
			let calls = 0;
			const { engine } = await run(
				() =>
					++calls === 1 ? failing({ errorStatus: 429 }) : reply([{ type: "text", text: "PLAN" }]),
				deps,
			);
			expect(deps.throttle?.limit).toBe(5); // rate-limit guard cap (TOT_BRANCHES), not the 8-branch ceiling
			// The selected engine carries the same limiter, so the planner's think stage reuses it (G-11).
			expect(engine.throttle).toBe(deps.throttle);
			expect(await engine.complete("s", "u")).toBe("PLAN");
			expect(deps.throttle?.limit).toBe(2); // halved from the cap of 5
		});

		test("concurrent fills never exceed the flight's limit", async () => {
			let inflight = 0;
			let peak = 0;
			const live = fakeModel("acme", "sol-1");
			const { runtime } = fakeRuntime([live]);
			const rec = recorder(async () => {
				inflight++;
				peak = Math.max(peak, inflight);
				await flush();
				inflight--;
				return reply([{ type: "text", text: "PLAN" }]);
			});
			const engine = await engineFor(flightOf(live, runtime), {
				completeSimple: rec.complete,
				providerDefaults: {},
				maxConcurrency: 2,
			});
			await Promise.all([1, 2, 3, 4, 5].map(() => engine.complete("s", "u")));
			expect(rec.calls).toHaveLength(5);
			expect(peak).toBe(2);
		});
	});

	test("flight validity is checked before dispatch and after the answer", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		let valid = false;
		const rec = recorder(() => {
			valid = false;
			return reply([{ type: "text", text: "PLAN" }]);
		});
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: rec.complete,
			providerDefaults: {},
			isCurrent: () => valid,
		});
		expect(await outcome(engine.complete("s", "u"))).toBe("AbortError");
		expect(rec.calls).toHaveLength(0);
		valid = true;
		expect(await outcome(engine.complete("s", "u"))).toBe("AbortError");
		expect(rec.calls).toHaveLength(1);
	});

	test("a resolved default is copied once per flight: the host Model is never mutated and later host changes never reach the bound copy", async () => {
		// An unsupported live kind leaves the same provider's catalog default (injected here, never the installed catalog).
		const live = fakeModel("acme", "sol-1", { kind: "image" });
		const fallback = fakeModel("acme", "def-1");
		const before = JSON.stringify(fallback);
		const { runtime, log } = fakeRuntime([fallback]);
		const rec = recorder(planReply);
		const engine = await engineFor(flightOf(live, runtime), {
			completeSimple: rec.complete,
			providerDefaults: { acme: "def-1" },
		});
		expect(engine.resolution).toMatchObject({
			state: "default",
			source: "host-catalog",
			reason: "active-unavailable",
			provider: "acme",
			modelId: "def-1",
		});
		expect(log.resolves).toContain("acme/def-1");
		await engine.complete("s", "u");
		const bound = rec.calls[0]?.model;
		expect(bound).not.toBe(fallback);
		expect(bound).toEqual(fallback);
		expect(bound?.resolveHeaders).toBe(fallback.resolveHeaders);
		expect(log.resolvers).toHaveLength(1);
		expect(log.resolvers[0]?.model).toBe(bound);
		expect(JSON.stringify(fallback)).toBe(before);
		Object.assign(fallback, { baseUrl: "https://SECRET-MOVED.invalid" });
		await engine.complete("s", "u");
		expect(rec.calls[1]?.model).toBe(bound);
		expect(bound?.baseUrl).toBe("https://SECRET-ENDPOINT.invalid/v1");
	});

	test("an override's bare id is qualified to its provider; a role alias resolves as written", async () => {
		const live = fakeModel("acme", "sol-1");
		const opus = fakeModel("anthropic", "Opus-X");
		const slow = fakeModel("anthropic", "slow-1");
		const { runtime, log } = fakeRuntime([live, opus, slow], { aliases: { "@slow": () => slow } });
		const deps: NativeEngineDeps = {
			completeSimple: recorder(planReply).complete,
			providerDefaults: {},
		};
		const qualified = await engineFor(flightOf(live, runtime), deps, {
			...INTENT,
			override: { provider: "anthropic", model: "Opus-X" },
		});
		expect(qualified.resolution).toMatchObject({
			state: "override",
			source: "host-override",
			provider: "anthropic",
			modelId: "Opus-X",
		});
		expect(log.resolves).toContain("anthropic/Opus-X");
		const alias = await engineFor(flightOf(live, runtime), deps, {
			...INTENT,
			override: { provider: "", model: "@slow" },
		});
		expect(alias.resolution).toMatchObject({
			state: "override",
			provider: "anthropic",
			modelId: "slow-1",
		});
		expect(log.resolves).toContain("@slow");
	});
});

describe("native planner end to end (D-01, D-02)", () => {
	let root = "";
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "ut-omp-native-"));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));
	// No real agent dir, config home or substrate: the planner's env is isolated like the shared host suite's.
	const isolated = () => ({
		PI_CODING_AGENT_DIR: join(root, "agent"),
		XDG_CONFIG_HOME: join(root, "xdg"),
		CLAUDE_CONFIG_DIR: join(root, "claude"),
		SUBSTRATE_DISABLED: "1",
	});
	const request = (extra: Partial<OmpPlanRequest> = {}): OmpPlanRequest => ({
		prompt: "add a widget",
		cwd: root,
		sessionId: "s1",
		config: quietConfig(),
		control: {},
		stateDir: join(root, "state"),
		...extra,
	});

	test("one captured Model and one auth route serve uplift, Graph, every Tree fill and HITL; only the safe record leaves", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime, log } = fakeRuntime([live]);
		const stages: string[] = [];
		const rec = recorder((call) => {
			const { stage, text } = stageAnswer(userText(call));
			stages.push(stage);
			return reply([
				{ type: "thinking", thinking: "SECRET-THOUGHT" },
				{ type: "text", text },
			]);
		});
		const events: ProgressEvent[] = [];
		const planner = createNativeEnginePlanner({
			completeSimple: rec.complete,
			providerDefaults: {},
			env: isolated(),
		});
		const plan = await planner(
			request({ model: live, modelSource: "ctx.model", native: runtime }),
			new AbortController().signal,
			(event) => events.push(event),
		);
		expect(plan.skipped).toBeUndefined();
		expect(plan.context).not.toBe("");
		expect(stages).toEqual([
			"uplift",
			"graph",
			// 6 nodes x (5 branches + 1 selection)
			...Array.from({ length: 46 }, () => "fill"),
			"clarify",
		]);
		expect(rec.calls.every((call) => call.model === live && call.options?.sessionId === "s1")).toBe(
			true,
		);
		expect(log.resolvers.map((entry) => [entry.model, entry.sessionId])).toEqual([[live, "s1"]]);
		expect(rec.calls.every((call) => call.options?.apiKey === log.resolvers[0]?.key)).toBe(true);
		expect(plan.modelResolution).toMatchObject({
			state: "detected",
			source: "ctx.model",
			label: "omp-native:acme/sol-1 [detected]",
		});
		expect(plan.view?.modelResolution?.label).toBe("omp-native:acme/sol-1 [detected]");
		expect(events.find((event) => event.type === "begin")).toMatchObject({
			modelResolution: { state: "detected" },
		});
		for (const output of [JSON.stringify(plan), JSON.stringify(events)])
			expect(output).not.toContain("SECRET");
	});

	for (const { name, level, capability, reasoning } of [
		{ name: "low", level: "low" as Effort, capability: true, reasoning: "low" as Effort },
		{ name: "high", level: "high" as Effort, capability: true, reasoning: "high" as Effort },
		{ name: "off", level: "off", capability: true, reasoning: "disabled" as const },
		{ name: "inherit", level: "inherit", capability: true, reasoning: undefined },
		{ name: "undefined", level: undefined, capability: true, reasoning: undefined },
		{ name: "absent capability", level: undefined, capability: false, reasoning: undefined },
	] as const) {
		test(`session thinking ${name} is captured once across uplift, Graph, every Tree fill and HITL`, async () => {
			const live = fakeModel("acme", "sol-1");
			const { runtime, log } = fakeRuntime([live]);
			const stages: string[] = [];
			let currentLevel: OmpPlanRequest["thinkingLevel"] = level;
			let reads = 0;
			const rec = recorder((call) => {
				const { stage, text } = stageAnswer(userText(call));
				stages.push(stage);
				// No reentry observation: stages keep the original snapshot rather than drifting to this value.
				currentLevel = "max" as Effort;
				return reply([{ type: "text", text }]);
			});
			const planner = createNativeEnginePlanner({
				completeSimple: rec.complete,
				providerDefaults: {},
				env: isolated(),
			});
			const { run, sent } = setup(
				planner,
				1_000,
				{ stateDir: join(root, "state") },
				{ cwd: root, model: live, ...runtime },
				capability
					? {
							getThinkingLevel: () => {
								reads++;
								return currentLevel;
							},
						}
					: {},
			);
			const result = await run("add a widget");
			expect(result).toMatchObject({ message: { customType: "ultrathink-plan" } });
			expect(sent).toEqual([]);
			expect(stages).toEqual([
				"uplift",
				"graph",
				// 6 nodes x (5 branches + 1 selection)
				...Array.from({ length: 46 }, () => "fill"),
				"clarify",
			]);
			expect(reads).toBe(capability ? 1 : 0);
			expect(log.resolvers).toHaveLength(1);
			const resolved = log.resolvers[0];
			if (!resolved) throw new Error("expected a resolver");
			for (const call of rec.calls) {
				expect(call.model).toBe(resolved.model);
				expect(call.options?.apiKey).toBe(resolved.key);
				if (reasoning === "disabled") {
					expect(call.options?.disableReasoning).toBe(true);
					expect(call.options).not.toHaveProperty("reasoning");
				} else if (reasoning === undefined) {
					expect(call.options).not.toHaveProperty("reasoning");
					expect(call.options).not.toHaveProperty("disableReasoning");
				} else {
					expect(call.options?.reasoning).toBe(reasoning);
					expect(call.options).not.toHaveProperty("disableReasoning");
				}
				expect(call.options).not.toHaveProperty("forceReasoningOff");
			}
		});
	}

	test("without a live model or override the plan is unresolved with its reason: no completion and no auth", async () => {
		const { runtime, log } = fakeRuntime([]);
		const rec = recorder(planReply);
		const planner = createNativeEnginePlanner({
			completeSimple: rec.complete,
			providerDefaults: {},
			env: isolated(),
		});
		const plan = await planner(request({ native: runtime }), new AbortController().signal);
		expect(plan).toMatchObject({
			context: "",
			skipped: "provider-unknown",
			modelResolution: { state: "unresolved", label: "omp-native:unresolved [provider-unknown]" },
		});
		expect(rec.calls).toHaveLength(0);
		expect(log.resolvers).toHaveLength(0);
	});

	test("without the host runtime native planning is unavailable, never a guessed route", async () => {
		const rec = recorder(planReply);
		const planner = createNativeEnginePlanner({
			completeSimple: rec.complete,
			providerDefaults: {},
			env: isolated(),
		});
		const plan = await planner(
			request({ model: fakeModel("acme", "sol-1"), modelSource: "ctx.model" }),
			new AbortController().signal,
		);
		expect(plan).toMatchObject({
			context: "",
			skipped: "native-unavailable",
			modelResolution: { reason: "native-unavailable" },
		});
		expect(rec.calls).toHaveLength(0);
	});

	test("a flight cancelled mid-stage returns aborted: no plan text and no further stage", async () => {
		const live = fakeModel("acme", "sol-1");
		const { runtime } = fakeRuntime([live]);
		const flight = new AbortController();
		const rec = recorder((call) => {
			flight.abort();
			return reply([{ type: "text", text: stageAnswer(userText(call)).text }]);
		});
		const planner = createNativeEnginePlanner({
			completeSimple: rec.complete,
			providerDefaults: {},
			env: isolated(),
		});
		const plan = await planner(
			request({ model: live, modelSource: "ctx.model", native: runtime }),
			flight.signal,
		);
		expect(plan).toMatchObject({ context: "", skipped: "aborted" });
		expect(rec.calls).toHaveLength(1);
	});
});

describe("status and the default planner (§9 paths 5-6)", () => {
	let stateDir = "";
	let savedClaudeConfigDir: string | undefined;
	let savedXdgConfigHome: string | undefined;
	beforeEach(() => {
		stateDir = mkdtempSync(join(tmpdir(), "ut-omp-status-"));
		// `/ultrathink-status` loads the real user config (`loadConfig(claudeConfigPaths(cwd))` in
		// uplift/commands.ts), not the harness's quiet config: point both user-config locations at empty dirs,
		// or a developer's think.engine leaks into the Engine line and it cannot read omp-native (§9). The
		// planner test below already isolates the agent dir the same way.
		const configDir = join(stateDir, "claude");
		const xdgDir = join(stateDir, "xdg");
		mkdirSync(configDir, { recursive: true });
		mkdirSync(xdgDir, { recursive: true });
		savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
		savedXdgConfigHome = process.env.XDG_CONFIG_HOME;
		process.env.CLAUDE_CONFIG_DIR = configDir;
		process.env.XDG_CONFIG_HOME = xdgDir;
	});
	afterEach(() => {
		if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
		if (savedXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = savedXdgConfigHome;
		rmSync(stateDir, { recursive: true, force: true });
	});
	const DETECTED: ModelResolution = {
		version: "1.0.0",
		state: "detected",
		host: "omp",
		transport: "omp-native",
		source: "ctx.model",
		reason: "live-model",
		engineSelection: { engine: "auto", source: "config", nativeOptOut: false },
		api: "acme-chat",
		provider: "acme",
		modelId: "sol-1",
		modelKnown: true,
		label: "omp-native:acme/sol-1 [detected]",
	};

	test("status runs for host omp: before any plan it says the live model is not observed", async () => {
		const { command, notices } = setup(async () => "PLAN", 1_000, { stateDir });
		await command("ultrathink-status");
		expect(notices.at(-1)).toContain("Engine: omp-native:auto (live model not observed)");
	});

	test("status shows this session's latest observed resolution from the planner's events and plan, without any lookup", async () => {
		const { run, command, notices } = setup(
			async (_request, _signal, onEvent) => {
				onEvent?.({
					type: "begin",
					at: 1,
					sessionId: "s1",
					engine: DETECTED.label,
					modelResolution: DETECTED,
				});
				return { context: "PLAN", modelResolution: DETECTED };
			},
			1_000,
			{ stateDir },
		);
		await run();
		await command("ultrathink-status");
		expect(notices.at(-1)).toContain(`Engine: ${DETECTED.label}`);
	});

	test("the default planner is native and in-process: without the host's model runtime it reports native-unavailable, which status shows", async () => {
		const saved = process.env.PI_CODING_AGENT_DIR;
		// The in-process planner's subagent guard reads the agent dir; point it at an empty one.
		process.env.PI_CODING_AGENT_DIR = join(stateDir, "agent");
		try {
			const { run, command, notices, sent } = setup(undefined, 5_000, { stateDir });
			// hardened: explicit notice instead of silence (omp-delivery.test.ts)
			expect(await run("add a widget")).toEqual({
				message: {
					customType: "ultrathink-plan",
					content: gateStalled("native-unavailable"),
					display: true,
					attribution: "agent",
				},
			});
			await flush();
			expect(sent).toHaveLength(0);
			await command("ultrathink-status");
			expect(notices.at(-1)).toContain("Engine: omp-native:unresolved [native-unavailable]");
		} finally {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
		}
	});
});

describe("swarm auto-run", () => {
	// `sent` messages are unknown; narrow with `in` instead of casting (same pattern as the sync/ship suites).
	const fields = (message: unknown): { customType: unknown; content: unknown } =>
		typeof message === "object" &&
		message !== null &&
		"customType" in message &&
		"content" in message
			? { customType: message.customType, content: message.content }
			: { customType: undefined, content: undefined };

	const withSwarmRoot = (): { root: string; stateDir: string; restore: () => void } => {
		const previousRoot = process.env.ULTRATHINK_SWARM_ROOT;
		const previousState = process.env.ULTRATHINK_STATE_DIR;
		const root = mkdtempSync(join(tmpdir(), "sw-autorun-root-"));
		mkdirSync(join(root, "hooks"), { recursive: true });
		writeFileSync(join(root, "hooks", "autonomous_run.py"), "import sys\nsys.exit(0)\n");
		const stateDir = mkdtempSync(join(homedir(), TEST_STATE_DIR_PREFIX));
		process.env.ULTRATHINK_SWARM_ROOT = root;
		process.env.ULTRATHINK_STATE_DIR = stateDir;
		return {
			root,
			stateDir,
			restore: () => {
				if (previousRoot === undefined) delete process.env.ULTRATHINK_SWARM_ROOT;
				else process.env.ULTRATHINK_SWARM_ROOT = previousRoot;
				if (previousState === undefined) delete process.env.ULTRATHINK_STATE_DIR;
				else process.env.ULTRATHINK_STATE_DIR = previousState;
			},
		};
	};

	/**
	 * A stub `python3` first on PATH, so `spawnLanes` reports a started lane without a real interpreter. As the
	 * preflight classifier (`python3 -c ...`) it exits `classifyRc` (0 sdlc, 2 skip, anything else unknown); as a
	 * lane (`python3 autonomous_run.py ...`) it logs its argv to `argvLog` and exits 0.
	 */
	const withSpawnablePython = (
		opts: { classifyRc?: number } = {},
	): { argvLog: string; restore: () => void } => {
		const previousPath = process.env.PATH;
		const bin = mkdtempSync(join(tmpdir(), "sw-autorun-bin-"));
		const argvLog = join(bin, "argv.log");
		writeFileSync(
			join(bin, "python3"),
			`#!/bin/sh\nif [ "$1" = "-c" ]; then exit ${opts.classifyRc ?? 0}; fi\nprintf '%s\\n' "$@" >> '${argvLog}'\nexit 0\n`,
			{ mode: 0o755 },
		);
		process.env.PATH = `${bin}:${previousPath ?? ""}`;
		return {
			argvLog,
			restore: () => {
				if (previousPath === undefined) delete process.env.PATH;
				else process.env.PATH = previousPath;
				rmSync(bin, { recursive: true, force: true });
			},
		};
	};

	/** The `index`th swarm card's content, or "": `fields` narrows the unknown message without casting. */
	const cardContent = (sent: { message: unknown }[], index: number): string => {
		const card = sent.filter((entry) => fields(entry.message).customType === "ultrathink-swarm")[
			index
		];
		const content = fields(card?.message).content;
		return typeof content === "string" ? content : "";
	};

	test("an SDLC prompt with autoRun enabled spawns a lane and publishes the card", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const cwd = mkdtempSync(join(tmpdir(), "sw-autorun-cwd-"));
		try {
			const { run, sent } = setup(
				async () => "PLAN",
				1_000,
				{
					config: () =>
						quietConfig((config) => {
							config.swarm.autoRun = true;
						}),
				},
				{ hasUI: true, cwd },
			);
			await run("build a health endpoint");
			const card = sent.find((entry) => fields(entry.message).customType === "ultrathink-swarm");
			expect(card).toBeDefined();
			// Spawn success depends on a usable python3 in the environment; the card itself must always appear.
			const content = fields(card?.message).content;
			expect(typeof content === "string" && content.startsWith("Swarm lanes — ")).toBe(true);
			expect(existsSync(join(stateDir, "swarm"))).toBe(true);
		} finally {
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a non-SDLC prompt never spawns, and the opt-in off keeps everything quiet", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		try {
			const on = setup(async () => "PLAN", 1_000, {
				config: () =>
					quietConfig((config) => {
						config.swarm.autoRun = true;
					}),
			});
			await on.run("what does this repo do");
			expect(on.sent.some((entry) => fields(entry.message).customType === "ultrathink-swarm")).toBe(
				false,
			);
			const off = setup(async () => "PLAN", 1_000, { config: () => quietConfig() });
			await off.run("build a health endpoint");
			expect(
				off.sent.some((entry) => fields(entry.message).customType === "ultrathink-swarm"),
			).toBe(false);
		} finally {
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
		}
	});

	test("a resubmission of the spawned text neither respawns nor plans: the lane owns it", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const python = withSpawnablePython();
		const cwd = mkdtempSync(join(tmpdir(), "sw-autorun-dedupe-"));
		try {
			const gate = controlled();
			const { run, sent, emit } = setup(
				gate.plan,
				1,
				{
					config: () =>
						quietConfig((config) => {
							config.swarm.autoRun = true;
						}),
				},
				{ hasUI: true, cwd },
			);
			expect(await run("build a health endpoint")).toBeUndefined();
			expect(cardContent(sent, 0)).toContain("Swarm lanes — 1/1 spawned");
			expect(cardContent(sent, 0)).toContain("lane owns this request");
			// A second submission of the same text: quick suppression answers it before any spawn or planning.
			emit("turn_start");
			expect(await run("build a health endpoint")).toBeUndefined();
			expect(
				sent.filter((entry) => fields(entry.message).customType === "ultrathink-swarm"),
			).toHaveLength(1);
			expect(sent.some((entry) => fields(entry.message).customType === "ultrathink-pending")).toBe(
				false,
			);
			expect(gate.calls()).toBe(0);
		} finally {
			python.restore();
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("an auto-run spawn supersedes the pending plan instead of letting it settle in later", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const python = withSpawnablePython();
		const cwd = mkdtempSync(join(tmpdir(), "sw-autorun-supersede-"));
		try {
			const t = tuiCtx();
			const gate = controlled();
			const { run, sent, emit } = setup(
				gate.plan,
				1,
				{
					config: () =>
						quietConfig((config) => {
							config.swarm.autoRun = true;
						}),
				},
				{ ...t.ctx, cwd },
			);
			emit("session_start");
			// Seed a pending plan from a non-SDLC prompt: the turn starts at once, gate unresolved.
			expect(await run("what does this repo do")).toBeUndefined();
			// The spawn owns this submission: the older flight is cancelled superseded and nothing is planned.
			expect(await run("build a health endpoint")).toBeUndefined();
			expect(t.line()).toContain("superseded");
			gate.resolve("PLAN 1");
			await flush();
			expect(gate.calls()).toBe(1);
			expect(sent.some((entry) => fields(entry.message).customType === "ultrathink-plan")).toBe(
				false,
			);
			expect(
				sent.filter((entry) => fields(entry.message).customType === "ultrathink-swarm"),
			).toHaveLength(1);
		} finally {
			python.restore();
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a failed spawn leaves the turn to plan and never claims lane ownership", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const previousPath = process.env.PATH;
		const emptyBin = mkdtempSync(join(tmpdir(), "sw-autorun-nopy-"));
		const cwd = mkdtempSync(join(tmpdir(), "sw-autorun-nospawn-"));
		try {
			// No python3 reachable: spawnLanes starts nothing, quick stays disarmed, the normal turn plans.
			process.env.PATH = emptyBin;
			const gate = controlled();
			const { run, sent } = setup(
				gate.plan,
				1,
				{
					config: () =>
						quietConfig((config) => {
							config.swarm.autoRun = true;
						}),
				},
				{ hasUI: true, cwd },
			);
			expect(await run("build a health endpoint")).toBeUndefined();
			expect(cardContent(sent, 0)).toBe("Swarm lanes — 0/1 spawned");
			expect(gate.calls()).toBe(1);
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			restore();
			rmSync(emptyBin, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	/** The plain-text content of a sent message (display-only replies carry no customType), or "". */
	const textOf = (message: unknown): string =>
		typeof message === "object" &&
		message !== null &&
		"content" in message &&
		typeof message.content === "string"
			? message.content
			: "";

	/** Every reply the harness captured, joined: display text and card titles alike. */
	const repliesOf = (sent: { message: unknown }[]): string =>
		sent.map((entry) => textOf(entry.message)).join("\n");

	const swarmCards = (sent: { message: unknown }[]): number =>
		sent.filter((entry) => fields(entry.message).customType === "ultrathink-swarm").length;

	const autoRunConfig = () =>
		quietConfig((config) => {
			config.swarm.autoRun = true;
		});

	/** Set an environment variable for one test; the returned function restores the previous value. */
	const setEnv = (name: string, value: string): (() => void) => {
		const previous = process.env[name];
		process.env[name] = value;
		return () => {
			if (previous === undefined) delete process.env[name];
			else process.env[name] = previous;
		};
	};

	// Real clock on purpose: this polls a real child process (a lane stub starting or writing its argv), which
	// exposes no event to await and which fake timers cannot drive.
	const waitFor = async (ready: () => boolean): Promise<boolean> => {
		for (let attempt = 0; attempt < 150 && !ready(); attempt++) await Bun.sleep(20);
		return ready();
	};

	/** The lane's exit signal, or "timeout" when it has not exited within `ms`. The timer is cleared either way. */
	const exitWithin = async (exited: Promise<string | null>, ms: number): Promise<string> => {
		const timeout = Promise.withResolvers<string>();
		const timer = setTimeout(() => timeout.resolve("timeout"), ms);
		try {
			return await Promise.race([exited.then((signal) => String(signal)), timeout.promise]);
		} finally {
			clearTimeout(timer);
		}
	};

	/** The lane directories `spawnLanes` created under the state dir; refused plans create none. */
	const laneDirNames = (stateDir: string): string[] =>
		existsSync(join(stateDir, "swarm")) ? readdirSync(join(stateDir, "swarm")) : [];

	/**
	 * A real, verifiable "lane": a shell running a script named `autonomous_run.py`, so its /proc cmdline passes
	 * the lane-process gate. It leads its own process group (detached), like a real lane.
	 */
	const startFakeLane = async (): Promise<{
		pid: number;
		exited: Promise<string | null>;
		kill: () => void;
		cleanup: () => void;
	}> => {
		const dir = mkdtempSync(join(tmpdir(), "sw-fake-lane-"));
		const script = join(dir, "autonomous_run.py");
		writeFileSync(script, "sleep 30\n");
		const child = spawn("sh", [script], { detached: true, stdio: "ignore" });
		const pid = child.pid;
		if (pid === undefined) throw new Error("fake lane did not start");
		const exit = Promise.withResolvers<string | null>();
		child.once("exit", (_code, signal) => exit.resolve(signal));
		child.unref();
		const kill = (): void => {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				// reason: the group already exited
			}
		};
		const marked = await waitFor(() => {
			try {
				return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("autonomous_run.py");
			} catch {
				return false;
			}
		});
		if (!marked) {
			kill();
			throw new Error("fake lane cmdline never showed the runner script");
		}
		return {
			pid,
			exited: exit.promise,
			kill,
			cleanup: () => {
				kill();
				rmSync(dir, { recursive: true, force: true });
			},
		};
	};

	/** Write the `lane.json` of a lane that is "running" as `pid`, in `<stateDir>/swarm/<laneId>/`. */
	const recordFakeLane = (
		stateDir: string,
		laneId: string,
		pid: number,
		brief: string,
		cwd: string,
	): void => {
		const laneDir = join(stateDir, "swarm", laneId);
		mkdirSync(laneDir, { recursive: true });
		writeLaneFile(laneDir, {
			laneId,
			pid,
			briefDigest: briefDigest(brief),
			cwd,
			startedAt: new Date().toISOString(),
		});
	};

	const CANARY = "sk-or-v1-CANARYCANARYCANARY1234";

	test("lastLane compares the key it stores: the same prompt resubmitted after another prompt does not spawn a second lane", async () => {
		// Mechanism: the old code stored lastLane = `${sessionId}:${cwd}:${prompt}` but compared the bare `prompt`,
		// so the compare could never match. An identical resubmission normally dies at the quick bypass, but an
		// intervening prompt disarms quick; the old code then spawned a second lane (two lane dirs and two cards
		// instead of one), which is what this test fails on.
		const { root, stateDir, restore } = withSwarmRoot();
		const python = withSpawnablePython();
		const cwd = mkdtempSync(join(tmpdir(), "sw-autorun-lastlane-"));
		try {
			const gate = controlled();
			const { run, sent } = setup(gate.plan, 1, { config: autoRunConfig }, { hasUI: true, cwd });
			expect(await run("build a health endpoint")).toBeUndefined();
			await run("what does this repo do");
			await run("build a health endpoint");
			expect(swarmCards(sent)).toBe(1);
			expect(laneDirNames(stateDir)).toHaveLength(1);
		} finally {
			python.restore();
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("auto-run preflight: a brief Swarm's classifier skips spawns nothing and the turn plans normally", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const python = withSpawnablePython({ classifyRc: 2 });
		const cwd = mkdtempSync(join(tmpdir(), "sw-autorun-skip-"));
		try {
			const gate = controlled();
			const { run, sent } = setup(gate.plan, 1, { config: autoRunConfig }, { hasUI: true, cwd });
			expect(await run("build a health endpoint")).toBeUndefined();
			expect(swarmCards(sent)).toBe(0);
			expect(laneDirNames(stateDir)).toEqual([]);
			expect(gate.calls()).toBe(1);
		} finally {
			python.restore();
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("auto-run preflight: an unanswered classifier still spawns the lane, which owns the request", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const python = withSpawnablePython({ classifyRc: 1 });
		const cwd = mkdtempSync(join(tmpdir(), "sw-autorun-unknown-"));
		try {
			const gate = controlled();
			const { run, sent } = setup(gate.plan, 1, { config: autoRunConfig }, { hasUI: true, cwd });
			expect(await run("build a health endpoint")).toBeUndefined();
			expect(cardContent(sent, 0)).toContain("Swarm lanes — 1/1 spawned");
			expect(laneDirNames(stateDir)).toHaveLength(1);
			expect(gate.calls()).toBe(0);
		} finally {
			python.restore();
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("/ultrathink-swarm preflight: a skipped brief is refused with the reason and the usage, and nothing spawns", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const python = withSpawnablePython({ classifyRc: 2 });
		const unset = setEnv("OPENROUTER_API_KEY", CANARY);
		const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-skip-"));
		try {
			const { command, sent } = setup(async () => "PLAN", 1_000, {}, { cwd });
			await command("ultrathink-swarm", "build a health endpoint");
			const replies = repliesOf(sent);
			expect(replies).toContain("Swarm would skip this brief (not SDLC work)");
			expect(replies).toContain("/ultrathink-swarm usage");
			expect(replies).not.toContain(CANARY);
			expect(laneDirNames(stateDir)).toEqual([]);
		} finally {
			unset();
			python.restore();
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("/ultrathink-swarm preflight: an unanswered classifier spawns the lane and the reply says so", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const python = withSpawnablePython({ classifyRc: 1 });
		const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-unknown-"));
		try {
			const { command, sent } = setup(async () => "PLAN", 1_000, {}, { cwd });
			await command("ultrathink-swarm", "build a health endpoint");
			expect(repliesOf(sent)).toContain("classifier unavailable");
			expect(laneDirNames(stateDir)).toHaveLength(1);
		} finally {
			python.restore();
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("/ultrathink-swarm with an armed pending gates substantive spawn; no pending spawns as before", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const python = withSpawnablePython({ classifyRc: 1 });
		const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-gate-"));
		try {
			defaultPendingStore.create("s1", "raw input", 1000);
			const { command, sent } = setup(async () => "PLAN", 1_000, {}, { cwd });
			await command("ultrathink-swarm", "build a health endpoint");
			expect(repliesOf(sent)).toContain(PENDING_GATE_HELD_REASON);
			expect(laneDirNames(stateDir)).toEqual([]);
		} finally {
			const pending = defaultPendingStore.get("s1");
			if (pending) {
				try {
					defaultPendingStore.transition(
						"s1",
						"Cancelled",
						"test cleanup",
						{ invocationId: pending.invocationId, epoch: pending.epoch },
						2000,
					);
					defaultPendingStore.dismiss("s1", 2000);
				} catch {
					// reason: cleanup only; a settled pending needs no dismissal
				}
			}
			python.restore();
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform !== "linux")(
		"/ultrathink-swarm refuses a brief already running as a live lane in the same repository",
		async () => {
			const { root, stateDir, restore } = withSwarmRoot();
			const python = withSpawnablePython();
			const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-dup-"));
			const lane = await startFakeLane();
			try {
				recordFakeLane(stateDir, "aaaaaaaa-1-live0", lane.pid, "Build a   health endpoint", cwd);
				const { command, sent } = setup(async () => "PLAN", 1_000, {}, { cwd });
				await command("ultrathink-swarm", "build a health endpoint");
				expect(repliesOf(sent)).toContain("already running as aaaaaaaa-1-live0");
				expect(laneDirNames(stateDir)).toEqual(["aaaaaaaa-1-live0"]);
			} finally {
				lane.cleanup();
				python.restore();
				restore();
				rmSync(root, { recursive: true, force: true });
				rmSync(stateDir, { recursive: true, force: true });
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(process.platform !== "linux")(
		"live lanes at ULTRATHINK_SWARM_MAX_LANES refuse a new lane, in the command and silently in auto-run",
		async () => {
			const { root, stateDir, restore } = withSwarmRoot();
			const python = withSpawnablePython();
			const unset = setEnv("ULTRATHINK_SWARM_MAX_LANES", "1");
			const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-cap-"));
			const lane = await startFakeLane();
			try {
				recordFakeLane(stateDir, "aaaaaaaa-1-live0", lane.pid, "write the release notes", cwd);
				const command = setup(async () => "PLAN", 1_000, {}, { cwd });
				await command.command("ultrathink-swarm", "add a feature flag");
				const replies = repliesOf(command.sent);
				expect(replies).toContain("aaaaaaaa-1-live0");
				expect(replies).toContain("/ultrathink-swarm stop");
				// Auto-run hits the same cap: it stays silent, spawns nothing and lets the turn plan.
				const gate = controlled();
				const auto = setup(gate.plan, 1, { config: autoRunConfig }, { hasUI: true, cwd });
				expect(await auto.run("build a health endpoint")).toBeUndefined();
				expect(swarmCards(auto.sent)).toBe(0);
				expect(laneDirNames(stateDir)).toEqual(["aaaaaaaa-1-live0"]);
			} finally {
				lane.cleanup();
				unset();
				python.restore();
				restore();
				rmSync(root, { recursive: true, force: true });
				rmSync(stateDir, { recursive: true, force: true });
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(process.platform !== "linux")(
		"/ultrathink-swarm stop <laneId> ends the lane's process group",
		async () => {
			const { root, stateDir, restore } = withSwarmRoot();
			const unsetGrace = setEnv("SWARM_AUTONOMOUS_RUN_GRACE_S", "0");
			const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-stop-"));
			const lane = await startFakeLane();
			try {
				recordFakeLane(stateDir, "aaaaaaaa-1-live0", lane.pid, "build a health endpoint", cwd);
				const { command, sent } = setup(async () => "PLAN", 1_000, {}, { cwd });
				await command("ultrathink-swarm", "stop aaaaaaaa-1-live0");
				expect(repliesOf(sent)).toContain("aaaaaaaa-1-live0: stopped");
				const signal = await exitWithin(lane.exited, 10_000);
				expect(["SIGTERM", "SIGKILL"]).toContain(String(signal));
			} finally {
				lane.cleanup();
				unsetGrace();
				restore();
				rmSync(root, { recursive: true, force: true });
				rmSync(stateDir, { recursive: true, force: true });
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);

	test("/ultrathink-swarm stop works without a swarm root and reports when no lane is live", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const unsetPrimary = setEnv("ULTRATHINK_SWARM_ROOT", "");
		const unsetFallback = setEnv("SWARM_ROOT", "");
		const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-stopnone-"));
		try {
			const { command, sent } = setup(async () => "PLAN", 1_000, {}, { cwd });
			await command("ultrathink-swarm", "stop");
			expect(repliesOf(sent)).toContain("no live swarm lanes to stop");
			expect(repliesOf(sent)).not.toContain("unavailable");
		} finally {
			unsetFallback();
			unsetPrimary();
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	/** A fs seam over real syscalls for `spawnLanes`; `failLaneJson` makes the `lane.json` rename fail. */
	const laneFs = (failLaneJson = false): TeamsFs => ({
		existsSync,
		mkdirSync,
		openSync,
		closeSync,
		readdirSync,
		statSync,
		readFileSync,
		renameSync: failLaneJson
			? () => {
					throw new Error("EROFS: read-only file system");
				}
			: renameSync,
		writeFileSync,
	});
	const sdlc = (): LaneClassify => async (): Promise<ClassifyVerdict> => ({ kind: "sdlc" });
	/** A lane start that needs no real process. */
	const startedLane = (): { pid: number } => ({ pid: 4242 });

	test("the explicit command holds the lane lock across the check and the spawn, never across the classifier", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-lock-"));
		try {
			const lock = join(stateDir, "swarm", ".lane-lock");
			const seen: { classify?: boolean; spawn?: boolean } = {};
			const { command } = setup(
				async () => "PLAN",
				1_000,
				{
					swarm: {
						classify: () => async (): Promise<ClassifyVerdict> => {
							seen.classify = existsSync(lock);
							return { kind: "sdlc" };
						},
						spawn: (plan) => {
							seen.spawn = existsSync(lock);
							return spawnLanes(plan, startedLane, laneFs());
						},
					},
				},
				{ cwd },
			);
			await command("ultrathink-swarm", "build a health endpoint");
			expect(seen).toEqual({ classify: false, spawn: true });
			expect(existsSync(lock)).toBe(false);
			expect(laneDirNames(stateDir)).toHaveLength(1);
		} finally {
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("auto-run holds the lane lock across the check and the spawn, never across the classifier", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const cwd = mkdtempSync(join(tmpdir(), "sw-auto-lock-"));
		try {
			const lock = join(stateDir, "swarm", ".lane-lock");
			const seen: { classify?: boolean; spawn?: boolean } = {};
			const gate = controlled();
			const { run } = setup(
				gate.plan,
				1,
				{
					config: autoRunConfig,
					swarm: {
						classify: () => async (): Promise<ClassifyVerdict> => {
							seen.classify = existsSync(lock);
							return { kind: "sdlc" };
						},
						spawn: (plan) => {
							seen.spawn = existsSync(lock);
							return spawnLanes(plan, startedLane, laneFs());
						},
					},
				},
				{ hasUI: true, cwd },
			);
			expect(await run("build a health endpoint")).toBeUndefined();
			expect(seen).toEqual({ classify: false, spawn: true });
			expect(existsSync(lock)).toBe(false);
		} finally {
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	/** Another Omp process mid-spawn: the lane lock held by a live owner (this test process stands in for it). */
	const holdLaneLock = (stateDir: string): string => {
		const lock = join(stateDir, "swarm", ".lane-lock");
		mkdirSync(lock, { recursive: true });
		writeFileSync(join(lock, "owner"), String(process.pid));
		return lock;
	};

	test("the explicit command refuses every brief with the busy reason while another process holds the lane lock, and spawns nothing", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-busy-"));
		try {
			const lock = holdLaneLock(stateDir);
			const spawned: number[] = [];
			const { command, sent } = setup(
				async () => "PLAN",
				1_000,
				{
					swarm: {
						classify: sdlc,
						spawn: (plan) => {
							spawned.push(plan.length);
							return spawnLanes(plan, startedLane, laneFs());
						},
					},
				},
				{ cwd },
			);
			await command("ultrathink-swarm", "build a health endpoint | fix the login bug");
			expect(spawned).toEqual([]);
			expect(repliesOf(sent).split(LANE_LOCK_BUSY).length - 1).toBe(2);
			expect(swarmCards(sent)).toBe(0);
			expect(laneDirNames(stateDir)).toEqual([".lane-lock"]);
			expect(existsSync(lock)).toBe(true);
		} finally {
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("auto-run starts no lane while another process holds the lane lock: it returns false and the prompt plans normally", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const cwd = mkdtempSync(join(tmpdir(), "sw-auto-busy-"));
		try {
			const lock = holdLaneLock(stateDir);
			const spawned: number[] = [];
			const gate = controlled();
			const { run, sent } = setup(
				gate.plan,
				1,
				{
					config: autoRunConfig,
					swarm: {
						classify: sdlc,
						spawn: (plan) => {
							spawned.push(plan.length);
							return spawnLanes(plan, startedLane, laneFs());
						},
					},
				},
				{ hasUI: true, cwd },
			);
			expect(await run("build a health endpoint")).toBeUndefined();
			expect(spawned).toEqual([]);
			expect(swarmCards(sent)).toBe(0);
			expect(laneDirNames(stateDir)).toEqual([".lane-lock"]);
			expect(existsSync(lock)).toBe(true);
			expect(gate.calls()).toBe(1);
		} finally {
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a shutdown during the classifier await starts no plan and spawns nothing", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const cwd = mkdtempSync(join(tmpdir(), "sw-auto-shutdown-"));
		try {
			const verdict = Promise.withResolvers<ClassifyVerdict>();
			const spawned: number[] = [];
			const gate = controlled();
			const { run, sent, emit } = setup(
				gate.plan,
				1,
				{
					config: autoRunConfig,
					swarm: {
						classify: () => () => verdict.promise,
						spawn: (plan) => {
							spawned.push(plan.length);
							return [];
						},
					},
				},
				{ hasUI: true, cwd },
			);
			const pending = run("build a health endpoint");
			emit("session_shutdown");
			verdict.resolve({ kind: "sdlc" });
			expect(await pending).toBeUndefined();
			expect(gate.calls()).toBe(0);
			expect(spawned).toEqual([]);
			expect(swarmCards(sent)).toBe(0);
		} finally {
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a lane.json that cannot be written is reported beside the card, not dropped", async () => {
		const { root, stateDir, restore } = withSwarmRoot();
		const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-note-"));
		try {
			const { command, sent } = setup(
				async () => "PLAN",
				1_000,
				{ swarm: { classify: sdlc, spawn: (plan) => spawnLanes(plan, startedLane, laneFs(true)) } },
				{ hasUI: true, cwd },
			);
			await command("ultrathink-swarm", "build a health endpoint");
			expect(cardContent(sent, 0)).toContain("Swarm lanes — 1/1 spawned");
			const replies = repliesOf(sent);
			expect(replies).toContain("lane-1: lane.json not written");
			expect(replies).toContain("EROFS");
		} finally {
			restore();
			rmSync(root, { recursive: true, force: true });
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	describe("a long-running lane older than the 24 newest lane directories", () => {
		/** The live lane's directory is the oldest by mtime; 25 newer lane directories push it out of status. */
		const behindNewer = async (stateDir: string, cwd: string) => {
			const lane = await startFakeLane();
			recordFakeLane(stateDir, "aaaaaaaa-1-live0", lane.pid, "build a health endpoint", cwd);
			const old = (Date.now() - 3_600_000) / 1000;
			utimesSync(join(stateDir, "swarm", "aaaaaaaa-1-live0"), old, old);
			for (let i = 2; i < 27; i += 1)
				mkdirSync(join(stateDir, "swarm", `bbbbbbbb-${i}-n${i}`), { recursive: true });
			return lane;
		};

		test.skipIf(process.platform !== "linux")("is stopped by its exact id", async () => {
			const { root, stateDir, restore } = withSwarmRoot();
			const unsetGrace = setEnv("SWARM_AUTONOMOUS_RUN_GRACE_S", "0");
			const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-old-id-"));
			const lane = await behindNewer(stateDir, cwd);
			try {
				const { command, sent } = setup(async () => "PLAN", 1_000, {}, { cwd });
				await command("ultrathink-swarm", "stop aaaaaaaa-1-live0");
				expect(repliesOf(sent)).toContain("aaaaaaaa-1-live0: stopped");
				const signal = await exitWithin(lane.exited, 10_000);
				expect(["SIGTERM", "SIGKILL"]).toContain(String(signal));
			} finally {
				lane.cleanup();
				unsetGrace();
				restore();
				rmSync(root, { recursive: true, force: true });
				rmSync(stateDir, { recursive: true, force: true });
				rmSync(cwd, { recursive: true, force: true });
			}
		});

		test.skipIf(process.platform !== "linux")("is stopped by `stop all`", async () => {
			const { root, stateDir, restore } = withSwarmRoot();
			const unsetGrace = setEnv("SWARM_AUTONOMOUS_RUN_GRACE_S", "0");
			const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-old-all-"));
			const lane = await behindNewer(stateDir, cwd);
			try {
				const { command, sent } = setup(async () => "PLAN", 1_000, {}, { cwd });
				await command("ultrathink-swarm", "stop all");
				expect(repliesOf(sent)).toContain("aaaaaaaa-1-live0: stopped");
				const signal = await exitWithin(lane.exited, 10_000);
				expect(["SIGTERM", "SIGKILL"]).toContain(String(signal));
			} finally {
				lane.cleanup();
				unsetGrace();
				restore();
				rmSync(root, { recursive: true, force: true });
				rmSync(stateDir, { recursive: true, force: true });
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	});

	describe("Graph ID", () => {
		const GRAPH_ID = "ut-m1abc-0a1b2c3d";
		const trackedSession = (stateDir: string): void => {
			writeSession(stateDir, {
				sessionId: "s1",
				at: 1,
				result: { xml: "", original: "", root: "BUILD_PROMPT", source: "llm" },
				plan: { graphId: GRAPH_ID } as TrackPlan,
			} as unknown as Parameters<typeof writeSession>[1]);
		};

		test("/ultrathink-swarm binds the session's graph: the lane brief starts with its Graph ID line and lane.json records it", async () => {
			const { root, stateDir, restore } = withSwarmRoot();
			const python = withSpawnablePython();
			const cwd = mkdtempSync(join(tmpdir(), "sw-cmd-graph-"));
			try {
				trackedSession(stateDir);
				const { command } = setup(async () => "PLAN", 1_000, {}, { cwd });
				await command("ultrathink-swarm", "build a health endpoint");
				expect(
					await waitFor(
						() =>
							existsSync(python.argvLog) &&
							readFileSync(python.argvLog, "utf8").includes("build a health endpoint"),
					),
				).toBe(true);
				expect(readFileSync(python.argvLog, "utf8")).toContain(`Graph ID: ${GRAPH_ID}\n`);
				const [laneId] = laneDirNames(stateDir);
				const record: unknown = JSON.parse(
					readFileSync(join(stateDir, "swarm", laneId ?? "", "lane.json"), "utf8"),
				);
				expect(record).toMatchObject({ graphId: GRAPH_ID });
			} finally {
				python.restore();
				restore();
				rmSync(root, { recursive: true, force: true });
				rmSync(stateDir, { recursive: true, force: true });
				rmSync(cwd, { recursive: true, force: true });
			}
		});

		test("auto-run never binds the session's earlier plan: no Graph ID line in the lane brief and no graphId in lane.json", async () => {
			const { root, stateDir, restore } = withSwarmRoot();
			const python = withSpawnablePython();
			const cwd = mkdtempSync(join(tmpdir(), "sw-autorun-graph-"));
			try {
				const gate = controlled();
				trackedSession(stateDir);
				const tracked = setup(gate.plan, 1, { config: autoRunConfig }, { hasUI: true, cwd });
				expect(await tracked.run("fix the login redirect")).toBeUndefined();
				expect(
					await waitFor(
						() =>
							existsSync(python.argvLog) &&
							readFileSync(python.argvLog, "utf8").includes("fix the login redirect"),
					),
				).toBe(true);
				expect(readFileSync(python.argvLog, "utf8")).not.toContain("Graph ID:");
				const [laneId] = laneDirNames(stateDir);
				const record: unknown = JSON.parse(
					readFileSync(join(stateDir, "swarm", laneId ?? "", "lane.json"), "utf8"),
				);
				expect(record).not.toHaveProperty("graphId");
			} finally {
				python.restore();
				restore();
				rmSync(root, { recursive: true, force: true });
				rmSync(stateDir, { recursive: true, force: true });
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	});
});

describe("repoOfPath cache (L6-07)", () => {
	test("a directory's slug is reused inside the TTL and read again after it", () => {
		const dir = mkdtempSync(join(tmpdir(), "ut-repo-cache-"));
		try {
			const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir });
			git("init", "-q");
			git("remote", "add", "origin", "git@github.com:acme/first.git");
			const file = join(dir, "a.ts");
			expect(repoOfPath(file, () => 0)).toBe("acme/first");
			git("remote", "set-url", "origin", "git@github.com:acme/second.git");
			expect(repoOfPath(file, () => 1_000)).toBe("acme/first");
			expect(repoOfPath(file, () => 10_000)).toBe("acme/second");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("W7 bar state sources", () => {
	test("readReviewState names Muse Review's provider and honours the off states", () => {
		expect(readReviewState({ ...DEFAULT_SHIP_CONFIG, enabled: true, reviewer: "muse" })).toEqual({
			state: "active",
			reviewer: "muse",
			provider: "Muse subscription",
		});
		expect(
			readReviewState({ ...DEFAULT_SHIP_CONFIG, enabled: false, reviewer: "muse" }).state,
		).toBe("off");
		expect(readReviewState({ ...DEFAULT_SHIP_CONFIG, enabled: true, reviewer: "none" })).toEqual({
			state: "off",
			reviewer: "none",
			provider: "",
		});
		expect(
			readReviewState({ ...DEFAULT_SHIP_CONFIG, enabled: true, reviewer: "greptile" }).provider,
		).toBe("Greptile");
	});

	test("readOpenWikiState reads a repo with no wiki as missing", async () => {
		const state = await readOpenWikiState("/nonexistent-repo-w7");
		expect(state).toEqual({ status: "missing", wikiAt: null, wikiSha: null });
	});
});
