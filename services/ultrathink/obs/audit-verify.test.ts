// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { afterEach, describe, expect, test } from "bun:test";
import * as nodeFs from "node:fs";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bulk, waitUntil } from "../../../src/test.helpers.ts";
import { makeTempDir } from "../test.helpers.ts";
import { type AuditFs, auditPath, createAuditLog, verifyAuditFile } from "./audit.ts";
import { chainIdentity, createAuditVerifier, verifyObserved } from "./audit-verify.ts";
import { type ScanReply, type WatchAlert, createAuditWatch } from "./audit-watch.ts";

/** Nothing here is about durability, so a record never waits for a real fsync. */
const NO_FSYNC: AuditFs = { ...nodeFs, fsyncSync: () => undefined };

const START = 1_700_000_000_000;
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	return makeTempDir("ultrathink-audit-verify-", dirs);
}

/** Each record advances the clock one second. */
function clock(): () => number {
	let t = START;
	return () => {
		t += 1000;
		return t;
	};
}

describe("observed scans", () => {
	test("bytes appended after the observed size are not part of the verdict", () => {
		const path = auditPath(tempDir());
		const log = createAuditLog({ path, now: clock() });
		log.record("login_ok", { n: 1 });
		log.record("login_ok", { n: 2 });
		const observed = statSync(path);
		const identity = chainIdentity(path);
		const head = log.head();
		log.record("login_ok", { n: 3 });
		log.record("login_ok", { n: 4 });

		expect(
			verifyObserved({ path, activeBytes: observed.size, activeIno: observed.ino, identity }),
		).toEqual({ ok: true, records: 2, lastHash: head.hash });
		expect(verifyAuditFile(path).ok).toBe(true);
	});

	test("an active file that was replaced after the observation is raced, not judged", () => {
		const path = auditPath(tempDir());
		const log = createAuditLog({ path, now: clock() });
		log.record("login_ok", { n: 1 });
		const observed = statSync(path);
		const identity = chainIdentity(path);

		expect(
			verifyObserved({ path, activeBytes: observed.size, activeIno: observed.ino + 1, identity }),
		).toBe("raced");
	});

	test("the worker verifier judges a tampered chain as broken, and answers raced once closed", async () => {
		const path = auditPath(tempDir());
		const log = createAuditLog({ path, now: clock() });
		log.record("login_ok", { n: 1 });
		log.record("login_ok", { n: 2 });
		const observed = statSync(path);
		const request = {
			path,
			activeBytes: observed.size,
			activeIno: observed.ino,
			identity: chainIdentity(path),
		};
		const verifier = createAuditVerifier();

		expect(await verifier.verify(request)).toMatchObject({ ok: true, records: 2 });

		const lines = readFileSync(path, "utf8").split("\n");
		lines[0] = (lines[0] as string).replace('"n":1', '"n":7');
		writeFileSync(path, lines.join("\n"));
		expect(await verifier.verify(request)).toMatchObject({ ok: false, brokenAt: 1 });

		verifier.close();
		expect(await verifier.verify(request)).toBe("raced");
	}, 60_000);
});

describe("a prune between the observation and the worker", () => {
	const MIB = 1024 * 1024;

	test("is raced, not reported as a broken chain, when the sealed list changed before the worker read the chain", async () => {
		const dir = tempDir();
		const path = auditPath(dir);
		const log = createAuditLog({ path, now: clock(), segmentBytes: MIB, fs: NO_FSYNC });
		for (let i = 1; i <= 300; i += 1) log.record("login_ok", bulk(i));
		// The watch observes the active bytes and the chain together, then asks for a scan.
		const observed = statSync(path);
		const request = {
			path,
			activeBytes: observed.size,
			activeIno: observed.ino,
			identity: chainIdentity(path),
		};
		const verifier = createAuditVerifier();
		const pending = verifier.verify(request);
		// The prune lands before the worker runs. It deletes the sealed segments and writes its boundary past the observed bytes.
		expect(log.prune(Number.MAX_SAFE_INTEGER).segments).toBeGreaterThan(0);

		// Read with the observed byte limit, the pruned chain would look broken: the boundary is past that limit.
		expect(verifyAuditFile(path, { activeBytes: observed.size }).ok).toBe(false);
		expect(await pending).toBe("raced");
		verifier.close();
		log.close();
	}, 60_000);
});

