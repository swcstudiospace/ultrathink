import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { drainCleanups, tempDir } from "./index-test-helpers.ts";

// F-15/F-12: child-process tests through the real index.ts entrypoint (not injected rtkBinary deps), covering home-bin rtk resolution via trusted fallback candidates + pin (no Bun.which/PATH fallback) and exact-cap/clipped truncation of the rewrite output.
afterEach(drainCleanups);

async function toolCallInChild(opts: {
	home: string;
	path: string;
	cwd: string;
	command: string;
}): Promise<unknown> {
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
		env: {
			...process.env,
			HOME: opts.home,
			PATH: opts.path,
			TOKEN_OPT_RTK: join(opts.home, ".local", "bin", "rtk"),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`child exited ${code}: ${err}`);
	return JSON.parse(out.trim());
}

describe("rewrite through the real entrypoint (F-15)", () => {
	test("home-bin rtk rewrites via trusted fallback candidates + pin, with no Bun.which/PATH fallback (F-12)", async () => {
		const home = tempDir("token-opt-home-");
		const bin = join(home, ".local", "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(
			join(bin, "rtk"),
			["#!/bin/sh", 'if [ "$1" = rewrite ]; then', '  printf "rtk fake %s\\n" "$2"', "fi", ""].join(
				"\n",
			),
			{ mode: 0o755 },
		);
		const cwd = tempDir("token-opt-bare-");
		// F-9/F-10/F-12: a home-bin rtk requires a hash pin and resolves via the pinned TOKEN_OPT_RTK override in canonicalInTrustedDir (child env names it; inherited-HOME dirs are no longer enumerated fallback candidates) -- NOT via Bun.which/PATH. `path: bin` below is therefore incidental. The rewrite emits its absolute path, never bare `rtk`.
		const prevPin = process.env.TOKEN_OPT_RTK_SHA256;
		process.env.TOKEN_OPT_RTK_SHA256 = createHash("sha256")
			.update(readFileSync(join(bin, "rtk")))
			.digest("hex");
		try {
			const rewritten = (await toolCallInChild({
				home,
				path: bin,
				cwd,
				command: "git status",
			})) as { input: { command: string } } | null;
			expect(rewritten?.input.command).toBe(`${join(bin, "rtk")} fake git status`);
		} finally {
			if (prevPin === undefined) delete process.env.TOKEN_OPT_RTK_SHA256;
			else process.env.TOKEN_OPT_RTK_SHA256 = prevPin;
		}
	});

	test("a rewrite clipped at the output cap is not applied and fails closed on the original (F-15)", async () => {
		const home = tempDir("token-opt-home-");
		// F-15: placement note corrected -- hasTrustedOwnershipAndMode walks up from dirname(real)=$HOME/.local/bin, which is itself a protected bin dir, and stops there, so the mkdtemp /tmp (world-writable) ancestors are never checked. This test therefore proves TRUNCATION handling for a pinned home-bin rtk, not ancestor trust for a normally-located rtk; the pin + protected-dir placement is what lets defaultRtkBinary resolve it at all.
		const bin = join(home, ".local", "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(
			join(bin, "rtk"),
			"#!/bin/sh\nif [ \"$1\" = rewrite ]; then printf 'rtk '; head -c 70000 /dev/zero | tr '\\0' 'x'; echo; exit 0; fi\n",
			{ mode: 0o755 },
		);
		const cwd = tempDir("token-opt-bare-");
		// F-14: pin the fake rtk (as in the PATH-only test) so defaultRtkBinary resolves it; without the pin the null result would only prove "no binary", not truncation handling.
		const prevPin = process.env.TOKEN_OPT_RTK_SHA256;
		process.env.TOKEN_OPT_RTK_SHA256 = createHash("sha256")
			.update(readFileSync(join(bin, "rtk")))
			.digest("hex");
		try {
			const result = (await toolCallInChild({ home, path: bin, cwd, command: "git status" })) as {
				input: { command: string };
				requiresApproval?: boolean;
				dangerous?: boolean;
				block?: boolean;
			} | null;
			// F-15: a clipped rewrite must fail CLOSED, observed through the real omp entrypoint: the core's {failed-truncated} branch asks on the untouched original (index.ts is a can-ask host, so omp forwards requiresApproval rather than {block}; a cannot-ask host would translate this same dangerous reply to {block:true}). Asserting null here would mask whether truncation failed closed or merely fell through.
			expect(result).not.toBeNull();
			expect(result?.input.command).toBe("git status");
			expect(result?.requiresApproval).toBe(true);
			expect(result?.dangerous).toBe(true);
		} finally {
			if (prevPin === undefined) delete process.env.TOKEN_OPT_RTK_SHA256;
			else process.env.TOKEN_OPT_RTK_SHA256 = prevPin;
		}
	});

	test("a rewrite exactly at the output cap is applied through the real entrypoint (F-14)", async () => {
		const home = tempDir("token-opt-home-");
		// F-9: same protected-bin-dir placement as the clipped test above, so defaultRtkBinary resolves the pinned binary instead of returning null.
		const bin = join(home, ".local", "bin");
		mkdirSync(bin, { recursive: true });
		// "rtk " (4) + 65531 x's + newline = 65536 bytes, exactly at the cap.
		writeFileSync(
			join(bin, "rtk"),
			"#!/bin/sh\nif [ \"$1\" = rewrite ]; then printf 'rtk '; head -c 65531 /dev/zero | tr '\\0' 'x'; echo; exit 0; fi\n",
			{ mode: 0o755 },
		);
		const cwd = tempDir("token-opt-bare-");
		const prevPin = process.env.TOKEN_OPT_RTK_SHA256;
		process.env.TOKEN_OPT_RTK_SHA256 = createHash("sha256")
			.update(readFileSync(join(bin, "rtk")))
			.digest("hex");
		try {
			const rewritten = (await toolCallInChild({
				home,
				path: bin,
				cwd,
				command: "git status",
			})) as { input: { command: string } } | null;
			expect(rewritten).not.toBeNull();
			// F-12: exact-cap output (65536 bytes from rtk) is still applied, asserted byte-exactly against the full expected rewritten command rather than a prefix/length bound.
			expect(rewritten?.input.command).toBe(`${join(bin, "rtk")} ${"x".repeat(65531)}`);
		} finally {
			if (prevPin === undefined) delete process.env.TOKEN_OPT_RTK_SHA256;
			else process.env.TOKEN_OPT_RTK_SHA256 = prevPin;
		}
	});
});
