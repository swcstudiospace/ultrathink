// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Best-effort kb-family event emission for the OpenWiki query path.
 *
 * Wiki usage is published to the estate JetStream plane on the
 * KANBANOS_BRIDGE stream as `kb.event.wiki.<kind>`. Callers in query.ts
 * do not await it, but the socket stays ref'd until the ack (or a bounded
 * connect/ack timeout) so a short-lived CLI does not exit before the PUB
 * lands; every failure still resolves to null and never changes a query's
 * exit code. No `sudo` is ever used:
 * the substrate env file is read directly only, and only in-process.
 *
 * Endpoint resolution, first hit wins:
 *   OPENWIKI_NATS_URL            nats://[user[:pass]|token@]host[:port]
 *   OPENWIKI_NATS_HOST/PORT/TOKEN
 *   SUBSTRATE_NATS_URL           read from /etc/substrate/substrate.env
 *                                (direct read only; silently skipped if
 *                                unreadable)
 *   127.0.0.1:4222, no token     (will fail auth on the estate plane)
 * OPENWIKI_EVENTS=0 disables emission entirely.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

export interface WikiEvent {
	kind: "query" | "hit" | "miss" | "reindex" | "outage";
	repo: string;
	caller: string;
	detail: Record<string, string | number | boolean | null>;
}

export interface Endpoint {
	host: string;
	port: number;
	token?: string;
	user?: string;
	password?: string;
	secure: boolean;
}

const ACK_TIMEOUT_MS = 1_500;
const CONNECT_TIMEOUT_MS = 2_000;
const MAX_BUFFER_BYTES = 1024 * 1024;

function validPort(raw: string | undefined): number | null {
	// undefined = no port configured (default 4222). An explicitly set
	// empty/bogus port is invalid (null), never silently the default:
	// that would mask misconfiguration and could hit a plaintext
	// endpoint when TLS was expected via env.
	if (raw === undefined) return 4222;
	if (!/^\d+$/.test(raw)) return null;
	const port = Number(raw);
	return port >= 1 && port <= 65535 ? port : null;
}

export function endpointFromUrl(raw: string): Endpoint | null {
	try {
		const url = new URL(raw);
		if (url.protocol !== "nats:" && url.protocol !== "nats+tls:") return null;
		const port = validPort(url.port || undefined);
		if (port === null || !url.hostname) return null;
		const endpoint: Endpoint = {
			host: url.hostname,
			port,
			secure: url.protocol === "nats+tls:",
		};
		if (url.password) {
			endpoint.user = decodeURIComponent(url.username);
			endpoint.password = decodeURIComponent(url.password);
		} else if (url.username) {
			endpoint.token = decodeURIComponent(url.username);
		}
		return endpoint;
	} catch {
		return null;
	}
}

let substrateCache: string | null | undefined;
function substrateEnvUrl(): string | null {
	// Read once per process: emit paths are per-query and must not
	// re-read /etc/substrate/substrate.env on every event.
	if (substrateCache !== undefined) return substrateCache;
	const result = substrateEnvUrlUncached();
	substrateCache = result;
	return result;
}
function substrateEnvUrlUncached(): string | null {
	let text: string;
	try {
		text = readFileSync("/etc/substrate/substrate.env", "utf8");
	} catch {
		return null;
	}
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim().replace(/^export\s+/, "");
		const match = /^SUBSTRATE_NATS_URL=(.+)$/.exec(line);
		const value = match?.[1];
		if (value) {
			const trimmed = value.trim();
			const quote = trimmed[0];
			if (quote && (quote === '"' || quote === "'")) {
				const end = trimmed.indexOf(quote, 1);
				return end > 0 ? trimmed.slice(1, end) : trimmed;
			}
			return trimmed.split(/\s+#/)[0] ?? trimmed;
		}
	}
	return null;
}

