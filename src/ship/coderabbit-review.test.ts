// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mergeShip } from "../config/ship.ts";
import { CODERABBIT_BOT_LOGINS, parseThreadsPage, type ReviewThread } from "./github.ts";
import {
	reviewWithCodeRabbit,
	usesCodeRabbitReviewer,
	usesNoReviewer,
} from "./coderabbit-review.ts";
import { mergeGate, reviewPasses } from "./merge.ts";
import { DEFAULT_SHIP_CONFIG, type PrStatus, type ReviewWaiver, type ShipConfig } from "./types.ts";

const config: ShipConfig = { ...DEFAULT_SHIP_CONFIG, enabled: true, reviewer: "coderabbit" };
const status: PrStatus = {
	state: "OPEN",
	headSha: "abc",
	mergeable: "MERGEABLE",
	checks: "passing",
	url: "https://github.com/o/r/pull/7",
};

const thread = (o: Partial<ReviewThread> = {}): ReviewThread => ({
	id: "T1",
	isResolved: false,
	isOutdated: false,
	author: "coderabbitai[bot]",
	path: "a.ts",
	line: 3,
	body: "fix this",
	...o,
});

const reviewedHead = () => ({ ok: true as const, reviewed: true });

describe("reviewWithCodeRabbit", () => {
	test("an empty thread list is pending until CodeRabbit has finished the head", async () => {
		const result = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead: () => ({ ok: true, reviewed: false }),
			reviewThreads: () => ({ ok: true, threads: [] }),
		});
		expect(result.status).toBe("pending");
		expect(result.verdict).toBeUndefined();
		expect(reviewPasses(config, result)).toBe(false);
	});

	test("a failed evidence lookup is unverified, never a pass", async () => {
		const result = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead: () => ({ ok: false, error: "gh: HTTP 502" }),
			reviewThreads: () => ({ ok: true, threads: [thread()] }),
		});
		expect(result).toMatchObject({ status: "unverified", comments: [], error: "gh: HTTP 502" });
	});

	test("no open CodeRabbit findings passes with native verdict and no synthesized score", async () => {
		const result = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead,
			now: () => 42,
			reviewThreads: () => ({
				ok: true,
				threads: [thread({ isResolved: true }), thread({ id: "T2", isOutdated: true })],
			}),
		});
		expect(result).toMatchObject({
			source: "pr",
			status: "completed",
			verdict: "pass",
			score: null,
			comments: [],
			headSha: "abc",
			at: 42,
		});
		expect(reviewPasses(config, result)).toBe(true);
		expect(mergeGate({ config, status, latest: result })).toMatchObject({ ok: true });
	});

	test("open unresolved CodeRabbit findings fail with comments listed", async () => {
		const result = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead,
			now: () => 42,
			reviewThreads: () => ({
				ok: true,
				threads: [
					thread(),
					thread({ id: "T2", path: "b.ts", line: 9, body: "race here" }),
					thread({ id: "T3", isResolved: true, body: "already fixed" }),
				],
			}),
		});
		expect(result.status).toBe("completed");
		expect(result.verdict).toBe("fail");
		expect(result.score).toBeNull();
		expect(result.comments).toEqual([
			{ body: "fix this", path: "a.ts", line: 3, threadId: "T1" },
			{ body: "race here", path: "b.ts", line: 9, threadId: "T2" },
		]);
		expect(reviewPasses(config, result)).toBe(false);
		expect(mergeGate({ config, status, latest: result })).toEqual({
			ok: false,
			reason: "CodeRabbit reported 2 open finding(s)",
		});
	});

	test("open CodeRabbit findings carry the severity stamped in their body", async () => {
		const result = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead,
			reviewThreads: () => ({
				ok: true,
				threads: [
					thread({ body: "_⚠️ Potential issue_ | _🟠 Major_\n\nguard the null case" }),
					thread({ id: "T2", body: "Severity: Critical\n\nthis corrupts data" }),
					thread({ id: "T3", body: "![minor](https://example.invalid/badge) tidy this up" }),
					thread({ id: "T4", isResolved: true, body: "_🔴 Critical_\n\nalready fixed" }),
				],
			}),
		});
		expect(result.comments).toEqual([
			{
				body: "_⚠️ Potential issue_ | _🟠 Major_\n\nguard the null case",
				path: "a.ts",
				line: 3,
				severity: "Major",
				category: "potential-issue",
				threadId: "T1",
			},
			{
				body: "Severity: Critical\n\nthis corrupts data",
				path: "a.ts",
				line: 3,
				severity: "Critical",
				threadId: "T2",
			},
			{
				body: "![minor](https://example.invalid/badge) tidy this up",
				path: "a.ts",
				line: 3,
				severity: "Minor",
				threadId: "T3",
			},
		]);
		expect(result.comments[1]).not.toHaveProperty("category");
		expect(result.comments[2]).not.toHaveProperty("category");
	});

	test("a CodeRabbit body with no severity marker carries no severity", async () => {
		const result = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead,
			reviewThreads: () => ({
				ok: true,
				threads: [
					thread({ body: "this is a major rewrite and a critical path, fix it" }),
					thread({
						id: "T2",
						body: '<img alt="P1" src="https://example.invalid/p"> badge finding',
					}),
				],
			}),
		});
		// Prose mentions of severity words are not a stamped marker, so no severity is synthesized for T1;
		// the shared badge mapping's severity (T2) is kept untouched.
		expect(result.comments).toEqual([
			{
				body: "this is a major rewrite and a critical path, fix it",
				path: "a.ts",
				line: 3,
				threadId: "T1",
			},
			{
				body: '<img alt="P1" src="https://example.invalid/p"> badge finding',
				path: "a.ts",
				line: 3,
				severity: "P1",
				threadId: "T2",
			},
		]);
		expect(result.comments[0]).not.toHaveProperty("severity");
		expect(result.comments[0]).not.toHaveProperty("category");
		expect(result.comments[1]).not.toHaveProperty("category");
	});

	test("a prose mention of a potential issue carries no category", async () => {
		const result = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead,
			reviewThreads: () => ({
				ok: true,
				threads: [thread({ body: "this looks like a potential issue in the null check, fix it" })],
			}),
		});
		expect(result.comments).toEqual([
			{
				body: "this looks like a potential issue in the null check, fix it",
				path: "a.ts",
				line: 3,
				threadId: "T1",
			},
		]);
		expect(result.comments[0]).not.toHaveProperty("category");
	});

	test("a failed thread scan is unverified, never a pass", async () => {
		const result = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead,
			reviewThreads: () => ({ ok: false, error: "gh: HTTP 502" }),
		});
		expect(result).toMatchObject({
			status: "unverified",
			score: null,
			comments: [],
			error: "gh: HTTP 502",
		});
		expect(result.verdict).toBeUndefined();
		expect(reviewPasses(config, result)).toBe(false);
	});

	test("the direct-threads path never reads head evidence and tolerates its absence", async () => {
		const failing = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewThreads: () => {
				throw new Error("must not be called");
			},
			threads: [thread()],
		});
		expect(failing.verdict).toBe("fail");
		const throwing = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead: () => {
				throw new Error("must not be called");
			},
			reviewThreads: () => ({ ok: true, threads: [] }),
			threads: [],
		});
		expect(throwing.verdict).toBe("pass");
	});

	test("direct thread fixtures use the same native verdict", async () => {
		const passing = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead,
			reviewThreads: () => ({ ok: true, threads: [] }),
			threads: [],
		});
		expect(passing.verdict).toBe("pass");
		const failing = await reviewWithCodeRabbit({
			headSha: "abc",
			reviewedHead,
			reviewThreads: () => ({ ok: true, threads: [] }),
			threads: [thread()],
		});
		expect(failing.verdict).toBe("fail");
	});
});

