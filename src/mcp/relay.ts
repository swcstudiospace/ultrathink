// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { readBodyPrefix, readBodyText } from "../net/body.ts";
import { createSseParser } from "./sse.ts";
import { getSecurityLogger } from "../../services/ultrathink/security/events.ts";
import { StringValidator } from "../../services/ultrathink/security/validation.ts";
import { isRecord } from "../shared.ts";

export interface RelayAuth {
	header(): Promise<string | undefined>;
	unauthorized(failedHeader: string | undefined): Promise<boolean>;
}

/** Arms an abort deadline: `reinit` for the shared re-initialize, `request` for a message whose caller passes no signal. */
export interface RelayDeadlines {
	arm(label: "reinit" | "request", ms: number): AbortSignal;
}

export interface RelayOptions {
	url: string;
	auth: RelayAuth;
	write: (line: string) => void;
	fetch?: typeof fetch;
	userAgent: string;
	loginHint: string;
	log?: (message: string) => void;
	/** Budget for a message whose caller passes no signal (serve mode); default REQUEST_TIMEOUT_MS. */
	requestTimeoutMs?: number;
	/** Budget for the shared re-initialize after a stale session; default REINIT_TIMEOUT_MS. */
	reinitTimeoutMs?: number;
	/** Source of the abort signals for both budgets; default arms `AbortSignal.timeout(ms)`. */
	deadlines?: RelayDeadlines;
}

interface RateLimit {
	retryAfter?: string;
}

interface Posted {
	response?: Response;
	header: string | undefined;
	sessionUsed: string | undefined;
	rateLimit?: RateLimit;
	/** The fetch failure, when no response arrived; its name is logged, never sent upstream. */
	error?: unknown;
}

type JsonRpc = { id?: unknown; method?: unknown; result?: unknown };

function asRpc(message: unknown): JsonRpc {
	return typeof message === "object" && message !== null && !Array.isArray(message)
		? (message as JsonRpc)
		: {};
}

const RATE_LIMIT_BODY_BYTES = 4096;
const RATE_LIMIT_TEXT = /rate[\s_-]?limit/i;
/** A JSON response or one SSE line larger than this is refused rather than buffered. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** Serve mode has no per-call timer of its own; without this a stalled upstream would pin a task forever. */
const REQUEST_TIMEOUT_MS = 120_000;
/** Every later message waits on the shared re-initialize, so it must settle on its own. */
const REINIT_TIMEOUT_MS = 30_000;
/** Stdin messages relayed at once in serve mode; the reader waits for a free slot before it dispatches the next line. */
const MAX_IN_FLIGHT = 8;

/** Text a request id or method may carry: bounded, and free of control characters. */
const NO_CONTROL = /^[^\x00-\x1f\x7f]*$/;
const ID_TEXT = new StringValidator({ allowEmpty: true, maxLength: 256, pattern: NO_CONTROL });
const METHOD_TEXT = new StringValidator({ allowEmpty: true, maxLength: 128, pattern: NO_CONTROL });

/** The first refused field of one JSON-RPC 2.0 object, or null. A request, a notification and a response are all accepted. */
function refusedEnvelope(message: unknown): { field: string; code: string } | null {
	if (!isRecord(message)) return { field: "message", code: "TYPE_MISMATCH" };
	if (message.jsonrpc !== "2.0") return { field: "jsonrpc", code: "INVALID_VALUE" };
	if (message.method !== undefined) {
		const method = METHOD_TEXT.validate(message.method);
		if (!method.valid) return { field: "method", code: method.errors[0]?.code ?? "INVALID" };
	} else if (!("result" in message) && !("error" in message)) {
		return { field: "message", code: "NOT_A_MESSAGE" };
	}
	if (message.id !== undefined && message.id !== null && typeof message.id !== "number") {
		const id = ID_TEXT.validate(message.id);
		if (!id.valid) return { field: "id", code: id.errors[0]?.code ?? "INVALID" };
	}
	return null;
}

/** A refused message is answered with -32600 only when it awaits an answer: a request, or any value that is not an object. A notification (no id) and a response (result or error) never are. */
function awaitsAnswer(message: unknown): boolean {
	if (!isRecord(message)) return true;
	if ("result" in message || "error" in message) return false;
	return message.id !== undefined;
}

/** The id a -32600 answer echoes: the message's own id when it is a string or a number, otherwise null. */
function answerId(message: unknown): string | number | null {
	if (!isRecord(message)) return null;
	return typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
}

function retryAfterSeconds(headers: Headers, body: string): string | undefined {
	const header = headers.get("retry-after")?.trim();
	if (header) {
		if (/^\d+$/.test(header)) return header;
		const at = Date.parse(header);
		if (!Number.isNaN(at)) return String(Math.max(0, Math.ceil((at - Date.now()) / 1000)));
	}
	return /retry[\s_-]?after\D{0,3}(\d+)/i.exec(body)?.[1];
}

