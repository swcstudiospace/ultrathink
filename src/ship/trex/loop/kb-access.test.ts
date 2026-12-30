// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { KbQueryResult } from "../../../kb/read-interface.ts";
import { createTrexKbAccess, summarizeTrexKbContext, type TrexKbQueryFn } from "./kb-access.ts";

/** The assembly caps, mirrored from kb-access.ts (TREX_KB_MAX_HITS / TREX_KB_MAX_CHARS). */
const MAX_HITS = 12;
const MAX_CHARS = 6_000;

const FRESH: KbQueryResult["freshness"] = {
	status: "fresh",
	verdict: "fresh",
	wikiSha: "aaa111",
	wikiAt: "2026-12-11T00:00:00.000Z",
	mainSha: "aaa111",
	mainAt: "2026-12-11T00:00:00.000Z",
	staleFetch: false,
	fetchError: null,
	truncated: false,
};

const MISSING: KbQueryResult["freshness"] = {
	status: "missing",
	verdict: null,
	wikiSha: null,
	wikiAt: null,
	mainSha: null,
	mainAt: null,
	staleFetch: false,
	fetchError: null,
	truncated: false,
};

function result(partial: Partial<KbQueryResult>): KbQueryResult {
	return {
		interfaceVersion: "1.0.0",
		repo: "acme/widgets",
		topic: "src",
		freshness: FRESH,
		hits: [],
		...partial,
	};
}

function hit(file: string, excerpt: string) {
	return { file, module: "pay", score: 3, sources: [], usedBy: [], excerpt };
}

const SCOPE = { repo: "acme/widgets", cwd: "/repo", files: ["src/pay.ts", "src/refund.ts"] };

describe("createTrexKbAccess", () => {
	test("path-scopes by part, binds the scope's cwd as the KB repo dir, and carries freshness verbatim", async () => {
		const seen: { repoDir: string; topic: string; limit?: number }[] = [];
		const queryKb: TrexKbQueryFn = async (input) => {
			seen.push(input);
			return result({ topic: input.topic, hits: [hit("overview.md", "how pay works")] });
		};
		const context = await createTrexKbAccess({ queryKb })(SCOPE);
		expect(context?.status).toBe("present");
		expect(context?.snapshotSource).toBe("origin-openwiki");
		expect(context?.interfaceVersion).toBe("1.0.0");
		expect(context?.totalHits).toBe(1);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.repoDir).toBe("/repo");
		expect(seen[0]?.topic).toBe("src");
		expect(context?.parts[0]?.freshness).toEqual(FRESH);
		expect(context?.parts[0]?.files).toEqual(["src/pay.ts", "src/refund.ts"]);
		expect(context !== undefined && summarizeTrexKbContext(context)).toContain("present");
	});

	test("no scoped files is an empty context and never queries", async () => {
		let calls = 0;
		const queryKb: TrexKbQueryFn = async () => {
			calls += 1;
			return result({});
		};
		const context = await createTrexKbAccess({ queryKb })({ ...SCOPE, files: [] });
		expect(context?.status).toBe("empty");
		expect(context?.reason).toBe("no scoped files");
		expect(calls).toBe(0);
	});

	test("a missing wiki is a recorded missing status, not a failure", async () => {
		const queryKb: TrexKbQueryFn = async () => result({ freshness: MISSING });
		const context = await createTrexKbAccess({ queryKb })(SCOPE);
		expect(context?.status).toBe("missing");
		expect(context?.totalHits).toBe(0);
		expect(context?.parts[0]?.freshness?.status).toBe("missing");
	});

	test("a readable wiki with no matching page is empty, distinct from missing", async () => {
		const queryKb: TrexKbQueryFn = async () => result({ hits: [] });
		const context = await createTrexKbAccess({ queryKb })(SCOPE);
		expect(context?.status).toBe("empty");
	});

	test("a throwing query is recorded per part and never propagates", async () => {
		const queryKb: TrexKbQueryFn = async () => {
			throw new Error("wiki path exploded");
		};
		const context = await createTrexKbAccess({ queryKb })(SCOPE);
		expect(context?.status).toBe("missing");
		expect(context?.parts[0]?.freshness).toBeNull();
		expect(context?.parts[0]?.error).toContain("wiki path exploded");
	});

	test("the hit cap binds and truncation is recorded", async () => {
		const hits = Array.from({ length: MAX_HITS + 5 }, (_, i) => hit(`p${i}.md`, "x"));
		const queryKb: TrexKbQueryFn = async () => result({ hits });
		const context = await createTrexKbAccess({ queryKb })(SCOPE);
		expect(context?.totalHits).toBe(MAX_HITS);
		expect(context?.truncated).toBe(true);
	});

	test("the character cap binds and truncation is recorded", async () => {
		const big = "y".repeat(MAX_CHARS);
		const queryKb: TrexKbQueryFn = async () =>
			result({ hits: [hit("a.md", big), hit("b.md", "z")] });
		const context = await createTrexKbAccess({ queryKb })(SCOPE);
		expect(context?.totalChars).toBe(MAX_CHARS);
		expect(context?.totalHits).toBe(1);
		expect(context?.truncated).toBe(true);
	});
});
