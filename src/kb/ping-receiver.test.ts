// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Phase 191 KB-42-01 receiver auth/dedupe matrix (DESIGN.md §6 row 2): every
 * rejection code is exercised through a real `Bun.serve` on an ephemeral
 * 127.0.0.1 port (port 0), and the duplicate path must leave the ledger bytes
 * untouched - the replay is a verifiable no-op (SC2).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	KB_PING_MAX_BODY_BYTES,
	KB_PING_NONCE_HEADER,
	KB_PING_SIGNATURE_HEADER,
	KB_PING_TIMESTAMP_HEADER,
	kbPingSignatureHeader,
	type PingEnvelope,
} from "./ping-envelope.ts";
import { startPingReceiver, type PingReceiverHandle } from "./ping-receiver.ts";
import { loadQueue, pingQueuePaths } from "./ping-queue.ts";

const SECRET = "receiver-test-secret";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const NOW_SEC = Math.floor(Date.now() / 1000);

function freshDir(): string {
	return mkdtempSync(join(tmpdir(), "kb-ping-recv-"));
}

function envelope(overrides: Partial<PingEnvelope> = {}): PingEnvelope {
	return {
		repo: "acme/widget",
		mergeSha: SHA_A,
		baseSha: SHA_B,
		changedPaths: [{ path: "src/a.ts", status: "A" }],
		pr: null,
		runId: "run-1",
		ts: NOW_SEC,
		nonce: `nonce-${Math.random().toString(36).slice(2)}`,
		...overrides,
	};
}

async function withReceiver(
	options: Partial<Parameters<typeof startPingReceiver>[0]> = {},
): Promise<{
	base: string;
	dir: string;
	kicks: string[];
	stop: () => void;
	post: (
		env: PingEnvelope,
		overrides?: {
			signature?: string | null;
			ts?: number | null;
			nonce?: string | null;
			rawBody?: string;
		},
	) => Promise<Response>;
}> {
	const dir = freshDir();
	const kicks: string[] = [];
	const handle: PingReceiverHandle = startPingReceiver({
		dir,
		secret: SECRET,
		port: 0,
		kick: (kicked) => kicks.push(kicked),
		...options,
	});
	const base = `http://127.0.0.1:${handle.port}`;
	const post = async (
		env: PingEnvelope,
		overrides: {
			signature?: string | null;
			ts?: number | null;
			nonce?: string | null;
			rawBody?: string;
		} = {},
	): Promise<Response> => {
		const body = overrides.rawBody ?? JSON.stringify(env);
		const signature =
			overrides.signature === undefined ? kbPingSignatureHeader(SECRET, env) : overrides.signature;
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (signature !== null) headers[KB_PING_SIGNATURE_HEADER] = signature;
		const stamp = overrides.ts === undefined ? env.ts : overrides.ts;
		if (stamp !== null) headers[KB_PING_TIMESTAMP_HEADER] = String(stamp);
		const nonce = overrides.nonce === undefined ? env.nonce : overrides.nonce;
		if (nonce !== null) headers[KB_PING_NONCE_HEADER] = nonce;
		return fetch(`${base}/kb/ping`, { method: "POST", headers, body });
	};
	return { base, dir, kicks, stop: () => handle.stop(), post };
}

