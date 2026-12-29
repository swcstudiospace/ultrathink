// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveMuseBin } from "./complete.ts";
import { isHeadlessCompletion } from "./headless.ts";

/** A fake process table: index 0 is the hook's parent, each entry's parent is the next one. */
function chain(...argvs: string[][]) {
	return (pid: number) => {
		const argv = argvs[pid - 100];
		return argv ? { argv, ppid: pid + 1 } : undefined;
	};
}

const MUSE = "/home/u/.local/bin/muse-bin-1.5.5-R11585.1";

describe("isHeadlessCompletion", () => {
	test("a one-step muse exec behind the hook's shell is headless", () => {
		const read = chain(
			["/bin/sh", "-c", "sh hooks/muse-prompt"],
			[MUSE, "exec", "--json", "--max-model-steps", "1", "--preset", "empty"],
		);
		expect(isHeadlessCompletion(read, 100)).toBe(true);
		expect(isHeadlessCompletion(chain([MUSE, "exec", "--max-model-steps=1"]), 100)).toBe(true);
	});

	test.each([
		["an interactive session", [MUSE, "--trust-workspace"]],
		["an exec run with room to work", [MUSE, "exec", "--max-model-steps", "40", "fix it"]],
		["an exec run with no step limit", [MUSE, "exec", "fix it"]],
		["a prompt that only quotes the flag", [MUSE, "exec", "use --max-model-steps 1 here"]],
	])("%s is planned", (_name, argv) => {
		expect(isHeadlessCompletion(chain(argv), 100)).toBe(false);
	});

	test("unknown ancestry is planned", () => {
		expect(isHeadlessCompletion(() => undefined, 100)).toBe(false);
		expect(isHeadlessCompletion(chain(["/bin/sh"]), 100)).toBe(false);
	});
});

describe.skipIf(!existsSync("/proc/self/cmdline"))("the hook entry under a real parent", () => {
	test("a one-step muse exec parent gets no plan and no output", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ultrathink-headless-"));
		try {
			const entry = join(import.meta.dir, "..", "..", "hooks", "uplift.ts");
			// `exec -a muse` makes the shell's command line read as Muse's; `; exit $?` keeps it alive as the parent.
			const proc = Bun.spawn(
				[
					"bash",
					"-c",
					`exec -a muse bash -c '"$1" --no-env-file "$2"; exit $?' "$@"`,
					"bash",
					"exec",
					process.execPath,
					entry,
					"--max-model-steps",
					"1",
				],
				{
					stdin: new TextEncoder().encode(
						JSON.stringify({
							hook_event_name: "UserPromptSubmit",
							session_id: "headless-1",
							cwd: dir,
							prompt: "Write a wiki page about the parser module and its tests.",
						}),
					),
					stdout: "pipe",
					stderr: "pipe",
					env: { PATH: "/usr/bin:/bin", HOME: dir, XDG_CONFIG_HOME: dir, ULTRATHINK_HOST: "muse" },
				},
			);
			const [out, err] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);
			expect(await proc.exited).toBe(0);
			expect(out).toBe("");
			expect(err).toContain("skipped: headless-completion");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("resolveMuseBin", () => {
	test("a name PATH cannot resolve falls back to the per-user install", () => {
		const home = mkdtempSync(join(tmpdir(), "ultrathink-muse-bin-"));
		try {
			const bin = join(home, ".local", "bin");
			mkdirSync(bin, { recursive: true });
			writeFileSync(join(bin, "muse-test-bin"), "#!/bin/sh\n", { mode: 0o755 });
			const env = { PATH: "/usr/bin:/bin", HOME: home };
			expect(resolveMuseBin("muse-test-bin", env)).toBe(join(bin, "muse-test-bin"));
			expect(resolveMuseBin("sh", env)).toBe("sh");
			expect(resolveMuseBin("/opt/muse", env)).toBe("/opt/muse");
			expect(resolveMuseBin("muse-absent-bin", env)).toBe("muse-absent-bin");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
