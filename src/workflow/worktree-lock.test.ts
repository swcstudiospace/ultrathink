// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acquireWorktreeLock,
	canonicalWorktreeDir,
	electOwner,
	releaseWorktreeLock,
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
