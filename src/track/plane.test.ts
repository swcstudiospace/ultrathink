// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatPromptContext } from "../claude/output.ts";
import { readSession, type SessionRecord, writeSession } from "../claude/state.ts";
import { defaultConfig, mergeConfig, type UltrathinkConfig } from "../config.ts";
import type { ProgressEvent } from "../host/progress.ts";
import { writeStore } from "../mcp/store.ts";
import { type PlaneBench, planeBench, TEST_KEY } from "../plane/test.helpers.ts";
import { createTracking, type CreateTrackingDeps, type ToolCaller } from "./create.ts";
import { createGatewayTracker, runSubIssueCloseout } from "./gateway.ts";
import { createPlaneStepMover, createPlaneTrackProvider } from "./plane.ts";
import { primaryRefs } from "./provider.ts";
import { formatTrackingTodos, injectTrackingXml } from "./render.ts";
import { statefulLinear, statefulNotion } from "./test.helpers.ts";
import type { IssueRef, ProviderRefs, TrackingRefs, TrackPlan } from "./types.ts";

const NODES = [
	{ id: "n1", title: "Understand" },
	{ id: "n2", title: "Build" },
];
const STEPS = NODES.flatMap(({ id, title }) => [1, 2].map((step) => ({ id, title, step })));

function makePlan(over: Partial<TrackPlan> = {}): TrackPlan {
	const graphId = "g-1";
	return {
		graphId,
		task: {
			graphId,
			item: "Ship it",
			description: "d",
			upliftedPrompt: "u",
			agent: "claude",
			status: "Todo",
			linearState: "Todo",
			repo: "acme/core",
		},
		issues: NODES.map(({ id, title }) => ({
			graphId,
			nodeId: id,
			item: `[${id}] ${title}`,
			thought: "q",
		})),
		subIssues: STEPS.map(({ id, step }) => ({
			graphId,
			nodeId: id,
			item: `[${id}] Step ${step}: do it`,
			step,
			thought: "t",
		})),
		linearIssues: NODES.map(({ id, title }) => ({ nodeId: id, title, description: `about ${id}` })),
		linearSubIssues: STEPS.map(({ id, title, step }) => ({
			nodeId: id,
			step,
			title: `${title}: step ${step}`,
			description: "sd",
		})),
		hitl: { blocking: [], nonBlocking: [] },
		...over,
	};
}

let bench: PlaneBench;
beforeEach(() => {
	bench = planeBench();
});
afterEach(() => bench.close());

const track = (existing?: TrackingRefs, over: Partial<CreateTrackingDeps> = {}) =>
	createTracking(makePlan(), undefined, existing, {
		concurrency: 2,
		budgetMs: 0,
		now: () => 1,
		sleep: async () => undefined,
		providers: [createPlaneTrackProvider(bench.service)],
		...over,
	});

const planeOf = (refs: TrackingRefs): ProviderRefs => {
	if (!refs.plane) throw new Error("no plane refs");
	return refs.plane;
};

const posts = () => bench.plane.count("POST", "/work-items/");

