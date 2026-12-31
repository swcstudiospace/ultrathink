// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Phase 191 consumer / tracer (DESIGN.md §6 row 4, §10 T1).
 *
 * T4 (landed): PR #508 merged 2026-12-20, and the consumer's daemon call
 * site `drainPingsIfWired` binds the real `applyGeneration` /
 * `readGenerationPointer` from `./generations.ts` (commit d2cbcf13, on main
 * via PR #617) - the publish is wired for real, no longer an unwired drain.
 * Most tests still drive the consumer through a faithful stub injected via
 * the `PingGenerationStack` seam (same options/result shapes as #508's frozen
 * contract, atomic pointer tmp+rename swap, manifest with dbSha256/counts,
 * WrongBaseError on chain divergence) so failure paths stay injectable; the
 * stub lives in test scope only. The final describe block drives
 * `drainPingsIfWired` against the REAL generation stack end to end. The git
 * side (fixture repos, mirrors, ranges) is REAL throughout.
 *
 * Covers: tracer end-to-end (enqueue → kick → drain → pointer at merge SHA,
 * §10 T1); coalescing (one apply for N queued, intermediates coalesced);
 * replay-after-success is a verifiable no-op (SC2 - ledger byte-identical,
 * generation count unchanged); changedSet cross-check trust + git-derive
 * fallback; last-known generation serving through a failed apply + incident
 * with the correct diff (KB-42-02, SC1 negative); stale ping behind the pointer.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PingEnvelope } from "./ping-envelope.ts";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	KB_PING_NONCE_HEADER,
	KB_PING_SIGNATURE_HEADER,
	KB_PING_TIMESTAMP_HEADER,
	kbPingSignatureHeader,
} from "./ping-envelope.ts";
import { startPingReceiver } from "./ping-receiver.ts";
import { bootstrapGenerations, readGenerationPointer } from "./generations.ts";
import type { EmbedClient } from "./embed.ts";
import { enqueuePing, loadQueue, pingQueuePaths, recordLastApplied } from "./ping-queue.ts";
import {
	defaultGitRunner,
	drainPings,
	drainPingsIfWired,
	gitRangeChanges,
	type PingApplyOptions,
	type PingApplyResult,
	type PingGenerationStack,
	type PingPointer,
} from "./ping-consumer.ts";

// -- fixture repo ------------------------------------------------------------

interface FixtureShas {
	seed: string;
	merge: string;
	later: string;
}

interface Fixture {
	root: string;
	shas: FixtureShas;
}

let workspace: string;
let fixture: Fixture;

function git(cwd: string, ...args: string[]): string {
	return defaultGitRunner.run(cwd, args).trim();
}

beforeAll(() => {
	workspace = mkdtempSync(join(tmpdir(), "kb-ping-consumer-"));
	const repoRoot = join(workspace, "seed");
	mkdirSync(repoRoot, { recursive: true });
	git(repoRoot, "init", "-q", "-b", "main");
	git(repoRoot, "config", "user.email", "kb@ultrathink.test");
	git(repoRoot, "config", "user.name", "KB Fixture");
	git(repoRoot, "config", "commit.gpgsign", "false");
	const write = (path: string, content: string): void => {
		const file = join(repoRoot, path);
		mkdirSync(join(file, ".."), { recursive: true });
		rmSync(file, { force: true });
		writeFileSync(file, content, "utf8");
	};
	// Commit 1 (gen 0 bootstrap state): a.md, b.md, c.md, keep.md
	write("a.md", "one\n");
	write("b.md", "two\n");
	write("c.md", "three\n");
	write("keep.md", "stable\n");
	write(".gitignore", ".kb-pings/\n");
	git(repoRoot, "add", "-A");
	git(repoRoot, "commit", "-q", "-m", "seed: initial docs");
	const shas: FixtureShas = {
		seed: git(repoRoot, "rev-parse", "HEAD"),
		merge: "",
		later: "",
	};
	// Commit 2 (the "merge"): a modified, b deleted, c renamed to d, e added.
	write("a.md", "one updated\n");
	rmSync(join(repoRoot, "b.md"));
	git(repoRoot, "mv", "c.md", "d.md");
	write("e.md", "brand new\n");
	git(repoRoot, "add", "-A");
	git(repoRoot, "commit", "-q", "-m", "merge: change docs set");
	shas.merge = git(repoRoot, "rev-parse", "HEAD");
	// Commit 3 (a second merge to coalesce over).
	write("keep.md", "stable v2\n");
	git(repoRoot, "add", "-A");
	git(repoRoot, "commit", "-q", "-m", "merge: touch keep");
	shas.later = git(repoRoot, "rev-parse", "HEAD");
	fixture = { root: repoRoot, shas };
});

