// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readdirSync,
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
	/** A pid verified dead (signal 0 answers ESRCH), retrying past instant reuse. */
	function deadPid(): number {
		for (let attempt = 0; attempt < 5; attempt++) {
			const pid = Bun.spawnSync(["true"]).pid;
			try {
				process.kill(pid, 0);
			} catch (error) {
				if (error instanceof Error && "code" in error && error.code === "ESRCH") return pid;
				throw error;
			}
			// Reused before we could check it; spawn another candidate.
		}
		throw new Error("could not obtain a provably dead pid");
	}

	function assertAlive(pid: number): void {
		expect(() => process.kill(pid, 0)).not.toThrow();
	}

	function lockedIndex(content: string): { root: string; dbPath: string; lockPath: string } {
		const root = fixtureRoot();
		const dbPath = join(root, ".ultrathink", "kb", "index.db");
		const lockPath = `${dbPath}.lock`;
		mkdirSync(dirname(lockPath), { recursive: true });
		writeFileSync(lockPath, content);
		return { root, dbPath, lockPath };
	}

	async function build(root: string, dbPath: string): Promise<number> {
		const result = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed: fakeEmbed(),
		});
		return result.chunkCount;
	}

	test("reclaims a lock whose holder process is gone", async () => {
		const { root, dbPath, lockPath } = lockedIndex(
			`pid=${deadPid()} startedAt=2026-12-06T17:17:55.493Z\n`,
		);
		// A claim orphaned by a crashed reclaimer is swept once aged out.
		const orphan = `${lockPath}.reclaim-${deadPid()}-deadbeef`;
		writeFileSync(orphan, "pid=999\n");
		const aged = new Date(Date.now() - 5 * 60_000);
		utimesSync(orphan, aged, aged);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
		expect(existsSync(lockPath)).toBe(false);
		expect(readdirSync(dirname(lockPath)).filter((name) => name.includes(".reclaim-"))).toEqual([]);
	});

	test("refuses a lock held by a live process", async () => {
		const holder = Bun.spawn(["sleep", "30"]);
		try {
			const content = `pid=${holder.pid} startedAt=2026-12-06T17:17:55.493Z\n`;
			const { root, dbPath, lockPath } = lockedIndex(content);
			await expect(build(root, dbPath)).rejects.toThrow("already in progress");
			expect(readFileSync(lockPath, "utf8")).toBe(content);
		} finally {
			holder.kill();
			await holder.exited;
		}
	});

	test("reclaims a lock written before the last boot even if its pid is in use", async () => {
		// Pid 1 is always alive, so only boot evidence (a foreign boot id) can free it.
		const { root, dbPath, lockPath } = lockedIndex(
			"pid=1 startedAt=2000-01-01T00:00:00.000Z bootId=00000000-0000-4000-8000-000000000000 uptimeMs=315360000000\n",
		);
		const beforeBoot = new Date("2000-01-01T00:00:00.000Z");
		utimesSync(lockPath, beforeBoot, beforeBoot);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
	});

	test("does not reclaim a live holder whose lock merely looks old after a clock step", async () => {
		const holder = Bun.spawn(["sleep", "30"]);
		try {
			// Same-boot monotonic evidence (uptimeMs=0) with an ancient wall mtime:
			// a forward clock jump must not free a live holder.
			const content = `pid=${holder.pid} startedAt=2000-01-01T00:00:00.000Z uptimeMs=0\n`;
			const { root, dbPath, lockPath } = lockedIndex(content);
			const before = new Date("2000-01-01T00:00:00.000Z");
			utimesSync(lockPath, before, before);
			await expect(build(root, dbPath)).rejects.toThrow("already in progress");
			expect(readFileSync(lockPath, "utf8")).toBe(content);
		} finally {
			holder.kill();
			await holder.exited;
		}
	});

	test("reclaims a lock naming this process when this process holds none", async () => {
		const { root, dbPath } = lockedIndex(
			`pid=${process.pid} startedAt=2026-12-06T17:17:55.493Z\n`,
		);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
	});

	test("refuses a second build in the same process while the first holds the lock", async () => {
		const root = fixtureRoot();
		const dbPath = join(root, ".ultrathink", "kb", "index.db");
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
		await expect(build(root, dbPath)).rejects.toThrow("already in progress");
		gate.resolve();
		expect((await first).chunkCount).toBeGreaterThan(0);
	});

	test("refuses a fresh lock with no pid and reclaims it once it has aged out", async () => {
		const { root, dbPath, lockPath } = lockedIndex("");
		await expect(build(root, dbPath)).rejects.toThrow("already in progress");
		const old = new Date(Date.now() - 5 * 60_000);
		utimesSync(lockPath, old, old);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
	});

	test("does not reclaim a live holder from a crafted huge uptimeMs", async () => {
		const holder = Bun.spawn(["sleep", "30"]);
		try {
			assertAlive(holder.pid);
			const content = `pid=${holder.pid} startedAt=2000-01-01T00:00:00.000Z uptimeMs=999999999999999999999\n`;
			const { root, dbPath, lockPath } = lockedIndex(content);
			await expect(build(root, dbPath)).rejects.toThrow("already in progress");
			expect(readFileSync(lockPath, "utf8")).toBe(content);
		} finally {
			holder.kill();
			await holder.exited;
		}
	});

	test("does not age-reclaim a no-pid lock carrying monotonic uptime evidence", async () => {
		const { root, dbPath, lockPath } = lockedIndex("uptimeMs=0\n");
		const old = new Date(Date.now() - 5 * 60_000);
		utimesSync(lockPath, old, old);
		await expect(build(root, dbPath)).rejects.toThrow("already in progress");
	});

	test("reclaims an aged legacy lock with a live-looking pid but no boot evidence", async () => {
		const { root, dbPath, lockPath } = lockedIndex(
			"pid=1 startedAt=2000-01-01T00:00:00.000Z\n",
		);
		const old = new Date(Date.now() - 5 * 60_000);
		utimesSync(lockPath, old, old);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
	});

	test("reclaims an aged lock with an oversized pid that cannot exist", async () => {
		const { root, dbPath, lockPath } = lockedIndex(
			"pid=9999999999 startedAt=2000-01-01T00:00:00.000Z\n",
		);
		const old = new Date(Date.now() - 5 * 60_000);
		utimesSync(lockPath, old, old);
		expect(await build(root, dbPath)).toBeGreaterThan(0);
	});
});