describe("a plan in Plane", () => {
	test("Plane alone completes a plan: node issues with their steps under them, in the repository's project", async () => {
		const events: ProgressEvent[] = [];
		const refs = await track(undefined, { progress: (event) => events.push(event) });
		expect(refs).toMatchObject({ status: "complete", errors: [] });
		const plane = planeOf(refs);
		expect(Object.keys(plane.nodes)).toEqual(["n1", "n2"]);
		expect(Object.keys(plane.steps).sort()).toEqual(["n1.1", "n1.2", "n2.1", "n2.2"]);
		expect(bench.plane.projects).toHaveLength(1);
		const step = bench.plane.items.find((item) => item.id === plane.steps["n2.1"]?.id);
		expect(step).toMatchObject({
			parent: plane.nodes.n2?.id ?? "",
			external_id: "g-1/n2/1",
			external_source: "ultrathink",
		});
		const last = events.filter((event) => event.type === "track").at(-1);
		expect(last).toMatchObject({ plane: { nodes: [2, 2], steps: [4, 4] } });
	});

	test("a resend writes nothing, and a second plan of the same repository joins the same board", async () => {
		const first = await track();
		const before = bench.plane.requests.length;
		const again = await track(first);
		expect(bench.plane.requests).toHaveLength(before);
		expect(again.plane).toEqual(first.plane);
		// The record was lost: the server's own answer about the taken key brings the rows back.
		const lost = await track();
		expect(planeOf(lost).steps["n1.1"]?.id).toBe(planeOf(first).steps["n1.1"]?.id as string);
		expect(bench.plane.items).toHaveLength(6);
		expect(bench.plane.projects).toHaveLength(1);
	});

	test("a failure in the middle is partial, names Plane, and the next run writes only what is missing", async () => {
		bench.plane.fault = ({ method, body }) =>
			method === "POST" && body.external_id === "g-1/n1/2"
				? Response.json({ name: ["bad"] }, { status: 400 })
				: undefined;
		const first = await track();
		expect(first.status).toBe("partial");
		expect(first.errors.join("\n")).toMatch(/plane/i);
		expect(first.errors.join("\n")).not.toContain(TEST_KEY);
		expect(planeOf(first).steps["n1.2"]).toBeUndefined();
		bench.plane.fault = undefined;
		const before = posts();
		const second = await track(first);
		expect(second.status).toBe("complete");
		expect(posts() - before).toBe(1);
		expect(bench.plane.items).toHaveLength(6);
	});

	test("runs beside Linear and Notion, and a Plane outage leaves their rows complete", async () => {
		const linear = statefulLinear();
		const notion = statefulNotion();
		bench.plane.fault = () => new Response("down", { status: 503 });
		const both = { linear, notion, linearTeam: "Acme", notionDataSource: "ds" };
		const down = await track(undefined, both);
		expect(down.status).toBe("partial");
		expect(Object.keys(down.linear.steps)).toHaveLength(4);
		expect(Object.keys(down.notion.steps)).toHaveLength(4);
		bench.plane.fault = undefined;
		const up = await track(down, both);
		expect(up).toMatchObject({ status: "complete", errors: [] });
		expect(up.linear).toEqual(down.linear);
	});

	test("a record written before Plane existed gains the Plane rows and keeps its own", async () => {
		const old: TrackingRefs = {
			graphId: "g-1",
			status: "complete",
			linear: {
				nodes: {
					n1: {
						id: "u",
						identifier: "ENG-1",
						url: "https://linear.app/x",
						title: "[n1] Understand",
					},
				},
				steps: {},
			},
			notion: { nodes: {}, steps: {} },
			errors: [],
			updatedAt: 1,
		};
		const refs = await track(old);
		expect(refs.status).toBe("complete");
		expect(refs.linear.nodes.n1).toEqual(old.linear.nodes.n1 as IssueRef);
		expect(primaryRefs(refs).nodes.n1?.identifier).toBe("ENG-1");
		expect(primaryRefs(refs).nodes.n2).toEqual(planeOf(refs).nodes.n2);
	});

	test("the agent sees Plane's links: alone as the issue, beside Linear as an extra link", async () => {
		const plan = makePlan();
		const refs = await track();
		const plane = planeOf(refs);
		const n1 = plane.nodes.n1 as NonNullable<ProviderRefs["nodes"][string]>;
		expect(formatTrackingTodos(plan, refs)).toContain(`n1 · [${n1.identifier}](${n1.url})`);
		const xml =
			'<BUILD_PROMPT>\n<GRAPH_OF_THOUGHT>\n<NODE id="n1"></NODE>\n</GRAPH_OF_THOUGHT>\n</BUILD_PROMPT>';
		const once = injectTrackingXml(xml, plan, refs);
		expect(once).toContain(`<NODE id="n1" issue="${n1.identifier}" issueUrl="${n1.url}">`);
		const beside: TrackingRefs = {
			...refs,
			linear: {
				nodes: { n1: { id: "u", identifier: "ENG-1", url: "https://linear.app/x", title: "t" } },
				steps: {},
			},
		};
		const twice = injectTrackingXml(once, plan, beside);
		expect(twice).toContain(
			`<NODE id="n1" issue="ENG-1" issueUrl="https://linear.app/x" planeUrl="${n1.url}">`,
		);
		expect(injectTrackingXml(twice, plan, beside)).toBe(twice);
	});
});