afterAll(() => {
	rmSync(workspace, { recursive: true, force: true });
});

// -- generation stack stub (#508 contract mirror, test scope) ----------------

interface StubGen {
	generation: number;
	headSha: string;
	baseSha: string;
	dbSha256: string;
	changedSet: { path: string; status: string }[];
}

function makeStubStack(
	dir: string,
	options: { failAlways?: boolean } = {},
): PingGenerationStack & {
	applies: PingApplyOptions[];
	generations: StubGen[];
	setPointer: (pointer: PingPointer | null) => void;
} {
	const pointerFile = join(dir, "generations", "pointer.json");
	const applies: PingApplyOptions[] = [];
	const generations: StubGen[] = [];
	const readPointer = (): PingPointer | null => {
		try {
			return JSON.parse(readFileSync(pointerFile, "utf8")) as PingPointer;
		} catch {
			return null;
		}
	};
	const writePointer = (pointer: PingPointer): void => {
		mkdirSync(join(dir, "generations"), { recursive: true });
		const tmp = `${pointerFile}.tmp-${process.pid}`;
		writeFileSync(tmp, JSON.stringify(pointer), "utf8");
		// Atomic swap = the #508 commit point (tmp+rename).
		renameSync(tmp, pointerFile);
	};
	return {
		applies,
		generations,
		setPointer: (pointer) => {
			if (pointer === null) rmSync(pointerFile, { force: true });
			else writePointer(pointer);
		},
		readGenerationPointer: readPointer,
		async applyGeneration(_target, opts) {
			applies.push(opts);
			if (options.failAlways === true) {
				throw new Error("stub apply boom");
			}
			const current = readPointer();
			if (current === null || current.headSha !== opts.baseSha) {
				const error = new Error("base diverged") as Error & { name: string };
				error.name = "WrongBaseError";
				throw error;
			}
			const changed =
				opts.changedSet ??
				gitRangeChanges(defaultGitRunner, opts.repoRoot, opts.baseSha, opts.headSha) ??
				[];
			const result: PingApplyResult = {
				generation: current.currentGeneration + 1,
				dbSha256: `db-${opts.headSha.slice(0, 8)}`,
				counts: { changed: changed.length, unchangedReused: 3 },
			};
			generations.push({
				generation: result.generation,
				headSha: opts.headSha,
				baseSha: opts.baseSha,
				dbSha256: result.dbSha256 ?? "",
				changedSet: changed,
			});
			writePointer({
				repo: opts.repo,
				currentGeneration: result.generation,
				headSha: opts.headSha,
			});
			return result;
		},
	};
}

function freshKbDir(): string {
	return mkdtempSync(join(tmpdir(), "kb-ping-host-"));
}

const mergeEnvelope = (mergeSha: string, overrides: Partial<PingEnvelope> = {}): PingEnvelope => ({
	repo: "acme/widget",
	mergeSha,
	baseSha: fixture.shas.seed as string,
	changedPaths: null,
	pr: { number: 11, url: "https://github.com/acme/widget/pull/11" },
	runId: "run-11",
	ts: Math.floor(Date.now() / 1000),
	nonce: `t-${mergeSha.slice(0, 7)}-${Math.random().toString(36).slice(2)}`,
	...overrides,
});

