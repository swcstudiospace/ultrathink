// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseInitArgs, runInit, type InitArgs } from "./cli.ts";

function baseArgs(): InitArgs {
	return {
		help: false,
		skipNotion: false,
		skipLinear: false,
		skipReviewer: false,
		skipMcp: false,
		mcpLocal: false,
		nonInteractive: true,
	};
}

describe("parseInitArgs", () => {
	test("accepts every skip flag", () => {
		const parsed = parseInitArgs([
			"--skip-notion",
			"--skip-linear",
			"--skip-reviewer",
			"--skip-mcp",
		]);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(parsed.args.skipNotion).toBe(true);
			expect(parsed.args.skipMcp).toBe(true);
		}
	});

	test("accepts values and yes", () => {
		const parsed = parseInitArgs([
			"--notion-parent",
			"parent-page",
			"--prefix",
			"SPE",
			"--reviewer",
			"muse",
			"--mcp-url",
			"https://example.com/mcp",
			"--attempts",
			"3",
			"--yes",
		]);
		expect(parsed).toEqual({
			ok: true,
			args: {
				help: false,
				skipNotion: false,
				skipLinear: false,
				skipReviewer: false,
				skipMcp: false,
				notionParent: "parent-page",
				prefix: "SPE",
				reviewer: "muse",
				mcpLocal: false,
				mcpUrl: "https://example.com/mcp",
				nonInteractive: true,
				attempts: 3,
			},
		});
	});

	test("refuses unknown flags, missing values, bad attempts, and conflicting endpoints", () => {
		expect(parseInitArgs(["--frobnicate"]).ok).toBe(false);
		expect(parseInitArgs(["--mcp-url"]).ok).toBe(false);
		expect(parseInitArgs(["--mcp-url", "--yes"]).ok).toBe(false);
		const badAttempts = parseInitArgs(["--attempts", "abc"]);
		expect(badAttempts.ok).toBe(false);
		if (!badAttempts.ok) expect(badAttempts.error).toContain("reason: invalid-attempts");
		const conflict = parseInitArgs(["--mcp-local", "--mcp-url", "https://example.com/mcp"]);
		expect(conflict.ok).toBe(false);
		if (!conflict.ok) expect(conflict.error).toContain("reason: conflicting-endpoint");
	});
});

