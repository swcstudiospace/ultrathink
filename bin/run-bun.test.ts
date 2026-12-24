// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
