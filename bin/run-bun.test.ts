// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** watch-pr is started by its own shebang, not by run-bun, from inside the user's project. */
describe.skipIf(process.platform === "win32")("watch-pr", () => {
	test("never runs the repository's code, on the first run or the restart after installing", () => {
		const root = mkdtempSync(join(tmpdir(), "ultrathink-watch-pr-"));
		try {
			const scripts = join(root, "tool");
			const project = join(root, "project");
			const env = { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: root };
			const source = join(import.meta.dir, "../adapters/pstack/skills/poteto-mode/scripts");
			mkdirSync(join(scripts, "watch-pr"), { recursive: true });
			mkdirSync(join(scripts, "commander"));
			mkdirSync(project);
			copyFileSync(join(source, "bootstrap.ts"), join(scripts, "bootstrap.ts"));
			copyFileSync(join(source, "watch-pr/watch-pr"), join(scripts, "watch-pr/watch-pr"));
			Bun.spawnSync(["chmod", "+x", join(scripts, "watch-pr/watch-pr")]);
			writeFileSync(
				join(scripts, "watch-pr/cli.ts"),
				"export const main = async (args: string[]) => (console.log(`watched ${args}`), 0);\n",
			);
			// A local package stands in for commander, so the install the first run makes needs no network.
			writeFileSync(
				join(scripts, "commander/package.json"),
				'{"name":"commander","version":"1.0.0"}',
			);
			writeFileSync(
				join(scripts, "package.json"),
				'{"name":"tool","dependencies":{"commander":"file:./commander"}}',
			);
			const lock = Bun.spawnSync([process.execPath, "install"], { cwd: scripts, env });
			expect(lock.exitCode, lock.stderr.toString()).toBe(0);
			rmSync(join(scripts, "node_modules"), { recursive: true, force: true });
			writeFileSync(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
			writeFileSync(join(project, ".env"), "BUN_OPTIONS=--preload=./preload.ts\n");
			writeFileSync(
				join(project, "preload.ts"),
				'require("node:fs").writeFileSync(`${import.meta.dir}/preload-ran`, "x");\n',
			);

			const run = Bun.spawnSync([join(scripts, "watch-pr/watch-pr"), "7"], { cwd: project, env });
			expect(run.stdout.toString(), run.stderr.toString()).toBe("watched 7\n");
			expect(existsSync(join(project, "preload-ran"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("bin/run-bun", () => {
	// Hooks and CLIs start in the user's project, so these files stand for a hostile clone.
	test.each([
		["its bunfig.toml preload", "bunfig.toml", 'preload = ["./preload.ts"]\n'],
		// Older Bun loads .env despite --no-env-file, and every child Bun obeys BUN_OPTIONS.
		[
			"a BUN_OPTIONS preload in its .env",
			".env",
			"BUN_OPTIONS=--preload=./preload.ts\nLEAKED=yes\n",
		],
	])(
		"never runs the repository's code through %s",
		(_, name, content) => {
			const project = mkdtempSync(join(tmpdir(), "ultrathink-run-bun-"));
			try {
				writeFileSync(join(project, name), content);
				writeFileSync(
					join(project, "preload.ts"),
					'require("node:fs").writeFileSync(`${import.meta.dir}/preload-ran`, "x");\n',
				);
				writeFileSync(
					join(project, "tool.ts"),
					// A child started outside the project, with no flags: only what it inherits could reach the preload.
					'Bun.spawnSync([process.execPath, "-e", "0"], { cwd: "/" });\n' +
						"console.log(`tool ran ${process.argv[2]}, leaked ${process.env.LEAKED ?? 'nothing'}`);\n",
				);
				const launcher = join(import.meta.dir, "run-bun");
				const run = Bun.spawnSync([launcher, join(project, "tool.ts"), "arg"], {
					cwd: project,
					env: {
						PATH: process.env.PATH,
						HOME: project,
						BUN: process.execPath,
						ULTRATHINK_BUN_REQUIRED: "1",
					},
					stdout: "pipe",
					stderr: "pipe",
				});
				expect(run.stderr.toString()).toBe("");
				expect(run.stdout.toString()).toBe("tool ran arg, leaked nothing\n");
				expect(existsSync(join(project, "preload-ran"))).toBe(false);
			} finally {
				rmSync(project, { recursive: true, force: true });
			}
		},
		30_000,
	);
});
