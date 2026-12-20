// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeShip, tightenShip } from "../config/ship.ts";
import { userConfigPath } from "../config.ts";
import { buildMusePrompt } from "../muse/complete.ts";
import { OPENROUTER_REVIEW_MODEL, isOpenRouterModelId } from "../muse/types.ts";
import { DEFAULT_SHIP_CONFIG, REVIEWERS, type Run, type RunResult } from "../ship/types.ts";
import { runControl } from "../uplift/commands.ts";
import {
	OMP_FILE_INSTRUCTION,
	OMP_OPENROUTER_DEFAULT_MODEL,
	createOmpOpenRouterCompleter,
} from "./omp-openrouter.ts";

const KEY = "sk-or-v1-testkey";
const MODEL = "meta/muse-ember-1.1:free";

function fakeRun(reply: RunResult): {
	run: Run;
	calls: { argv: string[]; env: Record<string, string | undefined> }[];
} {
	const calls: { argv: string[]; env: Record<string, string | undefined> }[] = [];
	const run: Run = (argv, opts) => {
		calls.push({ argv, env: opts?.env ?? {} });
		return reply;
	};
	return { run, calls };
}

const ok = (stdout: string): RunResult => ({ exitCode: 0, stdout, stderr: "" });

describe("createOmpOpenRouterCompleter", () => {
	test("pins openrouter/<model> and --thinking max in argv, delivers the prompt as an @file (never argv), and parses {text}", async () => {
		const calls: { argv: string[]; env: Record<string, string | undefined> }[] = [];
		let payloadSeen: string | undefined;
		let payloadMode = -1;
		const run: Run = (argv, opts) => {
			calls.push({ argv, env: opts?.env ?? {} });
			const ref = argv.find((a) => a.startsWith("@"));
			if (ref) {
				payloadSeen = readFileSync(ref.slice(1), "utf8");
				payloadMode = statSync(ref.slice(1)).mode & 0o777;
			}
			return ok(JSON.stringify({ text: "omp-ok" }));
		};
		const completer = createOmpOpenRouterCompleter({
			model: MODEL,
			env: { OPENROUTER_API_KEY: KEY },
			run,
		});
		expect(await completer("sys", "usr")).toBe("omp-ok");
		expect(calls).toHaveLength(1);
		const call = calls[0] as { argv: string[]; env: Record<string, string | undefined> };
		const ref = call.argv.find((a) => a.startsWith("@")) as string;
		expect(call.argv).toEqual([
			"omp",
			"-p",
			OMP_FILE_INSTRUCTION,
			ref,
			"--mode",
			"json",
			"--no-session",
			"--no-tools",
			"--model",
			`openrouter/${MODEL}`,
			"--thinking",
			"max",
			"--approval-mode",
			"yolo",
		]);
		// E2BIG invariant: the payload is the @file's content; argv carries
		// only the instruction and the path, and the file is gone afterwards.
		expect(payloadSeen).toBe(buildMusePrompt("sys", "usr"));
		expect(payloadMode).toBe(0o600);
		expect(existsSync(ref.slice(1))).toBe(false);
		for (const arg of call.argv) expect(arg.length).toBeLessThan(1024);
		expect(call.env.OPENROUTER_API_KEY).toBe(KEY);
		expect(call.env.ULTRATHINK_CHILD).toBe("1");
	});

	test("{result}/{message} replies and JSONL streams parse (last wins)", async () => {
		for (const [stdout, expected] of [
			[JSON.stringify({ result: "r-ok" }), "r-ok"],
			[JSON.stringify({ message: "m-ok" }), "m-ok"],
			[`${JSON.stringify({ text: "first" })}\n${JSON.stringify({ text: "last" })}\n`, "last"],
		] as const) {
			const { run } = fakeRun(ok(stdout));
			const completer = createOmpOpenRouterCompleter({
				model: MODEL,
				env: { OPENROUTER_API_KEY: KEY },
				run,
			});
			expect(await completer("s", "u")).toBe(expected);
		}
	});

	test("real omp --mode json nesting: assistant text parts win over user echo and thinking", async () => {
		const reply = '{"score":5,"comments":[]}';
		const userEcho = { role: "user", content: [{ type: "text", text: "USER PROMPT ECHO" }] };
		const assistant = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "SECRET THINKING", text: "SECRET THINKING" },
				{ type: "text", text: reply },
			],
		};
		const lines = [
			{ type: "message_start", message: userEcho },
			{ type: "message_end", message: assistant },
			{ type: "turn_end", message: assistant },
			{ type: "agent_end", messages: [userEcho, assistant] },
		];
		const stdout = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
		const { run } = fakeRun(ok(stdout));
		const completer = createOmpOpenRouterCompleter({
			model: MODEL,
			env: { OPENROUTER_API_KEY: KEY },
			run,
		});
		const result = await completer("s", "u");
		expect(result).toBe(reply);
		expect(result).not.toContain("USER PROMPT ECHO");
		expect(result).not.toContain("SECRET THINKING");
	});

	test("agent_end-only streams and split text parts parse; thinking-only fails closed", async () => {
		const userEcho = { role: "user", content: [{ type: "text", text: "USER PROMPT ECHO" }] };
		const split = {
			type: "agent_end",
			messages: [
				userEcho,
				{
					role: "assistant",
					content: [
						{ type: "text", text: '{"score":' },
						{ type: "thinking", thinking: "SECRET THINKING", text: "SECRET THINKING" },
						{ type: "text", text: '5,"comments":[]}' },
					],
				},
			],
		};
		{
			const { run } = fakeRun(ok(JSON.stringify(split)));
			const completer = createOmpOpenRouterCompleter({
				model: MODEL,
				env: { OPENROUTER_API_KEY: KEY },
				run,
			});
			// A single JSON value (not JSONL): exercises the messages scan on the whole-value path too.
			expect(await completer("s", "u")).toBe('{"score":5,"comments":[]}');
		}
		const thinkingOnly = {
			type: "agent_end",
			messages: [
				userEcho,
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "SECRET THINKING", text: "SECRET THINKING" }],
				},
			],
		};
		const { run } = fakeRun(ok(`${JSON.stringify(thinkingOnly)}\n`));
		const completer = createOmpOpenRouterCompleter({
			model: MODEL,
			env: { OPENROUTER_API_KEY: KEY },
			run,
		});
		await expect(completer("s", "u")).rejects.toThrow(/no completion text/);
	});

	const SENTINEL = "PROMPT ECHO SENTINEL";
	const jsonl = (events: unknown[]): string => events.map((e) => JSON.stringify(e)).join("\n");
	const userEvent = {
		type: "message_start",
		message: { role: "user", content: [{ type: "text", text: SENTINEL }] },
	};
	const failure = async (reply: RunResult): Promise<string> => {
		const { run } = fakeRun(reply);
		const completer = createOmpOpenRouterCompleter({
			model: MODEL,
			env: { OPENROUTER_API_KEY: KEY },
			run,
		});
		return completer("s", "u").then(
			() => "",
			(error: Error) => error.message,
		);
	};

	test("a stream ending in an assistant error names the stop reason and message, never the prompt echo", async () => {
		const error = await failure(
			ok(
				jsonl([
					{ type: "agent_start" },
					userEvent,
					{
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "error",
							errorMessage: "402 Payment Required: free tier exhausted",
							content: [],
						},
					},
				]),
			),
		);
		expect(error).toContain("no completion text: error: 402 Payment Required: free tier exhausted");
		expect(error).not.toContain(SENTINEL);
	});

	test("an error message that echoes the key is redacted", async () => {
		const error = await failure(
			ok(
				jsonl([
					{
						type: "message_end",
						message: { role: "assistant", stopReason: "error", errorMessage: `401 bad key ${KEY}` },
					},
				]),
			),
		);
		expect(error).toContain("401 bad key");
		expect(error).not.toContain(KEY);
	});

	test("a stream with no assistant reply lists the event types, not the prompt echo", async () => {
		const error = await failure(
			ok(jsonl([{ type: "agent_start" }, { type: "turn_start" }, userEvent])),
		);
		expect(error).toContain(
			"no assistant reply in the event stream (events: agent_start, turn_start, message_start)",
		);
		expect(error).not.toContain(SENTINEL);
	});

	test("a non-zero exit with empty stderr reports the stream's failure, not its head", async () => {
		const stream = jsonl([
			userEvent,
			{
				type: "agent_end",
				messages: [{ role: "assistant", stopReason: "error", errorMessage: "429 rate limited" }],
			},
		]);
		const error = await failure({ exitCode: 1, stdout: stream, stderr: "" });
		expect(error).toContain("exit 1 error: 429 rate limited");
		expect(error).not.toContain(SENTINEL);
	});

	test("a missing or blank key fails before any spawn", async () => {
		for (const env of [{}, { OPENROUTER_API_KEY: "   " }, { ULTRATHINK_OPENROUTER_KEY: "" }]) {
			const { run, calls } = fakeRun(ok(JSON.stringify({ text: "never" })));
			const completer = createOmpOpenRouterCompleter({ model: MODEL, env, run });
			await expect(completer("s", "u")).rejects.toThrow(/OPENROUTER_API_KEY/);
			expect(calls).toHaveLength(0);
		}
	});

	test("ULTRATHINK_OPENROUTER_KEY is passed to the child as OPENROUTER_API_KEY", async () => {
		const { run, calls } = fakeRun(ok(JSON.stringify({ text: "ok" })));
		const completer = createOmpOpenRouterCompleter({
			model: MODEL,
			env: { ULTRATHINK_OPENROUTER_KEY: KEY },
			run,
		});
		expect(await completer("s", "u")).toBe("ok");
		expect((calls[0] as { env: Record<string, string | undefined> }).env.OPENROUTER_API_KEY).toBe(
			KEY,
		);
	});

	test("an invalid model id fails closed before any spawn", async () => {
		const { run, calls } = fakeRun(ok(JSON.stringify({ text: "never" })));
		const completer = createOmpOpenRouterCompleter({
			model: "not-a-model",
			env: { OPENROUTER_API_KEY: KEY },
			run,
		});
		await expect(completer("s", "u")).rejects.toThrow(/invalid OpenRouter model id/);
		expect(calls).toHaveLength(0);
	});

	test("empty or unparseable replies fail closed", async () => {
		for (const stdout of ["", "plain text, not json", JSON.stringify({ other: 1 })]) {
			const { run } = fakeRun(ok(stdout));
			const completer = createOmpOpenRouterCompleter({
				model: MODEL,
				env: { OPENROUTER_API_KEY: KEY },
				run,
			});
			await expect(completer("s", "u")).rejects.toThrow(/no completion text/);
		}
	});

	test("top-level user-role records never surface as a reply", async () => {
		for (const stdout of [
			JSON.stringify({ role: "user", content: [{ type: "text", text: "echo" }] }),
			JSON.stringify({ role: "user", text: "echo" }),
		]) {
			const { run } = fakeRun(ok(stdout));
			const completer = createOmpOpenRouterCompleter({
				model: MODEL,
				env: { OPENROUTER_API_KEY: KEY },
				run,
			});
			await expect(completer("s", "u")).rejects.toThrow(/no completion text/);
		}
		const { run } = fakeRun(ok(JSON.stringify({ role: "assistant", text: "hello" })));
		const completer = createOmpOpenRouterCompleter({
			model: MODEL,
			env: { OPENROUTER_API_KEY: KEY },
			run,
		});
		expect(await completer("s", "u")).toBe("hello");
	});

	test("top-level thinking records never surface as a reply", async () => {
		for (const stdout of [
			JSON.stringify({ type: "thinking", text: "inner monologue" }),
			JSON.stringify({ type: "thinking", result: "inner monologue" }),
		]) {
			const { run } = fakeRun(ok(stdout));
			const completer = createOmpOpenRouterCompleter({
				model: MODEL,
				env: { OPENROUTER_API_KEY: KEY },
				run,
			});
			await expect(completer("s", "u")).rejects.toThrow(/no completion text/);
		}
		const { run } = fakeRun(ok(JSON.stringify({ role: "assistant", text: "hello" })));
		const completer = createOmpOpenRouterCompleter({
			model: MODEL,
			env: { OPENROUTER_API_KEY: KEY },
			run,
		});
		expect(await completer("s", "u")).toBe("hello");
	});

	test("non-zero exit fails with the exit code and never echoes the key", async () => {
		const { run } = fakeRun({ exitCode: 3, stdout: "", stderr: `boom ${KEY}` });
		const completer = createOmpOpenRouterCompleter({
			model: MODEL,
			env: { OPENROUTER_API_KEY: KEY },
			run,
		});
		const error = await completer("s", "u").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain("exit 3");
		expect(message).not.toContain(KEY);
	});

	test("the default model matches the ship default and the shared review default", () => {
		expect(OMP_OPENROUTER_DEFAULT_MODEL).toBe(MODEL);
		expect(OMP_OPENROUTER_DEFAULT_MODEL).toBe(OPENROUTER_REVIEW_MODEL);
		expect(DEFAULT_SHIP_CONFIG.openrouterModel).toBe(MODEL);
		expect(isOpenRouterModelId(MODEL)).toBe(true);
	});
});

