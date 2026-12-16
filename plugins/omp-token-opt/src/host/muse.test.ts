import { afterEach, describe, expect, test } from "bun:test";
import { ALL_FLAGS_OFF } from "../flags.ts";
import { drainCleanups, useHome } from "../index-test-helpers.ts";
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

	test("UserPromptSubmit prints nothing while graphPointer is off", async () => {
		useHome();
		const out = await runMuseHook(
			{ hook_event_name: "UserPromptSubmit", session_id: "s", cwd: process.cwd() },
			deps(),
		);
		expect(out).toBeNull();
	});
});