export function resolveEndpoint(env: Record<string, string | undefined>): Endpoint | null {
	if (env.OPENWIKI_NATS_URL !== undefined) {
		// Explicitly configured but invalid (bad scheme/port/host, incl.
		// ""): fail closed (null = no publish) instead of silently
		// downgrading to the substrate URL or plaintext 127.0.0.1:4222,
		// mirroring the invalid OPENWIKI_NATS_PORT branch below.
		return endpointFromUrl(env.OPENWIKI_NATS_URL);
	}
	if (env.OPENWIKI_NATS_HOST || env.OPENWIKI_NATS_TOKEN) {
		const port = validPort(env.OPENWIKI_NATS_PORT);
		// Explicitly set but invalid port (incl. ""): fail closed (null =
		// no publish) instead of silently using 4222/plaintext.
		if (port === null) return null;
		const endpoint: Endpoint = {
			host: env.OPENWIKI_NATS_HOST ?? "127.0.0.1",
			port,
			secure: env.OPENWIKI_NATS_TLS === "1",
		};
		// One auth method only (as the NATS client sends): token wins, so
		// setting user/pass alongside a token cannot break token auth.
		if (env.OPENWIKI_NATS_TOKEN) endpoint.token = env.OPENWIKI_NATS_TOKEN;
		else {
			if (env.OPENWIKI_NATS_USER) endpoint.user = env.OPENWIKI_NATS_USER;
			if (env.OPENWIKI_NATS_PASSWORD) endpoint.password = env.OPENWIKI_NATS_PASSWORD;
		}
		return endpoint;
	}
	const substrate = substrateEnvUrl();
	if (substrate) {
		const parsed = endpointFromUrl(substrate);
		if (parsed) return parsed;
	}
	// No configured endpoint: publish nothing rather than sending
	// caller/repo/command detail in plaintext to an unauthenticated
	// local 127.0.0.1:4222 a local attacker could impersonate.
	return null;
}

