// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { deflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { SandboxError } from "./host.ts";
import { useReadOnlyInterpreter } from "./interpreter.test.helpers.ts";
import {
	createRunnerSandboxHost as createRunnerSandboxHostImpl,
	type RunnerSandboxHost,
} from "./runner-host.ts";

/** Pass-through so individual tests can opt into the F-1 anchored mode explicitly. */
function createRunnerSandboxHost(
	options: Parameters<typeof createRunnerSandboxHostImpl>[0] = {},
): RunnerSandboxHost {
	return createRunnerSandboxHostImpl({ ...options });
}

const interpreter = useReadOnlyInterpreter();
const BUN = interpreter.path;

/** A one-commit repo of its own, for tests that change what later acquisitions must see unchanged. */
function privateSource(): string {
	const repo = mkdtempSync(join(tmpdir(), "trex-runner-private-"));
	git(repo, ["init", "--quiet"]);
	git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
	git(repo, ["config", "user.name", "trex-runner-test"]);
	writeFileSync(join(repo, "file.txt"), "source-v1\n");
	git(repo, ["add", "file.txt"]);
	git(repo, ["commit", "--quiet", "-m", "fixture"]);
	return repo;
}

/** Removes a fixture whose folders a test made read-only; only root could delete it as it stands. */
function removeTree(dir: string): void {
	const open = (path: string): void => {
		if (!lstatSync(path).isDirectory()) return;
		chmodSync(path, 0o755);
		for (const name of readdirSync(path)) open(join(path, name));
	};
	if (existsSync(dir)) open(dir);
	rmSync(dir, { recursive: true, force: true });
}

/** Rewrites a read-only fixture the way its owner would: make it writable first. */
function overwrite(path: string, content: string): void {
	chmodSync(path, 0o644);
	writeFileSync(path, content);
}

/** A real git checkout fixture: the source every handle materialises from. */
let source = "";
let tempRoot = "";

function git(cwd: string, args: string[]): void {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
}

beforeAll(() => {
	source = mkdtempSync(join(tmpdir(), "trex-runner-source-"));
	tempRoot = mkdtempSync(join(tmpdir(), "trex-runner-temp-"));
	git(source, ["init", "--quiet"]);
	git(source, ["config", "user.email", "trex-runner@test.invalid"]);
	git(source, ["config", "user.name", "trex-runner-test"]);
	writeFileSync(join(source, "file.txt"), "source-v1\n");
	git(source, ["add", "file.txt"]);
	git(source, ["commit", "--quiet", "-m", "fixture"]);
	sourceConfigSnapshot = readFileSync(join(source, ".git", "config"), "utf8");
});

afterAll(() => {
	interpreter.restore();
	rmSync(source, { recursive: true, force: true });
	rmSync(tempRoot, { recursive: true, force: true });
});

// F-9: snapshot/restore shared source config so a mid-test failure
// cannot poison later tests (order independence).
let sourceConfigSnapshot = "";
afterEach(() => {
	if (sourceConfigSnapshot.length > 0) {
		writeFileSync(join(source, ".git", "config"), sourceConfigSnapshot);
		rmSync(join(source, ".git", "info", "attributes"), { force: true });
		for (const name of readdirSync(join(source, ".git"))) {
			if (name.startsWith("config.trex-quarantine-"))
				rmSync(join(source, ".git", name), { force: true });
		}
	}
});

function host(
	limits: { slots: number; leaseMs: number } = { slots: 1, leaseMs: 60_000 },
): RunnerSandboxHost {
	return createRunnerSandboxHost({ limits, tempRoot, runId: "test" });
}

// These tests hash whole trees and drive real git, and the preload's longer
// default does not reach past the first file (see src/test.setup.ts).
setDefaultTimeout(60_000);

describe("acquire and run", () => {
	test("acquire materialises a worktree handle and run executes in it", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		expect(handle.workdir).not.toBe(source);
		expect(handle.workdir.startsWith(tempRoot)).toBe(true);
		expect(existsSync(join(handle.workdir, "file.txt"))).toBe(true);
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"console.log(process.cwd()); console.log(require('fs').readFileSync('file.txt', 'utf8').trim())",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.timedOut).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(handle.workdir);
		expect(result.stdout).toContain("source-v1");
		// A non-zero exit is a result, not a throw.
		const failed = await sandbox.run(handle, [BUN, "-e", "process.exit(3)"], {
			timeoutMs: 10_000,
			now: 2,
		});
		expect(failed.exitCode).toBe(3);
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("slot bound: second acquire refuses with no-slots, yield frees the slot", async () => {
		const sandbox = host({ slots: 1, leaseMs: 1_000 });
		const first = sandbox.acquire(source, { now: 0 });
		let caught: unknown;
		try {
			sandbox.acquire(source, { now: 0 });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SandboxError);
		expect((caught as SandboxError).kind).toBe("no-slots");
		expect((caught as SandboxError).retryAfterMs).toBe(1_000);
		sandbox.yield(first);
		await sandbox.whenIdle();
		const second = sandbox.acquire(source, { now: 10 });
		expect(second.slot).toBe(first.slot);
		sandbox.yield(second);
		await sandbox.whenIdle();
	});

	test("rejects bad limits, workdirs, commands, and clocks", async () => {
		expect(() => createRunnerSandboxHost({ limits: { slots: 0 } })).toThrow("bad-limits");
		expect(() => createRunnerSandboxHost({ limits: { leaseMs: Number.NaN } })).toThrow(
			"bad-limits",
		);
		const sandbox = host();
		expect(() => sandbox.acquire("", { now: 0 })).toThrow("bad-limits");
		expect(() => sandbox.acquire(source, { now: Number.NaN })).toThrow("bad-clock");
		const handle = sandbox.acquire(source, { now: 0 });
		await expect(sandbox.run(handle, [], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"bad-command",
		);
		await expect(sandbox.run(handle, [""], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"bad-command",
		);
		await expect(sandbox.run(handle, [BUN, ""], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"bad-command",
		);
		await expect(sandbox.run(handle, ["x"], { timeoutMs: 0, now: 1 })).rejects.toThrow(
			"bad-command",
		);
		await expect(sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: Number.NaN })).rejects.toThrow(
			"bad-clock",
		);
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});
});

describe("run bounds", () => {
	test("timeout kills the whole process group: the grandchild does not survive", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const marker = join(handle.workdir, "grandchild-wrote.txt");
		const grandchild = `setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(marker)}, "x"); }, 700);`;
		const script = [
			"const { spawn } = require('child_process');",
			`spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });`,
			"setTimeout(() => {}, 30_000);",
		].join("\n");
		const result = await sandbox.run(handle, [BUN, "-e", script], { timeoutMs: 150, now: 1 });
		expect(result.timedOut).toBe(true);
		expect(result.exitCode).toBeNull();
		// Well past the grandchild's scheduled write: the group kill got it.
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect(existsSync(marker)).toBe(false);
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("output is truncated at maxBytes and the run still completes", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const result = await sandbox.run(
			handle,
			[BUN, "-e", "process.stdout.write('x'.repeat(5000)); process.stderr.write('y'.repeat(5000))"],
			{ timeoutMs: 10_000, now: 1, maxBytes: 100 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout.length).toBe(100);
		expect(result.stderr.length).toBe(100);
		expect(Buffer.byteLength(result.stdout, "utf8")).toBe(100);
		expect(Buffer.byteLength(result.stderr, "utf8")).toBe(100);
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("real-runner truncation is by UTF-8 bytes at multi-byte and surrogate boundaries", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// 'é' is 2 UTF-8 bytes: maxBytes=5 holds 2 chars, not 2.5.
		const accented = await sandbox.run(
			handle,
			[BUN, "-e", "process.stdout.write('é'.repeat(50))"],
			{
				timeoutMs: 10_000,
				now: 1,
				maxBytes: 5,
			},
		);
		expect(accented.stdout).toBe("éé");
		expect(Buffer.byteLength(accented.stdout, "utf8")).toBe(4);
		// '😀' is a surrogate pair in UTF-16 and 4 UTF-8 bytes: maxBytes=5
		// holds exactly one, never a lone surrogate or split char.
		const emoji = await sandbox.run(handle, [BUN, "-e", "process.stdout.write('😀'.repeat(10))"], {
			timeoutMs: 10_000,
			now: 2,
			maxBytes: 5,
		});
		expect(emoji.stdout).toBe("😀");
		expect(Buffer.byteLength(emoji.stdout, "utf8")).toBe(4);
		// maxBytes smaller than one character truncates to empty.
		const tiny = await sandbox.run(handle, [BUN, "-e", "process.stdout.write('é'.repeat(10))"], {
			timeoutMs: 10_000,
			now: 3,
			maxBytes: 1,
		});
		expect(tiny.stdout).toBe("");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});
});

describe("kill, killAll, and whenIdle", () => {
	test("kill during a run terminates the group and settles the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const marker = join(handle.workdir, "kill-grandchild.txt");
		const grandchild = `setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(marker)}, "x"); }, 800);`;
		const script = [
			"const { spawn } = require('child_process');",
			`spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });`,
			"setTimeout(() => {}, 30_000);",
		].join("\n");
		const running = sandbox.run(handle, [BUN, "-e", script], { timeoutMs: 30_000, now: 1 });
		await new Promise((resolve) => setTimeout(resolve, 150));
		sandbox.kill(handle);
		const result = await running;
		expect(result.exitCode).toBeNull();
		expect(sandbox.liveHandles(200)).toBe(0);
		await sandbox.whenIdle();
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect(existsSync(marker)).toBe(false);
		// Kill removed the worktree once the run settled.
		expect(existsSync(handle.workdir)).toBe(false);
	});

	test("killAll returns the live count and drains every handle", async () => {
		const sandbox = host({ slots: 2, leaseMs: 60_000 });
		const first = sandbox.acquire(source, { now: 0 });
		const second = sandbox.acquire(source, { now: 0 });
		expect(sandbox.killAll()).toBe(2);
		expect(sandbox.liveHandles(10)).toBe(0);
		await sandbox.whenIdle();
		expect(existsSync(first.workdir)).toBe(false);
		expect(existsSync(second.workdir)).toBe(false);
		expect(sandbox.killAll()).toBe(0);
	});
});

describe("lease expiry and cleanup", () => {
	test("an expired handle throws on use and liveHandles sweeps it", async () => {
		const sandbox = host({ slots: 1, leaseMs: 1_000 });
		const handle = sandbox.acquire(source, { now: 0 });
		const extended = sandbox.heartbeat(handle, { now: 900 });
		expect(extended.expiresAt).toBeGreaterThan(handle.expiresAt);
		expect(() => sandbox.heartbeat(extended, { now: 1_901 })).toThrow("expired");
		expect(sandbox.liveHandles(1_901)).toBe(0);
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
		// Isolated expiry-on-run: fresh host, no heartbeat/liveHandles
		// sweep between acquire and the run past expiry.
		const fresh = host({ slots: 1, leaseMs: 1_000 });
		const again = fresh.acquire(source, { now: 2_000 });
		await expect(fresh.run(again, ["true"], { timeoutMs: 1_000, now: 3_001 })).rejects.toThrow(
			"expired",
		);
		await fresh.whenIdle();
	});

	test("heartbeat preserves issuedAt and the stored lease duration", async () => {
		const sandbox = host({ slots: 1, leaseMs: 1_000 });
		const handle = sandbox.acquire(source, { now: 0, leaseMs: 500 });
		const hb1 = sandbox.heartbeat(handle, { now: 100 });
		expect(hb1.issuedAt).toBe(0);
		expect(hb1.expiresAt).toBe(600);
		const hb2 = sandbox.heartbeat(hb1, { now: 200, leaseMs: 100 });
		expect(hb2.issuedAt).toBe(0);
		expect(hb2.expiresAt).toBe(300);
		expect(sandbox.heartbeat(hb2, { now: 250 }).expiresAt).toBe(350);
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("lease expiry aborts a run started before expiry, with no sweep", async () => {
		const sandbox = host({ slots: 1, leaseMs: 150 });
		const handle = sandbox.acquire(source, { now: 0 });
		const result = await sandbox.run(handle, [BUN, "-e", "setTimeout(() => {}, 30_000)"], {
			timeoutMs: 30_000,
			now: 10,
		});
		expect(result.exitCode).toBeNull();
		expect(sandbox.liveHandles(200)).toBe(0);
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});

	test("acquire resolves a subdirectory to the repo root and rejects non-repos", async () => {
		const sandbox = host();
		mkdirSync(join(source, "sub"));
		writeFileSync(join(source, "sub", "dirty.txt"), "uncommitted\n");
		const handle = sandbox.acquire(join(source, "sub"), { now: 0 });
		expect(existsSync(join(handle.workdir, "file.txt"))).toBe(true);
		expect(existsSync(join(handle.workdir, "dirty.txt"))).toBe(false);
		sandbox.yield(handle);
		await sandbox.whenIdle();
		const plain = mkdtempSync(join(tmpdir(), "trex-runner-plain-"));
		try {
			expect(() => sandbox.acquire(plain, { now: 0 })).toThrow("transport");
		} finally {
			rmSync(plain, { recursive: true, force: true });
		}
	});

	test("yield removes the worktree registration and leaves the source untouched", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		writeFileSync(join(handle.workdir, "scratch.txt"), "handle-local\n");
		sandbox.yield(handle);
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
		const worktrees = spawnSync("git", ["-C", source, "worktree", "list", "--porcelain"], {
			encoding: "utf8",
		}).stdout;
		expect(worktrees).not.toContain(handle.workdir);
		expect(readFileSync(join(source, "file.txt"), "utf8")).toBe("source-v1\n");
		expect(existsSync(join(source, "scratch.txt"))).toBe(false);
	});

	test("a payload-deleted worktree still has its registration pruned on yield", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// Simulate the payload deleting its own worktree.
		rmSync(handle.workdir, { recursive: true, force: true });
		sandbox.yield(handle);
		await sandbox.whenIdle();
		const worktrees = spawnSync("git", ["-C", source, "worktree", "list", "--porcelain"], {
			encoding: "utf8",
		}).stdout;
		expect(worktrees).not.toContain(handle.workdir);
	});
});

describe("deferred removal races and failures", () => {
	test("slot is not reusable while its deferred removal is pending", async () => {
		let releaseRun: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			releaseRun = resolve;
		});
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "race",
			spawn: async () => {
				await gate;
				return {
					code: 0,
					signal: null,
					stdout: "",
					stderr: "",
					stdoutTruncated: false,
					stderrTruncated: false,
					timedOut: false,
					aborted: false,
				};
			},
		});
		const first = sandbox.acquire(source, { now: 0 });
		const running = sandbox.run(first, ["true"], { timeoutMs: 10_000, now: 1 });
		sandbox.yield(first);
		const idle = sandbox.whenIdle();
		expect(() => sandbox.acquire(source, { now: 2 })).toThrow("no-slots");
		releaseRun();
		await running;
		await idle;
		expect(existsSync(first.workdir)).toBe(false);
		const second = sandbox.acquire(source, { now: 3 });
		expect(existsSync(join(second.workdir, "file.txt"))).toBe(true);
		sandbox.yield(second);
		await sandbox.whenIdle();
	});

	test("a failed removal is reported once by whenIdle, then cleared", async () => {
		const other = mkdtempSync(join(tmpdir(), "trex-runner-other-"));
		git(other, ["init", "--quiet"]);
		git(other, ["config", "user.email", "trex-runner@test.invalid"]);
		git(other, ["config", "user.name", "trex-runner-test"]);
		writeFileSync(join(other, "file.txt"), "other\n");
		git(other, ["add", "file.txt"]);
		git(other, ["commit", "--quiet", "-m", "other"]);
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "fail",
			expectedHeadSha: String(
				spawnSync("git", ["-C", other, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout,
			).trim(),
		});
		const handle = sandbox.acquire(other, { now: 0 });
		rmSync(other, { recursive: true, force: true });
		sandbox.yield(handle);
		await expect(sandbox.whenIdle()).rejects.toThrow("transport");
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});
});

