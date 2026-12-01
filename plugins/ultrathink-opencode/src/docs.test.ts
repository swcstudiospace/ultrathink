// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, test, expect } from "bun:test";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_REMOTE_URL } from "./mcp-target.ts";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, "..");
const repoRoot = join(pluginRoot, "..", "..");

// PKG-06: the setup docs are verified against a clean checkout. These tests
// read the on-disk README and example config, so a checkout where docs drift
// from the implementation fails here, not in a user's terminal.

function readDoc(name: string): string {
	return readFileSync(join(pluginRoot, name), "utf8");
}

function secretKeys(value: unknown, path: string, out: string[]): void {
	if (Array.isArray(value)) {
		value.forEach((item, i) => secretKeys(item, `${path}[${i}]`, out));
		return;
	}
	if (value !== null && typeof value === "object") {
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			if (/header|auth|token|secret|password|bearer|apikey/i.test(key)) out.push(`${path}.${key}`);
			secretKeys(item, `${path}.${key}`, out);
		}
	}
}

describe("setup docs", () => {
	test("README documents both modes with the live default URL and env names", () => {
		const readme = readDoc("README.md");
		expect(readme).toContain(DEFAULT_REMOTE_URL);
		expect(readme).toContain("ULTRATHINK_MCP_URL");
		expect(readme).toContain("ULTRATHINK_MCP_MODE");
		expect(readme).toContain("bin/ultrathink-connector");
		expect(readme).toMatch(/remote/i);
		expect(readme).toMatch(/local/i);
	});

	test("example config wires the remote default and keeps exactly one entry enabled", () => {
		const example = JSON.parse(readDoc("opencode.example.json")) as {
			mcp: Record<string, { type?: string; url?: string; command?: string[]; enabled?: boolean }>;
		};
		const entries = Object.entries(example.mcp);
		expect(entries.length).toBeGreaterThanOrEqual(2);
		expect(entries.filter(([, entry]) => entry.enabled === true)).toHaveLength(1);
		expect(example.mcp["ultrathink"]).toMatchObject({ type: "remote", url: DEFAULT_REMOTE_URL });
		const local = example.mcp["ultrathink-local"];
		expect(local?.type).toBe("local");
		expect(local?.command?.join(" ")).toContain("bin/ultrathink-connector");
	});

	test("example config carries no secret-bearing fields", () => {
		const raw = readDoc("opencode.example.json");
		expect(raw).not.toMatch(/authorization|bearer|apiKey|x-api-key|client_secret/i);
		const parsed = JSON.parse(raw) as unknown;
		const hits: string[] = [];
		secretKeys(parsed, "$", hits);
		expect(hits).toEqual([]);
	});

	test("the documented local entries exist on disk and are runnable", () => {
		const connector = join(repoRoot, "bin", "ultrathink-connector");
		expect(existsSync(connector)).toBe(true);
		expect(() => accessSync(connector, constants.X_OK)).not.toThrow();
		expect(existsSync(join(repoRoot, "services", "ultrathink", "stdio", "main.ts"))).toBe(true);
	});
});