describe("the configured tracker", () => {
	const config = (): UltrathinkConfig =>
		mergeConfig({ plane: { workspace: "acme", baseUrl: bench.plane.url } }, defaultConfig());
	const storeWithKey = (): string => {
		const store = join(bench.dir, "store.json");
		writeStore(store, {
			version: 1,
			providers: { plane: { kind: "api_key", apiKey: TEST_KEY, updatedAt: 1 } },
		});
		return store;
	};
	const run = (storePath: string, log: (line: string) => void = () => undefined) =>
		createGatewayTracker(config(), {
			storePath,
			log,
			plane: { stateDir: bench.dir, now: bench.clock.now, sleep: bench.clock.sleep },
		})?.({ plan: makePlan() } as Parameters<
			NonNullable<ReturnType<typeof createGatewayTracker>>
		>[0]);

	test("plane.workspace and a stored key are enough to track", async () => {
		const refs = await run(storeWithKey());
		expect(refs).toMatchObject({ status: "complete", errors: [] });
		expect(bench.plane.items).toHaveLength(6);
	});

	test("without a key nothing is called, and the reason is logged without a secret", async () => {
		const lines: string[] = [];
		expect(await run(join(bench.dir, "none.json"), (line) => lines.push(line))).toBeUndefined();
		expect(lines.join("\n")).toContain("plane has no usable API key");
		expect(bench.plane.requests).toHaveLength(0);
	});
});

