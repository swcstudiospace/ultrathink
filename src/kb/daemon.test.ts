// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmbedNetworkError, type EmbedClient } from "./embed.ts";
import { buildUnifiedIndex } from "./code-index.ts";
import { indexDbPath } from "./lifecycle.ts";
import {
	Daemon,
	DaemonLockError,
	acquireDaemonLock,
	computeBackoffDelayMs,
	daemonStatus,
	notifyDaemon,
	readDaemonLock,
	readDaemonState,
	type DaemonLogEvent,
} from "./daemon.ts";
import { buildFreshness } from "./build-node.ts";

const SHA = "b".repeat(40);
const NOW_MS = new Date("2026-12-06T00:00:00.000Z").getTime();

function sha256Hex(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Stable textual snapshot of serving chunk embeddings (id:model:blob-sha per row). */
function chunkEmbeddingSnapshot(dbPath: string): string {
	const db = new Database(dbPath, { readonly: true });
	try {
		const rows = db
			.query("SELECT chunk_id, model, embedding FROM chunks ORDER BY chunk_id")
			.all() as { chunk_id: string; model: string; embedding: Uint8Array }[];
		return rows
			.map((row) => `${row.chunk_id}:${row.model}:${sha256Hex(Buffer.from(row.embedding))}`)
			.join("\n");
	} finally {
		db.close();
	}
}

function mutableClock(startMs = NOW_MS): { now: () => Date; advance: (ms: number) => void } {
	let at = startMs;
	return {
		now: () => new Date(at),
		advance: (ms: number) => {
			at += ms;
		},
	};
}

function events(): { log: (event: DaemonLogEvent) => void; all: DaemonLogEvent[] } {
	const all: DaemonLogEvent[] = [];
	return { log: (event) => all.push(event), all };
}

function failingBuild(calls: { count: number }, message = "endpoint down"): () => Promise<never> {
	return async () => {
		calls.count += 1;
		throw new EmbedNetworkError("http://mini:5265", message);
	};
}

function fakeEmbed(model = "mini-1"): EmbedClient {
	return {
		config: { url: "http://mini:5265", model },
		embedBatch: async (texts: string[]) => ({
			vectors: texts.map((_, i) => [i + 0.5, i + 1.5, i + 2.5, i + 3.5]),
			model,
			attempts: 1,
		}),
	};
}

function writeTree(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const target = join(root, ...rel.split("/"));
		mkdirSync(join(target, ".."), { recursive: true });
		writeFileSync(target, content);
	}
}

function daemonDir(): string {
	return join(mkdtempSync(join(tmpdir(), "ultrathink-kb-daemon-")), "kb");
}

