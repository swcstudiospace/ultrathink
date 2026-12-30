// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Control-plane <-> review-worker protocol (Phase 170): one newline-delimited JSON request per Unix
 * socket connection. The worker holds no GitHub token and no database; it receives a self-contained
 * review bundle (diff, file texts, gates, ledger) and returns the pipeline outcome. Socket-directory
 * permissions are the access control (the unit sets a 0750 runtime dir shared by the two service
 * users); messages are size-capped and version-checked either way.
 */
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { dirname } from "node:path";
import type { ReviewPipelineInput, ReviewPipelineOutcome } from "./review-pipeline.ts";
import type { FixPipelineInput, FixPipelineOutcome } from "./fix-pipeline.ts";

export const WORKER_PROTOCOL_VERSION = 1;

/** Hard cap on one protocol message; a bundle past this is refused, never partially read. */
const MAX_WORKER_MESSAGE_BYTES = 16 * 1024 * 1024;

/**
 * Optional per-request review model selection. This is an additive field on protocol
 * version 1: a client that predates it omits the field and keeps the worker server
 * defaults. Values are shape-checked here; the worker re-checks them against the model
 * allowlist before any model runs.
 */
export interface WorkerModelSelection {
	model?: string;
	fallbackModel?: string;
}

export interface WorkerReviewRequest {
	version: typeof WORKER_PROTOCOL_VERSION;
	id: string;
	type: "review";
	jobId: string;
	input: ReviewPipelineInput;
	modelSelection?: WorkerModelSelection;
}

export interface WorkerFixRequest {
	version: typeof WORKER_PROTOCOL_VERSION;
	id: string;
	type: "fix";
	jobId: string;
	input: FixPipelineInput;
	modelSelection?: WorkerModelSelection;
}

export type WorkerRequest = WorkerReviewRequest | WorkerFixRequest;

type WorkerResponse =
	| {
			version: typeof WORKER_PROTOCOL_VERSION;
			id: string;
			ok: true;
			outcome: ReviewPipelineOutcome | FixPipelineOutcome;
	  }
	| { version: typeof WORKER_PROTOCOL_VERSION; id: string; ok: false; error: string };

class WorkerProtocolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkerProtocolError";
	}
}

function encodeMessage(value: unknown): string {
	const line = `${JSON.stringify(value)}\n`;
	if (Buffer.byteLength(line) > MAX_WORKER_MESSAGE_BYTES) {
		throw new WorkerProtocolError("worker message exceeds the size cap");
	}
	return line;
}

function parseLine(line: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		throw new WorkerProtocolError("worker message is not JSON");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new WorkerProtocolError("worker message is not a JSON object");
	}
	return value as Record<string, unknown>;
}

/**
 * Shape-checks the optional model selection and trims its values. The allowlist itself is
 * enforced by the worker, so an unknown model id is well-shaped here and still fails closed
 * there before any model runs.
 */
function parseModelSelection(value: unknown): WorkerModelSelection | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new WorkerProtocolError("worker request modelSelection is malformed");
	}
	const record = value as Record<string, unknown>;
	if (Object.keys(record).some((key) => key !== "model" && key !== "fallbackModel")) {
		throw new WorkerProtocolError("worker request modelSelection is malformed");
	}
	const selection: WorkerModelSelection = {};
	if (record.model !== undefined) {
		if (typeof record.model !== "string" || record.model.trim() === "") {
			throw new WorkerProtocolError("worker request modelSelection is malformed");
		}
		selection.model = record.model.trim();
	}
	if (record.fallbackModel !== undefined) {
		if (typeof record.fallbackModel !== "string" || record.fallbackModel.trim() === "") {
			throw new WorkerProtocolError("worker request modelSelection is malformed");
		}
		selection.fallbackModel = record.fallbackModel.trim();
	}
	return selection;
}

/** Validates the request envelope. Bundle contents are judged by the pipelines, never trusted here. */
export function parseWorkerRequest(line: string): WorkerRequest {
	const record = parseLine(line);
	if (
		record.version !== WORKER_PROTOCOL_VERSION ||
		(record.type !== "review" && record.type !== "fix")
	) {
		throw new WorkerProtocolError("unsupported worker request");
	}
	if (
		typeof record.id !== "string" ||
		!record.id ||
		typeof record.jobId !== "string" ||
		!record.jobId
	) {
		throw new WorkerProtocolError("worker request has no id or jobId");
	}
	if (typeof record.input !== "object" || record.input === null || Array.isArray(record.input)) {
		throw new WorkerProtocolError("worker request has no input bundle");
	}
	const modelSelection = parseModelSelection(record.modelSelection);
	return {
		...(record as unknown as WorkerRequest),
		...(modelSelection === undefined ? {} : { modelSelection }),
	};
}

function parseWorkerResponse(line: string): WorkerResponse {
	const record = parseLine(line);
	if (record.version !== WORKER_PROTOCOL_VERSION || typeof record.id !== "string") {
		throw new WorkerProtocolError("unsupported worker response");
	}
	if (record.ok !== true && record.ok !== false) {
		throw new WorkerProtocolError("worker response has no ok flag");
	}
	return record as unknown as WorkerResponse;
}

