// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { TrexSandboxConfig } from "./config.ts";
import { spawnSync } from "node:child_process";
import {
	buildSandboxEnv,
	buildTrexSandboxArgs,
	createSandboxRunner,
	discoverShadowPaths,
	isSensitiveName,
	normalizeWritablePath,
	SandboxRefusal,
} from "./sandbox.ts";

const HAS_BWRAP = spawnSync("bwrap", ["--version"], { encoding: "utf8" }).status === 0;

describe("trex sandbox bubblewrap containment", () => {
	test("args unshare net/pid, clear env, pin HOME, hide host fs outside binds", () => {
		const args = buildTrexSandboxArgs(["bun", "test"], {
			cwd: "/srv/checkout",
			env: { PATH: "/host", SECRET: "x" },
		});
		expect(args).toContain("--unshare-net");
		expect(args).toContain("--unshare-pid");
		expect(args).toContain("--die-with-parent");
		expect(args).toContain("--clearenv");
		expect(args.slice(args.indexOf("--") + 1)).toEqual(["bun", "test"]);
		const reported = buildTrexSandboxArgs(["bun", "test"], {
			cwd: "/srv/checkout",
			env: {},
			reporter: ["/usr/bin/report", "--"],
		});
		expect(reported.slice(reported.indexOf("--") + 1)).toEqual([
			"/usr/bin/report",
			"--",
			"bun",
			"test",
		]);
		// F-31: only interpreter files are bound (their paths may sit under
		// $HOME on CI runners, and ancestor --dir entries may name $HOME);
		// no bind source may be $HOME itself or a credential path inside it.
		args.forEach((arg, i) => {
			if (arg === "--bind" || arg === "--ro-bind" || arg === "--ro-bind-try") {
				expect(args[i + 1]).not.toBe(homedir());
				expect(args[i + 1]?.startsWith(`${homedir()}/.ssh`)).not.toBe(true);
			}
		});
		// F-32: host cwd is read-only at /work (no writable --bind of the tree).
		expect(args[args.indexOf("/srv/checkout") - 1]).toBe("--ro-bind");
		// Shadows only emit for paths present on the host (absent paths have
		// nothing at /work/<rel> to hide, and /work is read-only).
		const shadowCwd = mkdtempSync(join(tmpdir(), "trex-args-"));
		try {
			mkdirSync(join(shadowCwd, ".git"), { recursive: true });
			mkdirSync(join(shadowCwd, ".env"), { recursive: true });
			const shadowArgs = buildTrexSandboxArgs(["bun", "test"], {
				cwd: shadowCwd,
				env: { PATH: "/host" },
			});
			expect(shadowArgs).toContain("/work/.git");
			expect(shadowArgs).toContain("/work/.env");
		} finally {
			rmSync(shadowCwd, { recursive: true, force: true });
		}
		expect(args).toContain("/tmp/scratch");
		expect(args.join(" ")).not.toContain("--bind /tmp /tmp");
		// Scratch is a size-bounded in-sandbox tmpfs, never a host-directory
		// bind: tmpDirPath/TMPDIR host paths must not appear in argv at all.
		const dedicated = buildTrexSandboxArgs(["bun", "test"], {
			cwd: "/srv/checkout",
			env: { TMPDIR: "/host-tmp" },
			tmpDirPath: "/host/scratch-1",
		});
		const tmpfsAt = dedicated.findIndex((a) => a.startsWith("/tmp/scratch"));
		expect(tmpfsAt).toBeGreaterThan(-1);
		expect(dedicated[tmpfsAt - 1]).toBe("--tmpfs");
		expect(dedicated).not.toContain("/host/scratch-1");
		expect(dedicated).not.toContain("/host-tmp");
	});

	test("F-51: data files inside bare secrets/credentials dirs are shadowed whole", () => {
		const cwd = mkdtempSync(join(tmpdir(), "trex-shadow-"));
		try {
			mkdirSync(join(cwd, "secrets"), { recursive: true });
			writeFileSync(join(cwd, "secrets", "prod.json"), "{}");
			mkdirSync(join(cwd, "credentials"), { recursive: true });
			writeFileSync(join(cwd, "credentials", "config"), "x");
			const found = discoverShadowPaths(cwd);
			expect(found).toContain("secrets/prod.json");
			expect(found).toContain("credentials/config");
			// F-51: innocuous symlink names must not hide sensitive targets/children.
			symlinkSync(join(cwd, "secrets"), join(cwd, "data"));
			mkdirSync(join(cwd, "holder", "secrets"), { recursive: true });
			writeFileSync(join(cwd, "holder", "secrets", "prod2.json"), "{}");
			symlinkSync(join(cwd, "holder"), join(cwd, "alias"));
			const found2 = discoverShadowPaths(cwd);
			expect(found2).toContain("data");
			expect(found2).toContain("alias/secrets/prod2.json");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("F-45/F-46: secret-named source dirs are not sensitive; explicit artifact kinds/slash normalize", () => {
		expect(isSensitiveName("secrets", true)).toBe(false);
		expect(isSensitiveName("credentials", true)).toBe(false);
		expect(isSensitiveName(".ssh", true)).toBe(true);
		expect(isSensitiveName("token.ts")).toBe(false);
		expect(isSensitiveName("credentials.json")).toBe(true);
		expect(normalizeWritablePath({ path: "dist.v1", kind: "directory" })).toEqual({
			path: "dist.v1",
			kind: "directory",
		});
		expect(normalizeWritablePath("dist.v1/")).toEqual({ path: "dist.v1", kind: "directory" });
		expect(normalizeWritablePath({ path: "out", kind: "file" })).toEqual({
			path: "out",
			kind: "file",
		});
	});

	test("F-28/F-31: writable symlink binds refused; only interpreter files bound for a broad bunDir", async () => {
		const { symlinkSync } = await import("node:fs");
		const cwd = mkdtempSync(join(tmpdir(), "trex-bind-"));
		const outside = mkdtempSync(join(tmpdir(), "trex-outside-"));
		try {
			writeFileSync(join(cwd, "real.txt"), "x");
			writeFileSync(join(outside, "secret.txt"), "s");
			symlinkSync(outside, join(cwd, "dist"));
			symlinkSync(join(outside, "secret.txt"), join(cwd, "link.txt"));
			const args = buildTrexSandboxArgs(["bun", "test"], {
				cwd,
				env: {},
				bunDir: "/home/someuser",
				writablePaths: ["dist", "link.txt", "real.txt"],
			});
			expect(args).not.toContain(join(cwd, "dist"));
			expect(args).not.toContain(join(cwd, "link.txt"));
			expect(args).not.toContain(outside);
			expect(args).toContain(join(cwd, "real.txt"));
			expect(args.join(" ")).not.toContain("--ro-bind-try /home/someuser /home/someuser");
			expect(args).toContain(join("/home/someuser", "bun"));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("F-31: HOME-derived interpreter binds use synthetic /trex-bin; writable bind is immediate-parent only", () => {
		const cwd = mkdtempSync(join(tmpdir(), "trex-f31-"));
		try {
			mkdirSync(join(cwd, "a"), { recursive: true });
			writeFileSync(join(cwd, "a", "x.txt"), "x");
			const deep = buildTrexSandboxArgs(["bun", "test"], {
				cwd,
				env: {},
				bunDir: "/home/someuser/.bun/bin",
				writablePaths: ["a/b/c/out.txt"],
			});
			expect(deep.join(" ")).not.toContain("--dir /home/someuser");
			expect(deep.join(" ")).not.toContain("--bind ");
			expect(deep.join(" ")).toContain("--ro-bind-try /home/someuser/.bun/bin/bun /trex-bin/bun");
			const shallow = buildTrexSandboxArgs(["bun", "test"], {
				cwd,
				env: {},
				bunDir: "/home/someuser/.bun/bin",
				writablePaths: ["a/new.txt"],
			});
			// F-29: a missing artifact file binds no ancestor subtree.
			expect(shallow.join(" ")).not.toContain(`--bind ${join(cwd, "a")} /work/a`);
			expect(shallow.join(" ")).not.toContain("--bind ");
			expect(shallow.join(" ")).not.toContain("--dir /home/someuser");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

const baseConfig: TrexSandboxConfig = {
	timeoutMs: 10_000,
	maxMemoryMb: 1_024,
	maxOutputBytes: 65_536,
	envAllowlist: ["PATH"],
	commandAllowlist: ["bun"],
};

const createdDirs: string[] = [];
// F-55: scratch workdirs live under the OS tmpdir, never under the trusted
// checkout (process.cwd()): a leftover .trex-sandbox-* dir would leak into
// the artefact/snapshot tree. Tests run the sandbox with cwd = this dir,
// which binds at /work, so in-sandbox paths are simply /work/<name>.
let sandboxWorkDir = "";
let scriptCounter = 0;
function hostWorkDir(): { hostDir: string; insideDir: string } {
	const hostDir = mkdtempSync(join(tmpdir(), ".trex-sandbox-"));
	createdDirs.push(hostDir);
	sandboxWorkDir = hostDir;
	return { hostDir, insideDir: "/work" };
}
afterEach(() => {
	while (createdDirs.length > 0)
		rmSync(createdDirs.pop() as string, { recursive: true, force: true });
	sandboxWorkDir = "";
});
function scriptFile(code: string): string {
	if (sandboxWorkDir === "") hostWorkDir();
	const name = `script-${scriptCounter++}.ts`;
	writeFileSync(join(sandboxWorkDir, name), code);
	return join("/work", name);
}

const pathEnv = { PATH: process.env.PATH ?? "/usr/bin" };

describe("trex sandbox env scrub", () => {
	test("only allowlisted names survive; everything else is counted as stripped", () => {
		const { env, stripped } = buildSandboxEnv(
			{ PATH: "/usr/bin", MUSE_OAUTH_TOKEN: "x", GH_TOKEN: "y", TREX_CANARY: "z" },
			["PATH"],
		);
		expect(Object.keys(env)).toEqual(["PATH"]);
		expect(stripped).toBe(3);
	});

	test("F-45 (round 7): short/path-like symbol and long bare alphabetic credentials under innocuous names are stripped; strict PATH/LANG/TERM survive", () => {
		const { env } = buildSandboxEnv(
			{
				PATH: "/usr/bin:/bin",
				LANG: "en_US.UTF-8",
				TERM: "xterm-256color",
				APP_A: "S3cur!", // <8 symbol-bearing
				APP_B: "/S3cure!pw12", // path-like symbol-bearing
				APP_C: "./a!b", // relative-path-like symbol-bearing
				APP_D: "abcdefghijkl", // 12-char pure alphabetic
				APP_E: "abcd-efgh-ijkl-mnop-qrstuvwx", // long dashed alphabetic, no digit/symbol
				APP_F: "https://user:pass99@host.example",
			},
			["PATH", "LANG", "TERM", "APP_A", "APP_B", "APP_C", "APP_D", "APP_E", "APP_F"],
		);
		expect(Object.keys(env).sort()).toEqual(["LANG", "PATH", "TERM"]);
	});

	test("F-59: short benign allowlisted tokens (TZ/HOSTNAME/3-char config) survive", () => {
		const { env } = buildSandboxEnv(
			{
				TZ: "UTC",
				HOSTNAME: "ci-runner-01.example",
				APP_MODE: "abc",
				APP_ZONE: "Europe/Berlin",
			},
			["TZ", "HOSTNAME", "APP_MODE", "APP_ZONE"],
		);
		// APP_ZONE is not TZ-named and carries '/', so it stays stripped;
		// TZ slash forms survive only under TZ itself.
		expect(Object.keys(env).sort()).toEqual(["APP_MODE", "HOSTNAME", "TZ"]);
		const tz = buildSandboxEnv({ TZ: "Europe/Berlin" }, ["TZ"]);
		expect(Object.keys(tz.env)).toEqual(["TZ"]);
	});

	test("F-60: letters-only credentials under innocuous names are stripped", () => {
		const { env } = buildSandboxEnv(
			{
				PATH: "/usr/bin",
				APP_MODE: "abc",
				APP_X: "abcdefgh",
				APP_Y: "letmeinpw",
				APP_Z: "abcd-efgh",
			},
			["PATH", "APP_MODE", "APP_X", "APP_Y", "APP_Z"],
		);
		expect(Object.keys(env).sort()).toEqual(["APP_MODE", "PATH"]);
	});

	test("F-45: symbol-bearing bare credentials under innocuous names are stripped at any length", () => {
		const { env, stripped } = buildSandboxEnv(
			{
				PATH: "/usr/bin",
				APP_DATA: "S3cure!pw",
				APP_CONFIG: "L0ngSymbolPassword!WithMoreSymbols#2026",
			},
			["PATH", "APP_DATA", "APP_CONFIG"],
		);
		expect(Object.keys(env)).toEqual(["PATH"]);
		expect(stripped).toBe(2);
	});

	test("F-74: benign runtime shapes survive (LC_*/USER/COLORTERM); refresh-shaped names are stripped", () => {
		const { env } = buildSandboxEnv(
			{
				PATH: "/usr/bin",
				LC_TIME: "en_US.UTF-8",
				USER: "alice",
				COLORTERM: "truecolor",
				TERM_PROGRAM: "vscode",
				REFRESH: "refresh-token-value-1234",
			},
			["PATH", "LC_TIME", "USER", "COLORTERM", "TERM_PROGRAM", "REFRESH"],
		);
		expect(Object.keys(env).sort()).toEqual([
			"COLORTERM",
			"LC_TIME",
			"PATH",
			"TERM_PROGRAM",
			"USER",
		]);
	});
});

describe("trex sandbox runner (real child processes)", () => {
	test("CANARY: a planted secret-named env var outside the allowlist is unreadable in the sandbox", async () => {
		if (!HAS_BWRAP) return;
		const canary = "canary-value-9f3e2a";
		const runner = createSandboxRunner(baseConfig, {
			PATH: process.env.PATH ?? "/usr/bin",
			TREX_CANARY_SECRET: canary,
			MUSE_OAUTH_TOKEN: "provider-credential-must-not-leak",
		});
		const result = await runner(["bun", scriptFile("console.log(JSON.stringify(process.env))")], {
			cwd: sandboxWorkDir,
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout).not.toContain(canary);
		expect(result.stdout).not.toContain("provider-credential-must-not-leak");
		expect(result.stdout).not.toContain("TREX_CANARY_SECRET");
		expect(result.envNames).toEqual(["PATH"]);
		expect(result.envStripped).toBe(2);
	});

	test("a non-allowlisted executable is refused before spawn", async () => {
		const runner = createSandboxRunner(baseConfig, {});
		await expect(runner(["ruby", "-v"], { cwd: process.cwd() })).rejects.toBeInstanceOf(
			SandboxRefusal,
		);
	});

	test("F31: path-form executable is refused before spawn", async () => {
		const runner = createSandboxRunner(baseConfig, pathEnv);
		await expect(runner(["./bun", "-v"], { cwd: process.cwd() })).rejects.toBeInstanceOf(
			SandboxRefusal,
		);
		await expect(runner(["/tmp/evil/bun", "-v"], { cwd: process.cwd() })).rejects.toBeInstanceOf(
			SandboxRefusal,
		);
	});

	test("inline-code interpreter flags are refused (allowlist is not a boundary)", async () => {
		const runner = createSandboxRunner(baseConfig, pathEnv);
		await expect(
			runner(["bun", "-e", "console.log(1)"], { cwd: process.cwd() }),
		).rejects.toBeInstanceOf(SandboxRefusal);
		await expect(runner(["bun", "-p", "1+1"], { cwd: process.cwd() })).rejects.toBeInstanceOf(
			SandboxRefusal,
		);
	});

	test("F-47: exec-failed preflight reports the scrubbed env, not empty defaults", async () => {
		const runner = createSandboxRunner(
			{ ...baseConfig, commandAllowlist: ["trex-nonexistent-bin-507"] },
			{ PATH: "/usr/bin", TREX_SECRET_X: "x" },
		);
		const result = await runner(["trex-nonexistent-bin-507"], { cwd: process.cwd() });
		expect(result.execFailed).toBe(true);
		expect(result.envNames).toEqual(["PATH"]);
		expect(result.envStripped).toBe(1);
	});

	test("the wall-clock budget kills a runaway command", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner({ ...baseConfig, timeoutMs: 200 }, pathEnv);
		const result = await runner(["bun", scriptFile("setTimeout(() => {}, 30_000)")], {
			cwd: sandboxWorkDir,
		});
		expect(result.timedOut).toBe(true);
		expect(result.durationMs).toBeLessThan(10_000);
	});

	test("the memory budget kills a command whose RSS exceeds it", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner(
			{ ...baseConfig, maxMemoryMb: 4, timeoutMs: 15_000 },
			pathEnv,
		);
		const result = await runner(["bun", scriptFile("setTimeout(() => {}, 30_000)")], {
			cwd: sandboxWorkDir,
		});
		expect(result.memoryEnforced).toBe(true);
		expect(result.memoryExceeded).toBe(true);
	});

	test("the output cap discards excess incrementally and flags outputExceeded", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner({ ...baseConfig, maxOutputBytes: 1_024 }, pathEnv);
		const result = await runner(["bun", scriptFile('process.stdout.write("x".repeat(200_000))')], {
			cwd: sandboxWorkDir,
		});
		expect(result.outputExceeded).toBe(true);
		expect(result.stdout.length).toBeLessThanOrEqual(1_024);
	});

	test("exactly at the output cap completes without outputExceeded", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner({ ...baseConfig, maxOutputBytes: 1_024 }, pathEnv);
		const result = await runner(["bun", scriptFile('process.stdout.write("x".repeat(1_024))')], {
			cwd: sandboxWorkDir,
		});
		expect(result.exitCode).toBe(0);
		expect(result.outputExceeded).toBeFalsy();
		expect(result.stdout.length).toBe(1_024);
	});

	test("F65/F66: bad-cwd run settles without leaking scratch; combined streams under the per-stream cap do not trip outputExceeded", async () => {
		const scratch = () => readdirSync(tmpdir()).filter((n) => n.startsWith("trex-scratch-")).length;
		const before = scratch();
		const bad = createSandboxRunner(baseConfig, pathEnv);
		try {
			const r = await bad(["bun", "-v"], { cwd: "/nonexistent-trex-cwd-xyz" });
			expect(r.spawnFailed).toBe(true);
		} catch {
			/* SandboxRefusal/rejection also settles */
		}
		expect(scratch()).toBe(before);
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner({ ...baseConfig, maxOutputBytes: 1_024 }, pathEnv);
		const result = await runner(
			[
				"bun",
				scriptFile('process.stdout.write("x".repeat(900)); process.stderr.write("y".repeat(900));'),
			],
			{ cwd: sandboxWorkDir },
		);
		expect(result.exitCode).toBe(0);
		expect(result.outputExceeded).toBeFalsy();
		expect(result.stdout.length).toBe(900);
		expect(result.stderr.length).toBe(900);
	});

	test("a self-SIGTERM run records the signal (never an env gap)", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner(baseConfig, pathEnv);
		const result = await runner(["bun", scriptFile('process.kill(process.pid, "SIGTERM")')], {
			cwd: sandboxWorkDir,
		});
		expect(result.exitCode).toBeNull();
		expect(result.signal).toBe("SIGTERM");
	});

	test("only a real signal death is reported: SIGKILL is, a forged report is not", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner(baseConfig, pathEnv);
		const killed = await runner(["bun", scriptFile('process.kill(process.pid, "SIGKILL")')], {
			cwd: sandboxWorkDir,
		});
		expect(killed.exitCode).toBeNull();
		expect(killed.signal).toBe("SIGKILL");
		// The report pipe is not open in the command, so it has nothing to write to.
		const forged = await runner(
			[
				"bun",
				scriptFile(
					'try { require("node:fs").writeSync(3, "15"); } catch { console.log("no pipe"); } process.exit(143);',
				),
			],
			{ cwd: sandboxWorkDir },
		);
		expect(forged.exitCode).toBe(143);
		expect(forged.signal).toBeFalsy();
		expect(forged.stdout).toContain("no pipe");
	});

	test("F-51: a plain exit(137) is not rewritten as a SIGKILL", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner(baseConfig, pathEnv);
		const result = await runner(["bun", scriptFile("process.exit(137)")], {
			cwd: sandboxWorkDir,
		});
		expect(result.exitCode).toBe(137);
		expect(result.signal).toBeFalsy();
		// F-50: a plain exit(143) is an ordinary exit, never a signal.
		const forwarded = await runner(["bun", scriptFile("process.exit(143)")], {
			cwd: sandboxWorkDir,
		});
		expect(forwarded.exitCode).toBe(143);
		expect(forwarded.signal).toBeFalsy();
	});

	test("F58: host /tmp files are invisible inside and sandbox /tmp writes do not persist on the host", async () => {
		if (!HAS_BWRAP) return;
		const canary = join(tmpdir(), "trex-host-canary-507");
		const persist = join(tmpdir(), "trex-sandbox-persist-507");
		rmSync(persist, { force: true });
		writeFileSync(canary, "host-secret");
		try {
			const runner = createSandboxRunner(baseConfig, pathEnv);
			const script = scriptFile(
				`import { readFileSync, writeFileSync } from "node:fs"; try { readFileSync(${JSON.stringify(canary)}); console.log("LEAKED"); } catch { console.log("blocked"); } writeFileSync(${JSON.stringify(persist)}, "x");`,
			);
			const result = await runner(["bun", script], { cwd: sandboxWorkDir });
			expect(result.stdout).toContain("blocked");
			expect(result.stdout).not.toContain("LEAKED");
			expect(existsSync(persist)).toBe(false);
		} finally {
			rmSync(canary, { force: true });
			rmSync(persist, { force: true });
		}
	});

	test("F34: multibyte UTF-8 split across chunks (incl. mid-character) decodes intact", async () => {
		if (!HAS_BWRAP) return;
		const runner = createSandboxRunner(baseConfig, pathEnv);
		const script = scriptFile(
			`const b = Buffer.from("café-€", "utf8"); process.stdout.write(b.subarray(0, 4)); setTimeout(() => process.stdout.write(b.subarray(4)), 50);`,
		);
		const result = await runner(["bun", script], { cwd: sandboxWorkDir });
		expect(result.stdout).toContain("café-€");
		expect(result.stdout).not.toContain("\uFFFD");
	});

	test("F33: nested credential dirs are shadowed inside the sandbox", async () => {
		if (!HAS_BWRAP) return;
		const { hostDir, insideDir } = hostWorkDir();
		mkdirSync(join(hostDir, ".kube"), { recursive: true });
		writeFileSync(join(hostDir, ".kube", "config"), "kube-secret-value");
		const runner = createSandboxRunner(baseConfig, pathEnv);
		const script = scriptFile(
			`import { readFileSync } from "node:fs"; try { console.log(readFileSync(${JSON.stringify(join(insideDir, ".kube", "config"))}, "utf8")); } catch { console.log("blocked"); }`,
		);
		const result = await runner(["bun", script], { cwd: sandboxWorkDir });
		expect(result.stdout).not.toContain("kube-secret-value");
	});

	test("timeout kills the whole process group, not just the direct child", async () => {
		if (!HAS_BWRAP) return;
		const { hostDir, insideDir } = hostWorkDir();
		writeFileSync(join(hostDir, "grandchild-survived"), "");
		const marker = join(hostDir, "grandchild-survived");
		const markerInside = join(insideDir, "grandchild-survived");
		const grandchild = scriptFile(
			`setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(markerInside)}, "x"); }, 600); setTimeout(() => {}, 30_000);`,
		);
		const parent = scriptFile(
			`import { spawn } from "node:child_process"; spawn("bun", [${JSON.stringify(grandchild)}], { stdio: "ignore" }); setTimeout(() => {}, 30_000);`,
		);
		const runner = createSandboxRunner({ ...baseConfig, timeoutMs: 200 }, pathEnv);
		// F-37: marker dir must be a writable bind (not read-only /work) or
		// the grandchild's write fails EROFS regardless of the kill.
		const result = await runner(["bun", parent], {
			cwd: sandboxWorkDir,
			writablePaths: ["grandchild-survived"],
		});
		expect(result.timedOut).toBe(true);
		// Real-clock wait: the kill must land against a live child process;
		// fake timers cannot advance a spawned process group.
		await new Promise((r) => setTimeout(r, 1_000));
		// The writable bind source is pre-created (empty placeholder, like
		// every writable-file bind needs to exist); containment is proven by
		// the grandchild's "x" overwrite never landing.
		expect(existsSync(marker) && readFileSync(marker, "utf8")).not.toBe("x");
	});
});
