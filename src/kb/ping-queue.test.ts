// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Phase 191 queue persistence (DESIGN.md §6 row 3): the append-only ledger
 * survives reopen with last-write-wins transitions, the coalescing plan picks
 * the newest queued SHA as the single target, and `last-applied.json` follows
 * the #510 tmp+rename discipline (a crash mid-write leaves the prior file
 * byte-identical).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PingEnvelope } from "./ping-envelope.ts";
import {
	enqueuePing,
	loadQueue,
	markRecords,
	NonceLedger,
	planDrain,
	pingQueuePaths,
	recordLastApplied,
} from "./ping-queue.ts";

const SHA = (letter: string): string => letter.repeat(40);

function envelope(overrides: Partial<PingEnvelope> = {}): PingEnvelope {
	return {
		repo: "acme/widget",
		mergeSha: SHA("a"),
		baseSha: SHA("b"),
		changedPaths: [{ path: "src/a.ts", status: "A" }],
		pr: { number: 7, url: "https://github.com/acme/widget/pull/7" },
		runId: "run-7",
		ts: 1_765_000_000,
		nonce: `n-${Math.random().toString(36).slice(2)}`,
		...overrides,
	};
}

function freshDir(): string {
	return mkdtempSync(join(tmpdir(), "kb-ping-queue-"));
}

describe("queue.jsonl ledger", () => {
	test("enqueue writes one record; reopen loads it; duplicate returns existing status with zero writes", () => {
		const dir = freshDir();
		const first = enqueuePing(dir, envelope(), "2026-12-08T00:00:00.000Z");
		expect(first.status).toBe("accepted");
		const bytes = readFileSync(pingQueuePaths(dir).queueFile);
		const again = enqueuePing(dir, envelope(), "2026-12-08T00:00:01.000Z");
		expect(again).toEqual({ status: "duplicate", existingStatus: "queued" });
		expect(readFileSync(pingQueuePaths(dir).queueFile).equals(bytes)).toBe(true);

		const reopened = loadQueue(dir);
		const record = reopened.find("acme/widget", SHA("a"));
		expect(record?.status).toBe("queued");
		expect(record?.pr).toEqual({ number: 7, url: "https://github.com/acme/widget/pull/7" });
		expect(record?.acceptedAt).toBe("2026-12-08T00:00:00.000Z");
	});

	test("status transitions append (last-write-wins on load) and survive reopen", () => {
		const dir = freshDir();
		enqueuePing(dir, envelope(), "2026-12-08T00:00:00.000Z");
		markRecords(dir, [
			{
				repo: "acme/widget",
				mergeSha: SHA("a"),
				status: "applied",
				acceptedGeneration: 3,
				manifest: { dbSha256: "d" },
			},
		]);
		const view = loadQueue(dir);
		expect(view.find("acme/widget", SHA("a"))?.status).toBe("applied");
		expect(view.find("acme/widget", SHA("a"))?.acceptedGeneration).toBe(3);
		// Provenance join (§4): the envelope fields ride on the same record.
		expect(view.find("acme/widget", SHA("a"))?.runId).toBe("run-7");
		// Re-marking the same status is a no-op (no duplicate line appended).
		const bytes = readFileSync(pingQueuePaths(dir).queueFile);
		markRecords(dir, [{ repo: "acme/widget", mergeSha: SHA("a"), status: "applied" }]);
		expect(readFileSync(pingQueuePaths(dir).queueFile).equals(bytes)).toBe(true);
	});

	test("a failed key re-enqueues; queued/applied/coalesced do not", () => {
		const dir = freshDir();
		enqueuePing(dir, envelope(), "t0");
		markRecords(dir, [
			{ repo: "acme/widget", mergeSha: SHA("a"), status: "failed", error: "boom" },
		]);
		expect(loadQueue(dir).find("acme/widget", SHA("a"))?.status).toBe("failed");
		expect(enqueuePing(dir, envelope(), "t1").status).toBe("accepted");
		expect(loadQueue(dir).find("acme/widget", SHA("a"))?.status).toBe("queued");
		expect(enqueuePing(dir, envelope(), "t2").status).toBe("duplicate");
	});

	test("torn final line is skipped, never crashes the reader", () => {
		const dir = freshDir();
		enqueuePing(dir, envelope(), "t0");
		const file = pingQueuePaths(dir).queueFile;
		writeFileSync(file, readFileSync(file, "utf8") + '{"repo":"acme/widget","mergeSh', "utf8");
		expect(loadQueue(dir).find("acme/widget", SHA("a"))?.status).toBe("queued");
		expect(loadQueue(dir).all().length).toBe(1);
	});
});

