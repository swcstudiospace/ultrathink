// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { GitHubApiError } from "./github-client.ts";
import { retryHoldMs } from "./scheduler.ts";

describe("retry hold", () => {
	test("a GitHub retry hint lengthens the hold but never past an hour", () => {
		const hinted = (ms: number) => new GitHubApiError("rate limited", 429, ms);
		expect(retryHoldMs(1, hinted(20 * 60 * 1000))).toBe(20 * 60 * 1000);
		expect(retryHoldMs(1, hinted(30 * 24 * 60 * 60 * 1000))).toBe(60 * 60 * 1000);
	});
});
