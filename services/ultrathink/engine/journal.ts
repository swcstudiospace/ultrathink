// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	type PendingRequest,
	checkRecord,
	journalDir,
	listPending,
	readMeta,
	runGrokbotPlan,
	storeAnswer,
	writeMeta,
} from "../../../src/host/grokbot.ts";
import { readSession } from "../../../src/claude/state.ts";
import type { planPrompt } from "../../../src/host/plan.ts";
import {
	latestTransitionMs,
	readSessionTransitions,
	replaySessionStatus,
} from "../../../src/host/session-transitions.ts";
import { currentRequestContext } from "../obs/context.ts";
import { recordJournalSessionPrompt } from "./prompt-store.ts";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const SESSION_CONFLICT_MESSAGE =
	"session already holds a different original prompt; use a new session id";
const DEBOUNCE_MS = 20;
const REDACTED_STATE = "[state]";

export interface JournalOptions {
	stateDir: string;
	/** The longest accepted prompt in characters; 0 means no limit. */
	maxPromptChars: number;
	maxAnswerChars: number;
	/** Plugin entry point; defaults to `planPrompt`. A test seam, never a behavior switch. */
	plan?: typeof planPrompt;
}

export interface PendingView {
	key: string;
	stage: string;
	nodeId?: string;
	nodeKind?: string;
	nodeTitle?: string;
}

export interface PlanView {
	sessionId: string;
	status: "needs-model" | "planned" | "invalid" | "skipped" | "abandoned";
	pending: PendingView[];
}

export interface SessionView {
	sessionId: string;
	status: string;
	pendingCount: number;
	pending: PendingView[];
}

export interface RequestView {
	key: string;
	stage: string;
	system?: string;
	user?: string;
}

export type JournalErrorCode =
	| "invalid_session_id"
	| "session_conflict"
	| "not_found"
	| "answer_too_long"
	| "invalid_answer"
	| "invalid_input"
	| "engine_error"
	| "busy"
	| "budget_exceeded"
	| "not_ready"
	| "disabled";

export type JournalResult<T> =
	{ ok: true; data: T } | { ok: false; code: JournalErrorCode; errors?: string[] };

type PendingFields = Pick<PendingRequest, "key" | "stage" | "nodeId" | "nodeKind" | "nodeTitle">;

const ok = <T>(data: T): JournalResult<T> => ({ ok: true, data });

export const fail = (code: JournalErrorCode, errors?: string[]): JournalResult<never> =>
	errors ? { ok: false, code, errors } : { ok: false, code };

