// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	COMMAND_TEMPLATE_PREFIXES,
	buildAppend,
	buildClientInstruction,
	buildPlanAppend,
	dedupeKey,
	handlePromptHook,
	hasUltrathinkStamp,
	isCommandTemplateText,
	parseResultText,
	parseStartResult,
	shouldSkip,
	type PromptHookEvent,
} from "./uplift-hook.ts";

const here = dirname(fileURLToPath(import.meta.url));

function fakeStorage(initial?: Map<string, unknown>) {
	const map = initial ?? new Map<string, unknown>();
	return {
		map,
		async get(key: string) {
			return map.get(key);
		},
		async set(key: string, value: unknown) {
			map.set(key, value);
		},
	};
}

function fakeCaller(handler: (tool: string, args: Record<string, unknown>) => Promise<string>) {
	const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
	return {
		calls,
		async call(tool: string, args: Record<string, unknown>) {
			calls.push({ tool, args });
			return handler(tool, args);
		},
	};
}

function event(text: string, extra?: Partial<PromptHookEvent>): PromptHookEvent {
	return { messageID: "msg-1", prompt: { text }, ...extra };
}

describe("shouldSkip", () => {
	test("skips when metadata already stamped, whatever the status", () => {
		expect(shouldSkip({ text: "plan this", metadata: { ultrathink: { sessionId: "s1", status: "planned" } } })).toBe(true);
		expect(shouldSkip({ text: "plan this", metadata: { ultrathink: { status: "failed" } } })).toBe(true);
		expect(hasUltrathinkStamp({ ultrathink: { sessionId: "s1", status: "planned" } })).toBe(true);
		expect(hasUltrathinkStamp({ ultrathink: "planned" })).toBe(false);
		expect(hasUltrathinkStamp({})).toBe(false);
		expect(hasUltrathinkStamp(undefined)).toBe(false);
	});

	test("does not skip an unstamped user prompt", () => {
		expect(shouldSkip({ text: "build a thing" })).toBe(false);
		expect(shouldSkip({ text: "build a thing", metadata: { other: 1 } })).toBe(false);
	});

	test("skips empty and whitespace-only prompts", () => {
		expect(shouldSkip({ text: "" })).toBe(true);
		expect(shouldSkip({ text: "  \n " })).toBe(true);
	});

	test("skips every rendered command template", () => {
		const rendered = [
			"Plan the following request with the ultrathink tools. fix the bug",
			"Using the ultrathink tools, show the newest planned session's diagram, tree, or node 3. If nothing is planned yet, say so in one line.",
			"Using the ultrathink tools, show the newest planned session with its diagram and status.",
			"Using the ultrathink tools, report the planning mode, ceilings, and recent sessions.",
			"Answer the following message directly without planning: hello",
		];
		for (const text of rendered) {
			expect(isCommandTemplateText(text)).toBe(true);
			expect(shouldSkip({ text })).toBe(true);
		}
	});

	test("template prefixes cover every COMMANDS template in server.ts", () => {
		const source = readFileSync(join(here, "server.ts"), "utf8");
		const bodies = [...source.matchAll(/template:\s*(?:\(args\)\s*=>\s*`([^`]+)`|\(\)\s*=>\s*"([^"]+)")/g)]
			.map((m) => (m[1] ?? m[2] ?? "").replace("${args}", "some args"));
		expect(bodies.length).toBe(6);
		for (const body of bodies) {
			expect(COMMAND_TEMPLATE_PREFIXES.some((prefix) => body.startsWith(prefix))).toBe(true);
		}
	});
});

describe("append shape", () => {
	test("plan append is a pure suffix: the original text is an untouched prefix", () => {
		const original = "ship @file.ts please";
		const appended = original + buildPlanAppend("sess-9", "PLAN BODY");
		expect(appended.startsWith(original)).toBe(true);
		expect(appended.slice(original.length)).toContain("PLAN BODY");
		expect(appended.slice(original.length)).toContain("sess-9");
		expect(buildPlanAppend("sess-9", "PLAN BODY").startsWith("\n")).toBe(true);
	});

	test("client instruction carries the sessionId and the SKILL.md loop tools", () => {
		const suffix = buildClientInstruction("sess-7");
		expect(suffix).toContain("sess-7");
		expect(suffix).toContain("ultrathink_pending");
		expect(suffix).toContain("ultrathink_show");
		expect(suffix).toContain("ultrathink_answer");
		expect(suffix).toContain("ultrathink_result");
		expect(suffix).toContain("SKILL.md");
		expect(suffix).toContain("Do not call ultrathink_plan");
	});

	test("buildAppend dispatches on mode", () => {
		expect(buildAppend({ mode: "server", sessionId: "s", planText: "P" })).toBe(buildPlanAppend("s", "P"));
		expect(buildAppend({ mode: "client", sessionId: "s" })).toBe(buildClientInstruction("s"));
	});
});

describe("result parsing", () => {
	test("parseStartResult reads sessionId and status from JSON text", () => {
		expect(parseStartResult('{"sessionId":"abc","status":"needs-model"}')).toEqual({ sessionId: "abc", status: "needs-model" });
		expect(parseStartResult("not json")).toBeUndefined();
		expect(parseStartResult('{"status":"planned"}')).toBeUndefined();
	});

	test("parseResultText treats unrecognized text as the plan and status lines as running", () => {
		expect(parseResultText("## Plan\nsteps")).toEqual({ status: "planned", planText: "## Plan\nsteps" });
		expect(parseResultText("The plan is still being prepared. Call ultrathink_result again with the same sessionId; no other work is needed meanwhile.").status).toBe("running");
		expect(parseResultText("Planning failed (engine_error). Tell the user.").status).toBe("failed");
	});
});

describe("handlePromptHook server planning", () => {
	test("uplift then poll until planned: appends plan, stamps metadata, records dedupe", async () => {
		const storage = fakeStorage();
		let polls = 0;
		const caller = fakeCaller(async (tool) => {
			if (tool === "ultrathink_uplift") return JSON.stringify({ sessionId: "s1", status: "running" });
			if (tool === "ultrathink_result") {
				polls++;
				return polls < 2
					? "The plan is still being prepared. Call ultrathink_result again with the same sessionId; no other work is needed meanwhile."
					: "WAVE TREE PLAN";
			}
			throw new Error(`unexpected tool ${tool}`);
		});
		const ev = event("build the thing");
		const outcome = await handlePromptHook(ev, { caller, storage, hasUplift: true });
		expect(outcome).toEqual({ action: "planned", sessionId: "s1" });
		expect(ev.prompt.text.startsWith("build the thing")).toBe(true);
		expect(ev.prompt.text).toContain("WAVE TREE PLAN");
		expect(ev.metadata).toEqual({ ultrathink: { sessionId: "s1", status: "planned" } });
		expect(storage.map.get(dedupeKey("msg-1"))).toEqual({ sessionId: "s1", status: "planned" });
		expect(caller.calls[0]).toEqual({ tool: "ultrathink_uplift", args: { prompt: "build the thing" } });
	});

	test("bounded polling gives up as failed and leaves the text untouched", async () => {
		const storage = fakeStorage();
		const caller = fakeCaller(async (tool) =>
			tool === "ultrathink_uplift"
				? JSON.stringify({ sessionId: "s2", status: "running" })
				: "The plan is still being prepared. Call ultrathink_result again with the same sessionId; no other work is needed meanwhile.",
		);
		const ev = event("slow plan");
		const outcome = await handlePromptHook(ev, { caller, storage, hasUplift: true, maxResultPolls: 3 });
		expect(outcome).toEqual({ action: "failed", sessionId: "s2", status: "failed" });
		expect(ev.prompt.text).toBe("slow plan");
		expect(ev.metadata).toEqual({ ultrathink: { sessionId: "s2", status: "failed" } });
		expect(caller.calls.filter((c) => c.tool === "ultrathink_result").length).toBe(3);
	});
});

describe("handlePromptHook client-driven planning", () => {
	test("no uplift tool: starts ultrathink_plan and appends the loop instruction", async () => {
		const storage = fakeStorage();
		const caller = fakeCaller(async (tool) => {
			expect(tool).toBe("ultrathink_plan");
			return JSON.stringify({ sessionId: "c1", status: "needs-model" });
		});
		const ev = event("design the api");
		const outcome = await handlePromptHook(ev, { caller, storage, hasUplift: false });
		expect(outcome).toEqual({ action: "client-started", sessionId: "c1" });
		expect(ev.prompt.text.startsWith("design the api")).toBe(true);
		expect(ev.prompt.text).toContain("c1");
		expect(ev.prompt.text).toContain("ultrathink_pending");
		expect(ev.metadata).toEqual({ ultrathink: { sessionId: "c1", status: "needs-model" } });
	});
});

describe("handlePromptHook dedupe and fail-open", () => {
	test("a second delivery of the same messageID makes no MCP call", async () => {
		const storage = fakeStorage();
		const caller = fakeCaller(async () => JSON.stringify({ sessionId: "c1", status: "needs-model" }));
		const deps = { caller, storage, hasUplift: false };
		const first = await handlePromptHook(event("once"), deps);
		expect(first.action).toBe("client-started");
		const second = event("once");
		const outcome = await handlePromptHook(second, deps);
		expect(outcome).toEqual({ action: "skipped", reason: "duplicate" });
		expect(second.prompt.text).toBe("once");
		expect(caller.calls.length).toBe(1);
	});

	test("pre-stamped and template prompts never reach the MCP caller", async () => {
		const storage = fakeStorage();
		const caller = fakeCaller(async () => {
			throw new Error("must not be called");
		});
		const stamped = await handlePromptHook(
			event("again", { metadata: { ultrathink: { sessionId: "s", status: "planned" } } }),
			{ caller, storage, hasUplift: true },
		);
		expect(stamped).toEqual({ action: "skipped", reason: "stamped" });
		const templated = await handlePromptHook(
			event("Answer the following message directly without planning: hi", { messageID: "msg-2" }),
			{ caller, storage, hasUplift: true },
		);
		expect(templated).toEqual({ action: "skipped", reason: "template" });
		expect(caller.calls.length).toBe(0);
	});

	test("MCP failure fails open: text untouched, metadata stamped failed, dedupe recorded", async () => {
		const storage = fakeStorage();
		const caller = fakeCaller(async () => {
			throw new Error("MCP tools/call failed (-32000): down");
		});
		const ev = event("keep me verbatim");
		const outcome = await handlePromptHook(ev, { caller, storage, hasUplift: true });
		expect(outcome).toEqual({ action: "failed", status: "failed" });
		expect(ev.prompt.text).toBe("keep me verbatim");
		expect(ev.metadata).toEqual({ ultrathink: { status: "failed" } });
		expect(storage.map.get(dedupeKey("msg-1"))).toEqual({ status: "failed" });
	});

	test("an unparseable start result fails open the same way", async () => {
		const storage = fakeStorage();
		const caller = fakeCaller(async () => "garbage, no session");
		const ev = event("keep me too");
		const outcome = await handlePromptHook(ev, { caller, storage, hasUplift: false });
		expect(outcome.action).toBe("failed");
		expect(ev.prompt.text).toBe("keep me too");
		expect(ev.metadata).toEqual({ ultrathink: { status: "failed" } });
	});
});
