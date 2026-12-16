import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_FLAGS_OFF } from "../flags.ts";
import { drainCleanups, tempDir, useHome } from "../index-test-helpers.ts";
import { GRAPH_POINTER } from "../pointer.ts";
import { MUSE_CAPABILITIES, runMuseHook } from "./muse.ts";

afterEach(drainCleanups);

const deps = (flags = {}) => ({
	flags: { ...ALL_FLAGS_OFF, ...flags },
	rtkBinary: () => "/fake/rtk",
	rtkExtensionPresent: () => false,
});

describe("muse binding", () => {
	test("declares that Muse cannot replace a tool result or see provider requests", () => {
		expect(MUSE_CAPABILITIES.rewriteToolResult).toBe(false);
		expect(MUSE_CAPABILITIES.providerRequestHook).toBe(false);
		expect(MUSE_CAPABILITIES.rewriteToolInput).toBe(true);
		expect(MUSE_CAPABILITIES.inProcess).toBe(false);
	});

	test("an event the binding does not serve, or a malformed payload, prints nothing", async () => {
		useHome();
		expect(
			await runMuseHook({ hook_event_name: "PostToolUse", session_id: "s" }, deps()),
		).toBeNull();
		expect(
			await runMuseHook({ hook_event_name: "PreToolUse", tool_input: "ls" }, deps()),
		).toBeNull();
		expect(await runMuseHook({}, deps())).toBeNull();
	});

	test("PreToolUse for a non-shell tool prints nothing", async () => {
		useHome();
		const out = await runMuseHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "s",
				cwd: "/tmp",
				tool_name: "Read",
				tool_input: { path: "a.ts" },
			},
			deps(),
		);
		expect(out).toBeNull();
	});

	test("PreToolUse for a shell command never sets a permission decision", async () => {
		useHome();
		const out = await runMuseHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "s",
				cwd: "/tmp",
				tool_name: "Bash",
				tool_input: { command: "echo hi" },
			},
			deps(),
		);
		// Without a working rtk the command is left alone; if it is rewritten, only updatedInput may be present.
		if (out !== null)
			expect(Object.keys(out.hookSpecificOutput).sort()).toEqual(["hookEventName", "updatedInput"]);
	});

	test("PreToolUse for an rtk exit-3 rewrite asks for approval; exit 0 does not", async () => {
		useHome();
		const script = (code: number) => {
			const bin = join(tempDir("token-opt-muse-rtk-"), "rtk");
			writeFileSync(
				bin,
				`#!/bin/sh\nif [ "$1" = rewrite ]; then echo "rtk fake $2"; exit ${code}; fi\n`,
				{ mode: 0o755 },
			);
			return bin;
		};
		const payload = {
			hook_event_name: "PreToolUse",
			session_id: "s",
			cwd: "/tmp",
			tool_name: "Bash",
			tool_input: { command: "git status" },
		};
		expect(await runMuseHook(payload, { ...deps(), rtkBinary: () => script(3) })).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				updatedInput: { command: "rtk fake git status" },
				permissionDecision: "ask",
			},
		});
		expect(await runMuseHook(payload, { ...deps(), rtkBinary: () => script(0) })).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				updatedInput: { command: "rtk fake git status" },
			},
		});
	});

	test("a failing bun still exits 0 from both hook scripts", () => {
		const bin = tempDir("token-opt-muse-bin-");
		writeFileSync(join(bin, "bun"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
		for (const hook of ["muse-pre-tool", "muse-prompt"]) {
			const run = spawnSync(
				"sh",
				[fileURLToPath(new URL(`../../hooks/${hook}`, import.meta.url))],
				{ encoding: "utf8", env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } },
			);
			expect(run.status).toBe(0);
		}
	});

	test("UserPromptSubmit with graphPointer on injects only the pointer, not the submitted prompt", async () => {
		useHome();
		const cwd = tempDir("token-opt-muse-graph-");
		mkdirSync(join(cwd, "graphify-out"));
		writeFileSync(join(cwd, "graphify-out", "graph.json"), "{}");
		const out = await runMuseHook(
			{
				hook_event_name: "UserPromptSubmit",
				session_id: "s",
				cwd,
				prompt: "hello graph",
			},
			deps({ graphPointer: true }),
		);
		expect(out).toEqual({
			hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: GRAPH_POINTER },
		});
	});

	test("UserPromptSubmit prints nothing while graphPointer is off", async () => {
		useHome();
		const out = await runMuseHook(
			{ hook_event_name: "UserPromptSubmit", session_id: "s", cwd: process.cwd() },
			deps(),
		);
		expect(out).toBeNull();
	});
});
