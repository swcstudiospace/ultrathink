// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * mTLS server adapter: a loopback HTTPS listener that admits only clients whose certificate chains
 * to the configured client CA. Identity comes from the verified leaf's URI SANs (see identity.ts).
 *
 * Step 0 spike (Bun 1.4.0, run in a temp dir before this module was written):
 * - Bun.serve({ tls: { requestCert, rejectUnauthorized, ca } }) refuses a missing client cert and a
 *   foreign-CA cert at the handshake, and the fetch handler never runs for them.
 * - Bun.serve cannot expose the peer certificate: the Request has no socket, the Server has only
 *   requestIP(). Identity cannot be read there.
 * - node:https cannot either: req.socket and the secureConnection socket have no getPeerCertificate.
 * - Approved route (lead decision): tls.createServer(opts, s => httpServer.emit("connection", s)) with
 *   a node:http server. req.socket.getPeerCertificate(true).subjectaltname returns, for example,
 *   "URI:spiffe://ultrathink.test/edge, DNS:edge.test" (entries joined by ", ").
 * - Body cap: a 413 is returned for an over-cap Content-Length and for an over-cap chunked body.
 * - Idle timeout: http.Server.setTimeout does not close manually-emitted sockets; a per-socket
 *   setTimeout with a "timeout" handler that destroys the socket does, and the client sees close.
 * - Runtime floor: Bun 1.4.0, enforced by assertMtlsRuntime, which startMtlsServer calls first. On Bun 1.2.23,
 *   node:http does not read requests from a socket passed to emit("connection") (a bare http.Server on a plain
 *   TCP socket fails the same way), so requests through the adapter hang. The TLS verification itself holds on
 *   1.2.23: a foreign-CA leaf is refused and the edge leaf is authorized.
 *
 * Timeouts: `idleTimeoutSec` is used three ways. It bounds idle gaps on a socket, it bounds the TLS
 * handshake, and it is the absolute per-request deadline, armed at the first byte of a request and
 * disarmed when its response finishes. A request that trickles past that window is destroyed.
 *
 * Shutdown: stop() closes connections with no request in progress at once, and each busy one when its response
 * has finished. The caller bounds how long it waits.
 */

import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket as NetSocket } from "node:net";
import tls, { type TLSSocket } from "node:tls";
import { redactSecrets } from "../../../src/redact.ts";
import { createLogger, failureLabel, type Logger } from "../obs/log.ts";
import { identityFromUriSans, type IdentityResult } from "./identity.ts";

const LOOPBACK = "127.0.0.1";
const URI_SAN_LABEL = "URI:";
const SAN_SEPARATOR = ", ";

/** Structured log for listener and handler failures: one JSON line per event on stderr. */
const defaultLogger = createLogger({ write: (line) => process.stderr.write(`${line}\n`) });

/** Fields for a failure event: the error class and its redacted message. The stack is never logged. */
function failureFields(error: unknown): Record<string, unknown> {
	const message = error instanceof Error ? error.message : String(error);
	return { error: failureLabel(error), message: redactSecrets(message) };
}

/** Most TLS connections the listener holds at once. Connections beyond this are closed at accept. */
export const MAX_CONNECTIONS = 256;
/** Headers that describe the client's connection or body framing, not the request itself. */
const DROPPED_REQUEST_HEADERS: Record<string, true> = {
	connection: true,
	"content-length": true,
	"keep-alive": true,
	"proxy-connection": true,
	te: true,
	trailer: true,
	"transfer-encoding": true,
	upgrade: true,
};

/** Minimal timer port: the platform `setTimeout`/`clearTimeout` by default, or a test double. */
type TimerPort = {
	setTimeout(fn: () => void, ms: number): NodeJS.Timeout;
	clearTimeout(handle: NodeJS.Timeout | undefined): void;
};

const platformTimers: TimerPort = {
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (handle) => clearTimeout(handle),
};

/** Arms a socket's inactivity deadline: the socket's own timer by default, or a test double. */
type SocketDeadlinePort = {
	arm(socket: NetSocket, ms: number, onTimeout: () => void): void;
};

const nativeDeadlines: SocketDeadlinePort = {
	arm: (socket, ms, onTimeout) => {
		socket.setTimeout(ms);
		socket.on("timeout", onTimeout);
	},
};

