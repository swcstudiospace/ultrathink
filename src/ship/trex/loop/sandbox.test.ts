// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { TrexSandboxConfig } from "./config.ts";
import { buildSandboxEnv, createSandboxRunner, SandboxRefusal } from "./sandbox.ts";

const baseConfig: TrexSandboxConfig = {
	timeoutMs: 10_000,
	maxMemoryMb: 1_024,
	maxOutputBytes: 65_536,
	envAllowlist: ["PATH"],
	commandAllowlist: ["bun"],
};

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
		const canary = "canary-value-9f3e2a";
		const runner = createSandboxRunner(baseConfig, {
			PATH: process.env.PATH ?? "/usr/bin",
			TREX_CANARY_SECRET: canary,
			MUSE_OAUTH_TOKEN: "provider-credential-must-not-leak",
		});
		const result = await runner(["bun", "-e", "console.log(JSON.stringify(process.env))"], {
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

	test("the wall-clock budget kills a runaway command", async () => {
		const runner = createSandboxRunner(
			{ ...baseConfig, timeoutMs: 200 },
			{ PATH: process.env.PATH ?? "" },
		);
		const result = await runner(["bun", "-e", "setTimeout(() => {}, 30_000)"], {
			cwd: process.cwd(),
		});
		expect(result.timedOut).toBe(true);
		expect(result.durationMs).toBeLessThan(10_000);
	});

	test("the memory budget kills a command whose RSS exceeds it", async () => {
		const runner = createSandboxRunner(
			{ ...baseConfig, maxMemoryMb: 4, timeoutMs: 15_000 },
			{ PATH: process.env.PATH ?? "" },
		);
		const result = await runner(["bun", "-e", "setTimeout(() => {}, 30_000)"], {
			cwd: process.cwd(),
		});
		// RSS polling is Linux /proc-based; on this CI host it is available.
		expect(result.memoryEnforced).toBe(true);
		expect(result.memoryExceeded).toBe(true);
	});
});