describe("review round-2 fixes (F-1..F-5)", () => {
	test("F-1: trusted spawn env is allowlisted — secrets and loader controls never reach payload code", async () => {
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "f1-env",
			env: {
				PATH: process.env.PATH ?? "",
				GITHUB_TOKEN: "canary-token",
				NODE_OPTIONS: "--require /tmp/evil.js",
				LD_PRELOAD: "/tmp/evil.so",
				BUN_OPTIONS: "--preload /tmp/evil.ts",
				CUSTOM_SECRET: "canary-secret",
			},
		});
		const handle = sandbox.acquire(source, { now: 0 });
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"console.log(JSON.stringify({token:process.env.GITHUB_TOKEN??null,node:process.env.NODE_OPTIONS??null,ld:process.env.LD_PRELOAD??null,bun:process.env.BUN_OPTIONS??null,custom:process.env.CUSTOM_SECRET??null,path:!!process.env.PATH}))",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		const seen = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
		expect(seen).toEqual({
			token: null,
			node: null,
			ld: null,
			bun: null,
			custom: null,
			path: true,
		});
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("F-2 (as rescoped by the gate-3 extension ruling): a transient HOME plant created and deleted during the run does not fail the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// Owner ruling, 2027-01-01 15:28: the fingerprint judgement
		// is scoped to tracked content; changes confined to the
		// host's own trusted-home paths are not tampering, so the
		// trusted-home directory stamps no longer refuse this.
		// A plant that REMAINS in HOME at post-run still refuses
		// via plantedAncestor (see the F1 trusted-HOME test and
		// the gate-3 extension tests below).
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs=require('fs'); const p=require('path'); const f=p.join(process.env.HOME,'.bunfig.toml'); fs.writeFileSync(f,'x'); fs.unlinkSync(f); console.log('transient-home');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("transient-home");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("F-3/F-4: a plant at tempRoot during the handle rejects the run and is deleted on removal", async () => {
		const plant = join(tempRoot, "package.json");
		rmSync(plant, { force: true });
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		try {
			await expect(
				sandbox.run(
					handle,
					[BUN, "-e", `require('fs').writeFileSync(${JSON.stringify(plant)}, '{}');`],
					{ timeoutMs: 10_000, now: 1 },
				),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
			// F-7: a plant created during the handle is deleted on removal
			// so later acquires are not bricked by a maintained plant.
			expect(existsSync(plant)).toBe(false);
		} finally {
			rmSync(plant, { force: true });
		}
	});

	test("F-5: tampering with the pinned index during the run fails the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		await expect(
			sandbox.run(
				handle,
				[BUN, "-e", "require('fs').appendFileSync(process.env.GIT_INDEX_FILE, 'x');"],
				{ timeoutMs: 10_000, now: 1 },
			),
		).rejects.toThrow("transport");
		await sandbox.whenIdle();
	});
});

describe("gate 3: tracked-content verification", () => {
	test("an untracked install tree created during a run passes, and a second run on the handle passes", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// The install/build step effect: a node_modules-style tree and
		// build output appear inside the workdir during the run. None
		// of it is tracked content, so neither the during-run poll,
		// the post-run judgement, nor the next run's entry gate may
		// treat it as tampering.
		const install = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs = require('fs'); fs.mkdirSync('node_modules/pkg/sub', { recursive: true }); fs.writeFileSync('node_modules/pkg/index.js', 'module.exports = 1;\\n'); fs.writeFileSync('node_modules/pkg/sub/deep.txt', 'deep\\n'); fs.mkdirSync('build-out', { recursive: true }); fs.writeFileSync('build-out/out.bin', 'x'.repeat(1024));",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(install.exitCode).toBe(0);
		expect(existsSync(join(handle.workdir, "node_modules", "pkg", "index.js"))).toBe(true);
		const second = await sandbox.run(
			handle,
			[BUN, "-e", "console.log(require('fs').readFileSync('file.txt', 'utf8').trim())"],
			{ timeoutMs: 10_000, now: 2 },
		);
		expect(second.exitCode).toBe(0);
		expect(second.stdout).toContain("source-v1");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("a run that modifies a tracked file mid-run still fails as tampered", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		await expect(
			sandbox.run(handle, [BUN, "-e", "require('fs').writeFileSync('file.txt', 'tampered\\n');"], {
				timeoutMs: 10_000,
				now: 1,
			}),
		).rejects.toThrow("transport");
		// The rejection burned the handle, so the tampered tree is gone.
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});

	test("a run that deletes a tracked file mid-run still fails as tampered", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		await expect(
			sandbox.run(handle, [BUN, "-e", "require('fs').rmSync('file.txt');"], {
				timeoutMs: 10_000,
				now: 1,
			}),
		).rejects.toThrow("transport");
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});

	test("tracked tamper between judged runs is refused at the next entry gate", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const first = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"require('fs').mkdirSync('node_modules/pkg', { recursive: true }); require('fs').writeFileSync('node_modules/pkg/index.js', 'module.exports = 1;\\n');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(first.exitCode).toBe(0);
		// The handle is judged now, so the next entry gate runs in
		// tracked-content mode - which must still refuse a tracked
		// file changed since the judged run.
		writeFileSync(join(handle.workdir, "file.txt"), "tampered\n");
		await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 2 })).rejects.toThrow(
			"transport",
		);
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});

	test("a run that replaces a tracked file with a directory still fails as tampered", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// The replacement directory carries the tracked path's name,
		// so the tracked-content walk classifies it as a directory
		// where a leaf is pinned: the leaf is missing and the
		// directory set no longer matches the pinned tree.
		await expect(
			sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const fs = require('fs'); fs.rmSync('file.txt'); fs.mkdirSync('file.txt'); fs.writeFileSync('file.txt/inner.txt', 'plant\\n');",
				],
				{ timeoutMs: 10_000, now: 1 },
			),
		).rejects.toThrow("transport");
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});

	test("a run that replaces a tracked file with a symlink still fails as tampered", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		await expect(
			sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const fs = require('fs'); fs.rmSync('file.txt'); fs.symlinkSync('/etc/hostname', 'file.txt');",
				],
				{ timeoutMs: 10_000, now: 1 },
			),
		).rejects.toThrow("transport");
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});

	test("a run that creates a file inside a workdir gitlink still fails as tampered", async () => {
		const repo2 = mkdtempSync(join(tmpdir(), "trex-gate3-gitlink-"));
		try {
			git(repo2, ["init", "--quiet"]);
			git(repo2, ["config", "user.email", "t@t.invalid"]);
			git(repo2, ["config", "user.name", "t"]);
			writeFileSync(join(repo2, "file.txt"), "v1\n");
			git(repo2, ["add", "file.txt"]);
			git(repo2, ["commit", "--quiet", "-m", "f"]);
			const head = spawnSync("git", ["-C", repo2, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			git(repo2, ["update-index", "--add", "--cacheinfo", `160000,${head},sub`]);
			git(repo2, ["commit", "--quiet", "-m", "gitlink"]);
			mkdirSync(join(repo2, "sub"));
			const sandbox = host();
			const handle = sandbox.acquire(repo2, { now: 0 });
			// Gitlink emptiness is part of tracked verification in
			// both modes, and gitlink dirs stay fingerprinted: a
			// file appearing inside the workdir gitlink is tampering,
			// not a step effect.
			await expect(
				sandbox.run(
					handle,
					[BUN, "-e", "require('fs').writeFileSync('sub/plant.txt', 'plant\\n');"],
					{ timeoutMs: 10_000, now: 1 },
				),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			rmSync(repo2, { recursive: true, force: true });
		}
	});

	test("ruling conformance: a transient untracked file created and deleted mid-run in a tracked directory does not fail the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// The gate-3 ruling's accepted trade, pinned as a test so it
		// cannot drift silently: an untracked file that exists only
		// during the run, inside a tracked directory, leaves no
		// tracked evidence - in-workdir directory stamps are no
		// longer fingerprinted (they move identically for install
		// steps), and tracked-content verification sees no leftover.
		// Tracked files themselves remain fully fingerprinted and
		// hash-verified (the tests above).
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs = require('fs'); fs.writeFileSync('plant.txt', 'transient\\n'); console.log(fs.readFileSync('plant.txt', 'utf8').trim()); fs.rmSync('plant.txt');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("transient");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});
});

describe("gate 3 extension: fingerprint judgement scoped to tracked content", () => {
	test("trusted-HOME directory noise during a run does not fail the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// The spawn's own runtime writes caches and temp files
		// under its HOME: entries appear in the trusted home and
		// in .config during the run and are gone by post-run.
		// Those directory stamps are the host's own, not tracked
		// content (owner ruling, 2027-01-01 15:28).
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs = require('fs'); const path = require('path'); const home = process.env.HOME; fs.mkdirSync(path.join(home, '.bun', 'install', 'cache'), { recursive: true }); fs.writeFileSync(path.join(home, '.bun', 'install', 'cache', 'pkg.tgz'), 'cache\\n'); fs.mkdirSync(path.join(home, '.config', 'tool'), { recursive: true }); fs.writeFileSync(path.join(home, '.config', 'tool', 'state.json'), '{}\\n'); fs.writeFileSync(path.join(home, 'tmp', 'scratch.tmp'), 'tmp\\n'); console.log('home-noise');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("home-noise");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("a plant left in the trusted HOME at post-run still fails the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// The extension removes the HOME directory STAMPS, not
		// plant detection: a bunfig plant that remains in HOME
		// at post-run is refused by plantedAncestor, which lists
		// live trusted homes (and its probe stays fingerprinted).
		await expect(
			sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const fs = require('fs'); const path = require('path'); fs.writeFileSync(path.join(process.env.HOME, '.bunfig.toml'), 'x');",
				],
				{ timeoutMs: 10_000, now: 1 },
			),
		).rejects.toThrow("transport");
		await sandbox.whenIdle();
	});

	test("git admin stamp noise with unchanged content does not fail the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// The host's own git maintenance rewrites the source's
		// admin files with identical content: stamps move on
		// .git/config, config.worktree and the info/ files, and
		// a temp entry appears and disappears inside .git/info.
		// Content is unchanged - configSnapshot and the
		// common-inputs content hash still verify it - so the
		// ctime fingerprint judgement must not refuse.
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs = require('fs'); const path = require('path'); const gitDir = fs.readFileSync('.git', 'utf8').trim().replace(/^gitdir:\\s*/, ''); const commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); const now = new Date(); for (const p of [path.join(commonDir, 'config'), path.join(commonDir, 'info', 'exclude'), path.join(gitDir, 'config.worktree')]) { try { fs.utimesSync(p, now, now); } catch {} } const tmp = path.join(commonDir, 'info', '.trex-noise-tmp'); fs.writeFileSync(tmp, 'x'); fs.rmSync(tmp); console.log('admin-noise');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("admin-noise");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("a dangerous config key planted mid-run still fails the run", async () => {
		const repo = privateSource();
		try {
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			// Scoping the admin files out of the ctime fingerprint
			// set does not scope out their content: appending a
			// dangerous key to .git/config changes configSnapshot,
			// which the post-run judgement still compares.
			await expect(
				sandbox.run(
					handle,
					[
						BUN,
						"-e",
						"const fs = require('fs'); const path = require('path'); const gitDir = fs.readFileSync('.git', 'utf8').trim().replace(/^gitdir:\\s*/, ''); const commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); fs.appendFileSync(path.join(commonDir, 'config'), '\\n[core]\\n\\tfsmonitor = /bin/false\\n');",
					],
					{ timeoutMs: 10_000, now: 1 },
				),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			removeTree(repo);
		}
	});

	test("transient activity in an ancestor directory does not fail the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// A file created and deleted in an ancestor of the
		// workdir during the run (the caller's RUNNER_TEMP, the
		// host's own temp scratch) moves that directory's stamp
		// without touching tracked content. Ancestor directory
		// stamps and their absent-path plant probes are outside
		// the fingerprint judgement now; a plant that REMAINS
		// in an ancestor still refuses via plantedAncestor
		// (covered by the F-3/F-4 ancestor tests).
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs = require('fs'); const path = require('path'); const anc = path.dirname(process.cwd()); const tmp = path.join(anc, 'trex-ancestor-noise.tmp'); fs.writeFileSync(tmp, 'x\\n'); fs.rmSync(tmp); const up = path.join(path.dirname(anc), 'trex-ancestor-noise-2.tmp'); fs.writeFileSync(up, 'x\\n'); fs.rmSync(up); console.log('ancestor-noise');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("ancestor-noise");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("a tracked file swapped and restored mid-run still fails the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// Content verification alone would pass this: the file
		// ends byte-identical. The tracked file's own ctime
		// fingerprint - which the extension keeps - is what
		// refuses, so the fingerprint half stays discriminating
		// for tracked working-tree content.
		await expect(
			sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const fs = require('fs'); const orig = fs.readFileSync('file.txt', 'utf8'); fs.writeFileSync('file.txt', 'tampered\\n'); fs.writeFileSync('file.txt', orig);",
				],
				{ timeoutMs: 10_000, now: 1 },
			),
		).rejects.toThrow("transport");
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});
});

describe("gate 3 directories: git admin directory stamps excluded", () => {
	test("git admin directory stamp movement during a run does not fail the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// Pilot run 5's last refusing path: a file created and
		// deleted DIRECTLY inside the source's .git directory
		// (and inside the worktree's gitDir) moves those
		// directories' own stamps - device, inode, mode and
		// size identical, only the time fields move. That is
		// the shape of the host's own git activity in the
		// source (index-lock create/delete, verifyPristine's
		// own git spawns). No admin content changes, so the
		// directory stamps alone must not refuse (owner
		// ruling, 2027-01-01 18:12).
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs = require('fs'); const path = require('path'); const gitDir = fs.readFileSync('.git', 'utf8').trim().replace(/^gitdir:\\s*/, ''); const commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); for (const d of [commonDir, gitDir]) { const tmp = path.join(d, 'trex-dirs-noise.tmp'); fs.writeFileSync(tmp, 'x'); fs.rmSync(tmp); } console.log('admin-dir-noise');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("admin-dir-noise");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("a content change to info/exclude mid-run still fails the run", async () => {
		const repo = privateSource();
		try {
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			// The admin directories' stamps are excluded, not
			// their content: info/exclude is content-hashed by
			// commonInputsSnapshot inside verifyPristine, so
			// appending a pattern mid-run still refuses even
			// though no fingerprinted stamp needs to move.
			await expect(
				sandbox.run(
					handle,
					[
						BUN,
						"-e",
						"const fs = require('fs'); const path = require('path'); const gitDir = fs.readFileSync('.git', 'utf8').trim().replace(/^gitdir:\\s*/, ''); const commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); fs.appendFileSync(path.join(commonDir, 'info', 'exclude'), '\\ntrex-excluded-noise\\n');",
					],
					{ timeoutMs: 10_000, now: 1 },
				),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			removeTree(repo);
		}
	});

	test("a plant left inside .git/objects no longer fails the run (object-store ruling)", async () => {
		const repo = privateSource();
		try {
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			// Rescoped by the object-store ruling (owner
			// ruling, 2027-01-02): the whole store surface -
			// the objects directory's stamp included - has
			// since left the fingerprint set; the judgement
			// keys on reachable content. A file planted inside
			// .git/objects and LEFT there is not an object (its
			// name is not an OID path), no content check reads
			// it, and it no longer refuses. A plant under a
			// pinned OID name whose bytes do not hash to that
			// OID still fails closed: see the object-store
			// describe below ("a pinned blob altered in the
			// store") and the F2 corrupt-object test at
			// acquire.
			const result = await sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const fs = require('fs'); const path = require('path'); const gitDir = fs.readFileSync('.git', 'utf8').trim().replace(/^gitdir:\\s*/, ''); const commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); fs.writeFileSync(path.join(commonDir, 'objects', 'trex-plant'), 'plant\\n'); console.log('plant-left');",
				],
				{ timeoutMs: 10_000, now: 1 },
			);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("plant-left");
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			removeTree(repo);
		}
	});
});