export interface MtlsServerOptions {
	/** Timer port for the data-driven request deadline; defaults to the platform timers. */
	timers?: TimerPort;
	/** Arms the idle deadline on each verified TLS socket; defaults to the socket's own inactivity timer. */
	idleTimers?: SocketDeadlinePort;
	/** Arms the handshake deadline on each accepted connection; defaults to the socket's own inactivity timer. */
	handshakeTimers?: SocketDeadlinePort;
	port: number;
	certFile: string;
	keyFile: string;
	clientCaFile: string;
	/**
	 * Seconds of allowed silence on a connection, also the TLS handshake limit and the absolute
	 * deadline for each request (from its first byte to its response finishing).
	 */
	idleTimeoutSec: number;
	/** Largest request body handed to the handler; larger bodies get 413 and never reach it. */
	maxBodyBytes: number;
	/** Must be 127.0.0.1 (the default). Any other address is refused. */
	hostname?: string;
	/** Receives the listener's and the handlers' failure events; defaults to one JSON line per event on stderr. */
	logger?: Logger;
}

/** Verified peer of a request. `uriSans` is filled only after the handshake verified the chain. */
export interface MtlsPeer {
	ip: string;
	uriSans: string[];
}

export type MtlsHandler = (req: Request, peer: MtlsPeer) => Promise<Response>;

export interface MtlsServer {
	port: number;
	stop(): Promise<void>;
}

/** URI SAN values of the verified peer certificate on `socket`, without the `URI:` label. */
function uriSansFromSocket(socket: TLSSocket): string[] {
	const san = socket.getPeerCertificate(true).subjectaltname;
	if (typeof san !== "string" || san.length === 0) return [];
	const uris: string[] = [];
	for (const entry of san.split(SAN_SEPARATOR)) {
		if (entry.startsWith(URI_SAN_LABEL)) uris.push(entry.slice(URI_SAN_LABEL.length));
	}
	return uris;
}

/** Identity of the verified peer on `socket` in `trustDomain`, via identityFromUriSans. */
export function peerIdentity(socket: TLSSocket, trustDomain: string): IdentityResult {
	return identityFromUriSans(uriSansFromSocket(socket), trustDomain);
}

/** Copies the request into a Web Request with the already-read body. Hop-by-hop headers are dropped. */
function toRequest(req: IncomingMessage, body: Uint8Array, signal: AbortSignal): Request {
	const url = req.url ?? "/";
	// The URL parser reads "\" as "/", but the edge proxy does not, so a backslash path would pass its route rules.
	const backslash = url.indexOf("\\");
	const query = url.indexOf("?");
	if (backslash >= 0 && (query < 0 || backslash < query)) {
		throw new TypeError("backslash in request path");
	}
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined || DROPPED_REQUEST_HEADERS[name] === true) continue;
		if (Array.isArray(value)) {
			for (const item of value) headers.append(name, item);
		} else {
			headers.set(name, value);
		}
	}
	const method = req.method ?? "GET";
	const init: RequestInit = { method, headers, signal };
	if (method !== "GET" && method !== "HEAD" && body.byteLength > 0) init.body = body;
	return new Request(`https://${req.headers.host ?? LOOPBACK}${url}`, init);
}

/**
 * Reads the whole body up to `limit` bytes. Returns null as soon as the body is known to exceed it,
 * either from Content-Length or while streaming, so the handler is never given an oversized body.
 * Rejects when the request closes or errors before its body has ended.
 */
function readCappedBody(req: IncomingMessage, limit: number): Promise<Uint8Array | null> {
	const declared = req.headers["content-length"];
	if (declared !== undefined && Number(declared) > limit) {
		// Discard the body without buffering it, so the client finishes sending and reads the 413.
		req.resume();
		return Promise.resolve(null);
	}
	const { promise, resolve, reject } = Promise.withResolvers<Uint8Array | null>();
	const chunks: Buffer[] = [];
	let total = 0;
	let settled = false;
	// Bun does not emit req "close" or "aborted" for a connection dropped mid-body, so the socket's close is watched.
	const socket = req.socket;
	const onSocketClose = () => fail(new Error("connection closed before the request body ended"));
	const settle = (value: Uint8Array | null) => {
		if (settled) return;
		settled = true;
		socket.removeListener("close", onSocketClose);
		resolve(value);
	};
	const fail = (error: Error) => {
		if (settled) return;
		settled = true;
		socket.removeListener("close", onSocketClose);
		reject(error);
	};
	req.on("data", (chunk: Buffer) => {
		total += chunk.byteLength;
		if (total > limit) {
			// Over the cap: free what was kept and keep discarding the rest of the stream.
			chunks.length = 0;
			settle(null);
			return;
		}
		if (!settled) chunks.push(chunk);
	});
	req.on("end", () => settle(total > limit ? null : Buffer.concat(chunks, total)));
	req.on("error", fail);
	socket.once("close", onSocketClose);
	return promise;
}