export function isSessionId(value: unknown): value is string {
	return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

/** Drops C0 control characters except tab and newline, then trims. */
export function cleanText(value: string): string {
	let out = "";
	for (const ch of value) {
		const code = ch.charCodeAt(0);
		if (code < 0x20 && code !== 0x09 && code !== 0x0a) continue;
		out += ch;
	}
	return out.trim();
}

function pendingView(entry: PendingFields): PendingView {
	const view: PendingView = { key: entry.key, stage: entry.stage };
	if (entry.nodeId !== undefined) view.nodeId = entry.nodeId;
	if (entry.nodeKind !== undefined) view.nodeKind = entry.nodeKind;
	if (entry.nodeTitle !== undefined) view.nodeTitle = entry.nodeTitle;
	return view;
}

/** Journal directory for a validated session id, or undefined when the session was never started. */
function sessionDir(opts: JournalOptions, sessionId: string): string | undefined {
	const dir = journalDir(opts.stateDir, sessionId);
	return existsSync(dir) ? dir : undefined;
}

/** Converts unexpected filesystem or parse failures into engine_error without leaking detail. */
function guard<T>(run: () => JournalResult<T>): JournalResult<T> {
	try {
		return run();
	} catch {
		return fail("engine_error");
	}
}

/**
 * Empty home and config directories under the state dir, as the env the plugin resolves its config files from. The
 * operator's own `~/.config/ultrathink` and `~/.claude/ultrathink.json` are never read by a service-driven plan.
 * `CLAUDE_CONFIG_DIR` is included because the Claude user layer resolves through it, not through HOME.
 */
export function isolatedConfigEnv(
	stateDir: string,
): Record<"HOME" | "XDG_CONFIG_HOME" | "CLAUDE_CONFIG_DIR", string> {
	const home = join(stateDir, "home");
	const env = {
		HOME: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		CLAUDE_CONFIG_DIR: join(home, ".claude"),
	};
	for (const dir of Object.values(env)) mkdirSync(dir, { recursive: true });
	return env;
}

/** Client-driven plans in flight, by journal dir: a concurrent start for the same session joins the first instead of racing it. */
const inFlight = new Map<string, { prompt: string; result: Promise<JournalResult<PlanView>> }>();

export async function startPlan(
	opts: JournalOptions,
	input: { prompt: unknown; sessionId?: unknown },
): Promise<JournalResult<PlanView>> {
	const sessionId = input.sessionId === undefined ? randomUUID() : input.sessionId;
	if (!isSessionId(sessionId)) return fail("invalid_session_id");
	if (typeof input.prompt !== "string") return fail("invalid_input");
	const prompt = cleanText(input.prompt);
	if (prompt.length === 0 || (opts.maxPromptChars > 0 && prompt.length > opts.maxPromptChars))
		return fail("invalid_input");
	const key = journalDir(opts.stateDir, sessionId);
	const live = inFlight.get(key);
	if (live) return live.prompt === prompt ? live.result : fail("session_conflict");
	const result = runPlan(opts, sessionId, prompt).finally(() => inFlight.delete(key));
	inFlight.set(key, { prompt, result });
	return result;
}

/**
 * Records the principal of the admitted request that started the session in its journal meta, once and BEFORE the run
 * starts, so a journal whose run throws or whose process dies is already scoped to its caller, and session lookups
 * without an id can be scoped as they are for server jobs. The run's own meta writes keep it (they spread the meta
 * they read, and its conflict check reads only `original`). Nothing is recorded without an admission (stdio, tests); a
 * session with no principal is visible only to an owner and to stdio. A failure here never fails the plan.
 */
function stampPrincipal(stateDir: string, sessionId: string): void {
	const principal = currentRequestContext()?.admission?.principal;
	if (principal === undefined) return;
	try {
		const dir = journalDir(stateDir, sessionId);
		const meta = readMeta(dir);
		if (meta?.principal !== undefined) return;
		writeMeta(dir, { ...meta, sessionId, principal });
	} catch {
		// reason: the journal stays valid without a principal; it is then visible only to an owner and to stdio.
	}
}

async function runPlan(
	opts: JournalOptions,
	sessionId: string,
	prompt: string,
): Promise<JournalResult<PlanView>> {
	try {
		const cwd = join(opts.stateDir, "cwd");
		mkdirSync(cwd, { recursive: true });
		stampPrincipal(opts.stateDir, sessionId);
		const run = await runGrokbotPlan({
			sessionId,
			prompt,
			cwd,
			stateDir: opts.stateDir,
			env: {
				ULTRATHINK_DECISIONS: "0",
				SUBSTRATE_DISABLED: "1",
				ULTRATHINK_HINDSIGHT: "0",
				ULTRATHINK_RAGFLOW: "0",
				ULTRATHINK_STATE_DIR: opts.stateDir,
				...isolatedConfigEnv(opts.stateDir),
			},
			debounceMs: DEBOUNCE_MS,
			...(opts.plan ? { plan: opts.plan } : {}),
		});
		if (run.status !== "needs-model") {
			// W3 (ULTRATHINK-163): a completed session's prompt is recorded in the
			// TimescaleDB prompt hypertables. Best-effort by the recorder's design:
			// it never throws and never changes the plan's answer.
			void recordJournalSessionPrompt({ stateDir: opts.stateDir, sessionId, verdict: run.status });
		}
		return ok({ sessionId, status: run.status, pending: run.pending.map(pendingView) });
	} catch (error) {
		if (error instanceof Error && error.message === SESSION_CONFLICT_MESSAGE)
			return fail("session_conflict");
		return fail("engine_error");
	}
}

export function listPendingRequests(
	opts: JournalOptions,
	input: { sessionId: unknown },
): JournalResult<PendingView[]> {
	const sessionId = input.sessionId;
	if (!isSessionId(sessionId)) return fail("invalid_session_id");
	const dir = sessionDir(opts, sessionId);
	if (!dir) return fail("not_found");
	return guard((): JournalResult<PendingView[]> => ok(listPending(dir).map(pendingView)));
}

export function showRequest(
	opts: JournalOptions,
	input: { sessionId: unknown; key: unknown; part?: unknown },
): JournalResult<RequestView> {
	const { sessionId, key, part } = input;
	if (!isSessionId(sessionId)) return fail("invalid_session_id");
	if (typeof key !== "string") return fail("invalid_input");
	if (part !== undefined && part !== "system" && part !== "user") return fail("invalid_input");
	const dir = sessionDir(opts, sessionId);
	if (!dir) return fail("not_found");
	return guard((): JournalResult<RequestView> => {
		const request = listPending(dir).find((entry) => entry.key === key);
		if (!request) return fail("not_found");
		const view: RequestView = { key: request.key, stage: request.stage };
		if (part !== "user") view.system = request.system;
		if (part !== "system") view.user = request.user;
		return ok(view);
	});
}

export function answerRequest(
	opts: JournalOptions,
	input: { sessionId: unknown; key: unknown; answer: unknown },
): JournalResult<{ accepted: true }> {
	const { sessionId, key, answer } = input;
	if (!isSessionId(sessionId)) return fail("invalid_session_id");
	if (typeof key !== "string") return fail("invalid_input");
	if (typeof answer !== "string") return fail("invalid_answer");
	const text = cleanText(answer);
	if (text.length === 0) return fail("invalid_answer");
	if (text.length > opts.maxAnswerChars) return fail("answer_too_long");
	const dir = sessionDir(opts, sessionId);
	if (!dir) return fail("not_found");
	return guard((): JournalResult<{ accepted: true }> => {
		// Only keys from the live pending listing reach storeAnswer, which joins the key into file paths.
		if (!listPending(dir).some((entry) => entry.key === key)) return fail("not_found");
		const result = storeAnswer(dir, key, text);
		if (!result.ok)
			return fail(
				"invalid_answer",
				result.errors.map((message) => message.replaceAll(opts.stateDir, REDACTED_STATE)),
			);
		return ok({ accepted: true });
	});
}

export function sessionStatus(
	opts: JournalOptions,
	input: { sessionId: unknown },
): JournalResult<SessionView> {
	const sessionId = input.sessionId;
	if (!isSessionId(sessionId)) return fail("invalid_session_id");
	const dir = sessionDir(opts, sessionId);
	if (!dir) return fail("not_found");
	return guard((): JournalResult<SessionView> => {
		const pending = listPending(dir).map(pendingView);
		// W4 (ULTRATHINK-60): the recorded status is the transition
		// ledger's replay; the meta is the pre-ledger backfill for
		// sessions recorded before the ledger existed. One exception,
		// from the PR #708 review: ledger appends are best-effort, so a
		// failed append after its meta write landed leaves the meta
		// NEWER than the ledger's tail - detectable from the recorded
		// timestamps alone, and the newer record wins (sessions.ts
		// applies the same rule to the listing).
		const transitions = readSessionTransitions(dir);
		const replayed = replaySessionStatus(transitions);
		const meta = readMeta(dir);
		const ledgerMs = latestTransitionMs(transitions);
		const metaNewer =
			replayed !== undefined &&
			meta?.updatedAt !== undefined &&
			ledgerMs !== undefined &&
			meta.updatedAt >= ledgerMs &&
			meta.status !== replayed;
		const status = metaNewer ? (meta?.status ?? replayed) : (replayed ?? meta?.status ?? "unknown");
		return ok({
			sessionId,
			status,
			pendingCount: pending.length,
			pending,
		});
	});
}

/**
 * The client-session abandon verb (ULTRATHINK-68 fold-in, from the W3 item-3 disposition): marks a client-driven
 * session abandoned in its journal meta, so `ultrathink_status` and the session listing report `abandoned` instead
 * of `needs-model` forever. Idempotent: abandoning an already abandoned session answers the same view. A session
 * that already reached a terminal verdict (planned, invalid, skipped) keeps it — abandonment never rewrites a
 * finished plan's record. Nothing is deleted; the journal stays readable.
 */
export function abandonSession(
	opts: JournalOptions,
	input: { sessionId: unknown },
): JournalResult<SessionView> {
	const sessionId = input.sessionId;
	if (!isSessionId(sessionId)) return fail("invalid_session_id");
	const dir = sessionDir(opts, sessionId);
	if (!dir) return fail("not_found");
	return guard((): JournalResult<SessionView> => {
		const meta = readMeta(dir);
		if (!meta) return fail("not_found");
		const terminal =
			meta.status === "planned" || meta.status === "invalid" || meta.status === "skipped";
		if (!terminal && meta.status !== "abandoned")
			writeMeta(dir, { ...meta, sessionId, status: "abandoned" });
		const pending = listPending(dir).map(pendingView);
		return ok({
			sessionId,
			status: terminal ? (meta.status ?? "unknown") : "abandoned",
			pendingCount: pending.length,
			pending,
		});
	});
}

/** What a degraded-fill resume found and did (ULTRATHINK-75). */
export interface ResumeView {
	sessionId: string;
	/** The degraded stages the stored record still carries; empty when the record is complete. */
	degraded: string[];
	/** True when a fill-only re-run was started against the stored skeleton. */
	resumed: boolean;
	/** The session's status after the call: the re-run's view when resumed, else the recorded status. */
	status: string;
}

/**
 * The degraded-fill resume entry point (ULTRATHINK-75): re-runs ONLY the degraded fills of a stored session
 * record, never a re-plan from zero. The journal completer replays every stored answer, so a re-run of the same
 * session with its original prompt re-asks exactly the stages whose fills never landed (the degraded ones) and
 * reuses the skeleton and the fills that did. The completed record then supersedes the degraded one in place.
 * A record with no degraded stages is complete: nothing is re-run and the caller gets its recorded status back.
 * The resume entry point is the session's own record: `abort.resumeOf` on the superseded record names it.
 */
export async function resumeDegradedSession(
	opts: JournalOptions,
	input: { sessionId: unknown },
): Promise<JournalResult<ResumeView>> {
	const sessionId = input.sessionId;
	if (!isSessionId(sessionId)) return fail("invalid_session_id");
	const dir = sessionDir(opts, sessionId);
	if (!dir) return fail("not_found");
	const meta = readMeta(dir);
	if (!meta) return fail("not_found");
	if (meta.status === "abandoned") return fail("not_found");
	const record = readSession(opts.stateDir, sessionId);
	if (!record) return fail("not_found");
	const check = checkRecord(record, { thinkOff: false });
	const degraded = check.degraded;
	if (degraded.length === 0)
		return ok({ sessionId, degraded, resumed: false, status: meta.status ?? "planned" });
	if (meta.original === undefined) return fail("not_found");
	const rerun = await startPlan(opts, { prompt: meta.original, sessionId });
	if (!rerun.ok) return rerun;
	return ok({ sessionId, degraded, resumed: true, status: rerun.data.status });
}
