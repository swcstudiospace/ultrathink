// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * MCP transports: remote Streamable HTTP and a persistent local stdio child.
 * No OpenCode SDK imports: the plugin's server part wires these to tools.
 * Stdout of the child is JSON-RPC lines only; stderr is captured for
 * diagnostics and never parsed as protocol.
 */

import type { JsonRpcRequest, JsonRpcResponse } from "./tools.ts";

export interface RemoteTarget {
	kind: "remote";
	url: string;
	headers?: Record<string, string>;
	timeoutMs?: number;
}

export interface LocalTarget {
	kind: "local";
	command: string[];
	cwd?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** POST one JSON-RPC message to a Streamable HTTP endpoint and return the parsed reply. */
export async function remoteCall(target: RemoteTarget, payload: JsonRpcRequest): Promise<JsonRpcResponse> {
	const timeoutMs = target.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	let res: Response;
	try {
		res = await fetch(target.url, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json", ...target.headers },
			body: JSON.stringify(payload),
			signal: controller.signal,
		});
	} catch (error) {
		throw new Error(
			`MCP remote unreachable at ${target.url}: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		clearTimeout(timer);
	}
	if (!res.ok) {
		throw new Error(`MCP remote answered HTTP ${res.status} at ${target.url}`);
	}
	const body = (await res.json()) as JsonRpcResponse;
	if (body === null || typeof body !== "object" || body.jsonrpc !== "2.0") {
		throw new Error(`MCP remote at ${target.url} answered outside JSON-RPC 2.0`);
	}
	return body;
}

interface PendingCall {
	resolve: (response: JsonRpcResponse) => void;
	reject: (error: Error) => void;
}

/**
 * A persistent stdio MCP server child. One instance per plugin load; requests
 * multiplex over it by id. `close()` kills the child; calls after close fail.
 */
export class StdioMcp {
	private readonly child: ReturnType<typeof Bun.spawn>;
	private nextId = 1;
	private readonly pending = new Map<number | string, PendingCall>();
	private buffer = "";
	private closed = false;
	readonly stderrLog: string[] = [];

	private constructor(child: ReturnType<typeof Bun.spawn>) {
		this.child = child;
		this.pump();
	}

	static launch(command: string[], cwd?: string): StdioMcp {
		if (command.length === 0) throw new Error("refusing to spawn an MCP server with an empty command");
		const [bin, ...args] = command as [string, ...string[]];
		const child = Bun.spawn([bin, ...args], {
			cwd,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		return new StdioMcp(child);
	}

	get running(): boolean {
		return !this.closed;
	}

	nextRequestId(): number | string {
		const id = this.nextId;
		this.nextId += 1;
		return id;
	}

	private pump(): void {
		const stdout = this.child.stdout;
		const stderr = this.child.stderr;
		if (typeof stdout === "number" || typeof stderr === "number" || stdout === null || stderr === null) {
			return;
		}
		void (async () => {
			const decoder = new TextDecoder();
			for await (const chunk of stdout as unknown as AsyncIterable<Uint8Array>) {
				this.buffer += decoder.decode(chunk, { stream: true });
				this.drain();
			}
		})();
		void (async () => {
			const decoder = new TextDecoder();
			for await (const chunk of stderr as unknown as AsyncIterable<Uint8Array>) {
				this.stderrLog.push(decoder.decode(chunk, { stream: true }));
				if (this.stderrLog.length > 50) this.stderrLog.shift();
			}
		})();
	}

	private drain(): void {
		let newline = this.buffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line !== "") this.deliver(line);
			newline = this.buffer.indexOf("\n");
		}
	}

	private deliver(line: string): void {
		let message: JsonRpcResponse;
		try {
			message = JSON.parse(line) as JsonRpcResponse;
		} catch {
			return;
		}
		if (message === null || typeof message !== "object" || !("id" in message)) return;
		const pending = this.pending.get(message.id as number | string);
		if (pending === undefined) return;
		this.pending.delete(message.id as number | string);
		pending.resolve(message);
	}

	async request(payload: JsonRpcRequest): Promise<JsonRpcResponse> {
		if (this.closed) throw new Error("MCP stdio server is closed");
		const id = payload.id;
		const { promise, resolve, reject } = Promise.withResolvers<JsonRpcResponse>();
		this.pending.set(id, { resolve, reject });
		const stdin = this.child.stdin;
		if (stdin === undefined || typeof stdin === "number" || stdin === null) {
			this.pending.delete(id);
			throw new Error("MCP stdio server has no writable stdin");
		}
		stdin.write(`${JSON.stringify(payload)}\n`);
		return promise;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const [, pending] of this.pending) {
			pending.reject(new Error("MCP stdio server closed with calls in flight"));
		}
		this.pending.clear();
		this.child.kill();
	}
}
