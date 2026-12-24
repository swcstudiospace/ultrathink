// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run } from "../ship/types.ts";
import { runKbCli } from "./cli.ts";
import type { EmbedClient } from "./embed.ts";
import {
	applyGeneration,
	assertSafeWriteParentDir,
	bootstrapGenerations,
	type GenerationManifest,
	readGenerationManifest,
	readGenerationPointer,
} from "./generations.ts";
import type { KbProbe } from "./harness.ts";
import {
	checkGenerationDrift,
	fileProbeResults,
	quarantineGeneration,
	readQuarantineRecords,
	reconciliationDue,
	runReconciliation,
	verifyBundle,
} from "./drift.ts";
import { buildStatusView, currentBundlePath } from "./status-view.ts";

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
	const root = mkdtempSync(join(tmpdir(), "kb-drift-repo-"));
	git(root, "init", "-q");
	git(root, "symbolic-ref", "HEAD", "refs/heads/main");
	git(root, "config", "user.email", "kb-drift@example.test");
	git(root, "config", "user.name", "KB Drift Fixture");
	git(root, "config", "commit.gpgsign", "false");
	writeFiles(root, files);
	const head = commitAll(root, "initial");
	return { root, head };
}

const APP_V1 = "export const alpha = 1;\n";
const APP_V2 = "export const alpha = 2;\n";
const UTIL_V1 = "export function util(): number {\n\treturn 42;\n}\n";

const PROBES: KbProbe[] = [
	{ id: "fx-alpha", filePaths: ["src/app.ts"], queryText: "src/app.ts alpha", topK: 4 },
	{ id: "fx-util", filePaths: ["src/util.ts"], queryText: "src/util.ts util", topK: 4 },
];

