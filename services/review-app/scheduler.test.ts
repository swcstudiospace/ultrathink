// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { GitHubApiError } from "./github-client.ts";
import { retryHoldMs, scheduleTick } from "./scheduler.ts";

describe("retryHoldMs", () => {
	test("expands exponentially, honors a GitHub hint, and caps the hint at fifteen minutes", () => {
		expect(retryHoldMs(1, new Error("x"))).toBe(60_000);
		expect(retryHoldMs(3, new Error("x"))).toBe(240_000);
		expect(retryHoldMs(1, new GitHubApiError("rate", 429, 120_000))).toBe(120_000);
		expect(retryHoldMs(1, new GitHubApiError("rate", 429, 365 * 24 * 60 * 60 * 1000))).toBe(900_000);
	});
});

describe("scheduleTick", () => {
	test("a throwing onError does not stop scheduling", async () => {
		let ticks = 0;
		const schedule = scheduleTick(
			async () => {
				ticks += 1;
				throw new Error("tick failed");
			},
			5,
			() => {
				throw new Error("handler failed");
			},
		);
		try {
			await Bun.sleep(60);
			expect(ticks).toBeGreaterThan(1);
		} finally {
			await schedule.stop();
		}
	});
});