describe("daemon single-flight", () => {
	test("a second start refuses naming the holder", () => {
		const dir = daemonDir();
		const clock = mutableClock();
		const first = new Daemon({
			dir,
			build: async () => ({ buildSha: SHA, model: "m", chunkCount: 0, docCount: 0 }),
			now: clock.now,
			pid: 4242,
			pollMs: 60_000,
			heartbeatMs: 60_000,
			log: () => {
				/* lock contention path asserts on thrown holder, not logs */
			},
		});
		first.start({ runNow: false });
		try {
			const second = new Daemon({
				dir,
				build: async () => ({ buildSha: SHA, model: "m", chunkCount: 0, docCount: 0 }),
				now: clock.now,
				pid: 5150,
				pollMs: 60_000,
				heartbeatMs: 60_000,
				log: () => {
					/* lock contention path asserts on thrown holder, not logs */
				},
			});
			let error: unknown;
			try {
				second.start({ runNow: false });
			} catch (startError: unknown) {
				error = startError;
			}
			if (!(error instanceof DaemonLockError)) throw new Error("expected DaemonLockError");
			expect(error.message).toContain("4242");
			expect(second.started).toBe(false);
		} finally {
			first.stop();
		}
		expect(readDaemonLock(dir)).toBeNull();
	});

	test("a stale lock is reclaimed and the reclaim is logged", () => {
		const dir = daemonDir();
		const clock = mutableClock();
		const staleAt = new Date(NOW_MS - 10 * 60 * 1000).toISOString();
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, ".daemon.lock"),
			`pid=99999 startedAt=${staleAt} heartbeat=${staleAt}\n`,
		);
		const seen = events();
		const daemon = new Daemon({
			dir,
			build: async () => ({ buildSha: SHA, model: "m", chunkCount: 1, docCount: 1 }),
			now: clock.now,
			pid: 4242,
			pollMs: 60_000,
			heartbeatMs: 60_000,
			log: seen.log,
		});
		daemon.start({ runNow: false });
		try {
			expect(daemon.started).toBe(true);
			expect(seen.all.find((event) => event.event === "daemon-start")).toMatchObject({
				reclaimed: true,
			});
			const holder = readDaemonLock(dir);
			expect(holder?.raw).toContain("pid=4242");
		} finally {
			daemon.stop();
		}
	});

	test("acquireDaemonLock refuses a fresh foreign lock without touching it", () => {
		const dir = daemonDir();
		const clock = mutableClock();
		const handle = acquireDaemonLock(dir, { now: clock.now, pid: 4242 });
		try {
			let error: unknown;
			try {
				acquireDaemonLock(dir, { now: clock.now, pid: 5150 });
			} catch (acquireError: unknown) {
				error = acquireError;
			}
			if (!(error instanceof DaemonLockError)) throw new Error("expected DaemonLockError");
			expect(error.holder).toContain("4242");
			expect(readDaemonLock(dir)?.raw).toContain("pid=4242");
		} finally {
			handle.release();
		}
	});

	test("acquireDaemonLock returns the startedAt it wrote, even when the clock ticks", () => {
		const dir = daemonDir();
		// Every now() call lands 1ms after the previous one, so any second
		// stamp taken after the write can never equal the written startedAt.
		let at = NOW_MS;
		const tickingNow = () => new Date(at++);
		const handle = acquireDaemonLock(dir, { now: tickingNow, pid: 4242 });
		try {
			expect(handle.startedAt).toBe(readDaemonLock(dir)?.startedAt);
			expect(handle.startedAt).toBe(new Date(NOW_MS).toISOString());
		} finally {
			handle.release();
		}
	});

	test("heartbeats survive a clock that ticks between lock acquisition and start", async () => {
		const dir = daemonDir();
		let at = NOW_MS;
		const tickingNow = () => new Date(at++);
		const seen = events();
		const daemon = new Daemon({
			dir,
			build: async () => ({ buildSha: SHA, model: "m", chunkCount: 0, docCount: 0 }),
			now: tickingNow,
			pid: 4242,
			pollMs: 60_000,
			heartbeatMs: 5,
			log: seen.log,
		});
		daemon.start({ runNow: false });
		try {
			await new Promise((resolve) => setTimeout(resolve, 60));
			const lost = seen.all.filter(
				(event) => event.event === "run-fail" && event.error.includes("daemon lock lost"),
			);
			expect(lost).toEqual([]);
			const holder = readDaemonLock(dir);
			expect(holder?.pid).toBe(4242);
			expect(holder?.startedAt).toBe(new Date(NOW_MS).toISOString());
			// The heartbeat field advanced past the lock's birth: refresh is live.
			expect(holder?.heartbeatMs).not.toBeNull();
			expect(holder?.heartbeatMs ?? 0).toBeGreaterThan(NOW_MS);
		} finally {
			daemon.stop();
		}
	});
});