async function fixtureChain(): Promise<{ root: string; dir: string; base: string; head: string }> {
	const { root, head: base } = makeRepo({ "src/app.ts": APP_V1, "src/util.ts": UTIL_V1 });
	const dir = mkdtempSync(join(tmpdir(), "kb-drift-dir-"));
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

function bundlePath(dir: string, generation: number): string {
	return join(dir, "generations", `gen-${generation}.db`);
}

function manifest(overrides: Partial<GenerationManifest>): GenerationManifest {
	return {
		repo: "fixture/repo",
		generation: 0,
		parentGeneration: -1,
		baseSha: "a".repeat(40),
		headSha: "a".repeat(40),
		builderVersion: "kb-builder/1",
		createdAt: NOW.toISOString(),
		changedSet: [],
		counts: { filesBefore: 0, filesAfter: 1, chunksBefore: 0, chunksAfter: 1 },
		dbSha256: "0".repeat(64),
		embeddingsPending: 0,
		escalatedToFullBuild: false,
		escalationReason: null,
		lockEvents: [],
		...overrides,
	};
}

describe("kb drift", () => {
	test("verifyBundle passes on a healthy chain and rejects a byte-flipped bundle without moving the pointer", async () => {
		const { dir } = await fixtureChain();
		expect(verifyBundle(dir).ok).toBe(true);
		const before = readGenerationPointer(dir);
		const path = bundlePath(dir, 1);
		const bytes = readFileSync(path);
		bytes[100] = (bytes[100] ?? 0) ^ 0xff;
		writeFileSync(path, bytes);
		const verification = verifyBundle(dir);
		expect(verification.ok).toBe(false);
		expect(verification.actualSha256).not.toBe(verification.expectedSha256);
		// The consumer-side check rejects the bundle; the pointer stays exactly as it was.
		expect(readGenerationPointer(dir)).toEqual(before);
	});

	test("publishing leaves no connection open on a bundle", async () => {
		const openBundles = (dir: string): string[] =>
			readdirSync("/proc/self/fd").flatMap((fd) => {
				try {
					const target = readlinkSync(join("/proc/self/fd", fd));
					return target.startsWith(join(dir, "generations")) ? [target] : [];
				} catch {
					return []; // The handle that listed the directory is gone by now.
				}
			});
		const { dir } = await fixtureChain();
		if (existsSync("/proc/self/fd")) expect(openBundles(dir)).toEqual([]);
		// So a later writer is the last one out, and folds its own writes in.
		const db = new Database(bundlePath(dir, 1));
		db.run("UPDATE meta SET value = value");
		db.close();
		expect(existsSync(`${bundlePath(dir, 1)}-wal`)).toBe(false);
	});

	test("drift check is clean on a healthy chain, then flags counts + hash after a seeded wrong row", async () => {
		const { dir } = await fixtureChain();
		const clean = await checkGenerationDrift(dir, {
			embed: fakeEmbed(),
			probes: PROBES,
			now: () => NOW,
		});
		expect(clean.ok).toBe(true);
		expect(clean.signals).toEqual([]);

		const db = new Database(bundlePath(dir, 1));
		db.query("DELETE FROM chunks WHERE chunk_id = (SELECT chunk_id FROM chunks LIMIT 1)").run();
		db.close();
		const dirty = await checkGenerationDrift(dir, { now: () => NOW });
		expect(dirty.ok).toBe(false);
		expect(dirty.signals.some((signal) => signal.kind === "counts-mismatch")).toBe(true);
		expect(dirty.signals.some((signal) => signal.kind === "hash-mismatch")).toBe(true);
	});

	test("probe spot-check flags a top-1 change for a probe whose files did not change", async () => {
		const { dir } = await fixtureChain();
		// File bogus gen-0 results: fx-util's files (src/util.ts) did not change in gen 1.
		fileProbeResults(dir, 0, [
			{ id: "fx-alpha", top1: "src/app.ts", ranked: ["src/app.ts"] },
			{ id: "fx-util", top1: "src/ghost.ts", ranked: ["src/ghost.ts"] },
		]);
		const report = await checkGenerationDrift(dir, {
			embed: fakeEmbed(),
			probes: PROBES,
			now: () => NOW,
		});
		const signal = report.signals.find((s) => s.kind === "probe-top1-changed");
		expect(signal?.detail).toContain("fx-util");
	});

	test("reconciliationDue: each trigger fires by name, and a fresh chain is not due", () => {
		const pointer = {
			repo: "fixture/repo",
			currentGeneration: 3,
			headSha: "d".repeat(40),
			updatedAt: NOW.toISOString(),
			generations: [],
		};
		const fresh = [manifest({ generation: 0 }), manifest({ generation: 1, parentGeneration: 0 })];
		expect(reconciliationDue(pointer, fresh, NOW).due).toBe(false);

		const many: GenerationManifest[] = [manifest({ generation: 0 })];
		for (let i = 1; i <= 50; i++) many.push(manifest({ generation: i, parentGeneration: i - 1 }));
		const byMerges = reconciliationDue({ ...pointer, currentGeneration: 50 }, many, NOW);
		expect(byMerges.due).toBe(true);
		expect(
			byMerges.triggers.some((t) => t.startsWith("merges-since-reconciliation: 50 >= 50")),
		).toBe(true);

		const later = new Date(NOW.getTime() + 31 * 86_400_000);
		// Days are measured from an actual reconciliation, not the bootstrap.
		const bootstrapOnly = reconciliationDue(pointer, fresh, later);
		expect(bootstrapOnly.daysSince).toBeNull();
		expect(bootstrapOnly.triggers.some((t) => t.startsWith("days-since-reconciliation:"))).toBe(
			false,
		);
		const reconciled = [
			manifest({
				generation: 0,
				escalatedToFullBuild: true,
				escalationReason: "reconciliation:seed",
			}),
			manifest({ generation: 1, parentGeneration: 0 }),
		];
		const byDays = reconciliationDue(pointer, reconciled, later);
		expect(byDays.triggers.some((t) => t.startsWith("days-since-reconciliation: 31 >= 30"))).toBe(
			true,
		);

		const bumped = [
			manifest({ generation: 0 }),
			manifest({ generation: 1, parentGeneration: 0, builderVersion: "kb-builder/2" }),
		];
		const byVersion = reconciliationDue(pointer, bumped, NOW);
		expect(
			byVersion.triggers.some((t) =>
				t.startsWith("version-change: builder kb-builder/1 -> kb-builder/2"),
			),
		).toBe(true);

		const byDrift = reconciliationDue(pointer, fresh, NOW, undefined, [
			{ kind: "hash-mismatch", generation: 1, detail: "seeded" },
		]);
		expect(byDrift.due).toBe(true);
		expect(byDrift.triggers[0]).toContain("drift:hash-mismatch");
	});

	test("forced-drift drill: a hash mismatch makes reconciliation due, and running it publishes a reconciliation generation", async () => {
		const { root, dir } = await fixtureChain();
		const db = new Database(bundlePath(dir, 1));
		db.query(
			"UPDATE chunks SET text = 'tampered row' WHERE chunk_id = (SELECT chunk_id FROM chunks LIMIT 1)",
		).run();
		db.close();
		const drift = await checkGenerationDrift(dir, { now: () => NOW });
		expect(drift.signals.some((signal) => signal.kind === "hash-mismatch")).toBe(true);

		const pointerBefore = readGenerationPointer(dir);
		if (pointerBefore === null) throw new Error("expected pointer");
		const manifests = [0, 1]
			.map((generation) => readGenerationManifest(dir, generation))
			.filter((m): m is GenerationManifest => m !== null);
		const due = reconciliationDue(pointerBefore, manifests, NOW, undefined, drift.signals);
		expect(due.due).toBe(true);
		expect(due.triggers.some((t) => t.startsWith("drift:hash-mismatch"))).toBe(true);

		const trigger = due.triggers[0] as string;
		const manifestResult = await runReconciliation(dir, root, trigger, {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		expect(manifestResult.generation).toBe(2);
		expect(manifestResult.escalatedToFullBuild).toBe(true);
		expect(manifestResult.escalationReason).toContain(`reconciliation:${trigger}`);
		const pointerAfter = readGenerationPointer(dir);
		expect(pointerAfter?.currentGeneration).toBe(2);
		expect(pointerAfter?.headSha).toBe(pointerBefore.headSha);
		// The reconciled bundle is healthy again.
		expect(verifyBundle(dir).ok).toBe(true);
	});

	test("quarantine drill: seeded wrong row -> drift flags it -> quarantine reverts the pointer and writes the record", async () => {
		const { dir, base } = await fixtureChain();
		const db = new Database(bundlePath(dir, 1));
		db.query(
			"UPDATE chunks SET text = 'wrong row' WHERE chunk_id = (SELECT chunk_id FROM chunks LIMIT 1)",
		).run();
		db.close();
		const drift = await checkGenerationDrift(dir, { now: () => NOW });
		expect(drift.ok).toBe(false);

		const record = quarantineGeneration(dir, 1, "drill: seeded wrong row", NOW);
		expect(record.revertedToGeneration).toBe(0);
		expect(record.previousCurrentGeneration).toBe(1);
		const pointer = readGenerationPointer(dir);
		expect(pointer?.currentGeneration).toBe(0);
		expect(pointer?.headSha).toBe(base);
		expect(pointer?.generations.find((e) => e.generation === 1)?.status).toBe("quarantined");
		expect(existsSync(join(dir, "generations", "quarantine-gen-1.json"))).toBe(true);
		expect(readQuarantineRecords(dir).map((r) => r.generation)).toEqual([1]);
		// The reverted-to generation is intact and usable.
		expect(verifyBundle(dir).ok).toBe(true);
	});

	test("status view renders the chain, lag, drift, and quarantine state", async () => {
		const { root, dir, head } = await fixtureChain();
		await checkGenerationDrift(dir, { now: () => NOW });
		quarantineGeneration(dir, 1, "view fixture", NOW);
		const built = buildStatusView(dir, { repoRoot: root, repoHead: head, now: NOW });
		if (built === null) throw new Error("expected a status view");
		expect(built.view.currentGeneration).toBe(0);
		expect(built.view.lagCommits).toBe(1);
		expect(built.view.quarantinedGenerations).toEqual([1]);
		expect(built.view.lastDrift?.ok).toBe(true);
		expect(built.markdown).toContain("# KB generations");
		expect(built.markdown).toContain("Quarantined generations: 1");
		const unknown = buildStatusView(dir, {});
		expect(unknown?.view.lagCommits).toBeNull();
		expect(unknown?.markdown).toContain("Lag: unknown");
	});

	test("gen verify and gen status-view run through runKbCli", async () => {
		const { root, dir, head } = await fixtureChain();
		const fullDir = mkdtempSync(join(tmpdir(), "kb-drift-full-"));
		await bootstrapGenerations(fullDir, root, { embed: fakeEmbed(), now: () => NOW });
		const fullPath = bundlePath(fullDir, 0);
		const run: Run = () => ({ exitCode: 1, stdout: "", stderr: "unused" });
		let out = "";
		let errOut = "";
		const deps = {
			run,
			stdout: (text: string) => {
				out += text;
			},
			stderr: (text: string) => {
				errOut += text;
			},
			embedClient: fakeEmbed(),
			env: {},
			now: () => NOW,
		};
		expect(
			await runKbCli(["gen", "verify", "--dir", dir, "--against", fullPath, "--json"], deps),
		).toBe(0);
		expect(JSON.parse(out).verdict).toBe("EQUIVALENT");
		expect(errOut).toContain("warning");
		out = "";
		expect(await runKbCli(["gen", "status-view", "--dir", dir, "--repo-head", head], deps)).toBe(0);
		expect(out).toContain("# KB generations");
	});

	test("pointer traversal, pruned and quarantined entries are never treated as live", async () => {
		const { dir } = await fixtureChain();
		const pointerPath = join(dir, "generations.json");
		const tamper = (mutate: (pointer: Record<string, unknown>) => void): void => {
			const pointer = JSON.parse(readFileSync(pointerPath, "utf8")) as Record<string, unknown>;
			mutate(pointer);
			writeFileSync(pointerPath, JSON.stringify(pointer));
		};
		tamper((pointer) => {
			const gens = pointer.generations as Record<string, unknown>[];
			(gens.find((g) => g.generation === 1) as Record<string, unknown>).bundleFile = "../gen-0.db";
		});
		// F-74: canonical names are structural - a traversal bundleFile
		// makes the whole pointer corrupt, never a live read.
		// F-104: verifyBundle never throws on a corrupt pointer - ok:false report.
		expect(verifyBundle(dir).ok).toBe(false);
		const corruptDrift = await checkGenerationDrift(dir, { now: () => NOW });
		expect(corruptDrift.ok).toBe(false);
		expect(corruptDrift.signals.length).toBeGreaterThan(0);
		expect(currentBundlePath(dir)).toBeNull();
		// Corrupt pointer throws (never null-as-empty); CLI reports exit 1 below.
		expect(() => buildStatusView(dir, {})).toThrow(/corrupt generations pointer/);
		expect(() => readGenerationManifest(dir, 1)).toThrow();
		tamper((pointer) => {
			const gens = pointer.generations as Record<string, unknown>[];
			const gen1 = gens.find((g) => g.generation === 1) as Record<string, unknown>;
			gen1.bundleFile = "gen-1.db";
			gen1.manifestFile = "../../escape.json";
		});
		expect(() => readGenerationManifest(dir, 1)).toThrow();
		tamper((pointer) => {
			const gens = pointer.generations as Record<string, unknown>[];
			const gen1 = gens.find((g) => g.generation === 1) as Record<string, unknown>;
			gen1.manifestFile = "gen-1.manifest.json";
			gen1.pruned = true;
		});
		expect(verifyBundle(dir).ok).toBe(false);
		expect(currentBundlePath(dir)).toBeNull();
		// F-78: a pruned current entry signals not-live, not missing-bundle.
		const report = await checkGenerationDrift(dir, { now: () => NOW });
		expect(report.signals.some((s) => s.kind === "not-live")).toBe(true);
	});

	test("F-72: reconciliation recovers when the current bundle is unreadable garbage", async () => {
		const { root, dir } = await fixtureChain();
		writeFileSync(
			bundlePath(dir, 1),
			"not a sqlite database at all, just garbage bytes\n".repeat(64),
		);
		const manifest = await runReconciliation(dir, root, "corrupt-bundle", {
			embed: fakeEmbed(),
			now: () => NOW,
		});
		expect(manifest.generation).toBe(2);
		expect(manifest.escalatedToFullBuild).toBe(true);
		expect(manifest.escalationReason).toContain("reconciliation:corrupt-bundle");
		expect(verifyBundle(dir).ok).toBe(true);
	});

	test("an apply after a quarantine chains from the reverted head and never reuses the quarantined number", async () => {
		const { root, dir, base, head } = await fixtureChain();
		quarantineGeneration(dir, 1, "bad generation", NOW);
		const manifest = await applyGeneration(
			dir,
			{ repoRoot: root, baseSha: base, headSha: head },
			{ embed: fakeEmbed(), now: () => NOW },
		);
		expect(manifest.generation).toBe(2);
		expect(manifest.parentGeneration).toBe(0);
		const pointer = readGenerationPointer(dir);
		expect(pointer?.currentGeneration).toBe(2);
		expect(pointer?.generations.find((e) => e.generation === 1)?.status).toBe("quarantined");
		expect(verifyBundle(dir).ok).toBe(true);
	});

	test("a pointer that skips a live newer generation is still corrupt", async () => {
		const { dir, base } = await fixtureChain();
		const path = join(dir, "generations.json");
		const pointer = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		writeFileSync(path, JSON.stringify({ ...pointer, currentGeneration: 0, headSha: base }));
		expect(() => readGenerationPointer(dir)).toThrow(/newest live entry/);
	});

	test("an ordinary apply refuses the corrupt bundle that a reconciliation may replace", async () => {
		const { root, dir, head } = await fixtureChain();
		writeFileSync(bundlePath(dir, 1), "garbage\n".repeat(64));
		writeFiles(root, { "src/app.ts": APP_V1 });
		const next = commitAll(root, "third");
		await expect(
			applyGeneration(
				dir,
				{ repoRoot: root, baseSha: head, headSha: next, oversizeFraction: 0 },
				{ embed: fakeEmbed(), now: () => NOW },
			),
		).rejects.toThrow(/refusing to chain/);
		expect(readGenerationPointer(dir)?.currentGeneration).toBe(1);
	});

	test("quarantine record write failure leaves the pointer untouched", async () => {
		const { dir } = await fixtureChain();
		mkdirSync(join(dir, "generations", "quarantine-gen-1.json"));
		expect(() => quarantineGeneration(dir, 1, "record must fail", NOW)).toThrow();
		const pointer = readGenerationPointer(dir);
		expect(pointer?.currentGeneration).toBe(1);
		expect(pointer?.generations.find((e) => e.generation === 1)?.status).toBeUndefined();
	});

	test("F-97: a symlinked -wal sidecar fails bundle verification", async () => {
		const { dir } = await fixtureChain();
		symlinkSync(join(dir, "generations", "gen-0.db"), `${bundlePath(dir, 1)}-wal`);
		const verification = verifyBundle(dir);
		expect(verification.ok).toBe(false);
		expect(verification.detail).toContain("sidecar");
		rmSync(`${bundlePath(dir, 1)}-wal`);
		expect(verifyBundle(dir).ok).toBe(true);
	});

	test("missing manifest still surfaces the bundle hash signal in the same check", async () => {
		const { dir } = await fixtureChain();
		const path = bundlePath(dir, 1);
		const bytes = readFileSync(path);
		bytes[100] = (bytes[100] ?? 0) ^ 0xff;
		writeFileSync(path, bytes);
		rmSync(join(dir, "generations", "gen-1.manifest.json"));
		const report = await checkGenerationDrift(dir, { now: () => NOW });
		expect(report.ok).toBe(false);
		expect(report.signals.some((s) => s.kind === "missing-manifest")).toBe(true);
		expect(report.signals.some((s) => s.kind === "hash-mismatch")).toBe(true);
		expect(report.bundle.detail).toContain("sha256");
	});

	test("gen status-view --out with missing parent returns 1 instead of throwing", async () => {
		const { dir } = await fixtureChain();
		const run: Run = () => ({ exitCode: 1, stdout: "", stderr: "unused" });
		const code = await runKbCli(
			["gen", "status-view", "--dir", dir, "--out", join(dir, "no-such-dir", "out.md")],
			{ run, stdout: () => undefined, stderr: () => undefined, env: {}, now: () => NOW },
		);
		expect(code).toBe(1);
	});

	test("escalated full build refuses a tree not at headSha", async () => {
		const { root, dir, base } = await fixtureChain();
		git(root, "checkout", "-q", base);
		await expect(
			runReconciliation(dir, root, "wrong-tree", { embed: fakeEmbed(), now: () => NOW }),
		).rejects.toThrow(/not headSha/);
	});

	test("status markdown escapes crafted metadata and --out refuses a planted symlink", async () => {
		const { dir } = await fixtureChain();
		const manifestPath = join(dir, "generations", "gen-1.manifest.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		manifest.escalatedToFullBuild = true;
		manifest.escalationReason = "reconciliation:x\n# injected heading";
		writeFileSync(manifestPath, JSON.stringify(manifest));
		const built = buildStatusView(dir, {});
		expect(built?.markdown).not.toContain("\n# injected heading");
		const target = join(dir, "link-target.md");
		const link = join(dir, "status-link.md");
		symlinkSync(target, link);
		const run: Run = () => ({ exitCode: 1, stdout: "", stderr: "unused" });
		const code = await runKbCli(["gen", "status-view", "--dir", dir, "--out", link], {
			run,
			stdout: () => undefined,
			stderr: () => undefined,
			env: {},
			now: () => NOW,
		});
		expect(code).toBe(1);
		expect(existsSync(target)).toBe(false);
	});

	test("planted symlink bundle, malformed manifest/drift-state, and HTML/link injection are refused or escaped", async () => {
		const { dir } = await fixtureChain();
		const victim = join(dir, "victim.txt");
		writeFileSync(victim, "low entropy victim");
		rmSync(bundlePath(dir, 1));
		symlinkSync(victim, bundlePath(dir, 1));
		const verification = verifyBundle(dir);
		expect(verification.ok).toBe(false);
		expect(verification.actualSha256).toBeNull();
		rmSync(bundlePath(dir, 1));
		symlinkSync(join(dir, "generations", "gen-0.db"), bundlePath(dir, 1));
		expect(verifyBundle(dir).actualSha256).toBeNull();
	});

	test("malformed manifest and drift-state are unreadable; crafted markdown is escaped", async () => {
		const { dir } = await fixtureChain();
		const manifestPath = join(dir, "generations", "gen-1.manifest.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		manifest.createdAt = 123;
		manifest.escalationReason = { reason: "object" };
		writeFileSync(manifestPath, JSON.stringify(manifest));
		expect(readGenerationManifest(dir, 1)).toBeNull();
		expect(buildStatusView(dir, {})).not.toBeNull();
		const good = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		good.createdAt = "2026-01-01T00:00:00.000Z";
		good.escalatedToFullBuild = true;
		good.escalationReason = "reconciliation:[click](https://evil.example) <script>&";
		writeFileSync(manifestPath, JSON.stringify(good));
		if (good.escalationReason !== null) {
			const built = buildStatusView(dir, {});
			expect(built?.markdown).toContain("\\[click\\]");
			expect(built?.markdown).toContain("&lt;script&gt;");
			expect(built?.markdown).toContain("&amp;");
			expect(built?.markdown).not.toContain("[click](https://evil.example)");
			expect(built?.markdown).not.toContain("<script>");
		}
		writeFileSync(
			join(dir, "generations", "drift-state.json"),
			JSON.stringify({ at: "2026-01-01T00:00:00.000Z", generation: 1, ok: false, signals: "nope" }),
		);
		expect(buildStatusView(dir, {})).not.toBeNull();
	});

	test("gen verify returns exit 1 (never throws) for corrupt pointer and missing --against", async () => {
		const { dir } = await fixtureChain();
		const run: Run = () => ({ exitCode: 1, stdout: "", stderr: "unused" });
		const deps = {
			run,
			stdout: () => undefined,
			stderr: () => undefined,
			embedClient: fakeEmbed(),
			env: {},
			now: () => NOW,
		};
		expect(
			await runKbCli(["gen", "verify", "--dir", dir, "--against", join(dir, "missing.db")], deps),
		).toBe(1);
		writeFileSync(join(dir, "generations.json"), "not json");
		expect(
			await runKbCli(["gen", "verify", "--dir", dir, "--against", bundlePath(dir, 0)], deps),
		).toBe(1);
		// Corrupt pointer: status-view exits 1 and honours neither --json nor --out.
		const outPath = join(dir, "status-out.md");
		expect(
			await runKbCli(["gen", "status-view", "--dir", dir, "--json", "--out", outPath], deps),
		).toBe(1);
		expect(existsSync(outPath)).toBe(false);
	});

	test("symlinked grandparent does not refuse writes; symlinked parent still does", async () => {
		const base = mkdtempSync(join(tmpdir(), "kb-symlink-grandparent-"));
		const realParent = join(base, "kb", "generations");
		mkdirSync(realParent, { recursive: true });
		const linkBase = join(base, "link");
		symlinkSync(base, linkBase, "dir");
		expect(() =>
			assertSafeWriteParentDir(join(linkBase, "kb", "generations", "generations.json")),
		).not.toThrow();
		const linkParent = join(base, "link-parent");
		symlinkSync(realParent, linkParent, "dir");
		expect(() => assertSafeWriteParentDir(join(linkParent, "generations.json"))).toThrow(/symlink/);
	});
});
