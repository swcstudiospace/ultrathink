import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { drainCleanups, tempDir } from "./index-test-helpers.ts";

// F-15: child-process tests through the real index.ts entrypoint (not injected rtkBinary deps), covering PATH-only rtk resolution (Bun.which / defaultRtkBinary) and exact-cap truncation of the rewrite output.
afterEach(drainCleanups);

async function toolCallInChild(opts: { home: string; path: string; cwd: string; command: string }): Promise<unknown> {
	const indexPath = new URL("./index.ts", import.meta.url).pathname;
	const script = [
		`import tokenOpt from ${JSON.stringify(indexPath)};`,
		"(async () => {",
		"  const handlers = new Map();",
		"  tokenOpt({ setLabel() {}, zod: { object: () => ({}), string: () => ({}) }, registerTool() {}, registerCommand() {}, on(event, handler) { handlers.set(event, handler); }, events: { emit() {} } });",
		`  const result = await handlers.get("tool_call")({ toolName: "bash", cwd: ${JSON.stringify(opts.cwd)}, input: { command: ${JSON.stringify(opts.command)} } });`,
		"  console.log(JSON.stringify(result ?? null));",
		"})();",
	].join("\n");
	const proc = Bun.spawn([process.execPath, "-e", script], {
		env: { ...process.env, HOME: opts.home, PATH: opts.path },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`child exited ${code}: ${err}`);
	return JSON.parse(out.trim());
}

describe("rewrite through the real entrypoint (F-15)", () => {
	test("PATH-only rtk rewrites via Bun.which/defaultRtkBinary in a child process", async () => {
		const home = tempDir("token-opt-home-");
		const bin = join(home, ".local", "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "rtk"), ["#!/bin/sh", 'if [ "$1" = rewrite ]; then', '  printf "rtk fake %s\\n" "$2"', "fi", ""].join("\n"), { mode: 0o755 });
		const cwd = tempDir("token-opt-bare-");
		// F-10: a PATH/home-bin rtk requires a hash pin, and the rewrite emits its absolute path, never bare `rtk`.
		const prevPin = process.env.TOKEN_OPT_RTK_SHA256;
		process.env.TOKEN_OPT_RTK_SHA256 = createHash("sha256").update(readFileSync(join(bin, "rtk"))).digest("hex");
		try {
			const rewritten = (await toolCallInChild({ home, path: bin, cwd, command: "git status" })) as { input: { command: string } } | null;
			expect(rewritten?.input.command).toBe(`${join(bin, "rtk")} fake git status`);
		} finally {
			if (prevPin === undefined) delete process.env.TOKEN_OPT_RTK_SHA256; else process.env.TOKEN_OPT_RTK_SHA256 = prevPin;
		}
	});

	test("a rewrite clipped at the output cap is not applied (fails open to the original)", async () => {
		const home = tempDir("token-opt-home-");
		const bin = tempDir("token-opt-bin-");
		writeFileSync(join(bin, "rtk"), "#!/bin/sh\nif [ \"$1\" = rewrite ]; then printf 'rtk '; head -c 70000 /dev/zero | tr '\\0' 'x'; echo; exit 0; fi\n", { mode: 0o755 });
		const cwd = tempDir("token-opt-bare-");
		const result = await toolCallInChild({ home, path: bin, cwd, command: "git status" });
		expect(result).toBeNull();
	});
});
