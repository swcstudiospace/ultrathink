// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildMusePrompt } from "../muse/complete.ts";
import type { Run, RunResult } from "../ship/types.ts";
import {
	QWEN_REVIEW_EFFORT,
	QWEN_REVIEW_MODEL,
	QWEN_REVIEW_MODEL_ENV,
	QWEN_STDIN_INSTRUCTION,
	createQwenCompleter,
	resolveQwenReviewModel,
} from "./qwen.ts";

const SECRET = "qwen-test-secret-value";

interface SeenCall {
	argv: string[];
	env: Record<string, string | undefined>;
	stdin: string | undefined;
	configDir: string;
	settings: unknown;
	settingsMode: number;
	dirMode: number;
}

function fakeRun(reply: RunResult): { run: Run; calls: SeenCall[] } {
	const calls: SeenCall[] = [];
	const run: Run = (argv, opts) => {
		const env = opts?.env ?? {};
		const configDir = env.QWEN_CONFIG_DIR ?? "";
		let settings: unknown;
		let settingsMode = -1;
		let dirMode = -1;
		if (configDir) {
			settings = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8")) as unknown;
			settingsMode = statSync(join(configDir, "settings.json")).mode & 0o777;
			dirMode = statSync(configDir).mode & 0o777;
		}
		calls.push({ argv, env, stdin: opts?.stdin, configDir, settings, settingsMode, dirMode });
		return reply;
	};
	return { run, calls };
}

const ok = (stdout: string): RunResult => ({ exitCode: 0, stdout, stderr: "" });

