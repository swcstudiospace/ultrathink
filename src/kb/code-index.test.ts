// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { EmbedNetworkError } from "./embed.ts";
import type { EmbedClient } from "./embed.ts";
import {
	OverBudgetError,
	buildUnifiedIndex,
	chunkCodeFile,
	chunkDocsFile,
	readBuildState,
	repoRealpathSync,
	readContainedRepoFile,
	walkRepoSource,
} from "./code-index.ts";

const SHA = "a".repeat(40);
const NOW = new Date("2026-12-06T00:00:00.000Z");

function sha256Hex(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

interface FakeEmbed extends EmbedClient {
	calls: string[][];
}

function fakeEmbed(model = "mini-1"): FakeEmbed {
	const calls: string[][] = [];
	return {
		config: { url: "http://mini:8080/embed", model },
		calls,
		embedBatch: async (texts: string[]) => {
			calls.push(texts);
			return {
				vectors: texts.map((text) => [text.length % 7, 1.5, -2.25, 0]),
				model,
				attempts: 1,
			};
		},
	};
}

function failingEmbed(): EmbedClient {
	return {
		config: { url: "http://mini:8080/embed" },
		embedBatch: async () => {
			throw new EmbedNetworkError("http://mini:8080/embed", "connection refused");
		},
	};
}

function writeTree(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, ...rel.split("/"));
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
}

function fixtureRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "code-index-"));
	writeTree(root, {
		"src/app.ts": `export function alpha(): number {\n\treturn 1;\n}\n\nexport class Beta {\n\trun(): void {}\n}\n`,
		"src/util.ts": `export const gamma = 3;\n`,
		"docs/guide.md": `# Guide\n\nIntro line.\n\n## Install\n\nStep one.\n\n## Usage\n\nStep two.\n`,
		"docs/adr/0001-record.md": `# ADR 0001\n\nDecision text.\n`,
		".ultrathink/kb/notes.md": `# Notes\n\nKept knowledge.\n`,
		"node_modules/dep/index.js": `module.exports = 1;\n`,
		".git/config": `[core]\n`,
		"kb/mirror.md": `# Vendored mirror\n`,
		"package-lock.json": `{"lockfileVersion": 3}\n`,
		"assets/logo.png": `not-really-a-png`,
	});
	return root;
}

function chunkRows(
	dbPath: string,
): { chunk_id: string; path: string; kind: string; model: string }[] {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db
			.query<{ chunk_id: string; path: string; kind: string; model: string }, []>(
				"SELECT chunk_id, path, kind, model FROM chunks ORDER BY chunk_id",
			)
			.all();
	} finally {
		db.close();
	}
}

function chunkEmbeddings(
	dbPath: string,
): { chunk_id: string; path: string; text: string; model: string; embedding: Uint8Array }[] {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db
			.query<
				{ chunk_id: string; path: string; text: string; model: string; embedding: Uint8Array },
				[]
			>("SELECT chunk_id, path, text, model, embedding FROM chunks ORDER BY chunk_id")
			.all();
	} finally {
		db.close();
	}
}

function blobHex(embedding: Uint8Array): string {
	return sha256Hex(Buffer.from(embedding));
}

describe("chunkCodeFile", () => {
	test("splits code at symbol boundaries with stable ids and spans", () => {
		const text = `export function alpha(): number {\n\treturn 1;\n}\n\nexport class Beta {\n\trun(): void {}\n}\n`;
		const chunks = chunkCodeFile("src/app.ts", text, 60);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks[0]?.id).toBe("src/app.ts#0");
		expect(chunks[1]?.id).toBe("src/app.ts#1");
		expect(chunks.map((chunk) => chunk.kind)).toEqual(chunks.map(() => "code"));
		expect(chunks[1]?.text).toContain("class Beta");
		expect(chunks[0]?.span).toBe("1-4");
		for (const chunk of chunks) expect(chunk.tokens).toBeGreaterThan(0);
	});

	test("an oversized block without boundaries falls back to overlapping windows", () => {
		const line = `const blob = "${"x".repeat(300)}";`;
		const chunks = chunkCodeFile("src/big.ts", `${line}\n`, 120);
		expect(chunks.length).toBeGreaterThan(1);
		for (const [n, chunk] of chunks.entries()) {
			expect(chunk.id).toBe(`src/big.ts#${n}`);
			expect(chunk.text.length).toBeLessThanOrEqual(120);
			expect(chunk.text.length).toBeGreaterThan(0);
		}
		const [first, second] = [chunks[0]?.text ?? "", chunks[1]?.text ?? ""];
		expect(second.slice(0, 60)).toBe(first.slice(-60));
	});
});

