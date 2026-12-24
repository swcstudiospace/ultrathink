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

	test("stop before the first tick prevents any tick", async () => {
		let ticks = 0;
		const schedule = scheduleTick(
			async () => {
				ticks += 1;
			},
			20,
			() => {},
		);
		await schedule.stop();
		await Bun.sleep(40);
		expect(ticks).toBe(0);
	});

	test("stop during an in-flight tick resolves only once that tick settles", async () => {
		let ticks = 0;
		let settled = false;
		let release!: () => void;
		const schedule = scheduleTick(
			async () => {
				ticks += 1;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				settled = true;
			},
			5,
			() => {},
		);
		for (let i = 0; i < 100 && ticks === 0; i++) await Bun.sleep(1);
		expect(ticks).toBe(1);
		const stopped = schedule.stop();
		let stopResolved = false;
		void stopped.then(() => {
			stopResolved = true;
		});
		await Bun.sleep(10);
		expect(stopResolved).toBe(false);
		release();
		await stopped;
		expect(settled).toBe(true);
		await Bun.sleep(20);
		expect(ticks).toBe(1);
	});

	test("stop issued from a tick's synchronous start still awaits that run", async () => {
		let ticks = 0;
		let settled = false;
		let stopPromise: Promise<void> | undefined;
		let schedule!: ReturnType<typeof scheduleTick>;
		schedule = scheduleTick(
			async () => {
				ticks += 1;
				// Runs synchronously inside run(), before any assignment from
				// run()'s return value could publish this run as in-flight.
				stopPromise = schedule.stop();
				await Bun.sleep(20);
				settled = true;
			},
			5,
			() => {},
		);
		for (let i = 0; i < 100 && stopPromise === undefined; i++) await Bun.sleep(1);
		expect(stopPromise).toBeDefined();
		await stopPromise;
		expect(settled).toBe(true);
		await Bun.sleep(20);
		expect(ticks).toBe(1);
	});
});