describe("moving rows as work goes on", () => {
	const mover = () => createPlaneStepMover(bench.service);

	test("a started step starts its issue; the last completed step completes it", async () => {
		const plane = planeOf(await track());
		await mover().start(plane, "n1", 1);
		expect(bench.plane.titlesIn("started")).toEqual([
			expect.stringContaining("Understand"),
			expect.stringContaining("Step 1"),
		]);
		await mover().complete(plane, "n1", 1);
		expect(bench.plane.titlesIn("completed")).toHaveLength(1);
		await mover().complete(plane, "n1", 2);
		expect(bench.plane.titlesIn("completed")).toHaveLength(3);
		expect(bench.plane.titlesIn("started")).toEqual([]);
		// A late start never drags a finished row back.
		await mover().start(plane, "n1", 1);
		expect(bench.plane.titlesIn("completed")).toHaveLength(3);
	});

	const both: Pick<TrackingRefs, "linear" | "notion"> = {
		linear: {
			nodes: {},
			steps: { "n1.1": { id: "u", identifier: "ENG-2", url: "https://linear.app/x", title: "t" } },
		},
		notion: {
			nodes: {},
			steps: { "n1.1": "https://www.notion.so/Step-12345678123412341234123412345678" },
		},
	};
	const caller = (calls: string[], name: string, fails = false): ToolCaller => ({
		call: async () => {
			calls.push(name);
			if (fails) throw new Error(`${name} down`);
			return {};
		},
	});

	test.each([
		[["linear"]],
		[["notion"]],
		[["plane"]],
		[["linear", "plane"]],
		[["notion", "plane"]],
		[["linear", "notion", "plane"]],
	])("closes in exactly the configured trackers: %p", async (names) => {
		const { plane } = await track();
		const calls: string[] = [];
		const events: unknown[] = [];
		const outcome = await runSubIssueCloseout(
			{ refs: { ...both, plane }, nodeId: "n1", step: 1 },
			{
				...(names.includes("linear") ? { linear: caller(calls, "linear") } : {}),
				...(names.includes("notion") ? { notion: caller(calls, "notion") } : {}),
				...(names.includes("plane") ? { plane: mover() } : {}),
				onLedgerEvent: (event) => events.push(event),
			},
		);
		expect(outcome).toMatchObject({ status: "closed", result: { closedInOrder: names } });
		expect(calls).toEqual(names.filter((name) => name !== "plane"));
		expect(bench.plane.titlesIn("completed")).toHaveLength(names.includes("plane") ? 1 : 0);
		expect(events).toHaveLength(1);
	});

	test("a configured tracker without a login holds the closeout by name, and Plane still moves", async () => {
		const { plane } = await track();
		const outcome = await runSubIssueCloseout(
			{ refs: { ...both, plane }, nodeId: "n1", step: 1 },
			{ plane: mover(), configured: { linear: true, plane: true } },
		);
		expect(outcome.status).toBe("blocked");
		expect(outcome).toMatchObject({ reasons: ["Linear has no usable login"] });
		expect(bench.plane.titlesIn("completed")).toHaveLength(1);
	});

	test("Plane failing holds the closeout, says which trackers are done, and writes no ledger event", async () => {
		const { plane } = await track();
		bench.plane.fault = () => Response.json({ detail: "no" }, { status: 403 });
		const events: unknown[] = [];
		const calls: string[] = [];
		const outcome = await runSubIssueCloseout(
			{ refs: { ...both, plane }, nodeId: "n1", step: 1 },
			{
				linear: caller(calls, "linear"),
				plane: mover(),
				onLedgerEvent: (event) => events.push(event),
			},
		);
		expect(outcome).toMatchObject({ status: "held", pairDone: true });
		expect(JSON.stringify(outcome)).toContain("(Linear is Done)");
		expect(events).toEqual([]);

		// Once the hook recorded that, the retry writes Plane alone.
		bench.plane.fault = undefined;
		const retry = await runSubIssueCloseout(
			{ refs: { ...both, plane, moved: { "n1.1": "paired" } }, nodeId: "n1", step: 1 },
			{ linear: caller(calls, "linear"), plane: mover() },
		);
		expect(retry).toMatchObject({ status: "closed", result: { closedInOrder: ["plane"] } });
		expect(calls).toEqual(["linear"]);
	});

	test("a slow Plane does not delay the Linear write", async () => {
		const { plane } = await track();
		const calls: string[] = [];
		const { promise: held, resolve: release } = Promise.withResolvers<void>();
		const real = mover();
		const closing = runSubIssueCloseout(
			{ refs: { ...both, plane }, nodeId: "n1", step: 1 },
			{
				linear: caller(calls, "linear"),
				plane: {
					...real,
					complete: async (...args) => {
						await held;
						return await real.complete(...args);
					},
				},
			},
		);
		await Bun.sleep(0);
		expect(calls).toEqual(["linear"]);
		release();
		expect(await closing).toMatchObject({
			status: "closed",
			result: { closedInOrder: ["linear", "plane"] },
		});
	});

	test("an issue stays open while one of its steps has no row yet", async () => {
		const plane = planeOf(await track());
		expect(plane.planned).toEqual({ n1: 2, n2: 2 });
		delete plane.steps["n1.2"];
		await mover().complete(plane, "n1", 1);
		expect(bench.plane.titlesIn("completed")).toEqual([expect.stringContaining("Step 1")]);
	});

	test("a move that cannot move the issue fails as a whole, and succeeds when tried again", async () => {
		const plane = planeOf(await track());
		const issue = plane.nodes.n1?.id ?? "";
		bench.plane.fault = (request) =>
			request.method === "PATCH" && request.path.includes(issue)
				? Response.json({ detail: "no" }, { status: 403 })
				: undefined;
		await expect(mover().start(plane, "n1", 1)).rejects.toThrow("issue n1 not moved");
		await mover().start(plane, "n2", 1);
		bench.plane.fault = undefined;
		await mover().start(plane, "n1", 1);
		expect(bench.plane.titlesIn("started")).toHaveLength(4);
	});

	test("an issue stays open while another of its steps cannot be read", async () => {
		const plane = planeOf(await track());
		const gone = plane.steps["n1.2"];
		if (!gone) throw new Error("no second step");
		plane.steps["n1.2"] = { ...gone, id: "00000000-0000-4000-8000-000000000000" };
		await mover().complete(plane, "n1", 1);
		expect(bench.plane.titlesIn("completed")).toEqual([expect.stringContaining("Step 1")]);
	});

	test("a plan tracked before Plane was configured is held with the missing row named", async () => {
		const outcome = await runSubIssueCloseout(
			{ refs: both, nodeId: "n1", step: 1 },
			{ plane: mover() },
		);
		expect(JSON.stringify(outcome)).toContain("no Plane sub-issue recorded for n1.1");
	});
});

