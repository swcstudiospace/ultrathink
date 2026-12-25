// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeStore } from "../../../src/mcp/store.ts";
import { type PlaneBench, TEST_KEY, planeBench, record } from "../../../src/plane/test.helpers.ts";
import { validateToolDefinitions } from "../mcp/definitions.ts";
import { handleMcpPayload, type McpToolHost } from "../mcp/mcp.ts";
import { PLANE_TOOL_DEFINITIONS, createPlaneToolHost } from "./tools.ts";

const BIN = join(import.meta.dir, "..", "..", "..", "bin", "ultrathink-plane");

let bench: PlaneBench;
let host: McpToolHost;
beforeEach(() => {
	bench = planeBench();
	host = createPlaneToolHost({
		resolve: () => ({ ok: true, service: bench.service, keySource: "store" }),
		cwd: bench.dir,
		repoOf: () => "o/core",
	});
});
afterEach(() => bench.close());

async function rpc(method: string, params: unknown, on = host): Promise<Record<string, unknown>> {
	const reply = await handleMcpPayload(on, { jsonrpc: "2.0", id: 1, method, params });
	return record(reply?.body);
}

async function call(name: string, args: Record<string, unknown> = {}, on = host) {
	const result = record((await rpc("tools/call", { name, arguments: args }, on)).result);
	return { isError: result.isError === true, data: record(result.structuredContent), result };
}

const PLAN = {
	key: "ut-1",
	issues: [
		{
			key: "n1",
			title: "First",
			priority: "high",
			subIssues: [
				{ key: "1", title: "Step one" },
				{ key: "2", title: "Step two" },
			],
		},
		{ key: "n2", title: "Second" },
	],
};

describe("protocol", () => {
	test("introduces itself as its own server with tools only", async () => {
		const result = record((await rpc("initialize", { protocolVersion: "2025-06-18" })).result);
		expect(record(result.serverInfo).name).toBe("ultrathink-plane");
		expect(result.capabilities).toEqual({ tools: {} });
		expect(String(result.instructions)).toContain("Plane");
		expect(record((await rpc("prompts/list", {})).result).prompts).toEqual([]);
		expect(record((await rpc("prompts/get", { name: "ultrathink" })).error).code).toBe(-32602);
		expect(
			(await rpc("tools/call", { name: "ultrathink_plan", arguments: {} })).error,
		).toBeDefined();
	});

	test("lists valid tool definitions", async () => {
		expect(validateToolDefinitions(PLANE_TOOL_DEFINITIONS)).toEqual([]);
		const { tools } = record((await rpc("tools/list", {})).result);
		expect((tools as { name: string }[]).map((tool) => tool.name)).toEqual([
			"plane_list_projects",
			"plane_ensure_project",
			"plane_upsert_issue",
			"plane_upsert_sub_issue",
			"plane_set_state",
			"plane_list_issues",
			"plane_board",
			"plane_sync_plan",
			"plane_sync_gsd_milestone",
		]);
	});

	test("bad arguments never reach Plane", async () => {
		const refused = await call("plane_upsert_issue", { key: "a", title: "A", column: "Doing" });
		expect(refused).toMatchObject({ isError: true, data: { error: "invalid_arguments" } });
		expect(bench.plane.requests).toHaveLength(0);
	});
});