describe("daemon backoff then park", () => {
	test("consecutive failures back off with growing delays, then park with a reason", async () => {
		const dir = daemonDir();
		const clock = mutableClock();
		const seen = events();
		const calls = { count: 0 };
		const daemon = new Daemon({
			dir,
			build: failingBuild(calls),
			now: clock.now,
			pid: 4242,
			maxRetries: 3,
			backoffBaseMs: 1000,
			backoffCeilingMs: 8000,
			random: () => 0,
			log: seen.log,
		});

		const first = await daemon.runOnce();
		expect(first.outcome).toBe("failed");
		const afterFirst = readDaemonState(dir);
		expect(afterFirst?.consecutiveFailures).toBe(1);
		expect(afterFirst?.parked).toBe(false);
		expect(afterFirst?.nextRunAt).toBe(new Date(NOW_MS + 1000).toISOString());

		clock.advance(1000);
		const second = await daemon.runOnce();
		expect(second.outcome).toBe("failed");
		expect(readDaemonState(dir)?.nextRunAt).toBe(new Date(NOW_MS + 1000 + 2000).toISOString());

		clock.advance(2000);
		const third = await daemon.runOnce();
		expect(third.outcome).toBe("failed");
		const parked = readDaemonState(dir);
		expect(parked?.consecutiveFailures).toBe(3);
		expect(parked?.parked).toBe(true);
		expect(parked?.nextRunAt).toBeNull();
		expect(parked?.parkedReason).toContain("parked after 3 consecutive failures");
		expect(parked?.parkedReason).toContain("endpoint down");
		expect(seen.all.some((event) => event.event === "parked")).toBe(true);

		const failEvents = seen.all.filter((event) => event.event === "run-fail");
		expect(failEvents.length).toBe(3);
		expect(failEvents.every((event) => event.event === "run-fail" && event.resume.length > 0)).toBe(
			true,
		);

		// Parked: no hot-loop; a further run refuses without calling the builder.
		const fourth = await daemon.runOnce();
		expect(fourth.outcome).toBe("parked");
		expect(calls.count).toBe(3);

		// A manual kick unparks; the next tick retries the builder (no wall-clock wait).
		daemon.kick("test");
		expect(readDaemonState(dir)?.parked).toBe(false);
		const retried = await daemon.tick();
		expect(retried?.outcome).toBe("failed");
		expect(calls.count).toBe(4);
		daemon.stop();
	});

	test("backoff delays grow monotonically and respect the ceiling", () => {
		const delays = [1, 2, 3, 4, 5, 6, 20].map((attempt) =>
			computeBackoffDelayMs(attempt, { baseMs: 1000, ceilingMs: 8000, random: () => 0 }),
		);
		expect(delays).toEqual([1000, 2000, 4000, 8000, 8000, 8000, 8000]);
	});
});

