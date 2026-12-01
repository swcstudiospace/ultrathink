// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, test, expect } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const commandsDir = join(here, "..", "commands");
const serverPath = join(here, "server.ts");
const skillPath = join(here, "..", "skills", "ultrathink-opencode", "SKILL.md");

const EXPECTED_COMMANDS = [
	"ultrathink",
	"ultrathink-last",
	"ultrathink-plan",
	"ultrathink-quick",
	"ultrathink-status",
	"ultrathink-think",
].sort();

// The MCP contract the plugin mirrors verbatim: SKILL.md documents these as
// the native tools, so every ultrathink_* name it mentions must be one of them.
const EXPECTED_TOOLS: Record<string, true> = {
	ultrathink_uplift: true,
	ultrathink_cancel: true,
	ultrathink_plan: true,
	ultrathink_pending: true,
	ultrathink_show: true,
	ultrathink_answer: true,
	ultrathink_result: true,
	ultrathink_graph: true,
	ultrathink_sessions: true,
	ultrathink_status: true,
	ultrathink_command: true,
};

const ALWAYS_REGISTERED = [
	"ultrathink_plan",
	"ultrathink_pending",
	"ultrathink_show",
	"ultrathink_answer",
	"ultrathink_result",
	"ultrathink_graph",
	"ultrathink_sessions",
	"ultrathink_status",
	"ultrathink_command",
];

function readFrontmatter(content: string): string {
	const lines = content.split("\n");
	if (lines[0]?.trim() !== "---") throw new Error("missing opening frontmatter fence");
	const end = lines.findIndex((line, idx) => idx > 0 && line.trim() === "---");
	if (end < 1) throw new Error("missing closing frontmatter fence");
	return lines.slice(1, end).join("\n");
}

describe("commands presence", () => {
	test("all six command files exist", () => {
		const files = readdirSync(commandsDir)
			.filter((f) => f.endsWith(".md"))
			.sort();
		const expectedFiles = EXPECTED_COMMANDS.map((n) => `${n}.md`).sort();
		expect(files).toEqual(expectedFiles);
	});

	test("every command file carries a description frontmatter", () => {
		for (const name of EXPECTED_COMMANDS) {
			const content = readFileSync(join(commandsDir, `${name}.md`), "utf8");
			const frontmatter = readFrontmatter(content);
			const match = frontmatter.match(/^description:\s*(.+)$/m);
			expect(match?.[1]?.trim().length).toBeGreaterThan(0);
		}
	});

	test("command file names equal the server COMMANDS array", () => {
		const source = readFileSync(serverPath, "utf8");
		const blockStart = source.indexOf("const COMMANDS");
		expect(blockStart).toBeGreaterThanOrEqual(0);
		const blockEnd = source.indexOf("];", blockStart);
		expect(blockEnd).toBeGreaterThan(blockStart);
		const block = source.slice(blockStart, blockEnd);
		const names = [...block.matchAll(/name:\s*"([^"]+)"/g)].map((m) => m[1] as string).sort();
		expect(names).toEqual(EXPECTED_COMMANDS);
		const files = readdirSync(commandsDir)
			.filter((f) => f.endsWith(".md"))
			.map((f) => f.replace(/\.md$/, ""))
			.sort();
		expect(files).toEqual(names);
	});
});

describe("SKILL.md", () => {
	test("skill file exists with name and description frontmatter", () => {
		expect(existsSync(skillPath)).toBe(true);
		const content = readFileSync(skillPath, "utf8");
		expect(content.length).toBeGreaterThan(0);
		const frontmatter = readFrontmatter(content);
		expect(frontmatter).toMatch(/^name:\s*\S/m);
		expect(frontmatter).toMatch(/^description:\s*\S/m);
	});

	test("every referenced ultrathink tool matches a registered plugin tool", () => {
		const content = readFileSync(skillPath, "utf8");
		const refs = [...new Set(content.match(/ultrathink_[a-z]+/g) ?? [])].sort();
		expect(refs.length).toBeGreaterThan(0);
		for (const ref of refs) {
			expect(ref in EXPECTED_TOOLS).toBe(true);
		}
		for (const tool of ALWAYS_REGISTERED) {
			expect(refs).toContain(tool);
		}
	});

	test("server registers MCP tools verbatim by advertised name", () => {
		const source = readFileSync(serverPath, "utf8");
		// The native tools mirror the MCP server's own names: no prefixing,
		// no renaming, straight from the tools/list definition.
		expect(source).toMatch(/name:\s*toolName/);
		expect(source).toMatch(/for\s*\(\s*const\s+def\s+of\s+defs/);
	});
});

describe("always-on prompt hook", () => {
	test("server registers a prompt hook backed by the pure hook module", () => {
		const source = readFileSync(serverPath, "utf8");
		expect(source).toMatch(/ctx\.session\.hook\("prompt"/);
		expect(source).toMatch(/handlePromptHook\(hookEvent/);
		expect(source).toMatch(/from "\.\/uplift-hook\.js"/);
	});

	test("uplift-hook module has no SDK imports", () => {
		const source = readFileSync(join(here, "uplift-hook.ts"), "utf8");
		expect(source).not.toMatch(/@opencode\/plugin/);
		expect(source).not.toMatch(/from\s+["']\.\/server/);
	});
});