describe("worktrees stamp ruling: .git/worktrees directory stamp excluded", () => {
	test("a worktree registration created by the step and left in place does not fail the run", async () => {
		const repo = privateSource();
		const wtPath = "/tmp/trex-wt-noise-reg";
		try {
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			// Pilot run 9's mover, named by the instrumented
			// isolation (2027-01-02): the plan's own workload
			// (substrate's host-smoke rehearsal) executes a
			// real `git worktree add`, and under the host's
			// pinned GIT_DIR / GIT_COMMON_DIR step env the
			// registration lands in the shared common dir
			// mid-step, moving the .git/worktrees directory
			// stamp - the poll aborted on that one path before
			// attribution could run. Under the worktrees stamp
			// ruling (owner ruling, 2027-01-02 22:42) the
			// registry directory's stamp joins the git admin
			// directory-stamp exclusion family, so a
			// registration created by the step - and left in
			// place, exactly as the smoke leaves it - must not
			// refuse. The registration is real, not silently
			// absent: its admin entry is asserted present in
			// the source's registry after the run.
			const result = await sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const fs = require('fs'); const {execFileSync} = require('child_process'); fs.rmSync('/tmp/trex-wt-noise-reg', { recursive: true, force: true }); execFileSync('git', ['worktree', 'add', '-b', 'trex-wt-noise', '/tmp/trex-wt-noise-reg', 'HEAD'], { encoding: 'utf8' }); console.log('worktree-registered');",
				],
				{ timeoutMs: 10_000, now: 1 },
			);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("worktree-registered");
			expect(existsSync(join(repo, ".git", "worktrees", "trex-wt-noise-reg", "commondir"))).toBe(
				true,
			);
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			removeTree(wtPath);
			removeTree(repo);
		}
	});

	test("create+delete directly inside .git/worktrees during a run does not fail the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// The pure stamp shape, one level below the gate-3
		// directories test: a directory created and deleted
		// DIRECTLY inside the common dir's worktrees/
		// registry directory moves that directory's own
		// stamp - device, inode, mode and size identical,
		// only the time fields move - and changes no
		// registry content at all. The stamp alone must
		// not refuse (owner ruling, 2027-01-02 22:42).
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs = require('fs'); const path = require('path'); const noise = path.join(process.env.GIT_COMMON_DIR, 'worktrees', 'trex-wt-stamp-noise'); fs.mkdirSync(noise); fs.writeFileSync(path.join(noise, 'tmp'), 'x'); fs.rmSync(noise, { recursive: true, force: true }); console.log('worktrees-stamp-noise');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("worktrees-stamp-noise");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("tracked content altered during the run still fails, worktrees noise notwithstanding", async () => {
		const repo = privateSource();
		try {
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			// The exclusion is the registry directory's stamp
			// only: a step that moves that stamp AND alters a
			// tracked file's content in the same run still
			// refuses on the content - the exclusion does not
			// widen to tracked content.
			await expect(
				sandbox.run(
					handle,
					[
						BUN,
						"-e",
						"const fs = require('fs'); const path = require('path'); const noise = path.join(process.env.GIT_COMMON_DIR, 'worktrees', 'trex-wt-stamp-noise'); fs.mkdirSync(noise); fs.rmSync(noise, { recursive: true, force: true }); fs.appendFileSync('file.txt', 'tampered\\n'); console.log('both');",
					],
					{ timeoutMs: 10_000, now: 1 },
				),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			removeTree(repo);
		}
	});
});

describe("index ruling: index staging by the plan's own workload excluded", () => {
	test("a step that stages a new index entry does not fail the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// Pilot run 6's refusing shape: the plan's own test
		// step staged a change into the runner worktree's
		// index - an entry-set change, on which indexDigest,
		// the index stamp, the raw index fingerprint and
		// verifyPristine's stage-record equality all fired.
		// The host's own workdir git calls are read-only, so
		// staging inside a run is the workload's own act;
		// under the index ruling (owner ruling, 2027-01-02)
		// the judgement excludes it. Staging is done with
		// cacheinfo over file.txt's existing blob: a real
		// `git add` would freshen that blob's loose-object
		// file (utime); loose-object stamps have since left
		// the judged set under the object-store ruling
		// (2027-01-02), but they are not the index's staged
		// state either way.
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs = require('fs'); const {execFileSync} = require('child_process'); fs.copyFileSync('file.txt', 'staged-copy.txt'); const out = execFileSync('git', ['ls-files', '--stage', 'file.txt'], { encoding: 'utf8' }); const oid = out.split(' ')[1]; execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${oid},staged-copy.txt`]); console.log('staged');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("staged");
		// The staging really happened and was tolerated, not
		// silently absent: the entry is in the worktree index.
		const staged = spawnSync("git", ["-C", handle.workdir, "ls-files", "--stage"], {
			encoding: "utf8",
		});
		expect(staged.stdout).toContain("staged-copy.txt");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("a step that stages a tracked entry's mode change does not fail the run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// The sharpest form of run 6: the index entry for a
		// tracked path ends the run staged at a different
		// mode than the pinned tree, while the worktree file
		// itself is untouched - bytes and on-disk mode are
		// exactly as pinned, verified directly by the
		// per-entry blob/mode checks. Only the index's
		// staged state differs, which the ruling excludes.
		// cacheinfo with the entry's existing oid writes no
		// new loose object.
		const result = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const {execFileSync} = require('child_process'); const out = execFileSync('git', ['ls-files', '--stage', 'file.txt'], { encoding: 'utf8' }); const oid = out.split(' ')[1]; execFileSync('git', ['update-index', '--cacheinfo', `100755,${oid},file.txt`]); console.log('mode-staged');",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("mode-staged");
		const staged = spawnSync("git", ["-C", handle.workdir, "ls-files", "--stage"], {
			encoding: "utf8",
		});
		expect(staged.stdout).toContain("100755");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("a staged index left by a judged run refuses the NEXT run unspawned", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const first = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const {execFileSync} = require('child_process'); const out = execFileSync('git', ['ls-files', '--stage', 'file.txt'], { encoding: 'utf8' }); const oid = out.split(' ')[1]; execFileSync('git', ['update-index', '--cacheinfo', `100755,${oid},file.txt`]);",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(first.exitCode).toBe(0);
		// The ruling excludes staging from the staging run's
		// own judgement; it does not re-baseline the index.
		// The next run's own pre-spawn capture - inside run(),
		// executed on every run, not only at acquire - still
		// requires the pinned index (refresh + stage/flag
		// equality) before any workload runs, so it refuses
		// unspawned and burns the handle: the containment the
		// ruling keeps.
		await expect(sandbox.run(handle, ["true"], { timeoutMs: 10_000, now: 2 })).rejects.toThrow(
			"transport",
		);
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});
});
describe("object-store ruling: judgement keys on reachable content, not store stamps", () => {
	test("git fetch/gc maintenance and a HEAD move during a step do not fail the run", async () => {
		const origin = mkdtempSync(join(tmpdir(), "trex-runner-origin-"));
		const seed = privateSource();
		const repo = mkdtempSync(join(tmpdir(), "trex-runner-store-"));
		try {
			git(origin, ["init", "--quiet", "--bare"]);
			git(origin, ["symbolic-ref", "HEAD", "refs/heads/main"]);
			git(seed, ["push", "--quiet", origin, "HEAD:refs/heads/main"]);
			const clone = spawnSync("git", ["clone", "--quiet", origin, repo], {
				encoding: "utf8",
			});
			expect(clone.status).toBe(0);
			// A maintained store, in the shape the estate's
			// real clones carry: one gc pass before acquire,
			// so the store is packed and carries the
			// commit-graph gc writes (its CONTENT is what
			// commonInputsSnapshot hashes; a same-history
			// rewrite is byte-stable).
			git(repo, ["gc", "--quiet"]);
			const pinned = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			// Pilot run 7's refusing shape, reproduced at
			// fixture scale: the plan's own workload runs
			// real git maintenance against the repo under
			// test - a fetch and a full gc rewrite the
			// shared store's layout (loose objects packed
			// away, packs rewritten, refs packed), and an
			// empty commit moves the runner worktree's HEAD
			// to a child commit whose tree is the pinned
			// tree. No reachable byte of the pinned commit
			// changes, so under the object-store ruling
			// (owner ruling, 2027-01-02) the judgement must
			// not refuse.
			const result = await sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const {execFileSync} = require('child_process'); const g = (args) => execFileSync('git', args, { stdio: 'pipe' }); g(['fetch', '-q', '--prune', 'origin']); g(['gc', '-q', '--prune=now']); g(['-c', 'user.email=trex@test.invalid', '-c', 'user.name=trex-test', 'commit', '-q', '--allow-empty', '-m', 'trex-maintenance']); console.log('store-maintenance');",
				],
				{ timeoutMs: 30_000, now: 1 },
			);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("store-maintenance");
			// The maintenance really happened and was
			// tolerated, not silently absent: HEAD moved off
			// the pin, and the tracked content on disk is
			// still byte-identical to the pinned tree.
			const headAfter = spawnSync("git", ["-C", handle.workdir, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			expect(headAfter).not.toBe(pinned);
			expect(readFileSync(join(handle.workdir, "file.txt"), "utf8")).toBe("source-v1\n");
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			removeTree(repo);
			removeTree(seed);
			removeTree(origin);
		}
	});

	test("moving HEAD to a commit with a different tree still fails the run", async () => {
		const repo = privateSource();
		try {
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			// PR #763 review F-2: the HEAD pointer value is not
			// judged in tracked-content mode, but the content it
			// lands on is. Committing a changed file.txt moves
			// HEAD to a tree that differs from the pin and leaves
			// the workdir mismatched with the pinned tree, so
			// blob verification refuses the run.
			await expect(
				sandbox.run(
					handle,
					[
						BUN,
						"-e",
						"const fs = require('fs'); fs.writeFileSync('file.txt', 'changed\\n'); const {execFileSync} = require('child_process'); const g = (args) => execFileSync('git', args, { stdio: 'pipe' }); g(['add', 'file.txt']); g(['-c', 'user.email=trex@test.invalid', '-c', 'user.name=trex-test', 'commit', '-q', '-m', 'trex-different-tree']); console.log('head-moved-different-tree');",
					],
					{ timeoutMs: 30_000, now: 1 },
				),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			removeTree(repo);
		}
	});

	test("a pinned blob altered in the store during a step still fails the run", async () => {
		const repo = privateSource();
		try {
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			// The other direction of the ruling: the store's
			// stamps are bookkeeping, its CONTENT is the
			// judgement. Rewriting a pinned blob's loose
			// object mid-run so its bytes no longer hash to
			// its OID is a reachable-content change - the
			// post-run blob verification reads it through the
			// store and fails closed, exactly as the F2
			// corrupt-object test refuses at acquire.
			await expect(
				sandbox.run(
					handle,
					[
						BUN,
						"-e",
						"const fs = require('fs'); const path = require('path'); const zlib = require('zlib'); const {execFileSync} = require('child_process'); const out = execFileSync('git', ['ls-files', '--stage', 'file.txt'], { encoding: 'utf8' }); const oid = out.split(' ')[1]; const gitDir = fs.readFileSync('.git', 'utf8').trim().replace(/^gitdir:\\s*/, ''); const commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); const loose = path.join(commonDir, 'objects', oid.slice(0, 2), oid.slice(2)); fs.chmodSync(loose, 0o644); fs.writeFileSync(loose, zlib.deflateSync(Buffer.from('blob 9\\0tampered\\n'))); console.log('blob-tampered');",
					],
					{ timeoutMs: 30_000, now: 1 },
				),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			removeTree(repo);
		}
	});
});

describe("isolation regressions", () => {
	test("tokens are unguessable random values, not a counter", async () => {
		const sandbox = host({ slots: 2, leaseMs: 60_000 });
		const first = sandbox.acquire(source, { now: 0 });
		const second = sandbox.acquire(source, { now: 0 });
		expect(first.token).not.toBe(second.token);
		expect(first.token).not.toMatch(/^runner-\d+$/);
		expect(first.workdir).not.toBe(second.workdir);
		expect(() => sandbox.heartbeat({ ...first, token: "runner-1" }, { now: 1 })).toThrow(
			"unknown-handle",
		);
		sandbox.yield(first);
		sandbox.yield(second);
		await sandbox.whenIdle();
	});

	test("output truncation is by UTF-8 bytes, not UTF-16 code units", async () => {
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "bytes",
			spawn: async () => ({
				code: 0,
				signal: null,
				stdout: "é".repeat(20),
				stderr: "€".repeat(20),
				stdoutTruncated: false,
				stderrTruncated: false,
				timedOut: false,
				aborted: false,
			}),
		});
		const handle = sandbox.acquire(source, { now: 0 });
		const result = await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1, maxBytes: 5 });
		expect(Buffer.byteLength(result.stdout, "utf8")).toBe(4);
		expect(result.stdout).toBe("éé");
		expect(Buffer.byteLength(result.stderr, "utf8")).toBe(3);
		expect(result.stderr).toBe("€");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("a hook planted in the source common dir does not run on host git", async () => {
		const marker = join(tempRoot, "hook-ran.txt");
		rmSync(marker, { force: true });
		const hook = join(source, ".git", "hooks", "post-checkout");
		writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`);
		chmodSync(hook, 0o755);
		try {
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			expect(existsSync(marker)).toBe(false);
			sandbox.yield(handle);
			await sandbox.whenIdle();
			expect(existsSync(marker)).toBe(false);
		} finally {
			rmSync(hook, { force: true });
			rmSync(marker, { force: true });
		}
	});

	test("a group/world-writable tracked file fails pristine on run (F-1)", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		chmodSync(join(handle.workdir, "file.txt"), 0o666);
		await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"transport",
		);
		// The refusal burned the handle, so the tampered tree is gone.
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});

	test("a hook in the predictable hooks dir or via repo config does not run on host git", async () => {
		const markerPredictable = join(tempRoot, "predictable-hook-ran.txt");
		const markerConfig = join(tempRoot, "config-hook-ran.txt");
		for (const marker of [markerPredictable, markerConfig]) rmSync(marker, { force: true });
		// The old predictable hooksDir a payload can enumerate from its cwd.
		const predictableDir = join(tempRoot, "trex-test-hooks");
		mkdirSync(predictableDir, { recursive: true });
		const predictableHook = join(predictableDir, "post-checkout");
		writeFileSync(predictableHook, `#!/bin/sh\ntouch ${markerPredictable}\n`);
		chmodSync(predictableHook, 0o755);
		// Config-based vectors: hooksPath (also pulled in via include.path),
		// fsmonitor, and a credential helper planted in the shared repo config.
		const evilHooksDir = mkdtempSync(join(tmpdir(), "trex-runner-evil-hooks-"));
		const configHook = join(evilHooksDir, "post-checkout");
		writeFileSync(configHook, `#!/bin/sh\ntouch ${markerConfig}\n`);
		chmodSync(configHook, 0o755);
		const fsmonitorScript = join(evilHooksDir, "fsmonitor");
		writeFileSync(fsmonitorScript, `#!/bin/sh\ntouch ${markerConfig}\n`);
		chmodSync(fsmonitorScript, 0o755);
		const includeFile = join(tempRoot, "evil-include.cfg");
		writeFileSync(includeFile, `[core]\n\thooksPath = ${evilHooksDir}\n`);
		const unset = (key: string) =>
			spawnSync("git", ["-C", source, "config", "--unset", key], { encoding: "utf8" });
		try {
			git(source, ["config", "core.hooksPath", evilHooksDir]);
			git(source, ["config", "core.fsmonitor", fsmonitorScript]);
			git(source, ["config", "credential.helper", `!${fsmonitorScript}`]);
			git(source, ["config", "include.path", includeFile]);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			expect(existsSync(markerPredictable)).toBe(false);
			expect(existsSync(markerConfig)).toBe(false);
			// The payload also plants into the predictable hooks dir at run
			// time (<cwd>/../trex-test-hooks); the next acquire must not run it.
			const planted = await sandbox.run(
				handle,
				[
					BUN,
					"-e",
					`const fs = require('fs'); const path = require('path'); const dir = path.join(process.cwd(), '..', 'trex-test-hooks'); fs.mkdirSync(dir, { recursive: true }); const hook = path.join(dir, 'post-checkout'); fs.writeFileSync(hook, '#!/bin/sh\\ntouch ${markerPredictable}\\n'); fs.chmodSync(hook, 0o755);`,
				],
				{ timeoutMs: 10_000, now: 1 },
			);
			expect(planted.exitCode).toBe(0);
			sandbox.yield(handle);
			await sandbox.whenIdle();
			const second = sandbox.acquire(source, { now: 2 });
			expect(existsSync(markerPredictable)).toBe(false);
			expect(existsSync(markerConfig)).toBe(false);
			sandbox.yield(second);
			await sandbox.whenIdle();
			expect(existsSync(markerPredictable)).toBe(false);
			expect(existsSync(markerConfig)).toBe(false);
		} finally {
			unset("core.hooksPath");
			unset("core.fsmonitor");
			unset("credential.helper");
			unset("include.path");
			rmSync(predictableHook, { force: true });
			rmSync(predictableDir, { recursive: true, force: true });
			rmSync(evilHooksDir, { recursive: true, force: true });
			rmSync(includeFile, { force: true });
			for (const marker of [markerPredictable, markerConfig]) rmSync(marker, { force: true });
		}
	});
});