/** 429, or a 401/403 that is really a rate limit. Consumes (bounded) the body of any 401/403/429. */
async function detectRateLimit(response: Response): Promise<RateLimit | undefined> {
	const { status, headers } = response;
	if (status !== 429 && status !== 401 && status !== 403) return undefined;
	const body = await readBodyText(response, RATE_LIMIT_BODY_BYTES).catch(() => "");
	const limited =
		status === 429 ||
		headers.has("retry-after") ||
		headers.get("x-ratelimit-remaining")?.trim() === "0" ||
		RATE_LIMIT_TEXT.test(body);
	return limited ? { retryAfter: retryAfterSeconds(headers, body) } : undefined;
}

export function createRelay(options: RelayOptions): {
	handle(message: unknown, signal?: AbortSignal): Promise<void>;
} {
	const doFetch = options.fetch ?? fetch;
	const log =
		options.log ??
		((): void => {
			// reason: no log sink was given, so relay messages are dropped by design
		});
	const host = new URL(options.url).host;
	/** Upstream session state: the session id and protocol version, the initialize message to replay, and any shared re-initialize in flight. */
	const transport: {
		sessionId?: string;
		protocolVersion?: string;
		initMessage?: unknown;
		reinitializing?: Promise<void>;
	} = {};
	const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
	const reinitTimeoutMs = options.reinitTimeoutMs ?? REINIT_TIMEOUT_MS;
	const deadlines: RelayDeadlines = options.deadlines ?? {
		arm: (_label, ms) => AbortSignal.timeout(ms),
	};

	const post = async (
		message: unknown,
		withSession: boolean,
		signal?: AbortSignal,
	): Promise<Posted> => {
		const header = await options.auth.header();
		const headers: Record<string, string> = {
			Accept: "application/json, text/event-stream",
			"Content-Type": "application/json",
			"User-Agent": options.userAgent,
		};
		if (header !== undefined) headers.Authorization = header;
		const sessionUsed = withSession ? transport.sessionId : undefined;
		if (sessionUsed !== undefined) headers["Mcp-Session-Id"] = sessionUsed;
		if (transport.protocolVersion !== undefined)
			headers["MCP-Protocol-Version"] = transport.protocolVersion;
		try {
			// A redirect would resend the bearer token to wherever it points, so it is an error.
			const response = await doFetch(options.url, {
				method: "POST",
				headers,
				body: JSON.stringify(message),
				signal,
				redirect: "error",
			});
			return { response, header, sessionUsed, rateLimit: await detectRateLimit(response) };
		} catch (error) {
			return { header, sessionUsed, error };
		}
	};

	const postWithAuth = async (
		message: unknown,
		withSession = true,
		signal?: AbortSignal,
	): Promise<Posted> => {
		const first = await post(message, withSession, signal);
		if (first.rateLimit || first.response?.status !== 401) return first;
		if (!(await options.auth.unauthorized(first.header))) return first;
		return post(message, withSession, signal);
	};

	const observe = (
		message: unknown,
		initId: unknown,
		emit: (line: string, message: unknown) => void,
	): void => {
		const rpc = asRpc(message);
		if (
			initId !== undefined &&
			rpc.id === initId &&
			typeof rpc.result === "object" &&
			rpc.result !== null
		) {
			const version = (rpc.result as { protocolVersion?: unknown }).protocolVersion;
			if (typeof version === "string") transport.protocolVersion = version;
		}
		emit(JSON.stringify(message), message);
	};

	const consume = async (
		response: Response,
		initId: unknown,
		emit: (line: string, message: unknown) => void,
		signal?: AbortSignal,
	): Promise<void> => {
		if (response.status === 202 || !response.body) {
			await response.body?.cancel().catch(() => {
				// reason: the body is discarded; a failed cancel leaves nothing the caller can use
			});
			return;
		}
		const type = response.headers.get("content-type") ?? "";
		if (type.includes("text/event-stream")) {
			const parser = createSseParser((data) => {
				let parsed: unknown;
				try {
					parsed = JSON.parse(data);
				} catch {
					log("skipping unparsable SSE payload");
					return;
				}
				observe(parsed, initId, emit);
			}, MAX_BODY_BYTES);
			const reader = response.body.getReader();
			const onAbort = (): void => {
				reader.cancel(signal?.reason).catch(() => {
					// reason: the abort is already in progress; a failed cancel adds nothing the caller can act on
				});
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			const decoder = new TextDecoder();
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (signal?.aborted) throw new Error("aborted");
					if (done) break;
					parser.push(decoder.decode(value, { stream: true }));
				}
			} finally {
				signal?.removeEventListener("abort", onAbort);
				await reader.cancel().catch(() => {
					// reason: releasing the reader in finally; a cancel failure must not replace the read result
				});
				reader.releaseLock();
			}
			parser.push(decoder.decode());
			parser.end();
			return;
		}
		const body = await readBodyPrefix(response, MAX_BODY_BYTES, signal);
		if (!body.complete) throw new Error("response too large");
		if (body.text.trim() === "") return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(body.text);
		} catch {
			log("skipping unparsable JSON response");
			return;
		}
		for (const item of Array.isArray(parsed) ? parsed : [parsed]) observe(item, initId, emit);
	};

	const reinitialize = async (): Promise<void> => {
		// Restored when this attempt fails: the next request then gets a 404 again and retries, where a request without a
		// session id would be refused for good.
		const stale = transport.sessionId;
		if (transport.initMessage === undefined) {
			transport.sessionId = undefined;
			return;
		}
		const signal = deadlines.arm("reinit", reinitTimeoutMs);
		const posted = await postWithAuth(transport.initMessage, false, signal);
		if (!posted.response?.ok) {
			log(
				`re-initialize failed: ${posted.response ? `HTTP ${posted.response.status}` : "unreachable"}`,
			);
			await posted.response?.body?.cancel().catch(() => {
				// reason: the failed response body is discarded; the failure is logged above
			});
			transport.sessionId = stale;
			return;
		}
		transport.sessionId = posted.response.headers.get("mcp-session-id") ?? undefined;
		try {
			await consume(
				posted.response,
				asRpc(transport.initMessage).id,
				() => {
					// reason: replayed re-initialize messages are not forwarded; only the session id is kept
				},
				signal,
			);
		} catch {
			log(`re-initialize failed: ${signal.aborted ? "timed out" : "stream failed"}`);
			transport.sessionId = stale;
			return;
		}
		const notified = await postWithAuth(
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			true,
			signal,
		);
		await notified.response?.body?.cancel().catch(() => {
			// reason: the notification has no reply; its response body is discarded
		});
	};

	const writeError = (id: unknown, code: number, message: string): void => {
		options.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
	};

	/** Every request in the message is owed exactly one answer: an error for each id still without one. */
	const failUnanswered = (
		requestIds: ReadonlySet<unknown>,
		answered: ReadonlySet<unknown>,
		code: number,
		message: string,
	): void => {
		for (const id of requestIds) if (!answered.has(id)) writeError(id, code, message);
	};

	const relay = async (
		message: unknown,
		rpc: JsonRpc,
		requestIds: ReadonlySet<unknown>,
		emit: (line: string, reply: unknown) => void,
		answered: ReadonlySet<unknown>,
		signal: AbortSignal,
	): Promise<void> => {
		// Only a posted request is owed an answer: a notification/response post that fails upstream errors nobody.
		const isRequest =
			typeof rpc.method === "string" && rpc.id !== undefined && rpc.id !== null;
		const fail = (code: number, text: string): void => {
			if (isRequest) failUnanswered(requestIds, answered, code, text);
		};
		const isInitialize = rpc.method === "initialize";
		if (isInitialize) transport.initMessage = message;
		else if (transport.reinitializing) await transport.reinitializing;
		let posted = await postWithAuth(message, true, signal);
		if (posted.response?.status === 404 && posted.sessionUsed !== undefined && !isInitialize) {
			await posted.response.body?.cancel().catch(() => {
				// reason: the 404 body is discarded; the retry below sends the request again
			});
			if (posted.sessionUsed === transport.sessionId) {
				transport.reinitializing ??= reinitialize().finally(() => {
					transport.reinitializing = undefined;
				});
			}
			if (transport.reinitializing) await transport.reinitializing;
			posted = await postWithAuth(message, true, signal);
		}
		const response = posted.response;
		if (!response) {
			const name = posted.error instanceof Error ? posted.error.name : "unknown";
			log(`upstream unreachable (${String(rpc.method ?? "response")}): ${name}`);
			fail(-32000, "upstream unreachable");
			return;
		}
		if (posted.rateLimit) {
			const { retryAfter } = posted.rateLimit;
			log(`upstream rate limited (HTTP ${response.status})`);
			fail(-32029, `${host} rate limited${retryAfter ? `; retry after ${retryAfter}s` : ""}`);
			return;
		}
		if (response.status === 401) {
			log("upstream authentication required");
			fail(-32001, `${host} MCP authentication required: ${options.loginHint}`);
			return;
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {
				// reason: the error body is discarded; the HTTP status is logged and reported below
			});
			log(`upstream HTTP ${response.status}`);
			fail(-32000, `upstream HTTP ${response.status}`);
			return;
		}
		if (isInitialize) {
			const captured = response.headers.get("mcp-session-id");
			if (captured) transport.sessionId = captured;
		}
		try {
			await consume(response, isInitialize ? rpc.id : undefined, emit, signal);
		} catch (error) {
			log(`upstream stream failed: ${error instanceof Error ? error.message : String(error)}`);
			fail(-32000, "upstream unreachable");
			return;
		}
		if (response.status !== 202) fail(-32000, "upstream closed stream before response");
	};

	const refuse = (message: unknown, refusal: { field: string; code: string }): void => {
		getSecurityLogger().logValidationFailure({
			source: "mcp_relay",
			resource: "message",
			details: refusal,
		});
		if (awaitsAnswer(message)) writeError(answerId(message), -32600, "invalid request");
	};

	const forward = async (message: unknown, signal?: AbortSignal): Promise<void> => {
		const rpc = asRpc(message);
		// Every id-bearing request in the message, alone or in a batch, is owed exactly one answer.
		const requestIds = new Set<unknown>();
		for (const item of Array.isArray(message) ? message : [message]) {
			const { id, method } = asRpc(item);
			if (id !== undefined && id !== null && typeof method === "string") requestIds.add(id);
		}
		const answered = new Set<unknown>();
		const emit = (line: string, reply: unknown): void => {
			const out = asRpc(reply) as JsonRpc & { error?: unknown };
			if (requestIds.has(out.id) && out.method === undefined && ("result" in out || "error" in out))
				answered.add(out.id);
			options.write(line);
		};
		try {
			await relay(
				message,
				rpc,
				requestIds,
				emit,
				answered,
				signal ?? deadlines.arm("request", requestTimeoutMs),
			);
		} catch (error) {
			log("relay error");
			const text = `relay error: ${error instanceof Error ? error.message : String(error)}`;
			failUnanswered(requestIds, answered, -32603, text);
		}
	};

	return {
		async handle(message: unknown, signal?: AbortSignal): Promise<void> {
			if (!Array.isArray(message)) {
				const refusal = refusedEnvelope(message);
				if (refusal !== null) {
					refuse(message, refusal);
					return;
				}
				await forward(message, signal);
				return;
			}
			if (message.length === 0) {
				refuse(message, { field: "batch", code: "EMPTY" });
				return;
			}
			// Each item is judged alone: a refused item is answered, and the valid items are still forwarded.
			const valid: unknown[] = [];
			for (const item of message) {
				const refusal = refusedEnvelope(item);
				if (refusal === null) valid.push(item);
				else refuse(item, refusal);
			}
			// Forward each item on its own post: one item's upstream failure never errors another item's id.
			for (const item of valid) await forward(item, signal);
		},
	};
}

