// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Size-ladder regression test for the E2BIG spawn crashes (2026-12-11).
 *
 * Both fallback completers are driven through the REAL spawn path
 * (defaultRun / Bun.spawnSync) against stub CLI binaries that record what
 * they received. Payloads sit at and above MAX_ARG_STRLEN (131,072 bytes):
 * the size that killed Qwen and Omp on Katalyst PR #22 (216,257-byte diff).
 *
 * On the pre-fix code this suite FAILS: the prompt was one argv element,
 * so every ladder case dies at spawn ("exit 127 E2BIG: argument list too
 * long, posix_spawn ..."). On the fixed code the payload travels on stdin
 * (qwen) or as an @file (omp), argv stays tiny at every size, and the
 * stub's canned reply comes back.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMusePrompt } from "../muse/complete.ts";
import { createOmpOpenRouterCompleter } from "./omp-openrouter.ts";
import { createQwenCompleter } from "./qwen.ts";

const MAX_ARG_STRLEN = 131_072;
/** Payload sizes (the `user` half of the prompt): at-trigger, PR #22-class, max-diff grown. */
const LADDER = [140_000, 216_257, 512 * 1024] as const;

const QWEN_STUB = `#!/bin/sh
printf '%s\\n' "$@" > argv.txt
cat > stdin.txt
printf '{"result":"stub-review-ok"}'
`;

const OMP_STUB = `#!/bin/sh
printf '%s\\n' "$@" > argv.txt
for a in "$@"; do
  case "$a" in
    @*) cp "\${a#@}" payload.txt ;;
  esac
done
printf '{"text":"stub-review-ok"}'
`;

function stubDir(script: string, name: string): { dir: string; bin: string } {
	const dir = mkdtempSync(join(tmpdir(), `ultrathink-ladder-${name}-`));
	const bin = join(dir, name);
	writeFileSync(bin, script, { mode: 0o700 });
	chmodSync(bin, 0o700);
	return { dir, bin };
}

function expectArgvTiny(dir: string) {
	const lines = readFileSync(join(dir, "argv.txt"), "utf8").split("\n");
	for (const line of lines) {
		expect(Buffer.byteLength(line)).toBeLessThan(1024);
	}
}

describe("payload delivery invariant (source scan)", () => {
	test("no completer builds argv from the assembled prompt", () => {
		// The regression that must never creep back: buildMusePrompt's
		// output (system + payload) feeding an argv builder. The prompt may
		// only travel on stdin (qwen) or into the payload file (omp).
		for (const file of ["qwen.ts", "omp-openrouter.ts"]) {
			const source = readFileSync(join(import.meta.dir, file), "utf8");
			expect(source).not.toMatch(/build\w+Args\(buildMusePrompt/);
			expect(source).not.toMatch(/"-p",\s*prompt/);
		}
	});
});

describe("payload delivery size ladder (real spawn, stub CLIs)", () => {
	for (const size of LADDER) {
		test(`qwen: ${size}-byte payload delivered on stdin, spawn survives`, async () => {
			const { dir, bin } = stubDir(QWEN_STUB, "qwen");
			try {
				const completer = createQwenCompleter({ bin, cwd: dir, env: {} });
				const user = "x".repeat(size);
				await expect(completer("sys", user)).resolves.toBe("stub-review-ok");
				const stdinBytes = readFileSync(join(dir, "stdin.txt"));
				expect(stdinBytes.byteLength).toBe(Buffer.byteLength(buildMusePrompt("sys", user)));
				expect(stdinBytes.byteLength).toBeGreaterThan(MAX_ARG_STRLEN);
				expectArgvTiny(dir);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 30_000);

		test(`omp: ${size}-byte payload delivered as @file, spawn survives`, async () => {
			const { dir, bin } = stubDir(OMP_STUB, "omp");
			try {
				const completer = createOmpOpenRouterCompleter({
					bin,
					model: "meta/muse-ember-1.1:free",
					cwd: dir,
					env: { OPENROUTER_API_KEY: "stub-key" },
				});
				const user = "x".repeat(size);
				await expect(completer("sys", user)).resolves.toBe("stub-review-ok");
				const payloadBytes = readFileSync(join(dir, "payload.txt"));
				expect(payloadBytes.byteLength).toBe(Buffer.byteLength(buildMusePrompt("sys", user)));
				expect(payloadBytes.byteLength).toBeGreaterThan(MAX_ARG_STRLEN);
				expectArgvTiny(dir);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 30_000);
	}

	test("qwen: PR #22-class payload with a large environment still spawns", async () => {
		const { dir, bin } = stubDir(QWEN_STUB, "qwen");
		try {
			// A large TOTAL environment: 4 x 64 KiB forwarded values.
			// (A single env string over MAX_ARG_STRLEN can never spawn at
			// all: the per-string limit binds env too; that is an OS
			// fact, not a delivery channel this fix controls.)
			const bigEnv: Record<string, string> = {};
			for (const name of ["QWEN_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL"])
				bigEnv[name] = "y".repeat(64 * 1024);
			const completer = createQwenCompleter({
				bin,
				cwd: dir,
				env: bigEnv,
			});
			await expect(completer("sys", "x".repeat(216_257))).resolves.toBe("stub-review-ok");
			expectArgvTiny(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
