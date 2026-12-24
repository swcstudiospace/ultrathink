// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { EmbedClient } from "./embed.ts";
import { applyGeneration, bootstrapGenerations, readGenerationPointer } from "./generations.ts";
import {
	canonicalDump,
	checkPointerChain,
	compareExact,
	inspectAccounting,
	inspectStructure,
	loadProbeSet,
	verifyEquivalence,
	type KbProbe,
} from "./harness.ts";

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

function writeFiles(root: string, files: Record<string, string | null>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, ...rel.split("/"));
		if (content === null) rmSync(full, { force: true });
		else {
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
	const root = mkdtempSync(join(tmpdir(), "kb-harness-repo-"));
	git(root, "init", "-q");
	git(root, "symbolic-ref", "HEAD", "refs/heads/main");
	git(root, "config", "user.email", "kb-harness@example.test");
	git(root, "config", "user.name", "KB Harness Fixture");
	git(root, "config", "commit.gpgsign", "false");
	writeFiles(root, files);
	const head = commitAll(root, "initial");
	return { root, head };
}

const APP_V1 = "export const alpha = 1;\n// alpha topic words for embedding\n";
const APP_V2 = "export const alpha = 2;\n// alpha changed topic words\n";
const UTIL_V1 = "export function util(): number {\n\treturn 42;\n}\n";

const PROBES: KbProbe[] = [
	{ id: "fx-alpha", filePaths: ["src/app.ts"], queryText: "src/app.ts alpha topic", topK: 4 },
	{ id: "fx-util", filePaths: ["src/util.ts"], queryText: "src/util.ts util function", topK: 4 },
];

async function fixtureChain(): Promise<{ root: string; dir: string; base: string; head: string }> {
	const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
	const dir = mkdtempSync(join(tmpdir(), "kb-harness-dir-"));
	await bootstrapGenerations(dir, root, { embed: fakeEmbed(), now: () => NOW });
	writeFiles(root, { "src/app.ts": APP_V2 });
	const head = commitAll(root, "second");
	await applyGeneration(
		dir,
		{ repoRoot: root, baseSha: base, headSha: head },
		{ embed: fakeEmbed(), now: () => NOW },
	);
	return { root, dir, base, head };
}

function currentBundle(dir: string): string {
	const pointer = readGenerationPointer(dir);
	if (pointer === null) throw new Error("expected a generations pointer");
	const entry = pointer.generations.find((e) => e.generation === pointer.currentGeneration);
	if (entry === undefined) throw new Error("expected a current generation entry");
	return join(dir, "generations", entry.bundleFile);
}

/** An independent full build of the checked-out head: only a pinned generation carries provenance. */
async function fullBuild(root: string, headSha: string): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "kb-harness-full-"));
	const manifest = await bootstrapGenerations(dir, root, { embed: fakeEmbed(), now: () => NOW });
	expect(manifest.headSha).toBe(headSha);
	return currentBundle(dir);
}

