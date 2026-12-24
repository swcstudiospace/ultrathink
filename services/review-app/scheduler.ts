// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Scheduling for the review control plane: the non-overlapping tick loop every service runs on,
 * and the hold a job sits out before a retryable failure is attempted again.
 */
import { GitHubApiError } from "./github-client.ts";

const RETRY_HOLD_BASE_MS = 60 * 1000;
const RETRY_HOLD_MAX_MS = 15 * 60 * 1000;

/**
 * How long a job is held after its `attempts`-th failed claim: exponential from one minute,
 * capped at fifteen, and never shorter than what GitHub asked for in a retry hint - with the
 * hint itself capped at fifteen minutes, so an arbitrarily large hint cannot park the job
 * indefinitely.
 */
export function retryHoldMs(attempts: number, error: unknown): number {
	const backoff = Math.min(RETRY_HOLD_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_HOLD_MAX_MS);
	const rawHint = error instanceof GitHubApiError ? (error.retryAfterMs ?? 0) : 0;
	const hint = Number.isFinite(rawHint) ? Math.min(Math.max(rawHint, 0), RETRY_HOLD_MAX_MS) : 0;
	return Math.max(backoff, hint);
}

export interface Schedule {
	/** Stops future ticks, aborts the signal, and resolves once the in-flight tick has settled. */
	stop(): Promise<void>;
}

/**
 * Runs `tick` every `intervalMs`, arming the next run only after the previous one settled, so a
 * slow tick is never overlapped by another.
 */
export function scheduleTick(
	tick: (signal: AbortSignal) => Promise<unknown>,
	intervalMs: number,
	onError: (error: unknown) => void,
): Schedule {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let inFlight: Promise<void> = Promise.resolve();
	let stopped = false;
	const run = async (): Promise<void> => {
		if (stopped || controller.signal.aborted) return;
		try {
			await tick(controller.signal);
		} catch (error) {
			try {
				onError(error);
			} catch {
				// reason: a faulty error handler must not kill the schedule.
			}
		}
		if (!stopped && !controller.signal.aborted) arm();
	};
	const arm = (): void => {
		if (stopped) return;
		timer = setTimeout(() => {
			if (stopped || controller.signal.aborted) return;
			// Publish the in-flight promise before invoking the tick: run() calls
			// tick synchronously, so assigning from run()'s return value would let
			// a stop() issued from that synchronous prefix (or an abort listener
			// it triggers) capture the previous, already-settled promise.
			let settle!: () => void;
			inFlight = new Promise<void>((resolve) => {
				settle = resolve;
			});
			void run().finally(() => settle());
		}, intervalMs);
		timer.unref();
	};
	arm();
	return {
		stop(): Promise<void> {
			stopped = true;
			controller.abort();
			clearTimeout(timer);
			timer = undefined;
			// Capture after abort/clear: abort listeners run synchronously and
			// may re-enter stop(); inFlight is the deferred published before
			// the in-flight tick started, so this awaits that run settling.
			return inFlight;
		},
	};
}