describe("tools", () => {
	test("sync a plan, move its rows and read the board back", async () => {
		const synced = await call("plane_sync_plan", PLAN);
		expect(synced.data).toMatchObject({ status: "complete", counts: { created: 4 } });
		const again = await call("plane_sync_plan", PLAN);
		expect(again.data).toMatchObject({ counts: { created: 0, updated: 0, unchanged: 4 } });
		expect(bench.plane.items[0]).toMatchObject({ priority: "high" });

		expect(
			(await call("plane_set_state", { issue: "ut-1/n1", column: "started" })).data,
		).toMatchObject({ moved: true, issue: { identifier: "CORE-1", column: "started" } });
		await call("plane_set_state", { issue: "ut-1/n1/1", column: "completed" });
		const board = await call("plane_board");
		const text = (board.result.content as { text: string }[])[0]?.text ?? "";
		expect(text).toContain("## In Progress [started] 1\n- CORE-1 First (1/2)");
		expect(text).toContain("## Todo [unstarted] 1\n- CORE-2 Second");
	});

	test("an issue and a sub-issue under it, by key; repeats update", async () => {
		await call("plane_upsert_issue", { key: "bug-1", title: "Broken" });
		const sub = await call("plane_upsert_sub_issue", {
			parent: "bug-1",
			key: "bug-1-fix",
			title: "Fix it",
		});
		expect(sub.data).toMatchObject({ action: "created" });
		const renamed = await call("plane_upsert_issue", { key: "bug-1", title: "Very broken" });
		expect(renamed.data).toMatchObject({ action: "updated", issue: { title: "Very broken" } });
		const listed = await call("plane_list_issues", { parent: "bug-1" });
		expect(listed.data).toMatchObject({ total: 1, issues: [{ key: "bug-1-fix" }] });
		const missing = await call("plane_upsert_sub_issue", { parent: "nope", key: "x", title: "x" });
		expect(missing).toMatchObject({ isError: true, data: { error: "plane_usage" } });
		expect(bench.plane.items).toHaveLength(2);
	});

	test("reading never creates a project; writing creates it once", async () => {
		expect((await call("plane_board")).data).toMatchObject({ error: "plane_usage" });
		expect(bench.plane.projects).toHaveLength(0);
		await call("plane_ensure_project");
		await call("plane_ensure_project", { repo: "o/core" });
		expect((await call("plane_list_projects")).data.projects).toHaveLength(1);
		expect((await call("plane_ensure_project", { repo: "nonsense" })).isError).toBe(true);
	});

	test("a plan that repeats a key is refused before anything is written", async () => {
		const issue = { key: "n1", title: "A" };
		const refused = await call("plane_sync_plan", { key: "p", issues: [issue, issue] });
		expect(refused.data.errors).toEqual(["the plan uses the key p/n1 twice"]);
		expect(bench.plane.requests).toHaveLength(0);
	});

	test("a GSD milestone: dry run contacts nobody, then the board has its phases", async () => {
		mkdirSync(join(bench.dir, ".planning"));
		writeFileSync(
			join(bench.dir, ".planning", "ROADMAP.md"),
			"## v1.0 One\n\n- [x] **Phase 1: Done** - d\n- [ ] **Phase 2: Next** - n\n\n### Phase 2: Next\n**Requirements**: AB-01\n",
		);
		const dry = await call("plane_sync_gsd_milestone", { dryRun: true });
		expect(dry.data).toMatchObject({ milestone: "v1.0", issues: [{ column: "completed" }, {}] });
		expect(bench.plane.requests).toHaveLength(0);
		expect((await call("plane_sync_gsd_milestone")).data).toMatchObject({ status: "complete" });
		expect(bench.plane.titlesIn("completed")).toEqual(["v1.0 Phase 1: Done"]);
		expect(bench.plane.titlesIn("unstarted")).toEqual(["v1.0 Phase 2: Next", "AB-01"]);
	});

	test("a GSD root outside the server's repository is refused before anything is read or sent", async () => {
		const outside = mkdtempSync(join(tmpdir(), "ut-plane-outside-"));
		try {
			mkdirSync(join(outside, ".planning"));
			writeFileSync(join(outside, ".planning", "ROADMAP.md"), "## v1.0 X\n\n### Phase 1: Leaked\n");
			const refused = await call("plane_sync_gsd_milestone", { root: outside });
			expect(refused.data.error).toBe("plane_usage");
			expect(JSON.stringify(refused)).not.toContain("Leaked");
			expect(bench.plane.requests).toHaveLength(0);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("a repository nested inside the server's directory is not read", async () => {
		mkdirSync(join(bench.dir, "vendor", ".git"), { recursive: true });
		mkdirSync(join(bench.dir, "vendor", ".planning"));
		writeFileSync(
			join(bench.dir, "vendor", ".planning", "ROADMAP.md"),
			"## v1.0 X\n\n### Phase 1: Leaked\n",
		);
		const refused = await call("plane_sync_gsd_milestone", { root: "vendor", dryRun: true });
		expect(refused.data.error).toBe("plane_usage");
	});

	test("a bad priority on a nested row is refused before any request", async () => {
		const refused = await call("plane_sync_plan", {
			key: "ut-2",
			issues: [{ key: "a", title: "A", subIssues: [{ key: "b", title: "B", priority: "now" }] }],
		});
		expect(refused.isError).toBe(true);
		expect(bench.plane.requests).toHaveLength(0);
	});

	test("failures say what to do and never carry the key", async () => {
		bench.plane.fault = () => Response.json({ detail: `no ${TEST_KEY}` }, { status: 401 });
		const refused = await call("plane_list_projects");
		expect(refused.data.error).toBe("plane_auth");
		expect(JSON.stringify(refused)).not.toContain(TEST_KEY);
		const unset = createPlaneToolHost({
			resolve: () => ({ ok: false, reason: "no-key", detail: "store a key first" }),
			cwd: bench.dir,
		});
		expect((await call("plane_board", {}, unset)).data).toEqual({
			error: "plane_not_configured",
			errors: ["store a key first"],
		});
	});
});

describe("bin/ultrathink-plane", () => {
	let home: string;
	const run = async (args: string[], stdin = "") => {
		const proc = Bun.spawn([BIN, ...args], {
			env: {
				PATH: process.env.PATH ?? "",
				BUN: process.execPath,
				HOME: home,
				ULTRATHINK_MCP_STORE: join(home, "store.json"),
			},
			cwd: home,
			stdin: new Blob([stdin]),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		return { code: await proc.exited, stdout, stderr };
	};
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "ut-plane-bin-"));
		mkdirSync(join(home, ".config", "ultrathink"), { recursive: true });
		writeFileSync(
			join(home, ".config", "ultrathink", "config.json"),
			JSON.stringify({ plane: { workspace: "acme", baseUrl: bench.plane.url } }),
		);
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));
	const storeKey = (): void =>
		writeStore(join(home, "store.json"), {
			version: 1,
			providers: { plane: { kind: "api_key", apiKey: TEST_KEY, updatedAt: 1 } },
		});

	test("check names the missing key, then proves a stored one", async () => {
		const missing = await run(["check"]);
		expect(missing).toMatchObject({ code: 1, stdout: "" });
		expect(missing.stderr).toContain("auth set-key plane --stdin");
		storeKey();
		bench.plane.addProject({ name: "core", identifier: "CORE" });
		const ready = await run(["check"]);
		expect(ready).toMatchObject({
			code: 0,
			stdout: "plane: OK 1 projects (key from store)\n  CORE  core\n",
		});
		expect(ready.stdout + ready.stderr).not.toContain(TEST_KEY);
	}, 60_000);

	test("reads the second user config file, as the rest of ultrathink does", async () => {
		storeKey();
		writeFileSync(join(home, ".config", "ultrathink", "config.json"), "{}");
		mkdirSync(join(home, ".claude"), { recursive: true });
		writeFileSync(
			join(home, ".claude", "ultrathink.json"),
			JSON.stringify({ plane: { workspace: "acme", baseUrl: bench.plane.url } }),
		);
		expect(await run(["check"])).toMatchObject({ code: 0 });
	}, 60_000);

	test("serve speaks MCP on stdio with the user's configuration", async () => {
		storeKey();
		const lines = [
			{ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
			{ method: "notifications/initialized" },
			{ id: 2, method: "tools/list" },
			{
				id: 3,
				method: "tools/call",
				params: { name: "plane_upsert_issue", arguments: { key: "k", title: "From stdio" } },
			},
		].map((message) => JSON.stringify({ jsonrpc: "2.0", ...message }));
		const { code, stdout, stderr } = await run(["serve"], `${lines.join("\n")}\n`);
		expect(code).toBe(0);
		const replies = stdout
			.trim()
			.split("\n")
			.map((line) => record(JSON.parse(line)));
		expect(replies.map((reply) => reply.id)).toEqual([1, 2, 3]);
		// Outside any repository the row goes to the inbox project.
		expect(record(record(replies[2]?.result).structuredContent)).toMatchObject({
			action: "created",
			project: { name: "ultrathink inbox" },
		});
		expect(stdout + stderr).not.toContain(TEST_KEY);
	}, 60_000);
});