describe("a worker that does not answer", () => {
	test("fails the scan at the deadline, and the next tick scans again on a fresh worker", async () => {
		const dir = tempDir();
		const path = auditPath(dir);
		const log = createAuditLog({ path, now: clock(), fs: NO_FSYNC });
		log.record("login_ok", { n: 1 });
		log.record("login_ok", { n: 2 });
		const head = log.head();
		// The worker ignores requests while this flag exists. Every worker is a new thread, so the flag is what persists between them.
		const hold = join(dir, "hold");
		writeFileSync(hold, "");
		// The worker appends a line here for every request it receives, before it looks at the flag.
		const received = join(dir, "received");
		writeFileSync(received, "");
		const script = join(dir, "verify.worker.ts");
		writeFileSync(
			script,
			`import { appendFileSync, existsSync } from "node:fs";
import { verifyObserved } from ${JSON.stringify(fileURLToPath(new URL("./audit-verify.ts", import.meta.url)))};
self.onmessage = (event) => {
	appendFileSync(${JSON.stringify(received)}, "request\\n");
	if (existsSync(${JSON.stringify(hold)})) return;
	self.postMessage(verifyObserved(event.data));
};
`,
		);
		// The deadline is armed on a fake timer: it fires when the test says so, never because a cold worker was slow.
		const timers: Array<{ readonly run: () => void; readonly ms: number }> = [];
		const cleared = new Set<object>();
		const verifier = createAuditVerifier({
			workerUrl: pathToFileURL(script),
			deadlineMs: 500,
			setTimer: (run, ms) => {
				const timer = { run, ms };
				timers.push(timer);
				return timer;
			},
			clearTimer: (handle) => {
				cleared.add(handle);
			},
		});
		const alerts: WatchAlert[] = [];
		let recovers = 0;
		const watch = createAuditWatch({
			intervalMs: 1000,
			// The acknowledged fingerprint is unknown here, so every tick sees a change and judges it.
			stat: () => {
				const stat = statSync(path);
				return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
			},
			acknowledged: () => ({ fingerprint: undefined, seq: head.seq, hash: head.hash }),
			scan: (observed) =>
				verifier.verify({
					path,
					activeBytes: observed.size,
					activeIno: observed.ino,
					identity: chainIdentity(path),
				}),
			onAlert: (alert) => alerts.push(alert),
			onRecover: () => {
				recovers += 1;
			},
		});

		const first = watch.tick();
		// The worker has the request and is holding it. Only now does the deadline pass.
		await waitUntil(() => readFileSync(received, "utf8") === "request\n", {
			name: "the held worker to receive the first request",
			timeoutMs: 90_000,
		});
		expect(timers.map((timer) => [timer.ms, cleared.has(timer)])).toEqual([[500, false]]);
		timers[0]?.run();
		await first;
		expect(alerts).toEqual([
			{
				kind: "verifier_unavailable",
				severity: "warn",
				reason: "verifier failed: timed out after 500 ms",
			},
		]);

		// The hold lifts. The next tick scans again on a fresh worker, and its verdict matches the acknowledged head.
		rmSync(hold);
		await watch.tick();
		expect(readFileSync(received, "utf8")).toBe("request\nrequest\n");
		expect(timers).toHaveLength(2);
		expect(cleared.has(timers[1] as object)).toBe(true);
		expect(alerts).toHaveLength(1);
		expect(recovers).toBe(1);
		verifier.close();
	}, 120_000);
});

describe("a dispatch that fails", () => {
	type FakeTimer = { readonly run: () => void; cleared: boolean };

	/** A stand-in worker that counts posts and terminations. `posted` resolves on the first post; the test delivers verdicts by hand. */
	function fakeWorker() {
		const state = { posts: 0, terminations: 0 };
		let markPosted: () => void = () => undefined;
		const posted = new Promise<void>((resolve) => {
			markPosted = resolve;
		});
		const fake = {
			onmessage: undefined as ((event: { data: ScanReply }) => void) | undefined,
			postMessage: (): void => {
				state.posts += 1;
				markPosted();
			},
			terminate: (): void => {
				state.terminations += 1;
			},
		};
		return { fake, state, posted };
	}

	test("a timer left by a failed dispatch does not terminate or reject the next request's worker", async () => {
		const later = fakeWorker();
		const timers: FakeTimer[] = [];
		let starts = 0;
		const verifier = createAuditVerifier({
			deadlineMs: 50,
			createWorker: () => {
				starts += 1;
				if (starts === 1) throw new Error("cannot start worker");
				return later.fake as unknown as Worker;
			},
			setTimer: (run) => {
				const timer: FakeTimer = { run, cleared: false };
				timers.push(timer);
				return timer;
			},
			clearTimer: (handle) => {
				(handle as FakeTimer).cleared = true;
			},
		});
		const request = { path: "unused", activeBytes: 0, activeIno: 0, identity: "" };
		await expect(verifier.verify(request)).rejects.toThrow("cannot start worker");

		const verdict: ScanReply = { ok: true, records: 2, lastHash: "a".repeat(64) };
		const second = verifier.verify(request);
		await later.posted;
		later.fake.onmessage?.({ data: verdict });
		await expect(second).resolves.toEqual(verdict);
		// Every deadline that was never cancelled fires now, as it would once its deadline passed. Only a stale one can.
		for (const timer of timers) {
			if (!timer.cleared) timer.run();
		}
		expect(later.state.terminations).toBe(0);
		verifier.close();
	});
});

describe("an audit file that cannot be stat'd", () => {
	test("a stat failure other than a missing file fails the scan with a reason, not a race", () => {
		const dir = tempDir();
		// A regular file in the directory's place makes every stat of the path fail with ENOTDIR, even for root.
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "");
		const path = join(blocker, "audit.jsonl");
		expect(() => chainIdentity(path)).toThrow("cannot stat the audit file");
		expect(verifyObserved({ path, activeBytes: 0, activeIno: 0, identity: "0\n" })).toMatchObject({
			ok: false,
			io: true,
			reason: expect.stringContaining("cannot stat the audit file"),
		});
	});

	test("a chain file that cannot be read is marked as I/O, a damaged one is not", () => {
		const dir = tempDir();
		expect(verifyAuditFile(dir)).toMatchObject({ ok: false, io: true });
		const path = join(dir, "audit.jsonl");
		writeFileSync(path, "not a record\n");
		const damaged = verifyAuditFile(path);
		expect(damaged.ok).toBe(false);
		expect(damaged).not.toHaveProperty("io");
	});

	test("a missing active file keeps the absent-file identity", () => {
		expect(chainIdentity(auditPath(tempDir()))).toBe("missing\n");
	});
});
