// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB merge-ping receiver (DESIGN.md §2): a loopback HTTP endpoint the adopted
 * repos' Actions workflows POST signed thin pings to. Runs beside the KB
 * daemon on the host (`bin/ultrathink-kb-ping`), never exposed directly -
 * ingress is a reverse proxy / tunnel terminating TLS (§8 HITL).
 *
 * Checks, in order, each with its own code so tests can name them:
 *   413 body over the thin cap · 400 malformed envelope · 401 HMAC mismatch
 *   (current or previous secret - one rotation window) · 408 |now − ts| over
 *   the freshness window · 409 nonce replay · 200 {"status":"duplicate"} when
 *   `repo + mergeSha` is already in the queue (the verifiable no-op, KB-42-01),
 *   otherwise 200 {"status":"queued"} + a `notifyDaemon` kick so the daemon
 *   drains the queue on its next tick.
 *
 * Every rejection emits `ping-reject` on the injected log sink (the daemon log
 * event shape, §5) with the code; secrets never appear in any output.
 *
 * Phase 191, KB-42-01.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { notifyDaemon } from "./daemon.ts";
import {
	KB_PING_MAX_BODY_BYTES,
	KB_PING_MAX_SKEW_SECONDS,
	KB_PING_NONCE_HEADER,
	KB_PING_SIGNATURE_HEADER,
	KB_PING_TIMESTAMP_HEADER,
	kbPingEnvelopeError,
	kbPingSignatureMatches,
	type PingEnvelope,
} from "./ping-envelope.ts";
import { enqueuePing, NonceLedger, pingHealth, pingQueuePaths } from "./ping-queue.ts";

/** Receiver rejection codes; each maps to exactly one HTTP status. */
type PingRejectCode =
	| "body-too-large"
	| "body-timeout"
	| "body-aborted"
	| "malformed"
	| "bad-signature"
	| "ts-skew"
	| "nonce-replay";

/** A whole body, or the reason it was not read. */
type PingBodyRead = { body: string } | { code: "body-too-large" | "body-timeout" | "body-aborted" };

/** One body being read: what it holds, and how to give up on it. */
interface PingBodySlot {
	held: number;
	abandon: AbortController;
}

/** Log sink matching the daemon's event contract (§5 `ping-reject`). */
type PingReceiverLog = (event: {
	event: "ping-reject";
	repo: string;
	code: PingRejectCode;
}) => void;

export interface PingReceiverOptions {
	/** KB dir (`ULTRATHINK_KB_DIR`): queue files live under `.kb-pings/`. */
	dir: string;
	/** Current HMAC secret (`ULTRATHINK_KB_PING_SECRET`). */
	secret: string | undefined | null;
	/** Previous secret kept for one rotation window (§1). */
	previousSecret?: string | undefined | null;
	/** 0 = ephemeral (tests); default `ULTRATHINK_KB_PING_PORT` ?? 5266. */
	port?: number;
	hostname?: string;
	now?: () => Date;
	log?: PingReceiverLog;
	/** Kick after enqueue; injectable for tests (production: `notifyDaemon`). */
	kick?: (dir: string) => void;
	/** Deadline for one request body; default 5 s. */
	bodyTimeoutMs?: number;
}

/** A running receiver; `stop()` is safe to call twice. */
export interface PingReceiverHandle {
	port: number;
	stop(): void;
}

/** The default host port from §2; env override wins. */
const KB_PING_DEFAULT_PORT = 5266;

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/**
 * One request's auth pipeline, factored out of `Bun.serve` so tests can drive
 * it without a socket. `rawBody` is the exact bytes received.
 */
