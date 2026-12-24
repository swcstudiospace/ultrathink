// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { scheduleTick } from "./scheduler.ts";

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
