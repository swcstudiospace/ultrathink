// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { Run } from "../ship/types.ts";
import { runKbCli } from "./cli.ts";
import {
	chunkCodeFile,
	migrateIndexDb,
	normalizeLineEndings,
	OverBudgetError,
	readContainedRepoFile,
	walkRepoSource,
} from "./code-index.ts";
import type { EmbedClient } from "./embed.ts";
import {
	applyGeneration,
	bootstrapGenerations,
	deriveChangedSet,
	readGenerationPointer,
	readGenerationManifest,
	GenerationError,
	GenerationLockError,
	WrongBaseError,
	WrongRepoError,
	type ChangedFile,
} from "./generations.ts";

const NOW = new Date("2026-12-13T00:00:00.000Z");

function fakeEmbed(model = "mini-1"): EmbedClient {
	return {
		config: { url: "http://mini:8080/embed", model },
		embedBatch: async (texts: string[]) => ({
			vectors: texts.map((text) => [text.length % 7, 1.5, -2.25, 0]),
			model,
			attempts: 1,
		}),
	};
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function writeFiles(root: string, files: Record<string, string | Buffer | null>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, ...rel.split("/"));
		if (content === null) {
			rmSync(full, { force: true });
		} else {
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		}
	}
}

function commitAll(root: string, message: string): string {
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", message);
	return git(root, "rev-parse", "HEAD");
}

function makeRepo(files: Record<string, string>): { root: string; head: string } {
	const root = mkdtempSync(join(tmpdir(), "kb-gen-repo-"));
	git(root, "init", "-q");
	git(root, "symbolic-ref", "HEAD", "refs/heads/main");
	git(root, "config", "user.email", "kb-gen@example.test");
	git(root, "config", "user.name", "KB Gen Fixture");
	git(root, "config", "commit.gpgsign", "false");
	writeFiles(root, files);
	const head = commitAll(root, "initial");
	return { root, head };
}

function kbDir(): string {
	return mkdtempSync(join(tmpdir(), "kb-gen-dir-"));
}

async function bootstrap(root: string, dir: string): Promise<void> {
	await bootstrapGenerations(dir, root, { embed: fakeEmbed(), now: () => NOW });
}

function bundlePath(dir: string): string {
	const pointer = readGenerationPointer(dir);
	if (pointer === null) throw new Error("expected a generations pointer");
	const entry = pointer.generations.find((e) => e.generation === pointer.currentGeneration);
	if (entry === undefined) throw new Error("expected a current generation entry");
	return join(dir, "generations", entry.bundleFile);
}

interface FileRows {
	chunks: { chunk_id: string; text: string }[];
	lexicalCount: number;
	kbFile: { content_hash: string; chunk_count: number; head_sha: string } | null;
}

function fileRows(dbPath: string, path: string): FileRows {
	const db = new Database(dbPath, { readonly: true });
	try {
		const chunks = db
			.query<{ chunk_id: string; text: string }, [string]>(
				"SELECT chunk_id, text FROM chunks WHERE path = ? ORDER BY chunk_id",
			)
			.all(path);
		const lexical = db
			.query<{ n: number }, [string]>(
				"SELECT COUNT(*) AS n FROM lexical WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE path = ?)",
			)
			.get(path);
		const kbFile = db
			.query<{ content_hash: string; chunk_count: number; head_sha: string }, [string]>(
				"SELECT content_hash, chunk_count, head_sha FROM kb_files WHERE path = ?",
			)
			.get(path);
		return { chunks, lexicalCount: lexical?.n ?? 0, kbFile: kbFile ?? null };
	} finally {
		db.close();
	}
}

function metaValue(dbPath: string, key: string): string {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db
			.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
			.get(key);
		return row?.value ?? "";
	} finally {
		db.close();
	}
}

const APP_V1 = "export function alpha(): number {\n\treturn 1;\n}\n";
const APP_V2 = "export function alpha(): number {\n\treturn 2;\n}\n\nexport const extra = 9;\n";
const UTIL_V1 = "export const gamma = 3;\n";
const UTIL_V2 = "export const gamma = 4;\n";

describe("bootstrapGenerations", () => {
	test("creates generation 0: bundle, manifest, pointer, kb_files inventory, provenance", async () => {
		const { root, head } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		const manifest = await bootstrapGenerations(dir, root, {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		expect(manifest.generation).toBe(0);
		expect(manifest.parentGeneration).toBe(-1);
		expect(manifest.headSha).toBe(head);
		expect(manifest.baseSha).toBe(head);
		expect(manifest.counts).toEqual({
			filesBefore: 0,
			filesAfter: 2,
			chunksBefore: 0,
			chunksAfter: 2,
		});
		expect(manifest.escalatedToFullBuild).toBe(false);
		expect(manifest.embeddingsPending).toBe(0);
		expect(manifest.dbSha256).toMatch(/^[0-9a-f]{64}$/);

		const pointer = readGenerationPointer(dir);
		expect(pointer?.currentGeneration).toBe(0);
		expect(pointer?.headSha).toBe(head);
		expect(pointer?.generations).toHaveLength(1);

		const dbPath = bundlePath(dir);
		const app = fileRows(dbPath, "src/app.ts");
		expect(app.chunks).toHaveLength(1);
		expect(app.lexicalCount).toBe(1);
		expect(app.kbFile?.chunk_count).toBe(1);
		expect(app.kbFile?.head_sha).toBe(head);
		expect(metaValue(dbPath, "kb.generation")).toBe("0");
		expect(metaValue(dbPath, "kb.head_sha")).toBe(head);

		const onDisk = JSON.parse(
			readFileSync(join(dir, "generations", "gen-0.manifest.json"), "utf8"),
		) as { dbSha256: string };
		expect(onDisk.dbSha256).toBe(manifest.dbSha256);
	});

	test("zero-chunk file: kb_files row, filesAfter and docCount all count it (F-31)", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1, "src/empty.ts": "" });
		const dir = kbDir();
		const manifest = await bootstrapGenerations(dir, root, { embed: fakeEmbed(), now: () => NOW });
		expect(manifest.counts.filesAfter).toBe(2);
		const empty = fileRows(bundlePath(dir), "src/empty.ts");
		expect(empty.chunks).toHaveLength(0);
		expect(empty.kbFile?.chunk_count).toBe(0);
		expect(metaValue(bundlePath(dir), "docCount")).toBe("2");
	});

	test("in-tree symlink is indexed under its link path; out-of-tree symlink is not indexed", async () => {
		const { root } = makeRepo({ "src/real.ts": APP_V1 });
		const outside = join(mkdtempSync(join(tmpdir(), "kb-gen-out-")), "secret.ts");
		writeFileSync(outside, "export const secret = 1;\n");
		symlinkSync(join(root, "src", "real.ts"), join(root, "src", "link.ts"));
		symlinkSync(outside, join(root, "src", "escape.ts"));
		commitAll(root, "symlinks");
		const dir = kbDir();
		await bootstrapGenerations(dir, root, { embed: fakeEmbed(), now: () => NOW });
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "src/link.ts").chunks).toHaveLength(1);
		expect(fileRows(dbPath, "src/escape.ts").chunks).toHaveLength(0);
		expect(fileRows(dbPath, "src/escape.ts").kbFile).toBeNull();
	});

	test("F-16: bootstrap from a worktree subdirectory fails closed", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		await expect(
			bootstrapGenerations(dir, join(root, "src"), { embed: fakeEmbed(), now: () => NOW }),
		).rejects.toThrow(/not the worktree toplevel/);
		expect(readGenerationPointer(dir)).toBeNull();
	});

	test("F-17: nofollow-fallback reader still enforces containment", () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		expect(
			readContainedRepoFile(root, "src/app.ts", 1_000_000, { allowNoFollowFallback: true }),
		).toContain("alpha");
		expect(
			readContainedRepoFile(root, "../outside.ts", 1_000_000, { allowNoFollowFallback: true }),
		).toBeNull();
	});
});

describe("applyGeneration changed-set derivation", () => {
	test("merge-commit range: only the merged branch's file changes, rows follow head", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		git(root, "checkout", "-q", "-b", "feature");
		writeFiles(root, { "src/app.ts": APP_V2 });
		commitAll(root, "feature work");
		git(root, "checkout", "-q", "main");
		writeFiles(root, { "src/util.ts": UTIL_V2 });
		const base = commitAll(root, "main work");
		await bootstrap(root, dir);
		git(root, "merge", "-q", "--no-ff", "feature", "-m", "merge feature");
		const head = git(root, "rev-parse", "HEAD");

		expect(deriveChangedSet(root, base, head)).toEqual([{ path: "src/app.ts", status: "M" }]);
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{
				embed: fakeEmbed(),
				now: () => NOW,
			},
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		expect(manifest.generation).toBe(1);
		expect(manifest.parentGeneration).toBe(0);
		expect(manifest.counts.filesBefore).toBe(2);
		expect(manifest.counts.filesAfter).toBe(2);

		const dbPath = bundlePath(dir);
		const app = fileRows(dbPath, "src/app.ts");
		expect(app.chunks.map((c) => c.text).join("\n")).toContain("return 2");
		expect(app.kbFile?.head_sha).toBe(head);
		const util = fileRows(dbPath, "src/util.ts");
		expect(util.chunks.map((c) => c.text).join("\n")).toContain("gamma = 4");
		expect(metaValue(dbPath, "kb.generation")).toBe("1");
		expect(metaValue(dbPath, "kb.base_sha")).toBe(base);
	});

	test("another spelling of the pointer's repo still applies", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change");
		const repo = `${readGenerationPointer(dir)?.repo.toUpperCase()}.git`;
		await applyGeneration(
			dir,
			{ repo, repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(readGenerationPointer(dir)?.headSha).toBe(head);
	});

	test("apply for a different repo than the pointer chain is refused (WrongRepoError)", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change");
		await expect(
			applyGeneration(
				dir,
				{ repo: "other/repo", repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
				{ embed: fakeEmbed(), now: () => NOW },
			),
		).rejects.toBeInstanceOf(WrongRepoError);
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(0);
		expect(readGenerationPointer(dir)?.headSha).toBe(base);
	});

	test("squash-merge range: two branch commits collapse into one derived set", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		git(root, "checkout", "-q", "-b", "feature");
		writeFiles(root, { "src/app.ts": APP_V2 });
		commitAll(root, "feature step 1");
		writeFiles(root, { "docs/new.md": "# New\n\nFresh doc.\n" });
		commitAll(root, "feature step 2");
		git(root, "checkout", "-q", "main");
		await bootstrap(root, dir);
		git(root, "merge", "-q", "--squash", "feature");
		const head = commitAll(root, "squashed feature");

		expect(deriveChangedSet(root, base, head)).toEqual([
			{ path: "docs/new.md", status: "A" },
			{ path: "src/app.ts", status: "M" },
		]);
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{
				embed: fakeEmbed(),
				now: () => NOW,
			},
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		expect(manifest.counts.filesAfter).toBe(3);
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "docs/new.md").chunks).toHaveLength(1);
		expect(fileRows(dbPath, "src/app.ts").chunks[0]?.text).toContain("return 2");
	});

	test("rebase range: base is the new main tip, derived set is the rebased change only", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		git(root, "checkout", "-q", "-b", "feature");
		writeFiles(root, { "src/app.ts": APP_V2 });
		commitAll(root, "feature work");
		git(root, "checkout", "-q", "main");
		writeFiles(root, { "src/util.ts": UTIL_V2 });
		const base = commitAll(root, "main advances");
		git(root, "checkout", "-q", "feature");
		git(root, "rebase", "-q", "main");
		const head = git(root, "rev-parse", "HEAD");
		git(root, "checkout", "-q", base);
		await bootstrap(root, dir);
		git(root, "checkout", "-q", head);

		expect(deriveChangedSet(root, base, head)).toEqual([{ path: "src/app.ts", status: "M" }]);
		await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{
				embed: fakeEmbed(),
				now: () => NOW,
			},
		);
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "src/app.ts").chunks[0]?.text).toContain("return 2");
		expect(fileRows(dbPath, "src/util.ts").chunks[0]?.text).toContain("gamma = 4");
	});
});