describe("ping receiver on 127.0.0.1 (port 0)", () => {
	test("200 queued + enqueue + daemon kick on a valid signed ping", async () => {
		const { dir, kicks, stop, post } = await withReceiver();
		try {
			const response = await post(envelope());
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ status: "queued" });
			expect(kicks).toEqual([dir]);
			const queue = loadQueue(dir);
			const record = queue.find("acme/widget", SHA_A);
			expect(record?.status).toBe("queued");
			expect(record?.runId).toBe("run-1");
		} finally {
			stop();
		}
	});

	test("production kick writes the daemon notify file (wiring to daemon.ts:notifyDaemon)", async () => {
		const dir = freshDir();
		const handle = startPingReceiver({ dir, secret: SECRET, port: 0 });
		try {
			const before = join(dir, ".daemon.notify");
			expect(existsSync(before)).toBe(false);
			const env = envelope();
			const response = await fetch(`http://127.0.0.1:${handle.port}/kb/ping`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[KB_PING_SIGNATURE_HEADER]: kbPingSignatureHeader(SECRET, env),
					[KB_PING_TIMESTAMP_HEADER]: String(NOW_SEC),
					[KB_PING_NONCE_HEADER]: env.nonce,
				},
				body: JSON.stringify(env),
			});
			expect(response.status).toBe(200);
			expect(existsSync(before)).toBe(true);
			expect(readFileSync(before, "utf8")).toContain("notifiedAt=");
		} finally {
			handle.stop();
		}
	});

	test("401 bad HMAC (wrong secret, tampered body, missing header)", async () => {
		const { dir, kicks, stop, post } = await withReceiver();
		try {
			const forged = kbPingSignatureHeader("attacker-secret", envelope());
			const tampered = await post(envelope(), { signature: forged });
			expect(tampered.status).toBe(401);
			expect(((await tampered.json()) as { error: unknown }).error).toBe("bad-signature");
			const missing = await post(envelope(), { signature: null });
			expect(missing.status).toBe(401);
			expect(kicks).toEqual([]);
			expect(loadQueue(dir).all()).toEqual([]);
		} finally {
			stop();
		}
	});

	test("previous secret accepted for one rotation window", async () => {
		const dir = freshDir();
		const handle = startPingReceiver({
			dir,
			secret: "brand-new-secret",
			previousSecret: SECRET,
			port: 0,
			kick: () => undefined,
		});
		try {
			const env = envelope();
			const response = await fetch(`http://127.0.0.1:${handle.port}/kb/ping`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[KB_PING_SIGNATURE_HEADER]: kbPingSignatureHeader(SECRET, env),
					[KB_PING_TIMESTAMP_HEADER]: String(NOW_SEC),
					[KB_PING_NONCE_HEADER]: env.nonce,
				},
				body: JSON.stringify(env),
			});
			expect(response.status).toBe(200);
		} finally {
			handle.stop();
		}
	});

	test("408 skewed timestamp", async () => {
		const { stop, post } = await withReceiver();
		try {
			const skewed = envelope({ ts: NOW_SEC - 301 });
			const response = await post(skewed);
			expect(response.status).toBe(408);
			expect(((await response.json()) as { error: unknown }).error).toBe("ts-skew");
		} finally {
			stop();
		}
	});

	test("409 exact nonce replay within the window", async () => {
		const { dir, stop, post } = await withReceiver();
		try {
			const env = envelope({ nonce: "replay-nonce" });
			expect((await post(env)).status).toBe(200);
			// Exact resend (same repo|nonce): the ledger rejects it 409 - this check
			// runs before the queue dedupe, so a byte-identical POST is always a
			// named reject; the `duplicate` no-op path covers fresh-nonce re-runs.
			const replay = await post(env);
			expect(replay.status).toBe(409);
			expect(((await replay.json()) as { error: unknown }).error).toBe("nonce-replay");
			const reused = envelope({ mergeSha: "c".repeat(40), nonce: "replay-nonce" });
			const conflict = await post(reused);
			expect(conflict.status).toBe(409);
			expect(((await conflict.json()) as { error: unknown }).error).toBe("nonce-replay");
			expect(loadQueue(dir).find("acme/widget", "c".repeat(40))).toBeUndefined();
		} finally {
			stop();
		}
	});

	test("same repo+mergeSha with a fresh nonce is `duplicate`; queue + nonce files byte-identical (KB-42-01 / SC2)", async () => {
		const { dir, kicks, stop, post } = await withReceiver();
		try {
			const env = envelope();
			expect((await post(env)).status).toBe(200);
			const queueBytes = readFileSync(pingQueuePaths(dir).queueFile);
			const nonceBytes = readFileSync(pingQueuePaths(dir).noncesFile);
			const kicksBefore = kicks.length;
			// A workflow re-run produces a new nonce (and a new runId) for the same
			// merge SHA - the queue dedupe is the real, durable no-op.
			const response = await post(envelope({ nonce: "fresh-nonce-2", runId: "run-2" }));
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ status: "duplicate" });
			expect(readFileSync(pingQueuePaths(dir).queueFile).equals(queueBytes)).toBe(true);
			expect(queueBytes.toString("utf8").trim().split("\n").length).toBe(1);
			expect(readFileSync(pingQueuePaths(dir).noncesFile).equals(nonceBytes)).toBe(true);
			expect(kicks.length).toBe(kicksBefore);
		} finally {
			stop();
		}
	});

	test("oversized body rejected 413 before parsing", async () => {
		const { stop, post } = await withReceiver();
		try {
			const fat = "y".repeat(KB_PING_MAX_BODY_BYTES + 1024);
			const response = await post(envelope(), {
				rawBody: `{"repo":"acme/widget","filler":"${fat}"}`,
			});
			expect(response.status).toBe(413);
			expect(((await response.json()) as { error: unknown }).error).toBe("body-too-large");
		} finally {
			stop();
		}
	});

	test("400 malformed JSON / bad shape; 404 off-route", async () => {
		const { base, stop, post } = await withReceiver();
		try {
			const broken = await post(envelope(), { rawBody: "not json{" });
			expect(broken.status).toBe(400);
			expect(((await broken.json()) as { error: unknown }).error).toBe("malformed");
			const badShape = await fetch(`${base}/kb/ping`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[KB_PING_SIGNATURE_HEADER]: "sha256=" + "0".repeat(64),
				},
				body: JSON.stringify({ repo: "no-slash", mergeSha: "zz" }),
			});
			expect(badShape.status).toBe(400);
			const offRoute = await fetch(`${base}/kb/other`, { method: "POST", body: "{}" });
			expect(offRoute.status).toBe(404);
			const getHealth = await fetch(`${base}/kb/ping/health`);
			expect(getHealth.status).toBe(200);
			expect(((await getHealth.json()) as { ok: unknown }).ok).toBe(true);
		} finally {
			stop();
		}
	});
});