describe("chunkDocsFile", () => {
	test("docs chunk by heading sections and ADRs classify as adr", () => {
		const chunks = chunkDocsFile(
			"docs/guide.md",
			`# Guide\n\nIntro.\n\n## Install\n\nOne.\n\n## Usage\n\nTwo.\n`,
			60,
		);
		expect(chunks.length).toBe(3);
		expect(chunks.map((chunk) => chunk.kind)).toEqual(["docs", "docs", "docs"]);
		expect(chunks[1]?.text).toContain("## Install");
		const adr = chunkDocsFile("docs/adr/0001-record.md", `# ADR\n\nText.\n`);
		expect(adr.map((chunk) => chunk.kind)).toEqual(["adr"]);
	});
});

describe("repoRealpathSync (F-19: backslash filenames)", () => {
	test("`..` follows the filesystem, not the spelling", () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "kb-realpath-dots-")));
		mkdirSync(join(base, "deep", "dir"), { recursive: true });
		writeFileSync(join(base, "real.ts"), "x");
		writeFileSync(join(base, "deep", "real.ts"), "y");
		symlinkSync(join("deep", "dir"), join(base, "alias"));
		expect(repoRealpathSync(`${base}/deep/../real.ts`)).toBe(join(base, "real.ts"));
		expect(repoRealpathSync(`${base}/alias/../real.ts`)).toBe(join(base, "deep", "real.ts"));
		expect(() => repoRealpathSync(`${base}/missing/../real.ts`)).toThrow(/ENOENT/);
		expect(() => repoRealpathSync(`${base}/real.ts/../deep`)).toThrow(/ENOTDIR/);
	});

	test("resolves files, dirs, and symlinks whose names contain backslashes", () => {
		if (sep !== "/") return;
		const root = mkdtempSync(join(tmpdir(), "code-index-"));
		// tmpdir prefixes can themselves contain symlink components (macOS
		// /var -> /private/var); compare against the canonical root.
		const base = realpathSync(root);
		try {
			mkdirSync(join(base, "src", "d\\ir"), { recursive: true });
			writeFileSync(join(base, "src", "with\\back.ts"), "x");
			writeFileSync(join(base, "src", "d\\ir", "plain.ts"), "y");
			symlinkSync(join(base, "src", "with\\back.ts"), join(base, "src", "lnk\\link.ts"));
			writeFileSync(join(base, "src", "plain.ts"), "z");
			expect(repoRealpathSync(join(base, "src", "with\\back.ts"))).toBe(
				join(base, "src", "with\\back.ts"),
			);
			expect(repoRealpathSync(join(base, "src", "d\\ir", "plain.ts"))).toBe(
				join(base, "src", "d\\ir", "plain.ts"),
			);
			expect(repoRealpathSync(join(base, "src", "lnk\\link.ts"))).toBe(
				join(base, "src", "with\\back.ts"),
			);
			// `..` applies to the resolved physical prefix, like POSIX realpath.
			expect(repoRealpathSync(join(base, "src", "d\\ir", "..", "plain.ts"))).toBe(
				join(base, "src", "plain.ts"),
			);
			// Backslash-free paths keep native realpath behaviour exactly.
			expect(repoRealpathSync(join(base, "src", "plain.ts"))).toBe(
				realpathSync(join(base, "src", "plain.ts")),
			);
			// The contained reader reads a backslash-named file (walk finds it).
			expect(readContainedRepoFile(base, "src/with\\back.ts")).toBe("x");
			expect(walkRepoSource(base).map((f) => f.path)).toContain("src/with\\back.ts");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("walkRepoSource", () => {
	test("excludes vendored trees, lockfiles, binaries, and oversize files deterministically", () => {
		const root = fixtureRoot();
		const walked = walkRepoSource(root).map((file) => file.path);
		expect(walked).toEqual([
			".ultrathink/kb/notes.md",
			"docs/adr/0001-record.md",
			"docs/guide.md",
			"src/app.ts",
			"src/util.ts",
		]);
		const again = walkRepoSource(root).map((file) => file.path);
		expect(again).toEqual(walked);
		const capped = walkRepoSource(root, 30).map((file) => file.path);
		expect(capped).toEqual([".ultrathink/kb/notes.md", "docs/adr/0001-record.md", "src/util.ts"]);
	});

	test("F-16: walk order is DFS (a/b.ts before a.ts), not lexicographic by full path", () => {
		const root = mkdtempSync(join(tmpdir(), "code-index-walkorder-"));
		writeTree(root, { "a.ts": "export const a = 1;\n", "a/b.ts": "export const b = 1;\n" });
		expect(walkRepoSource(root).map((file) => file.path)).toEqual(["a/b.ts", "a.ts"]);
	});

	test("F-16/F-17: files under an in-tree dir alias report canonical path (alias visited first)", () => {
		if (sep !== "/") return;
		const root = mkdtempSync(join(tmpdir(), "code-index-alias-"));
		try {
			writeTree(root, { "src/real/file.ts": "export const x = 1;\n" });
			symlinkSync(join(root, "src", "real", "file.ts"), join(root, "src", "real", "link.ts"));
			// "aaa-alias" sorts before "src", so the alias is walked first.
			symlinkSync(join(root, "src", "real"), join(root, "aaa-alias"));
			expect(walkRepoSource(root).map((f) => f.path)).toEqual([
				"src/real/file.ts",
				"src/real/link.ts",
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a regular file named kb is walked and large whitespace-only files yield zero chunks", () => {
		const root = mkdtempSync(join(tmpdir(), "code-index-kbfile-"));
		writeTree(root, { kb: "plain text\n", "src/app.ts": "export const x = 1;\n" });
		expect(walkRepoSource(root).map((file) => file.path)).toEqual(["kb", "src/app.ts"]);
		// Whitespace-only, large enough to flush early at maxChars=40.
		expect(chunkCodeFile("src/blank.ts", `${" \t\n".repeat(200)}`, 40)).toEqual([]);
	});
});

describe("buildUnifiedIndex", () => {
	test("indexes a fixture tree with embeddings, lexical sidecar, and state", async () => {
		const root = fixtureRoot();
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const embed = fakeEmbed("mini-1");
		const result = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed,
			gitHead: SHA,
			now: () => NOW,
		});
		expect(result.chunkCount).toBeGreaterThan(0);
		expect(result.docCount).toBe(5);
		expect(result.state).toMatchObject({
			buildSha: SHA,
			builtAt: "2026-12-06T00:00:00.000Z",
			model: "mini-1",
			source: root,
		});
		expect(result.state.chunkCount).toBe(result.chunkCount);
		expect(result.state.docCount).toBe(5);
		expect(embed.calls.flat().length).toBe(result.chunkCount);

		const rows = chunkRows(dbPath);
		expect(rows.length).toBe(result.chunkCount);
		expect(new Set(rows.map((row) => row.path)).size).toBe(5);
		expect(rows.map((row) => row.model)).toEqual(rows.map(() => "mini-1"));
		const kinds = Object.fromEntries(rows.map((row) => [row.path, row.kind]));
		expect(kinds["src/app.ts"]).toBe("code");
		expect(kinds["docs/guide.md"]).toBe("docs");
		expect(kinds["docs/adr/0001-record.md"]).toBe("adr");

		const db = new Database(dbPath, { readonly: true });
		try {
			const lexical = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM lexical").get() as {
				n: number;
			};
			expect(lexical.n).toBe(result.chunkCount);
			const terms = db.query<{ terms: string }, []>("SELECT terms FROM lexical LIMIT 1").get() as {
				terms: string;
			};
			expect(terms.terms.length).toBeGreaterThan(0);
			const blob = db
				.query<{ embedding: Uint8Array }, []>("SELECT embedding FROM chunks LIMIT 1")
				.get() as { embedding: Uint8Array };
			expect(new Float64Array(blob.embedding.buffer, blob.embedding.byteOffset, 4).length).toBe(4);
		} finally {
			db.close();
		}

		const reread = readBuildState(dbPath);
		expect(reread).toMatchObject({ buildSha: SHA, model: "mini-1", chunkCount: result.chunkCount });
	});

	test("too-many-files refuses naming the reason", async () => {
		const root = fixtureRoot();
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const error = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed: fakeEmbed(),
			budgets: { maxFiles: 2 },
			gitHead: SHA,
			now: () => NOW,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(error).toBeInstanceOf(OverBudgetError);
		expect((error as OverBudgetError).reason).toBe("too-many-files");
	});

	test("too-many-bytes refuses naming the reason", async () => {
		const root = fixtureRoot();
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const error = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed: fakeEmbed(),
			budgets: { maxBytes: 1 },
			gitHead: SHA,
			now: () => NOW,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(error).toBeInstanceOf(OverBudgetError);
		expect((error as OverBudgetError).reason).toBe("too-many-bytes");
	});

	test("too-many-chunks refuses naming the reason", async () => {
		const root = fixtureRoot();
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const error = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed: fakeEmbed(),
			budgets: { maxChunks: 0 },
			gitHead: SHA,
			now: () => NOW,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(error).toBeInstanceOf(OverBudgetError);
		expect((error as OverBudgetError).reason).toBe("too-many-chunks");
	});

	test("file-too-large refuses naming the path", async () => {
		const root = fixtureRoot();
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const error = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed: fakeEmbed(),
			budgets: { maxFileBytes: 30 },
			gitHead: SHA,
			now: () => NOW,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(error).toBeInstanceOf(OverBudgetError);
		expect((error as OverBudgetError).reason).toBe("file-too-large");
		expect((error as Error).message).toContain("docs/guide.md");
	});

	test("F-25: pinned path symlinked out-of-tree is legitimately unindexed, in-tree paths still index", async () => {
		const root = mkdtempSync(join(tmpdir(), "code-index-f16-"));
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "src", "app.ts"), "export const x = 1;\n");
		const outside = join(mkdtempSync(join(tmpdir(), "code-index-f16-out-")), "big.ts");
		writeFileSync(outside, "export const big = 1;\n");
		symlinkSync(outside, join(root, "src", "evil.ts"));
		// Directory symlink pinned as a path: walk reports its files under
		// canonical paths, never the link path itself.
		mkdirSync(join(root, "real"), { recursive: true });
		writeFileSync(join(root, "real", "r.ts"), "export const r = 1;\n");
		symlinkSync(join(root, "real"), join(root, "linkdir"), "dir");
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const result = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed: fakeEmbed(),
			gitHead: SHA,
			now: () => NOW,
			pinnedHeadPaths: new Set(["src/app.ts", "src/evil.ts", "linkdir"]),
			pinnedHeadText: (p) => (p === "src/app.ts" ? "export const x = 1;\n" : null),
		});
		expect(result.chunkCount).toBeGreaterThan(0);
		const paths = chunkRows(dbPath).map((row) => row.path);
		expect(paths).toContain("src/app.ts");
		expect(paths).not.toContain("src/evil.ts");
		expect(paths).not.toContain("linkdir");
	});

	test("F-28: pinned file under a swapped parent symlink is not exempt onto the walked canonical file", async () => {
		const root = mkdtempSync(join(tmpdir(), "code-index-f28-"));
		mkdirSync(join(root, "src"), { recursive: true });
		mkdirSync(join(root, "real"), { recursive: true });
		writeFileSync(join(root, "src", "app.ts"), "export const srcv = 1;\n");
		writeFileSync(join(root, "real", "app.ts"), "export const realv = 2;\n");
		// Swap the pinned file's parent dir for a symlink to a walked in-tree
		// dir containing a same-named file: canonicalCovered must not exempt
		// src/app.ts, whose HEAD blob was never read.
		rmSync(join(root, "src"), { recursive: true, force: true });
		symlinkSync(join(root, "real"), join(root, "src"), "dir");
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const error = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed: fakeEmbed(),
			gitHead: SHA,
			now: () => NOW,
			pinnedHeadPaths: new Set(["src/app.ts", "real/app.ts"]),
			pinnedHeadText: (p) =>
				p === "src/app.ts" ? "export const srcv = 1;\n" : "export const realv = 2;\n",
		}).then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("src/app.ts");
	});

	test("embed failure propagates typed and leaves the prior index byte-identical", async () => {
		const root = fixtureRoot();
		const dir = mkdtempSync(join(tmpdir(), "code-index-db-"));
		const dbPath = join(dir, "index.db");
		const good = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed: fakeEmbed("mini-1"),
			gitHead: SHA,
			now: () => NOW,
		});
		expect(good.chunkCount).toBeGreaterThan(0);
		const beforeDb = readFileSync(dbPath);
		const beforeState = readFileSync(`${dbPath}.state.json`);

		writeFileSync(join(root, "src", "added.ts"), "export const extra = 1;\n");
		const error = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed: failingEmbed(),
			gitHead: SHA,
			now: () => NOW,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(error).toBeInstanceOf(EmbedNetworkError);
		expect(sha256Hex(readFileSync(dbPath))).toBe(sha256Hex(beforeDb));
		expect(sha256Hex(readFileSync(`${dbPath}.state.json`))).toBe(sha256Hex(beforeState));
		expect(chunkRows(dbPath).length).toBe(good.chunkCount);
	});

	test("two builds over one tree produce identical chunk identity and order", async () => {
		const root = fixtureRoot();
		const first = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const second = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const opts = { repoRoot: root, gitHead: SHA, now: () => NOW, batchSize: 2 };
		await buildUnifiedIndex({ ...opts, dbPath: first, embed: fakeEmbed("mini-1") });
		await buildUnifiedIndex({ ...opts, dbPath: second, embed: fakeEmbed("mini-1") });
		expect(chunkRows(first)).toEqual(chunkRows(second));
	});

	test("second build reuses unchanged chunks and embeds only the changed file", async () => {
		const root = fixtureRoot();
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const opts = { repoRoot: root, gitHead: SHA, now: () => NOW };
		const first = await buildUnifiedIndex({ ...opts, dbPath, embed: fakeEmbed("mini-1") });
		expect(first.reusedChunks).toBe(0);
		expect(first.embeddedChunks).toBe(first.chunkCount);
		const firstBlobs = new Map(
			chunkEmbeddings(dbPath).map((row) => [row.text, blobHex(row.embedding)]),
		);

		// Unchanged rebuild: everything reused, the embed client is never called.
		const secondEmbed = fakeEmbed("mini-1");
		const second = await buildUnifiedIndex({ ...opts, dbPath, embed: secondEmbed });
		expect(secondEmbed.calls).toEqual([]);
		expect(second.reusedChunks).toBe(second.chunkCount);
		expect(second.embeddedChunks).toBe(0);
		expect(second.state.reusedChunks).toBe(second.chunkCount);
		expect(readBuildState(dbPath)).toMatchObject({
			reusedChunks: second.chunkCount,
			embeddedChunks: 0,
			model: "mini-1",
		});

		// Change one file and remove another: only the changed file's chunks embed.
		const changedText = "export const gamma = 42;\nexport const delta = 4;\n";
		writeFileSync(join(root, "src", "util.ts"), changedText);
		rmSync(join(root, "docs", "guide.md"));
		const changedChunks = chunkCodeFile("src/util.ts", changedText);
		const thirdEmbed = fakeEmbed("mini-1");
		const third = await buildUnifiedIndex({ ...opts, dbPath, embed: thirdEmbed });
		expect(thirdEmbed.calls.flat()).toEqual(changedChunks.map((chunk) => chunk.text));
		expect(third.embeddedChunks).toBe(changedChunks.length);
		expect(third.reusedChunks).toBe(third.chunkCount - third.embeddedChunks);
		expect(third.reusedChunks + third.embeddedChunks).toBe(third.chunkCount);
		const rows = chunkEmbeddings(dbPath);
		expect(rows.map((row) => row.path)).not.toContain("docs/guide.md");
		expect(rows.length).toBe(third.chunkCount);
		// Reused embeddings are byte-identical to the first build's blobs for the same text.
		for (const row of rows) {
			const prior = firstBlobs.get(row.text);
			if (prior !== undefined) expect(blobHex(row.embedding)).toBe(prior);
		}
		// Querying still works over the swapped DB.
		const db = new Database(dbPath, { readonly: true });
		try {
			const lexical = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM lexical").get() as {
				n: number;
			};
			expect(lexical.n).toBe(third.chunkCount);
			const hits = db
				.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM chunks WHERE text LIKE '%alpha%'")
				.get() as { n: number };
			expect(hits.n).toBeGreaterThan(0);
		} finally {
			db.close();
		}
	});

	test("corrupt previous DB falls back to a full embed and still builds", async () => {
		const root = fixtureRoot();
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const opts = { repoRoot: root, gitHead: SHA, now: () => NOW };
		const first = await buildUnifiedIndex({ ...opts, dbPath, embed: fakeEmbed("mini-1") });
		writeFileSync(dbPath, "not a sqlite database");
		for (const suffix of ["-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
		const embed = fakeEmbed("mini-1");
		const second = await buildUnifiedIndex({ ...opts, dbPath, embed });
		expect(second.reusedChunks).toBe(0);
		expect(second.embeddedChunks).toBe(second.chunkCount);
		expect(embed.calls.flat().length).toBe(second.chunkCount);
		expect(chunkRows(dbPath).length).toBe(first.chunkCount);
	});

	test("a different embedding model re-embeds hits instead of mixing models", async () => {
		const root = fixtureRoot();
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const opts = { repoRoot: root, gitHead: SHA, now: () => NOW };
		await buildUnifiedIndex({ ...opts, dbPath, embed: fakeEmbed("mini-1") });
		writeFileSync(join(root, "src", "util.ts"), "export const gamma = 99;\n");
		const embed = fakeEmbed("mini-2");
		const second = await buildUnifiedIndex({ ...opts, dbPath, embed });
		expect(second.reusedChunks).toBe(0);
		expect(second.embeddedChunks).toBe(second.chunkCount);
		expect(embed.calls.flat().length).toBe(second.chunkCount);
		const rows = chunkEmbeddings(dbPath);
		expect(rows.map((row) => row.model)).toEqual(rows.map(() => "mini-2"));
		expect(second.state.model).toBe("mini-2");
	});

	test("readBuildState tolerates a state file without reuse counters", () => {
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		writeFileSync(
			`${dbPath}.state.json`,
			JSON.stringify({
				buildSha: SHA,
				builtAt: NOW.toISOString(),
				model: "mini-1",
				chunkCount: 7,
				docCount: 3,
				source: "/repo",
				skipped: [],
			}),
		);
		expect(readBuildState(dbPath)).toMatchObject({
			chunkCount: 7,
			reusedChunks: 0,
			embeddedChunks: 7,
		});
	});
});

