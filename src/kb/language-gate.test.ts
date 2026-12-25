// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	countCjk,
	evaluateGate,
	proseOf,
	quarantinePages,
	scanPage,
	scanStore,
} from "./language-gate.ts";

const CHINESE_PROSE = "# 仓库概述\n\n这个模块负责处理所有的同步任务，并保证数据的一致性。\n";
const ENGLISH_PAGE =
	"# Repository Overview\n\nThis module handles every sync task and keeps the data consistent.\n";
const QUOTED_ONLY =
	"# Overview\n\nThe generator is named `仓库生成器` in its own banner.\n\n```text\n仓库目录生成\n```\n";

function fixtureStore(): string {
	const root = mkdtempSync(join(tmpdir(), "kb-language-gate-"));
	mkdirSync(join(root, "proj-a"), { recursive: true });
	mkdirSync(join(root, "proj-b"), { recursive: true });
	writeFileSync(join(root, "proj-a", "overview.md"), ENGLISH_PAGE);
	writeFileSync(join(root, "proj-b", "overview.md"), CHINESE_PROSE);
	writeFileSync(join(root, "proj-b", "quoted.md"), QUOTED_ONLY);
	return root;
}

describe("countCjk", () => {
	test("counts Han characters and ignores English prose", () => {
		expect(countCjk("同步任务")).toBe(4);
		expect(countCjk(ENGLISH_PAGE)).toBe(0);
	});
});

describe("proseOf", () => {
	test("strips fenced blocks and inline code, keeps prose", () => {
		const prose = proseOf(QUOTED_ONLY);
		expect(countCjk(prose)).toBe(0);
		expect(prose).toContain("The generator is named");
	});
});

describe("scanPage", () => {
	test("a deliberately Chinese page fails on prose CJK", () => {
		const scan = scanPage(CHINESE_PROSE, "proj-b/overview.md");
		expect(scan.cjkProse).toBeGreaterThan(0);
		expect(scan.project).toBe("proj-b");
	});

	test("CJK inside quoted spans is exempt, not prose", () => {
		const scan = scanPage(QUOTED_ONLY, "proj-b/quoted.md");
		expect(scan.cjkProse).toBe(0);
		expect(scan.cjkQuoted).toBeGreaterThan(0);
	});
});

describe("the gate over a store", () => {
	test("withholds the Chinese page and then passes", () => {
		const root = fixtureStore();
		try {
			const first = evaluateGate(scanStore(root));
			expect(first.pass).toBe(false);
			expect(first.failing.map((f) => f.path)).toEqual(["proj-b/overview.md"]);

			const quarantineDir = join(root, "..", "kb-language-gate-quarantine");
			const moved = quarantinePages(root, first.failing, quarantineDir);
			expect(moved).toEqual(["proj-b/overview.md"]);
			expect(existsSync(join(quarantineDir, "proj-b", "overview.md"))).toBe(true);
			expect(existsSync(join(root, "proj-b", "overview.md"))).toBe(false);

			const second = evaluateGate(scanStore(root));
			expect(second.pass).toBe(true);
			rmSync(quarantineDir, { recursive: true, force: true });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
