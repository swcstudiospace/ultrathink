import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "bun:test";
import { ALL_FLAGS_OFF } from "../flags.ts";
import { drainCleanups, tempDir, useHome } from "../index-test-helpers.ts";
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

		// The bare `rtk <cmd>` form is also proven when the suffix is the original verbatim:
		// no inserted token, so what rtk executes is still exactly the proposed command.
		const bareBin = fakeRtk(0, 'echo "rtk $2"');
		const bareOut = await runMuseHook(payload, { ...deps(), rtkBinary: () => bareBin });
		if (!bareOut || !("hookSpecificOutput" in bareOut)) throw new Error("expected bare rewrite");
		expect(bareOut.hookSpecificOutput.updatedInput).toEqual({ command: "rtk echo hi" });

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
		// F-41: a substituted payload with the same marker count still fails the
		// whitespace-normalised text match, quoted or not.
		expect(
			await run("git status $(date)", fakeRtk("echo 'rtk proxy git status $(evil)'")),
		).toBeNull();
		expect(await run('echo "$(date)"', fakeRtk(`echo 'rtk proxy echo "$(evil)"'`))).toBeNull();
		// F-41: re-quoting an escaped space regroups the argument and fails closed.
		expect(await run("echo a\\ b", fakeRtk(`echo 'rtk proxy echo "a b"'`))).toBeNull();
		// F-41: collapsing a whitespace run inside quotes changes the token and fails,
		// while the same run preserved verbatim behind `proxy` still passes.
		expect(await run('echo "a  b"', fakeRtk(`echo 'rtk proxy echo "a b"'`))).toBeNull();
		const preserved = await run('echo "a  b"', fakeRtk('echo "rtk proxy $2"'));
		if (!preserved || !("hookSpecificOutput" in preserved))
			throw new Error("expected preserved-whitespace rewrite");
		expect(preserved.hookSpecificOutput.updatedInput).toEqual({ command: 'rtk proxy echo "a  b"' });
		// F-43: expansion context is part of token identity — verbatim quoting passes, but
		// re-quoting an expandable `$` as literal (or vice versa) fails closed.
		const expanded = await run('echo "$(date)"', fakeRtk('echo "rtk proxy $2"'));
		if (!expanded || !("hookSpecificOutput" in expanded))
			throw new Error("expected verbatim-expansion rewrite");
		expect(expanded.hookSpecificOutput.updatedInput).toEqual({ command: 'rtk proxy echo "$(date)"' });
		expect(await run("echo '$HOME'", fakeRtk(`echo 'rtk proxy echo "$HOME"'`))).toBeNull();
		expect(await run('echo "$HOME"', fakeRtk("echo 'rtk proxy echo '\"'\"'$HOME'\"'\"''"))).toBeNull();
		const escaped = await run("echo \\$HOME", fakeRtk('echo "rtk proxy $2"'));
		if (!escaped || !("hookSpecificOutput" in escaped))
			throw new Error("expected verbatim-escaped rewrite");
		expect(escaped.hookSpecificOutput.updatedInput).toEqual({ command: "rtk proxy echo \\$HOME" });
		// F-45: a same-marker-count substitution (nested `$(`/`${`) still fails the text/token match.
		expect(
			await run("echo $(date ${x})", fakeRtk("echo 'rtk proxy echo $(evil ${y})'")),
		).toBeNull();
		const verbatimMarkers = await run("echo $(date ${x})", fakeRtk('echo "rtk proxy $2"'));
		if (!verbatimMarkers || !("hookSpecificOutput" in verbatimMarkers))
			throw new Error("expected verbatim-marker rewrite");
		expect(verbatimMarkers.hookSpecificOutput.updatedInput).toEqual({
			command: "rtk proxy echo $(date ${x})",
		});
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

// End-to-end coverage for the shell hook scripts and the muse-cli.ts entry point, which
// runMuseHook tests above bypass: they are exercised as real subprocesses over stdin/stdout.
const hostDir = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(hostDir, "..", "..");
const cliPath = join(hostDir, "muse-cli.ts");
const bunDir = dirname(process.execPath);