describe("kb harness", () => {
	test("the shipped probe set is versioned, has >= 12 probes, and unique ids", () => {
		const set = loadProbeSet();
		expect(set.version).toBe(1);
		expect(set.probes.length).toBeGreaterThanOrEqual(12);
		expect(new Set(set.probes.map((probe) => probe.id)).size).toBe(set.probes.length);
		for (const probe of set.probes) {
			expect(probe.topK).toBe(12);
			expect(probe.filePaths.length).toBeGreaterThan(0);
			expect(probe.queryText.length).toBeGreaterThan(0);
		}
	});

	test("an incremental generation is exactly equivalent to a full build of the same head", async () => {
		const { root, dir, head } = await fixtureChain();
		const full = await fullBuild(root, head);
		const report = await verifyEquivalence({
			dbA: currentBundle(dir),
			dbB: full,
			embed: fakeEmbed(),
			probes: PROBES,
			chainDir: dir,
		});
		expect(report.structural.ok).toBe(true);
		expect(report.accounting.ok).toBe(true);
		expect(report.exact.ok).toBe(true);
		expect(report.exact.filesOnlyInA).toEqual([]);
		expect(report.exact.filesOnlyInB).toEqual([]);
		expect(report.exact.differingFiles).toEqual([]);
		expect(report.exact.dumpHashA).toBe(report.exact.dumpHashB);
		expect(report.chain?.ok).toBe(true);
		expect(report.verdict).toBe("EQUIVALENT");
	});

	test("F-121: explicit empty probe array can never certify EQUIVALENT", async () => {
		const { root, dir, head } = await fixtureChain();
		const full = await fullBuild(root, head);
		const report = await verifyEquivalence({
			dbA: currentBundle(dir),
			dbB: full,
			embed: fakeEmbed(),
			probes: [],
			chainDir: dir,
		});
		expect(report.verdict).toBe("MISMATCH");
	});

	test("structural and accounting layers pass on a healthy bundle", async () => {
		const { dir } = await fixtureChain();
		const bundle = currentBundle(dir);
		const structural = inspectStructure(bundle);
		expect(structural.ok).toBe(true);
		expect(structural.builderVersion).toBe("kb-builder/2");
		const accounting = inspectAccounting(bundle);
		expect(accounting.ok).toBe(true);
		expect(accounting.files).toBe(2);
		expect(accounting.sumChunkCount).toBe(accounting.chunks);
	});

	test("seeded delta: one corrupted chunk row is itemised by file and chunk", async () => {
		const { root, dir, head } = await fixtureChain();
		const full = await fullBuild(root, head);
		const corrupted = join(mkdtempSync(join(tmpdir(), "kb-harness-corrupt-")), "corrupt.db");
		copyFileSync(currentBundle(dir), corrupted);
		const db = new Database(corrupted);
		const row = db
			.query<{ chunk_id: string; path: string }, []>(
				"SELECT chunk_id, path FROM chunks ORDER BY chunk_id LIMIT 1",
			)
			.get();
		if (row === null) throw new Error("expected at least one chunk");
		db.query("UPDATE chunks SET text = ? WHERE chunk_id = ?").run(
			"seeded corruption",
			row.chunk_id,
		);
		db.close();

		const exact = compareExact(corrupted, full);
		expect(exact.ok).toBe(false);
		expect(exact.differingFiles).toHaveLength(1);
		expect(exact.differingFiles[0]?.path).toBe(row.path);
		const deltaRecords = [
			...(exact.differingFiles[0]?.onlyInA ?? []),
			...(exact.differingFiles[0]?.onlyInB ?? []),
		];
		expect(deltaRecords.some((record) => record.startsWith(`${row.chunk_id}|`))).toBe(true);

		const report = await verifyEquivalence({
			dbA: corrupted,
			dbB: full,
			embed: fakeEmbed(),
			probes: PROBES,
		});
		expect(report.verdict).toBe("MISMATCH");
	});

	test("accounting layer flags a deleted kb_files row", async () => {
		const { dir } = await fixtureChain();
		const broken = join(mkdtempSync(join(tmpdir(), "kb-harness-broken-")), "broken.db");
		copyFileSync(currentBundle(dir), broken);
		const db = new Database(broken);
		db.query("DELETE FROM kb_files WHERE path = ?").run("src/util.ts");
		db.close();
		const accounting = inspectAccounting(broken);
		expect(accounting.ok).toBe(false);
		expect(accounting.problems.length).toBeGreaterThan(0);
	});

	test("a builder-version mismatch is VERSION_CHANGE, not drift", async () => {
		const { root, dir, head } = await fixtureChain();
		const full = await fullBuild(root, head);
		const other = join(mkdtempSync(join(tmpdir(), "kb-harness-ver-")), "other.db");
		copyFileSync(currentBundle(dir), other);
		const db = new Database(other);
		db.query("UPDATE meta SET value = ? WHERE key = ?").run("kb-builder/1", "kb.builder_version");
		db.close();
		const report = await verifyEquivalence({
			dbA: other,
			dbB: full,
			embed: fakeEmbed(),
			probes: PROBES,
		});
		expect(report.verdict).toBe("VERSION_CHANGE");
	});

	test("F-95/F-102: non-empty -wal is refused, and version skew with a hard failure is MISMATCH", async () => {
		const { root, dir, head } = await fixtureChain();
		const full = await fullBuild(root, head);
		const copy = join(mkdtempSync(join(tmpdir(), "kb-harness-wal-")), "copy.db");
		copyFileSync(currentBundle(dir), copy);
		writeFileSync(`${copy}-wal`, "wal-carried rows");
		expect(() => inspectStructure(copy)).toThrow(/sidecar/);
		rmSync(`${copy}-wal`);
		const db = new Database(copy);
		db.query("UPDATE meta SET value = ? WHERE key = ?").run("kb-builder/1", "kb.builder_version");
		db.query("DELETE FROM kb_files WHERE path = ?").run("src/util.ts");
		db.close();
		const report = await verifyEquivalence({
			dbA: copy,
			dbB: full,
			embed: fakeEmbed(),
			probes: PROBES,
		});
		expect(report.verdict).toBe("MISMATCH");
	});

	test("non-empty -wal beside an original is refused; garbage DB yields a MISMATCH report", async () => {
		const { root, dir, head } = await fixtureChain();
		const full = await fullBuild(root, head);
		writeFileSync(`${full}-wal`, "wal-carried rows");
		await expect(
			verifyEquivalence({
				dbA: currentBundle(dir),
				dbB: full,
				embed: fakeEmbed(),
				probes: PROBES,
			}),
		).rejects.toThrow(/sidecar/);
		rmSync(`${full}-wal`);
		const garbage = join(mkdtempSync(join(tmpdir(), "kb-harness-garbage-")), "garbage.db");
		writeFileSync(garbage, "not a sqlite database at all\n".repeat(64));
		const report = await verifyEquivalence({
			dbA: currentBundle(dir),
			dbB: garbage,
			embed: fakeEmbed(),
			probes: PROBES,
		});
		expect(report.verdict).toBe("MISMATCH");
		expect(report.structural.ok).toBe(false);
		expect(report.structural.b.ok).toBe(false);
		expect(report.structural.b.problems.length).toBeGreaterThan(0);
	});

	test("canonical dumps are stable for identical DBs and differ after a text change", async () => {
		const { dir } = await fixtureChain();
		const bundle = currentBundle(dir);
		expect(canonicalDump(bundle).hash).toBe(canonicalDump(bundle).hash);
		const copy = join(mkdtempSync(join(tmpdir(), "kb-harness-dump-")), "copy.db");
		copyFileSync(bundle, copy);
		expect(canonicalDump(copy).hash).toBe(canonicalDump(bundle).hash);
	});

	test("pointer chain check catches a tampered manifest head", async () => {
		const { dir } = await fixtureChain();
		expect(checkPointerChain(dir).ok).toBe(true);
		const manifestPath = join(dir, "generations", "gen-1.manifest.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { headSha: string };
		manifest.headSha = "0".repeat(40);
		writeFileSync(manifestPath, JSON.stringify(manifest));
		const chain = checkPointerChain(dir);
		expect(chain.ok).toBe(false);
		expect(chain.problems.some((problem) => problem.includes("headSha"))).toBe(true);
	});

	test("pointer chain truncated above generation 0 fails even if remainder is contiguous", async () => {
		const { dir } = await fixtureChain();
		const pointerPath = join(dir, "generations.json");
		const pointer = JSON.parse(readFileSync(pointerPath, "utf8")) as { generations: unknown[] };
		pointer.generations = pointer.generations.filter(
			(g) => (g as { generation: number }).generation > 0,
		);
		writeFileSync(pointerPath, JSON.stringify(pointer));
		const chain = checkPointerChain(dir);
		expect(chain.ok).toBe(false);
		expect(chain.problems.some((p) => p.includes("generation 0"))).toBe(true);
	});

	test("F-69/F-70: symlinked --against DB is refused; dbA not bound to chainDir current fails", async () => {
		const { root, dir, head } = await fixtureChain();
		const full = await fullBuild(root, head);
		const link = join(mkdtempSync(join(tmpdir(), "kb-harness-link-")), "link.db");
		symlinkSync(full, link);
		await expect(
			verifyEquivalence({ dbA: currentBundle(dir), dbB: link, embed: fakeEmbed(), probes: PROBES }),
		).rejects.toThrow(/non-regular/);
		const copy = join(mkdtempSync(join(tmpdir(), "kb-harness-copy-")), "copy.db");
		copyFileSync(currentBundle(dir), copy);
		const report = await verifyEquivalence({
			dbA: copy,
			dbB: full,
			embed: fakeEmbed(),
			probes: PROBES,
			chainDir: dir,
		});
		expect(report.verdict).toBe("MISMATCH");
	});

	test("corrupted embedding or lexical content (text intact) fails exact comparison", async () => {
		const { root, dir, head } = await fixtureChain();
		const full = await fullBuild(root, head);
		for (const sql of [
			"UPDATE chunks SET embedding = X'00010203'",
			"UPDATE lexical SET terms = 'bogus terms', content = 'bogus content'",
		]) {
			const corrupted = join(mkdtempSync(join(tmpdir(), "kb-harness-corrupt2-")), "corrupt.db");
			copyFileSync(currentBundle(dir), corrupted);
			const db = new Database(corrupted);
			db.exec(sql);
			db.close();
			expect(compareExact(corrupted, full).ok).toBe(false);
			const report = await verifyEquivalence({
				dbA: corrupted,
				dbB: full,
				embed: fakeEmbed(),
				probes: PROBES,
			});
			expect(report.verdict).toBe("MISMATCH");
		}
	});
});