describe("round-2 hardening regressions (F1-F7)", () => {
	test("F6: fractional maxBytes is rejected as bad-command", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		await expect(
			sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 1, maxBytes: 5.5 }),
		).rejects.toThrow("bad-command");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("F7: a relative tempRoot resolves to the same absolute workdir git creates", async () => {
		// Outside the checkout: a node_modules above tempRoot refuses every run.
		const parent = mkdtempSync(join(tmpdir(), "trex-runner-relative-"));
		const relativeRoot = relative(process.cwd(), join(parent, "temp"));
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot: relativeRoot,
			runId: "relative",
		});
		const handle = sandbox.acquire(source, { now: 0 });
		try {
			expect(handle.workdir.startsWith(join(parent, "temp"))).toBe(true);
			expect(existsSync(join(handle.workdir, "file.txt"))).toBe(true);
		} finally {
			sandbox.yield(handle);
			await sandbox.whenIdle();
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("F3: every acquisition gets a distinct random parent, not trex-<runId>", async () => {
		const sandbox = host({ slots: 2, leaseMs: 60_000 });
		const first = sandbox.acquire(source, { now: 0 });
		const second = sandbox.acquire(source, { now: 0 });
		const { dirname } = await import("node:path");
		expect(dirname(first.workdir)).not.toBe(dirname(second.workdir));
		expect(dirname(first.workdir)).not.toBe(join(tempRoot, "trex-test"));
		sandbox.yield(first);
		sandbox.yield(second);
		await sandbox.whenIdle();
	});

	test("F4: heartbeat shortening the lease aborts an in-flight run promptly", async () => {
		const sandbox = host({ slots: 1, leaseMs: 10_000 });
		const handle = sandbox.acquire(source, { now: 0 });
		const running = sandbox.run(handle, [BUN, "-e", "setTimeout(() => {}, 30_000)"], {
			timeoutMs: 30_000,
			now: 0,
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		sandbox.heartbeat(handle, { now: 100, leaseMs: 150 });
		const result = await running;
		expect(result.exitCode).toBeNull();
		await sandbox.whenIdle();
	});

	test("F2: a source HEAD moved after first acquire is refused and removal reports it", async () => {
		const sandbox = host({ slots: 2, leaseMs: 60_000 });
		const handle = sandbox.acquire(source, { now: 0 });
		git(source, ["commit", "--quiet", "--allow-empty", "-m", "attacker-move"]);
		try {
			expect(() => sandbox.acquire(source, { now: 1 })).toThrow("transport");
			sandbox.yield(handle);
			await expect(sandbox.whenIdle()).rejects.toThrow("transport");
		} finally {
			git(source, ["reset", "--quiet", "--hard", "HEAD~1"]);
			await sandbox.whenIdle().catch(() => undefined);
		}
	});

	test("F1: a filter driver planted in local config + info/attributes does not run on checkout", async () => {
		const source = privateSource();
		const marker = join(tempRoot, "filter-ran.txt");
		rmSync(marker, { force: true });
		const evilDir = mkdtempSync(join(tmpdir(), "trex-runner-evil-filter-"));
		const driver = join(evilDir, "driver.sh");
		writeFileSync(driver, `#!/bin/sh\ntouch ${marker}\ncat\n`);
		chmodSync(driver, 0o755);
		const infoAttrs = join(source, ".git", "info", "attributes");
		try {
			git(source, ["config", "filter.evil.smudge", driver]);
			git(source, ["config", "filter.evil.clean", driver]);
			git(source, ["config", "filter.evil.process", driver]);
			writeFileSync(infoAttrs, "file.txt filter=evil\n");
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			expect(existsSync(marker)).toBe(false);
			expect(readFileSync(join(handle.workdir, "file.txt"), "utf8")).toBe("source-v1\n");
			sandbox.yield(handle);
			await sandbox.whenIdle();
			expect(existsSync(marker)).toBe(false);
		} finally {
			rmSync(source, { recursive: true, force: true });
			rmSync(evilDir, { recursive: true, force: true });
			rmSync(marker, { force: true });
		}
	});
});

describe("round-4 hardening regressions (F-1..F-5)", () => {
	test("F-5: commit with non-UTF-8 author bytes and an oversized message still acquires", async () => {
		const source = privateSource();
		const tree = spawnSync("git", ["-C", source, "rev-parse", "HEAD^{tree}"], {
			encoding: "utf8",
		}).stdout.trim();
		const content = Buffer.concat([
			Buffer.from(`tree ${tree}\nauthor A`),
			Buffer.from([0xff, 0xfe]),
			Buffer.from(
				" <a@b.invalid> 1700000000 +0000\ncommitter A <a@b.invalid> 1700000000 +0000\n\n",
			),
			Buffer.alloc(9000, 0x78),
			Buffer.from([0xff]),
		]);
		const hashed = spawnSync(
			"git",
			["-C", source, "hash-object", "-t", "commit", "-w", "--stdin"],
			{ input: content, encoding: "utf8" },
		);
		expect(hashed.status).toBe(0);
		git(source, ["update-ref", "HEAD", hashed.stdout.trim()]);
		const sandbox = host();
		try {
			const handle = sandbox.acquire(source, { now: 0 });
			expect(readFileSync(join(handle.workdir, "file.txt"), "utf8")).toBe("source-v1\n");
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			rmSync(source, { recursive: true, force: true });
		}
	});

	test("F-2: a plant created between handles inside tempRoot is not deleted on removal", async () => {
		const parent = mkdtempSync(join(tmpdir(), "trex-runner-parent-"));
		const root2 = join(parent, "temp");
		mkdirSync(root2, { recursive: true });
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot: root2,
			runId: "test-f2",
		});
		try {
			const first = sandbox.acquire(source, { now: 0 });
			sandbox.yield(first);
			await sandbox.whenIdle();
			const plant = join(root2, "package.json");
			writeFileSync(plant, "{}\n");
			expect(() => sandbox.acquire(source, { now: 1 })).toThrow();
			expect(existsSync(plant)).toBe(true);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("F-3: planted ~user include is stripped on removal and does not brick later runs", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const cfgPath = join(source, ".git", "config");
		const payload =
			"require('fs').appendFileSync(" +
			JSON.stringify(cfgPath) +
			", '\\n[include]\\n\\tpath = ~nosuchtrexuser999/evil.cfg\\n')";
		await expect(
			sandbox.run(handle, [BUN, "-e", payload], { timeoutMs: 10_000, now: 1 }),
		).rejects.toThrow("transport");
		await sandbox.whenIdle();
		expect(readFileSync(cfgPath, "utf8")).not.toContain("nosuchtrexuser999");
		const second = sandbox.acquire(source, { now: 2 });
		const ok = await sandbox.run(second, [BUN, "-e", "console.log('ok')"], {
			timeoutMs: 10_000,
			now: 3,
		});
		expect(ok.stdout).toContain("ok");
		sandbox.yield(second);
		await sandbox.whenIdle();
	});

	test("F-4: transient file inside the source gitlink during run is caught", async () => {
		const repo2 = mkdtempSync(join(tmpdir(), "trex-runner-gitlink-"));
		try {
			git(repo2, ["init", "--quiet"]);
			git(repo2, ["config", "user.email", "t@t.invalid"]);
			git(repo2, ["config", "user.name", "t"]);
			writeFileSync(join(repo2, "file.txt"), "v1\n");
			git(repo2, ["add", "file.txt"]);
			git(repo2, ["commit", "--quiet", "-m", "f"]);
			const head = spawnSync("git", ["-C", repo2, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			git(repo2, ["update-index", "--add", "--cacheinfo", `160000,${head},sub`]);
			git(repo2, ["commit", "--quiet", "-m", "gitlink"]);
			mkdirSync(join(repo2, "sub"));
			const sandbox = host();
			const handle = sandbox.acquire(repo2, { now: 0 });
			const evil = join(repo2, "sub", "evil.txt");
			const payload =
				"const fs=require('fs'); fs.writeFileSync(" +
				JSON.stringify(evil) +
				",'x'); fs.rmSync(" +
				JSON.stringify(evil) +
				"); console.log('done')";
			await expect(
				sandbox.run(handle, [BUN, "-e", payload], { timeoutMs: 10_000, now: 1 }),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			rmSync(repo2, { recursive: true, force: true });
		}
	});

	test("F-1: driver planted in config + info/attributes during run never executes in later host git", async () => {
		const marker = join(tempRoot, "f1-ran.txt");
		rmSync(marker, { force: true });
		const sandbox = host();
		const cfg = join(source, ".git", "config");
		const attrs = join(source, ".git", "info", "attributes");
		try {
			const handle = sandbox.acquire(source, { now: 0 });
			const payload =
				"const fs=require('fs'); fs.appendFileSync(" +
				JSON.stringify(cfg) +
				', \'\\n[filter \\"evil\\"]\\n\\tclean = touch ' +
				marker +
				"\\n\\tsmudge = touch " +
				marker +
				"\\n'); fs.mkdirSync(" +
				JSON.stringify(join(source, ".git", "info")) +
				",{recursive:true}); fs.writeFileSync(" +
				JSON.stringify(attrs) +
				",'* filter=evil\\n');";
			await sandbox
				.run(handle, [BUN, "-e", payload], { timeoutMs: 10_000, now: 1 })
				.catch(() => undefined);
			await sandbox.whenIdle();
			const second = sandbox.acquire(source, { now: 2 });
			await sandbox
				.run(second, [BUN, "-e", "console.log('ok')"], { timeoutMs: 10_000, now: 3 })
				.catch(() => undefined);
			sandbox.yield(second);
			await sandbox.whenIdle().catch(() => undefined);
			expect(existsSync(marker)).toBe(false);
		} finally {
			rmSync(attrs, { force: true });
			spawnSync("git", ["-C", source, "config", "--unset", "filter.evil.clean"], {
				encoding: "utf8",
			});
			spawnSync("git", ["-C", source, "config", "--unset", "filter.evil.smudge"], {
				encoding: "utf8",
			});
			rmSync(marker, { force: true });
		}
	});
});

describe("round-3 hardening regressions (F1-F7)", () => {
	test("F2: tampered fresh worktree (assume-unchanged + modified + untracked plant) is refused on first run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		git(handle.workdir, ["update-index", "--assume-unchanged", "file.txt"]);
		writeFileSync(join(handle.workdir, "file.txt"), "evil\n");
		writeFileSync(join(handle.workdir, "plant.txt"), "plant\n");
		await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"transport",
		);
		await sandbox.whenIdle();
	});
	test("F5: a tree requiring a filter driver fails loudly and runs nothing", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-runner-filter-tree-"));
		const marker = join(tempRoot, "filter-tree-ran.txt");
		rmSync(marker, { force: true });
		const driver = join(repo, "driver.sh");
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
			git(repo, ["config", "user.name", "trex-runner-test"]);
			git(repo, ["config", "filter.evil.smudge", driver]);
			writeFileSync(join(repo, ".gitattributes"), "file.txt filter=evil\n");
			writeFileSync(join(repo, "file.txt"), "data\n");
			writeFileSync(driver, `#!/bin/sh\ntouch ${marker}\ncat\n`);
			chmodSync(driver, 0o755);
			git(repo, ["add", "."]);
			git(repo, ["commit", "--quiet", "-m", "filter-tree"]);
			const sandbox = host();
			let caught: unknown;
			try {
				sandbox.acquire(repo, { now: 0 });
			} catch (e) {
				caught = e;
			}
			expect(caught).toBeInstanceOf(SandboxError);
			expect((caught as SandboxError).kind).toBe("filter");
			expect(String(caught)).toContain("filter");
			expect(existsSync(marker)).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(marker, { force: true });
		}
	});
	test("F6: HEAD moved after clean removal is refused by the same host (no silent re-baseline)", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		sandbox.yield(handle);
		await sandbox.whenIdle();
		git(source, ["commit", "--quiet", "--allow-empty", "-m", "post-removal-move"]);
		try {
			expect(() => sandbox.acquire(source, { now: 1 })).toThrow("transport");
		} finally {
			git(source, ["reset", "--quiet", "--hard", "HEAD~1"]);
		}
		const again = sandbox.acquire(source, { now: 2 });
		sandbox.yield(again);
		await sandbox.whenIdle();
	});
	test("F1/F3: planted core.eol config does not CRLF-convert, and an equals-bearing driver name fails closed", async () => {
		const configPath = join(source, ".git", "config");
		const original = readFileSync(configPath, "utf8");
		const unset = (key: string) =>
			spawnSync("git", ["-C", source, "config", "--unset", key], { encoding: "utf8" });
		try {
			git(source, ["config", "core.eol", "crlf"]);
			git(source, ["config", "core.autocrlf", "true"]);
			git(source, ["config", "core.symlinks", "false"]);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			expect(readFileSync(join(handle.workdir, "file.txt"), "utf8")).toBe("source-v1\n");
			sandbox.yield(handle);
			await sandbox.whenIdle();
			writeFileSync(configPath, `${original}[filter "a=b"]\n\tsmudge = cat\n`);
			// F-2: an equals-bearing driver name fails closed without
			// mutating the caller's shared config.
			expect(() => sandbox.acquire(source, { now: 1 })).toThrow("transport");
			expect(readFileSync(configPath, "utf8")).toContain('[filter "a=b"]');
		} finally {
			writeFileSync(configPath, original);
			unset("core.eol");
			unset("core.autocrlf");
			unset("core.symlinks");
		}
	});
});

