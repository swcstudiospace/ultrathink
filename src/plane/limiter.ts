// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * A sliding-window request limiter shared by every ultrathink process on this machine that talks to the same Plane
 * server. Plane counts requests per key, and several hosts and hooks run at once, so a limiter that lives in one
 * process would let them exceed the limit together. The window is a small JSON file (request times only) updated
 * under the repo's cross-process file lock. When the file cannot be used the limiter keeps its own window in memory: it never
 * blocks a request because of a disk problem.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "../claude/atomic.ts";
import { abortableSleep } from "../resilience/sleep.ts";

const WINDOW_MS = 60_000;
/** The longest pause a server hint can impose, so a bad header cannot stop the integration for long. */
const MAX_BLOCK_MS = 120_000;
/** Added to every computed wait so the oldest request has left the window when the wait ends. */
const WAIT_MARGIN_MS = 25;

export interface RateLimiter {
	/** Resolves when a request may be sent, and counts it. Rejects with an `AbortError` when `signal` aborts. */
	acquire(signal?: AbortSignal): Promise<void>;
	/** Pauses every process that shares this limiter, for example after a 429. */
	block(ms: number): void;
}

interface Window {
	hits: number[];
	blockedUntil: number;
}

export interface RateLimiterOptions {
	/** The shared window file; undefined keeps the window in this process only. */
	path?: string;
	perMinute: number;
	now?: () => number;
	sleep?: typeof abortableSleep;
}

/** Directory of the Plane integration's machine-wide state: rate windows and create locks. */
export function planeStateDir(env: Record<string, string | undefined> = process.env): string {
	const base = env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "state");
	return join(base, "ultrathink", "plane");
}

/**
 * File name of the window for one server. The key takes no part in the name, so two keys on one server share a budget,
 * which errs on the side of fewer requests.
 */
export function rateWindowFile(dir: string, baseUrl: string): string {
	const digest = createHash("sha256").update(`plane-rate\0${baseUrl}`).digest("hex");
	return join(dir, `rate-${digest.slice(0, 16)}.json`);
}

/** The window as of `now`: requests older than a minute, and times from a clock that has since gone back, are dropped. */
function current(window: Window, now: number): Window {
	return {
		hits: window.hits.filter((at) => at <= now && now - at < WINDOW_MS),
		blockedUntil: Math.min(window.blockedUntil, now + MAX_BLOCK_MS),
	};
}

function readWindow(path: string): Window {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Window> | null;
		const hits = Array.isArray(parsed?.hits)
			? parsed.hits.filter((at): at is number => typeof at === "number" && Number.isFinite(at))
			: [];
		const blockedUntil = parsed?.blockedUntil;
		return {
			hits,
			blockedUntil:
				typeof blockedUntil === "number" && Number.isFinite(blockedUntil) ? blockedUntil : 0,
		};
	} catch {
		// reason: a missing or damaged window file means no known requests; Plane's own 429 is still honoured
		return { hits: [], blockedUntil: 0 };
	}
}

/** Both windows as one: a request both hold counts once, one that only either holds still counts. */
function joined(stored: Window, held: Window): Window {
	const unseen = [...stored.hits];
	const hits = [...stored.hits];
	for (const at of held.hits) {
		const found = unseen.indexOf(at);
		if (found === -1) hits.push(at);
		else unseen.splice(found, 1);
	}
	return { hits, blockedUntil: Math.max(stored.blockedUntil, held.blockedUntil) };
}

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
	const { path } = options;
	const perMinute = Math.max(1, Math.floor(options.perMinute));
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? abortableSleep;
	let memory: Window = { hits: [], blockedUntil: 0 };
	/** True while the file lags this process's copy because the last write failed. */
	let unwritten = false;

	/** Runs one read-modify-write of the window: on the shared file, else on this process's copy. */
	const update = <T>(change: (window: Window, at: number) => T): T => {
		if (path !== undefined) {
			try {
				return withFileLock(
					path,
					() => {
						const at = now();
						const stored = current(readWindow(path), at);
						const window = unwritten ? joined(stored, current(memory, at)) : stored;
						const result = change(window, at);
						// The change is made once: a failed write keeps it in this process's copy and is not redone.
						memory = window;
						try {
							writeFileAtomic(path, JSON.stringify(window));
							unwritten = false;
						} catch {
							// reason: an unwritable state directory must not stop tracking
							unwritten = true;
						}
						return result;
					},
					{ createParent: true, timeoutMs: 5_000 },
				);
			} catch {
				// reason: an unwritable state directory must not stop tracking; this process keeps its own window
			}
		}
		const at = now();
		memory = current(memory, at);
		return change(memory, at);
	};

	/** 0 when a request was counted and may go; otherwise how long to wait before asking again. */
	const take = (): number =>
		update((window, at) => {
			if (window.blockedUntil > at) return window.blockedUntil - at;
			if (window.hits.length < perMinute) {
				window.hits.push(at);
				return 0;
			}
			const oldest = Math.min(...window.hits);
			return Math.max(1, oldest + WINDOW_MS - at);
		});

	return {
		async acquire(signal) {
			for (;;) {
				if (signal?.aborted) await abortableSleep(0, signal);
				const wait = take();
				if (wait <= 0) return;
				await sleep(wait + WAIT_MARGIN_MS, signal);
			}
		},
		block(ms) {
			if (!(ms > 0)) return;
			update((window, at) => {
				window.blockedUntil = Math.max(window.blockedUntil, at + Math.min(ms, MAX_BLOCK_MS));
			});
		},
	};
}
