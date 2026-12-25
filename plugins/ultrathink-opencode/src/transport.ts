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
	timeoutMs?: number;
}

export interface LocalTarget {
	kind: "local";
	command: string[];
	cwd?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
/** How long an exited stdio server's pipes may take to drain: a process it started can hold them open. */
const EXIT_DRAIN_MS = 1_000;

/** POST one JSON-RPC message to a Streamable HTTP endpoint and return the parsed reply. */
export async function remoteCall(target: RemoteTarget, payload: JsonRpcRequest): Promise<JsonRpcResponse> {
	const timeoutMs = target.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	let res: Response;
	try {
		res = await fetch(target.url, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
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
 * A child that exits, or leaves a request unanswered past the timeout, closes
 * the instance and rejects the calls in flight.
 */
export class StdioMcp {
	private readonly child: ReturnType<typeof Bun.spawn>;
	private readonly timeoutMs: number;
	private nextId = 1;
	private readonly pending = new Map<number | string, PendingCall>();
	private buffer = "";
	private closed = false;
	readonly stderrLog: string[] = [];

	private constructor(child: ReturnType<typeof Bun.spawn>, timeoutMs: number) {
		this.child = child;
		this.timeoutMs = timeoutMs;
		this.pump();
	}

	static launch(command: string[], cwd?: string, timeoutMs = DEFAULT_TIMEOUT_MS): StdioMcp {
		if (command.length === 0) throw new Error("refusing to spawn an MCP server with an empty command");
		const [bin, ...args] = command as [string, ...string[]];
		const child = Bun.spawn([bin, ...args], {
			cwd,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		return new StdioMcp(child, timeoutMs);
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
		const replies = (async () => {
			const decoder = new TextDecoder();
			for await (const chunk of stdout as unknown as AsyncIterable<Uint8Array>) {
				this.buffer += decoder.decode(chunk, { stream: true });
				this.drain();
			}
		})();
		const diagnostics = (async () => {
			const decoder = new TextDecoder();
			for await (const chunk of stderr as unknown as AsyncIterable<Uint8Array>) {
				this.stderrLog.push(decoder.decode(chunk, { stream: true }));
				if (this.stderrLog.length > 50) this.stderrLog.shift();
			}
		})();
		void this.closeOnExit(Promise.allSettled([replies, diagnostics]));
	}

	private async closeOnExit(drained: Promise<unknown>): Promise<void> {
		const code = await this.child.exited;
		// A reply written just before the exit is still in the pipe: deliver it before failing the rest.
		await Promise.race([drained, Bun.sleep(EXIT_DRAIN_MS)]);
		const said = this.stderrLog.join("").trim().slice(-500);
		this.shutdown(new Error(`MCP stdio server exited with code ${code}${said ? `: ${said}` : ""}`));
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

	/** `capMs` shortens the server's deadline for this one request. */
	async request(payload: JsonRpcRequest, capMs = Number.POSITIVE_INFINITY): Promise<JsonRpcResponse> {
		if (this.closed) throw new Error("MCP stdio server is closed");
		const id = payload.id;
		const stdin = this.child.stdin;
		if (stdin === undefined || typeof stdin === "number" || stdin === null) {
			throw new Error("MCP stdio server has no writable stdin");
		}
		const { promise, resolve, reject } = Promise.withResolvers<JsonRpcResponse>();
		this.pending.set(id, { resolve, reject });
		// A hung server is killed, not reused: closing also drops any reply it sends late.
		const timeoutMs = Math.min(this.timeoutMs, capMs);
		const timer = setTimeout(() => {
			reject(new Error(`MCP stdio server did not answer ${payload.method} within ${timeoutMs} ms`));
			this.shutdown(new Error(`MCP stdio server closed after ${payload.method} went unanswered`));
		}, timeoutMs);
		try {
			try {
				stdin.write(`${JSON.stringify(payload)}\n`);
			} catch (error) {
				this.shutdown(
					new Error(
						`MCP stdio server could not be written to: ${error instanceof Error ? error.message : String(error)}`,
					),
				);
			}
			return await promise;
		} finally {
			clearTimeout(timer);
			this.pending.delete(id);
		}
	}

	close(): void {
		this.shutdown(new Error("MCP stdio server closed with calls in flight"));
	}

	private shutdown(reason: Error): void {
		if (this.closed) return;
		this.closed = true;
		for (const pending of this.pending.values()) pending.reject(reason);
		this.pending.clear();
		// SIGKILL: a hung server may ignore SIGTERM and would outlive the instance.
		this.child.kill("SIGKILL");
	}
}