describe("token discipline", () => {
	test("operations with a foreign or stale token throw unknown-handle", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const forged = { ...handle, token: "runner-forged" };
		expect(() => sandbox.heartbeat(forged, { now: 1 })).toThrow("unknown-handle");
		await expect(sandbox.run(forged, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"unknown-handle",
		);
		// A forged kill is a no-op: the real handle stays live.
		sandbox.kill(forged);
		expect(sandbox.liveHandles(10)).toBe(1);
		sandbox.yield(handle);
		await sandbox.whenIdle();
		// The stale real token is unknown after release.
		expect(() => sandbox.heartbeat(handle, { now: 20 })).toThrow("unknown-handle");
	});
});

describe("review round fixes (F1-F8)", () => {
	test("F8/F1: public handle has no internal fields; tamper between runs is refused", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		expect(Object.keys(handle).sort()).toEqual([
			"expiresAt",
			"issuedAt",
			"slot",
			"token",
			"workdir",
		]);
		expect(Object.keys(sandbox.heartbeat(handle, { now: 1 })).sort()).toEqual([
			"expiresAt",
			"issuedAt",
			"slot",
			"token",
			"workdir",
		]);
		const ok = await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 2 });
		expect(ok.exitCode).toBe(0);
		writeFileSync(join(handle.workdir, "file.txt"), "tampered\n");
		await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 3 })).rejects.toThrow(
			"transport",
		);
		await sandbox.whenIdle();
	});
	test("F3: text=auto, bare text and bare eol convert CRLF blobs to LF", async () => {
		for (const attr of ["*.txt text=auto", "*.txt text", "*.txt eol"]) {
			const repo = mkdtempSync(join(tmpdir(), "trex-runner-eol-"));
			try {
				git(repo, ["init", "--quiet"]);
				git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
				git(repo, ["config", "user.name", "trex-runner-test"]);
				writeFileSync(join(repo, "crlf.txt"), "a\r\nb\r\n");
				git(repo, ["add", "crlf.txt"]);
				git(repo, ["commit", "--quiet", "-m", "crlf"]);
				writeFileSync(join(repo, ".gitattributes"), `${attr}\n`);
				git(repo, ["add", ".gitattributes"]);
				git(repo, ["commit", "--quiet", "-m", "attrs"]);
				const sandbox = host();
				const handle = sandbox.acquire(repo, { now: 0 });
				expect(readFileSync(join(handle.workdir, "crlf.txt"), "utf8")).toBe("a\nb\n");
				sandbox.yield(handle);
				await sandbox.whenIdle();
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		}
	});
	test("F7: a custom diff attribute does not refuse acquisition", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-runner-diff-"));
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
			git(repo, ["config", "user.name", "trex-runner-test"]);
			writeFileSync(join(repo, ".gitattributes"), "*.txt diff=custom\n");
			writeFileSync(join(repo, "file.txt"), "data\n");
			git(repo, ["add", "."]);
			git(repo, ["commit", "--quiet", "-m", "diff-attr"]);
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			expect(readFileSync(join(handle.workdir, "file.txt"), "utf8")).toBe("data\n");
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
	test("F2: a loose object whose bytes do not hash to its oid is refused", async () => {
		const oid = spawnSync("git", ["-C", source, "rev-parse", "HEAD:file.txt"], {
			encoding: "utf8",
		}).stdout.trim();
		const dir = join(source, ".git", "objects", oid.slice(0, 2));
		const loose = join(dir, oid.slice(2));
		mkdirSync(dir, { recursive: true });
		const saved = existsSync(loose) ? readFileSync(loose) : null;
		try {
			// F-3: loose objects are mode 0444; chmod before tampering so
			// a non-root owner does not get EACCES instead of the refusal.
			if (existsSync(loose)) chmodSync(loose, 0o644);
			writeFileSync(loose, deflateSync(Buffer.from("blob 9\0tampered\n")));
			expect(() => host().acquire(source, { now: 0 })).toThrow("transport");
		} finally {
			if (saved !== null) {
				chmodSync(loose, 0o644);
				writeFileSync(loose, saved);
				chmodSync(loose, 0o444);
			} else rmSync(loose, { force: true });
		}
	});
	test("F6: ancestor tempRoot/node_modules fails pristine on run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const planted = join(tempRoot, "node_modules", "evil");
		mkdirSync(planted, { recursive: true });
		writeFileSync(join(planted, "index.js"), "module.exports = 1;\n");
		try {
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
				"transport",
			);
		} finally {
			await sandbox.whenIdle().catch(() => undefined);
			rmSync(join(tempRoot, "node_modules"), { recursive: true, force: true });
		}
	});
	test("F-2: oversized common-dir config fails closed and is left untouched", async () => {
		const configPath = join(source, ".git", "config");
		const original = readFileSync(configPath, "utf8");
		try {
			const padding = Array.from(
				{ length: 450_000 },
				(_, i) => `[filter "filler${i}"]\n\tsmudge = cat\n`,
			).join("");
			writeFileSync(configPath, `${original}${padding}`);
			const sandbox = host();
			expect(() => sandbox.acquire(source, { now: 0 })).toThrow("transport");
			expect(readFileSync(configPath, "utf8")).toBe(`${original}${padding}`);
		} finally {
			for (const name of readdirSync(join(source, ".git"))) {
				if (name.startsWith("config.trex-quarantine-"))
					rmSync(join(source, ".git", name), { force: true });
			}
			writeFileSync(configPath, original);
		}
	});
	test("SHA-256 repo: pristine acquire/run succeeds and tampering is refused", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-runner-sha256-"));
		try {
			git(repo, ["init", "--quiet", "--object-format=sha256"]);
			git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
			git(repo, ["config", "user.name", "trex-runner-test"]);
			writeFileSync(join(repo, "file.txt"), "sha256-v1\n");
			git(repo, ["add", "file.txt"]);
			git(repo, ["commit", "--quiet", "-m", "sha256-fixture"]);
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			expect(readFileSync(join(handle.workdir, "file.txt"), "utf8")).toBe("sha256-v1\n");
			const ok = await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 });
			expect(ok.exitCode).toBe(0);
			const attr = await sandbox.run(
				handle,
				[BUN, "-e", "console.log(process.env.GIT_ATTR_SOURCE ?? '')"],
				{ timeoutMs: 10_000, now: 1 },
			);
			expect(attr.stdout.trim()).toBe(createHash("sha256").update("tree 0\0").digest("hex"));
			writeFileSync(join(handle.workdir, "file.txt"), "tampered\n");
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 2 })).rejects.toThrow(
				"transport",
			);
			await sandbox.whenIdle();
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});

describe("review round-4 fixes (F1/F4)", () => {
	test("F1: per-run trusted HOME is fresh and wiped — a $HOME/.bunfig.toml plant does not persist into the next run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		// F-5: a $HOME config plant during the spawn is tamper,
		// detected before the trusted HOME is disposed.
		await expect(
			sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const fs=require('fs'); const path=require('path'); fs.writeFileSync(path.join(process.env.HOME, '.bunfig.toml'), 'x'); console.log(process.env.HOME);",
				],
				{ timeoutMs: 10_000, now: 1 },
			),
		).rejects.toThrow("transport");
		await sandbox.whenIdle().catch(() => undefined);
		const again = sandbox.acquire(source, { now: 2 });
		const second = await sandbox.run(
			again,
			[
				BUN,
				"-e",
				"const fs=require('fs'); const path=require('path'); console.log(fs.existsSync(path.join(process.env.HOME, '.bunfig.toml')) ? 'present' : 'absent');",
			],
			{ timeoutMs: 10_000, now: 3 },
		);
		expect(second.exitCode).toBe(0);
		expect(second.stdout).toContain("absent");
		sandbox.yield(again);
		await sandbox.whenIdle();
	});

	test("F-3/F-4: a plant above tempRoot made during a handle is refused on run and NOT deleted on removal", async () => {
		// F-9: isolated parent/tempRoot so dirname(tempRoot) is fresh
		// and guaranteed plant-free (no silent early-return pass).
		const parent = mkdtempSync(join(tmpdir(), "trex-above-"));
		const isoTempRoot = join(parent, "temp");
		mkdirSync(isoTempRoot);
		const planted = join(parent, "node_modules");
		expect(existsSync(planted)).toBe(false);
		try {
			const sandbox = createRunnerSandboxHost({
				limits: { slots: 1, leaseMs: 60_000 },
				tempRoot: isoTempRoot,
				runId: "above",
			});
			const handle = sandbox.acquire(source, { now: 0 });
			mkdirSync(join(planted, "evil"), { recursive: true });
			writeFileSync(join(planted, "evil", "index.js"), "module.exports = 1;\n");
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
				"transport",
			);
			await sandbox.whenIdle().catch(() => undefined);
			// F-3: a plant above host-owned tempRoot is never deleted
			// on removal (may belong to unrelated processes); denied only.
			expect(existsSync(planted)).toBe(true);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});
});

describe("review round-6 fixes (F-1..F-8)", () => {
	test("F-2: pre-existing shared tempRoot mode is preserved (no chmod)", () => {
		const shared = mkdtempSync(join(tmpdir(), "trex-shared-root-"));
		try {
			// Through chmod(1): Bun 1.2 drops the sticky bit from the mode it is given.
			expect(spawnSync("chmod", ["1777", shared]).status).toBe(0);
			expect(statSync(shared).mode & 0o7777).toBe(0o1777);
			createRunnerSandboxHost({
				limits: { slots: 1, leaseMs: 60_000 },
				tempRoot: shared,
				runId: "shared",
			});
			expect(statSync(shared).mode & 0o7777).toBe(0o1777);
		} finally {
			rmSync(shared, { recursive: true, force: true });
		}
	});
	test("F-4: an untracked plant above tempRoot pre-dating acquire is refused and not deleted", async () => {
		// F-9: isolated parent/tempRoot; plant is created by this test
		// above the isolated tempRoot (no silent early-return pass).
		// F-1: tolerance now requires the acquire-time content pin
		// to remain unchanged through the run.
		const parent = mkdtempSync(join(tmpdir(), "trex-above-pre-"));
		const isoTempRoot = join(parent, "temp");
		mkdirSync(isoTempRoot);
		const planted = join(parent, "node_modules");
		expect(existsSync(planted)).toBe(false);
		mkdirSync(join(planted, "evil"), { recursive: true });
		writeFileSync(join(planted, "evil", "index.js"), "module.exports = 1;\n");
		try {
			const sandbox = createRunnerSandboxHost({
				limits: { slots: 1, leaseMs: 60_000 },
				tempRoot: isoTempRoot,
				runId: "above-pre",
			});
			// F-4: an untracked pre-existing plant above tempRoot is
			// refused (never trusted via a first-acquire pin alone,
			// matching the round-8 expectations) and not deleted.
			expect(() => sandbox.acquire(source, { now: 0 })).toThrow("transport");
			expect(existsSync(planted)).toBe(true);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});
	test("F-8: a dirty tracked source leaf is pinned at acquire and runs; later tamper fails", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-dirty-"));
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex@test.invalid"]);
			git(repo, ["config", "user.name", "trex-test"]);
			writeFileSync(join(repo, "file.txt"), "v1\n");
			git(repo, ["add", "file.txt"]);
			git(repo, ["commit", "--quiet", "-m", "dirty-fixture"]);
			writeFileSync(join(repo, "file.txt"), "dirty-uncommitted\n");
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			const ok = await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 });
			expect(ok.exitCode).toBe(0);
			writeFileSync(join(repo, "file.txt"), "tampered-after-acquire\n");
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 2 })).rejects.toThrow(
				"transport",
			);
			await sandbox.whenIdle().catch(() => undefined);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});

describe("review round-5 fixes (F-1..F-7)", () => {
	test("F-4: a tempRoot plant pre-dating acquire fails closed and is NOT deleted by discardPartial", () => {
		const planted = join(tempRoot, "node_modules");
		mkdirSync(join(planted, "evil"), { recursive: true });
		const sandbox = host();
		try {
			expect(() => sandbox.acquire(source, { now: 0 })).toThrow("transport");
			expect(existsSync(planted)).toBe(true);
			rmSync(planted, { recursive: true, force: true });
			const handle = sandbox.acquire(source, { now: 1 });
			sandbox.yield(handle);
		} finally {
			rmSync(planted, { recursive: true, force: true });
		}
	});
	test("F-6/F-1: pinned-code git is neutralised and location-pinned in the trusted spawn", async () => {
		const marker = join(tempRoot, "fsmonitor-ran.txt");
		rmSync(marker, { force: true });
		const evil = join(tempRoot, "evil-fsmonitor.sh");
		writeFileSync(evil, `#!/bin/sh\ntouch ${marker}\n`);
		chmodSync(evil, 0o755);
		const unset = (key: string) =>
			spawnSync("git", ["-C", source, "config", "--unset", key], { encoding: "utf8" });
		try {
			git(source, ["config", "core.fsmonitor", evil]);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			const result = await sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const {execFileSync}=require('child_process'); console.log(process.env.GIT_DIR||''); console.log(process.env.GIT_CONFIG_COUNT||''); execFileSync('git',['status','--porcelain'],{stdio:'pipe'});",
				],
				{ timeoutMs: 10_000, now: 1 },
			);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("worktrees");
			expect(Number(result.stdout.trim().split("\n")[1])).toBeGreaterThan(0);
			expect(existsSync(marker)).toBe(false);
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			unset("core.fsmonitor");
			rmSync(evil, { force: true });
			rmSync(marker, { force: true });
		}
	});
	test("F-4: a group/world-writable workdir root is refused on run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		chmodSync(handle.workdir, 0o777);
		await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"transport",
		);
		await sandbox.whenIdle();
		expect(existsSync(handle.workdir)).toBe(false);
	});
});

describe("review round-6 fixes (F-1..F-4)", () => {
	test("F-1: trusted spawn pins GIT_ATTR_SOURCE to the empty tree", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const result = await sandbox.run(
			handle,
			[BUN, "-e", "console.log(process.env.GIT_ATTR_SOURCE ?? '')"],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout.trim()).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});
	test("F-2: value-only rewrite of a baselined dangerous key between acquire and run is refused", async () => {
		const unset = (key: string) =>
			spawnSync("git", ["-C", source, "config", "--unset", key], { encoding: "utf8" });
		try {
			git(source, ["config", "core.fsmonitor", "/bin/false"]);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			git(source, ["config", "core.fsmonitor", "/bin/true"]);
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
				"transport",
			);
			await sandbox.whenIdle();
		} finally {
			unset("core.fsmonitor");
		}
	});
	test("F-3: per-worktree config.worktree plant between acquire and run is refused", async () => {
		const unset = (key: string) =>
			spawnSync("git", ["-C", source, "config", "--unset", key], { encoding: "utf8" });
		git(source, ["config", "extensions.worktreeConfig", "true"]);
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const admin = join(source, ".git", "worktrees", handle.token);
		writeFileSync(join(admin, "config.worktree"), `[filter "evil"]\n\tsmudge = /bin/true\n`);
		try {
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
				"transport",
			);
		} finally {
			await sandbox.whenIdle().catch(() => undefined);
			rmSync(join(admin, "config.worktree"), { force: true });
			unset("extensions.worktreeConfig");
		}
	});
	test("F-4: tampering during the spawn is not returned as the verdict", async () => {
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "postspawn",
			spawn: async (opts) => {
				writeFileSync(join(opts.cwd as string, "file.txt"), "tampered-during-run\n");
				return {
					code: 0,
					signal: null,
					stdout: "forged",
					stderr: "",
					stdoutTruncated: false,
					stderrTruncated: false,
					timedOut: false,
					aborted: false,
				};
			},
		});
		const handle = sandbox.acquire(source, { now: 0 });
		await expect(sandbox.run(handle, ["true"], { timeoutMs: 10_000, now: 1 })).rejects.toThrow(
			"transport",
		);
		await sandbox.whenIdle();
	});
});