export async function runStdioRelay(
	options: Omit<RelayOptions, "write"> & { maxLineChars?: number },
	input: ReadableStream<Uint8Array> = Bun.stdin.stream(),
	output: (line: string) => void = (line) => {
		process.stdout.write(`${line}\n`);
	},
): Promise<void> {
	const relay = createRelay({ ...options, write: output });
	const maxLineChars = options.maxLineChars ?? MAX_BODY_BYTES;
	const inFlight = new Set<Promise<void>>();
	const dispatch = async (line: string): Promise<void> => {
		if (line.trim() === "") return;
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			getSecurityLogger().logValidationFailure({
				source: "mcp_relay",
				resource: "stdio",
				details: { field: "line", code: "PARSE_ERROR" },
			});
			output(
				JSON.stringify({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error" },
				}),
			);
			return;
		}
		// The reader waits for a free slot, so a flood of stdin lines cannot start an unbounded number of upstream requests.
		while (inFlight.size >= MAX_IN_FLIGHT) await Promise.race(inFlight);
		const task = relay.handle(message).catch((error: unknown) => {
			options.log?.(
				`relay handler failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
		inFlight.add(task);
		void task.finally(() => inFlight.delete(task));
	};
	// A line past the cap is refused whole. Its remainder is discarded up to the next newline, so buffering stays bounded.
	const refuseLong = (): void => {
		getSecurityLogger().logValidationFailure({
			source: "mcp_relay",
			resource: "stdio",
			details: { field: "line", code: "TOO_LONG" },
		});
		output(
			JSON.stringify({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32600, message: "invalid request" },
			}),
		);
	};
	const decoder = new TextDecoder();
	let buffer = "";
	let discarding = false;
	for await (const chunk of input) {
		buffer += decoder.decode(chunk, { stream: true });
		let index = buffer.indexOf("\n");
		while (index !== -1) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (discarding) discarding = false;
			else if (line.length > maxLineChars) refuseLong();
			else await dispatch(line);
			index = buffer.indexOf("\n");
		}
		if (discarding) buffer = "";
		else if (buffer.length > maxLineChars) {
			refuseLong();
			buffer = "";
			discarding = true;
		}
	}
	buffer += decoder.decode();
	if (discarding) buffer = "";
	else if (buffer.length > maxLineChars) refuseLong();
	else await dispatch(buffer);
	while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
