// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	DEFAULT_HEARTBEAT_STALE_MS,
	defaultRegistryPath,
	electFsmOwner,
	registerSession,
	unregisterSession,
	withFsmOwnership,
	WORKTREE_SESSIONS_FILENAME,
} from "./worktree-fsm-coord.ts";
import { acquireWorktreeLock, releaseWorktreeLock, worktreeLockPath } from "./worktree-lock.ts";

/**
 * Live scratch dirs, one ownership record per tracking: `cleanup`/
 * `cleanupScratch` remove a dir at most once and only for the record that
 * currently owns the path, so a stale closure can never remove a later
 * dir tracked at the same path. A record is marked cleaned only after
 * `rmSync` succeeds; on failure it stays tracked (and its closure stays
 * retryable) and the error propagates instead of leaking silently. The
 * `afterEach` sweep below cleans any allocation a failed attempt
 * allocated but never reached its `finally` for.
 */
const liveScratchDirs = new Map<string, { cleaned: boolean; dir: string }>();
// F-10: every record ever tracked, including superseded ones, so re-tracking
// a path never orphans the superseded dir from the afterEach sweep. The
// ownership map above still governs which closure may remove a live dir.
const allScratchRecords = new Set<{ cleaned: boolean; dir: string }>();

function trackScratch(dir: string): () => void {
	const record = { cleaned: false, dir };
	liveScratchDirs.set(dir, record);
	allScratchRecords.add(record);
	return () => {
		if (record.cleaned || liveScratchDirs.get(dir) !== record) return;
		rmSync(dir, { recursive: true, force: true });
		record.cleaned = true;
		allScratchRecords.delete(record);
		if (liveScratchDirs.get(dir) === record) liveScratchDirs.delete(dir);
	};
}

function cleanupScratch(): void {
	let firstError: unknown;
	// Two passes: live owners remove their dirs first; only then may a
	// superseded record (now unowned) remove whatever remains at its path,
	// so files created before re-tracking are never orphaned (F-4/F-10)
	// while a superseded record still never removes a live owner's dir
	// out from under it (F-14).
	for (let pass = 0; pass < 2; pass++) {
		for (const record of [...allScratchRecords]) {
			if (record.cleaned) continue;
			const { dir } = record;
			const liveOwner = liveScratchDirs.get(dir);
			if (liveOwner && liveOwner !== record) continue;
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch (e) {
				firstError ??= e;
				continue;
			}
			record.cleaned = true;
			allScratchRecords.delete(record);
			if (liveScratchDirs.get(dir) === record) liveScratchDirs.delete(dir);
		}
	}
	if (firstError) throw firstError;
}

afterEach(cleanupScratch);

/** Fresh scratch worktree; removed after each test. */
function scratchWorktree(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "wt-coord-"));
	return { dir, cleanup: trackScratch(dir) };
}

/** Fresh scratch registry file; removed after each test. */
function scratchRegistry(): { path: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "wt-reg-"));
	return {
		path: join(dir, "registry.json"),
		cleanup: trackScratch(dir),
	};
}