describe("daemon failed run preserves last-known-good", () => {
	test("unchanged-tree reuse skips a broken embed; changed-tree failure preserves the serving DB byte-identical", async () => {
		const root = mkdtempSync(join(tmpdir(), "daemon-fixture-"));
		writeTree(root, {
			"src/app.ts": "export const app = 1;\n",
			"docs/guide.md": "# Guide\n\nSome words here.\n",
		});
		const dir = daemonDir();
		const clock = mutableClock();
		const seen = events();
		const dbPath = indexDbPath(dir);
		const good = new Daemon({
			dir,
			build: async () => {
				const result = await buildUnifiedIndex({
					repoRoot: root,
					dbPath,
					embed: fakeEmbed("mini-1"),
					gitHead: SHA,
					now: clock.now,
				});
				return {
					buildSha: result.state.buildSha,
					model: result.state.model,
					chunkCount: result.chunkCount,
					docCount: result.docCount,
				};
			},
			now: clock.now,
			pid: 4242,
			log: seen.log,
		});
		const ok = await good.runOnce();
		expect(ok.outcome).toBe("ok");
		const servingChunks = chunkEmbeddingSnapshot(dbPath);
		const doneEvents = seen.all.filter((event) => event.event === "run-done");
		expect(doneEvents.length).toBe(1);
		expect(doneEvents[0]).toMatchObject({ buildSha: SHA, model: "mini-1" });

		const bad = new Daemon({
			dir,
			build: async () => {
				const result = await buildUnifiedIndex({
					repoRoot: root,
					dbPath,
					embed: {
						config: { url: "http://mini:5265" },
						embedBatch: async () => {
							throw new EmbedNetworkError("http://mini:5265", "mini unreachable");
						},
					},
					gitHead: SHA,
					now: clock.now,
				});
				return {
					buildSha: result.state.buildSha,
					model: result.state.model,
					chunkCount: result.chunkCount,
					docCount: result.docCount,
				};
			},
			now: clock.now,
			pid: 4242,
			maxRetries: 5,
			log: seen.log,
		});
		// Phase 1: unchanged tree is all embedding-reuse hits, so the throwing
		// embed is never called and the build succeeds on reused embeddings.
		const reused = await bad.runOnce();
		expect(reused.outcome).toBe("ok");
		if (reused.outcome === "ok") {
			expect(reused.result.buildSha).toBe(SHA);
			expect(reused.result.model).toBe("mini-1");
		}
		const doneAfterReuse = seen.all.filter((event) => event.event === "run-done");
		expect(doneAfterReuse.length).toBe(2);
		expect(doneAfterReuse[1]).toMatchObject({ buildSha: SHA, model: "mini-1" });
		expect(chunkEmbeddingSnapshot(dbPath)).toBe(servingChunks);

		// Phase 2: change a source file so its chunks miss reuse, the
		// embedder is called and fails, and the serving DB + sidecar must
		// stay byte-identical to before this failed attempt.
		writeTree(root, { "src/app.ts": "export const app = 2;\n" });
		const beforeDb = readFileSync(dbPath);
		const beforeState = readFileSync(`${dbPath}.state.json`);
		const failed = await bad.runOnce();
		expect(failed.outcome).toBe("failed");
		if (failed.outcome === "failed") expect(failed.error).toContain("mini unreachable");
		expect(sha256Hex(readFileSync(dbPath))).toBe(sha256Hex(beforeDb));
		expect(sha256Hex(readFileSync(`${dbPath}.state.json`))).toBe(sha256Hex(beforeState));
		const lastRun = readDaemonState(dir)?.lastRun;
		expect(lastRun?.ok).toBe(false);
		expect(lastRun?.error).toContain("mini unreachable");
	});
});

describe("daemon status", () => {
	test("status reports running, last run, next run, and the serving build", async () => {
		const root = mkdtempSync(join(tmpdir(), "daemon-status-fixture-"));
		writeTree(root, {
			"src/app.ts": "export const app = 1;\n",
			"docs/guide.md": "# Guide\n\nSome words here.\n",
		});
		const dir = daemonDir();
		const clock = mutableClock();
		const dbPath = indexDbPath(dir);
		const seen = events();
		const daemon = new Daemon({
			dir,
			build: async () => {
				const result = await buildUnifiedIndex({
					repoRoot: root,
					dbPath,
					embed: fakeEmbed("mini-1"),
					gitHead: SHA,
					now: clock.now,
				});
				return {
					buildSha: result.state.buildSha,
					model: result.state.model,
					chunkCount: result.chunkCount,
					docCount: result.docCount,
				};
			},
			now: clock.now,
			pid: 4242,
			intervalMs: 60_000,
			pollMs: 60_000,
			heartbeatMs: 60_000,
			log: seen.log,
		});
		daemon.start({ runNow: false });
		try {
			const outcome = await daemon.runOnce();
			expect(outcome.outcome).toBe("ok");

			const report = daemonStatus(dir, { now: clock.now, intervalMs: 60_000 });
			expect(report.running).toBe(true);
			expect(report.holder).toContain("pid=4242");
			expect(report.parked).toBe(false);
			expect(report.lastRun).toMatchObject({ ok: true, buildSha: SHA, model: "mini-1" });
			expect(typeof report.lastRun?.chunkCount).toBe("number");
			expect(report.lastRun?.chunkCount).toBeGreaterThan(0);
			expect(report.nextRunAt).toBe(new Date(NOW_MS + 60_000).toISOString());
			expect(report.serving?.buildSha).toBe(SHA);
			expect(report.servingLine).toContain(SHA);

			// A parked daemon reports its reason and no next run.
			const calls = { count: 0 };
			const broken = new Daemon({
				dir,
				build: failingBuild(calls, "park me"),
				now: clock.now,
				pid: 4242,
				maxRetries: 1,
				log: () => {
					/* assertions read daemon state, not log lines */
				},
			});
			const parkedOutcome = await broken.runOnce();
			expect(parkedOutcome.outcome).toBe("failed");
			const parkedReport = daemonStatus(dir, { now: clock.now });
			expect(parkedReport.parked).toBe(true);
			expect(parkedReport.parkedReason).toContain("park me");
			expect(parkedReport.nextRunAt).toBeNull();
			expect(calls.count).toBe(1);
		} finally {
			daemon.stop();
		}
		expect(daemonStatus(dir, { now: clock.now }).running).toBe(false);
	});

	test("a notify kick triggers a parked daemon to retry", async () => {
		const dir = daemonDir();
		const clock = mutableClock();
		const calls = { count: 0 };
		const seen = events();
		const daemon = new Daemon({
			dir,
			build: failingBuild(calls, "flaky"),
			now: clock.now,
			pid: 4242,
			maxRetries: 1,
			log: seen.log,
		});
		expect((await daemon.runOnce()).outcome).toBe("failed");
		expect(readDaemonState(dir)?.parked).toBe(true);

		notifyDaemon(dir, clock.now);
		clock.advance(1000);
		const ticked = await daemon.tick();
		expect(ticked?.outcome).toBe("failed");
		expect(calls.count).toBe(2);
		expect(readDaemonState(dir)?.parked).toBe(true);
		expect(seen.all.some((event) => event.event === "unparked")).toBe(true);
		daemon.stop();
	});
});

