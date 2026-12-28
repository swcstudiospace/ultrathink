// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

// Runs the shell of workflow steps as committed, with stub tools on PATH, so a step that cannot work fails here.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { CI_CHECK_APP, latestChecks, parseArgs } from "./security-gate.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const SHA = "a".repeat(40);
const scratch = mkdtempSync(join(tmpdir(), "workflow-steps-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function stepScript(workflow: string, job: string, name: string): string {
	const doc = parse(readFileSync(join(REPO_ROOT, ".github/workflows", workflow), "utf8")) as {
		jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
	};
	const run = doc.jobs[job]?.steps.find((step) => step.name === name)?.run;
	if (run === undefined) throw new Error(`${workflow}: no run step "${name}"`);
	return run;
}

/** Runs `script` in a fresh directory holding the given stub executables first on PATH. */
function runStep(script: string, stubs: Record<string, string>, env: Record<string, string> = {}) {
	const cwd = mkdtempSync(join(scratch, "step-"));
	const bin = join(cwd, "stub-bin");
	mkdirSync(bin);
	for (const [name, body] of Object.entries(stubs)) {
		writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
		chmodSync(join(bin, name), 0o755);
	}
	const proc = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script], {
		cwd,
		env: { PATH: `${bin}:${process.env.PATH ?? ""}`, RUNNER_TEMP: cwd, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		cwd,
		code: proc.exitCode,
		stdout: proc.stdout.toString(),
		stderr: proc.stderr.toString(),
	};
}

describe("release.yml", () => {
	test("every Security gate command is accepted and bound to the released commit", () => {
		const script = stepScript("release.yml", "verify", "Security gate");
		const run = runStep(script, { bun: 'echo "$*" >> calls' }, { SHA, TAG: "v1.0.0" });
		expect(run.code).toBe(0);
		const calls = readFileSync(join(run.cwd, "calls"), "utf8").trim().split("\n");
		// Everything after the script path is what the gate itself parses.
		const parsed = calls.map((line) => {
			const argv = line.split(" ");
			return parseArgs(argv.slice(argv.findIndex((arg) => arg.endsWith("security-gate.ts")) + 1));
		});
		expect(parsed.map((call) => [call.mode, call.options.sha])).toEqual(
			["checks", "audit", "licenses", "report"].map((mode) => [mode, SHA]),
		);
	});

	test.skipIf(Bun.which("jq") === null)(
		"collected check runs are readable by the checks gate",
		() => {
			const script = stepScript("release.yml", "verify", "Collect required check runs");
			const page = JSON.stringify({
				check_runs: [
					{
						id: 7,
						name: "Semgrep",
						status: "completed",
						conclusion: "success",
						head_sha: SHA,
						app: { slug: CI_CHECK_APP },
					},
				],
			});
			// `gh api ... --jq FILTER` applies FILTER to each page and prints one compact value per line.
			const gh = `while [ "$1" != --jq ]; do shift; done\nprintf '%s' '${page}' | jq -c "$2"`;
			const run = runStep(script, { gh }, { SHA, REPO: "o/r" });
			expect(run.code).toBe(0);
			const ndjson = readFileSync(join(run.cwd, "security-evidence/checks.ndjson"), "utf8");
			expect(latestChecks(ndjson, CI_CHECK_APP).get("Semgrep")?.headSha).toBe(SHA);
		},
	);

	test.each([
		["Security gate", "security-gate.ts"],
		["Verify tag, manifests and changelog agree", "release-check.ts"],
		["Extract release notes", "release-check.ts"],
	])(
		"%s runs the origin/main copy, past a preload and a copy in the tagged checkout",
		(step, file) => {
			const temp = mkdtempSync(join(scratch, "runner-temp-"));
			mkdirSync(join(temp, "trusted-main/scripts"), { recursive: true });
			writeFileSync(join(temp, `trusted-main/scripts/${file}`), "process.exit(7);\n");
			const tagged = [
				`printf 'preload = ["./preload.ts"]\\n' > bunfig.toml`,
				`printf 'process.exit(0);\\n' > preload.ts`,
				"mkdir scripts",
				`printf 'process.exit(0);\\n' > scripts/${file}`,
			].join("\n");
			const script = stepScript("release.yml", "verify", step);
			const run = runStep(`${tagged}\n${script}`, {}, { SHA, TAG: "v1.0.0", RUNNER_TEMP: temp });
			expect(run.code).toBe(7);
		},
	);

	test("the ancestry gate ignores a bunfig.toml preload from the tagged checkout", () => {
		const step = stepScript(
			"release.yml",
			"verify",
			"Verify tagged commit is on main (trusted gate)",
		);
		// The `git worktree add` line needs a repository; the gate invocation is what runs beside PR-controlled files.
		const invocation = step.split("\n").find((line) => line.startsWith("bun "));
		if (invocation === undefined) throw new Error("no gate invocation");
		const temp = mkdtempSync(join(scratch, "runner-temp-"));
		mkdirSync(join(temp, "trusted-main/scripts"), { recursive: true });
		// An exit code Bun never uses itself, so a rejected flag cannot pass for the gate running.
		writeFileSync(join(temp, "trusted-main/scripts/security-gate.ts"), "process.exit(7);\n");
		const run = runStep(
			`printf 'preload = ["./preload.ts"]\\n' > bunfig.toml\nprintf 'process.exit(0);\\n' > preload.ts\n${invocation}`,
			{},
			{ SHA, RUNNER_TEMP: temp },
		);
		expect(run.code).toBe(7);
	});
});

describe("reconcile-schedule.yml", () => {
	const script = () =>
		stepScript("reconcile-schedule.yml", "reconcile", "Run read-only reconcile over active loops");

	test("with no state directory variable the run is skipped, not reported as clean", () => {
		const run = runStep(script(), { bun: "exit 1" }, { GITHUB_OUTPUT: "out" });
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("::notice::reconcile: skipped");
		expect(run.stdout).not.toContain("no drift");
		expect(readFileSync(join(run.cwd, "out"), "utf8")).toBe("drift=false\n");
	});

	test("a state directory variable that names no directory fails the job", () => {
		const run = runStep(
			script(),
			{ bun: "exit 0" },
			{
				ULTRATHINK_STATE_DIR: join(scratch, "absent"),
				GITHUB_OUTPUT: "/dev/null",
			},
		);
		expect(run.code).toBe(2);
		expect(run.stdout).not.toContain("no drift");
	});

	test("the configured state directory is the one reconciled", () => {
		const run = runStep(
			script(),
			{ bun: 'echo "$*"; exit 1' },
			{
				ULTRATHINK_STATE_DIR: scratch,
				GITHUB_OUTPUT: "/dev/null",
				GITHUB_STEP_SUMMARY: "/dev/null",
			},
		);
		expect(run.code).toBe(0);
		expect(readFileSync(join(run.cwd, "reconcile-report.txt"), "utf8")).toContain(
			`--state-dir ${scratch}`,
		);
	});
});
