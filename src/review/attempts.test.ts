// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { countAttempts, nextAttempt, REVIEW_ATTEMPT_MARKER } from "./attempts.ts";

const marker = (sha: string) => `${REVIEW_ATTEMPT_MARKER}\nhead ${sha}`;

describe("attempt budget", () => {
	test("no prior comments starts at attempt 1, uncapped", () => {
		expect(nextAttempt([], 5)).toEqual({ attempt: 1, maxAttempts: 5, capped: false });
	});
	test("only marker-carrying comments count", () => {
		expect(countAttempts(["hello", marker("a"), "world", marker("b")])).toBe(2);
		expect(nextAttempt(["hello", marker("a")], 5).attempt).toBe(2);
	});
	test("attempt past the cap is capped", () => {
		const bodies = [marker("a"), marker("b"), marker("c")];
		expect(nextAttempt(bodies, 3)).toEqual({ attempt: 4, maxAttempts: 3, capped: true });
	});
	test("non-positive cap normalizes to 1", () => {
		expect(nextAttempt([], 0)).toEqual({ attempt: 1, maxAttempts: 1, capped: false });
		expect(nextAttempt([marker("a")], -2)).toEqual({ attempt: 2, maxAttempts: 1, capped: true });
	});
});