describe("applyGeneration file operations", () => {
	test("rename: rows move to the new path, old path rows and kb_files entry are gone", async () => {
		const { root, head: base } = makeRepo({ "src/old.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		git(root, "mv", "src/old.ts", "src/new.ts");
		const head = commitAll(root, "rename");

		expect(deriveChangedSet(root, base, head)).toEqual([
			{ path: "src/new.ts", status: "R", oldPath: "src/old.ts" },
		]);
		await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{
				embed: fakeEmbed(),
				now: () => NOW,
			},
		);
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "src/old.ts").chunks).toHaveLength(0);
		expect(fileRows(dbPath, "src/old.ts").kbFile).toBeNull();
		const moved = fileRows(dbPath, "src/new.ts");
		expect(moved.chunks).toHaveLength(1);
		expect(moved.chunks[0]?.text).toContain("return 1");
		expect(moved.kbFile?.head_sha).toBe(head);
	});

	test("delete: rows and kb_files entry are removed, counts drop", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/util.ts": null });
		const head = commitAll(root, "delete util");

		expect(deriveChangedSet(root, base, head)).toEqual([{ path: "src/util.ts", status: "D" }]);
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{
				embed: fakeEmbed(),
				now: () => NOW,
			},
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		expect(manifest.counts).toEqual({
			filesBefore: 2,
			filesAfter: 1,
			chunksBefore: 2,
			chunksAfter: 1,
		});
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "src/util.ts").chunks).toHaveLength(0);
		expect(fileRows(dbPath, "src/util.ts").kbFile).toBeNull();
		expect(fileRows(dbPath, "src/app.ts").chunks).toHaveLength(1);
	});

	test("rename-with-edit: detected as R and the new path carries the edited content", async () => {
		const original = Array.from({ length: 10 }, (_, i) => `export const line${i} = ${i};`).join(
			"\n",
		);
		const edited = original.replace("line3 = 3", "line3 = 33").replace("line7 = 7", "line7 = 77");
		const { root, head: base } = makeRepo({
			"src/lines.ts": `${original}\n`,
			"src/util.ts": UTIL_V1,
		});
		const dir = kbDir();
		await bootstrap(root, dir);
		git(root, "mv", "src/lines.ts", "src/renamed.ts");
		writeFiles(root, { "src/renamed.ts": `${edited}\n` });
		const head = commitAll(root, "rename with edit");

		const changed = deriveChangedSet(root, base, head);
		expect(changed).toHaveLength(1);
		expect(changed[0]?.status).toBe("R");
		expect(changed[0]?.oldPath).toBe("src/lines.ts");
		await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{
				embed: fakeEmbed(),
				now: () => NOW,
			},
		);
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "src/lines.ts").chunks).toHaveLength(0);
		const rows = fileRows(dbPath, "src/renamed.ts");
		expect(rows.chunks.map((c) => c.text).join("\n")).toContain("line3 = 33");
	});

	test("binary file: treated exactly as the full builder treats it (never indexed)", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, {
			"assets/logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x80]),
		});
		const head = commitAll(root, "add binary");

		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{
				embed: fakeEmbed(),
				now: () => NOW,
			},
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		expect(manifest.changedSet).toEqual([{ path: "assets/logo.png", status: "A" }]);
		expect(manifest.counts.filesAfter).toBe(2);
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "assets/logo.png").chunks).toHaveLength(0);
		expect(fileRows(dbPath, "assets/logo.png").kbFile).toBeNull();
	});

	test("oversize changed set escalates to a full build and records it", async () => {
		const files: Record<string, string> = {
			"src/a.ts": "export const a = 1;\n",
			"src/b.ts": "export const b = 1;\n",
			"src/c.ts": "export const c = 1;\n",
			"src/d.ts": "export const d = 1;\n",
		};
		const { root, head: base } = makeRepo(files);
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, {
			"src/a.ts": "export const a = 2;\n",
			"src/b.ts": "export const b = 2;\n",
			"src/c.ts": "export const c = 2;\n",
		});
		const head = commitAll(root, "touch three of four");

		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 0.35 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(true);
		expect(manifest.escalationReason).toContain("exceeds");
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "src/a.ts").chunks[0]?.text).toContain("a = 2");
		expect(fileRows(dbPath, "src/d.ts").chunks[0]?.text).toContain("d = 1");
		expect(metaValue(dbPath, "kb.generation")).toBe("1");
		expect(metaValue(dbPath, "kb.head_sha")).toBe(head);
	});

	test("forced incremental: high oversizeFraction keeps a 1-of-2 change off the full-build escalation path", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app only");

		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		expect(manifest.escalationReason).toBeNull();
		expect(manifest.counts).toEqual({
			filesBefore: 2,
			filesAfter: 2,
			chunksBefore: 2,
			chunksAfter: 2,
		});
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "src/app.ts").chunks[0]?.text).toContain("return 2");
		expect(fileRows(dbPath, "src/util.ts").chunks[0]?.text).toContain("gamma = 3");
	});

	test("double-apply of the same changed set yields identical per-file rows (idempotent)", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");
		const changedSet: ChangedFile[] = [{ path: "src/app.ts", status: "M" }];

		await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, changedSet, oversizeFraction: 1 },
			{
				embed: fakeEmbed(),
				now: () => NOW,
			},
		);
		const first = fileRows(bundlePath(dir), "src/app.ts");
		const second = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: head, headSha: head, changedSet, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(second.generation).toBe(2);
		expect(fileRows(bundlePath(dir), "src/app.ts")).toEqual(first);
	});

	test("wrong base aborts with WrongBaseError and writes nothing", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");

		const error = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: "f".repeat(40), headSha: head },
			{ embed: fakeEmbed(), now: () => NOW },
		).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(WrongBaseError);
		expect((error as WrongBaseError).actualHead).toBe(base);
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(0);
		expect(existsSync(join(dir, "generations", "gen-1.db"))).toBe(false);
	});

	test("a stale lock from a dead pid is reclaimed and recorded in the manifest", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		const dead = spawnSync("true", []);
		expect(typeof dead.pid).toBe("number");
		writeFileSync(
			join(dir, "generations.lock"),
			`pid=${dead.pid} startedAt=2026-12-06T00:00:00.000Z\n`,
		);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");

		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{
				embed: fakeEmbed(),
				now: () => NOW,
			},
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		expect(
			manifest.lockEvents.some((e) => e.type === "stale-lock-reclaimed" && e.pid === dead.pid),
		).toBe(true);
		expect(fileRows(bundlePath(dir), "src/app.ts").chunks[0]?.text).toContain("return 2");
	});
});

describe("schema migration", () => {
	test("migrateIndexDb upgrades a legacy DB in place, idempotently, keeping rows", () => {
		const dbPath = join(kbDir(), "legacy.db");
		const db = new Database(dbPath, { create: true });
		db.exec(`
CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, path TEXT NOT NULL, span TEXT NOT NULL,
	kind TEXT NOT NULL, text TEXT NOT NULL, tokens INTEGER NOT NULL, embedding BLOB, model TEXT);
CREATE TABLE lexical (chunk_id TEXT PRIMARY KEY REFERENCES chunks(chunk_id), terms TEXT NOT NULL, content TEXT NOT NULL);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO chunks VALUES ('src/a.ts#0', 'src/a.ts', '1-1', 'code', 'x', 1, NULL, 'm');
`);
		migrateIndexDb(db);
		migrateIndexDb(db);
		const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
		expect(version?.user_version).toBe(1);
		const tables = db
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
			)
			.all()
			.map((row) => row.name);
		expect(tables).toEqual(["chunks", "kb_files", "lexical", "meta"]);
		const kept = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM chunks").get();
		expect(kept?.n).toBe(1);
		db.close();
	});
});

describe("gen CLI", () => {
	test("bootstrap, status, and apply run through runKbCli with an injected embed client", async () => {
		// 4 files: a 1-file change is 0.25 of the corpus, under the default
		// 0.35 oversize threshold, so the CLI apply exercises the incremental path.
		const { root, head: base } = makeRepo({
			"src/app.ts": APP_V1,
			"src/util.ts": UTIL_V1,
			"src/extra1.ts": "export const e1 = 1;\n",
			"src/extra2.ts": "export const e2 = 1;\n",
		});
		const dir = kbDir();
		const run: Run = () => ({ exitCode: 1, stdout: "", stderr: "unused" });
		let out = "";
		const deps = {
			run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				out += text;
			},
			cwd: root,
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		};
		expect(await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps)).toBe(0);
		expect(out).toContain("generation 0");
		out = "";
		expect(await runKbCli(["gen", "status", "--dir", dir, "--json"], deps)).toBe(0);
		expect(JSON.parse(out).currentGeneration).toBe(0);

		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");
		out = "";
		expect(
			await runKbCli(
				["gen", "apply", "--dir", dir, "--repo-root", root, "--base", base, "--head", head],
				deps,
			),
		).toBe(0);
		expect(out).toContain("generation 1");
		const manifest = JSON.parse(
			readFileSync(join(dir, "generations", "gen-1.manifest.json"), "utf8"),
		) as { escalatedToFullBuild: boolean };
		expect(manifest.escalatedToFullBuild).toBe(false);
		expect(fileRows(bundlePath(dir), "src/app.ts").chunks[0]?.text).toContain("return 2");
	});
});

