// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PhaseLoopState } from "./phase-loop.ts";
import { projectPhaseLoop } from "./projection.ts";
import { readPersistedReconcileResults } from "./reconcile.ts";

const CLI = resolve(import.meta.dir, "reconcile.ts");
const GENERATED_AT = "2026-11-29T00:00:00.000Z";

function record(
	runtimeId: string,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		executeStarts: 0,
		humanItems: [],
		operatorConfirmations: 0,
		phaseOrder: [],
		runtimeId,
		shipStarts: 0,
		...overrides,
	};
}

function runCli(
	args: string[],
	env: Record<string, string> = {},
): { exitCode: number; stdout: string; stderr: string } {
	const proc = Bun.spawnSync(["bun", CLI, ...args], {
		env: { ...process.env, ...env },
		stderr: "pipe",
		stdout: "pipe",
	});
	return {
		exitCode: proc.exitCode,
		stderr: proc.stderr.toString(),
		stdout: proc.stdout.toString(),
	};
}

function withTemp(fn: (root: string, stateDir: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "reconcile-cli-"));
	try {
		const stateDir = join(root, "state");
		mkdirSync(stateDir);
		fn(root, stateDir);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}

describe("reconcile CLI", () => {
	test("--help prints usage and the read-only contract, exiting 0", () => {
		const run = runCli(["--help"]);
		expect(run.exitCode).toBe(0);
		expect(run.stdout).toContain("usage: bun reconcile.ts --all");
		expect(run.stdout).toContain("Never writes to any view");
	});

	test("missing --all or dangling flag values are usage errors (exit 2)", () => {
		expect(runCli([]).exitCode).toBe(2);
		expect(runCli([]).stderr).toContain("usage: bun reconcile.ts --all");
		expect(runCli(["--state-dir", "x"]).exitCode).toBe(2);
		expect(runCli(["--all", "--state-dir"]).exitCode).toBe(2);
		expect(runCli(["--all", "--views-json"]).exitCode).toBe(2);
	});

	test("a missing views file is a usage error naming the path", () => {
		withTemp((_root, stateDir) => {
			const run = runCli([
				"--all",
				"--state-dir",
				stateDir,
				"--views-json",
				join(stateDir, "nope.json"),
			]);
			expect(run.exitCode).toBe(2);
			expect(run.stderr).toContain("no such views file");
		});
	});

	test("a missing state directory is quiet success, not an error", () => {
		const run = runCli(["--all", "--state-dir", join(tmpdir(), "reconcile-cli-absent-xyz")]);
		expect(run.exitCode).toBe(0);
		expect(run.stderr).toContain("no state directory; nothing to reconcile");
	});

	test("clean records exit 0 silently, and --verbose names the clean result", () => {
		withTemp((root, stateDir) => {
			const rec = record("rt-cli-clean", { phaseOrder: ["Discuss"] });
			writeFileSync(join(stateDir, "loop.json"), JSON.stringify(rec));
			const proj = projectPhaseLoop(rec as unknown as PhaseLoopState, {
				generatedAt: GENERATED_AT,
			});
			const views = {
				"rt-cli-clean": {
					linear: { status: "In Progress" },
					projection: {
						checksum: proj.checksum,
						generatedAt: GENERATED_AT,
						transitionSeq: proj.stamp.transitionSeq,
					},
				},
			};
			const viewsPath = join(root, "views.json");
			writeFileSync(viewsPath, JSON.stringify(views));
			const silent = runCli(["--all", "--state-dir", stateDir, "--views-json", viewsPath]);
			expect(silent.exitCode).toBe(0);
			expect(silent.stdout).toBe("");
			const verbose = runCli([
				"--all",
				"--state-dir",
				stateDir,
				"--views-json",
				viewsPath,
				"--verbose",
			]);
			expect(verbose.exitCode).toBe(0);
			expect(verbose.stdout).toContain("reconcile: clean (no drift)");
		});
	});

	test("drift exits 1 and prints the formatted report", () => {
		withTemp((root, stateDir) => {
			writeFileSync(join(stateDir, "loop.json"), JSON.stringify(record("rt-cli-drift")));
			const viewsPath = join(root, "views.json");
			writeFileSync(viewsPath, JSON.stringify({ "rt-cli-drift": { linear: { status: "Done" } } }));
			const run = runCli(["--all", "--state-dir", stateDir, "--views-json", viewsPath]);
			expect(run.exitCode).toBe(1);
			expect(run.stdout).toContain("1 drift finding(s)");
			expect(run.stdout).toContain("- rt-cli-drift [linear.status]: fsm=Open view=Done");
		});
	});

	test("malformed and non-record JSON files are skipped without failing the run", () => {
		withTemp((root, stateDir) => {
			writeFileSync(join(stateDir, "broken.json"), "{not json");
			writeFileSync(join(stateDir, "not-a-record.json"), JSON.stringify({ runtimeId: 42 }));
			writeFileSync(join(stateDir, "notes.txt"), JSON.stringify(record("rt-ignored")));
			writeFileSync(join(stateDir, "good.json"), JSON.stringify(record("rt-cli-good")));
			const viewsPath = join(root, "views.json");
			writeFileSync(viewsPath, JSON.stringify({}));
			const run = runCli(["--all", "--state-dir", stateDir, "--views-json", viewsPath]);
			expect(run.exitCode).toBe(0);
			expect(run.stderr).toContain("broken.json: skipped");
			expect(run.stderr).toContain("not-a-record.json: skipped");
			expect(run.stderr).not.toContain("notes.txt");
		});
	});

	test("ULTRATHINK_STATE_DIR supplies the state directory when no flag is given", () => {
		withTemp((root, stateDir) => {
			writeFileSync(join(stateDir, "loop.json"), JSON.stringify(record("rt-cli-env")));
			const viewsPath = join(root, "views.json");
			writeFileSync(viewsPath, JSON.stringify({}));
			const run = runCli(["--all", "--views-json", viewsPath], {
				ULTRATHINK_STATE_DIR: stateDir,
			});
			expect(run.exitCode).toBe(0);
		});
	});

	test("a host state directory is read from its phase-loop folder and counted", () => {
		withTemp((root, stateDir) => {
			const records = join(stateDir, "phase-loop");
			mkdirSync(records);
			writeFileSync(join(records, "loop.json"), JSON.stringify(record("rt-cli-host")));
			const viewsPath = join(root, "views.json");
			writeFileSync(viewsPath, JSON.stringify({ "rt-cli-host": { linear: { status: "Done" } } }));
			const run = runCli(["--all", "--views-json", viewsPath], {
				ULTRATHINK_STATE_DIR: stateDir,
			});
			expect(run.exitCode).toBe(1);
			expect(run.stdout).toContain("- rt-cli-host [linear.status]: fsm=Open view=Done");
			expect(run.stderr).toContain("1 loop record(s)");
			// The results file stays at the state-dir root, where its readers look.
			expect(Object.keys(readPersistedReconcileResults(stateDir)?.results ?? {})).toEqual([
				"rt-cli-host",
			]);
		});
	});

	test("records at the state-dir root are still read beside phase-loop, which wins per loop", () => {
		withTemp((root, stateDir) => {
			const records = join(stateDir, "phase-loop");
			mkdirSync(records);
			writeFileSync(join(records, "a.json"), JSON.stringify(record("rt-cli-both")));
			// The stale root copy is closed: had it won, the open view below would be drift.
			const stale = record("rt-cli-both", { closedBy: { kind: "audit", recordId: "audit-1" } });
			writeFileSync(join(stateDir, "a.json"), JSON.stringify(stale));
			writeFileSync(join(stateDir, "b.json"), JSON.stringify(record("rt-cli-root")));
			const viewsPath = join(root, "views.json");
			const views = {
				"rt-cli-both": { linear: { status: "In Progress" } },
				"rt-cli-root": { linear: { status: "Done" } },
			};
			writeFileSync(viewsPath, JSON.stringify(views));
			const run = runCli(["--all", "--state-dir", stateDir, "--views-json", viewsPath]);
			expect(run.exitCode).toBe(1);
			expect(run.stdout).toContain("- rt-cli-root [linear.status]: fsm=Open view=Done");
			expect(run.stderr).toContain("2 loop record(s)");
			expect(run.stdout).not.toContain("rt-cli-both");
		});
	});
});