describe("runInit", () => {
	let dir: string;
	let configPath: string;
	let logged: string[];
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ut-cli-init-"));
		configPath = join(dir, "config.json");
		logged = [];
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("all skip flags configure nothing and print the summary", async () => {
		const args: InitArgs = {
			...baseArgs(),
			skipNotion: true,
			skipLinear: true,
			skipReviewer: true,
			skipMcp: true,
		};
		const result = await runInit(args, { configPath, log: (line) => logged.push(line) });
		expect(result.code).toBe(0);
		expect(result.surfaces.notion.status).toBe("skipped");
		expect(result.surfaces.linear.status).toBe("skipped");
		expect(result.surfaces.reviewer.status).toBe("skipped");
		expect(result.surfaces.mcp.status).toBe("skipped");
		expect(result.lines.some((line) => line.startsWith("init summary"))).toBe(true);
		expect(result.lines.some((line) => line.includes("notion: skipped"))).toBe(true);
		expect(existsSync(configPath)).toBe(false);
	});

	test("non-interactive run configures all four surfaces; re-run changes nothing", async () => {
		const okFetch = (async () => ({ ok: true, status: 200 })) as unknown as typeof fetch;
		const args: InitArgs = {
			...baseArgs(),
			notionParent: "parent-page",
			prefix: "SPE",
			reviewer: "muse",
			mcpUrl: "https://example.com/mcp",
		};
		const seams = {
			configPath,
			log: (line: string) => logged.push(line),
			fetch: okFetch,
			sleep: async (): Promise<void> => undefined,
			createNotionDatabase: async () => ({ dataSourceUrl: "collection://new-id" }),
		};
		const first = await runInit(args, seams);
		expect(first.code).toBe(0);
		expect(first.surfaces.notion).toEqual({ status: "configured", detail: "collection://new-id" });
		expect(first.surfaces.linear).toEqual({ status: "configured", detail: "SPE" });
		expect(first.surfaces.reviewer).toEqual({ status: "configured", detail: "ship.reviewer=muse" });
		expect(first.surfaces.mcp.status).toBe("configured");
		expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
			notion: { dataSourceUrl: "collection://new-id" },
			linear: { issuePrefix: "SPE" },
			ship: { reviewer: "muse" },
			mcp: { endpoint: { kind: "url", url: "https://example.com/mcp" } },
		});
		const before = readFileSync(configPath, "utf8");
		const second = await runInit(args, { ...seams, log: (line: string) => logged.push(line) });
		expect(second.code).toBe(0);
		expect(second.surfaces.notion.status).toBe("unchanged");
		expect(second.surfaces.linear.status).toBe("unchanged");
		expect(second.surfaces.reviewer.status).toBe("unchanged");
		expect(second.surfaces.mcp.status).toBe("unchanged");
		expect(readFileSync(configPath, "utf8")).toBe(before);
	});

	test("invalid prefix is refused with its named reason", async () => {
		const args: InitArgs = {
			...baseArgs(),
			skipNotion: true,
			skipReviewer: true,
			skipMcp: true,
			prefix: "x!",
		};
		const result = await runInit(args, { configPath, log: (line) => logged.push(line) });
		expect(result.code).toBe(1);
		expect(result.surfaces.linear).toEqual({
			status: "failed",
			detail: "invalid Linear prefix (reason: invalid-characters)",
		});
	});

	test("unreachable MCP url fails non-interactive runs with its named reason", async () => {
		const refused = (async () => {
			throw new Error("connect ECONNREFUSED");
		}) as unknown as typeof fetch;
		const args: InitArgs = {
			...baseArgs(),
			skipNotion: true,
			skipLinear: true,
			skipReviewer: true,
			mcpUrl: "https://example.com/mcp",
			attempts: 2,
		};
		const result = await runInit(args, {
			configPath,
			log: (line) => logged.push(line),
			fetch: refused,
			sleep: async (): Promise<void> => undefined,
		});
		expect(result.code).toBe(1);
		expect(result.surfaces.mcp.status).toBe("failed");
		expect(result.surfaces.mcp.detail).toContain("reason: unreachable");
	});

	test("interactive retry recovers a flaky endpoint", async () => {
		let calls = 0;
		const flaky = (async () => {
			calls += 1;
			if (calls === 1) throw new Error("connect ECONNREFUSED");
			return { ok: true, status: 200 };
		}) as unknown as typeof fetch;
		const args: InitArgs = {
			...baseArgs(),
			nonInteractive: false,
			skipNotion: true,
			skipLinear: true,
			skipReviewer: true,
			mcpUrl: "https://example.com/mcp",
			attempts: 1,
		};
		const answers = ["r"];
		const result = await runInit(args, {
			configPath,
			log: (line) => logged.push(line),
			fetch: flaky,
			sleep: async (): Promise<void> => undefined,
			isTTY: true,
			prompt: async () => answers.shift() ?? "s",
		});
		expect(result.code).toBe(0);
		expect(result.surfaces.mcp.status).toBe("configured");
		expect(calls).toBe(2);
	});

	test("a secret-shaped parent page is used for the create but never persisted", async () => {
		const sentinel = "ntn_test_sentinel_only_for_init_test_abc123";
		const seen: string[] = [];
		const okFetch = (async () => ({ ok: true, status: 200 })) as unknown as typeof fetch;
		const args: InitArgs = {
			...baseArgs(),
			notionParent: `https://www.notion.so/Test-page?token=${sentinel}`,
			prefix: "SPE",
			reviewer: "skip",
			mcpLocal: true,
		};
		const result = await runInit(args, {
			configPath,
			log: (line) => logged.push(line),
			fetch: okFetch,
			sleep: async (): Promise<void> => undefined,
			createNotionDatabase: async (parent) => {
				seen.push(parent);
				return { dataSourceUrl: "collection://new-id" };
			},
		});
		expect(result.code).toBe(0);
		expect(seen).toHaveLength(1);
		const text = readFileSync(configPath, "utf8");
		expect(text).not.toContain(sentinel);
		expect(JSON.parse(text).notion).toEqual({ dataSourceUrl: "collection://new-id" });
	});
});
