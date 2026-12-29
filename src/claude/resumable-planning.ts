// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Planning that picks up where a killed run left off (CONT-45-04, docs/continuum-runs.md). Every model answer is on
 * disk before the planner uses it. When the same prompt is planned again after a crash, the planner runs from the top
 * and each question it has already paid for is answered from the log, so it reaches the same graph and only asks what
 * is missing.
 *
 * What keeps an old answer out of a new plan:
 * - A run belongs to one prompt, directory, host, engine and model, skill, configuration and point in the
 *   conversation, and to one session once there is a conversation.
 * - Inside a run an answer is found by the exact system prompt and payload it was given for. A release that words a
 *   prompt differently asks again.
 * - Answers are kept as the model wrote them, and the running code parses them again.
 * - A finished plan removes its run, and {@link MAX_AGE_MS} removes the rest.
 *
 * Nothing here can stop a plan: when the log cannot be opened or written, the planner asks the model directly.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { reportedSuccessAttempts, reportSuccessAttempts } from "../completion-report.ts";
import { type NodeContext, runGraph } from "../continuum/graph-run.ts";
import { type NodeView, readRun } from "../continuum/run-journal.ts";
import { RunBusyError, RunLogError, runLogPath } from "../continuum/run-log.ts";
import { abortableSleep } from "../resilience/sleep.ts";
import { escapeXmlText } from "../uplift/xml.ts";
import { holdFileLock, LockTimeoutError } from "./atomic.ts";
import { clipMessage } from "./transcript.ts";

type Completer = (system: string, user: string, signal?: AbortSignal) => Promise<string>;

/** Raise it when a stored answer means something else than before. */
const FORMAT = 1;
const NODE = "plan";
/** How much of the recent turns names a run: what stays in view when up to three resent prompts push older turns out. */
const CONVERSATION_CHARS = 1500;
/** An unfinished run older than this is removed: the work it planned has moved on. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** After this many starts without a new answer the stored ones are the likely reason it stops, so it begins again. */
const MAX_IDLE_STARTS = 2;
/** A cancelled plan of the same prompt needs a moment to let go of its run. */
const BUSY_TRIES = 10;
const BUSY_WAIT_MS = 50;

/** A place of its own for one plan's answers. Its owner removes it; nothing in it expires. */
export interface AnswerStore {
	dir: string;
	/** Whether an answer may be written down. One that may not is asked for again by a resumed plan. */
	storable: (answer: string) => boolean;
}

interface ResumablePlanning<T> {
	stateDir: string;
	/** Absent, the answers go to {@link planningRunsDir} and are removed after {@link MAX_AGE_MS}. */
	answers?: AnswerStore;
	sessionId: string;
	prompt: string;
	/** The recent turns of the session, as `transcript.ts` renders them. */
	history: string;
	/** The conversation text the payloads carry. It is left out when an answer is looked up; the run covers it. */
	context: string;
	/** Everything else that makes this a different plan: directory, host, engine and model, skill, configuration. */
	scope: readonly unknown[];
	complete: Completer;
	/** Aborted when the plan is cancelled. */
	signal: AbortSignal;
	log: (message: string) => void;
	/** Plans the prompt, asking every model question through `complete`. */
	plan: (complete: Completer) => Promise<T>;
	/** Whether the plan is complete. Its run is then removed; otherwise the next attempt continues it. */
	finished: (result: T) => boolean;
}

/** Runs `plan`, reusing the answers of an earlier attempt that did not finish. Settles exactly as `plan` does. */
export async function runResumablePlanning<T>(options: ResumablePlanning<T>): Promise<T> {
	const { complete, signal, log, plan, finished } = options;
	const dir = options.answers?.dir ?? planningRunsDir(options.stateDir);
	const runId = planningRunId(options);
	let work: Promise<T> | undefined;
	let done = false;
	const node = {
		id: NODE,
		title: "Plan the prompt",
		owner: "planning",
		run: async ({ effect }: NodeContext) => {
			work = plan(savedAnswers(effect, options));
			done = finished(await work);
			if (!done) throw new Error("the plan is not complete");
			return null;
		},
	};
	for (let tries = 1; work === undefined && tries <= BUSY_TRIES; tries++) {
		try {
			if (!options.answers) pruneRuns(dir, log);
			discardSpent(dir, runId);
			await runGraph({ dir, runId, nodes: [node], signal, release: [NODE] });
			break;
		} catch (error) {
			const busy = error instanceof RunBusyError || error instanceof LockTimeoutError;
			if (busy && work === undefined && tries < BUSY_TRIES && !signal.aborted) {
				await abortableSleep(BUSY_WAIT_MS);
				continue;
			}
			log(`planning run not saved: ${messageOf(error)}`);
			break;
		}
	}
	if (done) {
		try {
			discard(dir, runId);
		} catch (error) {
			log(`finished planning run not removed: ${messageOf(error)}`);
		}
	}
	return work ?? plan(complete);
}

