// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Ultrathink's tool receipts (CF-LEDGER tool.receipt): what its MCP dispatcher reports about each call it ran. Only
 * digests and argument key names leave the host, never arguments or results.
 *
 * Off unless `SUBSTRATE_CAPTURE_TOOLS` is on and `SUBSTRATE_URL` is set (`SUBSTRATE_DISABLED=1` wins). Reports are
 * sent without being awaited; at most {@link MAX_IN_FLIGHT} are open at once and the rest are counted as dropped.
 */
import { createHash, randomUUID } from "node:crypto";
import { redactSecrets } from "../redact.ts";
import { checkServiceUrl } from "../net/safe-url.ts";
import { resolveSubstrate } from "./brief.ts";
import { hostToEventSurface, hostToSurface, resolveSubstrateToken } from "./surface.ts";

const DEFAULT_TIMEOUT_MS = 1500;
const MAX_IN_FLIGHT = 64;
/** The server's capture bounds. */
const MAX_ID = 200;
const MAX_ARG_KEYS = 64;
const MAX_KEY = 100;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

interface ToolCallCapture {
	call_id: string;
	tool: string;
	outcome: "ok" | "error";
	started_at: string;
	duration_ms: number;
	args_digest: string;
	args_keys: string[];
	result_digest?: string;
}

export interface ReceiptSink {
	/** Never throws and never waits. */
	offer(sessionId: string, capture: ToolCallCapture): void;
	/** Reports not sent or not accepted. */
	dropped(): number;
}

/** Key-sorted JSON, the form Substrate digests arguments in. */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const entries = Object.entries(value)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

const digest = (value: unknown): string =>
	createHash("sha256")
		.update(canonicalJson(value ?? null))
		.digest("hex");

/** One finished dispatcher call. */
export interface DispatchedCall {
	tool: string;
	args: Record<string, unknown>;
	/** The client's own id for the call, so its harness receipt can be matched to this one. */
	callId?: unknown;
	/** The planning session the call is about. */
	sessionId?: unknown;
	ok: boolean;
	result?: unknown;
	startedAt: number;
	endedAt: number;
}

const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** Calls about no planning session share one ledger session per process. */
const processSession = randomUUID();

/** Offers the call's receipt. Never throws: a receipt that cannot be built is left out. */
export function offerReceipt(sink: ReceiptSink | undefined, call: DispatchedCall): void {
	if (!sink) return;
	try {
		const { callId, sessionId } = call;
		sink.offer(
			`ultrathink:${typeof sessionId === "string" && SESSION_ID.test(sessionId) ? sessionId : processSession}`,
			{
				call_id:
					typeof callId === "string" && callId !== "" && callId.length <= MAX_ID
						? callId
						: randomUUID(),
				tool: call.tool,
				outcome: call.ok ? "ok" : "error",
				started_at: new Date(call.startedAt).toISOString(),
				duration_ms: Math.min(MAX_DURATION_MS, Math.max(0, call.endedAt - call.startedAt)),
				args_digest: digest(call.args),
				args_keys: Object.keys(call.args)
					.sort()
					.slice(0, MAX_ARG_KEYS)
					.map((key) => redactSecrets(key).slice(0, MAX_KEY) || "?"),
				...(call.result === undefined ? {} : { result_digest: digest(call.result) }),
			},
		);
	} catch {
		// reason: capture never affects the tool call it reports
	}
}

/** The sink, or undefined while capture is off. */
export function createReceiptSink(
	env: Record<string, string | undefined>,
	fetchImpl: typeof fetch = fetch,
): ReceiptSink | undefined {
	if (!/^(?:1|true|yes|on)$/i.test(env.SUBSTRATE_CAPTURE_TOOLS?.trim() ?? "")) return undefined;
	const target = resolveSubstrate(env, "");
	if (!target) return undefined;
	const base = checkServiceUrl(target.url);
	if (!base.ok) return undefined;
	const host = env.ULTRATHINK_HOST?.trim() || undefined;
	const token = resolveSubstrateToken(env, hostToSurface(host));
	const timeout = Number(env.SUBSTRATE_TIMEOUT_MS);
	const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
	let inFlight = 0;
	let dropped = 0;

	const post = async (sessionId: string, capture: ToolCallCapture): Promise<void> => {
		try {
			const response = await fetchImpl(`${base.url}/events`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(token ? { authorization: `Bearer ${token}` } : {}),
				},
				body: JSON.stringify({
					kind: "tool.call",
					actor: "agent",
					surface: hostToEventSurface(host),
					session_id: sessionId,
					summary: `${capture.tool} ${capture.outcome} in ${capture.duration_ms} ms`,
					payload: { action: "tool.receipt", ...capture },
				}),
				signal: AbortSignal.timeout(timeoutMs),
				// A redirect would resend the bearer wherever it points.
				redirect: "error",
			});
			if (!response.ok) dropped++;
			await response.body?.cancel();
		} catch {
			dropped++;
		} finally {
			inFlight--;
		}
	};

	return {
		offer(sessionId, capture) {
			if (inFlight >= MAX_IN_FLIGHT) {
				dropped++;
				return;
			}
			inFlight++;
			void post(sessionId, capture);
		},
		dropped: () => dropped,
	};
}