describe("daemon presync", () => {
	test("presync runs before the build on every cycle", async () => {
		const dir = daemonDir();
		const clock = mutableClock();
		const seen = events();
		const order: string[] = [];
		const daemon = new Daemon({
			dir,
			presync: async () => {
				order.push("presync");
				return { changedDocs: 2 };
			},
			build: async () => {
				order.push("build");
				return { buildSha: SHA, model: "m", chunkCount: 1, docCount: 1 };
			},
			now: clock.now,
			pid: 4242,
			log: seen.log,
		});
		expect((await daemon.runOnce()).outcome).toBe("ok");
		expect((await daemon.runOnce()).outcome).toBe("ok");
		expect(order).toEqual(["presync", "build", "presync", "build"]);
	});

	test("a presync failure is logged and the build still runs ok", async () => {
		const dir = daemonDir();
		const clock = mutableClock();
		const seen = events();
		const builds = { count: 0 };
		const daemon = new Daemon({
			dir,
			presync: async () => {
				throw new Error("kb endpoint down");
			},
			build: async () => {
				builds.count += 1;
				return { buildSha: SHA, model: "m", chunkCount: 1, docCount: 1 };
			},
			now: clock.now,
			pid: 4242,
			log: seen.log,
		});
		const outcome = await daemon.runOnce();
		expect(outcome.outcome).toBe("ok");
		expect(builds.count).toBe(1);
		expect(seen.all).toContainEqual({
			event: "presync-fail",
			dir,
			error: "kb endpoint down",
		});
		expect(readDaemonState(dir)?.lastRun?.ok).toBe(true);
	});
});

