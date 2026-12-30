// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The KB read interface (ULTRATHINK-163): ranking rides the existing
 * query path, freshness is surfaced in the result shape (fresh /
 * stale / missing), and the surface is read-only, all against a
 * fake loader; no real wiki in tests.
 */
import { describe, expect, test } from "bun:test";
import type { WikiSnapshot } from "../wiki/query.ts";
import {
	KB_READ_INTERFACE_VERSION,
	KB_READ_MAX_HITS,
	kbConnection,
	queryKb,
} from "./read-interface.ts";

function snapshot(overrides: Partial<WikiSnapshot> = {}): WikiSnapshot {
	return {
		repo: "claude-ultrathink",
		wikiSha: "w".repeat(40),
		wikiAt: "2026-12-29T00:00:00.000Z",
		mainSha: "m".repeat(40),
		mainAt: "2026-12-29T00:00:00.000Z",
		verdict: "fresh",
		pages: [
			{
				module: "ship",
				file: "ship.md",
				sourceSha: "s1",
				sources: ["src/ship/review-continuum.machine.ts"],
				usedBy: [],
				body: "The review continuum statechart and its rounds.",
				raw: "",
			},
			{
				module: "kb",
				file: "kb.md",
				sourceSha: "s2",
				sources: ["src/kb/lifecycle.ts"],
				usedBy: [],
				body: "Knowledge base lifecycle and generations.",
				raw: "",
			},
		],
		indexText: null,
		staleFetch: false,
		fetchError: null,
		truncated: false,
		defaultBranch: "main",
		...overrides,
	};
}

const load =
	(snap: WikiSnapshot | null): typeof import("../wiki/query.ts").loadWiki =>
	async () =>
		snap;

describe("queryKb", () => {
	test("ranks pages by the query path's scoring and stamps interface + freshness", async () => {
		const result = await queryKb(
			{ repoDir: "/repo", topic: "review continuum rounds" },
			{ loadWiki: load(snapshot()) },
		);
		expect(result.interfaceVersion).toBe(KB_READ_INTERFACE_VERSION);
		expect(result.repo).toBe("claude-ultrathink");
		expect(result.freshness).toMatchObject({
			status: "fresh",
			verdict: "fresh",
			staleFetch: false,
		});
		expect(result.hits.length).toBeGreaterThan(0);
		expect(result.hits[0]?.file).toBe("ship.md");
		expect(result.hits[0]?.sources).toEqual(["src/ship/review-continuum.machine.ts"]);
	});

	test("a missing wiki is a missing freshness with no hits, never a throw", async () => {
		const result = await queryKb({ repoDir: "/nope", topic: "anything" }, { loadWiki: load(null) });
		expect(result.freshness.status).toBe("missing");
		expect(result.freshness.verdict).toBeNull();
		expect(result.hits).toEqual([]);
	});

	test("a stale fetch or a non-fresh verdict surfaces as stale, with provenance intact", async () => {
		const stale = await queryKb(
			{ repoDir: "/repo", topic: "review" },
			{ loadWiki: load(snapshot({ staleFetch: true, fetchError: "boom" })) },
		);
		expect(stale.freshness).toMatchObject({
			status: "stale",
			staleFetch: true,
			fetchError: "boom",
		});
		const behind = await queryKb(
			{ repoDir: "/repo", topic: "review" },
			{ loadWiki: load(snapshot({ verdict: "stale" })) },
		);
		expect(behind.freshness.status).toBe("stale");
		expect(behind.freshness.wikiSha).toBe("w".repeat(40));
	});

	test("the hit limit is honoured and capped", async () => {
		const many = snapshot({
			pages: Array.from({ length: 40 }, (_, i) => ({
				module: "m",
				file: `p${i}.md`,
				sourceSha: "s",
				sources: [],
				usedBy: [],
				body: "review continuum rounds",
				raw: "",
			})),
		});
		const capped = await queryKb(
			{ repoDir: "/repo", topic: "review", limit: 1000 },
			{ loadWiki: load(many) },
		);
		expect(capped.hits.length).toBe(KB_READ_MAX_HITS);
		const two = await queryKb(
			{ repoDir: "/repo", topic: "review", limit: 2 },
			{ loadWiki: load(many) },
		);
		expect(two.hits.length).toBe(2);
		const zero = await queryKb(
			{ repoDir: "/repo", topic: "review", limit: 0 },
			{ loadWiki: load(many) },
		);
		expect(zero.hits.length).toBe(1);
	});
});

describe("kbConnection", () => {
	test("a readable wiki is connected, with its freshness and provenance", async () => {
		const connection = await kbConnection({ repoDir: "/repo" }, { loadWiki: load(snapshot()) });
		expect(connection.interfaceVersion).toBe(KB_READ_INTERFACE_VERSION);
		expect(connection.connected).toBe(true);
		expect(connection.repo).toBe("claude-ultrathink");
		expect(connection.freshness).toMatchObject({ status: "fresh", verdict: "fresh" });
	});

	test("a missing wiki is not connected and reads as missing, never a throw", async () => {
		const connection = await kbConnection({ repoDir: "/nope" }, { loadWiki: load(null) });
		expect(connection.connected).toBe(false);
		expect(connection.repo).toBe("/nope");
		expect(connection.freshness.status).toBe("missing");
		expect(connection.freshness.verdict).toBeNull();
	});

	test("a stale fetch is connected but stale", async () => {
		const connection = await kbConnection(
			{ repoDir: "/repo" },
			{ loadWiki: load(snapshot({ staleFetch: true })) },
		);
		expect(connection.connected).toBe(true);
		expect(connection.freshness.status).toBe("stale");
		expect(connection.freshness.staleFetch).toBe(true);
	});
});