// -- tests -------------------------------------------------------------------

describe("tracer end-to-end (§10 T1)", () => {
	test("full chain: receiver POST /kb/ping → queue → notifyDaemon kick → drain → pointer at merge SHA", async () => {
		// The §10 T1 tracer wiring, in-process on 127.0.0.1: the receiver enqueues
		// the signed ping and touches the daemon notify file; the daemon's next
		// tick (simulated by draining here, per design) consumes and applies.
		const dir = freshKbDir();
		const stack = makeStubStack(dir);
		stack.setPointer({
			repo: "acme/widget",
			currentGeneration: 0,
			headSha: fixture.shas.seed as string,
		});
		const receiver = startPingReceiver({ dir, secret: "tracer-secret", port: 0 });
		try {
			const env = mergeEnvelope(fixture.shas.merge as string, {
				nonce: `tracer-${Math.random().toString(36).slice(2)}`,
			});
			const response = await fetch(`http://127.0.0.1:${receiver.port}/kb/ping`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[KB_PING_SIGNATURE_HEADER]: kbPingSignatureHeader("tracer-secret", env),
					[KB_PING_TIMESTAMP_HEADER]: String(env.ts),
					[KB_PING_NONCE_HEADER]: env.nonce,
				},
				body: JSON.stringify(env),
			});
			expect(response.status).toBe(200);
			expect(((await response.json()) as { status: unknown }).status).toBe("queued");
			// Kick file written by the production notifyDaemon path:
			expect(existsSync(join(dir, ".daemon.notify"))).toBe(true);
			const outcome = await drainPings(dir, stack, {
				log: () => undefined,
				repoRootFor: () => join(dir, ".kb-pings", "mirrors", "acme--widget"),
				repoUrlFor: () => fixture.root,
			});
			expect(outcome.status).toBe("drained");
			expect(stack.readGenerationPointer(dir)?.headSha).toBe(fixture.shas.merge);
			expect(stack.applies.length).toBe(1);
		} finally {
			receiver.stop();
		}
	});
	test("enqueue → drain → stub applyGeneration → pointer advanced to the merge SHA", async () => {
		const dir = freshKbDir();
		const stack = makeStubStack(dir);
		// Gen 0 at the seed commit.
		stack.setPointer({
			repo: "acme/widget",
			currentGeneration: 0,
			headSha: fixture.shas.seed as string,
		});
		const queued = enqueuePing(
			dir,
			mergeEnvelope(fixture.shas.merge as string),
			"2026-12-08T00:00:00.000Z",
		);
		expect(queued.status).toBe("accepted");

		const mirror = join(dir, ".kb-pings", "mirrors", "acme--widget");
		const outcome = await drainPings(dir, stack, {
			log: () => undefined,
			repoRootFor: () => mirror,
			repoUrlFor: () => fixture.root,
		});
		expect(outcome.status).toBe("drained");
		// Mirror was cloned + checked out at the merge SHA (git side real).
		expect(git(mirror, "rev-parse", "HEAD")).toBe(fixture.shas.merge);
		// Pointer advanced to merge SHA; provenance names it (SC1 offline).
		expect(stack.readGenerationPointer(dir)?.headSha).toBe(fixture.shas.merge);
		expect(stack.readGenerationPointer(dir)?.currentGeneration).toBe(1);
		// The apply saw exactly the seed→merge changed set derived from git
		// (ping carried null paths).
		const gen = stack.generations[0] as StubGen;
		expect(gen.baseSha).toBe(fixture.shas.seed);
		expect(gen.headSha).toBe(fixture.shas.merge);
		expect(gen.changedSet.map((entry) => `${entry.status}:${entry.path}`).sort()).toEqual([
			"A:e.md",
			"D:b.md",
			"M:a.md",
			"R:d.md",
		]);
		// Ledger records the apply with PR/run provenance (§4 join).
		const record = loadQueue(dir).find("acme/widget", fixture.shas.merge as string);
		expect(record?.status).toBe("applied");
		expect(record?.acceptedGeneration).toBe(1);
		expect(record?.pr?.number).toBe(11);
		expect(record?.manifest?.dbSha256).toBe(gen.dbSha256);
		expect(loadQueue(dir).lastApplied("acme/widget")?.lastAppliedSha).toBe(fixture.shas.merge);
	});

	test("replay after success is a verifiable no-op: re-enqueue refuses, drain emits nothing (SC2)", async () => {
		const dir = freshKbDir();
		const stack = makeStubStack(dir);
		stack.setPointer({
			repo: "acme/widget",
			currentGeneration: 0,
			headSha: fixture.shas.seed as string,
		});
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t0");
		const mirror = join(dir, ".kb-pings", "mirrors", "acme--widget");
		const deps = {
			log: () => undefined,
			repoRootFor: () => mirror,
			repoUrlFor: () => fixture.root,
		};
		await drainPings(dir, stack, deps);
		const pointerBefore = readFileSync(join(dir, "generations", "pointer.json"));
		const ledgerBefore = readFileSync(pingQueuePaths(dir).queueFile);
		// Receiver-side replay: queue dedupe (no bytes) - asserted in receiver test.
		// Consumer-side replay: even a forced re-enqueue of the applied key is
		// refused by the ledger; nothing to drain.
		const replay = enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t1");
		expect(replay.status).toBe("duplicate");
		const second = await drainPings(dir, stack, deps);
		expect(second.status).toBe("empty");
		expect(readFileSync(join(dir, "generations", "pointer.json")).equals(pointerBefore)).toBe(true);
		expect(readFileSync(pingQueuePaths(dir).queueFile).equals(ledgerBefore)).toBe(true);
		expect(stack.applies.length).toBe(1);
	});

	test("coalescing: N queued merges → ONE apply onto the newest, intermediates coalesced (SC3)", async () => {
		const dir = freshKbDir();
		const stack = makeStubStack(dir);
		stack.setPointer({
			repo: "acme/widget",
			currentGeneration: 0,
			headSha: fixture.shas.seed as string,
		});
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t1");
		enqueuePing(dir, mergeEnvelope(fixture.shas.later as string), "t2");
		const mirror = join(dir, ".kb-pings", "mirrors", "acme--widget");
		const outcome = await drainPings(dir, stack, {
			log: () => undefined,
			repoRootFor: () => mirror,
			repoUrlFor: () => fixture.root,
		});
		expect(outcome.status).toBe("drained");
		expect(stack.applies.length).toBe(1);
		expect(stack.applies[0]?.headSha).toBe(fixture.shas.later);
		expect(stack.applies[0]?.baseSha).toBe(fixture.shas.seed);
		expect(stack.readGenerationPointer(dir)?.headSha).toBe(fixture.shas.later);
		const queue = loadQueue(dir);
		expect(queue.find("acme/widget", fixture.shas.merge as string)?.status).toBe("coalesced");
		expect(queue.find("acme/widget", fixture.shas.later as string)?.status).toBe("applied");
	});

	test("changedSet cross-check: matching ping paths are trusted; a lying list falls back to git-derive (§3.3)", async () => {
		const dir = freshKbDir();
		const stack = makeStubStack(dir);
		stack.setPointer({
			repo: "acme/widget",
			currentGeneration: 0,
			headSha: fixture.shas.seed as string,
		});
		// A ping that lies about changed paths (extra file) must not poison the set.
		enqueuePing(
			dir,
			mergeEnvelope(fixture.shas.merge as string, {
				changedPaths: [
					{ path: "a.md", status: "M" },
					{ path: "not-real.md", status: "A" },
				],
			}),
			"t0",
		);
		await drainPings(dir, stack, {
			log: () => undefined,
			repoRootFor: () => join(dir, ".kb-pings", "mirrors", "acme--widget"),
			repoUrlFor: () => fixture.root,
		});
		// applyGeneration got NO explicit changedSet (fell back to git derivation).
		expect(stack.applies[0]?.changedSet).toBeUndefined();
		expect((stack.generations[0] as StubGen).changedSet.map((entry) => entry.path).sort()).toEqual([
			"a.md",
			"b.md",
			"d.md",
			"e.md",
		]);
	});
});

