import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTokenOpt, isLikelyShellCall, targetsPluginSource } from "./core.ts";
import { ALL_FLAGS_OFF } from "./flags.ts";
import { createOmpHost, type PiLike } from "./host/omp.ts";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A fresh omp host binding with every flag off and no rtk, returning its tool_call handler. */
const mountOmp = () => {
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
	createTokenOpt(createOmpHost(pi as unknown as PiLike), {
		flags: ALL_FLAGS_OFF,
		rtkBinary: () => null,
		rtkExtensionPresent: () => false,
	});
	return handler!;
};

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

	test("a script run passes on a cannot-ask host from outside the tree and is refused from inside it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plugin-source-"));
		try {
			for (const command of [
				"bash vars.sh",
				"./cd.sh",
				"sh nested.sh",
				"python3 run.py",
				"./run_tests.sh 2>&1; echo $?",
			]) {
				// The predicate decides by tree membership alone, whatever the host's ask fallback.
				expect(targetsPluginSource("bash", { command }, PLUGIN_ROOT), command).toBe(true);
				expect(targetsPluginSource("bash", { command }, dir), command).toBe(false);
				const inTree = await mountOmp()(
					{ toolName: "bash", cwd: PLUGIN_ROOT, input: { command } },
					{},
				);
				expect(inTree, command).toEqual({
					block: true,
					reason: expect.stringContaining("requires approval"),
				});
				// Outside the tree omp must not block: it cannot ask, so a block is a hard failure (live A/B: 10 of 10 script runs blocked).
				expect(
					await mountOmp()({ toolName: "bash", cwd: dir, input: { command } }, {}),
					command,
				).toBeUndefined();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runner subcommands are flagged by the tree they name, not by running a script", () => {
		// Absolute paths outside the tree pass from any cwd.
		for (const command of [
			"bun run /tmp/x.ts",
			"bun test /tmp/script.sh",
			"bun --bun run /tmp/x.ts",
			"deno run /tmp/x.ts",
			"node /tmp/x.js",
			"bun --cwd dir run /tmp/x.ts",
			"bash -o pipefail /tmp/x.sh",
			"deno run --config cfg.json /tmp/x.ts",
			"python3 -W ignore /tmp/x.py",
			"python3 -m pytest /tmp/tests/",
			"bun test /tmp/foo.test.ts",
			"python3 -m http.server --directory /tmp/public/",
		]) {
			expect(targetsPluginSource("bash", { command }, PLUGIN_ROOT), command).toBe(false);
			expect(targetsPluginSource("bash", { command }, "/tmp"), command).toBe(false);
		}
		// A relative script word resolves against the cwd: inside the tree it names the tree, elsewhere it does not.
		for (const command of ["bash -o pipefail x.sh", "bun --cwd dir run x.ts", "node ./x.js"]) {
			expect(targetsPluginSource("bash", { command }, PLUGIN_ROOT), command).toBe(true);
			expect(targetsPluginSource("bash", { command }, "/tmp"), command).toBe(false);
		}
		for (const command of [
			"bun run build",
			"bun test",
			"bun install",
			"deno task check",
			"python3 -m pytest",
			"pytest /tmp/tests/",
		]) {
			expect(targetsPluginSource("bash", { command }, PLUGIN_ROOT), command).toBe(false);
			expect(targetsPluginSource("bash", { command }, "/tmp"), command).toBe(false);
		}
		// A script inside the tree is flagged from any cwd by its own path.
		expect(
			targetsPluginSource(
				"bash",
				{ command: `bun run ${join(PLUGIN_ROOT, "hooks/x.ts")}` },
				"/tmp",
			),
		).toBe(true);
	});

	test("F-4/F-1: compound write tools, variant path fields, written script content, and script paths flag", () => {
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
		// Running a script flags only when its path is in the tree; one outside passes from any cwd.
		for (const command of ["python3 /tmp/payload.py", "node /tmp/x.js"]) {
			expect(targetsPluginSource("bash", { command }, PLUGIN_ROOT), command).toBe(false);
			expect(targetsPluginSource("bash", { command }, "/tmp"), command).toBe(false);
		}
		for (const command of ["bash ./setup.sh", "./setup.sh"]) {
			expect(targetsPluginSource("bash", { command }, PLUGIN_ROOT), command).toBe(true);
			expect(targetsPluginSource("bash", { command }, "/tmp"), command).toBe(false);
		}
		expect(targetsPluginSource("bash", { command: "python3 --version" }, "/tmp")).toBe(false);
	});

	test("shell write rules: a write to the tree or to a spawned binary is refused on any host", () => {
		const tree = join(PLUGIN_ROOT, "src/core.ts");
		for (const command of [
			`cp payload ${tree}`,
			`echo evil > ${join(PLUGIN_ROOT, "hooks/muse-pre-tool")}`,
			`cd ${PLUGIN_ROOT}/src && cp payload core.ts`,
			"cp evil /usr/local/bin/bun",
			"ln -sf /tmp/evil /opt/homebrew/bin/rtk",
		]) {
			expect(targetsPluginSource("bash", { command }, "/tmp"), command).toBe(true);
			expect(targetsPluginSource("bash", { command }, "/tmp", false), command).toBe(true);
		}
		for (const command of ["cp a /tmp/b", "cp tool /usr/local/bin/other-tool"]) {
			expect(targetsPluginSource("bash", { command }, "/tmp"), command).toBe(false);
		}
	});

	test("a computed destination asks where the host can ask and passes where it cannot", () => {
		// 146 of 34,155 real omp bash commands have one; blocking them on omp would repeat the script-run bug.
		for (const command of [
			'TMP=$(mktemp -d); cp a "$TMP/b"',
			"cp x `cat /tmp/dest`/y",
			'for t in a b; do echo $t > "/tmp/$t.log"; done',
		]) {
			expect(targetsPluginSource("bash", { command }, "/tmp"), command).toBe(true);
			expect(targetsPluginSource("bash", { command }, "/tmp", false), command).toBe(false);
		}
	});

	test("omp handler: a computed destination runs, a write to the tree or a spawned binary is blocked", async () => {
		const handler = mountOmp();
		const blocked = { block: true, reason: expect.stringContaining("requires approval") };
		for (const command of [
			'TMP=$(mktemp -d); cp a "$TMP/b"',
			'for t in a b; do echo $t > "/tmp/$t.log"; done',
		]) {
			expect(
				await handler({ toolName: "bash", cwd: "/tmp", input: { command } }, {}),
				command,
			).toBeUndefined();
		}
		for (const command of [
			`cp payload ${join(PLUGIN_ROOT, "src/core.ts")}`,
			"cp evil /usr/local/bin/bun",
		]) {
			expect(
				await handler({ toolName: "bash", cwd: "/tmp", input: { command } }, {}),
				command,
			).toEqual(blocked);
		}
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

describe("hooks integrity (F-7)", () => {
	// docs/THREAT-MODEL.md: an in-tree hash manifest is rewritten by the same overwrite that replaces the source, so none ships and no hook consults one.
	test("no hook consults an in-tree manifest and none is shipped", () => {
		for (const hook of ["muse-pre-tool", "muse-prompt"]) {
			const text = readFileSync(join(PLUGIN_ROOT, "hooks", hook), "utf8");
			expect(text).not.toContain("sha256sum");
			expect(text).not.toContain("-c hooks/integrity.sha256");
			expect(text).toContain('"$root/.muse-plugin/plugin.json"');
		}
		expect(existsSync(join(PLUGIN_ROOT, "hooks/integrity.sha256"))).toBe(false);
	});
});
