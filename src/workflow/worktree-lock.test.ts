// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acquireWorktreeLock,
	beatWorktreeLock,
	canonicalWorktreeDir,
	electOwner,
	releaseWorktreeLock,
	startWorktreeHeartbeat,
	withWorktreeLock,
	WORKTREE_LOCK_FILENAME,
	worktreeLockPath,
} from "./worktree-lock.ts";

/** Fresh scratch worktree; removed after each test. */
function scratch(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "wt-lock-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("worktree-lock (SPE-40315)", () => {
	test("acquire/release round-trip", () => {
		const { dir, cleanup } = scratch();
		try {
			const acquired = acquireWorktreeLock(dir, "owner-a");
			expect(acquired.status).toBe("acquired");
			if (acquired.status !== "acquired") throw new Error("unreachable");
			expect(acquired.holder.owner).toBe("owner-a");

			const raw = JSON.parse(readFileSync(worktreeLockPath(dir), "utf8"));
			expect(raw.owner).toBe("owner-a");
			expect(typeof raw.pid).toBe("number");
			expect(typeof raw.startedAt).toBe("number");

			const released = releaseWorktreeLock(dir, "owner-a");
			expect(released.status).toBe("released");
			expect(existsSync(worktreeLockPath(dir))).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("second owner parked while holder live; foreign release refused", () => {
		const { dir, cleanup } = scratch();
		try {
			const first = acquireWorktreeLock(dir, "owner-a");
			expect(first.status).toBe("acquired");

			const second = acquireWorktreeLock(dir, "owner-b");
			expect(second.status).toBe("parked");
			if (second.status !== "parked") throw new Error("unreachable");
			expect(second.holder.owner).toBe("owner-a");

			const election = electOwner(dir, "owner-b");
			expect(election.status).toBe("parked");

			const foreign = releaseWorktreeLock(dir, "owner-b");
			expect(foreign).toEqual({ status: "noop", reason: "not-owner" });
			expect(existsSync(worktreeLockPath(dir))).toBe(true);

			const released = releaseWorktreeLock(dir, "owner-a");
			expect(released.status).toBe("released");
		} finally {
			cleanup();
		}
	});

	test("stale holder reclaimed", () => {
		const { dir, cleanup } = scratch();
		try {
			const first = acquireWorktreeLock(dir, "owner-a", {
				startedAt: Date.now() - 120_000,
			});
			expect(first.status).toBe("acquired");

			const second = acquireWorktreeLock(dir, "owner-b", { staleMs: 30_000 });
			expect(second.status).toBe("acquired");
			if (second.status !== "acquired") throw new Error("unreachable");
			expect(second.holder.owner).toBe("owner-b");

			const election = electOwner(dir, "owner-a");
			expect(election.status).toBe("parked");
		} finally {
			cleanup();
		}
	});

	test("dead holder reclaimed via liveness probe", () => {
		const { dir, cleanup } = scratch();
		try {
			const first = acquireWorktreeLock(dir, "owner-a", { pid: 1 });
			expect(first.status).toBe("acquired");

			const second = acquireWorktreeLock(dir, "owner-b", {
				isAlive: () => false,
			});
			expect(second.status).toBe("acquired");
			if (second.status !== "acquired") throw new Error("unreachable");
			expect(second.holder.owner).toBe("owner-b");
		} finally {
			cleanup();
		}
	});

	test("double-release is a no-op", () => {
		const { dir, cleanup } = scratch();
		try {
			expect(acquireWorktreeLock(dir, "owner-a").status).toBe("acquired");
			expect(releaseWorktreeLock(dir, "owner-a").status).toBe("released");
			expect(releaseWorktreeLock(dir, "owner-a")).toEqual({
				status: "noop",
				reason: "absent",
			});
			expect(releaseWorktreeLock(dir, "never-held")).toEqual({
				status: "noop",
				reason: "absent",
			});
		} finally {
			cleanup();
		}
	});

	test("withWorktreeLock parked path never runs fn", async () => {
		const { dir, cleanup } = scratch();
		try {
			expect(acquireWorktreeLock(dir, "owner-a").status).toBe("acquired");

			let ran = false;
			const parked = await withWorktreeLock(dir, "owner-b", () => {
				ran = true;
				return "should-not-run";
			});
			expect(parked.status).toBe("parked");
			expect(ran).toBe(false);
			// Rival still holds the guard.
			expect(existsSync(worktreeLockPath(dir))).toBe(true);

			expect(releaseWorktreeLock(dir, "owner-a").status).toBe("released");

			let ranValue = 0;
			const done = await withWorktreeLock(dir, "owner-b", (holder) => {
				expect(holder.owner).toBe("owner-b");
				ranValue = 42;
				return ranValue;
			});
			expect(done).toEqual({
				status: "completed",
				value: 42,
				holder: expect.objectContaining({ owner: "owner-b" }),
			});
			expect(ranValue).toBe(42);
			// Lock released after fn settles.
			expect(existsSync(worktreeLockPath(dir))).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("withWorktreeLock releases even when fn throws", async () => {
		const { dir, cleanup } = scratch();
		try {
			await expect(
				withWorktreeLock(dir, "owner-a", () => {
					throw new Error("boom");
				}),
			).rejects.toThrow("boom");
			expect(existsSync(worktreeLockPath(dir))).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("corrupt guard is reclaimable, release reports noop", () => {
		const { dir, cleanup } = scratch();
		try {
			writeFileSync(join(dir, WORKTREE_LOCK_FILENAME), "not-json{{{");
			expect(releaseWorktreeLock(dir, "owner-a")).toEqual({
				status: "noop",
				reason: "corrupt",
			});
			const verdict = acquireWorktreeLock(dir, "owner-a");
			expect(verdict.status).toBe("acquired");
		} finally {
			cleanup();
		}
	});
});

describe("worktree-lock hardening (SPE-40315)", () => {
	test("rejects empty, relative, and missing worktree dirs", () => {
		expect(() => acquireWorktreeLock("", "owner-a")).toThrow();
		expect(() => acquireWorktreeLock("relative/path", "owner-a")).toThrow();
		expect(() => electOwner("relative/path", "owner-a")).toThrow();
		expect(() => releaseWorktreeLock("", "owner-a")).toThrow();
		expect(() => acquireWorktreeLock(join(tmpdir(), "wt-lock-missing-xyz"), "owner-a")).toThrow();
		expect(() => canonicalWorktreeDir("relative/path")).toThrow();
	});

	test("stale release token never unlinks a successor guard", () => {
		const { dir, cleanup } = scratch();
		try {
			const first = acquireWorktreeLock(dir, "owner-a");
			expect(first.status).toBe("acquired");
			if (first.status !== "acquired") throw new Error("unreachable");
			expect(releaseWorktreeLock(dir, "owner-a", { token: first.holder.token }).status).toBe(
				"released",
			);

			const second = acquireWorktreeLock(dir, "owner-a");
			expect(second.status).toBe("acquired");
			if (second.status !== "acquired") throw new Error("unreachable");

			// A delayed release carrying the previous generation's token is a no-op.
			expect(releaseWorktreeLock(dir, "owner-a", { token: first.holder.token })).toEqual({
				status: "noop",
				reason: "not-owner",
			});
			expect(existsSync(worktreeLockPath(dir))).toBe(true);
			expect(JSON.parse(readFileSync(worktreeLockPath(dir), "utf8")).token).toBe(
				second.holder.token,
			);

			expect(releaseWorktreeLock(dir, "owner-a", { token: second.holder.token }).status).toBe(
				"released",
			);
			expect(existsSync(worktreeLockPath(dir))).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("recycled pid is detected via start identity", () => {
		const { dir, cleanup } = scratch();
		try {
			expect(acquireWorktreeLock(dir, "owner-a", { pid: 4242, pidStart: "boot-1" }).status).toBe(
				"acquired",
			);

			// Same start identity, live process: the rival parks.
			expect(
				acquireWorktreeLock(dir, "owner-b", { isAlive: () => true, identityOf: () => "boot-1" })
					.status,
			).toBe("parked");

			// Recycled pid (same number, new start identity) is dead: reclaim.
			const reclaimed = acquireWorktreeLock(dir, "owner-b", {
				isAlive: () => true,
				identityOf: () => "boot-2",
			});
			expect(reclaimed.status).toBe("acquired");
			if (reclaimed.status !== "acquired") throw new Error("unreachable");
			expect(reclaimed.holder.owner).toBe("owner-b");
		} finally {
			cleanup();
		}
	});

	test("corrupt guard is quarantined aside with bytes kept", () => {
		const { dir, cleanup } = scratch();
		try {
			writeFileSync(join(dir, WORKTREE_LOCK_FILENAME), "not-json{{{");
			expect(electOwner(dir, "anyone").status).toBe("owner");

			expect(acquireWorktreeLock(dir, "owner-a").status).toBe("acquired");
			const kept = readdirSync(dir).filter((name) => name.startsWith(".corrupt-"));
			expect(kept.length).toBe(1);
			expect(readFileSync(join(dir, kept[0] ?? ""), "utf8")).toBe("not-json{{{");
			expect(JSON.parse(readFileSync(worktreeLockPath(dir), "utf8")).owner).toBe("owner-a");
		} finally {
			cleanup();
		}
	});

	test("reclaim path replaces the guard atomically", () => {
		const { dir, cleanup } = scratch();
		try {
			expect(acquireWorktreeLock(dir, "owner-a", { startedAt: Date.now() - 120_000 }).status).toBe(
				"acquired",
			);
			const second = acquireWorktreeLock(dir, "owner-b", { staleMs: 30_000 });
			expect(second.status).toBe("acquired");
			const guard = JSON.parse(readFileSync(worktreeLockPath(dir), "utf8"));
			expect(guard.owner).toBe("owner-b");
			expect(typeof guard.token).toBe("string");
		} finally {
			cleanup();
		}
	});
});

describe("worktree-lock heartbeat (ADR-0017)", () => {
	// Real delays: these two tests exercise the platform clock and POSIX stop/cont,
	// which fake timers cannot drive (no timer callbacks run while stopped).
	const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

	test("busy owner beating retains past 5x staleMs; same-owner re-acquire idempotent", () => {
		const { dir, cleanup } = scratch();
		try {
			let now = 1_000_000;
			const clock = () => now;
			const opts = { staleMs: 500, isAlive: () => true, now: clock };
			const first = acquireWorktreeLock(dir, "owner-a", opts);
			expect(first.status).toBe("acquired");
			if (first.status !== "acquired") throw new Error("unreachable");
			// 3000ms (>5x staleMs) of 100ms beats keep the owner live.
			for (let elapsed = 0; elapsed < 3000; elapsed += 100) {
				now += 100;
				expect(beatWorktreeLock(dir, first.holder, { now: clock })).toBe(true);
			}
			const rival = acquireWorktreeLock(dir, "owner-b", opts);
			expect(rival.status).toBe("parked");
			if (rival.status !== "parked") throw new Error("unreachable");
			expect(rival.holder.owner).toBe("owner-a");
			// Same-owner re-acquire is idempotent: same token, no overwrite.
			const again = acquireWorktreeLock(dir, "owner-a", opts);
			expect(again.status).toBe("acquired");
			if (again.status !== "acquired") throw new Error("unreachable");
			expect(again.holder.token).toBe(first.holder.token);
		} finally {
			cleanup();
		}
	});

	test("dead pid reclaims immediately; wedged owner reclaims past the stale bound", () => {
		const { dir, cleanup } = scratch();
		try {
			let now = 2_000_000;
			const clock = () => now;
			const live = { staleMs: 500, isAlive: () => true, now: clock };
			expect(acquireWorktreeLock(dir, "owner-a", live).status).toBe("acquired");
			// Gap under the bound parks; just past the bound reclaims.
			now += 499;
			expect(acquireWorktreeLock(dir, "owner-b", live).status).toBe("parked");
			now += 2;
			const reclaimed = acquireWorktreeLock(dir, "owner-b", live);
			expect(reclaimed.status).toBe("acquired");
			if (reclaimed.status !== "acquired") throw new Error("unreachable");
			expect(reclaimed.holder.owner).toBe("owner-b");
			// Dead pid reclaims immediately even when the beat is fresh.
			const dead = acquireWorktreeLock(dir, "owner-c", {
				staleMs: 500,
				isAlive: () => false,
				now: clock,
			});
			expect(dead.status).toBe("acquired");
			if (dead.status !== "acquired") throw new Error("unreachable");
			expect(dead.holder.owner).toBe("owner-c");
		} finally {
			cleanup();
		}
	});

	test("rival gap under staleMs parks; 20 rivals yield exactly one owner", () => {
		const { dir, cleanup } = scratch();
		try {
			let now = 3_000_000;
			const clock = () => now;
			const live = { staleMs: 500, isAlive: () => true, now: clock };
			expect(acquireWorktreeLock(dir, "owner-a", live).status).toBe("acquired");
			now += 250;
			const early = acquireWorktreeLock(dir, "owner-b", live);
			expect(early.status).toBe("parked");
			now += 500;
			expect(acquireWorktreeLock(dir, "owner-b", live).status).toBe("acquired");
		} finally {
			cleanup();
		}
		const { dir: dir2, cleanup: cleanup2 } = scratch();
		try {
			let now = 4_000_000;
			const clock = () => now;
			expect(
				acquireWorktreeLock(dir2, "owner-a", { staleMs: 500, isAlive: () => true, now: clock })
					.status,
			).toBe("acquired");
			now += 1000;
			let acquired = 0;
			let parked = 0;
			let winner = "";
			for (let i = 0; i < 20; i += 1) {
				const verdict = acquireWorktreeLock(dir2, `rival${i}`, {
					staleMs: 500,
					isAlive: () => true,
					now: clock,
				});
				if (verdict.status === "acquired") {
					acquired += 1;
					winner = verdict.holder.owner;
				} else {
					parked += 1;
					expect(verdict.holder.owner).toBe(winner || verdict.holder.owner);
				}
			}
			expect(acquired).toBe(1);
			expect(parked).toBe(19);
			const guard = JSON.parse(readFileSync(worktreeLockPath(dir2), "utf8"));
			expect(guard.owner).toBe(winner);
		} finally {
			cleanup2();
		}
	});

	test("probe throw is fail-closed even when the beat is stale", () => {
		const { dir, cleanup } = scratch();
		try {
			let now = 5_000_000;
			const clock = () => now;
			expect(
				acquireWorktreeLock(dir, "owner-a", { staleMs: 500, isAlive: () => true, now: clock })
					.status,
			).toBe("acquired");
			now += 10_000;
			const throwing = () => {
				throw new Error("probe unreachable");
			};
			// Stale beat, but the probe itself throws: rival parks (fail-closed).
			expect(
				acquireWorktreeLock(dir, "owner-b", { staleMs: 500, isAlive: throwing, now: clock }).status,
			).toBe("parked");
			expect(
				electOwner(dir, "owner-b", { staleMs: 500, isAlive: throwing, now: clock }).status,
			).toBe("parked");
			// Identity transport throwing is fail-closed too.
			const identityThrowing = () => {
				throw new Error("substrate down");
			};
			expect(
				acquireWorktreeLock(dir, "owner-c", {
					staleMs: 500,
					isAlive: () => true,
					identityOf: identityThrowing,
					now: clock,
				}).status,
			).toBe("parked");
		} finally {
			cleanup();
		}
	});

	test("stale owner beat after reclaim is refused; successor never overwritten", () => {
		const { dir, cleanup } = scratch();
		try {
			let now = 6_000_000;
			const clock = () => now;
			const live = { staleMs: 500, isAlive: () => true, now: clock };
			const first = acquireWorktreeLock(dir, "owner-a", live);
			expect(first.status).toBe("acquired");
			if (first.status !== "acquired") throw new Error("unreachable");
			now += 600;
			const second = acquireWorktreeLock(dir, "owner-b", live);
			expect(second.status).toBe("acquired");
			if (second.status !== "acquired") throw new Error("unreachable");
			expect(beatWorktreeLock(dir, first.holder, { now: clock })).toBe(false);
			const guard = JSON.parse(readFileSync(worktreeLockPath(dir), "utf8"));
			expect(guard.owner).toBe("owner-b");
			expect(guard.token).toBe(second.holder.token);
		} finally {
			cleanup();
		}
	});

	test("real-timer heartbeat keeps a live owner fresh past staleMs", async () => {
		const { dir, cleanup } = scratch();
		try {
			const first = acquireWorktreeLock(dir, "owner-a", { staleMs: 400 });
			expect(first.status).toBe("acquired");
			if (first.status !== "acquired") throw new Error("unreachable");
			const stop = startWorktreeHeartbeat(dir, first.holder, {
				staleMs: 400,
				heartbeatMs: 50,
			});
			try {
				await sleep(1000);
				expect(acquireWorktreeLock(dir, "owner-b", { staleMs: 400 }).status).toBe("parked");
			} finally {
				stop();
			}
			await sleep(500);
			expect(acquireWorktreeLock(dir, "owner-b", { staleMs: 400 }).status).toBe("acquired");
		} finally {
			cleanup();
		}
	});

	test("SIGSTOP chaos: stopped owner loses cleanly, never two owners", async () => {
		if (process.platform === "win32") return;
		const { dir, cleanup } = scratch();
		const script = join(dir, "chaos-owner.ts");
		const report = join(dir, "chaos-report.txt");
		const modulePath = new URL("./worktree-lock.ts", import.meta.url).pathname;
		writeFileSync(
			script,
			[
				`import { acquireWorktreeLock, beatWorktreeLock } from ${JSON.stringify(modulePath)};`,
				'import { writeFileSync } from "node:fs";',
				'const dir = process.argv[2] ?? "";',
				'const staleMs = Number(process.argv[3] ?? "1000");',
				'const report = process.argv[4] ?? "";',
				'const verdict = acquireWorktreeLock(dir, "owner-a", { staleMs });',
				'if (verdict.status !== "acquired") { writeFileSync(report, "failed-parked"); process.exit(2); }',
				'writeFileSync(report, "ready");',
				"const holder = verdict.holder;",
				"const timer = setInterval(() => {",
				"	let ok = false;",
				"	try { ok = beatWorktreeLock(dir, holder, { staleMs }); } catch { ok = true; }",
				'	if (!ok) { clearInterval(timer); writeFileSync(report, "lost"); process.exit(0); }',
				"}, 100);",
				"setTimeout(() => {",
				"	clearInterval(timer);",
				'	try { writeFileSync(report, "held"); } catch { /* ignore: process exiting */ }',
				"	process.exit(0);",
				"}, 8000);",
				"",
			].join("\n"),
		);
		let child: ChildProcess | undefined;
		try {
			child = spawn(process.execPath, [script, dir, "1000", report], { stdio: "ignore" });
			if (child.pid === undefined) return;
			const pid = child.pid;
			const deadline = Date.now() + 5000;
			while (!existsSync(report)) {
				if (Date.now() > deadline) throw new Error("chaos owner never started");
				await sleep(50);
			}
			const readyDeadline = Date.now() + 5000;
			while (readFileSync(report, "utf8") !== "ready") {
				if (Date.now() > readyDeadline) throw new Error("chaos owner never acquired");
				await sleep(50);
			}
			expect(acquireWorktreeLock(dir, "owner-b", { staleMs: 1000 }).status).toBe("parked");
			try {
				process.kill(pid, "SIGSTOP");
			} catch {
				return;
			}
			await sleep(2500);
			const reclaimed = acquireWorktreeLock(dir, "owner-b", { staleMs: 1000 });
			expect(reclaimed.status).toBe("acquired");
			if (reclaimed.status !== "acquired") throw new Error("unreachable");
			const winnerToken = reclaimed.holder.token;
			try {
				process.kill(pid, "SIGCONT");
			} catch {
				// reason: owner already exited; the assertions below still apply
			}
			const { promise, resolve } = Promise.withResolvers<boolean>();
			if (child.exitCode !== null) {
				resolve(true);
			} else {
				const timer = setTimeout(() => resolve(false), 15000);
				child.once("exit", () => {
					clearTimeout(timer);
					resolve(true);
				});
			}
			if (!(await promise)) throw new Error("chaos owner did not exit after SIGCONT");
			const outcome = readFileSync(report, "utf8");
			expect(["lost", "held"]).toContain(outcome);
			const guard = JSON.parse(readFileSync(worktreeLockPath(dir), "utf8"));
			expect(guard.owner).toBe("owner-b");
			expect(guard.token).toBe(winnerToken);
		} finally {
			try {
				child?.kill("SIGKILL");
			} catch {
				// reason: owner already exited; cleanup proceeds
			}
			cleanup();
		}
	}, 30000);
});