describe("ship.openrouterModel config", () => {
	test("mergeShip accepts a valid id, defaults when absent, rejects invalid ids", () => {
		expect(
			mergeShip({ openrouterModel: "other-vendor/other-model:fast" }, DEFAULT_SHIP_CONFIG)
				.openrouterModel,
		).toBe("other-vendor/other-model:fast");
		expect(mergeShip({}, DEFAULT_SHIP_CONFIG).openrouterModel).toBe(MODEL);
		expect(mergeShip(undefined, DEFAULT_SHIP_CONFIG).openrouterModel).toBe(MODEL);
		expect(() => mergeShip({ openrouterModel: "not-a-model" }, DEFAULT_SHIP_CONFIG)).toThrow(
			/ship\.openrouterModel/,
		);
		expect(() => mergeShip({ openrouterModel: 42 }, DEFAULT_SHIP_CONFIG)).toThrow(
			/ship\.openrouterModel/,
		);
		expect(() => mergeShip({ openrouterModel: "  " }, DEFAULT_SHIP_CONFIG)).toThrow(
			/ship\.openrouterModel/,
		);
	});

	test("mergeShip accepts the hierarchy reviewer and rejects unknown reviewers", () => {
		expect(REVIEWERS).toContain("hierarchy");
		expect(mergeShip({ reviewer: "hierarchy" }, DEFAULT_SHIP_CONFIG).reviewer).toBe("hierarchy");
		expect(() => mergeShip({ reviewer: "bogus" }, DEFAULT_SHIP_CONFIG)).toThrow(/ship\.reviewer/);
	});

	test("tightenShip keeps the user value: a project layer cannot redirect the model", () => {
		const base = { ...DEFAULT_SHIP_CONFIG, openrouterModel: "user-vendor/user-model" };
		expect(
			tightenShip({ openrouterModel: "project-vendor/project-model" }, base).openrouterModel,
		).toBe("user-vendor/user-model");
		expect(tightenShip(undefined, base).openrouterModel).toBe("user-vendor/user-model");
	});
});