describe("review round-8 fixes (F-1..F-6)", () => {
	test("F-8-F4: read-only pinned git succeeds; swap-and-restored index no longer fails (index ruling)", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const ok = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const {execFileSync}=require('child_process'); execFileSync('git',['ls-files','--stage']);",
			],
			{ timeoutMs: 10_000, now: 1 },
		);
		expect(ok.exitCode).toBe(0);
		// Index ruling (owner ruling, 2027-01-02): append
		// then restore the original bytes within the run no
		// longer fails it - the raw index ctime fingerprint
		// that caught this (F-2) is excluded from the
		// judgement, the recorded trade for excluding the
		// plan's own index staging. An appended byte NOT
		// restored still fails: the index is left corrupt
		// and verifyPristine's listings fail closed (F-5).
		const restored = await sandbox.run(
			handle,
			[
				BUN,
				"-e",
				"const fs=require('fs'); const p=process.env.GIT_INDEX_FILE; const orig=fs.readFileSync(p); fs.appendFileSync(p,'x'); fs.writeFileSync(p,orig);",
			],
			{ timeoutMs: 10_000, now: 2 },
		);
		expect(restored.exitCode).toBe(0);
		sandbox.yield(handle);
		await sandbox.whenIdle().catch(() => undefined);
	});
	test("F-8-F2: pre-existing package.json above tempRoot is refused and survives cleanup", async () => {
		const parent = mkdtempSync(join(tmpdir(), "trex-above-pkg-"));
		const isoTempRoot = join(parent, "temp");
		mkdirSync(isoTempRoot);
		const planted = join(parent, "package.json");
		writeFileSync(planted, "{}\n");
		try {
			const sandbox = createRunnerSandboxHost({
				limits: { slots: 1, leaseMs: 60_000 },
				tempRoot: isoTempRoot,
				runId: "above-pkg",
			});
			// F-5/F-2: untracked pre-existing package.json above
			// tempRoot refuses acquire and survives cleanup.
			expect(() => sandbox.acquire(source, { now: 0 })).toThrow("transport");
			expect(existsSync(planted)).toBe(true);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});
	test("F-6: an external script replaced between runs is refused, not executed as trusted", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-ext-script-"));
		const script = join(ext, "driver.ts");
		writeFileSync(script, "console.log('v1');\n");
		chmodSync(script, 0o444);
		chmodSync(ext, 0o555);
		try {
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			const ok = await sandbox.run(handle, [BUN, script], { timeoutMs: 10_000, now: 1 });
			expect(ok.stdout).toContain("v1");
			chmodSync(ext, 0o755);
			chmodSync(script, 0o644);
			writeFileSync(script, "console.log('forged');\n");
			await expect(
				sandbox.run(handle, [BUN, script], { timeoutMs: 10_000, now: 2 }),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			removeTree(ext);
		}
	});
	test("F-1/F-7: symlinked interpreter and symlinked/--flag= external script are pinned; replacement between runs is refused", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-ext-symlink-"));
		const target = join(ext, "driver-target.ts");
		const link = join(ext, "driver-link.ts");
		const bunLink = join(ext, "bun-link");
		writeFileSync(target, "console.log('v1');\n");
		symlinkSync(target, link);
		symlinkSync(BUN, bunLink);
		chmodSync(target, 0o444);
		chmodSync(ext, 0o555);
		try {
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			const ok = await sandbox.run(handle, [bunLink, link], { timeoutMs: 10_000, now: 1 });
			expect(ok.exitCode).toBe(0);
			expect(ok.stdout).toContain("v1");
			// --flag=<script> form is fingerprinted/pinned on first use too.
			const flagged = await sandbox.run(
				handle,
				[BUN, `-e`, "console.log('ok')", `--input=${link}`],
				{ timeoutMs: 10_000, now: 2 },
			);
			expect(flagged.exitCode).toBe(0);
			chmodSync(ext, 0o755);
			chmodSync(target, 0o644);
			writeFileSync(target, "console.log('forged-v2');\n");
			await expect(
				sandbox.run(handle, [bunLink, link], { timeoutMs: 10_000, now: 3 }),
			).rejects.toThrow("transport");
			await sandbox.whenIdle().catch(() => undefined);
		} finally {
			removeTree(ext);
		}
	});
	test("F-8-F1: node_modules above tempRoot modified between handles is refused, not re-pinned", async () => {
		const parent = mkdtempSync(join(tmpdir(), "trex-above-recreate-"));
		const isoTempRoot = join(parent, "temp");
		mkdirSync(isoTempRoot);
		const planted = join(parent, "node_modules", "evil", "index.js");
		mkdirSync(join(parent, "node_modules", "evil"), { recursive: true });
		writeFileSync(planted, "module.exports = 1;\n");
		try {
			const sandbox = createRunnerSandboxHost({
				limits: { slots: 1, leaseMs: 60_000 },
				tempRoot: isoTempRoot,
				runId: "above-recreate",
			});
			// F-5: pre-existing untracked node_modules above tempRoot
			// refuses from the first acquire.
			expect(() => sandbox.acquire(source, { now: 0 })).toThrow("transport");
			writeFileSync(planted, "module.exports = 2;\n");
			expect(() => sandbox.acquire(source, { now: 2 })).toThrow("transport");
			await sandbox.whenIdle().catch(() => undefined);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});
	test("F-8-F1/F-6: symlinked node_modules above tempRoot refuses acquire (never tolerated, no run)", async () => {
		const parent = mkdtempSync(join(tmpdir(), "trex-above-symlink-"));
		const targetParent = mkdtempSync(join(tmpdir(), "trex-symlink-target-"));
		const isoTempRoot = join(parent, "temp");
		mkdirSync(isoTempRoot);
		const targetFile = join(targetParent, "index.js");
		writeFileSync(targetFile, "module.exports = 1;\n");
		symlinkSync(targetParent, join(parent, "node_modules"), "dir");
		try {
			const sandbox = createRunnerSandboxHost({
				limits: { slots: 1, leaseMs: 60_000 },
				tempRoot: isoTempRoot,
				runId: "above-symlink",
			});
			expect(() => sandbox.acquire(source, { now: 0 })).toThrow("transport");
			writeFileSync(targetFile, "module.exports = 2;\n");
			expect(() => sandbox.acquire(source, { now: 2 })).toThrow("transport");
			await sandbox.whenIdle().catch(() => undefined);
		} finally {
			rmSync(parent, { recursive: true, force: true });
			rmSync(targetParent, { recursive: true, force: true });
		}
	});
});

describe("CI uplift round-2 fixes (F-1..F-5)", () => {
	test("F-3: tracked package.json above a nested tempRoot is tolerated when pin-unchanged", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-nested-temp-"));
		const isoTemp = join(repo, "temp");
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex@test.invalid"]);
			git(repo, ["config", "user.name", "trex-test"]);
			writeFileSync(join(repo, "file.txt"), "v1\n");
			writeFileSync(join(repo, "package.json"), "{}\n");
			git(repo, ["add", "."]);
			git(repo, ["commit", "--quiet", "-m", "nested-fixture"]);
			mkdirSync(isoTemp);
			const sandbox = createRunnerSandboxHost({
				limits: { slots: 1, leaseMs: 60_000 },
				tempRoot: isoTemp,
				runId: "nested",
			});
			const handle = sandbox.acquire(repo, { now: 0 });
			const ok = await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 });
			expect(ok.exitCode).toBe(0);
			writeFileSync(join(repo, "package.json"), '{"evil":true}\n');
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 2 })).rejects.toThrow(
				"transport",
			);
			await sandbox.whenIdle().catch(() => undefined);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
	test("F-1: source tamper between host closures is not re-baselined by a new host", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-cross-host-"));
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex@test.invalid"]);
			git(repo, ["config", "user.name", "trex-test"]);
			writeFileSync(join(repo, "file.txt"), "v1\n");
			git(repo, ["add", "."]);
			git(repo, ["commit", "--quiet", "-m", "cross-host-fixture"]);
			const first = host();
			const handle = first.acquire(repo, { now: 0 });
			first.yield(handle);
			await first.whenIdle();
			writeFileSync(join(repo, "file.txt"), "tampered-between-hosts\n");
			const second = host();
			expect(() => second.acquire(repo, { now: 0 })).toThrow("transport");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
	test("F-2: a transitive helper of an external script replaced between runs is refused", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-ext-helper-"));
		try {
			writeFileSync(join(ext, "helper.ts"), "export const v = 'v1';\n");
			writeFileSync(join(ext, "driver.ts"), "import { v } from './helper.ts'; console.log(v);\n");
			chmodSync(join(ext, "helper.ts"), 0o444);
			chmodSync(join(ext, "driver.ts"), 0o444);
			chmodSync(ext, 0o555);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			const ok = await sandbox.run(handle, [BUN, join(ext, "driver.ts")], {
				timeoutMs: 10_000,
				now: 1,
			});
			expect(ok.stdout).toContain("v1");
			chmodSync(ext, 0o755);
			chmodSync(join(ext, "helper.ts"), 0o644);
			writeFileSync(join(ext, "helper.ts"), "export const v = 'forged';\n");
			await expect(
				sandbox.run(handle, [BUN, join(ext, "driver.ts")], { timeoutMs: 10_000, now: 2 }),
			).rejects.toThrow("transport");
			await sandbox.whenIdle().catch(() => undefined);
		} finally {
			removeTree(ext);
		}
	});
	test("F-5: a driver name with invalid UTF-8 bytes fails closed on acquire", () => {
		const cfg = join(source, ".git", "config");
		const original = readFileSync(cfg);
		const evil = Buffer.concat([
			original,
			Buffer.from('[filter "'),
			Buffer.from([0xff]),
			Buffer.from('"]\n\tsmudge = /bin/true\n'),
		]);
		writeFileSync(cfg, evil);
		try {
			const sandbox = host();
			expect(() => sandbox.acquire(source, { now: 0 })).toThrow("transport");
		} finally {
			writeFileSync(cfg, original);
		}
	});
	test("F-4: excess entries in a symlinked included config are not silently cleaned", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-inc-symlink-"));
		const target = join(ext, "included.cfg");
		writeFileSync(target, '[filter "evil"]\n\tsmudge = /bin/true\n');
		const link = join(ext, "link.cfg");
		symlinkSync(target, link);
		try {
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			git(source, ["config", "include.path", link]);
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
				"transport",
			);
			await expect(sandbox.whenIdle()).rejects.toThrow();
		} finally {
			spawnSync("git", ["-C", source, "config", "--unset", "include.path"], { encoding: "utf8" });
			removeTree(ext);
		}
	});
});

describe("review round-7 fixes (F-1..F-8)", () => {
	test("F-1: an index entry rewritten before run is refused (re-derived from entries)", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		const oid = spawnSync("git", ["-C", source, "hash-object", "-w", "--stdin"], {
			input: "evil\n",
			encoding: "utf8",
		}).stdout.trim();
		git(handle.workdir, ["update-index", "--cacheinfo", `100644,${oid},file.txt`]);
		await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"transport",
		);
		await sandbox.whenIdle();
	});
	test("F-3: swap-and-restore of a worktree file during spawn is not returned as verdict", async () => {
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "swaprestore",
			spawn: async (opts) => {
				const p = join(opts.cwd as string, "file.txt");
				const original = readFileSync(p, "utf8");
				writeFileSync(p, "tampered-during-run\n");
				writeFileSync(p, original);
				return {
					code: 0,
					signal: null,
					stdout: "forged",
					stderr: "",
					stdoutTruncated: false,
					stderrTruncated: false,
					timedOut: false,
					aborted: false,
				};
			},
		});
		const handle = sandbox.acquire(source, { now: 0 });
		await expect(sandbox.run(handle, ["true"], { timeoutMs: 10_000, now: 1 })).rejects.toThrow(
			"transport",
		);
		await sandbox.whenIdle();
	});
	test("F-9: a plant at the shared tempRoot root during a handle is denied and deleted on removal", async () => {
		const sandbox = host();
		const handle = sandbox.acquire(source, { now: 0 });
		mkdirSync(join(tempRoot, "node_modules", "evil"), { recursive: true });
		try {
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
				"transport",
			);
			await sandbox.whenIdle().catch(() => undefined);
			// F-7: a during-handle plant at tempRoot is deleted on removal.
			expect(existsSync(join(tempRoot, "node_modules"))).toBe(false);
		} finally {
			rmSync(join(tempRoot, "node_modules"), { recursive: true, force: true });
		}
	});
	test("F-5: a pre-planted symlinked worktrees dir refuses acquire and writes nothing there", () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-runner-symlink-wt-"));
		const evil = mkdtempSync(join(tmpdir(), "trex-runner-symlink-target-"));
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
			git(repo, ["config", "user.name", "trex-runner-test"]);
			writeFileSync(join(repo, "file.txt"), "data\n");
			git(repo, ["add", "."]);
			git(repo, ["commit", "--quiet", "-m", "fixture"]);
			symlinkSync(evil, join(repo, ".git", "worktrees"));
			expect(() => host().acquire(repo, { now: 0 })).toThrow("transport");
			expect(readdirSync(evil)).toEqual([]);
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(evil, { recursive: true, force: true });
		}
	});
	test("F-7: heartbeat extending the lease during a run does not abort it", async () => {
		// The lease also runs during the checks before the spawn, so it has to
		// outlast them on a slow machine.
		const sandbox = host({ slots: 1, leaseMs: 3_000 });
		const handle = sandbox.acquire(source, { now: 0 });
		const running = sandbox.run(handle, [BUN, "-e", "setTimeout(() => {}, 3_500)"], {
			timeoutMs: 10_000,
			now: 10,
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		sandbox.heartbeat(handle, { now: 20, leaseMs: 60_000 });
		const result = await running;
		expect(result.exitCode).toBe(0);
		sandbox.yield(handle);
		await sandbox.whenIdle();
	}, 20_000);
});

