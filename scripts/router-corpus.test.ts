// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const script = join(import.meta.dir, "router-corpus.ts");
let scratch: string | undefined;

afterEach(() => {
	// Clear before deleting: a throwing rmSync must not leave a stale
	// scratch for a later afterEach to recursively delete.
	const dir = scratch;
	scratch = undefined;
	if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("router-corpus report path (F-2)", () => {
	test("a dangling in-tree symlink to an outside target is rejected and writes nothing outside", () => {
		const outsideDir = mkdtempSync(join(tmpdir(), "corpus-outside-"));
		// scratch holds only the outside mkdtemp dir (under tmpdir), never a
		// parent of an in-tree dir: join(inTreeDir, "..") is the repo root.
		scratch = outsideDir;
		const outsideTarget = join(outsideDir, "outside.md");
		const inTreeDir = mkdtempSync(join(repoRoot, ".corpus-link-test-"));
		try {
			const link = join(inTreeDir, "report.md");
			symlinkSync(outsideTarget, link);
			const proc = Bun.spawnSync([process.execPath, script, relative(repoRoot, link)], {
				cwd: repoRoot,
			});
			expect(proc.exitCode).not.toBe(0);
			expect(existsSync(outsideTarget)).toBe(false);
		} finally {
			// Clear scratch first, so a throwing rmSync below cannot leave
			// afterEach() holding a directory to recursively delete.
			scratch = undefined;
			try {
				rmSync(inTreeDir, { recursive: true, force: true });
			} finally {
				rmSync(outsideDir, { recursive: true, force: true });
			}
		}
	});

	test("an in-tree symlink to a trusted in-tree document is rejected and left unchanged", () => {
		const inTreeDir = mkdtempSync(join(repoRoot, ".corpus-link-test-"));
		// scratch holds only this mkdtemp dir itself (under the repo root),
		// never a parent of an in-tree dir: join(inTreeDir, "..") is the
		// repo root.
		scratch = inTreeDir;
		try {
			const trusted = join(inTreeDir, "STATE.md");
			writeFileSync(trusted, "trusted content\n");
			const link = join(inTreeDir, "report.md");
			symlinkSync(trusted, link);
			const proc = Bun.spawnSync([process.execPath, script, relative(repoRoot, link)], {
				cwd: repoRoot,
			});
			expect(proc.exitCode).not.toBe(0);
			expect(readFileSync(trusted, "utf8")).toBe("trusted content\n");
		} finally {
			scratch = undefined;
			rmSync(inTreeDir, { recursive: true, force: true });
		}
	});

	test("F-8: a FIFO at the report path is rejected promptly, never blocks on open", () => {
		const inTreeDir = mkdtempSync(join(repoRoot, ".corpus-link-test-"));
		scratch = inTreeDir;
		try {
			const fifo = join(inTreeDir, "report.md");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			const proc = Bun.spawnSync([process.execPath, script, relative(repoRoot, fifo)], {
				cwd: repoRoot,
				timeout: 5000,
			});
			expect(proc.exitCode).not.toBe(0);
		} finally {
			scratch = undefined;
			rmSync(inTreeDir, { recursive: true, force: true });
		}
	});

	test("a successful in-tree .md write through the fd-relative walk lands the report", () => {
		const inTreeDir = mkdtempSync(join(repoRoot, ".corpus-link-test-"));
		scratch = inTreeDir;
		try {
			const dest = join(inTreeDir, "report.md");
			const proc = Bun.spawnSync([process.execPath, script, relative(repoRoot, dest)], {
				cwd: repoRoot,
			});
			expect(proc.exitCode).toBe(0);
			expect(existsSync(dest)).toBe(true);
			const body = readFileSync(dest, "utf8");
			expect(body).toContain("# Router corpus run");
			expect(body).toContain("Wonder");
		} finally {
			scratch = undefined;
			rmSync(inTreeDir, { recursive: true, force: true });
		}
	});

	test("F-6 (round-17): a nested in-tree write through two validated intermediates lands the report", () => {
		const inTreeDir = mkdtempSync(join(repoRoot, ".corpus-link-test-"));
		scratch = inTreeDir;
		try {
			const nested = join(inTreeDir, "sub", "deep");
			mkdirSync(nested, { recursive: true });
			const dest = join(nested, "report.md");
			const proc = Bun.spawnSync([process.execPath, script, relative(repoRoot, dest)], {
				cwd: repoRoot,
			});
			expect(proc.exitCode).toBe(0);
			expect(existsSync(dest)).toBe(true);
		} finally {
			scratch = undefined;
			rmSync(inTreeDir, { recursive: true, force: true });
		}
	});

	test("a hardlink to a trusted in-tree document is rejected and left unchanged", () => {
		const inTreeDir = mkdtempSync(join(repoRoot, ".corpus-link-test-"));
		scratch = inTreeDir;
		try {
			const trusted = join(inTreeDir, "STATE.md");
			writeFileSync(trusted, "trusted content\n");
			const link = join(inTreeDir, "report.md");
			linkSync(trusted, link);
			const proc = Bun.spawnSync([process.execPath, script, relative(repoRoot, link)], {
				cwd: repoRoot,
			});
			expect(proc.exitCode).not.toBe(0);
			expect(readFileSync(trusted, "utf8")).toBe("trusted content\n");
		} finally {
			scratch = undefined;
			rmSync(inTreeDir, { recursive: true, force: true });
		}
	});
});
