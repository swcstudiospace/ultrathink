// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mergeGate } from "./merge.ts";
import { DEFAULT_SHIP_CONFIG } from "./types.ts";
import type { PrStatus, ReviewResult } from "./types.ts";

// Direct tests for the mergeGate candidateB branch (PR #757 F-8): the
// loop-level tests exercise the port with a fake verdict; these pin the
// gate itself - head binding, the failed verdict, the waiver, and the
// conditions the exemption does NOT waive.
const status: PrStatus = {
	state: "OPEN",
	headSha: "h",
	mergeable: "MERGEABLE",
	checks: "passing",
	url: "u",
};

const review: ReviewResult = {
	source: "pr",
	status: "completed",
	score: 4,
	comments: [{ body: "minor wart" }],
	headSha: "h",
	at: 1,
};

const config = DEFAULT_SHIP_CONFIG;

describe("mergeGate candidate B", () => {
	test("a passed verdict at the gated head accepts despite the score, the open comments and red CI", () => {
		const gate = mergeGate({
			env: {},
			config,
			status: { ...status, checks: "failing" },
			latest: review,
			candidateB: { headSha: "h", passed: true },
		});
		expect(gate.ok).toBe(true);
		expect(gate.reason).toContain("candidate B");
	});

	test("a failed verdict does not accept: the ordinary score side decides", () => {
		const gate = mergeGate({
			env: {},
			config,
			status,
			latest: review,
			candidateB: { headSha: "h", passed: false },
		});
		expect(gate.ok).toBe(false);
		expect(gate.reason).toContain("below");
	});

	test("a verdict bound to another head does not accept", () => {
		const gate = mergeGate({
			env: {},
			config,
			status,
			latest: review,
			candidateB: { headSha: "other", passed: true },
		});
		expect(gate.ok).toBe(false);
	});

	test("under a review waiver the acceptance is the waiver's, never candidate B's", () => {
		const gate = mergeGate({
			env: {},
			config: { ...config, reviewer: "none" },
			status,
			latest: review,
			waiver: { reviewer: "none", headSha: "h", at: 1, reason: "test waiver" },
			candidateB: { headSha: "h", passed: true },
		});
		expect(gate.ok).toBe(true);
		expect(gate.reason).toContain("review waived");
		expect(gate.reason).not.toContain("candidate B");
	});

	test("the conditions the exemption does not waive still hold: conflicts block", () => {
		const gate = mergeGate({
			env: {},
			config,
			status: { ...status, mergeable: "CONFLICTING" },
			latest: review,
			candidateB: { headSha: "h", passed: true },
		});
		expect(gate.ok).toBe(false);
		expect(gate.reason).toContain("merge conflicts");
	});

	test("a review of another head still blocks under a passed verdict", () => {
		const gate = mergeGate({
			env: {},
			config,
			status,
			latest: { ...review, headSha: "old" },
			candidateB: { headSha: "h", passed: true },
		});
		expect(gate.ok).toBe(false);
		expect(gate.reason).toContain("older commit");
	});
});