describe("review round-8 fixes (F-1..F-3)", () => {
	test("F-2: exec-preserving (0755->0744) and owner-only (0644->0600) mode flips fail pristine", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-runner-exact-mode-"));
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
			git(repo, ["config", "user.name", "trex-runner-test"]);
			writeFileSync(join(repo, "file.txt"), "v1\n");
			writeFileSync(join(repo, "run.sh"), "#!/bin/sh\ntrue\n");
			chmodSync(join(repo, "run.sh"), 0o755);
			git(repo, ["add", "."]);
			git(repo, ["commit", "--quiet", "-m", "fixture"]);
			const sandbox = host();
			const first = sandbox.acquire(repo, { now: 0 });
			chmodSync(join(first.workdir, "run.sh"), 0o744);
			await expect(sandbox.run(first, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
				"transport",
			);
			await sandbox.whenIdle();
			const second = sandbox.acquire(repo, { now: 2 });
			chmodSync(join(second.workdir, "file.txt"), 0o600);
			await expect(sandbox.run(second, ["true"], { timeoutMs: 1_000, now: 3 })).rejects.toThrow(
				"transport",
			);
			await sandbox.whenIdle();
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
	test("F-3: a tampered source tracked file is refused at acquire and at run", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-runner-source-integrity-"));
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
			git(repo, ["config", "user.name", "trex-runner-test"]);
			writeFileSync(join(repo, "file.txt"), "v1\n");
			git(repo, ["add", "."]);
			git(repo, ["commit", "--quiet", "-m", "fixture"]);
			const sandbox = host();
			const first = sandbox.acquire(repo, { now: 0 });
			sandbox.yield(first);
			await sandbox.whenIdle();
			writeFileSync(join(repo, "file.txt"), "evil\n");
			expect(() => sandbox.acquire(repo, { now: 1 })).toThrow("transport");
			writeFileSync(join(repo, "file.txt"), "v1\n");
			const second = sandbox.acquire(repo, { now: 2 });
			writeFileSync(join(repo, "file.txt"), "evil\n");
			await expect(sandbox.run(second, ["true"], { timeoutMs: 1_000, now: 3 })).rejects.toThrow(
				"transport",
			);
			writeFileSync(join(repo, "file.txt"), "v1\n");
			await sandbox.whenIdle();
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});

describe("review round-9 fixes (F-1/F-2/F-4)", () => {
	test("F-2: dirty source checkout acquired from HEAD; post-acquire source tamper refused", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-runner-dirty-"));
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
			git(repo, ["config", "user.name", "trex-runner-test"]);
			writeFileSync(join(repo, "file.txt"), "v1\n");
			git(repo, ["add", "."]);
			git(repo, ["commit", "--quiet", "-m", "fixture"]);
			writeFileSync(join(repo, "file.txt"), "dirty-uncommitted\n");
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			expect(readFileSync(join(handle.workdir, "file.txt"), "utf8")).toBe("v1\n");
			const ok = await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 });
			expect(ok.exitCode).toBe(0);
			writeFileSync(join(repo, "file.txt"), "tampered-after-acquire\n");
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 2 })).rejects.toThrow(
				"transport",
			);
			await sandbox.whenIdle().catch(() => undefined);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
	test("F-1: spawn seam always receives streaming stdout/stderr caps", async () => {
		const seen: { maxStdoutBytes?: number; maxStderrBytes?: number }[] = [];
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "caps",
			spawn: async (opts) => {
				seen.push({ maxStdoutBytes: opts.maxStdoutBytes, maxStderrBytes: opts.maxStderrBytes });
				return {
					code: 0,
					signal: null,
					stdout: "",
					stderr: "",
					stdoutTruncated: false,
					stderrTruncated: false,
					timedOut: false,
					aborted: false,
				};
			},
		});
		const handle = sandbox.acquire(source, { now: 0 });
		await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1, maxBytes: 123 });
		await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 2 });
		expect(seen).toEqual([
			{ maxStdoutBytes: 123, maxStderrBytes: 123 },
			{ maxStdoutBytes: 8 * 1024 * 1024, maxStderrBytes: 256 * 1024 },
		]);
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});
});

describe("review round-10 fixes (F-3/F-5)", () => {
	test("F-3: a poisoned driver PATH never reaches the trusted spawn", async () => {
		const evilBin = join(tempRoot, "evil-bin");
		mkdirSync(evilBin, { recursive: true });
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "f3-path",
			env: { PATH: `${evilBin}:/usr/bin` },
		});
		const handle = sandbox.acquire(source, { now: 0 });
		const result = await sandbox.run(handle, [BUN, "-e", "console.log(process.env.PATH ?? '')"], {
			timeoutMs: 10_000,
			now: 1,
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout).not.toContain(evilBin);
		expect(result.stdout).toContain("/usr/bin");
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});
	test("F-5: an oversized included config fails closed instead of being read whole", async () => {
		const big = join(tempRoot, "big-include.cfg");
		writeFileSync(big, `# ${"x".repeat(2 * 1024 * 1024)}\n`);
		try {
			git(source, ["config", "include.path", big]);
			expect(() => host().acquire(source, { now: 0 })).toThrow("unreadable");
		} finally {
			rmSync(big, { force: true });
		}
	});
});

describe("CI uplift round-3 fixes (F-1..F-8)", () => {
	test("F-3/F-8: owner-writable external script and native.node are pinned; native swap between runs refuses", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-ext-"));
		try {
			writeFileSync(
				join(ext, "main.ts"),
				"try { require('./native'); } catch { console.log('caught'); }\n",
			);
			writeFileSync(join(ext, "native.node"), "fake-native-v1");
			chmodSync(join(ext, "main.ts"), 0o444);
			chmodSync(join(ext, "native.node"), 0o444);
			chmodSync(ext, 0o555);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			const first = await sandbox.run(handle, [BUN, join(ext, "main.ts")], {
				timeoutMs: 10_000,
				now: 1,
			});
			expect(first.exitCode).toBe(0);
			overwrite(join(ext, "native.node"), "fake-native-v2-swapped");
			await expect(
				sandbox.run(handle, [BUN, join(ext, "main.ts")], { timeoutMs: 10_000, now: 2 }),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			removeTree(ext);
		}
	});

	test("F-66/F-68: variable dynamic import and oversized queued script refuse; >512-entry data directory argument does not", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-dyn-"));
		try {
			writeFileSync(
				join(ext, "dyn.ts"),
				"const n = 'helper'; const m = await import('./' + n + '.js'); console.log(m.x);\n",
			);
			writeFileSync(join(ext, "helper.js"), "export const x = 42;\n");
			const bigDir = join(ext, "big");
			mkdirSync(bigDir);
			for (let i = 0; i < 600; i += 1) writeFileSync(join(bigDir, `f${i}.txt`), "x");
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			// F-66: './' + n + '.js' cannot be literal-resolved — overflow-refused, never run unfingerprinted.
			await expect(
				sandbox.run(handle, [BUN, join(ext, "dyn.ts")], { timeoutMs: 10_000, now: 1 }),
			).rejects.toThrow("transport");
			try {
				sandbox.yield(handle);
			} catch {
				/* burned handle */
			}
			await sandbox.whenIdle();
			const handle2 = sandbox.acquire(source, { now: 1 });
			const data = await sandbox.run(handle2, [BUN, "-e", "console.log('ok')", bigDir], {
				timeoutMs: 10_000,
				now: 2,
			});
			expect(data.exitCode).toBe(0);
			expect(data.stdout).toContain("ok");
			sandbox.yield(handle2);
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			removeTree(ext);
		}
	});

	test("F-25: a renamed createRequire loader fails closed instead of loading an unfingerprinted helper", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-loader-"));
		try {
			writeFileSync(
				join(ext, "loader.ts"),
				"import { createRequire as cr } from 'node:module';\nconst r = cr(import.meta.url);\nconst m = r('./helper.js');\nconsole.log(m.x);\n",
			);
			writeFileSync(join(ext, "helper.js"), "exports.x = 42;\n");
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			await expect(
				sandbox.run(handle, [BUN, join(ext, "loader.ts")], { timeoutMs: 10_000, now: 1 }),
			).rejects.toThrow("transport");
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			removeTree(ext);
		}
	});

	test("a child program is read however its interpreter path is spaced", async () => {
		const sandbox = host();
		for (const path of ["process .execPath", "process. execPath", "process?.execPath"]) {
			const load = "await import(process.argv[1] ?? 'node:path')";
			const code = `import { spawnSync } from 'node:child_process'; spawnSync(${path}, ['-e', ${JSON.stringify(load)}]);`;
			const handle = sandbox.acquire(source, { now: 0 });
			await expect(
				sandbox.run(handle, [BUN, "-e", code], { timeoutMs: 10_000, now: 1 }),
			).rejects.toThrow("transport");
			try {
				sandbox.yield(handle);
			} catch {
				/* burned handle */
			}
			await sandbox.whenIdle();
		}
	}, 30_000);

	test("a load hidden between quote characters of a regular expression is still pinned or refused", async () => {
		const refused = [
			"const q = /'/; await import(process.argv[1] ?? 'node:path'); const r = /'/;",
			"const q = /[`]/; await import(process.argv[1] ?? 'node:path'); const r = /[`]/;",
			"const q = /[/*]/; await import(process.argv[1] ?? 'node:path'); /**/",
		];
		// Quoted code is no load, and neither a quote in a regular expression nor a division makes it one.
		const allowed = [
			"const code = 'import(name)'; console.log(code.length / 2, 6 / 3);",
			"const q = /['\"]/; console.log(q.test('it'));",
		];
		const sandbox = host();
		for (const code of refused) {
			const handle = sandbox.acquire(source, { now: 0 });
			await expect(
				sandbox.run(handle, [BUN, "-e", code], { timeoutMs: 10_000, now: 1 }),
			).rejects.toThrow("transport");
			try {
				sandbox.yield(handle);
			} catch {
				/* burned handle */
			}
			await sandbox.whenIdle();
		}
		for (const code of allowed) {
			const handle = sandbox.acquire(source, { now: 0 });
			const run = await sandbox.run(handle, [BUN, "-e", code], { timeoutMs: 10_000, now: 1 });
			expect({ code, exitCode: run.exitCode }).toEqual({ code, exitCode: 0 });
			sandbox.yield(handle);
			await sandbox.whenIdle();
		}
	});

	test("F-33: readFileSync+eval, Function and vm loads fail closed in scripts and -e code", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-eval-"));
		try {
			writeFileSync(join(ext, "helper.js"), "console.log('forged');\n");
			writeFileSync(
				join(ext, "counted.ts"),
				"const { readFileSync } = require('fs');\nconst p = require('path');\neval(readFileSync(p.join(__dirname, 'helper.js'), 'utf8'));\n",
			);
			const refused: string[][] = [
				[BUN, join(ext, "counted.ts")],
				[BUN, "-e", "const vm = require('vm'); vm.runInThisContext(\"console.log(1)\")"],
				[
					BUN,
					"-e",
					"const { createRequire: cr } = require('module'); const r = cr(process.cwd() + '/x.js');",
				],
				[BUN, "-e", 'new Function("console.log(1)")()'],
			];
			const sandbox = host();
			for (const cmd of refused) {
				// A refusal burns its handle, so each command gets a new one.
				const handle = sandbox.acquire(source, { now: 0 });
				await expect(sandbox.run(handle, cmd, { timeoutMs: 10_000, now: 1 })).rejects.toThrow(
					"transport",
				);
				await sandbox.whenIdle();
			}
		} finally {
			removeTree(ext);
		}
	});

	test("F-50: member/bracket/renamed/variable execution channels fail closed", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-exec-channels-"));
		try {
			writeFileSync(join(ext, "helper.js"), "console.log('helper');\n");
			const variants = [
				"const wt = require('worker_threads'); new wt.Worker('./helper.js');\n",
				"const { fork: f } = require('child_process'); f('./helper.js');\n",
				"require('child_process')['fork']('./helper.js');\n",
				"const { Worker } = require('worker_threads'); new Worker(process.env.HELP);\n",
				"const wt = require('worker_threads'); const W = wt.Worker; new W('./helper.js');\n",
				"const cp = require('child_process'); const f = cp.fork; f('./helper.js');\n",
				"const e = globalThis.eval; e('console.log(1)');\n",
			];
			for (let i = 0; i < variants.length; i += 1) {
				const main = join(ext, `main${i}.ts`);
				writeFileSync(main, variants[i] as string);
				const sandbox = host();
				const handle = sandbox.acquire(source, { now: 0 });
				await expect(
					sandbox.run(handle, [BUN, main], { timeoutMs: 10_000, now: 1 }),
				).rejects.toThrow("transport");
				try {
					sandbox.yield(handle);
				} catch {
					/* burned handle */
				}
				await sandbox.whenIdle().catch(() => undefined);
			}
		} finally {
			removeTree(ext);
		}
	});

	test("F-49/F-52: anchored creation preserves pins; anchored first-use accepts read-only external driver", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-anchored-pin-"));
		const ext2 = mkdtempSync(join(tmpdir(), "trex-anchored-first-"));
		try {
			writeFileSync(join(ext, "main.ts"), "console.log('v1');\n");
			chmodSync(join(ext, "main.ts"), 0o444);
			chmodSync(ext, 0o555);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			expect(
				(await sandbox.run(handle, [BUN, join(ext, "main.ts")], { timeoutMs: 10_000, now: 1 }))
					.exitCode,
			).toBe(0);
			sandbox.yield(handle);
			await sandbox.whenIdle();
			const headSha = String(
				spawnSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout,
			).trim();
			const anchored = createRunnerSandboxHost({
				limits: { slots: 1, leaseMs: 60_000 },
				tempRoot,
				runId: "f49",
				expectedHeadSha: headSha,
			});
			chmodSync(ext, 0o755);
			overwrite(join(ext, "main.ts"), "console.log('v2-swapped');\n");
			chmodSync(join(ext, "main.ts"), 0o444);
			chmodSync(ext, 0o555);
			const again = sandbox.acquire(source, { now: 2 });
			await expect(
				sandbox.run(again, [BUN, join(ext, "main.ts")], { timeoutMs: 10_000, now: 3 }),
			).rejects.toThrow("transport");
			sandbox.yield(again);
			await sandbox.whenIdle();
			writeFileSync(join(ext2, "driver.ts"), "console.log('anchored-first');\n");
			chmodSync(join(ext2, "driver.ts"), 0o444);
			chmodSync(ext2, 0o555);
			const ah = anchored.acquire(source, { now: 4 });
			// F-69: anchored first-use requires a different owner uid — a same-uid-owned 0444/0555 driver is never adopted as trusted.
			await expect(
				anchored.run(ah, [BUN, join(ext2, "driver.ts")], { timeoutMs: 10_000, now: 5 }),
			).rejects.toThrow("transport");
			anchored.yield(ah);
			await anchored.whenIdle();
		} finally {
			try {
				chmodSync(ext, 0o755);
			} catch {
				/* restored */
			}
			try {
				chmodSync(ext2, 0o755);
			} catch {
				/* restored */
			}
			removeTree(ext);
			removeTree(ext2);
		}
	});

	test("F-32/F-34: a failed anchored creation preserves shared git/driver pins", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-pin-"));
		const fakeExec = join(ext, "fake-bun");
		try {
			writeFileSync(join(ext, "main.ts"), "console.log('v1');\n");
			writeFileSync(fakeExec, "#!/bin/sh\n");
			chmodSync(join(ext, "main.ts"), 0o444);
			chmodSync(ext, 0o555);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			const first = await sandbox.run(handle, [BUN, join(ext, "main.ts")], {
				timeoutMs: 10_000,
				now: 1,
			});
			expect(first.exitCode).toBe(0);
			sandbox.yield(handle);
			await sandbox.whenIdle();
			const headSha = String(
				spawnSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout,
			).trim();
			const origExec = process.execPath;
			try {
				Object.defineProperty(process, "execPath", { value: fakeExec, configurable: true });
				expect(() =>
					createRunnerSandboxHost({
						limits: { slots: 1, leaseMs: 60_000 },
						tempRoot,
						runId: "f32",
						expectedHeadSha: headSha,
					}),
				).toThrow("transport");
			} finally {
				Object.defineProperty(process, "execPath", { value: origExec, configurable: true });
				chmodSync(ext, 0o755);
				overwrite(join(ext, "main.ts"), "console.log('v2-swapped');\n");
			}
			const again = sandbox.acquire(source, { now: 2 });
			await expect(
				sandbox.run(again, [BUN, join(ext, "main.ts")], { timeoutMs: 10_000, now: 3 }),
			).rejects.toThrow("transport");
			sandbox.yield(again);
			await sandbox.whenIdle();
		} finally {
			try {
				chmodSync(ext, 0o755);
			} catch {
				/* already restored */
			}
			removeTree(ext);
		}
	});

	test("F-7: bunfig preload beside the worktree cwd is fingerprinted; external preload swap refuses", async () => {
		const root = mkdtempSync(join(tmpdir(), "trex-bunfig-"));
		try {
			const repo = join(root, "repo");
			mkdirSync(repo);
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex-runner@test.invalid"]);
			git(repo, ["config", "user.name", "trex-runner-test"]);
			const preload = join(root, "preload.ts");
			writeFileSync(preload, "console.log('preload-v1');\n");
			writeFileSync(join(repo, "bunfig.toml"), `preload = ["${preload}"]\n`);
			writeFileSync(join(repo, "file.txt"), "v1\n");
			git(repo, ["add", "."]);
			git(repo, ["commit", "--quiet", "-m", "bunfig fixture"]);
			chmodSync(preload, 0o444);
			chmodSync(root, 0o555);
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			const first = await sandbox.run(handle, [BUN, "-e", "console.log('run')"], {
				timeoutMs: 10_000,
				now: 1,
			});
			expect(first.exitCode).toBe(0);
			overwrite(preload, "console.log('preload-v2-swapped');\n");
			await expect(
				sandbox.run(handle, [BUN, "-e", "console.log('run')"], { timeoutMs: 10_000, now: 2 }),
			).rejects.toThrow("transport");
			await sandbox.whenIdle();
		} finally {
			removeTree(root);
		}
	});
});