describe("worktree-fsm-coord (SPE-40315)", () => {
	test("two stateDirs, same runtimeId: one owner, parked side writes nothing", () => {
		const a = scratchWorktree();
		const b = scratchWorktree();
		const reg = scratchRegistry();
		try {
			const now = 1_000_000;
			const base = { registryPath: reg.path, now: () => now, isAlive: () => true };
			const first = registerSession(
				{ worktreeDir: a.dir, stateDir: join(a.dir, "s-a"), runtimeId: "run-1", owner: "owner-a" },
				{ ...base, pid: 100 },
			);
			expect(first.status).toBe("owner");
			const bytes = readFileSync(reg.path, "utf8");

			const second = registerSession(
				{ worktreeDir: b.dir, stateDir: join(b.dir, "s-b"), runtimeId: "run-1", owner: "owner-b" },
				{ ...base, pid: 200 },
			);
			expect(second.status).toBe("parked");
			if (second.status !== "parked") throw new Error("unreachable");
			expect(second.holder.owner).toBe("owner-a");
			// Parked contender writes nothing: the registry bytes are untouched.
			expect(readFileSync(reg.path, "utf8")).toBe(bytes);
			expect(Object.keys(JSON.parse(bytes).sessions)).toEqual(["run-1"]);
		} finally {
			a.cleanup();
			b.cleanup();
			reg.cleanup();
		}
	});

	test("same claimant re-entry beats the held lock, never self-parks", () => {
		const a = scratchWorktree();
		const reg = scratchRegistry();
		try {
			let now = 1_000_000;
			const opts = () => ({
				registryPath: reg.path,
				now: () => now,
				isAlive: () => true,
				pid: 100,
			});
			const input = {
				worktreeDir: a.dir,
				stateDir: join(a.dir, "s-a"),
				runtimeId: "run-1",
				owner: "owner-a",
			};
			const first = registerSession(input, opts());
			expect(first.status).toBe("owner");
			if (first.status !== "owner") throw new Error("unreachable");
			expect(first.session).not.toHaveProperty("heartbeatAt");
			expect(JSON.parse(readFileSync(reg.path, "utf8")).sessions["run-1"]).not.toHaveProperty(
				"heartbeatAt",
			);
			expect(JSON.parse(readFileSync(worktreeLockPath(a.dir), "utf8")).lastBeat).toBe(1_000_000);
			now += 10_000;
			const second = registerSession(input, opts());
			expect(second.status).toBe("owner");
			if (second.status !== "owner") throw new Error("unreachable");
			expect(JSON.parse(readFileSync(worktreeLockPath(a.dir), "utf8")).lastBeat).toBe(now);
			expect(second.session.startedAt).toBe(first.session.startedAt);

			const election = electFsmOwner("run-1", {
				registryPath: reg.path,
				now: () => now,
				isAlive: () => true,
				worktreeDir: a.dir,
				owner: "owner-a",
			});
			expect(election.status).toBe("owner");
			expect(
				unregisterSession({ worktreeDir: a.dir, runtimeId: "run-1", owner: "owner-a" }, opts())
					.status,
			).toBe("released");
			expect(existsSync(worktreeLockPath(a.dir))).toBe(false);
		} finally {
			a.cleanup();
			reg.cleanup();
		}
	});

	test("crash handoff: unregister lets the rival elect itself owner", () => {
		const a = scratchWorktree();
		const b = scratchWorktree();
		const reg = scratchRegistry();
		try {
			const base = { registryPath: reg.path, now: () => 1_000_000, isAlive: () => true };
			expect(
				registerSession(
					{
						worktreeDir: a.dir,
						stateDir: join(a.dir, "s-a"),
						runtimeId: "run-1",
						owner: "owner-a",
					},
					{ ...base, pid: 100 },
				).status,
			).toBe("owner");
			expect(electFsmOwner("run-1", base).status).toBe("parked");

			const released = unregisterSession(
				{ worktreeDir: a.dir, runtimeId: "run-1", owner: "owner-a" },
				base,
			);
			expect(released.status).toBe("released");

			expect(electFsmOwner("run-1", base).status).toBe("owner");
			const next = registerSession(
				{ worktreeDir: b.dir, stateDir: join(b.dir, "s-b"), runtimeId: "run-1", owner: "owner-b" },
				{ ...base, pid: 200 },
			);
			expect(next.status).toBe("owner");
			if (next.status !== "owner") throw new Error("unreachable");
			expect(next.session.owner).toBe("owner-b");
		} finally {
			a.cleanup();
			b.cleanup();
			reg.cleanup();
		}
	});

	test("racing registers: one owner, one parked, no duplicate entries", () => {
		const a = scratchWorktree();
		const b = scratchWorktree();
		const reg = scratchRegistry();
		try {
			const base = { registryPath: reg.path, now: () => 1_000_000, isAlive: () => true };
			const outcomes: string[] = [];
			for (let round = 0; round < 5; round++) {
				const first = registerSession(
					{
						worktreeDir: a.dir,
						stateDir: join(a.dir, "s-a"),
						runtimeId: "run-1",
						owner: "owner-a",
					},
					{ ...base, pid: 100 },
				);
				outcomes.push(first.status);
				const second = registerSession(
					{
						worktreeDir: b.dir,
						stateDir: join(b.dir, "s-b"),
						runtimeId: "run-1",
						owner: "owner-b",
					},
					{ ...base, pid: 200 },
				);
				outcomes.push(second.status);
			}
			expect(outcomes[0]).toBe("owner");
			expect(outcomes).toEqual(Array(5).fill(["owner", "parked"]).flat());
			const sessions = JSON.parse(readFileSync(reg.path, "utf8")).sessions;
			expect(Object.keys(sessions)).toEqual(["run-1"]);
			expect(sessions["run-1"].owner).toBe("owner-a");
		} finally {
			a.cleanup();
			b.cleanup();
			reg.cleanup();
		}
	});

	test("stale lock beat and dead pid both hand the slot over", () => {
		const a = scratchWorktree();
		const b = scratchWorktree();
		const reg = scratchRegistry();
		try {
			let now = 1_000_000;
			const opts = (extra: Record<string, unknown> = {}) => ({
				registryPath: reg.path,
				now: () => now,
				isAlive: () => true,
				pid: 100,
				...extra,
			});
			expect(
				registerSession(
					{
						worktreeDir: a.dir,
						stateDir: join(a.dir, "s-a"),
						runtimeId: "run-1",
						owner: "owner-a",
					},
					opts(),
				).status,
			).toBe("owner");

			now += DEFAULT_HEARTBEAT_STALE_MS + 1;
			const reclaimed = registerSession(
				{ worktreeDir: b.dir, stateDir: join(b.dir, "s-b"), runtimeId: "run-1", owner: "owner-b" },
				opts({ pid: 200 }),
			);
			expect(reclaimed.status).toBe("owner");
			if (reclaimed.status !== "owner") throw new Error("unreachable");
			expect(reclaimed.session.owner).toBe("owner-b");

			const dead = registerSession(
				{ worktreeDir: a.dir, stateDir: join(a.dir, "s-a"), runtimeId: "run-2", owner: "owner-a" },
				opts({ pid: 300 }),
			);
			expect(dead.status).toBe("owner");
			const takesOver = registerSession(
				{ worktreeDir: b.dir, stateDir: join(b.dir, "s-b"), runtimeId: "run-2", owner: "owner-b" },
				opts({ pid: 400, isAlive: () => false }),
			);
			expect(takesOver.status).toBe("owner");
		} finally {
			a.cleanup();
			b.cleanup();
			reg.cleanup();
		}
	});

	test("corrupt registry rewrites with a .corrupt-* copy kept", () => {
		const a = scratchWorktree();
		const reg = scratchRegistry();
		try {
			writeFileSync(reg.path, "not-json{{{");
			const verdict = registerSession(
				{ worktreeDir: a.dir, stateDir: join(a.dir, "s-a"), runtimeId: "run-1", owner: "owner-a" },
				{ registryPath: reg.path, now: () => 1_000_000, isAlive: () => true, pid: 100 },
			);
			expect(verdict.status).toBe("owner");
			// Never parks forever: the registry is usable again.
			const parsed = JSON.parse(readFileSync(reg.path, "utf8"));
			expect(parsed.sessions["run-1"].owner).toBe("owner-a");
			const kept = readdirSync(dirname(reg.path)).filter((name) => name.includes(".corrupt-"));
			expect(kept.length).toBe(1);
			expect(readFileSync(join(dirname(reg.path), kept[0] ?? ""), "utf8")).toBe("not-json{{{");
		} finally {
			a.cleanup();
			reg.cleanup();
		}
	});

	test("withFsmOwnership runs under ownership, parks rivals, cleans up", async () => {
		const a = scratchWorktree();
		const b = scratchWorktree();
		const reg = scratchRegistry();
		try {
			const base = { registryPath: reg.path, now: () => 1_000_000, isAlive: () => true };
			let ran = 0;
			const done = await withFsmOwnership(
				{ worktreeDir: a.dir, stateDir: join(a.dir, "s-a"), runtimeId: "run-1", owner: "owner-a" },
				(session) => {
					expect(session.owner).toBe("owner-a");
					ran = 42;
					return ran;
				},
				{ ...base, pid: 100 },
			);
			expect(done.status).toBe("completed");
			expect(ran).toBe(42);
			expect(JSON.parse(readFileSync(reg.path, "utf8")).sessions).toEqual({});

			expect(
				registerSession(
					{
						worktreeDir: a.dir,
						stateDir: join(a.dir, "s-a"),
						runtimeId: "run-1",
						owner: "owner-a",
					},
					{ ...base, pid: 100 },
				).status,
			).toBe("owner");
			let rivalRan = false;
			const parked = await withFsmOwnership(
				{ worktreeDir: b.dir, stateDir: join(b.dir, "s-b"), runtimeId: "run-1", owner: "owner-b" },
				() => {
					rivalRan = true;
					return "should-not-run";
				},
				{ ...base, pid: 200 },
			);
			expect(parked.status).toBe("parked");
			expect(rivalRan).toBe(false);
			// Rival still holds nothing; the owner's entry is untouched.
			expect(JSON.parse(readFileSync(reg.path, "utf8")).sessions["run-1"].owner).toBe("owner-a");
		} finally {
			a.cleanup();
			b.cleanup();
			reg.cleanup();
		}
	});

	test("withFsmOwnership unregisters even when fn throws", async () => {
		const a = scratchWorktree();
		const reg = scratchRegistry();
		try {
			await expect(
				withFsmOwnership(
					{
						worktreeDir: a.dir,
						stateDir: join(a.dir, "s-a"),
						runtimeId: "run-1",
						owner: "owner-a",
					},
					() => {
						throw new Error("boom");
					},
					{ registryPath: reg.path, now: () => 1_000_000, isAlive: () => true, pid: 100 },
				),
			).rejects.toThrow("boom");
			expect(JSON.parse(readFileSync(reg.path, "utf8")).sessions).toEqual({});
		} finally {
			a.cleanup();
			reg.cleanup();
		}
	});

	test("unregister only removes the matching claimant", () => {
		const a = scratchWorktree();
		const b = scratchWorktree();
		const reg = scratchRegistry();
		try {
			const base = { registryPath: reg.path, now: () => 1_000_000, isAlive: () => true };
			expect(
				registerSession(
					{
						worktreeDir: a.dir,
						stateDir: join(a.dir, "s-a"),
						runtimeId: "run-1",
						owner: "owner-a",
					},
					{ ...base, pid: 100 },
				).status,
			).toBe("owner");
			expect(
				unregisterSession({ worktreeDir: b.dir, runtimeId: "run-1", owner: "owner-b" }, base),
			).toEqual({ status: "noop", reason: "not-owner" });
			expect(JSON.parse(readFileSync(reg.path, "utf8")).sessions["run-1"].owner).toBe("owner-a");
			expect(
				unregisterSession({ worktreeDir: b.dir, runtimeId: "missing", owner: "owner-b" }, base),
			).toEqual({
				status: "noop",
				reason: "absent",
			});
		} finally {
			a.cleanup();
			b.cleanup();
			reg.cleanup();
		}
	});

	test("scratch cleanup deduplicates: repeated cleanup is a no-op (F-4)", () => {
		const a = scratchWorktree();
		const reg = scratchRegistry();
		const dirs = new Set([a.dir, join(reg.path, "..")]);
		a.cleanup();
		a.cleanup();
		reg.cleanup();
		reg.cleanup();
		for (const dir of dirs) expect(existsSync(dir)).toBe(false);
		expect(liveScratchDirs.size).toBe(0);
	});

	test("scratch cleanup: superseded closure cannot remove a re-tracked dir (F-4)", () => {
		const dir = mkdtempSync(join(tmpdir(), "wt-retrack-"));
		const first = trackScratch(dir);
		const second = trackScratch(dir);
		first();
		expect(existsSync(dir)).toBe(true);
		second();
		expect(existsSync(dir)).toBe(false);
		mkdirSync(dir);
		first();
		second();
		expect(existsSync(dir)).toBe(true);
		rmSync(dir, { recursive: true, force: true });
	});

	test("scratch sweep removes files created before re-tracking the same path (F-4/F-10)", () => {
		const dir = mkdtempSync(join(tmpdir(), "wt-retrack-sweep-"));
		const first = trackScratch(dir);
		writeFileSync(join(dir, "first.txt"), "first tracking\n");
		// Same path re-tracked with different contents: the superseded
		// record must not orphan the first tracking's files.
		const second = trackScratch(dir);
		writeFileSync(join(dir, "second.txt"), "second tracking\n");
		first();
		expect(existsSync(join(dir, "first.txt"))).toBe(true);
		cleanupScratch();
		expect(existsSync(dir)).toBe(false);
		second();
		expect(existsSync(dir)).toBe(false);
	});

	test("defaultRegistryPath honors ULTRATHINK_HOME, else HOME", () => {
		expect(defaultRegistryPath({ ULTRATHINK_HOME: "/x" } as NodeJS.ProcessEnv)).toBe(
			join("/x", WORKTREE_SESSIONS_FILENAME),
		);
		expect(defaultRegistryPath({ HOME: "/home/u" } as NodeJS.ProcessEnv)).toBe(
			join("/home/u", ".ultrathink", WORKTREE_SESSIONS_FILENAME),
		);
		expect(defaultRegistryPath({} as NodeJS.ProcessEnv).endsWith(WORKTREE_SESSIONS_FILENAME)).toBe(
			true,
		);
	});

	test("rejects empty and relative worktree dirs", () => {
		const reg = scratchRegistry();
		try {
			const base = { registryPath: reg.path, now: () => 1_000_000, isAlive: () => true };
			expect(() =>
				registerSession({ worktreeDir: "", stateDir: "s", runtimeId: "r", owner: "o" }, base),
			).toThrow();
			expect(() =>
				registerSession(
					{ worktreeDir: "relative/path", stateDir: "s", runtimeId: "r", owner: "o" },
					base,
				),
			).toThrow();
			expect(() => electFsmOwner("", base)).toThrow();
			expect(existsSync(reg.path)).toBe(false);
		} finally {
			reg.cleanup();
		}
	});
});