describe("CodeRabbit thread filtering", () => {
	const page = (logins: (string | null)[]) =>
		JSON.stringify({
			data: {
				repository: {
					pullRequest: {
						reviewThreads: {
							pageInfo: { hasNextPage: false },
							nodes: logins.map((login, i) => ({
								id: `T${i}`,
								isResolved: false,
								isOutdated: false,
								comments: {
									nodes: [
										{
											author: login === null ? null : { login },
											path: "a.ts",
											line: 1,
											originalLine: 1,
											body: `finding ${i}`,
										},
									],
								},
							})),
						},
					},
				},
			},
		});

	test("coderabbit logins keep only CodeRabbit threads, case-insensitively", () => {
		const parsed = parseThreadsPage(
			page(["coderabbitai", "CodeRabbitAI[bot]", "greptile-apps", "octocat", "coderabbit-fan"]),
			CODERABBIT_BOT_LOGINS,
		);
		expect(parsed.ok).toBe(true);
		if (parsed.ok)
			expect(parsed.threads.map((t) => t.author)).toEqual(["coderabbitai", "CodeRabbitAI[bot]"]);
	});

	test("the default (Greptile) filtering excludes CodeRabbit threads", () => {
		const parsed = parseThreadsPage(
			page(["coderabbitai", "coderabbitai[bot]", "greptile-apps[bot]"]),
		);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) expect(parsed.threads.map((t) => t.author)).toEqual(["greptile-apps[bot]"]);
	});
});