/** Where a state directory keeps its unfinished planning runs. */
export function planningRunsDir(stateDir: string): string {
	return join(stateDir, "planning-runs");
}

function planningRunId({
	sessionId,
	prompt,
	history,
	scope,
}: Pick<ResumablePlanning<unknown>, "sessionId" | "prompt" | "history" | "scope">): string {
	const conversation = conversationEnd(history, prompt);
	// The first prompt of a session means the same in the next one. After that only this session knows what was said.
	const session = conversation === "" ? null : sessionId;
	return digest([FORMAT, prompt, conversation, session, ...scope]);
}

/**
 * The last turns before the prompt. Sending a prompt again after a crash can leave the first one in the transcript,
 * with a note that it was interrupted, and those pushed older turns out of view. Neither makes it another plan.
 */
function conversationEnd(history: string, prompt: string): string {
	const leftovers = [`User: ${clipMessage(prompt.trim())}`, "User: [Request interrupted by user]"];
	let turns = history.trim();
	for (;;) {
		const leftover = leftovers.find((text) => turns.endsWith(text));
		if (leftover === undefined) break;
		turns = turns.slice(0, -leftover.length).trimEnd();
	}
	return turns.slice(-CONVERSATION_CHARS);
}

function savedAnswers(
	effect: NodeContext["effect"],
	{
		complete,
		context,
		log,
		answers,
	}: Pick<ResumablePlanning<unknown>, "complete" | "context" | "log" | "answers">,
): Completer {
	/** Answers given so far by question: a retry of the same question must not get the answer that was no use. */
	const given = new Map<string, number>();
	return async (system, user, signal) => {
		const question = digest([system, withoutConversation(user, context)]);
		const turn = given.get(question) ?? 0;
		let asked: { answer: string } | { error: unknown } | undefined;
		const settle = (answer: string): string => {
			given.set(question, turn + 1);
			return answer;
		};
		try {
			const saved = await effect(
				`${question}/${turn + 1}`,
				async () => {
					try {
						asked = { answer: await complete(system, user, signal) };
					} catch (error) {
						asked = { error };
						throw error;
					}
					const { answer } = asked;
					const storable = answers?.storable(answer) ?? true;
					return {
						answer: storable ? answer : null,
						attempts: reportedSuccessAttempts() ?? null,
					};
				},
				{ repeatable: true },
			);
			if (asked && "answer" in asked) return settle(asked.answer);
			if (saved.answer !== null) {
				if (saved.attempts !== null) reportSuccessAttempts(saved.attempts);
				return settle(saved.answer);
			}
		} catch (error) {
			if (asked && "error" in asked) throw asked.error;
			log(`model answer not saved: ${messageOf(error)}`);
			if (asked) return settle(asked.answer);
		}
		return settle(await complete(system, user, signal));
	};
}

/** The payload without the conversation block, which grows by the prompt itself when that is sent again. */
function withoutConversation(user: string, context: string): string {
	let rest = user;
	for (const text of [context, escapeXmlText(context)]) {
		if (text.trim() === "") continue;
		rest = rest.replace(`<conversation>\n${text.trim()}\n</conversation>`, () => "");
	}
	return rest.replace(/\n+/g, "\n").trim();
}

/**
 * Removes a run with nothing left to continue: it landed, its stored answers lead to the same end every time, or its
 * log cannot be read. A damaged log is not worth keeping, because all it saved can be asked again.
 */
function discardSpent(dir: string, runId: string): void {
	let node: NodeView | undefined;
	try {
		node = readRun(dir, runId).get(NODE);
	} catch (error) {
		if (!(error instanceof RunLogError)) throw error;
		discard(dir, runId);
	}
	if (node && (node.phase === "landed" || node.idleStarts >= MAX_IDLE_STARTS)) discard(dir, runId);
}

/** Removes a run, unless another process has it. */
function discard(dir: string, runId: string): void {
	remove(runLogPath(dir, runId));
}

function remove(path: string): void {
	const unlock = holdFileLock(path, { timeoutMs: 0 });
	try {
		rmSync(path, { force: true });
	} finally {
		unlock();
	}
}

/** Removes what crashed runs left behind, set-aside copies included, once it is too old to continue. */
function pruneRuns(dir: string, log: (message: string) => void): void {
	if (!existsSync(dir)) return;
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		// A lock goes after its log, never before: the plan that holds it may still be at work.
		if (name.endsWith(".lock") && existsSync(path.slice(0, -".lock".length))) continue;
		try {
			const written = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
			if (written !== undefined && Date.now() - written > MAX_AGE_MS) remove(path);
		} catch (error) {
			// One entry that stays, such as the log of a plan still at work, is no reason to stop saving answers.
			log(`old planning run not removed: ${messageOf(error)}`);
		}
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function digest(parts: readonly unknown[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