/** A POST whose body sends `bytes` bytes and then stalls. */
function stalledPost(url: string, bytes = 1, signal?: AbortSignal): Promise<Response> {
	return fetch(url, {
		method: "POST",
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(bytes));
			},
		}),
		duplex: "half",
		signal,
	} as RequestInit);
}

test("stalled bodies past the shared byte budget are dropped before their deadline", async () => {
	const receiver = startPingReceiver({
		dir: freshDir(),
		secret: SECRET,
		port: 0,
		bodyTimeoutMs: 60_000,
	});
	const url = `http://127.0.0.1:${receiver.port}/kb/ping`;
	try {
		const stalled = Array.from({ length: 40 }, () => stalledPost(url, KB_PING_MAX_BODY_BYTES - 1));
		expect((await Promise.race(stalled)).status).toBe(408);
		for (const request of stalled) request.catch(() => undefined);
	} finally {
		receiver.stop();
	}
});

test("a sender that goes away mid-body is logged as a reject", async () => {
	const rejected = Promise.withResolvers<string>();
	const receiver = startPingReceiver({
		dir: freshDir(),
		secret: SECRET,
		port: 0,
		log: (event) => rejected.resolve(event.code),
	});
	const sender = new AbortController();
	try {
		const url = `http://127.0.0.1:${receiver.port}/kb/ping`;
		const request = stalledPost(url, 1, sender.signal).catch(() => undefined);
		// A second round trip lets the server take up the first request before it is dropped.
		await fetch(`${url}/health`);
		sender.abort();
		await request;
		expect(await rejected.promise).toBe("body-aborted");
	} finally {
		receiver.stop();
	}
});

test("stalled senders cannot lock a signed ping out", async () => {
	const receiver = startPingReceiver({
		dir: freshDir(),
		secret: SECRET,
		port: 0,
		kick: () => undefined,
		bodyTimeoutMs: 60_000,
	});
	const url = `http://127.0.0.1:${receiver.port}/kb/ping`;
	try {
		const stalled = Array.from({ length: 32 }, () => stalledPost(url));
		const ping = envelope();
		const signed = await fetch(url, {
			method: "POST",
			headers: {
				[KB_PING_SIGNATURE_HEADER]: kbPingSignatureHeader(SECRET, ping),
				[KB_PING_TIMESTAMP_HEADER]: String(ping.ts),
				[KB_PING_NONCE_HEADER]: ping.nonce,
			},
			body: JSON.stringify(ping),
		});
		expect(signed.status).toBe(200);
		for (const request of stalled) request.catch(() => undefined);
	} finally {
		receiver.stop();
	}
});

test("a body that never finishes is given up on at the deadline", async () => {
	// A real, short deadline: the timer under test lives inside the server's request handling.
	const receiver = startPingReceiver({
		dir: freshDir(),
		secret: SECRET,
		port: 0,
		bodyTimeoutMs: 20,
	});
	try {
		const response = await stalledPost(`http://127.0.0.1:${receiver.port}/kb/ping`);
		expect(response.status).toBe(408);
		expect(await response.json()).toEqual({ error: "body-timeout" });
	} finally {
		receiver.stop();
	}
});

test("a chunked body over the cap is refused by the bounded reader before buffering", async () => {
	const events: unknown[] = [];
	const receiver = startPingReceiver({
		dir: mkdtempSync(join(tmpdir(), "kb-ping-huge-")),
		secret: "s",
		port: 0,
		log: (event) => events.push(event),
	});
	try {
		// A stream body carries no Content-Length: only the bounded-reader
		// (cancel-at-cap) path can refuse it, unlike a string body which
		// fetch sends with a declared length taken by the early reject.
		const chunk = new TextEncoder().encode("y".repeat(8192));
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let sent = 0; sent < KB_PING_MAX_BODY_BYTES + 8192; sent += chunk.byteLength)
					controller.enqueue(chunk);
				controller.close();
			},
		});
		const response = await fetch(`http://127.0.0.1:${receiver.port}/kb/ping`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: stream,
			// Node's fetch requires duplex for stream bodies; Bun accepts it.
			duplex: "half",
		} as RequestInit);
		expect(response.status).toBe(413);
		expect(((await response.json()) as { error: unknown }).error).toBe("body-too-large");
		expect(events).toEqual([{ event: "ping-reject", repo: "", code: "body-too-large" }]);
	} finally {
		receiver.stop();
	}
});
