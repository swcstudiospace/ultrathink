// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSession } from "../claude/state.ts";
import { UPLIFT } from "../test.helpers.ts";
import { createTracking, type ToolCaller } from "../track/create.ts";
import { isCorrelationId } from "../workflow/correlation.ts";
import type { ModelResolution, SelectedEngine } from "./engine.ts";
import { recordGsdPhase } from "./omp-phase.ts";
import { isolatedPlanEnv, quietConfig } from "./omp-test.helpers.ts";
import { planPrompt } from "./plan.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function stubComplete(_system: string, user: string): Promise<string> {
	if (user.includes("<user_request>")) return UPLIFT("add a widget");
	if (user.startsWith("<spec>")) return JSON.stringify({ questions: [] });
	if (user.includes("<candidates>"))
		return "<selection><selected>1</selected><reason>fake</reason></selection>";
	if (user.includes("current_node")) {
		const id = user.match(/current_node id="([^"]+)"/)?.[1] ?? "n?";
		const steps = Array.from({ length: 5 }, (_, i) => `${i + 1}. ${id} step ${i + 1}`).join(" ");
		return `<node><rationale>${steps}</rationale><conclusion>c ${id}</conclusion></node>`;
	}
	return JSON.stringify({
		goal: "Ship it",
		nodes: Array.from({ length: 6 }, (_, i) => ({
			id: `n${i + 1}`,
			title: `T${i + 1}`,
			kind: i === 0 ? "understand" : i === 5 ? "synthesize" : "generate",
			question: `Q${i + 1}`,
			depends_on: i === 0 ? [] : [`n${i}`],
		})),
	});
}

const RESOLUTION: ModelResolution = {
	version: "1.0.0",
	state: "override",
	host: "claude-code",
	transport: "claude-cli",
	source: "engine-model",
	reason: "explicit-model",
	engineSelection: { engine: "auto", source: "config", nativeOptOut: false },
	modelId: "stub",
	modelKnown: true,
	label: "claude:stub [override]",
};

interface Call {
	name: string;
	args: Record<string, unknown>;
}

function fakeLinear(): ToolCaller & { calls: Call[] } {
	const calls: Call[] = [];
	let counter = 0;
	return {
		calls,
		async call(name, args) {
			calls.push({ name, args });
			if (name === "list_issues") return { issues: [] };
			counter++;
			const identifier = `ENG-${counter}`;
			return {
				issue: {
					id: `uuid-${counter}`,
					identifier,
					url: `https://linear.app/org/issue/${identifier}/slug`,
				},
			};
		},
	};
}

function fakeNotion(): ToolCaller & { calls: Call[] } {
	const calls: Call[] = [];
	let counter = 0;
	return {
		calls,
		async call(name, args) {
			calls.push({ name, args });
			if (name === "notion-query-data-sources") return { results: [] };
			if (name === "notion-fetch") {
				const props = Object.fromEntries(
					[
						"Item",
						"Level",
						"Graph ID",
						"Parent Item",
						"Linear URL",
						"Issue ID",
						"Step",
						"Thought",
					].map((p) => [p, { type: "text" }]),
				);
				return `<data-source>${JSON.stringify({ schema: props })}</data-source>`;
			}
			const pages = args.pages as unknown[];
			return { pages: pages.map(() => ({ url: `https://www.notion.so/page-${++counter}` })) };
		},
	};
}

describe("correlation id wiring (SPE-42723)", () => {
	test("one id minted at uplift reaches the tracker footer/tag and the phase-loop record, and a second prompt reuses it", async () => {
		const root = mkdtempSync(join(tmpdir(), "ut-corr-"));
		roots.push(root);
		const stateDir = join(root, "state");
		const env = isolatedPlanEnv(root);
		const config = quietConfig((c) => {
			c.track.enabled = true;
			c.linear.team = "Team";
			c.notion.dataSourceUrl = "collection://3f2a9c1e-7b4d-4e8f-9a6b-1c2d3e4f5a6b";
		});
		const factoryIds: Array<string | undefined> = [];
		const linear = fakeLinear();
		const notion = fakeNotion();

		const options = {
			config,
			control: {},
			stateDir,
			selectEngine: async (): Promise<SelectedEngine> => ({
				label: "stub",
				complete: stubComplete,
				error: () => undefined,
				resolution: RESOLUTION,
			}),
			createTracker: (
				_config: unknown,
				deps?: { log?: (message: string) => void; correlationId?: string },
			) => {
				factoryIds.push(deps?.correlationId);
				const correlationId = deps?.correlationId;
				return async (input: {
					plan: Parameters<typeof createTracking>[0];
					graph?: Parameters<typeof createTracking>[1];
					existing?: Parameters<typeof createTracking>[2];
				}) =>
					createTracking(input.plan, input.graph, input.existing, {
						linear,
						notion,
						linearTeam: "Team",
						notionDataSource: "ds-uuid",
						concurrency: 3,
						budgetMs: 5_000,
						now: () => 1,
						sleep: async () => undefined,
						random: () => 0,
						...(correlationId ? { correlationId } : {}),
					});
			},
		};

		const first = await planPrompt(
			{ host: "omp", session_id: "corr-session", prompt: "add a widget", cwd: root },
			env,
			options,
		);
		expect(first.skipped).toBeUndefined();
		const id = first.correlationId;
		expect(isCorrelationId(id)).toBe(true);
		expect(factoryIds).toEqual([id]);

		// Tracker footer (Linear) and tag (Notion) carry the same id.
		const nodeIssue = linear.calls.find((call) => call.args.title === "[n1] T1");
		expect(String(nodeIssue?.args.description)).toEndWith(`· corr ${id}`);
		const notionPages = notion.calls
			.filter((call) => call.name === "notion-create-pages")
			.flatMap((call) => call.args.pages as Array<{ properties: Record<string, unknown> }>);
		const notionNode = notionPages.find(
			(page) =>
				page.properties.Level === "Issue" && String(page.properties.Item).startsWith("[n1]"),
		);
		expect(String(notionNode?.properties.Thought)).toEndWith(` corr:${id}`);

		// The session record carries the id, so the next prompt can reuse it.
		expect(readSession(stateDir, "corr-session")?.correlationId).toBe(id);

		// The host drives the phase loop with the settled plan: the loop record is stamped with the same id.
		const report = recordGsdPhase({
			stateDir,
			cwd: root,
			sessionId: "corr-session",
			prompt: "/gsd-discuss-phase 1",
			plan: first,
			now: "2026-12-02T00:00:00.000Z",
		});
		expect(report?.kind).toBe("none");
		const loopPath = join(
			stateDir,
			"phase-loop",
			`${Buffer.from("corr-session", "utf8").toString("hex")}.json`,
		);
		const loop = JSON.parse(readFileSync(loopPath, "utf8")) as { correlationId?: string };
		expect(loop.correlationId).toBe(id);

		// A second prompt in the same session reuses the id: no remint.
		const second = await planPrompt(
			{ host: "omp", session_id: "corr-session", prompt: "add another widget", cwd: root },
			env,
			options,
		);
		expect(second.skipped).toBeUndefined();
		expect(second.correlationId).toBe(id);
		expect(factoryIds).toEqual([id, id]);
		expect(readSession(stateDir, "corr-session")?.correlationId).toBe(id);
	});
});