function handlePingBody(
	opts: Pick<PingReceiverOptions, "dir" | "secret" | "previousSecret"> & {
		nonceLedger?: NonceLedger;
		now?: () => Date;
		log?: PingReceiverLog;
		kick?: (dir: string) => void;
	},
	headers: {
		signature: string | null | undefined;
		timestamp: string | null | undefined;
		nonce: string | null | undefined;
	},
	rawBody: string,
): Response {
	const dir = opts.dir;
	const now = opts.now ?? (() => new Date());
	const log = opts.log ?? (() => undefined);
	const nonceLedger = opts.nonceLedger ?? new NonceLedger(dir);
	const repoFor = (fallback: string): string => {
		try {
			const parsed = JSON.parse(rawBody) as { repo?: unknown };
			return typeof parsed?.repo === "string" ? parsed.repo : fallback;
		} catch {
			return fallback;
		}
	};
	const reject = (code: PingRejectCode, status: number, repo: string): Response => {
		log({ event: "ping-reject", repo, code });
		return json(status, { error: code });
	};

	if (Buffer.byteLength(rawBody, "utf8") > KB_PING_MAX_BODY_BYTES) {
		return reject("body-too-large", 413, "");
	}
	let envelope: PingEnvelope;
	try {
		envelope = JSON.parse(rawBody) as PingEnvelope;
	} catch {
		return reject("malformed", 400, "");
	}
	const shapeError = kbPingEnvelopeError(envelope);
	if (shapeError !== null) return reject("malformed", 400, repoFor(""));

	// Check 1 - HMAC over the reconstructed signing string, current or previous
	// secret (constant-time inside). Missing secret is fail-closed 401.
	const signatureOk =
		kbPingSignatureMatches({ envelope, signature: headers.signature, secret: opts.secret }) ||
		(opts.previousSecret
			? kbPingSignatureMatches({
					envelope,
					signature: headers.signature,
					secret: opts.previousSecret,
				})
			: false);
	if (!signatureOk) return reject("bad-signature", 401, envelope.repo);

	// Check 2 - freshness on the body ts, cross-checked against the timestamp
	// header so a replay cannot move the window by re-stamping headers.
	const skewSeconds = Math.abs(Math.floor(now().getTime() / 1000) - envelope.ts);
	const headerSkew =
		headers.timestamp === undefined || headers.timestamp === null
			? Number.POSITIVE_INFINITY
			: Math.abs(Math.floor(now().getTime() / 1000) - Number(headers.timestamp));
	if (
		!Number.isFinite(headerSkew) ||
		headerSkew > KB_PING_MAX_SKEW_SECONDS ||
		skewSeconds > KB_PING_MAX_SKEW_SECONDS
	) {
		return reject("ts-skew", 408, envelope.repo);
	}

	// Check 2b - exact-resend nonce ledger (409).
	if (nonceLedger.rejects(envelope.repo, envelope.nonce)) {
		return reject("nonce-replay", 409, envelope.repo);
	}

	// Check 3 - the queue is the real dedupe: duplicate = 200 verifiable no-op.
	const outcome = enqueuePing(dir, envelope, now().toISOString());
	if (outcome.status === "duplicate") return json(200, { status: "duplicate" });

	nonceLedger.accept(envelope.repo, envelope.nonce);
	(opts.kick ?? defaultKick)(dir);
	return json(200, { status: "queued" });
}

/** The production kick: touch the daemon notify file (daemon.ts:notifyDaemon).
 *  `notifyDaemon` is best-effort by contract (never throws); the interval tick
 *  still drains even if the kick file write fails. */
function defaultKick(dir: string): void {
	notifyDaemon(dir);
}

/**
 * Stream the body under the app cap instead of buffering it whole: a
 * chunked/undeclared body just over the cap is refused as soon as the cap is
 * crossed, rather than after `request.text()` has buffered it under Bun's
 * larger limit. Aborting `abandon` gives up on a body that has not finished;
 * `hold` is told of every chunk kept.
 */
async function readPingBodyBounded(
	request: Request,
	abandon: AbortSignal,
	hold: (bytes: number) => void,
): Promise<PingBodyRead> {
	if (request.body === null) return { body: "" };
	const reader = request.body.getReader();
	// Cancelling settles a pending `read()` as done.
	const cancel = () => void reader.cancel().catch(() => undefined);
	abandon.addEventListener("abort", cancel, { once: true });
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			// A rejected read is the sender going away mid-body.
			const next = await reader.read().catch(() => null);
			if (abandon.aborted) return { code: "body-timeout" };
			if (next === null) return { code: "body-aborted" };
			const { done, value } = next;
			if (done) break;
			total += value.byteLength;
			if (total > KB_PING_MAX_BODY_BYTES) {
				cancel();
				return { code: "body-too-large" };
			}
			chunks.push(value);
			hold(value.byteLength);
		}
	} finally {
		abandon.removeEventListener("abort", cancel);
	}
	return { body: Buffer.concat(chunks, total).toString("utf8") };
}

/** Unfinished bodies may hold this much between them: thirty-two at the size cap. */
const KB_PING_MAX_BUFFERED_BYTES = 32 * KB_PING_MAX_BODY_BYTES;

/** A signed ping is a few KiB over loopback; a body still arriving after this is a stalled sender. */
const KB_PING_BODY_TIMEOUT_MS = 5_000;

