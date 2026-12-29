// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The write-through answer journal behind `bin/ultrathink-duet`. The engine answers every planner request itself; each
 * answer is on disk before the planner sees it, and a later run of the same plan gets it back without a model call. A
 * kill therefore costs only the calls that were in flight.
 *
 * Answers are keyed like the grok-bot journal (`requestKey`: system prompt plus payload). The planner repeats a request
 * word for word when a reply was unusable, so each key holds a numbered series: the n-th answer a run takes for a key is
 * always the n-th answer stored for it. The planner never has two equal requests in flight (every branch names its node
 * and index), so the order they are stored in is the order they were made in. A failed call stores nothing and is asked
 * again by the next run.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../claude/atomic.ts";
import type { ClaudeCompleter } from "../claude/complete.ts";
import { redactSecrets, SECRET_TOKEN_PATTERNS } from "../redact.ts";
import { errorMessage } from "../shared.ts";
import { describeRequest, type Stage } from "./grokbot.ts";

const ANSWERS_DIR = "answers";
const MAX_CAUSE_CHARS = 300;
/** This many calls in a row without an answer, each after its own retries, mean the model is down. */
const FAILURES_MEAN_DOWN = 3;

/** One step of a model call, as the run's event log records it. Never holds prompt or answer text. */
export interface CallEvent {
	type: "call-started" | "call-stored" | "call-replayed" | "call-failed";
	key: string;
	stage: Stage;
	nodeId?: string;
	/** Wall time of a finished call. */
	ms?: number;
	/** Why the call failed: redacted, one line, bounded. */
	cause?: string;
}

export interface WriteThroughJournal {
	complete: ClaudeCompleter;
	/** Causes of the calls that got no answer in this run, cancelled ones included. */
	failures: () => readonly string[];
}

/**
 * Masks key shapes (`sk-ant-...`, `ghp_...`) in model text. The `name = value` rules of `redactSecrets` are left out on
 * purpose: they take everything up to the next space, which in an answer can be a closing tag.
 */
export function maskTokens(text: string): string {
	return SECRET_TOKEN_PATTERNS.reduce((out, pattern) => out.replace(pattern, "[redacted]"), text);
}

function answerPath(dir: string, key: string, index: number): string {
	return join(dir, ANSWERS_DIR, `${key}.${index}.txt`);
}

/** How many model answers the journal holds. */
export function storedAnswers(dir: string): number {
	const folder = join(dir, ANSWERS_DIR);
	return existsSync(folder)
		? readdirSync(folder).filter((name) => /^[0-9a-f]{32}\.\d+\.txt$/.test(name)).length
		: 0;
}

export function createWriteThroughJournal(opts: {
	dir: string;
	/** The real engine; called only when no stored answer is left for a request. */
	complete: ClaudeCompleter;
	/**
	 * Why the planner could not use an answer; undefined accepts it. A rejected answer is never stored, so no resume
	 * can replay it. It is asked for once more, and a second rejection counts as a failed call.
	 */
	reject?: (stage: Stage, answer: string) => Promise<string | undefined>;
	/** Called before every request, replayed or not. It throws once the run is no longer this worker's. */
	beforeCall?: () => void;
	/**
	 * Called once when the model is taken to be down and the calls still running have ended. The caller aborts the plan:
	 * going on would ask about nodes whose predecessors are missing, and a resume could not use those answers.
	 */
	onDown: () => void;
	onEvent?: (event: CallEvent) => void;
	now?: () => number;
}): WriteThroughJournal {
	const now = opts.now ?? Date.now;
	/** Answers already handed out per key, in this run. */
	const taken = new Map<string, number>();
	const failures: string[] = [];
	const drained = Promise.withResolvers<void>();
	let running = 0;
	let failedInARow = 0;
	let down = false;
	const take = (key: string): string => {
		const index = (taken.get(key) ?? 0) + 1;
		taken.set(key, index);
		return answerPath(opts.dir, key, index);
	};
	const endWhenIdle = (): void => {
		if (!down || running > 0) return;
		opts.onDown();
		drained.resolve();
	};
	/** Holds a request until the calls still running have stored their answers; the abort then ends it. */
	const waitForEnd = async (): Promise<never> => {
		await drained.promise;
		throw new DOMException("ultrathink: the model stopped answering", "AbortError");
	};
	const ask = async (
		call: Pick<CallEvent, "key" | "stage" | "nodeId">,
		send: () => Promise<string>,
	): Promise<string> => {
		let started = now();
		running++;
		try {
			opts.onEvent?.({ type: "call-started", ...call });
			let answer = maskTokens(await send());
			let why = await opts.reject?.(call.stage, answer);
			if (why) {
				const cause = `the ${call.stage} reply was rejected: ${why}`;
				opts.onEvent?.({ type: "call-failed", ...call, ms: now() - started, cause });
				opts.beforeCall?.();
				started = now();
				opts.onEvent?.({ type: "call-started", ...call });
				answer = maskTokens(await send());
				why = await opts.reject?.(call.stage, answer);
				if (why) throw new Error(`the ${call.stage} reply was rejected twice: ${why}`);
			}
			writeFileAtomic(take(call.key), answer);
			opts.onEvent?.({ type: "call-stored", ...call, ms: now() - started });
			failedInARow = 0;
			return answer;
		} catch (error) {
			const cause = redactSecrets(errorMessage(error))
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, MAX_CAUSE_CHARS);
			failures.push(cause);
			failedInARow++;
			// The planner can do without one branch of a node, never without the uplift.
			down ||= call.stage === "uplift" || failedInARow >= FAILURES_MEAN_DOWN;
			opts.onEvent?.({ type: "call-failed", ...call, ms: now() - started, cause });
			throw error;
		} finally {
			running--;
			endWhenIdle();
		}
	};
	const complete: ClaudeCompleter = async (system, user, signal) => {
		const { key, stage, nodeId } = describeRequest(system, user, now());
		const call = { key, stage, ...(nodeId ? { nodeId } : {}) };
		opts.beforeCall?.();
		if (existsSync(answerPath(opts.dir, key, (taken.get(key) ?? 0) + 1))) {
			opts.onEvent?.({ type: "call-replayed", ...call });
			return readFileSync(take(key), "utf8");
		}
		if (down) return await waitForEnd();
		try {
			return await ask(call, () => opts.complete(system, user, signal));
		} catch (error) {
			if (down) return await waitForEnd();
			throw error;
		}
	};
	return { complete, failures: () => failures };
}