/** Writes a Web Response to the Node response, streaming its body and honouring backpressure. */
export async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
	response.headers.forEach((value, name) => {
		if (name !== "set-cookie") res.setHeader(name, value);
	});
	const cookies = response.headers.getSetCookie();
	if (cookies.length > 0) res.setHeader("set-cookie", cookies);
	res.statusCode = response.status;
	if (response.body === null) {
		res.end();
		return;
	}
	const reader = response.body.getReader();
	for (;;) {
		if (res.destroyed) {
			await reader.cancel();
			return;
		}
		const { done, value } = await reader.read();
		if (done) break;
		if (!res.write(value)) {
			const { promise, resolve } = Promise.withResolvers<void>();
			// One settlement for either event. Each listener removes both, so none outlives the stall.
			const settle = () => {
				res.removeListener("drain", settle);
				res.removeListener("close", settle);
				resolve();
			};
			res.on("drain", settle);
			res.on("close", settle);
			await promise;
		}
	}
	res.end();
}

async function serveRequest(
	req: IncomingMessage,
	res: ServerResponse,
	maxBodyBytes: number,
	handle: MtlsHandler,
	logger: Logger,
): Promise<void> {
	const socket = req.socket as TLSSocket;
	const body = await readCappedBody(req, maxBodyBytes);
	if (body === null) {
		res.writeHead(413, { connection: "close" });
		res.end();
		return;
	}
	// Aborted when the connection closes before the response has finished, so the handler can stop its work.
	const aborter = new AbortController();
	const abort = () => aborter.abort();
	if (socket.destroyed) abort();
	else {
		socket.once("close", abort);
		res.once("finish", () => socket.removeListener("close", abort));
	}
	let request: Request;
	try {
		request = toRequest(req, body, aborter.signal);
	} catch {
		res.writeHead(400, { connection: "close" });
		res.end();
		return;
	}
	const peer: MtlsPeer = { ip: socket.remoteAddress ?? "", uriSans: uriSansFromSocket(socket) };
	let response: Response;
	try {
		response = await handle(request, peer);
	} catch (error) {
		logger.error("mtls.handler.failed", failureFields(error));
		res.writeHead(500, { connection: "close" });
		res.end();
		return;
	}
	await writeResponse(res, response);
}

/** Oldest Bun that serves requests through this adapter. Older runtimes hang on them (see the runtime floor note). */
export const MTLS_MIN_BUN: readonly [number, number, number] = [1, 4, 0];
const MTLS_RUNTIME_MESSAGE =
	"mTLS requires Bun 1.4.0 or newer; on older runtimes requests through the adapter hang.";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]*))?(?:\+.*)?$/;

/**
 * True when `version` is a semantic version x.y.z at or above `floor`. A pre-release suffix orders below its
 * release, so `1.2.23-canary.1` is below `1.2.23`. Build metadata after `+` is ignored.
 * A string that is not a version is not at or above any floor, so an unknown runtime fails closed.
 */
export function bunAtLeast(version: string, floor: readonly [number, number, number]): boolean {
	const match = SEMVER.exec(version);
	if (match === null) return false;
	const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
	if (major !== floor[0]) return major > floor[0];
	if (minor !== floor[1]) return minor > floor[1];
	if (patch !== floor[2]) return patch > floor[2];
	return match[4] === undefined;
}

/** Throws when the running Bun is below MTLS_MIN_BUN. Runs before any socket or server is created. */
export function assertMtlsRuntime(): void {
	if (!bunAtLeast(Bun.version, MTLS_MIN_BUN)) throw new Error(MTLS_RUNTIME_MESSAGE);
}

/**
 * Starts the mTLS listener on 127.0.0.1. The TLS layer refuses clients without a certificate from
 * `clientCaFile`, so `handle` runs only for verified peers. `port: 0` binds an ephemeral port.
 * Resolves once the listener is bound; a bind failure rejects with the listener's error.
 */