describe("failure semantics (§5, offline equivalents)", () => {
	test("failed apply leaves last-known generation + pointer byte-identical, writes incident with the diff, record stays queued for retry", async () => {
		const dir = freshKbDir();
		const stack = makeStubStack(dir, { failAlways: true });
		stack.setPointer({
			repo: "acme/widget",
			currentGeneration: 7,
			headSha: fixture.shas.seed as string,
		});
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t0");
		const pointerBefore = readFileSync(join(dir, "generations", "pointer.json"));
		const logs: { event: string; repo: string; error: string }[] = [];
		const deps = {
			log: (event: { event: string; repo: string; error: string }) => logs.push(event),
			env: {},
			repoRootFor: () => join(dir, ".kb-pings", "mirrors", "acme--widget"),
			repoUrlFor: () => fixture.root,
		};
		const outcome = await drainPings(dir, stack, deps);
		expect(outcome.status).toBe("drained");
		// Pointer untouched - the serving generation is the old one.
		expect(readFileSync(join(dir, "generations", "pointer.json")).equals(pointerBefore)).toBe(true);
		expect(stack.readGenerationPointer(dir)?.currentGeneration).toBe(7);
		// Record stays queued (retry next tick), not failed-terminal.
		expect(loadQueue(dir).find("acme/widget", fixture.shas.merge as string)?.status).toBe("queued");
		expect(logs.some((event) => event.event === "ping-apply-fail")).toBe(true);
		// Incident JSON with the reconcile diff (last-good vs pinged HEAD).
		const incidentFile = join(
			pingQueuePaths(dir).incidentsDir,
			`acme__widget-${(fixture.shas.merge as string).slice(0, 7)}.json`,
		);
		expect(existsSync(incidentFile)).toBe(true);
		const incident = JSON.parse(readFileSync(incidentFile, "utf8")) as {
			stage: string;
			baseSha: string;
			headSha: string;
			lastGoodGeneration: number;
			changedFiles: { path: string; status: string }[];
			error: string;
			consecutiveFailures: number;
		};
		expect(incident.stage).toBe("apply-generation");
		expect(incident.baseSha).toBe(fixture.shas.seed);
		expect(incident.headSha).toBe(fixture.shas.merge);
		expect(incident.lastGoodGeneration).toBe(7);
		expect(incident.error).toBe("stub apply boom");
		expect(incident.changedFiles.map((entry) => entry.path).sort()).toEqual([
			"a.md",
			"b.md",
			"d.md",
			"e.md",
		]);
		// Second consecutive failure raises the counter (alert path is T5/ping-alert
		// tested separately; here we pin the counter file the alert reads).
		const outcome2 = await drainPings(dir, stack, deps);
		expect(outcome2.status).toBe("drained");
		const counters = JSON.parse(
			readFileSync(join(pingQueuePaths(dir).pingDir, "failures.json"), "utf8"),
		) as {
			"acme/widget": { count: number };
		};
		expect(counters["acme/widget"].count).toBe(2);
	});

	test("stale ping (merge SHA already an ancestor of the pointer head) marks stale, no apply", async () => {
		const dir = freshKbDir();
		const stack = makeStubStack(dir);
		// Pointer is at the LATER commit; a ping for the earlier merge is behind.
		stack.setPointer({
			repo: "acme/widget",
			currentGeneration: 5,
			headSha: fixture.shas.later as string,
		});
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t0");
		const mirror = join(dir, ".kb-pings", "mirrors", "acme--widget");
		const outcome = await drainPings(dir, stack, {
			log: () => undefined,
			repoRootFor: () => mirror,
			repoUrlFor: () => fixture.root,
		});
		expect(stack.applies.length).toBe(0);
		expect(loadQueue(dir).find("acme/widget", fixture.shas.merge as string)?.status).toBe("stale");
		expect(outcome.status).toBe("drained");
		expect(stack.readGenerationPointer(dir)?.headSha).toBe(fixture.shas.later);
	});

	test("no generation pointer yet → skipped, never bootstrapped (SC3: pings never trigger first full build)", async () => {
		const dir = freshKbDir();
		const stack = makeStubStack(dir);
		stack.setPointer(null);
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t0");
		const outcome = await drainPings(dir, stack, {
			log: () => undefined,
			repoRootFor: () => join(dir, ".kb-pings", "mirrors", "acme--widget"),
			repoUrlFor: () => fixture.root,
		});
		expect(outcome.status).toBe("drained");
		expect(outcome.status === "drained" && outcome.skipped).toEqual(["acme/widget"]);
		expect(stack.applies.length).toBe(0);
		expect(loadQueue(dir).find("acme/widget", fixture.shas.merge as string)?.status).toBe("queued");
	});

	test("live pointer naming another repo: lastApplied fallback does not bypass it, no mirror clone (F-2/F-6)", async () => {
		const dir = freshKbDir();
		const stack = makeStubStack(dir);
		stack.setPointer({
			repo: "acme/other",
			currentGeneration: 3,
			headSha: fixture.shas.seed as string,
		});
		recordLastApplied(dir, {
			repo: "acme/widget",
			lastAppliedSha: fixture.shas.seed as string,
			generation: 0,
			appliedAt: "2026-12-08T00:00:00.000Z",
			result: "applied",
		});
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t0");
		const mirror = join(dir, ".kb-pings", "mirrors", "acme--widget");
		const outcome = await drainPings(dir, stack, {
			log: () => undefined,
			repoRootFor: () => mirror,
			repoUrlFor: () => fixture.root,
		});
		expect(outcome.status === "drained" && outcome.skipped).toEqual(["acme/widget"]);
		expect(stack.applies.length).toBe(0);
		expect(stack.readGenerationPointer(dir)?.repo).toBe("acme/other");
		expect(loadQueue(dir).find("acme/widget", fixture.shas.merge as string)?.status).toBe("queued");
		expect(existsSync(mirror)).toBe(false);
	});

	test("lazy EmbedConfigError from apply is an unwired skip: queued, no incident/counter/fail log (F-5)", async () => {
		const dir = freshKbDir();
		const baseStack = makeStubStack(dir);
		baseStack.setPointer({
			repo: "acme/widget",
			currentGeneration: 0,
			headSha: fixture.shas.seed as string,
		});
		const stack: PingGenerationStack = {
			readGenerationPointer: (target) => baseStack.readGenerationPointer(target),
			async applyGeneration() {
				const error = new Error("embed endpoint misconfigured") as Error & { name: string };
				error.name = "EmbedConfigError";
				throw error;
			},
		};
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t0");
		const logs: { event: string; repo: string; error: string }[] = [];
		const outcome = await drainPings(dir, stack, {
			log: (event) => logs.push(event),
			repoRootFor: () => join(dir, ".kb-pings", "mirrors", "acme--widget"),
			repoUrlFor: () => fixture.root,
		});
		expect(outcome.status === "drained" && outcome.skipped).toEqual(["acme/widget"]);
		expect(loadQueue(dir).find("acme/widget", fixture.shas.merge as string)?.status).toBe("queued");
		expect(existsSync(pingQueuePaths(dir).incidentsDir)).toBe(false);
		expect(logs.map((event) => event.event)).toEqual(["ping-unwired"]);
	});

	test("wrong-base recovery: diverged pointer re-chains onto the live pointer next tick, never forces", async () => {
		const dir = freshKbDir();
		const baseStack = makeStubStack(dir);
		baseStack.setPointer({
			repo: "acme/widget",
			currentGeneration: 0,
			headSha: fixture.shas.seed as string,
		});
		enqueuePing(dir, mergeEnvelope(fixture.shas.later as string), "t0");
		// Simulate a lost ping raced by a manual `gen apply` MID-APPLY: the first
		// apply sees the chain diverged (pointer moved to `merge`), throws
		// WrongBaseError; the next drain must chain merge→later off the LIVE pointer.
		let tripped = false;
		const stack: PingGenerationStack = {
			readGenerationPointer: (target) => baseStack.readGenerationPointer(target),
			async applyGeneration(target, opts) {
				if (!tripped) {
					tripped = true;
					baseStack.setPointer({
						repo: "acme/widget",
						currentGeneration: 1,
						headSha: fixture.shas.merge as string,
					});
					const error = new Error("chain diverged") as Error & { name: string };
					error.name = "WrongBaseError";
					throw error;
				}
				return baseStack.applyGeneration(target, opts);
			},
		};
		const deps = {
			log: () => undefined,
			repoRootFor: () => join(dir, ".kb-pings", "mirrors", "acme--widget"),
			repoUrlFor: () => fixture.root,
		};
		const first = await drainPings(dir, stack, deps);
		expect(first.status).toBe("drained");
		// WrongBase is NOT an apply failure: record stays queued, no incident.
		expect(loadQueue(dir).find("acme/widget", fixture.shas.later as string)?.status).toBe("queued");
		expect(existsSync(pingQueuePaths(dir).incidentsDir)).toBe(false);
		const second = await drainPings(dir, stack, deps);
		expect(second.status).toBe("drained");
		// Single chained apply off the live pointer covers the missed commits.
		expect(baseStack.applies.length).toBe(1);
		expect(baseStack.applies[0]?.baseSha).toBe(fixture.shas.merge);
		expect(baseStack.applies[0]?.headSha).toBe(fixture.shas.later);
		expect(baseStack.readGenerationPointer(dir)?.headSha).toBe(fixture.shas.later);
		expect(loadQueue(dir).find("acme/widget", fixture.shas.later as string)?.status).toBe(
			"applied",
		);
	});
});

