// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TrexSandboxConfig } from "./config.ts";
import { spawnSync } from "node:child_process";
import { buildSandboxEnv, buildTrexSandboxArgs, createSandboxRunner, SandboxRefusal } from "./sandbox.ts";

const HAS_BWRAP = spawnSync("bwrap", ["--version"], { encoding: "utf8" }).status === 0;

describe("trex sandbox bubblewrap containment", () => {
	test("args unshare net/pid, clear env, pin HOME, hide host fs outside binds", () => {
		const args = buildTrexSandboxArgs(["bun", "test"], { cwd: "/srv/checkout", env: { PATH: "/host", SECRET: "x" } });
		expect(args).toContain("--unshare-net");
		expect(args).toContain("--unshare-pid");
		expect(args).toContain("--die-with-parent");
		expect(args).toContain("--clearenv");
		expect(args.slice(args.indexOf("--") + 1)).toEqual(["bun", "test"]);
		expect(args.join(" ")).not.toContain("/home/");
	});
});

const baseConfig: TrexSandboxConfig = {
	timeoutMs: 10_000,
	maxMemoryMb: 1_024,
	maxOutputBytes: 65_536,
	envAllowlist: ["PATH"],
	commandAllowlist: ["bun"],
};

function scriptFile(code: string): string {
	const dir = mkdtempSync(join(tmpdir(), "trex-sandbox-"));
	const path = join(dir, "script.ts");
	writeFileSync(path, code);
	return path;
}

const pathEnv = { PATH: process.env.PATH ?? "/usr/bin" };

describe("trex sandbox env scrub", () => {
	test("only allowlisted names survive; everything else is counted as stripped", () => {
		const { env, stripped } = buildSandboxEnv(
			{ PATH: "/usr/bin", MUSE_OAUTH_TOKEN: "x", GH_TOKEN: "y", TREX_CANARY: "z" },
			["PATH"],
		);
		expect(Object.keys(env)).toEqual(["PATH"]);
		expect(stripped).toBe(3);
	});
});

describe("trex sandbox runner (real child processes)", () => {
	test("CANARY: a planted secret-named env var outside the allowlist is unreadable in the sandbox", async () => {
		if (!HAS_BWRAP) return;
		const canary = "canary-value-9f3e2a";
		const runner = createSandboxRunner(baseConfig, {
			PATH: process.env.PATH ?? "/usr/bin",
			TREX_CANARY_SECRET: canary,
			MUSE_OAUTH_TOKEN: "provider-credential-must-not-leak",
		});
		const result = await runner(["bun", scriptFile("console.log(JSON.stringify(process.env))")], {
			cwd: process.cwd(),
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout).not.toContain(canary);
		expect(result.stdout).not.toContain("provider-credential-must-not-leak");
		expect(result.stdout).not.toContain("TREX_CANARY_SECRET");
		expect(result.envNames).toEqual(["PATH"]);
		expect(result.envStripped).toBe(2);
	});

	test("a non-allowlisted executable is refused before spawn", async () => {
		const runner = createSandboxRunner(baseConfig, {});
		await expect(runner(["ruby", "-v"], { cwd: process.cwd() })).rejects.toBeInstanceOf(
			SandboxRefusal,
		);
	});

	test("F31: path-form executable is refused before spawn", async () => {
		const runner = createSandboxRunner(baseConfig, pathEnv);
		await expect(runner(["./bun", "-v"], { cwd: process.cwd() })).rejects.toBeInstanceOf(SandboxRefusal);
		await expect(runner(["/tmp/evil/bun", "-v"], { cwd: process.cwd() })).rejects.toBeInstanceOf(SandboxRefusal);
	});

	test("inline-code interpreter flags are refused (allowlist is not a boundary)", async () => {
		const runner = createSandboxRunner(baseConfig, pathEnv);
		await expect(
			runner(["bun", "-e", "console.log(1)"], { cwd: process.cwd() }),
		).rejects.toBeInstanceOf(SandboxRefusal);
	});

	test("the wall-clock budget kills a runaway command", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner({ ...baseConfig, timeoutMs: 200 }, pathEnv);
		const result = await runner(["bun", scriptFile("setTimeout(() => {}, 30_000)")], {
			cwd: process.cwd(),
		});
		expect(result.timedOut).toBe(true);
		expect(result.durationMs).toBeLessThan(10_000);
	});

	test("the memory budget kills a command whose RSS exceeds it", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner(
			{ ...baseConfig, maxMemoryMb: 4, timeoutMs: 15_000 },
			pathEnv,
		);
		const result = await runner(["bun", scriptFile("setTimeout(() => {}, 30_000)")], {
			cwd: process.cwd(),
		});
		expect(result.memoryEnforced).toBe(true);
		expect(result.memoryExceeded).toBe(true);
	});

	test("the output cap discards excess incrementally and flags outputExceeded", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner({ ...baseConfig, maxOutputBytes: 1_024 }, pathEnv);
		const result = await runner(
			["bun", scriptFile('process.stdout.write("x".repeat(200_000))')],
			{ cwd: process.cwd() },
		);
		expect(result.outputExceeded).toBe(true);
		expect(result.stdout.length).toBeLessThanOrEqual(1_024);
	});

	test("a self-SIGKILL run records the signal (never an env gap)", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner(baseConfig, pathEnv);
		const result = await runner(["bun", scriptFile('process.kill(process.pid, "SIGKILL")')], { cwd: process.cwd() });
		expect(result.exitCode).toBeNull();
		expect(result.signal).toBe("SIGKILL");
	});

	test("timeout kills the whole process group, not just the direct child", async () => {
		if (!HAS_BWRAP) return;
		const dir = mkdtempSync(join(tmpdir(), "trex-sandbox-group-"));
		const marker = join(dir, "grandchild-survived");
		const grandchild = scriptFile(
			`setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); }, 600); setTimeout(() => {}, 30_000);`,
		);
		const parent = scriptFile(
			`import { spawn } from "node:child_process"; spawn("bun", [${JSON.stringify(grandchild)}], { stdio: "ignore" }); setTimeout(() => {}, 30_000);`,
		);
		const runner = createSandboxRunner({ ...baseConfig, timeoutMs: 200 }, pathEnv);
		const result = await runner(["bun", parent], { cwd: process.cwd() });
		expect(result.timedOut).toBe(true);
		await new Promise((r) => setTimeout(r, 1_000));
		expect(existsSync(marker)).toBe(false);
	});
});
