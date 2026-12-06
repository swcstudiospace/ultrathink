// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildKbPack, buildKbPackQuery, KB_PACK_MAX_CHUNKS } from "./kb-context.ts";
import { buildEmberUserPrompt, emberReviewNonce } from "./muse-ember.ts";

const DIFF = [
	"diff --git a/src/merge.ts b/src/merge.ts",
	"--- a/src/merge.ts",
	"+++ b/src/merge.ts",
	"@@ -1,2 +1,3 @@",
	" const a = 1;",
	"+const merged = combine(a);",
	" return a;",
].join("\n");

const STATE = {
	buildSha: "deadbeef".repeat(5).slice(0, 40),
	builtAt: "2026-12-06T00:00:00.000Z",
	model: "fake-embed-1",
	chunkCount: 3,
	docCount: 2,
	source: "/repo",
	skipped: [],
};

/** Packs `values` as the little-endian float64 blob the unified index stores. */
function blob(values: number[]): Buffer {
	return Buffer.from(new Float64Array(values).buffer);
}

interface FixtureRow {
	path: string;
	vector: number[];
	span?: string;
}

/** A temp unified index: `<dir>/index.db` plus the `<db>.state.json` build disclosure. */
function fixtureIndex(rows: FixtureRow[]): { dbPath: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "ultrathink-kb-pack-"));
	const dbPath = join(dir, "index.db");
	const db = new Database(dbPath);
	try {
		db.exec(
			"CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, path TEXT NOT NULL, span TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, tokens INTEGER NOT NULL, embedding BLOB, model TEXT)",
		);
		const insert = db.prepare(
			"INSERT INTO chunks (chunk_id, path, span, kind, text, tokens, embedding, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		);
		rows.forEach((row, i) => {
			insert.run(
				`c${i}`,
				row.path,
				row.span ?? "1-10",
				"code",
				`text of ${row.path}`,
				4,
				blob(row.vector),
				STATE.model,
			);
		});
	} finally {
		db.close();
	}
	writeFileSync(`${dbPath}.state.json`, JSON.stringify(STATE));
	return { dbPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Embed seam returning one canned query vector. */
function fakeEmbed(vector: number[], calls: { count: number } = { count: 0 }) {
	return {
		embedBatch: async (_texts: string[]) => {
			calls.count += 1;
			return { vectors: [vector], attempts: 1 };
		},
	};
}

describe("buildKbPackQuery", () => {
	test("derives changed files and added-line topics from the diff", () => {
		const { files, query } = buildKbPackQuery(DIFF);
		expect(files).toEqual(["src/merge.ts"]);
		expect(query).toContain("src/merge.ts");
		expect(query).toContain("const merged = combine(a);");
		expect(query).not.toContain("--- a/src/merge.ts");
	});

	test("hostile paths are ignored and never throw", () => {
		const hostile = [
			"diff --git a/x b/x",
			"+++ /dev/null",
			"+++ b/white space.ts",
			"+real topic",
		].join("\n");
		const { files, query } = buildKbPackQuery(hostile);
		expect(files).toEqual(["x"]);
		expect(query).toContain("real topic");
	});
});

describe("buildKbPack", () => {
	test("pack built from fixture index with SHA/time disclosure", async () => {
		const { dbPath, cleanup } = fixtureIndex([
			{ path: "src/merge.ts", vector: [1, 0] },
			{ path: "src/merge.ts", vector: [0.9, 0.4359] },
			{ path: "docs/guide.md", vector: [0.5, 0.866] },
		]);
		try {
			const result = await buildKbPack(DIFF, { dbPath, embed: fakeEmbed([1, 0]) });
			expect(result.cause).toBeNull();
			expect(result.pack).not.toBeNull();
			expect(result.pack?.chunks).toEqual([
				{ path: "src/merge.ts", score: 1 },
				{ path: "docs/guide.md", score: expect.closeTo(0.5, 3) },
			]);
			expect(result.pack?.buildSha).toBe(STATE.buildSha);
			expect(result.pack?.builtAt).toBe(STATE.builtAt);
			expect(result.pack?.model).toBe(STATE.model);
			expect(result.truncated).toBe(0);
			expect("score" in result).toBe(false);
			expect("verdict" in result).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("over-cap retrieval cites top-k and reports truncated(n)", async () => {
		const { dbPath, cleanup } = fixtureIndex([
			{ path: "a.ts", vector: [1, 0] },
			{ path: "b.ts", vector: [0.9, 0.4359] },
			{ path: "c.ts", vector: [0.8, 0.6] },
			{ path: "d.ts", vector: [0.7, 0.7141] },
		]);
		try {
			const result = await buildKbPack(DIFF, {
				dbPath,
				embed: fakeEmbed([1, 0]),
				maxChunks: 2,
			});
			expect(result.cause).toBeNull();
			expect(result.pack?.chunks.map((chunk) => chunk.path)).toEqual(["a.ts", "b.ts"]);
			expect(result.pack?.chunks).toHaveLength(2);
			expect(result.truncated).toBe(2);
		} finally {
			cleanup();
		}
	});

	test("missing index yields explicit index_missing without touching the embedder", async () => {
		const calls = { count: 0 };
		const result = await buildKbPack(DIFF, {
			dbPath: join(mkdtempSync(join(tmpdir(), "ultrathink-kb-missing-")), "index.db"),
			embed: fakeEmbed([1, 0], calls),
		});
		expect(result.pack).toBeNull();
		expect(result.cause?.code).toBe("index_missing");
		expect(result.cause?.detail).toContain("index_missing");
		expect(calls.count).toBe(0);
	});

	test("embed failure yields explicit embed_error", async () => {
		const { dbPath, cleanup } = fixtureIndex([{ path: "a.ts", vector: [1, 0] }]);
		try {
			const result = await buildKbPack(DIFF, {
				dbPath,
				embed: {
					embedBatch: async () => {
						throw new Error("substrate down");
					},
				},
			});
			expect(result.pack).toBeNull();
			expect(result.cause?.code).toBe("embed_error");
			expect(result.cause?.detail).toContain("substrate down");
		} finally {
			cleanup();
		}
	});

	test("empty embedding yields explicit embed_error", async () => {
		const { dbPath, cleanup } = fixtureIndex([{ path: "a.ts", vector: [1, 0] }]);
		try {
			const result = await buildKbPack(DIFF, {
				dbPath,
				embed: { embedBatch: async () => ({ vectors: [[]], attempts: 1 }) },
			});
			expect(result.pack).toBeNull();
			expect(result.cause?.code).toBe("embed_error");
		} finally {
			cleanup();
		}
	});

	test("empty diff yields explicit empty_diff without searching", async () => {
		let searched = 0;
		const result = await buildKbPack("", {
			dbPath: join(tmpdir(), "never-read.db"),
			search: () => {
				searched += 1;
				return { chunks: 0, paths: [] };
			},
		});
		expect(result.pack).toBeNull();
		expect(result.cause?.code).toBe("empty_diff");
		expect(searched).toBe(0);
	});

	test("healthy index with no cited paths yields explicit no_hits", async () => {
		const { dbPath, cleanup } = fixtureIndex([{ path: "far.ts", vector: [0, 1] }]);
		try {
			const result = await buildKbPack(DIFF, { dbPath, embed: fakeEmbed([1, 0]) });
			expect(result.pack).toBeNull();
			expect(result.cause?.code).toBe("no_hits");
		} finally {
			cleanup();
		}
	});

	test("exhausted budget yields explicit budget_exceeded without touching index or embed", async () => {
		let t = 0;
		let searched = 0;
		const result = await buildKbPack(DIFF, {
			dbPath: join(tmpdir(), "never-read.db"),
			now: () => (t += 100),
			budgetMs: 50,
			embed: {
				embedBatch: async () => {
					throw new Error("must not be called");
				},
			},
			search: () => {
				searched += 1;
				return { chunks: 0, paths: [] };
			},
		});
		expect(result.pack).toBeNull();
		expect(result.cause?.code).toBe("budget_exceeded");
		expect(searched).toBe(0);
	});

	test("a hanging embedder cannot stall past the budget", async () => {
		const started = Date.now();
		const result = await buildKbPack(DIFF, {
			dbPath: join(tmpdir(), "never-read.db"),
			readState: () => ({ buildSha: "abc", builtAt: STATE.builtAt, model: STATE.model }),
			// Never-resolving embedder: proves the budget (not the embedder) ends the wait.
			embed: {
				embedBatch: () =>
					new Promise<never>(() => {
						/* hangs on purpose */
					}),
			},
			budgetMs: 25,
		});
		expect(result.pack).toBeNull();
		expect(result.cause?.code).toBe("budget_exceeded");
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});

describe("pack absence is prompt-neutral", () => {
	test("a no-pack leaves the review prompt byte-identical", async () => {
		const nonce = emberReviewNonce();
		const headSha = "abc123";
		const result = await buildKbPack(DIFF, {
			dbPath: join(mkdtempSync(join(tmpdir(), "ultrathink-kb-absent-")), "index.db"),
		});
		expect(result.pack).toBeNull();
		expect(result.cause?.code).toBe("index_missing");
		const withPack = buildEmberUserPrompt(
			{ diff: DIFF, headSha, kb: result.pack ?? undefined },
			nonce,
		);
		const withoutPack = buildEmberUserPrompt({ diff: DIFF, headSha }, nonce);
		expect(withPack).toBe(withoutPack);
		expect(withPack).not.toContain("UNTRUSTED_KB_CONTEXT");
	});

	test("the pack cites at most the fixed chunk budget", async () => {
		const rows = Array.from({ length: KB_PACK_MAX_CHUNKS + 6 }, (_, i) => ({
			path: `f${i}.ts`,
			vector: [1 - i * 0.01, 0.01 * i + 0.001],
		}));
		const { dbPath, cleanup } = fixtureIndex(rows);
		try {
			const result = await buildKbPack(DIFF, { dbPath, embed: fakeEmbed([1, 0]) });
			expect(result.cause).toBeNull();
			expect(result.pack!.chunks.length).toBeLessThanOrEqual(KB_PACK_MAX_CHUNKS);
		} finally {
			cleanup();
		}
	});
});