export async function startMtlsServer(
	options: MtlsServerOptions,
	handle: MtlsHandler,
): Promise<MtlsServer> {
	assertMtlsRuntime();
	const hostname = options.hostname ?? LOOPBACK;
	if (hostname !== LOOPBACK) throw new RangeError("mTLS listener binds 127.0.0.1 only");
	if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
		throw new RangeError("port must be an integer in 0..65535");
	}
	if (!Number.isFinite(options.idleTimeoutSec) || options.idleTimeoutSec <= 0) {
		throw new RangeError("idleTimeoutSec must be a positive number");
	}
	if (!Number.isSafeInteger(options.maxBodyBytes) || options.maxBodyBytes < 0) {
		throw new RangeError("maxBodyBytes must be a non-negative integer");
	}
	const idleMs = options.idleTimeoutSec * 1000;
	const maxBodyBytes = options.maxBodyBytes;
	const logger = options.logger ?? defaultLogger;
	const timers = options.timers ?? platformTimers;
	const idleDeadlines = options.idleTimers ?? nativeDeadlines;
	const handshakeDeadlines = options.handshakeTimers ?? nativeDeadlines;

	/** Clears the request deadline of a socket once its response has finished. */
	const disarmDeadline = new WeakMap<TLSSocket, () => void>();
	/** Sockets with a request in progress (its deadline is armed). stop() leaves these to finish. */
	const busy = new WeakSet<NetSocket>();
	let stopping: Promise<void> | undefined;
	const httpServer = http.createServer((req, res) => {
		const socket = req.socket as TLSSocket;
		res.once("finish", () => {
			disarmDeadline.get(socket)?.();
			// Draining: flush the response, then close the connection.
			if (stopping !== undefined) socket.end(() => socket.destroy());
		});
		serveRequest(req, res, maxBodyBytes, handle, logger).catch((error: unknown) => {
			logger.error("mtls.request.failed", failureFields(error));
			socket.destroy();
		});
	});
	/** Every accepted TCP connection until it closes, including handshakes still in flight, so stop() reaches them all. */
	const connections = new Set<NetSocket>();
	const tlsServer = tls.createServer(
		{
			cert: readFileSync(options.certFile),
			key: readFileSync(options.keyFile),
			ca: readFileSync(options.clientCaFile),
			requestCert: true,
			rejectUnauthorized: true,
		},
		(socket) => {
			// rejectUnauthorized already refuses unverified peers; this is a second check before HTTP.
			if (!socket.authorized) {
				socket.destroy();
				return;
			}
			idleDeadlines.arm(socket, idleMs, () => socket.destroy());
			let deadline: NodeJS.Timeout | undefined;
			const disarm = () => {
				timers.clearTimeout(deadline);
				deadline = undefined;
				busy.delete(socket);
			};
			// The first byte of a request arms its deadline; the response finishing disarms it.
			socket.on("data", () => {
				busy.add(socket);
				deadline ??= timers.setTimeout(() => socket.destroy(), idleMs);
			});
			socket.once("close", disarm);
			disarmDeadline.set(socket, disarm);
			httpServer.emit("connection", socket);
		},
	);
	tlsServer.maxConnections = MAX_CONNECTIONS;
	// Bun ignores the tls `handshakeTimeout` option, so a raw connection that never completes its handshake is
	// bounded here. The inactivity timer stays on the raw socket, which also carries the TLS bytes afterwards.
	tlsServer.on("connection", (raw) => {
		connections.add(raw);
		raw.once("close", () => connections.delete(raw));
		handshakeDeadlines.arm(raw, idleMs, () => raw.destroy());
		// A refused handshake emits its error on this raw socket. Bun 1.2.23 does not route it to tlsClientError, so
		// without a listener it escalates as an unhandled error. The failed handshake already closes the socket.
		raw.on("error", () => {
			// reason: a refused handshake's error is expected here, and the failed handshake already closes the socket
		});
	});

	const { promise, resolve, reject } = Promise.withResolvers<MtlsServer>();
	let listening = false;
	let errorLogged = false;
	const stop = (): Promise<void> => {
		stopping ??= new Promise<void>((resolveStop, rejectStop) => {
			tlsServer.close((error) => (error ? rejectStop(error) : resolveStop()));
			// Destroys idle connections, including handshakes not yet finished; busy ones close as their response finishes.
			// On Bun the raw connection and its TLS socket are one object, so `busy` matches these entries.
			for (const socket of connections) if (!busy.has(socket)) socket.destroy();
		});
		return stopping;
	};
	tlsServer.on("error", (error) => {
		if (!listening) {
			reject(error);
			return;
		}
		if (!errorLogged) {
			errorLogged = true;
			logger.error("mtls.listener.error", failureFields(error));
		}
		stop().catch(() => {
			// reason: stop after a listener error; that error is logged above and a failed close has nothing further to report
		});
	});
	tlsServer.listen(options.port, LOOPBACK, () => {
		listening = true;
		const address = tlsServer.address();
		if (address === null || typeof address === "string") {
			tlsServer.close();
			reject(new Error("mTLS listener did not bind a TCP address"));
			return;
		}
		resolve({ port: address.port, stop });
	});
	return promise;
}
