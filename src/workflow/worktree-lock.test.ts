// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acquireWorktreeLock,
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