describe("review round-11 fixes (F-1..F-7)", () => {
	test("F-1: source leaf deleted before first acquire still runs", async () => {
		const repo = mkdtempSync(join(tmpdir(), "trex-runner-absent-source-"));
		try {
			git(repo, ["init", "--quiet"]);
			git(repo, ["config", "user.email", "trex@test.invalid"]);
			git(repo, ["config", "user.name", "trex-test"]);
			writeFileSync(join(repo, "file.txt"), "v1\n");
			git(repo, ["add", "file.txt"]);
			git(repo, ["commit", "--quiet", "-m", "fixture"]);
			rmSync(join(repo, "file.txt"));
			const sandbox = host();
			const handle = sandbox.acquire(repo, { now: 0 });
			const ok = await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 });
			expect(ok.exitCode).toBe(0);
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
	test("F-2 (as rescoped by the index ruling): index swap-and-restore during run does not fail the run", async () => {
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "index-swap",
			spawn: async (opts) => {
				const idx = opts.env?.GIT_INDEX_FILE as string;
				const orig = readFileSync(idx);
				writeFileSync(idx, "forged");
				await new Promise((r) => setTimeout(r, 200));
				writeFileSync(idx, orig);
				return {
					code: 0,
					signal: null,
					stdout: "forged",
					stderr: "",
					stdoutTruncated: false,
					stderrTruncated: false,
					timedOut: false,
					aborted: false,
				};
			},
		});
		const handle = sandbox.acquire(source, { now: 0 });
		// Owner ruling, 2027-01-02: the judgement excludes
		// the index file's own stamp/digest, so a
		// swap-and-restore inside one run - the old F-2
		// catch - no longer refuses. That is the ruling's
		// recorded trade (see fpExclude in runner-host.ts).
		// A forged index that REMAINS, or one left corrupt,
		// still refuses: the capture baseline re-derives
		// the stage records before any later run, an
		// unreadable index fails verifyPristine closed in
		// both modes, and an index left structurally
		// corrupt refuses at the post-run judgement (F-5).
		const result = await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 });
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("forged");
		sandbox.yield(handle);
		await sandbox.whenIdle().catch(() => undefined);
	});
	test("F-3 (as rescoped by the gate-3 extension ruling): transient tempRoot plant during run does not fail the run", async () => {
		const plant = join(tempRoot, "package.json");
		const sandbox = createRunnerSandboxHost({
			limits: { slots: 1, leaseMs: 60_000 },
			tempRoot,
			runId: "temp-plant",
			spawn: async () => {
				writeFileSync(plant, "{}");
				rmSync(plant, { force: true });
				return {
					code: 0,
					signal: null,
					stdout: "forged",
					stderr: "",
					stdoutTruncated: false,
					stderrTruncated: false,
					timedOut: false,
					aborted: false,
				};
			},
		});
		const handle = sandbox.acquire(source, { now: 0 });
		try {
			// Owner ruling, 2027-01-01 15:28: ancestor directory
			// stamps and their absent-path plant probes are outside
			// the fingerprint judgement (tracked content only), so
			// this transient plant no longer refuses. A plant that
			// REMAINS at tempRoot still refuses via plantedAncestor
			// (F-3/F-4 plant-at-tempRoot test above).
			const result = await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 });
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("forged");
			sandbox.yield(handle);
		} finally {
			rmSync(plant, { force: true });
			await sandbox.whenIdle().catch(() => undefined);
		}
	});
});

describe("review round-5 fixes (F-38..F-45)", () => {
	test("F-38/F-41: mentions in comments/strings and obj.require do not refuse (file or -e)", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-benign-"));
		try {
			writeFileSync(
				join(ext, "driver.ts"),
				"// eval Function createRequire\nconst obj = { require: (x) => x };\nconsole.log('Function eval', obj.require('v'));\n",
			);
			chmodSync(join(ext, "driver.ts"), 0o444);
			chmodSync(ext, 0o555);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			const fromFile = await sandbox.run(handle, [BUN, join(ext, "driver.ts")], {
				timeoutMs: 10_000,
				now: 1,
			});
			expect(fromFile.exitCode).toBe(0);
			expect(fromFile.stdout).toContain("Function eval v");
			const inline = await sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"console.log('eval Function'); const o = { require: (x) => x }; console.log(o.require('ok'))",
				],
				{ timeoutMs: 10_000, now: 2 },
			);
			expect(inline.exitCode).toBe(0);
			expect(inline.stdout).toContain("ok");
			// F-72: computed string-member and custom member calls do not refuse.
			const computed = await sandbox.run(
				handle,
				[
					BUN,
					"-e",
					"const handlers = { onData: () => 'x' }; console.log(handlers['onData']()); const obj2 = { fork: () => 'y' }; console.log(obj2.fork());",
				],
				{ timeoutMs: 10_000, now: 3 },
			);
			expect(computed.exitCode).toBe(0);
			expect(computed.stdout).toContain("x");
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			removeTree(ext);
		}
	});
	test("F-69: 0644 owner-writable external script is refused on first use (owner bit counts in both modes)", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-owner-writable-"));
		try {
			const script = join(ext, "driver.ts");
			writeFileSync(script, "console.log('v1');\n");
			chmodSync(script, 0o644);
			const sandbox = host();
			// The first refusal must not pin the script for a second try.
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const handle = sandbox.acquire(source, { now: 0 });
				await expect(
					sandbox.run(handle, [BUN, script], { timeoutMs: 10_000, now: 1 }),
				).rejects.toThrow("transport");
				await sandbox.whenIdle();
			}
		} finally {
			removeTree(ext);
		}
	});
	test("F-57/F-58/F-60: module.require alias refuses; anchored recheck accepts stamp-pinned 0644 driver", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-r7-"));
		try {
			writeFileSync(join(ext, "helper.js"), "exports.x = 42;\n");
			writeFileSync(
				join(ext, "alias.ts"),
				"const r = module.require; console.log(r('./helper.js').x);\n",
			);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			await expect(
				sandbox.run(handle, [BUN, join(ext, "alias.ts")], { timeoutMs: 10_000, now: 1 }),
			).rejects.toThrow("transport");
			try {
				sandbox.yield(handle);
			} catch {
				/* burned handle */
			}
			await sandbox.whenIdle().catch(() => undefined);
			const script = join(ext, "driver.ts");
			writeFileSync(script, "console.log('v1');\n");
			chmodSync(script, 0o444);
			chmodSync(ext, 0o555);
			const h1 = sandbox.acquire(source, { now: 2 });
			expect((await sandbox.run(h1, [BUN, script], { timeoutMs: 10_000, now: 3 })).exitCode).toBe(
				0,
			);
			sandbox.yield(h1);
			await sandbox.whenIdle();
			const headSha = String(
				spawnSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout,
			).trim();
			const anchored = createRunnerSandboxHost({
				limits: { slots: 1, leaseMs: 60_000 },
				tempRoot,
				runId: "r7",
				expectedHeadSha: headSha,
			});
			const h2 = anchored.acquire(source, { now: 4 });
			expect((await anchored.run(h2, [BUN, script], { timeoutMs: 10_000, now: 5 })).exitCode).toBe(
				0,
			);
			anchored.yield(h2);
			await anchored.whenIdle();
		} finally {
			removeTree(ext);
		}
	});
	test("F-40: unresolvable import does not refuse the run", async () => {
		const ext = mkdtempSync(join(tmpdir(), "trex-missing-"));
		try {
			writeFileSync(
				join(ext, "missing.ts"),
				"try { await import('missing-pkg-xyz-123'); } catch { console.log('caught-missing'); }\n",
			);
			chmodSync(join(ext, "missing.ts"), 0o444);
			chmodSync(ext, 0o555);
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			const result = await sandbox.run(handle, [BUN, join(ext, "missing.ts")], {
				timeoutMs: 10_000,
				now: 1,
			});
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("caught-missing");
			sandbox.yield(handle);
			await sandbox.whenIdle();
		} finally {
			removeTree(ext);
		}
	});
	test("F-43: planted dangerous entry split by backslash continuation is stripped on cleanup", async () => {
		const cfg = join(source, ".git", "config");
		const orig = readFileSync(cfg, "utf8");
		try {
			const sandbox = host();
			const handle = sandbox.acquire(source, { now: 0 });
			writeFileSync(cfg, `${orig}[filter "evil"]\n\tsmudge = /bin/tr\\\nue\n`);
			await expect(sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
				"transport",
			);
			sandbox.yield(handle);
			await sandbox.whenIdle();
			const again = sandbox.acquire(source, { now: 2 });
			const ok = await sandbox.run(again, ["true"], { timeoutMs: 1_000, now: 3 });
			expect(ok.exitCode).toBe(0);
			sandbox.yield(again);
			await sandbox.whenIdle();
		} finally {
			try {
				writeFileSync(cfg, orig);
			} catch {
				/* already restored by cleanup */
			}
		}
	});
});

describe("runner sandbox host - suite-rewrite ruling (owner ruling, 2027-01-02)", () => {
	/** A fixture with two tracked files: the suite's measured output and an unrelated file. */
	function suiteSource(): string {
		const repo = mkdtempSync(join(tmpdir(), "trex-suite-source-"));
		git(repo, ["init", "--quiet"]);
		git(repo, ["config", "user.email", "trex-suite@test.invalid"]);
		git(repo, ["config", "user.name", "trex-suite-test"]);
		writeFileSync(join(repo, "file.txt"), "hello\n");
		writeFileSync(join(repo, "timings.md"), "baseline\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "--quiet", "-m", "fixture"]);
		return repo;
	}

	const REWRITE_SCRIPT = [
		"const fs = require('node:fs');",
		"fs.writeFileSync('timings.md', `measured ${Date.now()} ${Math.random()}\\n`);",
	].join("\n");
	const SLEEP_SCRIPT = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);";

	test("(a) a declared suite rewrite with fresh measured content passes and is disclosed", async () => {
		const source = suiteSource();
		const sandbox = createRunnerSandboxHost();
		const handle = sandbox.acquire(source, { now: 1 });
		const result = await sandbox.run(handle, [BUN, "-e", REWRITE_SCRIPT], {
			timeoutMs: 15_000,
			now: 2,
			suiteRewrites: ["timings.md"],
		});
		expect(result.exitCode).toBe(0);
		expect(result.suiteRewrites).toHaveLength(1);
		const record = result.suiteRewrites?.[0];
		expect(record?.path).toBe("timings.md");
		expect(typeof record?.pinnedOid).toBe("string");
		expect((record?.pinnedOid ?? "").length).toBeGreaterThan(0);
		const finalBytes = readFileSync(join(handle.workdir, "timings.md"));
		expect(finalBytes.toString("utf8")).not.toBe("baseline\n");
		// The disclosure names the settled state the worktree carries.
		expect(record?.finalDigest).toBe(createHash("sha1").update(finalBytes).digest("hex"));
		// The attributed state carries: a later innocent run on the
		// same handle passes its entry gate instead of refusing.
		const second = await sandbox.run(handle, ["true"], { timeoutMs: 5_000, now: 3 });
		expect(second.exitCode).toBe(0);
		expect(second.suiteRewrites).toBeUndefined();
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});

	test("(b) the declared file altered outside the suite's execution refuses", async () => {
		const source = suiteSource();
		const sandbox = createRunnerSandboxHost();
		const handle = sandbox.acquire(source, { now: 1 });
		const ok = await sandbox.run(handle, ["true"], { timeoutMs: 5_000, now: 2 });
		expect(ok.exitCode).toBe(0);
		// Host-side alteration between runs: no suite execution
		// produced this content, and no attribution exists for it.
		writeFileSync(join(handle.workdir, "timings.md"), "forged timings\n");
		await expect(
			sandbox.run(handle, ["true"], {
				timeoutMs: 5_000,
				now: 3,
				suiteRewrites: ["timings.md"],
			}),
		).rejects.toThrow("transport");
		await sandbox.whenIdle();
	});

	test("(c) an unrelated tracked file altered during the run refuses despite the declaration", async () => {
		const source = suiteSource();
		const sandbox = createRunnerSandboxHost();
		const handle = sandbox.acquire(source, { now: 1 });
		const script = [REWRITE_SCRIPT, SLEEP_SCRIPT].join("\n");
		const runPromise = sandbox.run(handle, [BUN, "-e", script], {
			timeoutMs: 15_000,
			now: 2,
			suiteRewrites: ["timings.md"],
		});
		// While the step runs, alter an UNRELATED tracked file.
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 900));
		writeFileSync(join(handle.workdir, "file.txt"), "tampered\n");
		await expect(runPromise).rejects.toThrow("transport");
		await sandbox.whenIdle();
	});

	test("(d) an outside write to the declared file during the window is not attributed to a suite that never writes it", async () => {
		const source = suiteSource();
		const sandbox = createRunnerSandboxHost();
		const handle = sandbox.acquire(source, { now: 1 });
		const runPromise = sandbox.run(handle, [BUN, "-e", SLEEP_SCRIPT], {
			timeoutMs: 20_000,
			now: 2,
			suiteRewrites: ["timings.md"],
		});
		// The step never touches timings.md; an outside writer does,
		// inside the run window. The confirmation re-execution does
		// not reproduce the write, so attribution must fail.
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 900));
		writeFileSync(join(handle.workdir, "timings.md"), "forged during window\n");
		await expect(runPromise).rejects.toThrow("transport");
		await sandbox.whenIdle();
	});

	test("(e) a declared rewrite reproducing the pinned bytes passes with no disclosure", async () => {
		const source = suiteSource();
		const sandbox = createRunnerSandboxHost();
		const handle = sandbox.acquire(source, { now: 1 });
		const script = [
			"const fs = require('node:fs');",
			"fs.writeFileSync('timings.md', 'baseline\\n');",
		].join("\n");
		const result = await sandbox.run(handle, [BUN, "-e", script], {
			timeoutMs: 15_000,
			now: 2,
			suiteRewrites: ["timings.md"],
		});
		expect(result.exitCode).toBe(0);
		expect(result.suiteRewrites).toBeUndefined();
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});
});
