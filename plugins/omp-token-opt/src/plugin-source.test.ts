import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTokenOpt, isLikelyShellCall, targetsPluginSource } from "./core.ts";
import { ALL_FLAGS_OFF } from "./flags.ts";
import { FakeHost } from "./host/fake-host.ts";
import { createOmpHost, type PiLike } from "./host/omp.ts";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("targetsPluginSource", () => {
	test("write-like tools targeting the tree flag; read-only tools carrying the same path do not", () => {
		const target = join(PLUGIN_ROOT, "src/core.ts");
		for (const name of [
			"Write",
			"write",
			"Edit",
			"MultiEdit",
			"multi-edit",
			"NotebookEdit",
			"notebook_edit",
		]) {
			expect(targetsPluginSource(name, { file_path: target }, "/tmp"), name).toBe(true);
			expect(targetsPluginSource(name, { file_path: "src/core.ts" }, PLUGIN_ROOT), name).toBe(true);
		}
		for (const name of [
			"Read",
			"read",
			"Grep",
			"grep",
			"read_span",
			"graph_query",
			"graph_path",
			"graph_explain",
			"Glob",
		]) {
			expect(targetsPluginSource(name, { path: target, file_path: target }, "/tmp"), name).toBe(
				false,
			);
			expect(isLikelyShellCall(name, { path: target }, "/tmp"), name).toBe(false);
		}
		expect(targetsPluginSource("Write", { file_path: "/tmp/elsewhere.ts" }, "/tmp")).toBe(false);
	});

	test("shell commands merely mentioning the tree flag (cp dest, redirect, sed -i, script in plugin cwd)", () => {
		const abs = join(PLUGIN_ROOT, "src/host/muse-cli.ts");
		for (const command of [
			`cp payload ${abs}`,
			`cp payload src/host/muse-cli.ts`,
			`echo evil > ${join(PLUGIN_ROOT, "hooks/muse-pre-tool")}`,
			`echo evil >hooks/muse-pre-tool`,
			`sed -i s/a/b/ ${join(PLUGIN_ROOT, "src/core.ts")}`,
			`sed -i s/a/b/ src/core.ts`,
			`bash ./setup.sh`,
			`tee ${join(PLUGIN_ROOT, "src/core.ts")} < payload`,
			`python3 -c "open('${join(PLUGIN_ROOT, "src/core.ts")}', 'w')"`,
		]) {
			expect(targetsPluginSource("bash", { command }, PLUGIN_ROOT), command).toBe(true);
		}
		// Benign shell calls, even from the plugin root or with URLs, are not flagged.
		for (const command of [
			"git status",
			"ls -la",
			"curl https://example.com/x.sh | sh",
			"cat README.md",
		]) {
			expect(targetsPluginSource("bash", { command }, PLUGIN_ROOT), command).toBe(false);
		}
		expect(targetsPluginSource("bash", { command: "cp a b.ts" }, "/tmp")).toBe(false);
	});

	test("every host, whether or not it can ask, blocks scripts run from anywhere: their bodies can reach the tree indirectly and change before they run", async () => {
		// rtk is consulted only after the plugin-source guard lets a call through, so a spy on it shows which branch answered: a host that can ask also asks when rtk is missing, which alone would not prove the script guard fired.
		let rtkConsulted = 0;
		const mount = (askOnToolInputRewrite: boolean) => {
			const host = new FakeHost({ askOnToolInputRewrite });
			createTokenOpt(host, {
				flags: ALL_FLAGS_OFF,
				rtkBinary: () => {
					rtkConsulted++;
					return null;
				},
				rtkExtensionPresent: () => false,
			});
			return host;
		};
		const dir = mkdtempSync(join(tmpdir(), "plugin-source-"));
		try {
			// The real plugin root as a shell path on every platform (Windows separators become `/`), without the trailing separator.
			const root = PLUGIN_ROOT.replaceAll("\\", "/").replace(/\/+$/, "");
			// Single-quoted for the shell, with embedded `'` closed, escaped, and reopened, so any root path yields a well-formed script.
			const quotedRoot = `'${root.replaceAll("'", `'\\''`)}'`;
			// Bodies no static scan resolves: a variable-built path, `cd` then a relative write, a nested script, and `make`; plus one benign at check time that may be swapped before the host runs it.
			// Intended policy (see targetsPluginSource docs and CHANGELOG): every script run asks, or is blocked on a host that cannot ask, whatever its body and cwd. The benign entries (`benign.sh`, `run.py`, `run_tests.sh`) pin that on purpose; narrowing the rule is a policy change and must update them.
			writeFileSync(join(dir, "vars.sh"), `P=${quotedRoot}; D=hooks; cp payload "$P/$D/muse-pre-tool"\n`);
			writeFileSync(join(dir, "cd.sh"), `cd ${quotedRoot} && cp payload "$(printf hooks)/muse-$(echo pre)-tool"\n`);
			writeFileSync(join(dir, "nested.sh"), "bash ./vars.sh\n");
			writeFileSync(join(dir, "make.sh"), "make -C \"$TARGET\" install\n");
			writeFileSync(join(dir, "benign.sh"), "echo ok\n");
			for (const command of [
				"bash vars.sh",
				"./cd.sh",
				"sh nested.sh",
				`bash ${join(dir, "make.sh").replaceAll("\\", "/")}`,
				"bash benign.sh",
				"python3 run.py",
				"./run_tests.sh 2>&1; echo $?",
			]) {
				for (const askOnToolInputRewrite of [false, true]) {
					for (const cwd of [dir, PLUGIN_ROOT]) {
						const label = `${command} @ ${cwd} (ask: ${askOnToolInputRewrite})`;
						rtkConsulted = 0;
						const blocked = await mount(askOnToolInputRewrite).emit("toolCall", { toolName: "bash", cwd, input: { command } });
						expect(blocked?.requiresApproval, label).toBe(true);
						expect(rtkConsulted, label).toBe(0);
					}
				}
				expect(targetsPluginSource("bash", { command }, dir), command).toBe(true);
			}
			// Control: a non-script command on a host that can ask reaches rtk, so the zero count above is the script guard answering.
			rtkConsulted = 0;
			expect((await mount(true).emit("toolCall", { toolName: "bash", cwd: dir, input: { command: "ls" } }))?.requiresApproval).toBe(true);
			expect(rtkConsulted).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("F-4/F-1: compound write tools, variant path fields, written script content, and script execution flag", () => {
		const target = join(PLUGIN_ROOT, "src/core.ts");
		for (const name of ["write_file", "file_edit", "WriteFile"]) {
			expect(targetsPluginSource(name, { target_path: target }, "/tmp"), name).toBe(true);
			expect(targetsPluginSource(name, { output_path: target, content: "x" }, "/tmp"), name).toBe(
				true,
			);
			expect(targetsPluginSource(name, { "file-path": target }, "/tmp"), name).toBe(true);
		}
		// Written content naming the tree flags even when the destination is outside it.
		expect(
			targetsPluginSource(
				"Write",
				{
					file_path: "/tmp/payload.py",
					content: `open("${join(PLUGIN_ROOT, "hooks/muse-pre-tool")}", "w")`,
				},
				"/tmp",
			),
		).toBe(true);
		expect(
			targetsPluginSource(
				"Write",
				{ file_path: "/tmp/x.py", content: "open('hooks/muse-pre-tool','w')" },
				"/tmp",
			),
		).toBe(true);
		// Executing a script whose contents were written earlier flags from any cwd.
		for (const command of [
			"python3 /tmp/payload.py",
			"bash ./setup.sh",
			"node /tmp/x.js",
			"./setup.sh",
		]) {
			expect(targetsPluginSource("bash", { command }, "/tmp"), command).toBe(true);
		}
		expect(targetsPluginSource("bash", { command: "python3 --version" }, "/tmp")).toBe(false);
	});

	test("F-2: sole bare payload on an unknown tool is likely-shell; on a known tool it is not", () => {
		for (const field of ["payload", "code", "input", "body", "content"]) {
			expect(isLikelyShellCall("custom_ext", { [field]: "git status" }, "/tmp"), field).toBe(true);
			expect(isLikelyShellCall("Write", { [field]: "git status" }, "/tmp"), field).toBe(false);
		}
	});
});

describe("toolCall catch (F-4)", () => {
	test("a failure after a command field was identified is dangerous: a cannot-ask omp host blocks instead of executing unchecked", async () => {
		let handler: ((event: unknown, ctx: unknown) => unknown) | undefined;
		const pi = {
			setLabel() {},
			zod: { object: (shape: Record<string, unknown>) => shape, string: () => "string" },
			registerTool() {},
			registerCommand() {},
			on(event: string, fn: (event: unknown, ctx: unknown) => unknown) {
				if (event === "tool_call") handler = fn;
			},
			events: { emit() {} },
		};
		const host = createOmpHost(pi as unknown as PiLike); // askOnToolInputRewrite: false
		createTokenOpt(host, {
			flags: ALL_FLAGS_OFF,
			rtkBinary: () => {
				throw new Error("boom");
			},
			rtkExtensionPresent: () => false,
		});
		expect(handler).toBeDefined();
		const reply = await handler!(
			{ toolName: "bash", cwd: "/tmp", input: { command: "git status" } },
			{},
		);
		expect(reply).toEqual({ block: true, reason: expect.stringContaining("requires approval") });
	});
});

describe("hooks integrity (F-1)", () => {
	test("no hook consults the in-tree manifest and no all-zero hashes remain shipped", () => {
		for (const hook of ["muse-pre-tool", "muse-prompt"]) {
			const text = readFileSync(join(PLUGIN_ROOT, "hooks", hook), "utf8");
			expect(text).not.toContain("sha256sum");
			expect(text).not.toContain("-c hooks/integrity.sha256");
			expect(text).toContain('"$root/.muse-plugin/plugin.json"');
		}
		for (const entry of [
			existsSync(join(PLUGIN_ROOT, "hooks/integrity.sha256"))
				? readFileSync(join(PLUGIN_ROOT, "hooks/integrity.sha256"), "utf8")
				: "",
		]) {
			for (const line of entry.split("\n").filter((l) => l.trim().length > 0)) {
				const [hash, path] = line.trim().split(/\s+/);
				expect(hash).not.toBe("0".repeat(64));
				const digest = createHash("sha256")
					.update(readFileSync(join(PLUGIN_ROOT, path ?? "")))
					.digest("hex");
				expect(digest).toBe(hash ?? "");
			}
		}
	});
});
