// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Decision logic for the always-on prompt hook. Pure: no SDK imports, no I/O.
 * The server part adapts the OpenCode session prompt event, the MCP caller
 * and ctx.storage to the small interfaces below; everything testable lives
 * here so it can be exercised without a host.
 *
 * The hook is not exactly-once: the host may deliver the same prompt more
 * than once, so handling dedupes by messageID through storage and stamps
 * the event metadata. Appends only ever extend `prompt.text` at the end,
 * which keeps every mention offset in the original text valid.
 */

export type UltrathinkStatus = "planned" | "running" | "failed" | "invalid" | "skipped" | "needs-model";

export interface UltrathinkStamp {
	sessionId?: string;
	status: string;
}

/** The mutable slice of the session prompt event the hook reads and edits. */
export interface PromptHookEvent {
	readonly messageID: string;
	prompt: { text: string };
	metadata?: Record<string, unknown>;
}

export interface PromptHookCaller {
	call(tool: string, args: Record<string, unknown>): Promise<string>;
}

export interface PromptHookStorage {
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<void>;
}

export interface PromptHookDeps {
	caller: PromptHookCaller;
	storage: PromptHookStorage;
	/** True when tools/list advertised ultrathink_uplift (server planning). */
	hasUplift: boolean;
	maxResultPolls?: number;
	resultWaitSeconds?: number;
}

export type PromptHookOutcome =
	| { action: "skipped"; reason: "stamped" | "template" | "empty" | "duplicate" }
	| { action: "planned"; sessionId: string }
	| { action: "client-started"; sessionId: string }
	| { action: "failed"; sessionId?: string; status: string };

/** Bounded polling: at most this many ultrathink_result calls per prompt. */
export const MAX_RESULT_POLLS = 4;
/** Each result call may long-poll server-side for at most this long. */
export const RESULT_WAIT_SECONDS = 20;

export const METADATA_KEY = "ultrathink";

/**
 * Prefixes of the plugin's own command templates (see COMMANDS in
 * server.ts). A prompt whose text is a rendered command template starts
 * with one of these; the hook must not plan its own commands again.
 */
export const COMMAND_TEMPLATE_PREFIXES: readonly string[] = [
	"Plan the following request with the ultrathink tools.",
	"Using the ultrathink tools, show the newest planned session's diagram, tree, or node",
	"Using the ultrathink tools, show the newest planned session with its diagram and status.",
	"Using the ultrathink tools, report the planning mode, ceilings, and recent sessions.",
	"Answer the following message directly without planning:",
];

/** Status lines ultrathink_result returns as plain text while not planned. */
const RESULT_STATUS_LINES: ReadonlyArray<{ prefix: string; status: UltrathinkStatus }> = [
	{ prefix: "The plan is still being prepared.", status: "running" },
	{ prefix: "This session is driven by the chat model and is not finished", status: "running" },
	{ prefix: "Planning failed", status: "failed" },
	{ prefix: "The planner produced an incomplete plan", status: "invalid" },
	{ prefix: "Planning was skipped", status: "skipped" },
];

export function readStamp(metadata: Record<string, unknown> | undefined): UltrathinkStamp | undefined {
	if (metadata === undefined) return undefined;
	const raw = metadata[METADATA_KEY];
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const status = (raw as Record<string, unknown>)["status"];
	if (typeof status !== "string" || status === "") return undefined;
	const sessionId = (raw as Record<string, unknown>)["sessionId"];
	return typeof sessionId === "string" && sessionId !== ""
		? { sessionId, status }
		: { status };
}

/** True when the event already carries an ultrathink stamp, whatever it says. */
export function hasUltrathinkStamp(metadata: Record<string, unknown> | undefined): boolean {
	return readStamp(metadata) !== undefined;
}

export function isCommandTemplateText(
	text: string,
	prefixes: readonly string[] = COMMAND_TEMPLATE_PREFIXES,
): boolean {
	const trimmed = text.trim();
	return prefixes.some((prefix) => trimmed === prefix || trimmed.startsWith(prefix));
}

export function shouldSkip(input: {
	text: string;
	metadata?: Record<string, unknown>;
	templatePrefixes?: readonly string[];
}): boolean {
	if (hasUltrathinkStamp(input.metadata)) return true;
	if (input.text.trim() === "") return true;
	return isCommandTemplateText(input.text, input.templatePrefixes);
}

export function skipReason(input: {
	text: string;
	metadata?: Record<string, unknown>;
	templatePrefixes?: readonly string[];
}): "stamped" | "template" | "empty" | undefined {
	if (hasUltrathinkStamp(input.metadata)) return "stamped";
	if (input.text.trim() === "") return "empty";
	if (isCommandTemplateText(input.text, input.templatePrefixes)) return "template";
	return undefined;
}

export function dedupeKey(messageID: string): string {
	return `ultrathink-hook:${messageID}`;
}

/** Parse the JSON text of an ultrathink_uplift / ultrathink_plan start result. */
export function parseStartResult(text: string): { sessionId: string; status: string } | undefined {
	const parsed = parseJsonObject(text);
	if (parsed === undefined) return undefined;
	const sessionId = parsed["sessionId"];
	const status = parsed["status"];
	if (typeof sessionId !== "string" || sessionId === "") return undefined;
	return { sessionId, status: typeof status === "string" && status !== "" ? status : "running" };
}

