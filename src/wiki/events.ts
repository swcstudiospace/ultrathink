// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Best-effort kb-family event emission for the OpenWiki query path.
 *
 * Wiki usage (queries, hits, misses, observed re-indexes, outages) is
 * published to the estate JetStream plane on the KANBANOS_BRIDGE stream,
 * which captures `kb.>`, as `kb.event.wiki.<kind>` — the same stream the
 * Space forwarder already consumes. Emission is fire-and-forget: a plane
 * outage, a missing token or a slow ack must never stall or fail a query,
 * so every failure path here resolves to null and nothing throws.
 *
 * Endpoint resolution, first hit wins:
 *   OPENWIKI_NATS_URL            nats://[token@]host[:port]
 *   OPENWIKI_NATS_HOST/PORT/TOKEN
 *   SUBSTRATE_NATS_URL           read from /etc/substrate/substrate.env
 *                                (the estate's own service env; root-owned,
 *                                so a direct read falls back to `sudo -n cat`;
 *                                the value is used in-process, never printed)
 *   127.0.0.1:4222, no token     (will fail auth on the estate plane)
 * OPENWIKI_EVENTS=0 disables emission entirely.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";

export interface WikiEvent {
	kind: "query" | "hit" | "miss" | "reindex" | "outage";
	repo: string;
	caller: string;
	detail: Record<string, string | number | boolean | null>;
}

interface Endpoint {
	host: string;
	port: number;
	token?: string;
}

const ACK_TIMEOUT_MS = 1_500;
const CONNECT_TIMEOUT_MS = 2_000;

function endpointFromUrl(raw: string): Endpoint | null {
	try {
		const url = new URL(raw);
		if (url.protocol !== "nats:") return null;
		const endpoint: Endpoint = {
			host: url.hostname || "127.0.0.1",
			port: url.port ? Number(url.port) : 4222,
		};
		if (url.username) endpoint.token = decodeURIComponent(url.username);
		return endpoint;
	} catch {
		return null;
	}
}

function substrateEnvText(): string | null {
	try {
		return readFileSync("/etc/substrate/substrate.env", "utf8");
	} catch {
		// Root-owned file: estate tooling on this host has passwordless sudo.
		try {
			return execFileSync("sudo", ["-n", "cat", "/etc/substrate/substrate.env"], {
				encoding: "utf8",
				timeout: 3_000,
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch {
			return null;
		}
	}
}

function substrateEnvUrl(): string | null {
	const text = substrateEnvText();
	if (text === null) return null;
	for (const line of text.split("\n")) {
		const match = /^SUBSTRATE_NATS_URL=(.+)$/.exec(line.trim());
		const value = match?.[1];
		if (value) return value.trim().replace(/^["']|["']$/g, "");
	}
	return null;
}

export function resolveEndpoint(env: Record<string, string | undefined>): Endpoint {
	const fromUrl = env.OPENWIKI_NATS_URL ? endpointFromUrl(env.OPENWIKI_NATS_URL) : null;
	if (fromUrl) return fromUrl;
	if (env.OPENWIKI_NATS_HOST || env.OPENWIKI_NATS_TOKEN) {
		const endpoint: Endpoint = {
			host: env.OPENWIKI_NATS_HOST ?? "127.0.0.1",
			port: env.OPENWIKI_NATS_PORT ? Number(env.OPENWIKI_NATS_PORT) : 4222,
		};
		if (env.OPENWIKI_NATS_TOKEN) endpoint.token = env.OPENWIKI_NATS_TOKEN;
		return endpoint;
	}
	const substrate = substrateEnvUrl();
	if (substrate) {
		const parsed = endpointFromUrl(substrate);
		if (parsed) return parsed;
	}
	return { host: "127.0.0.1", port: 4222 };
}

/** Publish one wiki event; resolves to the JetStream ack or null. Never throws. */
export async function emitWikiEvent(
	event: WikiEvent,
	env: Record<string, string | undefined> = process.env,
): Promise<{ stream: string; seq: number } | null> {
	if (env.OPENWIKI_EVENTS === "0") return null;
	const endpoint = resolveEndpoint(env);
	const subject = `kb.event.wiki.${event.kind}`;
	const payload = JSON.stringify({
		ts: new Date().toISOString(),
		type: `wiki.${event.kind}`,
		surface: "openwiki-query",
		agent: event.caller,
		repo: event.repo,
		...event.detail,
	});
	return await publish(subject, payload, endpoint);
}

function publish(
	subject: string,
	payload: string,
	endpoint: Endpoint,
): Promise<{ stream: string; seq: number } | null> {
	return new Promise((resolve) => {
		let settled = false;
		const done = (value: { stream: string; seq: number } | null) => {
			if (settled) return;
			settled = true;
			try {
				socket.destroy();
			} catch {
				// Already gone.
			}
			resolve(value);
		};
		const socket: Socket = connect({ host: endpoint.host, port: endpoint.port });
		socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(null));
		let buffer = "";
		let phase: "info" | "pong" | "ack" = "info";
		const inbox = `_INBOX.wiki.${Math.random().toString(36).slice(2)}`;
		socket.on("error", () => done(null));
		socket.on("close", () => done(null));
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			for (;;) {
				const end = buffer.indexOf("\r\n");
				if (end < 0) return;
				const line = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				if (line.startsWith("INFO")) {
					if (phase !== "info") continue;
					phase = "pong";
					const auth = endpoint.token ? `, "auth_token": ${JSON.stringify(endpoint.token)}` : "";
					socket.write(
						`CONNECT {"verbose": false, "pedantic": false, "name": "openwiki-query"${auth}}\r\nPING\r\n`,
					);
				} else if (line === "PONG") {
					if (phase !== "pong") continue;
					phase = "ack";
					socket.write(`SUB ${inbox} 1\r\n`);
					socket.write(`PUB ${subject} ${inbox} ${Buffer.byteLength(payload)}\r\n${payload}\r\n`);
					setTimeout(() => done(null), ACK_TIMEOUT_MS);
				} else if (line === "PING") {
					socket.write("PONG\r\n");
				} else if (line.startsWith("MSG")) {
					const size = Number(line.split(" ").pop());
					if (!Number.isFinite(size) || buffer.length < size + 2) return;
					const body = buffer.slice(0, size);
					buffer = buffer.slice(size + 2);
					try {
						const ack = JSON.parse(body) as { stream?: string; seq?: number };
						if (typeof ack.stream === "string" && typeof ack.seq === "number") {
							done({ stream: ack.stream, seq: ack.seq });
						} else {
							done(null);
						}
					} catch {
						done(null);
					}
					return;
				} else if (line.startsWith("-ERR")) {
					done(null);
					return;
				}
			}
		});
	});
}