function runProcess(
	cmd: string,
	args: string[],
	input: string,
	options: { cwd?: string; env?: Record<string, string> } = {},
): { status: number | null; stdout: string; stderr: string } {
	const res = spawnSync(cmd, args, {
		input,
		encoding: "utf8",
		cwd: options.cwd,
		env: {
			...process.env,
			PATH: `${bunDir}:${process.env.PATH ?? ""}`,
			...(options.env ?? {}),
		},
	});
	return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** A minimal stand-in plugin root whose cli prints a sentinel and exits non-zero. */
function fakePluginRoot(scriptName: string): string {
	const root = tempDir("token-opt-fake-plugin-");
	mkdirSync(join(root, "hooks"), { recursive: true });
	mkdirSync(join(root, "src", "host"), { recursive: true });
	// Copy the real script verbatim so the absolute-$0 gate under test is the shipped one.
	writeFileSync(
		join(root, "hooks", scriptName),
		readFileSync(join(pluginRoot, "hooks", scriptName), "utf8"),
	);
	writeFileSync(
		join(root, "src", "host", "muse-cli.ts"),
		'process.stdout.write("sentinel-from-fake-cli"); process.exit(3);\n',
	);
	return root;
}

describe("muse hook scripts and cli entry point", () => {
	for (const scriptName of ["muse-pre-tool", "muse-prompt"]) {
		test(`${scriptName}: absolute $0 delegates to the cli and still exits 0 when it exits non-zero`, () => {
			const root = fakePluginRoot(scriptName);
			const { status, stdout } = runProcess("sh", [join(root, "hooks", scriptName)], "{}");
			expect(status).toBe(0);
			expect(stdout).toBe("sentinel-from-fake-cli");
		});

		test(`${scriptName}: relative $0 is rejected before the cli runs`, () => {
			const root = fakePluginRoot(scriptName);
			const { status, stdout } = runProcess("sh", [`hooks/${scriptName}`], "{}", {
				cwd: root,
			});
			expect(status).toBe(0);
			expect(stdout).toBe("");
		});
	}

	test("muse-cli.ts reads the payload on stdin, flushes the reply on stdout, and exits 0", () => {
		const home = tempDir("token-opt-cli-home-");
		const cwd = tempDir("token-opt-cli-cwd-");
		mkdirSync(join(cwd, "graphify-out"));
		writeFileSync(join(cwd, "graphify-out", "graph.json"), "{}");
		const payload = JSON.stringify({
			hook_event_name: "UserPromptSubmit",
			session_id: "s",
			cwd,
		});
		const { status, stdout } = runProcess(process.execPath, [cliPath], payload, {
			env: { HOME: home, TOKEN_OPT_FF_GRAPH_POINTER: "1" },
		});
		expect(status).toBe(0);
		// A complete parse proves writeStdout flushed before process.exit(0) truncated the pipe.
		const out = JSON.parse(stdout) as {
			additionalContext: string;
			hookSpecificOutput: { additionalContext: string };
		};
		expect(out.additionalContext).toContain("graphify-out/graph.json");
		expect(out.hookSpecificOutput.additionalContext).toBe(out.additionalContext);
	});

	test("muse-cli.ts prints nothing and exits 0 for a payload with no reply", () => {
		const payload = JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cwd: "/tmp" });
		const { status, stdout } = runProcess(process.execPath, [cliPath], payload, {
			env: { HOME: tempDir("token-opt-cli-home-") },
		});
		expect(status).toBe(0);
		expect(stdout).toBe("");
	});

	test("muse-cli.ts prints nothing and exits 0 on malformed stdin", () => {
		const { status, stdout } = runProcess(process.execPath, [cliPath], "not json{", {
			env: { HOME: tempDir("token-opt-cli-home-") },
		});
		expect(status).toBe(0);
		expect(stdout).toBe("");
	});
});