export interface WorkerServer {
	listen(): Promise<void>;
	close(): Promise<void>;
}

/** The worker side: serves review requests on `socketPath`, one connection per job. */
export function createWorkerServer(deps: {
	socketPath: string;
	runReview: (
		input: ReviewPipelineInput,
		modelSelection?: WorkerModelSelection,
	) => Promise<ReviewPipelineOutcome>;
	runFix?: (
		input: FixPipelineInput,
		modelSelection?: WorkerModelSelection,
	) => Promise<FixPipelineOutcome>;
}): WorkerServer {
	const server: Server = createServer((socket) => {
		let buffer = "";
		let answered = false;
		socket.on("data", (chunk: Buffer) => {
			if (answered) return;
			buffer += chunk.toString("utf8");
			if (Buffer.byteLength(buffer) > MAX_WORKER_MESSAGE_BYTES) {
				answered = true;
				socket.end(
					encodeMessage({
						version: WORKER_PROTOCOL_VERSION,
						id: "unknown",
						ok: false,
						error: "message_too_large",
					}),
				);
				return;
			}
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			answered = true;
			const line = buffer.slice(0, newline);
			void (async () => {
				let requestId = "unknown";
				try {
					const request = parseWorkerRequest(line);
					requestId = request.id;
					const outcome =
						request.type === "review"
							? await deps.runReview(request.input, request.modelSelection)
							: deps.runFix
								? await deps.runFix(request.input, request.modelSelection)
								: { status: "failed" as const, error: "fix_not_supported" };
					socket.end(
						encodeMessage({
							version: WORKER_PROTOCOL_VERSION,
							id: request.id,
							ok: true,
							outcome,
						}),
					);
				} catch {
					socket.end(
						encodeMessage({
							version: WORKER_PROTOCOL_VERSION,
							id: requestId,
							ok: false,
							error: "worker_failed",
						}),
					);
				}
			})();
		});
		socket.on("error", () => {
			// reason: a broken client connection must not take the worker down with it.
		});
	});
	return {
		listen(): Promise<void> {
			return new Promise((resolve, reject) => {
				mkdirSync(dirname(deps.socketPath), { recursive: true });
				if (existsSync(deps.socketPath)) unlinkSync(deps.socketPath);
				server.once("error", reject);
				server.listen(deps.socketPath, () => {
					server.removeListener("error", reject);
					chmodSync(deps.socketPath, 0o660);
					resolve();
				});
			});
		},
		close(): Promise<void> {
			return new Promise((resolve) => {
				server.close(() => {
					if (existsSync(deps.socketPath)) unlinkSync(deps.socketPath);
					resolve();
				});
			});
		},
	};
}

async function dispatchWorkerJob<T>(input: {
	socketPath: string;
	request: WorkerRequest;
	timeoutMs?: number;
	signal?: AbortSignal;
}): Promise<T> {
	const timeoutMs = input.timeoutMs ?? 900_000;
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const socket = createConnection(input.socketPath);
	let buffer = "";
	const timer = setTimeout(() => {
		socket.destroy();
		reject(new WorkerProtocolError("worker dispatch timed out"));
	}, timeoutMs);
	const abort = (): void => {
		clearTimeout(timer);
		socket.destroy();
		reject(new WorkerProtocolError("worker dispatch aborted"));
	};
	input.signal?.addEventListener("abort", abort, { once: true });
	if (input.signal?.aborted) abort();
	socket.on("connect", () => {
		socket.write(encodeMessage(input.request));
	});
	socket.on("data", (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		if (Buffer.byteLength(buffer) > MAX_WORKER_MESSAGE_BYTES) {
			clearTimeout(timer);
			socket.destroy();
			reject(new WorkerProtocolError("worker response exceeds the size cap"));
			return;
		}
		const newline = buffer.indexOf("\n");
		if (newline === -1) return;
		clearTimeout(timer);
		socket.end();
		try {
			const response = parseWorkerResponse(buffer.slice(0, newline));
			if (response.id !== input.request.id) {
				reject(new WorkerProtocolError("worker response id does not match the request"));
			} else if (!response.ok) {
				reject(new WorkerProtocolError(`worker failed: ${response.error}`));
			} else {
				resolve(response.outcome as T);
			}
		} catch (error) {
			reject(error instanceof Error ? error : new WorkerProtocolError("worker response invalid"));
		}
	});
	socket.on("error", (error) => {
		clearTimeout(timer);
		reject(new WorkerProtocolError(`worker dispatch failed: ${error.name}`));
	});
	return promise;
}

/** The control-plane side: sends one review bundle and waits for the matching outcome. */
export async function dispatchReviewJob(input: {
	socketPath: string;
	request: WorkerReviewRequest;
	timeoutMs?: number;
	signal?: AbortSignal;
}): Promise<ReviewPipelineOutcome> {
	return dispatchWorkerJob<ReviewPipelineOutcome>(input);
}

/** The control-plane side: sends one fix bundle and waits for the matching outcome. */
export async function dispatchFixJob(input: {
	socketPath: string;
	request: WorkerFixRequest;
	timeoutMs?: number;
	signal?: AbortSignal;
}): Promise<FixPipelineOutcome> {
	return dispatchWorkerJob<FixPipelineOutcome>(input);
}
