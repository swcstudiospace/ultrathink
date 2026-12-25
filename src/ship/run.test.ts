// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { defaultRun } from "./run.ts";

describe("defaultRun", () => {
	test("a child that outlives its deadline is a failure with a reason, never a clean exit 1 with empty stderr", () => {
		const result = defaultRun(["sleep", "5"], { timeoutMs: 100 });
		expect(result.exitCode).not.toBe(0);
		expect(result.exitCode).not.toBe(1);
		expect(result.stderr.trim()).not.toBe("");
	});

	test("an exact env reaches the child with nothing inherited", () => {
		process.env.PARENT_ONLY_PROBE = "parent";
		try {
			const printed = ["/bin/sh", "-c", `printf "%s|%s" "$PARENT_ONLY_PROBE" "$ONLY"`];
			expect(defaultRun(printed, { env: { ONLY: "x" }, exactEnv: true }).stdout).toBe("|x");
		} finally {
			delete process.env.PARENT_ONLY_PROBE;
		}
	});

	test("a child inherits no review-leg key, and gets one only when its caller passes it", () => {
		const names = [
			"ANTHROPIC_API_KEY",
			"DEEPSEEK_API_KEY",
			"OPENROUTER_API_KEY",
			"ULTRATHINK_OPENROUTER_KEY",
			"AI_GATEWAY_API_KEY",
			"MUSE_PANEL_SECRET",
			"MUSE_OAUTH_TOKEN",
			"MUSE_AUTH_JSON",
			"QWEN_API_KEY",
			"OPENAI_API_KEY",
		];
		const saved = names.map((name) => [name, process.env[name]] as const);
		const printed = ["sh", "-c", `printf "%s|" ${names.map((name) => `"$${name}"`).join(" ")}`];
		try {
			for (const name of names) process.env[name] = `parent-${name}`;
			expect(defaultRun(printed).stdout).toBe("||||||||||");
			expect(defaultRun(printed, { env: { OPENROUTER_API_KEY: "leg-key" } }).stdout).toBe(
				"||leg-key||||||||",
			);
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	test("a child killed by a signal is a failure with a reason, never a clean exit 1 with empty stderr", () => {
		const result = defaultRun(["sh", "-c", "kill -9 $$"]);
		expect(result.exitCode).not.toBe(0);
		expect(result.exitCode).not.toBe(1);
		expect(result.stderr.trim()).not.toBe("");
	});
});