/** The single request router for the receiver server (§2). */
function createPingFetchHandler(
	opts: PingReceiverOptions,
): (request: Request) => Promise<Response> {
	const now = opts.now ?? (() => new Date());
	const nonceLedger = new NonceLedger(opts.dir);
	const log = opts.log ?? (() => undefined);
	const kick = opts.kick ?? defaultKick;
	const bodyTimeoutMs = opts.bodyTimeoutMs ?? KB_PING_BODY_TIMEOUT_MS;
	const reading = new Set<PingBodySlot>();
	// Over budget, the read holding the most is dropped. Senders are never refused a
	// turn, and a ping of a few KiB is the last to go.
	const hold = (slot: PingBodySlot, bytes: number): void => {
		slot.held += bytes;
		let total = 0;
		let largest = slot;
		for (const other of reading) {
			total += other.held;
			if (other.held > largest.held) largest = other;
		}
		if (total <= KB_PING_MAX_BUFFERED_BYTES) return;
		reading.delete(largest);
		largest.abandon.abort();
	};
	return async (request: Request): Promise<Response> => {
		const path = new URL(request.url).pathname;
		if (request.method === "GET" && path === "/kb/ping/health") {
			return json(200, { ok: true, ...pingHealth(opts.dir) });
		}
		if (request.method !== "POST" || path !== "/kb/ping") {
			return json(404, { error: "not-found" });
		}
		// Refuse oversize declared bodies before buffering them; chunked or
		// undeclared bodies are refused by the bounded stream read below.
		const declared = Number(request.headers.get("content-length") ?? "");
		if (Number.isFinite(declared) && declared > KB_PING_MAX_BODY_BYTES) {
			log({ event: "ping-reject", repo: "", code: "body-too-large" });
			return json(413, { error: "body-too-large" });
		}
		// No limit on how many read at once: the signature covers the body, so such a
		// limit would be shared with unauthenticated senders, who could use it to shut a
		// real ping out. Size, time and the shared byte budget bound them instead.
		const slot: PingBodySlot = { held: 0, abandon: new AbortController() };
		reading.add(slot);
		const timer = setTimeout(() => slot.abandon.abort(), bodyTimeoutMs);
		let read: PingBodyRead;
		try {
			read = await readPingBodyBounded(request, slot.abandon.signal, (bytes) => hold(slot, bytes));
		} finally {
			clearTimeout(timer);
			reading.delete(slot);
		}
		if ("code" in read) {
			log({ event: "ping-reject", repo: "", code: read.code });
			const status = { "body-too-large": 413, "body-timeout": 408, "body-aborted": 400 };
			return json(status[read.code], { error: read.code });
		}
		return handlePingBody(
			{
				dir: opts.dir,
				secret: opts.secret,
				previousSecret: opts.previousSecret,
				nonceLedger,
				now,
				log,
				kick,
			},
			{
				signature: request.headers.get(KB_PING_SIGNATURE_HEADER),
				timestamp: request.headers.get(KB_PING_TIMESTAMP_HEADER),
				nonce: request.headers.get(KB_PING_NONCE_HEADER),
			},
			read.body,
		);
	};
}

/** Boot the receiver: 127.0.0.1 only, single route family (§2). */
export function startPingReceiver(opts: PingReceiverOptions): PingReceiverHandle {
	mkdirSync(dirname(pingQueuePaths(opts.dir).queueFile), { recursive: true });
	const server = Bun.serve({
		hostname: opts.hostname ?? "127.0.0.1",
		port: opts.port ?? Number(process.env.ULTRATHINK_KB_PING_PORT ?? KB_PING_DEFAULT_PORT),
		// Above the app cap so near-cap bodies reach the bounded reader and get the JSON 413.
		maxRequestBodySize: 2 * KB_PING_MAX_BODY_BYTES,
		fetch: createPingFetchHandler(opts),
	});
	return { port: server.port ?? 0, stop: () => server.stop(true) };
}

/** Env-driven config for the process entry (`ping-main.ts`). */
export function pingReceiverConfigFromEnv(env: NodeJS.ProcessEnv = process.env): {
	dir: string;
	secret: string | null;
	previousSecret: string | null;
	port: number;
} {
	const dir = env.ULTRATHINK_KB_DIR?.trim() || join(process.cwd(), ".ultrathink", "kb");
	return {
		dir,
		secret: env.ULTRATHINK_KB_PING_SECRET?.trim() || null,
		previousSecret: env.ULTRATHINK_KB_PING_SECRET_PREVIOUS?.trim() || null,
		port: Number(env.ULTRATHINK_KB_PING_PORT ?? KB_PING_DEFAULT_PORT),
	};
}
