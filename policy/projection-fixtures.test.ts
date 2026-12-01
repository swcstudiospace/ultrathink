// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// Tests for the committed projection fixtures (policy/projection-fixtures/)
// through the real check (policy/projection-check.ts) and the real generator
// (src/workflow/projection.ts) as a black box. Nothing here touches the
// network. Fixture copies under test live in the OS temp dir; the committed
// files are only read, never written.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CHECK = resolve(import.meta.dir, "projection-check.ts");
const GENERATOR = resolve(import.meta.dir, "../src/workflow/projection.ts");
const FIXTURES = resolve(import.meta.dir, "projection-fixtures");
const BUN = process.execPath;

let scratch = "";
beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), "projection-fixtures-"));
});

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

type RunResult = { exitCode: number; stdout: string; stderr: string };

async function runCheck(root: string): Promise<RunResult> {
	const proc = Bun.spawn([BUN, CHECK, "--check", "--root", root, "--generator", GENERATOR], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
}

function scratchCopy(name: string): string {
	const dest = join(scratch, name);
	cpSync(FIXTURES, dest, { recursive: true });
	return dest;
}

describe("committed projection fixtures (mirrors the CI freshness step)", () => {
	test("the committed fixtures pass the real check with no output", async () => {
		const result = await runCheck(FIXTURES);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("");
	});

	test("a seeded one-byte divergence fails naming the file with expected vs actual", async () => {
		const root = scratchCopy("seeded");
		const target = join(root, "STATE.fragment.md");
		const pristine = readFileSync(target, "utf8");
		const edited = pristine.replace("transition #7", "transition #8");
		expect(edited).not.toBe(pristine);
		writeFileSync(target, edited);

		const result = await runCheck(root);
		expect(result.exitCode).toBe(1);
		const lines = `${result.stdout}${result.stderr}`.trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("STATE.fragment.md: expected ");
		expect(lines[0]).toContain(" actual ");
	});

	test("an empty root fails closed naming the missing record", async () => {
		const root = join(scratch, "empty");
		mkdirSync(root, { recursive: true });

		const result = await runCheck(root);
		expect(result.exitCode).toBe(1);
		expect(`${result.stdout}${result.stderr}`).toContain("no record.json");
	});
});
