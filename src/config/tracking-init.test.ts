// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLinearPrefixFile, validateLinearPrefix, writeLinearPrefixFile } from "./tracking.ts";

describe("validateLinearPrefix", () => {
	test("accepts SPE and normalizes case and whitespace", () => {
		expect(validateLinearPrefix("SPE")).toEqual({ ok: true, prefix: "SPE" });
		expect(validateLinearPrefix("  spe ")).toEqual({ ok: true, prefix: "SPE" });
	});

	test("refuses with named reasons", () => {
		expect(validateLinearPrefix("")).toEqual({ ok: false, reason: "empty" });
		expect(validateLinearPrefix("A")).toEqual({ ok: false, reason: "too-short" });
		expect(validateLinearPrefix("ABCDEFGHI")).toEqual({ ok: false, reason: "too-long" });
		expect(validateLinearPrefix("1AB")).toEqual({ ok: false, reason: "must-start-with-letter" });
		expect(validateLinearPrefix("SP-E")).toEqual({ ok: false, reason: "invalid-characters" });
		expect(validateLinearPrefix("S P")).toEqual({ ok: false, reason: "invalid-characters" });
	});
});

describe("linear prefix config file", () => {
	let dir: string;
	let path: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ut-tracking-init-"));
		path = join(dir, "config.json");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("writes and reads back the prefix", () => {
		expect(writeLinearPrefixFile(path, "spe")).toEqual({ path, unchanged: false });
		expect(readLinearPrefixFile(path)).toBe("SPE");
	});

	test("re-run with the same prefix writes nothing", () => {
		writeLinearPrefixFile(path, "SPE");
		const before = readFileSync(path, "utf8");
		expect(writeLinearPrefixFile(path, "spe")).toEqual({ path, unchanged: true });
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	test("keeps every other key", () => {
		writeFileSync(path, `${JSON.stringify({ notion: { dataSourceUrl: "collection://x" } })}\n`);
		writeLinearPrefixFile(path, "SPE");
		expect(readLinearPrefixFile(path)).toBe("SPE");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			notion: { dataSourceUrl: "collection://x" },
			linear: { issuePrefix: "SPE" },
		});
	});

	test("refused input names its reason and never lands in the config", () => {
		const evil = "SPE_1";
		expect(() => writeLinearPrefixFile(path, evil)).toThrow("reason: invalid-characters");
		expect(existsSync(path)).toBe(false);
	});

	test("non-object file is refused with a named reason", () => {
		writeFileSync(path, "[]\n");
		expect(() => writeLinearPrefixFile(path, "SPE")).toThrow("reason: invalid-json");
	});

	test("written config carries only the prefix, no secret-shaped bytes", () => {
		writeLinearPrefixFile(path, "SPE");
		const text = readFileSync(path, "utf8");
		expect(text).not.toContain("lin_api_");
		expect(text).not.toContain("sk-ant-");
		expect(JSON.parse(text)).toEqual({ linear: { issuePrefix: "SPE" } });
	});
});
