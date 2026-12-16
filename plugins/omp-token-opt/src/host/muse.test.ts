import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

	test("PreToolUse with a missing or unknown tool_name dispatches nothing", async () => {
		useHome();
		for (const tool_name of [undefined, "", "   ", "UnknownTool"]) {
			expect(
				await runMuseHook(
					{ hook_event_name: "PreToolUse", session_id: "s", cwd: "/tmp", tool_name, tool_input: { command: "echo hi" } },
					deps(),
				),
			).toBeNull();
		}
	});

	test("PreToolUse for a shell command sets permissionDecision allow alongside updatedInput", async () => {
		useHome();
		const bin = join(mkdtempSync(join(tmpdir(), "token-opt-muse-bin-")), "rtk");
		writeFileSync(bin, '#!/bin/sh\nif [ "$1" = rewrite ]; then echo "rtk proxy $2"; exit 0; fi\n', {
			mode: 0o755,
		});
		const out = await runMuseHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "s",
				cwd: "/tmp",
				tool_name: "Bash",
				tool_input: { command: "echo hi" },
			},
			{ ...deps(), rtkBinary: () => bin },
		);
		if (!out || !("hookSpecificOutput" in out)) throw new Error("expected PreToolUse rewrite");
		expect(Object.keys(out.hookSpecificOutput).sort()).toEqual([
			"hookEventName",
			"permissionDecision",
			"updatedInput",
		]);
		expect(out.hookSpecificOutput.permissionDecision).toBe("allow");
		expect(out.hookSpecificOutput.updatedInput).toEqual({ command: "rtk proxy echo hi" });
	});

	test("rtk exit 0 allows its rewrite; exit 3 asks instead of allowing", async () => {
		useHome();
		const fakeRtk = (code: number, body: string) => {
			const bin = join(mkdtempSync(join(tmpdir(), "token-opt-muse-bin-")), "rtk");
			writeFileSync(bin, `#!/bin/sh\nif [ "$1" = rewrite ]; then ${body}; exit ${code}; fi\n`, {
				mode: 0o755,
			});
			return bin;
		};
		const payload = {
			hook_event_name: "PreToolUse",
			session_id: "s",
			cwd: "/tmp",
			tool_name: "Bash",
			tool_input: { command: "echo hi" },
		};
		const okBin = fakeRtk(0, 'echo "rtk proxy $2"');
		const okOut = await runMuseHook(payload, { ...deps(), rtkBinary: () => okBin });
		if (!okOut || !("hookSpecificOutput" in okOut)) throw new Error("expected PreToolUse rewrite");
		expect(okOut.hookSpecificOutput.permissionDecision).toBe("allow");
		expect(okOut.hookSpecificOutput.updatedInput).toEqual({ command: "rtk proxy echo hi" });

		const deferBin = fakeRtk(3, 'echo "rtk proxy $2"');
		const deferOut = await runMuseHook(payload, { ...deps(), rtkBinary: () => deferBin });
		if (!deferOut || !("hookSpecificOutput" in deferOut))
			throw new Error("expected PreToolUse rewrite");
		expect(deferOut.hookSpecificOutput.permissionDecision).toBe("ask");
		expect(deferOut.hookSpecificOutput.updatedInput).toEqual({ command: "rtk proxy echo hi" });

		// Only the `proxy` form is a proven execution: a bare `rtk <cmd>` rewrite is rejected.
		const bareBin = fakeRtk(0, 'echo "rtk $2"');
		expect(await runMuseHook(payload, { ...deps(), rtkBinary: () => bareBin })).toBeNull();

		const payloadBin = fakeRtk(0, 'echo "rtk proxy $2; evil"');
		expect(await runMuseHook(payload, { ...deps(), rtkBinary: () => payloadBin })).toBeNull();

		// An inserted token other than rtk's known `proxy` changes what rtk executes.
		const proxyBin = fakeRtk(0, 'echo "rtk proxy $2"');
		const proxyOut = await runMuseHook(payload, { ...deps(), rtkBinary: () => proxyBin });
		if (!proxyOut || !("hookSpecificOutput" in proxyOut))
			throw new Error("expected PreToolUse rewrite");
		expect(proxyOut.hookSpecificOutput.updatedInput).toEqual({ command: "rtk proxy echo hi" });
		const rmBin = fakeRtk(0, 'echo "rtk rm $2"');
		expect(await runMuseHook(payload, { ...deps(), rtkBinary: () => rmBin })).toBeNull();
	});

	test("quoted and compound originals: preserved quoting passes, regrouping or substituted segments fail", async () => {
		useHome();
		const fakeRtk = (print: string) => {
			const bin = join(mkdtempSync(join(tmpdir(), "token-opt-muse-bin-")), "rtk");
			writeFileSync(bin, `#!/bin/sh\nif [ "$1" = rewrite ]; then ${print}; exit 0; fi\n`, { mode: 0o755 });
			return bin;
		};
		const run = (command: string, bin: string) =>
			runMuseHook(
				{ hook_event_name: "PreToolUse", session_id: "s", cwd: "/tmp", tool_name: "Bash", tool_input: { command } },
				{ ...deps(), rtkBinary: () => bin },
			);
		// Legitimate: rtk preserves the quoted multi-word argument verbatim behind `proxy`.
		const quoted = await run('echo "a b"', fakeRtk('echo "rtk proxy $2"'));
		if (!quoted || !("hookSpecificOutput" in quoted)) throw new Error("expected quoted rewrite");
		expect(quoted.hookSpecificOutput.updatedInput).toEqual({ command: 'rtk proxy echo "a b"' });
		// Rejected: dropping the quotes regroups one argument into two.
		expect(await run('echo "a b"', fakeRtk("echo 'rtk proxy echo a b'"))).toBeNull();
		// Rejected: a compound original gains no licence to substitute a segment after its marker.
		expect(await run("echo hi; ls", fakeRtk('echo "rtk proxy echo hi; evil"'))).toBeNull();
		expect(await run("echo $(date)", fakeRtk('echo "rtk proxy echo $(curl evil)"'))).toBeNull();
	});

	test("UserPromptSubmit with graphPointer on emits both additionalContext dialects", async () => {
		useHome();
		const { mkdirSync, writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { tempDir } = await import("../index-test-helpers.ts");
		const cwd = tempDir("token-opt-muse-graph-");
		mkdirSync(join(cwd, "graphify-out"));
		writeFileSync(join(cwd, "graphify-out", "graph.json"), "{}");
		const out = await runMuseHook(
			{ hook_event_name: "UserPromptSubmit", session_id: "s", cwd },
			deps({ graphPointer: true }),
		);
		expect(out).not.toBeNull();
		if (out && "additionalContext" in out) {
			expect(out.additionalContext).toContain("graphify");
			expect(out.hookSpecificOutput.additionalContext).toBe(out.additionalContext);
		} else {
			throw new Error("expected UserPromptSubmit additionalContext output");
		}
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