describe("review model chat command", () => {
	let root: string;
	let cwd: string;
	let stateDir: string;
	let savedEnv: Record<string, string | undefined>;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "ultrathink-review-model-"));
		cwd = join(root, "repo");
		stateDir = join(root, "state");
		savedEnv = {
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
			CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
			ULTRATHINK_REVIEW_MODEL: process.env.ULTRATHINK_REVIEW_MODEL,
		};
		process.env.XDG_CONFIG_HOME = join(root, "xdg");
		process.env.CLAUDE_CONFIG_DIR = join(root, "claude-home");
		delete process.env.ULTRATHINK_REVIEW_MODEL;
	});

	afterEach(() => {
		for (const [name, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});

	test("no argument prints the current model", async () => {
		const text = await runControl(["review", "model"], { stateDir, cwd });
		expect(text).toContain(MODEL);
		expect(text).toContain("Effective:");
	});

	test("a valid argument persists to the user config only, preserving other keys", async () => {
		const path = userConfigPath(process.env);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, JSON.stringify({ keep: 1, ship: { enabled: true } }));
		const text = await runControl(["review", "model", "Other-Vendor/Model:Fast"], {
			stateDir,
			cwd,
		});
		expect(text).toContain(`${MODEL} -> Other-Vendor/Model:Fast`);
		const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		expect(saved.keep).toBe(1);
		expect(saved.ship).toEqual({ enabled: true, openrouterModel: "Other-Vendor/Model:Fast" });
		expect(existsSync(join(cwd, ".claude", "ultrathink.json"))).toBe(false);
	});

	test("an invalid argument is rejected and nothing is written", async () => {
		const text = await runControl(["review", "model", "not-a-model"], { stateDir, cwd });
		expect(text).toContain("Usage: review model");
		expect(text).toContain("nothing was changed");
		expect(existsSync(userConfigPath(process.env))).toBe(false);
	});

	test("extra arguments are a usage error and nothing is written", async () => {
		const text = await runControl(["review", "model", MODEL, "extra"], { stateDir, cwd });
		expect(text).toBe("Usage: review model [<vendor/model[:variant]>]");
		expect(existsSync(userConfigPath(process.env))).toBe(false);
	});

	test("ULTRATHINK_REVIEW_MODEL is noted as the effective override", async () => {
		process.env.ULTRATHINK_REVIEW_MODEL = "openrouter:env-vendor/env-model:free";
		const text = await runControl(["review", "model"], { stateDir, cwd });
		expect(text).toContain(MODEL);
		expect(text).toContain("env-vendor/env-model:free");
		expect(text).toContain("ULTRATHINK_REVIEW_MODEL overrides");
	});
});