export function sanitizeDetail(value: string): string {
	const clean = value.replace(/[\0-\x1f\x7f-\x9f]/g, "");
	const cut = clean.slice(0, 200);
	const last = cut.charCodeAt(cut.length - 1);
	// Never split a surrogate pair at the cut (lone surrogates in JSON).
	return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Publish one wiki event; resolves to the JetStream ack or null. Never throws. */
export async function emitWikiEvent(
	event: WikiEvent,
	env: Record<string, string | undefined> = process.env,
): Promise<{ stream: string; seq: number } | null> {
	if (env.OPENWIKI_EVENTS === "0") return null;
	const endpoint = resolveEndpoint(env);
	if (endpoint === null) return null;
	const subject = `kb.event.wiki.${event.kind}`;
	const detail: Record<string, string | number | boolean | null> = {};
	// Allowlist, not denylist: unknown/future keys (topic, terms, wanted
	// and anything else a caller adds) are dropped, so a new free-text
	// field cannot leak to the plane by being forgotten here.
	const ALLOWED_DETAIL = new Set([
		"command",
		"result",
		"reason",
		"verdict",
		"pages",
		"from",
		"to",
		"results",
		"repos",
		"citable",
		"covering",
		"dependents",
	]);
	for (const [key, value] of Object.entries(event.detail)) {
		if (!ALLOWED_DETAIL.has(key)) continue;
		detail[key] = typeof value === "string" ? sanitizeDetail(value) : value;
	}
	// Fixed fields spread last so a detail key can never spoof type/repo/etc.
	const payload = JSON.stringify({
		...detail,
		ts: new Date().toISOString(),
		type: `wiki.${event.kind}`,
		surface: "openwiki-query",
		agent: sanitizeDetail(event.caller),
		repo: sanitizeDetail(event.repo),
	});
	return await publish(subject, payload, endpoint);
}

export function publish(
	subject: string,
	payload: string,
	endpoint: Endpoint,
): Promise<{ stream: string; seq: number } | null> {
	return new Promise((resolve) => {
		let settled = false;
		let ackTimer: ReturnType<typeof setTimeout> | undefined;
		// Absolute handshake deadline: the socket timeout below is
		// inactivity-only, so a peer trickling INFO/PING/partial lines
		// would reset it forever. This timer bounds connect+PONG overall.
		const handshakeTimer = setTimeout(() => done(null), CONNECT_TIMEOUT_MS);
		const done = (value: { stream: string; seq: number } | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(handshakeTimer);
			if (ackTimer) clearTimeout(ackTimer);
			try {
				socket.setTimeout(0);
			} catch {
				// Already gone.
			}
			try {
				socket.destroy();
			} catch {
				// Already gone.
			}
			resolve(value);
		};
		const socket: Socket = endpoint.secure
			? tlsConnect({ host: endpoint.host, port: endpoint.port, servername: endpoint.host })
			: connect({ host: endpoint.host, port: endpoint.port });
		// Deliberately ref'd: an unref'd socket lets a short-lived CLI exit
		// before connect/PUB completes and every event is silently lost.
		// The connect/ack timeouts above bound how long this can hold the
		// process (done() destroys the socket).
		socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(null));
		let buffer: Buffer = Buffer.alloc(0);
		let phase: "info" | "pong" | "ack" = "info";
		const inbox = `_INBOX.wiki.${randomUUID()}`;
		socket.on("error", () => done(null));
		socket.on("close", () => {
			if (settled) return;
			// F-4: a complete ack payload may sit in buffer missing only
			// its trailing CRLF when the peer closes: accept it (stray
			// MSGs consumed by byte length first) instead of discarding
			// it. Anything short of a complete payload is a failure.
			for (;;) {
				const end = buffer.indexOf("\r\n");
				if (end < 0) break;
				const line = buffer.subarray(0, end).toString("utf8");
				if (!line.startsWith("MSG ")) {
					buffer = buffer.subarray(end + 2);
					continue;
				}
				const parts = line.split(" ");
				const size = Number(parts[parts.length - 1]);
				if ((parts.length !== 4 && parts.length !== 5) || !Number.isInteger(size) || size < 0)
					break;
				const payloadStart = end + 2;
				if (buffer.length < payloadStart + size) break;
				// Require the terminating CRLF (bounds-checked): a frame
				// truncated at close is not a complete ack. Production
				// NATS always terminates MSG with CRLF.
				const after = payloadStart + size;
				if (buffer.length < after + 2 || buffer[after] !== 0x0d || buffer[after + 1] !== 0x0a)
					break;
				if (parts[1] !== inbox) {
					buffer = buffer.subarray(after + 2);
					continue;
				}
				const body = buffer.subarray(payloadStart, payloadStart + size).toString("utf8");
				try {
					const ack = JSON.parse(body) as { stream?: string; seq?: number };
					done(
						typeof ack.stream === "string" && typeof ack.seq === "number"
							? { stream: ack.stream, seq: ack.seq }
							: null,
					);
				} catch {
					done(null);
				}
				return;
			}
			done(null);
		});
		socket.on("data", (chunk: Buffer) => {
			// Bound buffering: a peer trickling bytes without CRLF must not
			// grow this without limit inside the handshake window.
			if (buffer.length + chunk.length > MAX_BUFFER_BYTES) {
				done(null);
				return;
			}
			buffer = Buffer.concat([buffer, chunk]);
			for (;;) {
				const end = buffer.indexOf("\r\n");
				if (end < 0) return;
				const line = buffer.subarray(0, end).toString("utf8");
				if (line.startsWith("MSG ")) {
					// MSG <subj> <sid> [reply] <#bytes>: last token is the
					// BYTE length. Only our inbox MSG is an ack; a stray MSG
					// on another subject/sid is consumed (payload included,
					// by byte length) and ignored, not a failed publish.
					// Wait for the whole payload (plus CRLF) before
					// consuming anything - payloads may contain CRLF and
					// bytes resembling PONG/-ERR/MSG, and must never be
					// reparsed as protocol lines.
					const parts = line.split(" ");
					const size = Number(parts[parts.length - 1]);
					if ((parts.length !== 4 && parts.length !== 5) || !Number.isInteger(size) || size < 0) {
						done(null);
						return;
					}
					const payloadStart = end + 2;
					const after = payloadStart + size;
					if (buffer.length < after) return;
					if (parts[1] !== inbox) {
						// Stray message: consume exactly its payload bytes,
						// plus the CRLF a conforming peer appends. When the
						// trailing bytes are junk instead, the stream is
						// desynced: resync to the next plausible MSG header
						// rather than failing the publish outright or
						// reparsing payload bytes as protocol lines.
						if (buffer.length < after + 2) return;
						if (buffer[after] === 0x0d && buffer[after + 1] === 0x0a) {
							buffer = buffer.subarray(after + 2);
							continue;
						}
						// Desynced: scan the bytes after this payload for the
						// next plausible MSG header (4 or 5 tokens, last a
						// non-negative byte count) and resume there. Payload
						// bytes themselves are never rescanned. No plausible
						// header yet: wait for more bytes; the socket timeout
						// fails closed.
						const rest = buffer.subarray(after);
						let scan = rest.indexOf("MSG ");
						let resumed = false;
						while (scan >= 0) {
							const candidate = rest.subarray(scan);
							const lineEnd = candidate.indexOf("\r\n");
							if (lineEnd < 0) break;
							const headerParts = candidate.subarray(0, lineEnd).toString("utf8").split(" ");
							const headerSize = Number(headerParts[headerParts.length - 1]);
							if (
								(headerParts.length === 4 || headerParts.length === 5) &&
								Number.isInteger(headerSize) &&
								headerSize >= 0
							) {
								buffer = candidate;
								resumed = true;
								break;
							}
							scan = rest.indexOf("MSG ", scan + 1);
						}
						if (!resumed) return;
						continue;
					}
					const total = after + 2;
					if (buffer.length < total) return;
					const body = buffer.subarray(payloadStart, payloadStart + size).toString("utf8");
					buffer = buffer.subarray(total);
					try {
						const ack = JSON.parse(body) as { stream?: string; seq?: number };
						done(
							typeof ack.stream === "string" && typeof ack.seq === "number"
								? { stream: ack.stream, seq: ack.seq }
								: null,
						);
					} catch {
						done(null);
					}
					return;
				}
				buffer = buffer.subarray(end + 2);
				if (line.startsWith("INFO")) {
					if (phase !== "info") continue;
					phase = "pong";
					const authParts: string[] = [];
					if (endpoint.token) authParts.push(`"auth_token": ${JSON.stringify(endpoint.token)}`);
					if (endpoint.user) authParts.push(`"user": ${JSON.stringify(endpoint.user)}`);
					if (endpoint.password) authParts.push(`"pass": ${JSON.stringify(endpoint.password)}`);
					const auth = authParts.length > 0 ? `, ${authParts.join(", ")}` : "";
					socket.write(
						`CONNECT {"verbose": false, "pedantic": false, "name": "openwiki-query"${auth}}\r\nPING\r\n`,
					);
				} else if (line === "PONG") {
					if (phase !== "pong") continue;
					clearTimeout(handshakeTimer);
					phase = "ack";
					socket.write(`SUB ${inbox} 1\r\n`);
					socket.write(`PUB ${subject} ${inbox} ${Buffer.byteLength(payload)}\r\n${payload}\r\n`);
					ackTimer = setTimeout(() => done(null), ACK_TIMEOUT_MS);
				} else if (line === "PING") {
					socket.write("PONG\r\n");
				} else if (line.startsWith("-ERR")) {
					done(null);
					return;
				}
			}
		});
	});
}
