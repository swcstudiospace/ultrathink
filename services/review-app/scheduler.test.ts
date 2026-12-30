// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { GitHubApiError } from "./github-client.ts";
import { retryHoldMs, scheduleTick } from "./scheduler.ts";

describe("retry hold", () => {
	test("a GitHub retry hint lengthens the hold but never past an hour", () => {
		const hinted = (ms: number) => new GitHubApiError("rate limited", 429, ms);
		expect(retryHoldMs(1, hinted(20 * 60 * 1000))).toBe(20 * 60 * 1000);
		expect(retryHoldMs(1, hinted(30 * 24 * 60 * 60 * 1000))).toBe(60 * 60 * 1000);
	});
});

describe("schedule", () => {
	test("keeps ticking and stops cleanly when the error handler throws", async () => {
		const second = Promise.withResolvers<void>();
		let ticks = 0;
		const schedule = scheduleTick(
			async () => {
				ticks += 1;
				if (ticks === 2) second.resolve();
				throw new Error("tick failed");
			},
			1,
			() => {
				throw new Error("report failed");
			},
		);
		// The schedule's timer is unreffed; this one keeps the test process waiting for it.
		const keepAlive = setInterval(() => undefined, 5);
		try {
			await second.promise;
			await expect(schedule.stop()).resolves.toBeUndefined();
		} finally {
			clearInterval(keepAlive);
		}
	});
});