describe("ship.claudeApiBudgetTokens config", () => {
	test("defaults to 0 (inert), accepts a non-negative integer, rejects anything else", () => {
		expect(DEFAULT_SHIP_CONFIG.claudeApiBudgetTokens).toBe(0);
		expect(mergeShip({}, DEFAULT_SHIP_CONFIG).claudeApiBudgetTokens).toBe(0);
		expect(
			mergeShip({ claudeApiBudgetTokens: 250000 }, DEFAULT_SHIP_CONFIG).claudeApiBudgetTokens,
		).toBe(250000);
		expect(() => mergeShip({ claudeApiBudgetTokens: -1 }, DEFAULT_SHIP_CONFIG)).toThrow(
			/ship\.claudeApiBudgetTokens/,
		);
		expect(() => mergeShip({ claudeApiBudgetTokens: 1.5 }, DEFAULT_SHIP_CONFIG)).toThrow(
			/ship\.claudeApiBudgetTokens/,
		);
		expect(() => mergeShip({ claudeApiBudgetTokens: "250000" }, DEFAULT_SHIP_CONFIG)).toThrow(
			/ship\.claudeApiBudgetTokens/,
		);
	});

	test("tightenShip keeps the user value: a project layer cannot raise the spend cap", () => {
		const base = { ...DEFAULT_SHIP_CONFIG, claudeApiBudgetTokens: 1000 };
		expect(tightenShip({ claudeApiBudgetTokens: 999999 }, base).claudeApiBudgetTokens).toBe(1000);
		expect(tightenShip(undefined, base).claudeApiBudgetTokens).toBe(1000);
	});
});