describe("Daemon coalescing", () => {
	test("a trigger during a build runs one follow-up and keeps the real outcome", async () => {
		const dir = mkdtempSync(join(tmpdir(), "kb-daemon-coalesce-"));
		const gate = Promise.withResolvers<void>();
		let builds = 0;
		const daemon = new Daemon({
			dir,
			build: async () => {
				builds += 1;
				if (builds === 1) await gate.promise;
				return { buildSha: SHA, model: "m", chunkCount: 0, docCount: 0 };
			},
			log: () => undefined,
		});
		const first = daemon.runOnce();
		expect(await daemon.runOnce()).toEqual({ outcome: "coalesced" });
		gate.resolve();
		expect((await first).outcome).toBe("ok");
		expect(builds).toBe(2);
	});

	test("a coalesced call during a run that fails without parking still gets its run", async () => {
		const dir = mkdtempSync(join(tmpdir(), "kb-daemon-coalesce-fail-"));
		let builds = 0;
		const daemon = new Daemon({
			dir,
			build: async () => {
				builds += 1;
				if (builds === 1) throw new Error("boom");
				return { buildSha: SHA, model: "m", chunkCount: 0, docCount: 0 };
			},
			log: () => undefined,
		});
		const first = daemon.runOnce();
		expect(await daemon.runOnce()).toEqual({ outcome: "coalesced" });
		expect((await first).outcome).toBe("failed");
		expect(builds).toBe(2);
	});

	test("a follow-up that throws leaves the first run's outcome in place", async () => {
		const dir = mkdtempSync(join(tmpdir(), "kb-daemon-followup-throw-"));
		let starts = 0;
		const daemon = new Daemon({
			dir,
			build: async () => ({ buildSha: SHA, model: "m", chunkCount: 0, docCount: 0 }),
			log: (event) => {
				if (event.event === "run-start" && ++starts === 2) throw new Error("log sink down");
			},
		});
		const first = daemon.runOnce();
		await daemon.runOnce();
		expect((await first).outcome).toBe("ok");
	});

	test("a kick during the build that parks the daemon still gets its run", async () => {
		const dir = mkdtempSync(join(tmpdir(), "kb-daemon-park-kick-"));
		const gate = Promise.withResolvers<void>();
		const followUp = Promise.withResolvers<void>();
		let builds = 0;
		const daemon = new Daemon({
			dir,
			maxRetries: 1,
			build: async () => {
				builds += 1;
				if (builds === 1) {
					await gate.promise;
					throw new Error("boom");
				}
				followUp.resolve();
				return { buildSha: SHA, model: "m", chunkCount: 0, docCount: 0 };
			},
			log: () => undefined,
		});
		const first = daemon.runOnce();
		daemon.kick();
		gate.resolve();
		expect((await first).outcome).toBe("failed");
		await followUp.promise;
		daemon.stop();
		expect(builds).toBe(2);
	});

	test("build transitions land on the per-repo build node; freshness reads records alone (ULTRATHINK-64/65/66)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "kb-daemon-node-"));
		const clock = mutableClock();
		const seen = events();
		let fail = false;
		const daemon = new Daemon({
			dir,
			build: async () => {
				if (fail) throw new EmbedNetworkError("http://mini:5265", "endpoint down");
				return { buildSha: SHA, model: "m", chunkCount: 1, docCount: 1 };
			},
			now: clock.now,
			pid: 4242,
			maxRetries: 2,
			log: seen.log,
		});
		const ok = await daemon.runOnce();
		expect(ok.outcome).toBe("ok");
		expect(buildFreshness(dir).phase).toBe("landed");
		expect(buildFreshness(dir).lastLanded?.buildSha).toBe(SHA);

		fail = true;
		await daemon.runOnce();
		expect(buildFreshness(dir).phase).toBe("active");
		expect(buildFreshness(dir).consecutiveFailures).toBe(1);
		await daemon.runOnce();
		// Parked in the daemon state AND held on the build node, with the reason.
		const parkedFresh = buildFreshness(dir);
		expect(parkedFresh.phase).toBe("held");
		expect(parkedFresh.parkReason).toContain("parked after 2 consecutive failures");
		expect(daemonStatus(dir, { now: clock.now }).buildNode.phase).toBe("held");

		// A kick resumes the node; the next success lands the new cycle.
		daemon.kick();
		expect(buildFreshness(dir).phase).toBe("active");
		fail = false;
		const again = await daemon.runOnce();
		expect(again.outcome).toBe("ok");
		expect(buildFreshness(dir).phase).toBe("landed");
		expect(buildFreshness(dir).consecutiveFailures).toBe(0);
		daemon.stop();
	});
});