describe("worktree-fsm-coord lock heartbeat (SPE-42726)", () => {
	// Real delays: these tests exercise the real heartbeat interval against
	// the platform clock, which fake timers cannot drive.
	const sleep = (ms: number) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, ms);
		return promise;
	};

	test("busy hold keeps ownership past the stale bound; rivals never double-own", async () => {
		const a = scratchWorktree();
		const b = scratchWorktree();
		const reg = scratchRegistry();
		const releaseOwner = Promise.withResolvers<void>();
		let done: ReturnType<typeof withFsmOwnership> | undefined;
		try {
			// Injected logical clock: staleness is judged against a clock that
			// only advances when this test advances it, so a CI event-loop stall
			// cannot make a live guard look stale. The heartbeat interval and
			// sleeps stay real, so the beat must still land after each advance
			// or the rival reclaims.
			let now = 1_000_000;
			const clock = () => now;
			const base = { registryPath: reg.path, staleMs: 960, heartbeatMs: 50, now: clock };
			done = withFsmOwnership(
				{ worktreeDir: a.dir, stateDir: join(a.dir, "s-a"), runtimeId: "run-1", owner: "owner-a" },
				async () => {
					await releaseOwner.promise;
					return "done";
				},
				base,
			);
			const attempts: string[] = [];
			// 2_600ms of real rival pressure while the owner is busy; the
			// logical clock advances 200ms per 100ms sleep, so the hold is
			// 5_200ms logical: >5x staleMs (960) under repeated rival pressure.
			for (let elapsed = 0; elapsed < 2_600; elapsed += 100) {
				now += 200;
				await sleep(100);
				attempts.push(
					registerSession(
						{
							worktreeDir: a.dir,
							stateDir: join(a.dir, "s-a2"),
							runtimeId: "run-1",
							owner: "owner-b",
						},
						base,
					).status,
				);
				attempts.push(
					(
						await withFsmOwnership(
							{
								worktreeDir: b.dir,
								stateDir: join(b.dir, "s-b"),
								runtimeId: "run-1",
								owner: "owner-b",
							},
							() => "should-not-run",
							base,
						)
					).status,
				);
			}
			expect(attempts.length).toBeGreaterThan(0);
			expect(attempts.every((status) => status === "parked")).toBe(true);
			// Retried rival attempts added no node: exactly one registry
			// session, still owner-a, and the rival worktree holds no guard.
			const sessionsAfterRetries = JSON.parse(readFileSync(reg.path, "utf8")).sessions;
			expect(Object.keys(sessionsAfterRetries)).toEqual(["run-1"]);
			expect(sessionsAfterRetries["run-1"].owner).toBe("owner-a");
			expect(existsSync(worktreeLockPath(b.dir))).toBe(false);
			// The guard beat stayed fresh the whole hold: no stale reclaim window
			// opened. Beats are stamped with the injected logical clock
			// (`beatWorktreeLock` uses `opts.now`), but each beat lands on a real
			// interval whose granularity varies by runtime, so an absolute delta
			// between the logical clock and the last beat is timing-dependent.
			// Freshness is proven by the production liveness predicate instead:
			// a rival elect probe still parks against the live guard.
			const guard = JSON.parse(readFileSync(worktreeLockPath(a.dir), "utf8"));
			expect(guard.owner).toBe("owner-a");
			const probe = electFsmOwner("run-1", { ...base, worktreeDir: b.dir, owner: "owner-b" });
			expect(probe.status).toBe("parked");
			if (probe.status !== "parked") throw new Error("unreachable");
			expect(probe.holder.owner).toBe("owner-a");
			releaseOwner.resolve();
			const finished = await done;
			expect(finished.status).toBe("completed");
			// After release the slot is free for the next owner.
			expect(
				registerSession(
					{
						worktreeDir: b.dir,
						stateDir: join(b.dir, "s-b"),
						runtimeId: "run-1",
						owner: "owner-b",
					},
					base,
				).status,
			).toBe("owner");
			unregisterSession({ worktreeDir: b.dir, runtimeId: "run-1", owner: "owner-b" }, base);
		} finally {
			// Release before cleanup even on assertion failure, so the held
			// ownership callback settles instead of leaking its heartbeat.
			releaseOwner.resolve();
			await done?.catch(() => undefined);
			a.cleanup();
			b.cleanup();
			reg.cleanup();
		}
	}, 15_000);

	test("dead owner reclaims immediately; stopped owner reclaims at the stale bound", () => {
		const a = scratchWorktree();
		const b = scratchWorktree();
		const c = scratchWorktree();
		const d = scratchWorktree();
		const reg = scratchRegistry();
		try {
			let now = 1_000_000;
			const clock = () => now;
			const live = { registryPath: reg.path, staleMs: 5_000, now: clock, isAlive: () => true };
			expect(
				registerSession(
					{
						worktreeDir: a.dir,
						stateDir: join(a.dir, "s-a"),
						runtimeId: "run-1",
						owner: "owner-a",
					},
					{ ...live, pid: 100 },
				).status,
			).toBe("owner");
			// Dead pid: reclaimable at once, with the beat still fresh (no stale wait).
			const reclaimed = registerSession(
				{ worktreeDir: b.dir, stateDir: join(b.dir, "s-b"), runtimeId: "run-1", owner: "owner-b" },
				{ ...live, pid: 200, isAlive: () => false },
			);
			expect(reclaimed.status).toBe("owner");
			if (reclaimed.status !== "owner") throw new Error("unreachable");
			expect(reclaimed.session.owner).toBe("owner-b");
			expect(now - 1_000_000).toBeLessThan(5_000);

			// Stopped (SIGSTOP-style) owner: pid alive but no beats land, so the
			// slot frees only once the guard beat is past the stale bound.
			expect(
				registerSession(
					{
						worktreeDir: c.dir,
						stateDir: join(c.dir, "s-c"),
						runtimeId: "run-2",
						owner: "owner-c",
					},
					{ ...live, pid: 300 },
				).status,
			).toBe("owner");
			now += 4_999;
			expect(
				registerSession(
					{
						worktreeDir: d.dir,
						stateDir: join(d.dir, "s-d"),
						runtimeId: "run-2",
						owner: "owner-d",
					},
					{ ...live, pid: 400 },
				).status,
			).toBe("parked");
			now += 2;
			const wedged = registerSession(
				{ worktreeDir: d.dir, stateDir: join(d.dir, "s-d"), runtimeId: "run-2", owner: "owner-d" },
				{ ...live, pid: 400 },
			);
			expect(wedged.status).toBe("owner");
			if (wedged.status !== "owner") throw new Error("unreachable");
			expect(wedged.session.owner).toBe("owner-d");
			unregisterSession({ worktreeDir: b.dir, runtimeId: "run-1", owner: "owner-b" }, live);
			unregisterSession({ worktreeDir: d.dir, runtimeId: "run-2", owner: "owner-d" }, live);
		} finally {
			// Drop guards whose registry owners were reclaimed out from under them.
			releaseWorktreeLock(a.dir, "owner-a");
			releaseWorktreeLock(c.dir, "owner-c");
			a.cleanup();
			b.cleanup();
			c.cleanup();
			d.cleanup();
			reg.cleanup();
		}
	});

	test("release stops the heartbeat and frees the guard", async () => {
		const a = scratchWorktree();
		const reg = scratchRegistry();
		try {
			const base = { registryPath: reg.path, staleMs: 400, heartbeatMs: 50 };
			let beatsInside = 0;
			const done = await withFsmOwnership(
				{ worktreeDir: a.dir, stateDir: join(a.dir, "s-a"), runtimeId: "run-1", owner: "owner-a" },
				async () => {
					const firstBeat = JSON.parse(readFileSync(worktreeLockPath(a.dir), "utf8")).lastBeat;
					await sleep(220);
					const secondBeat = JSON.parse(readFileSync(worktreeLockPath(a.dir), "utf8")).lastBeat;
					beatsInside = secondBeat - firstBeat;
					return "ok";
				},
				base,
			);
			expect(done.status).toBe("completed");
			expect(beatsInside).toBeGreaterThan(0);
			// Release removed the guard, and the stopped heartbeat does not revive it.
			expect(existsSync(worktreeLockPath(a.dir))).toBe(false);
			await sleep(180);
			expect(existsSync(worktreeLockPath(a.dir))).toBe(false);
			// A successor's guard is untouched by the stopped heartbeat.
			const successor = acquireWorktreeLock(a.dir, "owner-b", { staleMs: 400 });
			expect(successor.status).toBe("acquired");
			if (successor.status !== "acquired") throw new Error("unreachable");
			await sleep(220);
			const guard = JSON.parse(readFileSync(worktreeLockPath(a.dir), "utf8"));
			expect(guard.owner).toBe("owner-b");
			expect(guard.token).toBe(successor.holder.token);
			expect(guard.lastBeat).toBe(successor.holder.lastBeat);
			releaseWorktreeLock(a.dir, "owner-b", { token: successor.holder.token });
		} finally {
			a.cleanup();
			reg.cleanup();
		}
	}, 15_000);
});