describe("reviewer none waiver gate", () => {
	const noneConfig: ShipConfig = { ...config, reviewer: "none" };
	const waiver: ReviewWaiver = {
		reviewer: "none",
		headSha: "abc",
		at: 1,
		reason: "explicit waiver",
	};

	test("merge gate accepts with a waiver for the PR head and no review round", () => {
		expect(reviewPasses(noneConfig, undefined, waiver)).toBe(true);
		expect(mergeGate({ config: noneConfig, status, waiver })).toMatchObject({ ok: true });
	});

	test("merge gate refuses without a waiver", () => {
		expect(reviewPasses(noneConfig, undefined)).toBe(false);
		expect(mergeGate({ config: noneConfig, status })).toEqual({
			ok: false,
			reason: "no review has run",
		});
	});

	test("a waiver for another head, or under another reviewer, does not pass", () => {
		expect(
			mergeGate({ config: noneConfig, status, waiver: { ...waiver, headSha: "other" } }),
		).toEqual({
			ok: false,
			reason: "no review has run",
		});
		expect(mergeGate({ config, status, waiver })).toEqual({
			ok: false,
			reason: "no review has run",
		});
		expect(reviewPasses(config, undefined, waiver)).toBe(false);
	});

	test("a waived merge still refuses on PR state and CI", () => {
		expect(
			mergeGate({ config: noneConfig, status: { ...status, checks: "failing" }, waiver }),
		).toEqual({
			ok: false,
			reason: "CI checks failing",
		});
	});
});

describe("reviewer config and selection", () => {
	test("coderabbit and none are valid ship.reviewer values; anything else is an error", () => {
		expect(mergeShip({ reviewer: "coderabbit" }, DEFAULT_SHIP_CONFIG).reviewer).toBe("coderabbit");
		expect(mergeShip({ reviewer: "none" }, DEFAULT_SHIP_CONFIG).reviewer).toBe("none");
		expect(() => mergeShip({ reviewer: "bogus" }, DEFAULT_SHIP_CONFIG)).toThrow(/ship\.reviewer/);
	});

	test("selection helpers name only their reviewer", () => {
		expect(usesCodeRabbitReviewer({ reviewer: "coderabbit" })).toBe(true);
		expect(usesCodeRabbitReviewer({ reviewer: "greptile" })).toBe(false);
		expect(usesNoReviewer({ reviewer: "none" })).toBe(true);
		expect(usesNoReviewer({ reviewer: "coderabbit" })).toBe(false);
	});

	test("the default reviewer is muse, so the CodeRabbit verdict path is opt-in (ADR-0022)", () => {
		expect(DEFAULT_SHIP_CONFIG.reviewer).toBe("muse");
		expect(usesCodeRabbitReviewer(DEFAULT_SHIP_CONFIG)).toBe(false);
	});
});
