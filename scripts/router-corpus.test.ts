// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const script = join(import.meta.dir, "router-corpus.ts");
let scratch: string | undefined;

afterEach(() => {
	if (scratch) rmSync(scratch, { recursive: true, force: true });
	scratch = undefined;
});

describe("router-corpus report path (F-2)", () => {
	test("a dangling in-tree symlink to an outside target is rejected and writes nothing outside", () => {
		const outsideDir = mkdtempSync(join(tmpdir(), "corpus-outside-"));
		scratch = outsideDir;
		const outsideTarget = join(outsideDir, "outside.md");
		const inTreeDir = mkdtempSync(join(repoRoot, ".corpus-link-test-"));
		scratch = join(inTreeDir, "..");
		try {
			const link = join(inTreeDir, "report.md");
			symlinkSync(outsideTarget, link);
			const proc = Bun.spawnSync([process.execPath, script, relative(repoRoot, link)], { cwd: repoRoot });
			expect(proc.exitCode).not.toBe(0);
			expect(existsSync(outsideTarget)).toBe(false);
		} finally {
			rmSync(inTreeDir, { recursive: true, force: true });
			rmSync(outsideDir, { recursive: true, force: true });
			scratch = undefined;
		}
	});
});