describe("the todo hook, as its own process", () => {
	const HOOK = join(import.meta.dir, "..", "..", "hooks", "pr-sync.ts");

	async function todo(
		env: Record<string, string>,
		todos: Array<[content: string, status: string]>,
	): Promise<string> {
		const child = Bun.spawn([process.execPath, HOOK], {
			cwd: bench.dir,
			env,
			stdin: new Blob([
				JSON.stringify({
					session_id: "s1",
					cwd: bench.dir,
					hook_event_name: "PostToolUse",
					tool_name: "TodoWrite",
					tool_input: { todos: todos.map(([content, status]) => ({ content, status })) },
					tool_response: {},
				}),
			]),
			stdout: "pipe",
			stderr: "pipe",
		});
		const out = await new Response(child.stdout).text();
		expect(await child.exited).toBe(0);
		return out;
	}

	test("in_progress starts the row, completed closes it, once each across processes", async () => {
		const plan = makePlan();
		const tracking = await track();
		const at = (name: string) => join(bench.dir, name);
		const env = {
			PATH: process.env.PATH ?? "",
			HOME: at("home"),
			XDG_CONFIG_HOME: at("config"),
			XDG_STATE_HOME: at("state"),
			ULTRATHINK_STATE_DIR: at("home/sessions"),
			ULTRATHINK_MCP_STORE: at("store.json"),
		};
		const config = at("config/ultrathink/config.json");
		mkdirSync(dirname(config), { recursive: true });
		writeFileSync(
			config,
			JSON.stringify({ plane: { workspace: "acme", baseUrl: bench.plane.url } }),
		);
		writeStore(env.ULTRATHINK_MCP_STORE, {
			version: 1,
			providers: { plane: { kind: "api_key", apiKey: TEST_KEY, updatedAt: 1 } },
		});
		const stateDir = env.ULTRATHINK_STATE_DIR;
		writeSession(stateDir, {
			sessionId: "s1",
			at: Date.now(),
			result: { source: "llm" } as SessionRecord["result"],
			plan,
			tracking,
		});
		const one = "n1.1 first step";
		const two = "n1.2 second step";

		expect(await todo(env, [[one, "in_progress"]])).toBe("");
		expect(bench.plane.titlesIn("started")).toHaveLength(2);
		expect(readSession(stateDir, "s1")?.tracking?.moved).toEqual({ "n1.1": "started" });
		const settled = bench.plane.requests.length;
		await todo(env, [[one, "in_progress"]]);
		expect(bench.plane.requests).toHaveLength(settled);

		// The second step goes straight from pending to completed, as when an agent ticks several at once.
		const said = await todo(env, [
			[one, "completed"],
			[two, "completed"],
		]);
		expect(said).toContain(
			`Sub-Issue n1.1 closed: Plane ${tracking.plane?.steps["n1.1"]?.identifier} Done.`,
		);
		expect(said).not.toContain(TEST_KEY);
		expect(bench.plane.titlesIn("completed")).toHaveLength(3);
		expect(readSession(stateDir, "s1")?.tracking?.moved).toEqual({
			"n1.1": "completed",
			"n1.2": "completed",
		});
	}, 60_000);
});

test("the prompt addendum names Plane and says how its rows move", async () => {
	const tracking = await track();
	const context = formatPromptContext({
		result: { source: "llm", text: "x" },
		plan: makePlan(),
		tracking,
		providers: { linear: false, notion: false, plane: true },
		statePath: "/s.json",
	} as unknown as Parameters<typeof formatPromptContext>[0]);
	expect(context).toContain(`2 Plane issues, 4 sub-issues in ${tracking.plane?.project?.url}`);
	expect(context).toContain("Plane rows move with your TodoWrite list");
	expect(context).not.toContain("Linear state");
});