describe("buildUnifiedIndex lock recovery", () => {
	function indexPaths(): { root: string; dbPath: string; lockPath: string } {
		const root = fixtureRoot();
		const dbPath = join(root, ".ultrathink", "kb", "index.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		return { root, dbPath, lockPath: `${dbPath}.lock` };
	}

	async function build(root: string, dbPath: string): Promise<number> {
		const result = await buildUnifiedIndex({ repoRoot: root, dbPath, embed: fakeEmbed() });
		return result.chunkCount;
	}

	function age(path: string): void {
		const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
		utimesSync(path, old, old);
	}

	test.each([
		["a process that is gone", "pid=999999999 startedAt=2026-12-06T17:17:55.493Z\n", false],
		["a pid now used by another process", `pid=${process.pid} startedAt=x start=proc:1\n`, false],
		["a pre-change build whose pid was reused long ago", `pid=${process.ppid} startedAt=x\n`, true],
		["a planted note naming pid 1", "pid=1 startedAt=x\n", false],
		["a holder that died before naming itself", "", true],
	])("replaces a lock left by %s", async (_case, content, old) => {
		const { root, dbPath, lockPath } = indexPaths();
		writeFileSync(lockPath, content);
		if (old) age(lockPath);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
		expect(existsSync(lockPath)).toBe(false);
	});

	// A build from before this change holds the index by this file alone.
	test.each([
		["names a running process", `pid=${process.ppid} startedAt=2026-12-06T00:00:00.000Z\n`],
		["has not named itself yet", ""],
	])("honours a fresh lock from a pre-change build that %s", async (_case, content) => {
		const { root, dbPath, lockPath } = indexPaths();
		writeFileSync(lockPath, content);
		await expect(build(root, dbPath)).rejects.toMatchObject({ name: "CodeIndexLockError" });
		expect(readFileSync(lockPath, "utf8")).toBe(content);
	});

	test("moves a symlink planted as the lock aside without touching its target", async () => {
		const { root, dbPath, lockPath } = indexPaths();
		const target = join(root, "untouched.txt");
		writeFileSync(target, "keep me");
		symlinkSync(target, lockPath);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
		expect(readFileSync(target, "utf8")).toBe("keep me");
	});

	test("recovers when a directory or a file is planted on the lock paths", async () => {
		const { root, dbPath, lockPath } = indexPaths();
		mkdirSync(lockPath);
		writeFileSync(`${lockPath}.guard`, "planted");
		expect(await build(root, dbPath)).toBeGreaterThan(0);
		expect(existsSync(lockPath)).toBe(false);
	});

	test("does not read through a lock swapped for a symlink after its type check", async () => {
		const { root, dbPath, lockPath } = indexPaths();
		const target = join(root, "private.txt");
		writeFileSync(target, "not-for-logs");
		symlinkSync(target, lockPath);
		// The check sees a regular file, as it would just before the swap.
		const real = fs.lstatSync;
		const lstat = spyOn(fs, "lstatSync").mockImplementation(((path: string, options?: never) =>
			real(path === lockPath ? target : path, options)) as typeof fs.lstatSync);
		try {
			const failure = await build(root, dbPath).catch((error: unknown) => String(error));
			expect(failure).toContain("already in progress");
			expect(failure).not.toContain("not-for-logs");
			// Proves the stand-in was used, so the swap really got past the check.
			expect(lstat).toHaveBeenCalledWith(lockPath);
		} finally {
			lstat.mockRestore();
		}
	});

	test("replaces a lock dated far in the future", async () => {
		const { root, dbPath, lockPath } = indexPaths();
		writeFileSync(lockPath, `pid=${process.ppid} startedAt=x\n`);
		const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
		utimesSync(lockPath, future, future);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
	});

	test("keeps control characters from a planted note out of its error", async () => {
		const { root, dbPath, lockPath } = indexPaths();
		writeFileSync(lockPath, `pid=${process.ppid} \u001b]52;c;eA==\u0007\n`);
		const failure = await build(root, dbPath).catch((error: unknown) => String(error));
		expect(failure).toContain(`pid=${process.ppid} ]52`);
		expect(failure).not.toContain("\u001b");
		expect(failure).not.toContain("\u0007");
	});

	test("leaves no lock behind when its note cannot be written", async () => {
		const { root, dbPath, lockPath } = indexPaths();
		const real = fs.writeFileSync;
		const write = spyOn(fs, "writeFileSync").mockImplementation(((
			path: never,
			...rest: never[]
		) => {
			if (typeof path === "number") throw new Error("disk full");
			return real(path, ...(rest as [never]));
		}) as typeof fs.writeFileSync);
		try {
			await expect(build(root, dbPath)).rejects.toThrow("disk full");
		} finally {
			write.mockRestore();
		}
		expect(existsSync(lockPath)).toBe(false);
	});

	test("keeps a directory swapped in where an abandoned lock was judged", async () => {
		const { root, dbPath, lockPath } = indexPaths();
		const target = join(root, "stale-note");
		writeFileSync(target, "");
		age(target);
		mkdirSync(lockPath);
		writeFileSync(join(lockPath, "kept"), "keep me");
		// The checks see an old regular file, as they would just before the swap.
		const real = fs.lstatSync;
		const lstat = spyOn(fs, "lstatSync").mockImplementation(((path: string, options?: never) =>
			real(path === lockPath ? target : path, options)) as typeof fs.lstatSync);
		try {
			await expect(build(root, dbPath)).rejects.toMatchObject({ name: "CodeIndexLockError" });
		} finally {
			lstat.mockRestore();
		}
		expect(readFileSync(join(lockPath, "kept"), "utf8")).toBe("keep me");
	});

	test("does not replace the index once its lock was taken over", async () => {
		const { root } = indexPaths();
		// Outside the tree being indexed: a walked file must not change mid-build.
		const dbPath = join(mkdtempSync(join(tmpdir(), "code-index-db-")), "index.db");
		const lockPath = `${dbPath}.lock`;
		await build(root, dbPath);
		const before = readFileSync(dbPath);
		writeFileSync(join(root, "src", "util.ts"), "export const gamma = 99;\n");
		const inner = fakeEmbed();
		const embed: EmbedClient = {
			...inner,
			embedBatch: async (texts) => {
				writeFileSync(lockPath, "someone else\n");
				return inner.embedBatch(texts);
			},
		};
		await expect(buildUnifiedIndex({ repoRoot: root, dbPath, embed })).rejects.toThrow(
			"was taken during the build",
		);
		expect(readFileSync(dbPath).equals(before)).toBe(true);
		expect(readFileSync(lockPath, "utf8")).toBe("someone else\n");
	});

	test("refuses a second build in this process while the first is running", async () => {
		const { root, dbPath, lockPath } = indexPaths();
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const inner = fakeEmbed();
		const slow: EmbedClient = {
			...inner,
			embedBatch: async (texts) => {
				entered.resolve();
				await gate.promise;
				return inner.embedBatch(texts);
			},
		};
		const first = buildUnifiedIndex({ repoRoot: root, dbPath, embed: slow });
		await entered.promise;
		// However old the file, a verified live holder keeps it.
		age(lockPath);
		// Callers such as the daemon tell a held lock apart by this name.
		await expect(build(root, dbPath)).rejects.toMatchObject({ name: "CodeIndexLockError" });
		expect(readFileSync(lockPath, "utf8")).toContain(`pid=${process.pid} `);
		gate.resolve();
		expect((await first).chunkCount).toBeGreaterThan(0);
		expect(existsSync(lockPath)).toBe(false);
	});

	test("blocks while another process is building and recovers once it is killed", async () => {
		const { root, dbPath, lockPath } = indexPaths();
		const script = `
			const { buildUnifiedIndex } = await import(process.argv[1]);
			const embed = {
				model: "mini-1",
				embedBatch: () => {
					process.stdout.write("held");
					return new Promise(() => {});
				},
			};
			setInterval(() => {}, 1000);
			await buildUnifiedIndex({ repoRoot: process.argv[2], dbPath: process.argv[3], embed });
		`;
		const module = join(import.meta.dir, "code-index.ts");
		const holder = Bun.spawn([process.execPath, "-e", script, module, root, dbPath], {
			stdout: "pipe",
		});
		try {
			await holder.stdout.getReader().read();
			await expect(build(root, dbPath)).rejects.toThrow(`pid=${holder.pid}`);
		} finally {
			holder.kill("SIGKILL");
			await holder.exited;
		}
		expect(existsSync(lockPath)).toBe(true);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
		expect(existsSync(lockPath)).toBe(false);
	});
});
