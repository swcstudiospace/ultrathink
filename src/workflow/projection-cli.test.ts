// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PhaseLoopState } from "./phase-loop.ts";
import { projectPhaseLoop, staleFragments, type ProjectionResult } from "./projection.ts";

const CLI = resolve(import.meta.dir, "projection.ts");
const GENERATED_AT = "2026-11-29T00:00:00.000Z";

const RECORD: PhaseLoopState = {
	executeStarts: 0,
	humanItems: [],
	operatorConfirmations: 0,
	phaseOrder: ["Discuss", "Plan"],
	runtimeId: "rt-cli-proj",
	shipStarts: 0,
	transitionSeq: 2,
};

function runCli(args: string[]): { exitCode: number; stdout: string; stderr: string } {
	const proc = Bun.spawnSync(["bun", CLI, ...args], { stderr: "pipe", stdout: "pipe" });
	return {
		exitCode: proc.exitCode,
		stderr: proc.stderr.toString(),
		stdout: proc.stdout.toString(),
	};
}

function withRoot(fn: (root: string) => void, withRecord = true): void {
	const root = mkdtempSync(join(tmpdir(), "projection-cli-"));
	try {
		if (withRecord) writeFileSync(join(root, "record.json"), JSON.stringify(RECORD));
		fn(root);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}

function writeFragments(root: string): ProjectionResult {
	const result = projectPhaseLoop(RECORD, { generatedAt: GENERATED_AT });
	writeFileSync(join(root, "STATE.md"), result.stateFragment);
	writeFileSync(join(root, "ROADMAP.md"), result.roadmapFragment);
	return result;
}

describe("staleFragments", () => {
	test("is empty for fresh fragments and names a deleted or hand-written one", () => {
		withRoot((root) => {
			writeFragments(root);
			expect(staleFragments(root, RECORD)).toEqual([]);
			rmSync(join(root, "ROADMAP.md"));
			writeFileSync(join(root, "STATE.md"), "## hand-written state\n");
			const lines = staleFragments(root, RECORD);
			expect(lines).toHaveLength(2);
			expect(lines[0]).toContain("STATE.md: expected missing-fragment actual ");
			expect(lines[1]).toContain("ROADMAP.md: expected ");
			expect(lines[1]).toEndWith(" actual missing-fragment");
		});
	});
});

describe("projection CLI --check", () => {
	test("anything but --check --root <dir> is a usage error (exit 2)", () => {
		expect(runCli([]).exitCode).toBe(2);
		expect(runCli([]).stderr).toContain("usage: bun projection.ts --check --root <dir>");
		expect(runCli(["--check"]).exitCode).toBe(2);
		expect(runCli(["--root", "x", "--check"]).exitCode).toBe(2);
	});

	test("a root without record.json is refused (exit 1)", () => {
		withRoot((root) => {
			const run = runCli(["--check", "--root", root]);
			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain("no record.json; refusing to check an empty root");
		}, false);
	});

	test("fresh fragments check clean silently, ignoring non-fragment files", () => {
		withRoot((root) => {
			writeFragments(root);
			writeFileSync(join(root, "notes.md"), "hand-written, no stamp\n");
			writeFileSync(join(root, "record-copy.txt"), "not markdown\n");
			const run = runCli(["--check", "--root", root]);
			expect(run.exitCode).toBe(0);
			expect(run.stdout).toBe("");
		});
	});

	test("a tampered STATE fragment is stale with expected and actual hashes", () => {
		withRoot((root) => {
			writeFragments(root);
			writeFileSync(
				join(root, "STATE.md"),
				`${projectPhaseLoop(RECORD, { generatedAt: GENERATED_AT }).stateFragment}tampered\n`,
			);
			const run = runCli(["--check", "--root", root]);
			expect(run.exitCode).toBe(1);
			expect(run.stdout).toContain("STATE.md: expected ");
			expect(run.stdout).toContain(" actual ");
			expect(run.stdout).not.toContain("ROADMAP.md");
		});
	});

	test("a tampered ROADMAP fragment is reported on its own line", () => {
		withRoot((root) => {
			const result = writeFragments(root);
			writeFileSync(
				join(root, "ROADMAP.md"),
				result.roadmapFragment.replace("- [x] Plan", "- [ ] Plan"),
			);
			const run = runCli(["--check", "--root", root]);
			expect(run.exitCode).toBe(1);
			expect(run.stdout).toContain("ROADMAP.md: expected ");
			expect(run.stdout).not.toContain("STATE.md");
		});
	});

	test("deleted fragments are stale, so an emptied root never checks clean", () => {
		withRoot((root) => {
			const run = runCli(["--check", "--root", root]);
			expect(run.exitCode).toBe(1);
			expect(run.stdout).toContain("STATE.md: expected ");
			expect(run.stdout).toContain("ROADMAP.md: expected ");
			expect(run.stdout).toContain(" actual missing-fragment");
		});
	});

	test("a fragment without a stamp counts as stale (missing-fragment)", () => {
		withRoot((root) => {
			writeFragments(root);
			writeFileSync(join(root, "STATE.fragment.md"), "## hand-written state\n");
			const run = runCli(["--check", "--root", root]);
			expect(run.exitCode).toBe(1);
			expect(run.stdout).toContain("STATE.fragment.md: expected missing-fragment actual ");
		});
	});

	test("a fragment with a malformed stamp counts as stale (missing-fragment)", () => {
		withRoot((root) => {
			writeFragments(root);
			writeFileSync(
				join(root, "ROADMAP.fragment.md"),
				'<!-- ultrathink-projection checksum="not-a-sha" -->\n## roadmap\n',
			);
			const run = runCli(["--check", "--root", root]);
			expect(run.exitCode).toBe(1);
			expect(run.stdout).toContain("ROADMAP.fragment.md: expected missing-fragment actual ");
		});
	});
});