describe("without a live pointer", () => {
	test("a remembered lastApplied SHA does not mark a ping applied", async () => {
		const dir = freshKbDir();
		recordLastApplied(dir, {
			repo: "acme/widget",
			lastAppliedSha: fixture.shas.merge as string,
			generation: 3,
			appliedAt: "2026-12-08T00:00:00.000Z",
			result: "applied",
		});
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t0");
		await drainPings(dir, makeStubStack(dir), { log: () => undefined });
		expect(loadQueue(dir).find("acme/widget", fixture.shas.merge as string)?.status).toBe("queued");
	});
});

describe("manifest clone URLs", () => {
	test("a local path or file: URL is never cloned", async () => {
		for (const url of [fixture.root, `file://${fixture.root}`]) {
			const dir = freshKbDir();
			const stack = makeStubStack(dir);
			stack.setPointer({
				repo: "acme/widget",
				currentGeneration: 0,
				headSha: fixture.shas.seed as string,
			});
			const manifestPath = join(dir, "repos.json");
			writeFileSync(manifestPath, JSON.stringify({ repos: [{ repo: "acme/widget", url }] }));
			enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t0");
			await drainPings(dir, stack, { log: () => undefined, manifestPath });
			expect(stack.applies.length).toBe(0);
			expect(existsSync(join(pingQueuePaths(dir).pingDir, "mirrors"))).toBe(false);
		}
	});
});