/** Classify the text of an ultrathink_result call. Anything unrecognized is the plan itself. */
export function parseResultText(text: string): { status: UltrathinkStatus; planText: string } {
	const parsed = parseJsonObject(text);
	if (parsed !== undefined && typeof parsed["status"] === "string") {
		const status = parsed["status"] as UltrathinkStatus;
		const planText = typeof parsed["text"] === "string" ? (parsed["text"] as string) : text;
		return { status, planText: status === "planned" ? planText : "" };
	}
	const trimmed = text.trim();
	for (const line of RESULT_STATUS_LINES) {
		if (trimmed.startsWith(line.prefix)) return { status: line.status, planText: "" };
	}
	return { status: "planned", planText: text };
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value === "object" && value !== null && !Array.isArray(value)) {
			return value as Record<string, unknown>;
		}
	} catch {
		// Not JSON: callers fall back to the plain-text shapes.
	}
	return undefined;
}

/** The suffix for a finished server plan. Append-only: never edit the original text. */
export function buildPlanAppend(sessionId: string, planText: string): string {
	return `\n\n---\n\nUltrathink plan (session ${sessionId}):\n\n${planText}`;
}

/**
 * The suffix for client-driven planning: the session is already started, so
 * the instruction carries the sessionId and tells the session model to run
 * the pending/show/answer loop from SKILL.md instead of starting over.
 */
export function buildClientInstruction(sessionId: string): string {
	return [
		"",
		"",
		"---",
		"",
		`Ultrathink planning has been started for this request (session ${sessionId}). Do not call ultrathink_plan or ultrathink_uplift again for it, and do not invent another sessionId. Run the client-driven loop from the ultrathink skill (SKILL.md): while the status is needs-model, call ultrathink_pending with sessionId "${sessionId}", then for each pending key call ultrathink_show with that sessionId and key, write the answer its system text asks for, and send it with ultrathink_answer using the same sessionId, the key and the answer. When every key is answered, call ultrathink_plan again with the same sessionId and the same prompt. When the status is planned, call ultrathink_result with that sessionId, and ultrathink_graph once with the same sessionId besides it. Then show the plan's wave tree first, unchanged, in a code block (and its mermaid diagram too only if your interface renders Mermaid), ask the questions in the plan that matter or state the defaults you assume for the rest, and carry out the plan.`,
	].join("\n");
}

export function buildAppend(input:
	| { mode: "server"; sessionId: string; planText: string }
	| { mode: "client"; sessionId: string }): string {
	return input.mode === "server"
		? buildPlanAppend(input.sessionId, input.planText)
		: buildClientInstruction(input.sessionId);
}

function stamp(event: PromptHookEvent, value: UltrathinkStamp): void {
	event.metadata = { ...(event.metadata ?? {}), [METADATA_KEY]: { ...value } };
}

function isTerminal(status: string): boolean {
	return status === "failed" || status === "invalid" || status === "skipped";
}

/**
 * Handle one admitted prompt. Fail-open: any MCP or storage failure before
 * the append leaves `prompt.text` untouched and stamps status "failed".
 */
export async function handlePromptHook(
	event: PromptHookEvent,
	deps: PromptHookDeps,
): Promise<PromptHookOutcome> {
	const reason = skipReason({ text: event.prompt.text, metadata: event.metadata });
	if (reason !== undefined) return { action: "skipped", reason };

	const key = dedupeKey(event.messageID);
	let sessionId: string | undefined;
	try {
		const seen = await deps.storage.get(key);
		if (seen !== undefined && seen !== null) return { action: "skipped", reason: "duplicate" };

		const promptText = event.prompt.text;
		if (deps.hasUplift) {
			const start = parseStartResult(await deps.caller.call("ultrathink_uplift", { prompt: promptText }));
			if (start === undefined) throw new Error("ultrathink_uplift returned no sessionId");
			sessionId = start.sessionId;
			if (isTerminal(start.status)) {
				stamp(event, { sessionId, status: start.status });
				await deps.storage.set(key, { sessionId, status: start.status });
				return { action: "failed", sessionId, status: start.status };
			}
			const maxPolls = deps.maxResultPolls ?? MAX_RESULT_POLLS;
			const waitSeconds = deps.resultWaitSeconds ?? RESULT_WAIT_SECONDS;
			for (let poll = 0; poll < maxPolls; poll++) {
				const result = parseResultText(
					await deps.caller.call("ultrathink_result", { sessionId, waitSeconds }),
				);
				if (result.status === "planned") {
					event.prompt.text = promptText + buildAppend({ mode: "server", sessionId, planText: result.planText });
					stamp(event, { sessionId, status: "planned" });
					await deps.storage.set(key, { sessionId, status: "planned" });
					return { action: "planned", sessionId };
				}
				if (isTerminal(result.status)) {
					stamp(event, { sessionId, status: result.status });
					await deps.storage.set(key, { sessionId, status: result.status });
					return { action: "failed", sessionId, status: result.status };
				}
			}
			throw new Error(`ultrathink plan ${sessionId} still running after ${maxPolls} result polls`);
		}

		const start = parseStartResult(await deps.caller.call("ultrathink_plan", { prompt: promptText }));
		if (start === undefined) throw new Error("ultrathink_plan returned no sessionId");
		sessionId = start.sessionId;
		if (isTerminal(start.status)) {
			stamp(event, { sessionId, status: start.status });
			await deps.storage.set(key, { sessionId, status: start.status });
			return { action: "failed", sessionId, status: start.status };
		}
		event.prompt.text = promptText + buildAppend({ mode: "client", sessionId });
		stamp(event, { sessionId, status: start.status });
		await deps.storage.set(key, { sessionId, status: start.status });
		return { action: "client-started", sessionId };
	} catch {
		stamp(event, sessionId === undefined ? { status: "failed" } : { sessionId, status: "failed" });
		try {
			await deps.storage.set(key, sessionId === undefined ? { status: "failed" } : { sessionId, status: "failed" });
		} catch {
			// Storage is best-effort on the failure path; the metadata stamp already dedupes this event.
		}
		return { action: "failed", ...(sessionId === undefined ? {} : { sessionId }), status: "failed" };
	}
}