describe("createQwenCompleter", () => {
	test("pins model/effort in argv and the scratch settings, delivers the prompt on stdin (never argv), cleans up", async () => {
		const { run, calls } = fakeRun(ok(JSON.stringify({ result: "qwen-ok" })));
		const completer = createQwenCompleter({ run, env: {} });
		expect(await completer("sys", "usr")).toBe("qwen-ok");
		expect(calls).toHaveLength(1);
		const call = calls[0] as SeenCall;
		expect(call.argv).toEqual([
			"qwen",
			"-m",
			QWEN_REVIEW_MODEL,
			"-o",
			"json",
			"--approval-mode",
			"plan",
			"-p",
			QWEN_STDIN_INSTRUCTION,
		]);
		// E2BIG invariant: the payload travels on stdin; no argv element
		// carries any part of it.
		expect(call.stdin).toBe(buildMusePrompt("sys", "usr"));
		for (const arg of call.argv) {
			expect(arg).not.toContain("sys");
			expect(arg.length).toBeLessThan(1024);
		}
		expect(call.settings).toEqual({
			model: { name: QWEN_REVIEW_MODEL, reasoningEffort: QWEN_REVIEW_EFFORT },
		});
		expect(call.dirMode).toBe(0o700);
		expect(call.settingsMode).toBe(0o600);
		expect(existsSync(call.configDir)).toBe(false);
	});

	test("custom bin/model/effort reach argv and settings", async () => {
		const { run, calls } = fakeRun(ok("plain reply"));
		const completer = createQwenCompleter({
			bin: "qwen-custom",
			model: "qwen3.8-max",
			reasoningEffort: "high",
			run,
			env: {},
		});
		expect(await completer("s", "u")).toBe("plain reply");
		const call = calls[0] as SeenCall;
		expect(call.argv[0]).toBe("qwen-custom");
		expect(call.argv).toContain("qwen3.8-max");
		expect(call.settings).toEqual({ model: { name: "qwen3.8-max", reasoningEffort: "high" } });
	});

	test("{response} and plain-text replies parse", async () => {
		const viaResponse = fakeRun(ok(JSON.stringify({ response: "resp-ok" })));
		expect(await createQwenCompleter({ run: viaResponse.run, env: {} })("s", "u")).toBe("resp-ok");
		const viaPlain = fakeRun(ok("  plain-ok\n"));
		expect(await createQwenCompleter({ run: viaPlain.run, env: {} })("s", "u")).toBe("plain-ok");
	});

	test("the event array current CLIs print: the last result event is the reply", async () => {
		// Shape captured from qwen 0.28.6 `-o json`: init, assistant turns, then one result event.
		const events = [
			{ type: "system", subtype: "init", session_id: "s1" },
			{ type: "assistant", message: { content: [{ type: "text", text: "thinking" }] } },
			{ type: "result", subtype: "success", is_error: false, result: '{"score":5,"comments":[]}' },
		];
		const { run } = fakeRun(ok(JSON.stringify(events)));
		expect(await createQwenCompleter({ run, env: {} })("s", "u")).toBe('{"score":5,"comments":[]}');
	});

	test("an error result event leads the failure with its message, redacted, never as a reply", async () => {
		const events = [
			{ type: "system", subtype: "init" },
			{
				type: "result",
				subtype: "error_during_execution",
				is_error: true,
				duration_ms: 0,
				error: { message: `token refresh rejected for ${SECRET}` },
			},
		];
		const { run } = fakeRun(ok(JSON.stringify(events)));
		const error = await createQwenCompleter({ run, env: { QWEN_API_KEY: SECRET } })("s", "u").catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message.startsWith("qwen review failed: token refresh rejected")).toBe(true);
		expect(message).not.toContain(SECRET);
	});

	test("an event array with no usable result event fails closed", async () => {
		for (const events of [
			[],
			[{ type: "system", subtype: "init" }],
			[{ type: "result", subtype: "success", is_error: false, result: "  " }],
		]) {
			const { run } = fakeRun(ok(JSON.stringify(events)));
			await expect(createQwenCompleter({ run, env: {} })("s", "u")).rejects.toThrow(
				/no completion text/,
			);
		}
	});

	test("empty or shape-less replies fail closed", async () => {
		for (const stdout of ["", "   \n", JSON.stringify({}), JSON.stringify({ other: "x" })]) {
			const { run } = fakeRun(ok(stdout));
			await expect(createQwenCompleter({ run, env: {} })("s", "u")).rejects.toThrow(
				/no completion text/,
			);
		}
	});

	test("child env carries the marker and auth vars only, never unrelated secrets", async () => {
		const { run, calls } = fakeRun(ok("ok"));
		const completer = createQwenCompleter({
			run,
			env: {
				QWEN_API_KEY: SECRET,
				OPENAI_API_KEY: "openai-test-key",
				QWEN_UNRELATED_SECRET: "not-auth",
				OPENROUTER_API_KEY: "or-test-key",
				SOME_OTHER_SECRET: "must-not-pass",
				AI_GATEWAY_API_KEY: "jev-must-not-pass",
			},
		});
		expect(await completer("s", "u")).toBe("ok");
		const env = (calls[0] as SeenCall).env;
		expect(env.ULTRATHINK_CHILD).toBe("1");
		expect(env.QWEN_API_KEY).toBe(SECRET);
		expect(env.OPENAI_API_KEY).toBe("openai-test-key");
		expect(env.QWEN_UNRELATED_SECRET).toBeUndefined();
		expect(env.OPENROUTER_API_KEY).toBe("or-test-key");
		expect(env.QWEN_CONFIG_DIR).toBeTruthy();
		expect(env.SOME_OTHER_SECRET).toBeUndefined();
		expect(env.AI_GATEWAY_API_KEY).toBeUndefined();
	});

	test("non-zero exit fails with the exit code and never echoes a secret", async () => {
		const { run } = fakeRun({
			exitCode: 1,
			stdout: "",
			stderr: `boom ${SECRET} and ghp_1234567890abcdefghijklmn`,
		});
		const completer = createQwenCompleter({ run, env: { QWEN_API_KEY: SECRET } });
		const error = await completer("s", "u").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain("exit 1");
		expect(message).not.toContain(SECRET);
		expect(message).not.toContain("ghp_1234567890abcdefghijklmn");
	});

	test("a spawn throw is wrapped and redacted", async () => {
		const run: Run = () => {
			throw new Error(`spawn qwen failed ${SECRET}`);
		};
		const completer = createQwenCompleter({ run, env: { OPENAI_API_KEY: SECRET } });
		const error = await completer("s", "u").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("spawn failed");
		expect((error as Error).message).not.toContain(SECRET);
	});
});

describe("resolveQwenReviewModel", () => {
	test("defaults to the pinned model; env override and explicit argument win in that order", () => {
		expect(resolveQwenReviewModel({})).toBe(QWEN_REVIEW_MODEL);
		expect(resolveQwenReviewModel({ [QWEN_REVIEW_MODEL_ENV]: " qwen3.8-flash " })).toBe(
			"qwen3.8-flash",
		);
		expect(resolveQwenReviewModel({ [QWEN_REVIEW_MODEL_ENV]: "qwen3.8-flash" }, "qwen-plus")).toBe(
			"qwen-plus",
		);
		expect(resolveQwenReviewModel({ [QWEN_REVIEW_MODEL_ENV]: "   " })).toBe(QWEN_REVIEW_MODEL);
	});

	test("a malformed id throws naming the variable instead of reaching argv", () => {
		expect(() => resolveQwenReviewModel({ [QWEN_REVIEW_MODEL_ENV]: "qwen flash; rm -rf" })).toThrow(
			/ULTRATHINK_QWEN_REVIEW_MODEL/,
		);
	});
});