describe("mirror failures", () => {
	test("a clone that keeps failing is counted and writes an incident", async () => {
		const dir = freshKbDir();
		const stack = makeStubStack(dir);
		stack.setPointer({
			repo: "acme/widget",
			currentGeneration: 0,
			headSha: fixture.shas.seed as string,
		});
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge as string), "t0");
		const deps = {
			log: () => undefined,
			env: {},
			repoUrlFor: () => join(dir, "no-such-repo"),
		};
		await drainPings(dir, stack, deps);
		await drainPings(dir, stack, deps);
		const { pingDir, incidentsDir } = pingQueuePaths(dir);
		const counters = JSON.parse(readFileSync(join(pingDir, "failures.json"), "utf8"));
		expect(counters["acme/widget"].count).toBe(2);
		expect(readdirSync(incidentsDir)).toHaveLength(1);
		expect(loadQueue(dir).find("acme/widget", fixture.shas.merge as string)?.status).toBe("queued");
	});
});

describe("defaultGitRunner transports", () => {
	test("an ext:: clone URL runs no command even when git config allows it", () => {
		const dir = mkdtempSync(join(tmpdir(), "kb-ping-ext-"));
		const marker = join(dir, "ran");
		const overrides: Record<string, string> = {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "protocol.ext.allow",
			GIT_CONFIG_VALUE_0: "always",
		};
		const saved = Object.keys(overrides).map((key) => [key, process.env[key]] as const);
		Object.assign(process.env, overrides);
		try {
			expect(() =>
				defaultGitRunner.run(dir, ["clone", "--", `ext::touch ${marker}`, join(dir, "out")]),
			).toThrow("not allowed");
		} finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
		expect(existsSync(marker)).toBe(false);
	});
});