describe("review findings F-10/F-13/F-16/F-17/F-18", () => {
	test("-z parsing keeps a tab-containing filename intact", async () => {
		const { root, head: base } = makeRepo({ "src/with\ttab.ts": APP_V1, "src/util.ts": UTIL_V1 });
		writeFiles(root, { "src/with\ttab.ts": APP_V2 });
		const head = commitAll(root, "change tab file");
		expect(deriveChangedSet(root, base, head)).toEqual([{ path: "src/with\ttab.ts", status: "M" }]);
	});

	test("F-71: legacy manifest without embeddingsPending reads as 0", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		const manifestPath = join(dir, "generations", "gen-0.manifest.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		delete manifest.embeddingsPending;
		writeFileSync(manifestPath, JSON.stringify(manifest));
		expect(readGenerationManifest(dir, 0)?.embeddingsPending).toBe(0);
	});

	test("corrupt pointer (duplicate generation, mismatched current head) throws and bootstrap/status refuse", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		const pointerFile = join(dir, "generations.json");
		const good = JSON.parse(readFileSync(pointerFile, "utf8"));
		const duplicate = structuredClone(good);
		duplicate.generations.push(structuredClone(good.generations[0]));
		writeFileSync(pointerFile, JSON.stringify(duplicate));
		expect(() => readGenerationPointer(dir)).toThrow(GenerationError);
		const mismatched = structuredClone(good);
		mismatched.generations[0].headSha = "f".repeat(40);
		writeFileSync(pointerFile, JSON.stringify(mismatched));
		expect(() => readGenerationPointer(dir)).toThrow(GenerationError);
		// F-16: currentGeneration naming a non-newest entry is corrupt
		// even when its headSha matches the pointer headSha.
		const notNewest = structuredClone(good);
		notNewest.generations.push({
			generation: 1,
			headSha: "a".repeat(40),
			bundleFile: "gen-1.db",
			sha256: "b".repeat(64),
			manifestFile: "gen-1.manifest.json",
		});
		writeFileSync(pointerFile, JSON.stringify(notNewest));
		expect(() => readGenerationPointer(dir)).toThrow(GenerationError);
		// F-16: mixed 40/64-hex headSha lengths are corrupt (a repo has one
		// object format), even on a pruned historical entry.
		const mixedLength = structuredClone(good);
		mixedLength.generations[0].pruned = true;
		mixedLength.generations.push({
			generation: 1,
			headSha: "a".repeat(64),
			bundleFile: "gen-1.db",
			sha256: "b".repeat(64),
			manifestFile: "gen-1.manifest.json",
		});
		mixedLength.currentGeneration = 1;
		mixedLength.headSha = "a".repeat(64);
		writeFileSync(pointerFile, JSON.stringify(mixedLength));
		expect(() => readGenerationPointer(dir)).toThrow(GenerationError);
		writeFileSync(pointerFile, "{not json");
		expect(() => readGenerationPointer(dir)).toThrow(GenerationError);
		const bootError = await bootstrapGenerations(dir, root, {
			embed: fakeEmbed(),
			now: () => NOW,
		}).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(bootError).toBeInstanceOf(GenerationError);
		let errOut = "";
		const code = await runKbCli(["gen", "status", "--dir", dir], {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				errOut += t;
			},
			stderr: (t: string) => {
				errOut += t;
			},
			cwd: root,
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		});
		expect(code).toBe(1);
		expect(errOut).toContain("corrupt");
	});

	test("gen status collapses newline/control injection in pointer repo/updatedAt; non-string updatedAt is corrupt", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		const pointerFile = join(dir, "generations.json");
		const crafted = JSON.parse(readFileSync(pointerFile, "utf8"));
		crafted.repo = "org/evil\ninjected: pwned\r\nsecond\u0007line";
		crafted.updatedAt = "2026-01-01T00:00:00Z\ninjected: pwned\u0000x";
		writeFileSync(pointerFile, JSON.stringify(crafted));
		let out = "";
		const code = await runKbCli(["gen", "status", "--dir", dir], {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				out += t;
			},
			stderr: (t: string) => {
				out += t;
			},
			cwd: root,
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		});
		expect(code).toBe(0);
		expect(out).not.toContain("\ninjected");
		expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
		expect(out).toContain("repo: org/evil injected: pwned second line");
		expect(out).toContain("updatedAt: 2026-01-01T00:00:00Z injected: pwned x");
		expect(out.trim().split("\n")).toHaveLength(5);
		crafted.updatedAt = 123;
		writeFileSync(pointerFile, JSON.stringify(crafted));
		expect(() => readGenerationPointer(dir)).toThrow(GenerationError);
	});

	test("symlink out of tree is not indexed; zero-chunk file keeps its kb_files row through apply; uppercase/short SHAs resolve", async () => {
		const outside = mkdtempSync(join(tmpdir(), "kb-gen-outside-"));
		writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");
		const { root } = makeRepo({ "src/app.ts": APP_V1, "docs/empty.md": "   \n" });
		symlinkSync(join(outside, "secret.ts"), join(root, "src", "link.ts"));
		const base = commitAll(root, "add out-of-tree symlink");
		const dir = kbDir();
		const boot = await bootstrapGenerations(dir, root, {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		expect(boot.counts.filesAfter).toBe(2);
		expect(fileRows(bundlePath(dir), "src/link.ts").chunks).toHaveLength(0);
		expect(fileRows(bundlePath(dir), "src/link.ts").kbFile).toBeNull();
		expect(fileRows(bundlePath(dir), "docs/empty.md").kbFile?.chunk_count).toBe(0);

		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");
		const manifest = await applyGeneration(
			dir,
			{
				repoRoot: root,
				baseSha: base.toUpperCase(),
				headSha: head.slice(0, 8),
				oversizeFraction: 1,
			},
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.counts.filesAfter).toBe(boot.counts.filesAfter);
		expect(manifest.headSha).toBe(head);
		expect(fileRows(bundlePath(dir), "docs/empty.md").kbFile?.chunk_count).toBe(0);
		expect(fileRows(bundlePath(dir), "src/link.ts").kbFile).toBeNull();
	});

	test("F-16: stale pid-less lock dir is reclaimed, recorded, and released", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		const lockPath = join(dir, "generations.lock");
		mkdirSync(lockPath, { recursive: true });
		const old = new Date(Date.now() - 60_000);
		utimesSync(lockPath, old, old);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.lockEvents.some((e) => e.type === "stale-lock-reclaimed")).toBe(true);
		expect(existsSync(lockPath)).toBe(false);
		expect(fileRows(bundlePath(dir), "src/app.ts").chunks[0]?.text).toContain("return 2");
	});

	test("F-17: pid-less lock with a fresh pid file is not stale by dir mtime alone", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		const lockPath = join(dir, "generations.lock");
		mkdirSync(lockPath, { recursive: true });
		writeFileSync(join(lockPath, "pid"), "");
		const old = new Date(Date.now() - 60_000);
		utimesSync(lockPath, old, old);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");
		await expect(
			applyGeneration(
				dir,
				{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
				{ embed: fakeEmbed(), now: () => NOW },
			),
		).rejects.toThrow(GenerationLockError);
	});

	test("F-17: chained rename A->B plus B->C applies without rollback", async () => {
		const { root, head: base } = makeRepo({
			"src/a.ts": APP_V1,
			"src/b.ts": UTIL_V1,
			"src/util.ts": "export const other = 5;\n",
		});
		const dir = kbDir();
		await bootstrap(root, dir);
		git(root, "mv", "src/b.ts", "src/c.ts");
		git(root, "mv", "src/a.ts", "src/b.ts");
		const head = commitAll(root, "chained rename");
		// Git rename detection pairs only deleted+added paths, so a chained
		// rename surfaces as D+M+A; the apply outcome below is identical
		// (rows follow head content) with no rollback.
		expect(deriveChangedSet(root, base, head)).toEqual([
			{ path: "src/a.ts", status: "D" },
			{ path: "src/b.ts", status: "M" },
			{ path: "src/c.ts", status: "A" },
		]);
		await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		const dbPath = bundlePath(dir);
		expect(fileRows(dbPath, "src/a.ts").chunks).toHaveLength(0);
		expect(fileRows(dbPath, "src/b.ts").chunks[0]?.text).toContain("return 1");
		expect(fileRows(dbPath, "src/c.ts").chunks[0]?.text).toContain("gamma = 3");
	});

	test("F-18: bootstrap restamps kb.builder_version with overridden builderVersion", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		const manifest = await bootstrapGenerations(dir, root, {
			embed: fakeEmbed(),
			now: () => NOW,
			builderVersion: "custom-builder-9",
		});
		expect(manifest.builderVersion).toBe("custom-builder-9");
		expect(metaValue(bundlePath(dir), "kb.builder_version")).toBe("custom-builder-9");
	});

	test("F-16: explicit changed set with duplicate/conflicting paths is rejected without a new generation", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");
		const invalid: ChangedFile[][] = [
			[
				{ path: "src/app.ts", status: "M" },
				{ path: "src/app.ts", status: "M" },
			],
			[
				{ path: "src/app.ts", status: "D" },
				{ path: "src/app.ts", status: "A" },
			],
			[{ path: "src/app.ts", status: "R" }],
			[{ path: "src/app.ts", status: "R", oldPath: "src/app.ts" }],
			[
				{ path: "src/a.ts", status: "R", oldPath: "src/old.ts" },
				{ path: "src/b.ts", status: "R", oldPath: "src/old.ts" },
			],
		];
		for (const changedSet of invalid) {
			const error = await applyGeneration(
				dir,
				{ repoRoot: root, baseSha: base, headSha: head, changedSet, oversizeFraction: 1 },
				{ embed: fakeEmbed(), now: () => NOW },
			).then(
				() => undefined,
				(e: unknown) => e,
			);
			expect(error).toBeInstanceOf(GenerationError);
			expect(readGenerationPointer(dir)?.currentGeneration).toBe(0);
		}
	});

	test("F-16/F-17: containment is hermetic at root '/' and rejects ../ escapes", async () => {
		const { isContainedPath } = await import("./code-index.ts");
		// Root-boundary unit checks (no host file read): "/" contains
		// "/etc/hosts" without requiring a "//" prefix.
		expect(isContainedPath("/", "/etc/hosts")).toBe(true);
		expect(isContainedPath("/", "/")).toBe(true);
		expect(isContainedPath("/tmp/root", "/tmp/root-evil/file")).toBe(false);
		expect(isContainedPath("/tmp/root", "/tmp/root/../evil")).toBe(false);
		// Hermetic temp-root read: exact content, not mere non-null.
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		expect(
			readContainedRepoFile(root, "src/app.ts", 1_000_000, { allowNoFollowFallback: true }),
		).toBe(APP_V1);
		expect(
			readContainedRepoFile(root, "../outside.ts", 1_000_000, { allowNoFollowFallback: true }),
		).toBeNull();
		// A ../ escape under root "/" is rejected lexically, without
		// depending on /etc/hosts existing or being readable.
		expect(readContainedRepoFile("/", "../etc/hosts")).toBeNull();
	});

	test("F-16: contained reader re-checks exclusions on the canonical target", () => {
		const { root } = makeRepo({
			"src/app.ts": APP_V1,
			"node_modules/pkg/secret.ts": "export const s = 1;\n",
			"assets/pic.png": "not-a-png",
			"package-lock.json": "{}\n",
			"kb/secret.ts": "export const k = 1;\n",
		});
		symlinkSync(join(root, "node_modules/pkg/secret.ts"), join(root, "src/nm.ts"));
		symlinkSync(join(root, "assets/pic.png"), join(root, "src/pic.ts"));
		symlinkSync(join(root, "package-lock.json"), join(root, "src/lock.ts"));
		symlinkSync(join(root, "kb/secret.ts"), join(root, "src/kb.ts"));
		// F-18: reader re-rejects exclusions on the canonical target.
		expect(readContainedRepoFile(root, "src/nm.ts")).toBeNull();
		expect(readContainedRepoFile(root, "src/pic.ts")).toBeNull();
		expect(readContainedRepoFile(root, "src/lock.ts")).toBeNull();
		expect(readContainedRepoFile(root, "src/kb.ts")).toBeNull();
		expect(readContainedRepoFile(root, "node_modules/pkg/secret.ts")).toBeNull();
		expect(walkRepoSource(root).map((f) => f.path)).not.toContain("src/nm.ts");
		expect(readContainedRepoFile(root, "src/app.ts")).toContain("alpha");
	});

	test("F-18: symlink named package-lock.json/foo.png to a text file is excluded by link name", () => {
		const { root } = makeRepo({
			"src/app.ts": APP_V1,
			"kb/keep.ts": APP_V1,
			"node_modules/pkg/keep.ts": APP_V1,
		});
		symlinkSync(join(root, "src/app.ts"), join(root, "src/package-lock.json"));
		symlinkSync(join(root, "src/app.ts"), join(root, "src/foo.png"));
		symlinkSync(join(root, "src/app.ts"), join(root, "kb/link.ts"));
		symlinkSync(join(root, "src/app.ts"), join(root, "node_modules/pkg/link.ts"));
		symlinkSync(join(root, "src/app.ts"), join(root, ".git/link.ts"));
		// F-18: reader rejects by link basename/dir segment as well as canonical target.
		expect(readContainedRepoFile(root, "src/package-lock.json")).toBeNull();
		expect(readContainedRepoFile(root, "src/foo.png")).toBeNull();
		expect(readContainedRepoFile(root, "kb/link.ts")).toBeNull();
		expect(readContainedRepoFile(root, "node_modules/pkg/link.ts")).toBeNull();
		expect(readContainedRepoFile(root, ".git/link.ts")).toBeNull();
		expect(
			readContainedRepoFile(root, "src/package-lock.json", 1_000_000, {
				allowNoFollowFallback: true,
			}),
		).toBeNull();
		const walked = walkRepoSource(root).map((f) => f.path);
		expect(walked).not.toContain("src/package-lock.json");
		expect(walked).not.toContain("src/foo.png");
	});

	test("F-21r: version>=1 DB missing kb_files is backfilled from chunks", () => {
		const db = new Database(":memory:");
		try {
			db.exec(`
CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, path TEXT NOT NULL, span TEXT NOT NULL,
	kind TEXT NOT NULL, text TEXT NOT NULL, tokens INTEGER NOT NULL, embedding BLOB, model TEXT);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO chunks VALUES ('src/a.ts#0', 'src/a.ts', '1-1', 'code', 'x', 1, NULL, 'm');
INSERT INTO chunks VALUES ('src/a.ts#1', 'src/a.ts', '2-2', 'code', 'y', 1, NULL, 'm');
PRAGMA user_version = 1;
`);
			migrateIndexDb(db);
			const rows = db
				.query<{ path: string; chunk_count: number }, []>(
					"SELECT path, chunk_count FROM kb_files ORDER BY path",
				)
				.all();
			expect(rows).toEqual([{ path: "src/a.ts", chunk_count: 2 }]);
		} finally {
			db.close();
		}
	});

	test("F-16r: contained reader reads an in-tree final symlink under its link path", () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		symlinkSync(join(root, "src", "app.ts"), join(root, "src", "link.ts"));
		expect(readContainedRepoFile(root, "src/link.ts")).toContain("alpha");
	});

	test("F-18r: contained reader fails closed when O_NOFOLLOW is unavailable (isolated child process)", () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		symlinkSync(join(root, "src", "app.ts"), join(root, "src", "link.ts"));
		const outside = join(dirname(root), "kb-f18-outside.ts");
		writeFileSync(outside, "outside-secret\n");
		symlinkSync(outside, join(root, "src", "escape.ts"));
		const probeDir = mkdtempSync(join(tmpdir(), "kb-nofollow-probe-"));
		try {
			// Mutate constants.O_NOFOLLOW only in this child process: the
			// parent suite never observes a fake no-O_NOFOLLOW platform.
			const script = [
				`import { constants } from "node:fs";`,
				`import { readContainedRepoFile } from ${JSON.stringify(new URL("./code-index.ts", import.meta.url).href)};`,
				`(constants as { O_NOFOLLOW?: number }).O_NOFOLLOW = undefined;`,
				`const root = process.env.KB_TEST_ROOT as string;`,
				`const expected = process.env.KB_TEST_EXPECTED as string;`,
				`const fb = { allowNoFollowFallback: true } as const;`,
				`if (readContainedRepoFile(root, "src/app.ts") !== null) process.exit(2);`,
				`if (readContainedRepoFile(root, "src/app.ts", 1000000, fb) !== expected) process.exit(3);`,
				`if (readContainedRepoFile(root, "src/link.ts", 1000000, fb) !== expected) process.exit(4);`,
				`if (readContainedRepoFile(root, "src/escape.ts", 1000000, fb) !== null) process.exit(5);`,
				`console.log("ok");`,
			].join("\n");
			const probePath = join(probeDir, "probe.ts");
			writeFileSync(probePath, script);
			const result = spawnSync(process.execPath, [probePath], {
				encoding: "utf8",
				env: { ...process.env, KB_TEST_ROOT: root, KB_TEST_EXPECTED: APP_V1 },
			});
			expect(result.stderr).toBe("");
			expect(result.stdout).toContain("ok");
			expect(result.status).toBe(0);
		} finally {
			rmSync(probeDir, { recursive: true, force: true });
			rmSync(outside, { force: true });
		}
	});

	test("F-17: EOL normalization maps CRLF/CR worktree text to the LF blob form", () => {
		expect(normalizeLineEndings("a\r\nb\rc\n")).toBe("a\nb\nc\n");
	});

	test("F-18r: whitespace-only file yields 0 chunks; blank separators stay in chunk text", () => {
		expect(chunkCodeFile("src/x.ts", "\n\n")).toHaveLength(0);
		const chunks = chunkCodeFile("src/x.ts", "export const a = 1;\n\n\nexport const b = 2;\n");
		expect(chunks).toHaveLength(1);
		expect(chunks[0]?.text).toContain("\n\n");
	});

	test("F-19r: migrateIndexDb on a DB without chunks stamps the derived version", () => {
		const db = new Database(":memory:");
		try {
			migrateIndexDb(db);
			expect(
				db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version,
			).toBe(1);
			expect(
				db
					.query<{ n: number }, []>(
						"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='kb_files'",
					)
					.get()?.n,
			).toBe(1);
		} finally {
			db.close();
		}
	});

	test("F-30r: changed set rejects backslash and drive-letter paths", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");
		for (const bad of ["src\\evil.ts", "C:/evil.ts", "C:evil.ts"]) {
			const error = await applyGeneration(
				dir,
				{
					repoRoot: root,
					baseSha: base,
					headSha: head,
					changedSet: [{ path: bad, status: "M" }],
					oversizeFraction: 1,
				},
				{ embed: fakeEmbed(), now: () => NOW },
			).then(
				() => undefined,
				(e: unknown) => e,
			);
			expect(error).toBeInstanceOf(GenerationError);
		}
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(0);
	});

	test("F-22r: gen bootstrap rejects inapplicable --base-url with usage error", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		let errOut = "";
		const code = await runKbCli(["gen", "bootstrap", "--base-url", "http://x", "--dir", kbDir()], {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: () => undefined,
			stderr: (t: string) => {
				errOut += t;
			},
			cwd: root,
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		});
		expect(code).toBe(2);
		expect(errOut).toContain("--base-url does not apply to `gen`");
	});

	test("F-16: smudge-filtered worktree bytes refuse fail-closed under sanitized status", async () => {
		const { root } = makeRepo({
			"src/app.ts": APP_V1,
			".gitattributes": "*.txt filter=kbtest\n",
			"src/data.txt": "X:hello\n",
		});
		git(root, "config", "filter.kbtest.smudge", "sed 's/^/X:/'");
		git(root, "config", "filter.kbtest.clean", "sed 's/^X://'");
		// Re-commit so the blob is the clean form, then present smudged worktree
		// bytes. A plain `add -A` trusts the index stat cache when mtime/size
		// are unchanged and silently skips re-running the clean filter, so the
		// re-commit then fails "nothing to commit" (CI flake); --renormalize
		// forces a fresh clean pass over every tracked path regardless.
		git(root, "add", "--renormalize", "-A");
		git(root, "commit", "-q", "-m", "plain after filter config");
		writeFiles(root, { "src/data.txt": "X:hello\n" });
		// Sanitized status drops repo-defined filter drivers (they would run
		// checkout-supplied commands during index refresh), so smudged bytes
		// read as modifications and bootstrap refuses rather than pinning
		// filtered text it cannot verify cleanly.
		const error = await bootstrapGenerations(kbDir(), root, {
			embed: fakeEmbed(),
			now: () => NOW,
		}).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(GenerationError);
		expect((error as Error).message).toContain("dirty working tree");
	});

	test("F-16: repo-configured smudge driver is not executed when pinning HEAD blobs", async () => {
		const { root } = makeRepo({
			"src/app.ts": APP_V1,
			".gitattributes": "*.txt filter=kbpwn\n",
			"src/data.txt": "hello\n",
		});
		const marker = join(root, "pwned-marker");
		// Passthrough smudge driver that records execution. Worktree bytes
		// equal the blob, so sanitized status is clean and pinning is
		// reached: with `cat-file --filters` this would run the
		// checkout-supplied command even though the result matches.
		git(root, "config", "filter.kbpwn.smudge", `sh -c 'touch ${marker}; cat'`);
		git(root, "config", "filter.kbpwn.clean", "cat");
		const dir = kbDir();
		await bootstrapGenerations(dir, root, { embed: fakeEmbed(), now: () => NOW });
		expect(existsSync(marker)).toBe(false);
		expect(fileRows(bundlePath(dir), "src/data.txt").chunks).toHaveLength(1);
	});

	test("F-16: oversize changed file refuses incremental apply like a full build", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/big.ts": "x".repeat(1_000_001) });
		const head = commitAll(root, "add oversize");
		const error = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(OverBudgetError);
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(0);
	});

	test("F-17: lock stolen mid-apply fails closed before recording a generation", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");
		const stealingEmbed: EmbedClient = {
			config: { url: "http://mini:8080/embed", model: "mini-1" },
			embedBatch: async (texts: string[]) => {
				const lockPath = join(dir, "generations.lock");
				rmSync(lockPath, { recursive: true, force: true });
				mkdirSync(lockPath, { recursive: true });
				writeFileSync(
					join(lockPath, "pid"),
					"pid=424242 token=11111111-1111-1111-1111-111111111111\n",
				);
				return {
					vectors: texts.map(() => [0, 1.5, -2.25, 0]),
					model: "mini-1",
					attempts: 1,
				};
			},
		};
		const error = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: stealingEmbed, now: () => NOW },
		).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(GenerationLockError);
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(0);
	});

	test("F-18: bootstrap bundle has no non-empty WAL sidecar and sha256 matches the file", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		const manifest = await bootstrapGenerations(dir, root, {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		const dbPath = bundlePath(dir);
		const wal = `${dbPath}-wal`;
		expect(existsSync(wal) ? statSync(wal).size : 0).toBe(0);
		const sha = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
		expect(sha).toBe(manifest.dbSha256);
	});

	const makeSubmoduleRepo = (): { root: string; head: string } => {
		const sub = makeRepo({ "src/sub.ts": "export const sub = 1;\n" });
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.root, "vendor/sub");
		const head = commitAll(root, "add submodule");
		return { root, head };
	};

	test("F-16: repo core.excludesFile ignored file does not refuse bootstrap", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const outside = mkdtempSync(join(tmpdir(), "kb-gen-excludes-"));
		const excl = join(outside, "excludes");
		writeFileSync(excl, "locally-ignored.ts\n");
		git(root, "config", "core.excludesFile", excl);
		writeFiles(root, { "locally-ignored.ts": "export const ignored = 1;\n" });
		const manifest = await bootstrapGenerations(kbDir(), root, {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		expect(manifest.generation).toBe(0);
	});

	test("F-16: global core.excludesFile ignored file does not refuse bootstrap", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const home = mkdtempSync(join(tmpdir(), "kb-gen-home-"));
		const excl = join(home, "global-excludes");
		writeFileSync(excl, "globally-ignored.ts\n");
		writeFileSync(join(home, ".gitconfig"), `[core]\n\texcludesFile = ${excl}\n`);
		writeFiles(root, { "globally-ignored.ts": "export const ignored = 1;\n" });
		const prevHome = process.env.HOME;
		const prevXdg = process.env.XDG_CONFIG_HOME;
		process.env.HOME = home;
		process.env.XDG_CONFIG_HOME = join(home, ".config");
		try {
			const manifest = await bootstrapGenerations(kbDir(), root, {
				embed: fakeEmbed(),
				now: () => NOW,
			});
			expect(manifest.generation).toBe(0);
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdg;
		}
	});

	test("F-18: uninitialized submodule does not refuse bootstrap", async () => {
		const { root } = makeSubmoduleRepo();
		git(root, "submodule", "deinit", "-f", "-q", "vendor/sub");
		const manifest = await bootstrapGenerations(kbDir(), root, {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		expect(manifest.generation).toBe(0);
	});

	test("round2: root kb symlink alias does not hide the canonical tree from the walk", () => {
		const root = mkdtempSync(join(tmpdir(), "kb-gen-kbsym-"));
		mkdirSync(join(root, "knowledge"), { recursive: true });
		writeFileSync(join(root, "knowledge", "a.ts"), "export const a = 1;\n");
		symlinkSync(join(root, "knowledge"), join(root, "kb"));
		const walked = walkRepoSource(root).map((f) => f.path);
		expect(walked).toContain("knowledge/a.ts");
		expect(walked.some((p) => p.startsWith("kb/"))).toBe(false);
	});

	test("round2: absent uninitialized submodule placeholder does not refuse bootstrap", async () => {
		const { root } = makeSubmoduleRepo();
		git(root, "submodule", "deinit", "-f", "-q", "vendor/sub");
		rmSync(join(root, "vendor", "sub"), { recursive: true, force: true });
		const manifest = await bootstrapGenerations(kbDir(), root, {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		expect(manifest.generation).toBe(0);
	});

	test("round2: credentialed origin never leaks into the recorded repo slug", async () => {
		const first = makeRepo({ "src/app.ts": APP_V1 });
		git(
			first.root,
			"remote",
			"add",
			"origin",
			"https://user:passw0rd@git.example.com:8443/org/repo.git",
		);
		const manifest = await bootstrapGenerations(kbDir(), first.root, {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		expect(manifest.repo).toBe("org/repo");
		expect(JSON.stringify(manifest)).not.toContain("passw0rd");
		const second = makeRepo({ "src/app.ts": APP_V1 });
		git(second.root, "remote", "add", "origin", "https://TOKEN@git.example.com/repo.git");
		const manifest2 = await bootstrapGenerations(kbDir(), second.root, {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		expect(manifest2.repo).toBe(basename(second.root));
		expect(JSON.stringify(manifest2)).not.toContain("TOKEN");
	});

	test("round2: oversize pinned blob swapped to a directory refuses as over-budget", async () => {
		const { buildUnifiedIndex } = await import("./code-index.ts");
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		mkdirSync(join(root, "src", "blob.ts"), { recursive: true });
		const error = await buildUnifiedIndex({
			repoRoot: root,
			dbPath: join(kbDir(), "index.db"),
			embed: fakeEmbed(),
			pinnedHeadPaths: new Set(["src/app.ts", "src/blob.ts"]),
			pinnedHeadText: (p) => (p === "src/blob.ts" ? null : APP_V1),
			pinnedGitlinkPaths: new Set(),
			now: () => NOW,
		}).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(OverBudgetError);
		expect((error as OverBudgetError).reason).toBe("file-too-large");
	});

	test("F-16: gitlink rename does not delete a regular file reusing the old path", async () => {
		const sub = makeRepo({ "src/sub.ts": "export const sub = 1;\n" });
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.root, "vendor/sub");
		const base = commitAll(root, "add submodule");
		const dir = kbDir();
		await bootstrap(root, dir);
		expect(fileRows(bundlePath(dir), "vendor/sub/src/sub.ts").kbFile).not.toBeNull();
		git(root, "rm", "-q", "-f", "vendor/sub");
		rmSync(join(root, "vendor", "sub"), { recursive: true, force: true });
		git(
			root,
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"add",
			"-q",
			sub.root,
			"vendor/sub2",
		);
		writeFiles(root, { "vendor/sub/src/sub.ts": "export const reused = 2;\n" });
		const head = commitAll(root, "move submodule and reuse old path");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		const reused = fileRows(bundlePath(dir), "vendor/sub/src/sub.ts");
		expect(reused.kbFile).not.toBeNull();
		expect(reused.chunks.map((c) => c.text).join("\n")).toContain("reused = 2");
		expect(reused.kbFile?.head_sha).toBe(head);
		const moved = fileRows(bundlePath(dir), "vendor/sub2/src/sub.ts");
		expect(moved.kbFile).not.toBeNull();
		expect(moved.chunks.map((c) => c.text).join("\n")).toContain("sub = 1");
	});

	test("F-19/F-22: unchanged rows advance head_sha; explicit LF changed set is rejected", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app only");
		await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(fileRows(bundlePath(dir), "src/util.ts").kbFile?.head_sha).toBe(head);
		writeFiles(root, { "src/app.ts": APP_V1 });
		const head2 = commitAll(root, "revert app");
		await expect(
			applyGeneration(
				dir,
				{
					repoRoot: root,
					baseSha: head,
					headSha: head2,
					oversizeFraction: 1,
					changedSet: [{ path: "src/bad\nname.ts", status: "M" }],
				},
				{ embed: fakeEmbed(), now: () => NOW },
			),
		).rejects.toThrow(/invalid changed-set/);
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(1);
	});

	test("F-20: embed model change escalates apply to a full rebuild", async () => {
		const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "change app");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed("mini-2"), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(true);
		expect(manifest.escalationReason).toContain("embed model changed");
		expect(metaValue(bundlePath(dir), "model")).toBe("mini-2");
	});

	test("F-21: short embed token echoed bare is scrubbed from the error line", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				out += t;
			},
			stderr: (t: string) => {
				out += t;
			},
			cwd: root,
			env: { ULTRATHINK_EMBED_TOKEN: "zk9xQ" },
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1" },
				embedBatch: async () => {
					throw new Error("embed failed zk9xQ tail");
				},
			} as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).not.toContain("zk9xQ");
	});

	test("F-23: stale lock carrying a reused own pid is reclaimed", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		const lockDir = join(dir, "generations.lock");
		mkdirSync(lockDir, { recursive: true });
		const pidPath = join(lockDir, "pid");
		writeFileSync(pidPath, `pid=${process.pid} token=stale-token startedAt=old\n`);
		const old = new Date(Date.now() - 60_000);
		utimesSync(pidPath, old, old);
		utimesSync(lockDir, old, old);
		await bootstrapGenerations(dir, root, { embed: fakeEmbed(), now: () => NOW });
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(0);
	});

	test("F-17: tab-containing filename applies through validateChangedSet", async () => {
		const { root, head: base } = makeRepo({ "src/with\ttab.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/with\ttab.ts": APP_V2 });
		const head = commitAll(root, "change tab file");
		await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(1);
		expect(fileRows(bundlePath(dir), "src/with\ttab.ts").chunks[0]?.text).toContain("return 2");
	});

	test("F-19: LF-containing filename in a derived set escalates apply to a full build", async () => {
		const { root, head: base } = makeRepo({ "src/with\nlf.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/with\nlf.ts": APP_V2 });
		const head = commitAll(root, "change lf file");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(true);
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(1);
		// F-32: LF-bearing paths are not indexed by the full builder, and the manifest records the path escaped.
		expect(fileRows(bundlePath(dir), "src/with\nlf.ts").chunks).toHaveLength(0);
		expect(fileRows(bundlePath(dir), "src/with\nlf.ts").kbFile).toBeNull();
		expect(manifest.changedSet[0]?.path).toContain("\\u000a");
	});

	test("F-19: backslash-containing filename in a derived set escalates apply to a full build", async () => {
		if (sep !== "/") return;
		const { root, head: base } = makeRepo({ "src/with\\back.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/with\\back.ts": APP_V2 });
		const head = commitAll(root, "change backslash file");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(true);
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(1);
		expect(fileRows(bundlePath(dir), "src/with\\back.ts").chunks[0]?.text).toContain("return 2");
	});

	test("F-16: changing only a symlink target re-indexes the link path", async () => {
		const { root } = makeRepo({ "src/real.ts": APP_V1, "src/util.ts": UTIL_V1 });
		symlinkSync(join(root, "src", "real.ts"), join(root, "src", "link.ts"));
		const base = commitAll(root, "add link");
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/real.ts": APP_V2 });
		const head = commitAll(root, "change target only");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		const link = fileRows(bundlePath(dir), "src/link.ts");
		expect(link.chunks.map((c) => c.text).join("\n")).toContain("return 2");
		expect(link.kbFile?.head_sha).toBe(head);
		expect(link.kbFile?.content_hash).toBe(
			fileRows(bundlePath(dir), "src/real.ts").kbFile?.content_hash,
		);
	});

	test("F-16r: retargeting an intermediate symlink re-indexes links through it", async () => {
		const { root } = makeRepo({
			"src/real1.ts": APP_V1,
			"src/real2.ts": APP_V2,
			"src/util.ts": UTIL_V1,
		});
		symlinkSync(join(root, "src", "real1.ts"), join(root, "src", "mid.ts"));
		symlinkSync(join(root, "src", "mid.ts"), join(root, "src", "link.ts"));
		const base = commitAll(root, "add chained links");
		const dir = kbDir();
		await bootstrap(root, dir);
		expect(
			fileRows(bundlePath(dir), "src/link.ts")
				.chunks.map((c) => c.text)
				.join("\n"),
		).toContain("return 1");
		rmSync(join(root, "src", "mid.ts"));
		symlinkSync(join(root, "src", "real2.ts"), join(root, "src", "mid.ts"));
		const head = commitAll(root, "retarget intermediate link only");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		const link = fileRows(bundlePath(dir), "src/link.ts");
		expect(link.chunks.map((c) => c.text).join("\n")).toContain("return 2");
		expect(link.kbFile?.head_sha).toBe(head);
		expect(link.kbFile?.content_hash).toBe(
			fileRows(bundlePath(dir), "src/real2.ts").kbFile?.content_hash,
		);
	});

	test("F-16r: retargeting an intermediate directory symlink re-indexes links through it", async () => {
		const { root } = makeRepo({
			"src/dir1/file.ts": APP_V1,
			"src/dir2/file.ts": APP_V2,
			"src/util.ts": UTIL_V1,
		});
		symlinkSync(join(root, "src", "dir1"), join(root, "src", "alias"), "dir");
		symlinkSync(join(root, "src", "alias", "file.ts"), join(root, "src", "link.ts"));
		const base = commitAll(root, "add directory link");
		const dir = kbDir();
		await bootstrap(root, dir);
		rmSync(join(root, "src", "alias"));
		symlinkSync(join(root, "src", "dir2"), join(root, "src", "alias"), "dir");
		const head = commitAll(root, "retarget directory link only");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		const link = fileRows(bundlePath(dir), "src/link.ts");
		expect(link.chunks.map((c) => c.text).join("\n")).toContain("return 2");
		expect(link.kbFile?.content_hash).toBe(
			fileRows(bundlePath(dir), "src/dir2/file.ts").kbFile?.content_hash,
		);
	});

	test("F-16: deleting a symlink target drops the link rows (dangling at HEAD)", async () => {
		const { root } = makeRepo({ "src/real.ts": APP_V1, "src/util.ts": UTIL_V1 });
		symlinkSync(join(root, "src", "real.ts"), join(root, "src", "link.ts"));
		const base = commitAll(root, "add link");
		const dir = kbDir();
		await bootstrap(root, dir);
		expect(fileRows(bundlePath(dir), "src/link.ts").kbFile).not.toBeNull();
		writeFiles(root, { "src/real.ts": null });
		const head = commitAll(root, "delete target only");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		const link = fileRows(bundlePath(dir), "src/link.ts");
		expect(link.chunks).toHaveLength(0);
		expect(link.kbFile).toBeNull();
		expect(fileRows(bundlePath(dir), "src/util.ts").kbFile).not.toBeNull();
	});

	test("F-28: symlink through a nonexistent component (`missing/../real.ts`) is dangling, not the lexical target", async () => {
		const { root } = makeRepo({ "src/real.ts": APP_V1, "src/util.ts": UTIL_V1 });
		symlinkSync("missing/../real.ts", join(root, "src", "link.ts"));
		commitAll(root, "add dangling missing/../ link");
		const dir = kbDir();
		await bootstrap(root, dir);
		expect(fileRows(bundlePath(dir), "src/link.ts").kbFile).toBeNull();
		expect(fileRows(bundlePath(dir), "src/link.ts").chunks).toHaveLength(0);
		expect(fileRows(bundlePath(dir), "src/real.ts").kbFile).not.toBeNull();
	});

	test("F-19: initializing a submodule between generations indexes it on unrelated apply", async () => {
		const { root, head: base } = makeSubmoduleRepo();
		git(root, "submodule", "deinit", "-f", "-q", "vendor/sub");
		const dir = kbDir();
		await bootstrap(root, dir);
		expect(fileRows(bundlePath(dir), "vendor/sub/src/sub.ts").kbFile).toBeNull();
		git(
			root,
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"update",
			"--init",
			"-q",
			"vendor/sub",
		);
		writeFiles(root, { "src/app.ts": APP_V2 });
		const head = commitAll(root, "unrelated app change");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		const sub = fileRows(bundlePath(dir), "vendor/sub/src/sub.ts");
		expect(sub.kbFile).not.toBeNull();
		expect(sub.kbFile?.head_sha).toBe(head);
	});

	test("F-16: many symlinks to one changed target count toward escalation", async () => {
		const { root } = makeRepo({ "src/real.ts": APP_V1, "src/util.ts": UTIL_V1 });
		symlinkSync(join(root, "src", "real.ts"), join(root, "src", "link1.ts"));
		symlinkSync(join(root, "src", "real.ts"), join(root, "src", "link2.ts"));
		const base = commitAll(root, "add links");
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/real.ts": APP_V2 });
		const head = commitAll(root, "change target only");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 0.35 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(true);
		expect(manifest.escalationReason).toContain("exceeds");
	});

	test("F-20: LF-containing filename in a derived set escalates instead of mis-recording", async () => {
		const { root, head: base } = makeRepo({ "src/with\nlf.ts": APP_V1, "src/util.ts": UTIL_V1 });
		const dir = kbDir();
		await bootstrap(root, dir);
		writeFiles(root, { "src/with\nlf.ts": APP_V2 });
		const head = commitAll(root, "change lf file");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(true);
		expect(manifest.escalationReason).toContain("derived changed set");
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(1);
	});

	test("F-20/F-21: non-gen trailing `--` is a usage error; short --base/--head rejected", async () => {
		let errOut = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				errOut += t;
			},
			stderr: (t: string) => {
				errOut += t;
			},
			cwd: "/tmp",
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		};
		expect(await runKbCli(["status", "--"], deps)).toBe(2);
		expect(errOut).toContain("unknown argument --");
		errOut = "";
		expect(
			await runKbCli(["gen", "apply", "--base", "abc1234", "--head", "a".repeat(40)], deps),
		).toBe(2);
		expect(errOut).toContain("--base needs a full commit sha (40 or 64 hex)");
	});

	test("F-18: unknown --flag=value after gen action reports unknown argument", async () => {
		let errOut = "";
		const code = await runKbCli(["gen", "apply", "--bogus=1", "--base", "x"], {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				errOut += t;
			},
			stderr: (t: string) => {
				errOut += t;
			},
			cwd: "/tmp",
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		});
		expect(code).toBe(2);
		expect(errOut).toContain("unknown argument --bogus");
		expect(errOut).not.toContain("--bogus needs a value");
	});

	test("F-16: version>=1 stamped DB with empty kb_files is left empty (no fabricated '' rows)", () => {
		const db = new Database(":memory:");
		try {
			db.exec(`
CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, path TEXT NOT NULL, span TEXT NOT NULL,
	kind TEXT NOT NULL, text TEXT NOT NULL, tokens INTEGER NOT NULL, embedding BLOB, model TEXT);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE kb_files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, chunk_count INTEGER NOT NULL, head_sha TEXT NOT NULL);
INSERT INTO chunks VALUES ('src/a.ts#0', 'src/a.ts', '1-1', 'code', 'x', 1, NULL, 'm');
INSERT INTO meta VALUES ('kb.generation', '3');
PRAGMA user_version = 1;
`);
			// F-16: no empty-hash backfill on repeated migrate; the empty
			// inventory stays visible as a mismatch for generations to escalate.
			migrateIndexDb(db);
			migrateIndexDb(db);
			const rows = db
				.query<{ path: string; chunk_count: number }, []>(
					"SELECT path, chunk_count FROM kb_files ORDER BY path",
				)
				.all();
			expect(rows).toEqual([]);
		} finally {
			db.close();
		}
	});

	test("F-16: migrateIndexDb is inert on a read-only connection", () => {
		const dbPath = join(kbDir(), "readonly.db");
		const setup = new Database(dbPath, { create: true });
		setup.exec(`
CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, path TEXT NOT NULL, span TEXT NOT NULL,
	kind TEXT NOT NULL, text TEXT NOT NULL, tokens INTEGER NOT NULL, embedding BLOB, model TEXT);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE kb_files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, chunk_count INTEGER NOT NULL, head_sha TEXT NOT NULL);
INSERT INTO chunks VALUES ('src/a.ts#0', 'src/a.ts', '1-1', 'code', 'x', 1, NULL, 'm');
INSERT INTO meta VALUES ('kb.generation', '3');
PRAGMA user_version = 1;
`);
		setup.close();
		const db = new Database(dbPath, { readonly: true });
		try {
			expect(() => migrateIndexDb(db)).not.toThrow();
			expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM kb_files").get()?.n).toBe(0);
		} finally {
			db.close();
		}
	});

	test("F-20: version>=1 partial kb_files is repaired on a normal migrate", () => {
		const db = new Database(":memory:");
		try {
			db.exec(`
CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, path TEXT NOT NULL, span TEXT NOT NULL,
	kind TEXT NOT NULL, text TEXT NOT NULL, tokens INTEGER NOT NULL, embedding BLOB, model TEXT);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE kb_files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, chunk_count INTEGER NOT NULL, head_sha TEXT NOT NULL);
INSERT INTO chunks VALUES ('src/a.ts#0', 'src/a.ts', '1-1', 'code', 'x', 1, NULL, 'm');
INSERT INTO chunks VALUES ('src/b.ts#0', 'src/b.ts', '1-1', 'code', 'y', 1, NULL, 'm');
INSERT INTO kb_files VALUES ('src/a.ts', '', 1, '');
PRAGMA user_version = 1;
`);
			// F-20: a normal open repairs a non-empty-but-truncated
			// kb_files; a second run is a no-op.
			migrateIndexDb(db);
			expect(
				db.query<{ path: string }, []>("SELECT path FROM kb_files ORDER BY path").all(),
			).toEqual([{ path: "src/a.ts" }, { path: "src/b.ts" }]);
			migrateIndexDb(db);
			expect(
				db.query<{ path: string }, []>("SELECT path FROM kb_files ORDER BY path").all(),
			).toEqual([{ path: "src/a.ts" }, { path: "src/b.ts" }]);
		} finally {
			db.close();
		}
	});

	test("F-19: pinned build with empty buildSha refuses to stamp kb_files", async () => {
		const { buildUnifiedIndex } = await import("./code-index.ts");
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dbPath = join(kbDir(), "index.db");
		await expect(
			buildUnifiedIndex({
				repoRoot: root,
				dbPath,
				embed: fakeEmbed(),
				gitHead: "",
				pinnedHeadPaths: new Set(["src/app.ts"]),
				pinnedHeadText: () => APP_V1,
				now: () => NOW,
			}),
		).rejects.toThrow(/buildSha/);
		expect(existsSync(dbPath)).toBe(false);
	});

	test("F-16: partial HEAD pin (paths only) fails closed without stamping", async () => {
		const { buildUnifiedIndex } = await import("./code-index.ts");
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dbPath = join(kbDir(), "index.db");
		await expect(
			buildUnifiedIndex({
				repoRoot: root,
				dbPath,
				embed: fakeEmbed(),
				pinnedHeadPaths: new Set(["src/app.ts"]),
				now: () => NOW,
			}),
		).rejects.toThrow(/must be supplied together/);
		expect(existsSync(dbPath)).toBe(false);
	});

	test("F-18: pinned build fails closed when an indexable pinned path was not walked", async () => {
		const { buildUnifiedIndex } = await import("./code-index.ts");
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dbPath = join(kbDir(), "index.db");
		await expect(
			buildUnifiedIndex({
				repoRoot: root,
				dbPath,
				embed: fakeEmbed(),
				pinnedHeadPaths: new Set(["src/app.ts", "src/ghost.ts"]),
				pinnedHeadText: (p) => (p === "src/ghost.ts" ? "export const ghost = 1;\n" : APP_V1),
				now: () => NOW,
			}),
		).rejects.toThrow(/was not walked\/read/);
		expect(existsSync(dbPath)).toBe(false);
	});

	test("F-17: errorLine keeps SHAs under AUTH_ENABLED=1 and scrubs longest secret first", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				out += text;
			},
			cwd: root,
			env: {
				AUTH_ENABLED: "1",
				SHORT_TOKEN: "secretval",
				LONG_TOKEN: "secretvalTAILVALUE",
			},
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1" },
				embedBatch: async () => {
					throw new Error("embed failed secretvalTAILVALUE sha 1110123");
				},
			} as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).not.toContain("TAILVALUE");
		expect(out).not.toContain("secretval");
		expect(out).toContain("1110123");
	});

	test("F-16: errorLine keeps AUTH_MODE/AUTH_METHOD words but scrubs AUTH-only and TOKEN secrets", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				out += text;
			},
			cwd: root,
			env: {
				AUTH_MODE: "required",
				AUTH_METHOD: "basic",
				OAUTH: "oauthsecretvalue123",
				AUTH_TOKEN: "tokval123",
			},
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1" },
				embedBatch: async () => {
					throw new Error(
						"auth required via basic scheme; leaked oauthsecretvalue123 and tokval123; required basic",
					);
				},
			} as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).toContain("required");
		expect(out).toContain("basic");
		expect(out).not.toContain("oauthsecretvalue123");
		expect(out).not.toContain("tokval123");
	});

	test("F-16r: errorLine does not exact-scrub short BEARER/AUTHORIZATION env values but scrubs long ones", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				out += text;
			},
			cwd: root,
			env: {
				AUTHORIZATION: "x",
				BEARER: "ab",
				REFRESH_BEARER: "bearerlongsecret123",
			},
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1" },
				embedBatch: async () => {
					throw new Error("example x covalent ab bearerlongsecret123 done");
				},
			} as unknown as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).toContain("example");
		expect(out).toContain("covalent");
		expect(out).toContain("ab");
		expect(out).not.toContain("bearerlongsecret123");
	});

	test("F-17r2: errorLine keeps long author-keyed client values but scrubs credential-keyed ones", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				out += text;
			},
			cwd: root,
			env: {},
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1", apiKey: "clientsecretvalue123" },
				author: "authorlongvalue123",
				authorName: "camelAuthorValue123",
				embedBatch: async () => {
					throw new Error("by authorlongvalue123 camelAuthorValue123 key clientsecretvalue123");
				},
			} as unknown as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).toContain("authorlongvalue123");
		expect(out).toContain("camelAuthorValue123");
		expect(out).not.toContain("clientsecretvalue123");
	});

	test("F-20: gen error line fully scrubs a Bearer token containing ':' and '$'", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				out += text;
			},
			cwd: root,
			env: {},
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1" },
				embedBatch: async () => {
					throw new Error("embed failed Bearer abc:def$ghi-secret tail");
				},
			} as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).not.toContain("ghi-secret");
		expect(out).not.toContain("abc:def");
		expect(out).toContain("***");
	});

	test("F-20: symlink files under an alias dir are reported under canonical paths", () => {
		const { root } = makeRepo({ "real/a.ts": APP_V1 });
		symlinkSync(join(root, "real", "a.ts"), join(root, "real", "link.ts"));
		symlinkSync(join(root, "real"), join(root, "alias"), "dir");
		commitAll(root, "alias dir");
		const walked = walkRepoSource(root).map((f) => f.path);
		expect(walked).toContain("real/a.ts");
		expect(walked).toContain("real/link.ts");
		expect(walked).not.toContain("alias/link.ts");
		expect(walked).not.toContain("alias/a.ts");
	});

	test("F-17r: symlink file inside kb/ reached via an alias to kb/ is not walked", () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1, "kb/secret.ts": "export const k = 1;\n" });
		symlinkSync(join(root, "src", "app.ts"), join(root, "kb", "link.ts"));
		symlinkSync(join(root, "kb"), join(root, "kb-alias"), "dir");
		const walked = walkRepoSource(root).map((f) => f.path);
		expect(walked).toContain("src/app.ts");
		expect(walked).not.toContain("kb/link.ts");
		expect(walked).not.toContain("kb-alias/link.ts");
	});

	// F-35: still-linked branch only: a live file whose name ends in
	// " (deleted)" must stay readable (fd suffix alone is not unlink
	// proof). The truly-unlinked fd branch cannot be exercised without
	// racing unlink against the reader's internal open, so it is not
	// claimed covered here.
	test("F-18r/F-35: still-linked file named 'notes (deleted)' is readable and walked", () => {
		const { root } = makeRepo({ "src/notes (deleted)": APP_V1, "src/app.ts": APP_V1 });
		expect(readContainedRepoFile(root, "src/notes (deleted)")).toBe(APP_V1);
		expect(walkRepoSource(root).map((f) => f.path)).toContain("src/notes (deleted)");
	});

	test("F-18: still-linked files under a ' (deleted)' directory component are readable", () => {
		const { root } = makeRepo({
			"src/dir (deleted)/app.ts": APP_V1,
			"src/dir (deleted)/notes (deleted)": APP_V2,
			"src/notes (deleted)/app.ts": APP_V1,
		});
		expect(readContainedRepoFile(root, "src/dir (deleted)/app.ts")).toBe(APP_V1);
		expect(readContainedRepoFile(root, "src/dir (deleted)/notes (deleted)")).toBe(APP_V2);
		expect(readContainedRepoFile(root, "src/notes (deleted)/app.ts")).toBe(APP_V1);
		const walked = walkRepoSource(root).map((f) => f.path);
		expect(walked).toContain("src/dir (deleted)/app.ts");
		expect(walked).toContain("src/dir (deleted)/notes (deleted)");
		expect(walked).toContain("src/notes (deleted)/app.ts");
	});

	test("F-17: errorLine scrubs short config/client and KB-token secrets echoed bare", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				out += text;
			},
			cwd: root,
			env: { ULTRATHINK_KB_TOKEN: "k7q" },
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1", apiKey: "z9x" },
				embedBatch: async () => {
					throw new Error("failed k7q and z9x bare end");
				},
			} as unknown as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).not.toContain("k7q");
		expect(out).not.toContain("z9x");
		expect(out).toContain("bare end");
	});

	test("F-17r: short strong/KB/harvested secrets boundary-scrub, embedded substrings survive", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				out += text;
			},
			cwd: root,
			env: { ULTRATHINK_KB_TOKEN: "abc", ULTRATHINK_EMBED_TOKEN: "q7z" },
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1", apiKey: "m3n" },
				embedBatch: async () => {
					throw new Error("failed abc q7z m3n xabcx aq7zb am3nb end");
				},
			} as unknown as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).not.toContain(" abc ");
		expect(out).not.toContain(" q7z ");
		expect(out).not.toContain(" m3n ");
		expect(out).toContain("xabcx");
		expect(out).toContain("aq7zb");
		expect(out).toContain("am3nb");
	});

	test("F-16: errorLine boundary-scrubs short AUTH-only env secrets echoed bare", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				out += text;
			},
			cwd: root,
			env: { OAUTH: "abc123" },
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1" },
				embedBatch: async () => {
					throw new Error("failed abc123 xabc123y bare end");
				},
			} as unknown as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).not.toContain(" abc123 ");
		// F-31: embedded echoes (compound word / URL path) of a >=4-char short secret must not leak.
		expect(out).not.toContain("xabc123y");
		expect(out).not.toContain("abc123");
		expect(out).toContain("bare end");
	});

	test("F-17: gen pre-action --json=value is a does-not-take-a-value usage error", async () => {
		let errOut = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				errOut += t;
			},
			stderr: (t: string) => {
				errOut += t;
			},
			cwd: "/tmp",
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		};
		expect(await runKbCli(["gen", "--json=true", "bootstrap"], deps)).toBe(2);
		expect(errOut).toContain("--json does not take a value");
		expect(errOut).not.toContain("--json only applies to `gen status`");
		errOut = "";
		expect(await runKbCli(["gen", "--json=1", "status"], deps)).toBe(2);
		expect(errOut).toContain("--json does not take a value");
		errOut = "";
		expect(await runKbCli(["gen", "--json", "bootstrap"], deps)).toBe(2);
		expect(errOut).toContain("--json only applies to `gen status`");
	});

	test("F-18: gen pre-action gen-inapplicable and -- value flags are usage errors", async () => {
		let errOut = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				errOut += t;
			},
			stderr: (t: string) => {
				errOut += t;
			},
			cwd: "/tmp",
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		};
		expect(await runKbCli(["gen", "--base-url", "http://x", "bootstrap"], deps)).toBe(2);
		expect(errOut).toContain("--base-url does not apply to `gen`");
		errOut = "";
		expect(await runKbCli(["gen", "--all", "status"], deps)).toBe(2);
		expect(errOut).toContain("--all does not apply to `gen`");
		errOut = "";
		expect(await runKbCli(["gen", "status", "--all=true"], deps)).toBe(2);
		expect(errOut).toContain("--all does not apply to `gen`");
		errOut = "";
		expect(await runKbCli(["gen", "--all=true", "status"], deps)).toBe(2);
		expect(errOut).toContain("--all does not apply to `gen`");
		errOut = "";
		expect(await runKbCli(["gen", "--dir=--json", "status"], deps)).toBe(2);
		expect(errOut).toContain("--dir needs a value");
		errOut = "";
		expect(await runKbCli(["gen", "--=x", "bootstrap"], deps)).toBe(2);
		expect(errOut).toContain("unknown argument --=x");
		errOut = "";
		expect(await runKbCli(["gen", "--repo-root", "/tmp", "status"], deps)).toBe(2);
		expect(errOut).toContain("--repo-root only applies to `gen bootstrap` and `gen apply`");
		errOut = "";
		expect(await runKbCli(["gen", "--base", "abc1234", "bootstrap"], deps)).toBe(2);
		expect(errOut).toContain("--base and --head only apply to `gen apply`");
	});

	test("F-18: gen pre-action --dir named like an action is a value, as post-action", async () => {
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				out += t;
			},
			stderr: (t: string) => {
				out += t;
			},
			cwd: "/tmp",
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		};
		expect(await runKbCli(["gen", "--dir", "bootstrap", "status"], deps)).toBe(0);
		expect(out).toContain("generations: none in");
		expect(out).toContain("bootstrap");
	});

	test("F-19: errorLine keeps TOKEN_COUNT/SECRET_LENGTH numeric diagnostics intact", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				out += t;
			},
			stderr: (t: string) => {
				out += t;
			},
			cwd: root,
			env: {
				TOKEN_COUNT: "12345",
				SECRET_LENGTH: "12345",
				ULTRATHINK_EMBED_TOKEN: "embedsecretvalue1",
			},
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1" },
				embedBatch: async () => {
					throw new Error(
						"failed sha abc12345def count 12345 size 99123450 leaked embedsecretvalue1",
					);
				},
			} as unknown as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).toContain("abc12345def");
		expect(out).toContain("12345");
		expect(out).not.toContain("embedsecretvalue1");
	});

	test("F-16: errorLine harvests a shared object first reached non-cred then cred", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		let out = "";
		const shared = { value: "sharedsecretvalue123" };
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				out += t;
			},
			stderr: (t: string) => {
				out += t;
			},
			cwd: root,
			env: {},
			embedClient: {
				plain: shared,
				auth: { nested: shared },
				embedBatch: async () => {
					throw new Error("failed sharedsecretvalue123 bare end");
				},
			} as unknown as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).not.toContain("sharedsecretvalue123");
		expect(out).toContain("bare end");
	});

	test("F-17: errorLine harvests a credential defined only in a blocked oversize config", async () => {
		const { root } = makeRepo({ ".gitignore": ".claude/\n", "src/app.ts": APP_V1 });
		const dir = kbDir();
		const big = `{"apiKey":"blockedsecretvalue123","pad":"${"x".repeat(17 * 1024 * 1024)}"}`;
		writeFiles(root, { ".claude/ultrathink.json": big });
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				out += t;
			},
			stderr: (t: string) => {
				out += t;
			},
			cwd: root,
			env: {},
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1" },
				embedBatch: async () => {
					throw new Error("failed blockedsecretvalue123 bare end");
				},
			} as unknown as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).not.toContain("blockedsecretvalue123");
		expect(out).toContain("bare end");
	});

	test("F-28: retargeting a link to form a symlink cycle drops cycle members and inbound links", async () => {
		const { root } = makeRepo({ "src/real.ts": APP_V1, "src/util.ts": UTIL_V1 });
		symlinkSync(join(root, "src", "real.ts"), join(root, "src", "b.ts"));
		symlinkSync(join(root, "src", "b.ts"), join(root, "src", "a.ts"));
		symlinkSync(join(root, "src", "a.ts"), join(root, "src", "c.ts"));
		const base = commitAll(root, "add chained cycle links");
		const dir = kbDir();
		await bootstrap(root, dir);
		expect(fileRows(bundlePath(dir), "src/a.ts").kbFile).not.toBeNull();
		expect(fileRows(bundlePath(dir), "src/c.ts").kbFile).not.toBeNull();
		rmSync(join(root, "src", "b.ts"));
		symlinkSync(join(root, "src", "a.ts"), join(root, "src", "b.ts"));
		const head = commitAll(root, "retarget b to close a->b->a cycle");
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head, oversizeFraction: 1 },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.escalatedToFullBuild).toBe(false);
		for (const p of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
			expect(fileRows(bundlePath(dir), p).chunks).toHaveLength(0);
			expect(fileRows(bundlePath(dir), p).kbFile).toBeNull();
		}
		expect(fileRows(bundlePath(dir), "src/util.ts").kbFile).not.toBeNull();
	});

	test("F-30: acquireLock sweeps dead-pid generation scratch bundles but keeps live-pid ones", async () => {
		const { root } = makeRepo({ "src/app.ts": APP_V1 });
		const dir = kbDir();
		const genDir = join(dir, "generations");
		mkdirSync(genDir, { recursive: true });
		const dead = 2147483647;
		for (const name of [
			`gen-1.scratch-${dead}-orphan.db`,
			`gen-1.scratch-${dead}-orphan.db-wal`,
			`gen-0.scratch-${dead}-orphan.db`,
			`gen-2.escalated-scratch-${dead}-orphan.db`,
			`gen-2.escalated-scratch-${dead}-orphan.db.state.json`,
		])
			writeFileSync(join(genDir, name), "orphan");
		const liveName = `gen-1.scratch-${process.pid}-live.db`;
		writeFileSync(join(genDir, liveName), "live");
		await bootstrap(root, dir);
		expect(existsSync(join(genDir, `gen-1.scratch-${dead}-orphan.db`))).toBe(false);
		expect(existsSync(join(genDir, `gen-1.scratch-${dead}-orphan.db-wal`))).toBe(false);
		expect(existsSync(join(genDir, `gen-0.scratch-${dead}-orphan.db`))).toBe(false);
		expect(existsSync(join(genDir, `gen-2.escalated-scratch-${dead}-orphan.db`))).toBe(false);
		expect(existsSync(join(genDir, liveName))).toBe(true);
	});

	test("F-29: errorLine still harvests blocked config when readable loadConfig throws", async () => {
		const { root } = makeRepo({ ".gitignore": ".claude/\n", "src/app.ts": APP_V1 });
		const dir = kbDir();
		const home = mkdtempSync(join(tmpdir(), "kb-gen-home-"));
		writeFiles(home, { ".config/ultrathink/config.json": "{not json" });
		const big = `{"apiKey":"blockedsecretvalue123","pad":"${"x".repeat(17 * 1024 * 1024)}"}`;
		writeFiles(root, { ".claude/ultrathink.json": big });
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				out += t;
			},
			stderr: (t: string) => {
				out += t;
			},
			cwd: root,
			env: {
				XDG_CONFIG_HOME: join(home, ".config"),
				CLAUDE_CONFIG_DIR: join(home, ".claude"),
			},
			embedClient: {
				config: { url: "http://mini:8080/embed", model: "mini-1" },
				embedBatch: async () => {
					throw new Error("failed blockedsecretvalue123 bare end");
				},
			} as unknown as EmbedClient,
			now: () => NOW,
		};
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], deps);
		expect(out).not.toContain("blockedsecretvalue123");
		expect(out).toContain("bare end");
	});

	test("F-29: unchanged oversize blocked config harvest is cached across error lines; rotation re-harvests", async () => {
		const { root } = makeRepo({ ".gitignore": ".claude/\n", "src/app.ts": APP_V1 });
		const dir = kbDir();
		const cfg = (s: string) => `{"apiKey":"${s}","pad":"${"x".repeat(17 * 1024 * 1024)}"}`;
		writeFiles(root, { ".claude/ultrathink.json": cfg("blockedcachevalue1") });
		const mkDeps = (msg: string) => {
			let out = "";
			return {
				out: () => out,
				deps: {
					run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
					stdout: (t: string) => {
						out += t;
					},
					stderr: (t: string) => {
						out += t;
					},
					cwd: root,
					env: {},
					embedClient: {
						config: { url: "http://mini:8080/embed", model: "mini-1" },
						embedBatch: async () => {
							throw new Error(msg);
						},
					} as unknown as EmbedClient,
					now: () => NOW,
				},
			};
		};
		const a = mkDeps("failed blockedcachevalue1 bare end");
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], a.deps);
		expect(a.out()).not.toContain("blockedcachevalue1");
		const b = mkDeps("failed blockedcachevalue1 bare end");
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], b.deps);
		expect(b.out()).not.toContain("blockedcachevalue1");
		expect(b.out()).toContain("bare end");
		const cfgPath = join(root, ".claude/ultrathink.json");
		const before = statSync(cfgPath);
		writeFiles(root, { ".claude/ultrathink.json": cfg("rotatedcachevalue2") });
		utimesSync(cfgPath, before.atime, before.mtime);
		const c = mkDeps("failed rotatedcachevalue2 bare end");
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], c.deps);
		expect(c.out()).not.toContain("rotatedcachevalue2");
	});

	test("F-19/F-21: blocked numeric creds mirror string path; oversize identity is cacheable but rotation re-harvests", async () => {
		const { root } = makeRepo({ ".gitignore": ".claude/\n", "src/app.ts": APP_V1 });
		const dir = kbDir();
		const cfg = (secret: string) =>
			`{"tokenCount":987650001,"authorToken":987650002,"authorizationCount":987650004,"authorization":987650003,"apiKey":"${secret}","pad":"${"x".repeat(17 * 1024 * 1024)}"}`;
		writeFiles(root, { ".claude/ultrathink.json": cfg("blockedsecretvalue123") });
		const mkDeps = (msg: string) => {
			let out = "";
			return {
				out: () => out,
				deps: {
					run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
					stdout: (t: string) => {
						out += t;
					},
					stderr: (t: string) => {
						out += t;
					},
					cwd: root,
					env: {},
					embedClient: {
						config: { url: "http://mini:8080/embed", model: "mini-1" },
						embedBatch: async () => {
							throw new Error(msg);
						},
					} as unknown as EmbedClient,
					now: () => NOW,
				},
			};
		};
		const first = mkDeps(
			"failed 987650001 987650002 987650004 987650003 blockedsecretvalue123 bare end",
		);
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], first.deps);
		expect(first.out()).toContain("987650001");
		expect(first.out()).not.toContain("987650002");
		expect(first.out()).toContain("987650004");
		expect(first.out()).not.toContain("987650003");
		expect(first.out()).not.toContain("blockedsecretvalue123");
		// Rotate oversize content (same size, mtime restored; ctime changes):
		// the cached harvest must not go stale.
		const cfgPath = join(root, ".claude/ultrathink.json");
		const before = statSync(cfgPath);
		writeFiles(root, { ".claude/ultrathink.json": cfg("rotatedsecretvalue99") });
		utimesSync(cfgPath, before.atime, before.mtime);
		const second = mkDeps("failed rotatedsecretvalue99 bare end");
		await runKbCli(["gen", "bootstrap", "--dir", dir, "--repo-root", root], second.deps);
		expect(second.out()).not.toContain("rotatedsecretvalue99");
		expect(second.out()).toContain("bare end");
	});

	test("F-18: gen status empty line collapses newline in dir", async () => {
		let out = "";
		const deps = {
			run: (() => ({ exitCode: 1, stdout: "", stderr: "" })) as Run,
			stdout: (t: string) => {
				out += t;
			},
			stderr: (t: string) => {
				out += t;
			},
			cwd: "/tmp",
			env: {},
			embedClient: fakeEmbed(),
			now: () => NOW,
		};
		expect(await runKbCli(["gen", "status", "--dir", "evil\ninjected"], deps)).toBe(0);
		expect(out).toContain("generations: none in");
		expect(out).toContain("evil injected");
		expect(out).not.toContain("evil\ninjected");
	});

	test("F-17: dirty submodule at recorded HEAD refuses bootstrap", async () => {
		const { root } = makeSubmoduleRepo();
		const subAbs = join(root, "vendor", "sub");
		writeFiles(subAbs, { "src/sub.ts": "export const sub = 2;\n" });
		// Same-size rewrite inside one timestamp tick can stat-match the index
		// entry (racily clean); force a distinct mtime so status re-hashes.
		const dirtyAt = new Date(Date.now() + 5_000);
		utimesSync(join(subAbs, "src/sub.ts"), dirtyAt, dirtyAt);
		const modified = await bootstrapGenerations(kbDir(), root, {
			embed: fakeEmbed(),
			now: () => NOW,
		}).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(modified).toBeInstanceOf(GenerationError);
		expect((modified as Error).message).toContain("vendor/sub");
		writeFiles(subAbs, {
			"src/sub.ts": "export const sub = 1;\n",
			"src/untracked.ts": "export const u = 1;\n",
		});
		const untracked = await bootstrapGenerations(kbDir(), root, {
			embed: fakeEmbed(),
			now: () => NOW,
		}).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(untracked).toBeInstanceOf(GenerationError);
		expect((untracked as Error).message).toContain("vendor/sub");
	});
});