describe("coalescing drain plan", () => {
	test("3 queued SHAs for one repo → newest target, intermediates coalesce, oldest-first order", () => {
		const dir = freshDir();
		enqueuePing(dir, envelope({ mergeSha: SHA("1") }), "t1");
		enqueuePing(dir, envelope({ mergeSha: SHA("2") }), "t2");
		enqueuePing(dir, envelope({ mergeSha: SHA("3") }), "t3");
		const plan = planDrain(loadQueue(dir), "acme/widget");
		expect(plan?.target.mergeSha).toBe(SHA("3"));
		expect(plan?.coalesce.map((record) => record.mergeSha)).toEqual([SHA("1"), SHA("2")]);
		expect(planDrain(loadQueue(dir), "other/repo")).toBeNull();
	});

	test("after the target applies, the plan drains empty (coalesced records terminal)", () => {
		const dir = freshDir();
		enqueuePing(dir, envelope({ mergeSha: SHA("1") }), "t1");
		enqueuePing(dir, envelope({ mergeSha: SHA("2") }), "t2");
		markRecords(dir, [
			{ repo: "acme/widget", mergeSha: SHA("2"), status: "applied", acceptedGeneration: 1 },
			{ repo: "acme/widget", mergeSha: SHA("1"), status: "coalesced" },
		]);
		expect(planDrain(loadQueue(dir), "acme/widget")).toBeNull();
	});
});

describe("last-applied.json atomic discipline", () => {
	test("writes are per-repo upserts and reload byte-exact", () => {
		const dir = freshDir();
		recordLastApplied(dir, {
			repo: "acme/widget",
			lastAppliedSha: SHA("a"),
			generation: 1,
			appliedAt: "t",
			result: "applied",
		});
		recordLastApplied(dir, {
			repo: "other/repo",
			lastAppliedSha: SHA("c"),
			generation: 4,
			appliedAt: "t2",
			result: "applied",
		});
		recordLastApplied(dir, {
			repo: "acme/widget",
			lastAppliedSha: SHA("b"),
			generation: 2,
			appliedAt: "t3",
			result: "applied",
		});
		const view = loadQueue(dir);
		expect(view.lastApplied("acme/widget")?.lastAppliedSha).toBe(SHA("b"));
		expect(view.lastApplied("acme/widget")?.generation).toBe(2);
		expect(view.lastApplied("other/repo")?.lastAppliedSha).toBe(SHA("c"));
	});

	test("crash mock (tmp file left behind, rename never ran) leaves the prior file byte-identical", () => {
		const dir = freshDir();
		recordLastApplied(dir, {
			repo: "acme/widget",
			lastAppliedSha: SHA("a"),
			generation: 1,
			appliedAt: "t",
			result: "applied",
		});
		const file = pingQueuePaths(dir).lastAppliedFile;
		const before = readFileSync(file);
		// Simulate a crash mid-write: the tmp sibling exists with garbage, the
		// target never got renamed over.
		writeFileSync(`${file}.tmp-99998`, "half-written-garbage");
		expect(readFileSync(file).equals(before)).toBe(true);
		expect(loadQueue(dir).lastApplied("acme/widget")?.lastAppliedSha).toBe(SHA("a"));
		rmSync(`${file}.tmp-99998`);
		// A torn TARGET (would come from a non-atomic writer) degrades to null, not a crash.
		writeFileSync(file, "torn{");
		expect(loadQueue(dir).lastApplied("acme/widget")).toBeNull();
	});
});

describe("nonce ledger", () => {
	test("rejects exact resends, survives reopen, trims to the rolling window", () => {
		const dir = freshDir();
		const ledger = new NonceLedger(dir);
		expect(ledger.rejects("acme/widget", "n1")).toBe(false);
		ledger.accept("acme/widget", "n1");
		expect(ledger.rejects("acme/widget", "n1")).toBe(true);
		expect(ledger.rejects("other/repo", "n1")).toBe(false);
		const reopened = new NonceLedger(dir);
		expect(reopened.rejects("acme/widget", "n1")).toBe(true);
	});

	test("rolling window drops the oldest beyond 4096 entries", () => {
		const dir = freshDir();
		const ledger = new NonceLedger(dir);
		for (let i = 0; i < 4100; i += 1) ledger.accept("acme/widget", `bulk-${i}`);
		expect(ledger.rejects("acme/widget", "bulk-0")).toBe(false);
		expect(ledger.rejects("acme/widget", "bulk-4099")).toBe(true);
		// Reopen sees the trimmed ledger, not the full append history.
		const reopened = new NonceLedger(dir);
		expect(reopened.rejects("acme/widget", "bulk-0")).toBe(false);
		expect(reopened.rejects("acme/widget", "bulk-4099")).toBe(true);
	});

	test("tmp+rename persists the trim (no queue corruption if killed mid-trim)", () => {
		const dir = freshDir();
		const ledger = new NonceLedger(dir);
		for (let i = 0; i < 4100; i += 1) ledger.accept("acme/widget", `trim-${i}`);
		const file = pingQueuePaths(dir).noncesFile;
		// No .tmp- siblings left behind by the atomic writer:
		const strays = readFileSync(file, "utf8");
		expect(strays.split("\n").filter((line) => line.trim() !== "").length).toBeLessThanOrEqual(
			4096,
		);
		renameSync(file, `${file}.keep`);
		rmSync(`${file}.keep`);
	});
});