describe("drainPingsIfWired with the real generation stack", () => {
	const embed: EmbedClient = {
		config: { url: "http://mini:5265", model: "mini-1" },
		embedBatch: async (texts: string[]) => ({
			vectors: texts.map((_, i) => [i + 0.5, i + 1.5, i + 2.5, i + 3.5]),
			model: "mini-1",
			attempts: 1,
		}),
	};

	test("publishes the pinged merge SHA from the manifest clone URL; other repos stay queued", async () => {
		const dir = freshKbDir();
		const checkout = join(mkdtempSync(join(tmpdir(), "kb-ping-boot-")), "checkout");
		git(workspace, "clone", "-q", fixture.root, checkout);
		git(checkout, "checkout", "-q", "--detach", fixture.shas.seed);
		await bootstrapGenerations(dir, checkout, { embed, repo: "acme/widget" });
		const manifestPath = join(dir, "repos.json");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				repos: [
					{ repo: "acme/widget", url: "https://kb.invalid/widget.git" },
					{ repo: "acme/other", url: "https://kb.invalid/widget.git" },
				],
			}),
		);
		// The manifest only takes remote URLs; git itself redirects this one to the fixture.
		const redirect: Record<string, string> = {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: `url.${fixture.root}.insteadOf`,
			GIT_CONFIG_VALUE_0: "https://kb.invalid/widget.git",
		};
		const saved = Object.keys(redirect).map((key) => [key, process.env[key]] as const);
		Object.assign(process.env, redirect);
		enqueuePing(dir, mergeEnvelope(fixture.shas.merge), "t0");
		enqueuePing(dir, mergeEnvelope(fixture.shas.later, { repo: "acme/other" }), "t1");

		const logs: unknown[] = [];
		const outcome = await drainPingsIfWired(dir, {
			log: (event) => logs.push(event),
			manifestPath,
			embed,
		}).finally(() => {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		});

		// The tiny fixture trips the oversize escalation (an incident), never a failure.
		expect(logs).not.toContainEqual(expect.objectContaining({ event: "ping-apply-fail" }));
		expect(outcome).toEqual({
			status: "drained",
			applied: [{ repo: "acme/widget", mergeSha: fixture.shas.merge, generation: 1 }],
			skipped: ["acme/other"],
		});
		expect(readGenerationPointer(dir)?.headSha).toBe(fixture.shas.merge);
	});
});
