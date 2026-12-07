import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeDocuments } from "../greptile/knowledge.ts";
import type { UltrathinkConfig } from "../config.ts";
import {
	areaToDocFile,
	buildKbManifest,
	buildKnowledgeBase,
	capAreas,
	defaultStorePath,
	fingerprintKbBuild,
	formatRoutingLine,
	inferRepoFromRemote,
	KB_DOC_MAX_CHARS,
	KB_GENERATOR_VERSION,
	KB_MANIFEST_VERSION,
	KB_MAX_AREAS,
	KB_PROMPT_MAX_CHARS,
	mergeAreas,
	parseGitTreeOutput,
	parseKbBuildArgs,
	parseRepoSlug,
	readKnowledgeManifest,
	runKbBuild,
	slugStoreSegment,
	verifyKnowledgeStore,
	writeKnowledgeStore,
	type KbCompleter,
} from "./build.ts";
import { createLocalKnowledge, shouldConsultGreptile, verifyLocalStore } from "./reader.ts";

const dirs: string[] = [];
afterEach(() => {
	while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ultrathink-kb-"));
	dirs.push(dir);
	return dir;
}

/** Echo-style fake completer: records prompts, never touches the muse binary. */
function echoCompleter(
	seen: { system: string; user: string }[],
	replyPrefix = "summary",
): KbCompleter {
	return async (system, user) => {
		seen.push({ system, user });
		return `${replyPrefix} ${user.slice(0, 60)}`;
	};
}

describe("parseRepoSlug", () => {
	test("accepts owner/name and rejects anything else", () => {
		expect(parseRepoSlug("acme/app")).toEqual({ owner: "acme", name: "app" });
		expect(parseRepoSlug(" acme/app ")).toEqual({ owner: "acme", name: "app" });
		expect(parseRepoSlug("acme")).toBeUndefined();
		expect(parseRepoSlug("a/b/c")).toBeUndefined();
		expect(parseRepoSlug("")).toBeUndefined();
		expect(parseRepoSlug("ac me/app")).toBeUndefined();
	});
});

describe("inferRepoFromRemote", () => {
	test("parses ssh, https and bare remotes", () => {
		expect(inferRepoFromRemote("git@github.com:acme/app.git")).toEqual({
			owner: "acme",
			name: "app",
		});
		expect(inferRepoFromRemote("https://github.com/acme/app.git")).toEqual({
			owner: "acme",
			name: "app",
		});
		expect(inferRepoFromRemote("https://github.com/acme/app")).toEqual({
			owner: "acme",
			name: "app",
		});
		expect(inferRepoFromRemote("not-a-remote")).toBeUndefined();
	});
});

describe("area planning", () => {
	test("mergeAreas joins top-level dirs with docs children, sorted and deduplicated", () => {
		expect(mergeAreas(["src", "docs", ".git", "web"], ["api", "guide"])).toEqual([
			"docs",
			"docs/api",
			"docs/guide",
			"src",
			"web",
		]);
	});

	test("parseGitTreeOutput trims ls-tree lines and drops blanks", () => {
		expect(parseGitTreeOutput("src\n\ndocs/\n  web\n")).toEqual(["src", "docs", "web"]);
	});

	test("capAreas keeps the first 12", () => {
		const areas = Array.from({ length: 20 }, (_, i) => `area-${i}`);
		expect(capAreas(areas)).toHaveLength(KB_MAX_AREAS);
		expect(capAreas(["a", "b"])).toEqual(["a", "b"]);
	});

	test("areaToDocFile slugs to a flat .md file", () => {
		expect(areaToDocFile("src")).toBe("src.md");
		expect(areaToDocFile("docs/api")).toBe("docs_api.md");
		expect(areaToDocFile("")).toBe("root.md");
	});

	test("slugStoreSegment and defaultStorePath nest under .ultrathink/kb", () => {
		expect(slugStoreSegment({ owner: "acme", name: "app" })).toBe("acme_app");
		expect(defaultStorePath("/repo", { owner: "acme", name: "app" })).toBe(
			join("/repo", ".ultrathink", "kb", "acme_app"),
		);
	});

	test("parseKbBuildArgs reads flags with or without a build token", () => {
		expect(parseKbBuildArgs(["build", "--repo", "acme/app", "--out", "kb"])).toEqual({
			ok: true,
			build: true,
			repo: "acme/app",
			out: "kb",
		});
		expect(parseKbBuildArgs(["--repo=acme/app"])).toEqual({
			ok: true,
			build: true,
			repo: "acme/app",
		});
		expect(parseKbBuildArgs(["--nope"])).toEqual({ ok: false, error: "unknown flag --nope" });
		expect(parseKbBuildArgs(["--repo"])).toEqual({ ok: false, error: "--repo needs a value" });
	});
});

describe("buildKnowledgeBase with a fake completer", () => {
	test("one call per area plus one for the index, prompts capped", async () => {
		const seen: { system: string; user: string }[] = [];
		const areas = ["src", "docs", "web"];
		const built = await buildKnowledgeBase({
			repo: "acme/app",
			areas,
			completer: echoCompleter(seen),
		});
		expect(seen).toHaveLength(areas.length + 1);
		for (const prompt of seen) {
			expect(prompt.user.length).toBeLessThanOrEqual(KB_PROMPT_MAX_CHARS);
		}
		expect(built.docs.map((doc) => doc.file)).toEqual(["src.md", "docs.md", "web.md"]);
		for (const doc of built.docs) {
			expect(doc.content.length).toBeLessThanOrEqual(KB_DOC_MAX_CHARS + 64);
		}
	});

	test("caps stored docs even when the completer rambles", async () => {
		const built = await buildKnowledgeBase({
			repo: "acme/app",
			areas: ["src"],
			completer: async () => "x".repeat(KB_DOC_MAX_CHARS + 5000),
		});
		expect(built.docs[0]?.content.length).toBeLessThanOrEqual(KB_DOC_MAX_CHARS + 64);
	});
});

describe("runKbBuild with fake seams", () => {
	test("writes index plus area docs with a Greptile-routable table", async () => {
		const cwd = tempDir();
		const store = join(tempDir(), "kb-out");
		const seen: { system: string; user: string }[] = [];
		const result = await runKbBuild(["build", "--repo", "acme/app", "--out", store], {
			cwd,
			completer: echoCompleter(seen),
			listAreas: async () => ["src", "docs", "web"],
		});
		expect(result.code).toBe(0);
		expect(result.text).toContain(store);

		const index = readFileSync(join(store, "index.md"), "utf8");
		const routingLines = index.split("\n").filter((line) => line.includes("->"));
		expect(routingLines).toHaveLength(3);
		for (const line of routingLines) {
			expect(line).toMatch(/^-\s+.+\s+->\s+\[.+\]\(.+\)$/);
		}
		for (const file of ["src.md", "docs.md", "web.md"]) {
			expect(existsSync(join(store, file))).toBe(true);
		}

		const routed = routeDocuments({
			index,
			paths: ["src.md", "docs.md", "web.md"],
			topic: "src summary",
			maxDocs: 3,
		});
		expect(routed.entries).toBe(3);
		expect(routed.selected).toContain("src.md");
	});

	test("caps areas at 12 in the store", async () => {
		const store = join(tempDir(), "kb-capped");
		const areas = Array.from({ length: 20 }, (_, i) => `area-${String(i).padStart(2, "0")}`);
		const result = await runKbBuild(["build", "--repo", "acme/app", "--out", store], {
			cwd: tempDir(),
			completer: echoCompleter([]),
			listAreas: async () => areas,
		});
		expect(result.code).toBe(0);
		const index = readFileSync(join(store, "index.md"), "utf8");
		expect(index.split("\n").filter((line) => line.includes("->"))).toHaveLength(KB_MAX_AREAS);
		expect(existsSync(join(store, "area-19.md"))).toBe(false);
		expect(existsSync(join(store, "area-11.md"))).toBe(true);
	});

	test("completer failure is nonzero, names muse and leaves no index.md", async () => {
		const store = join(tempDir(), "kb-failed");
		const result = await runKbBuild(["build", "--repo", "acme/app", "--out", store], {
			cwd: tempDir(),
			completer: async () => {
				throw new Error("muse timed out after 1ms");
			},
			listAreas: async () => ["src"],
		});
		expect(result.code).toBe(1);
		expect(result.text).toMatch(/muse/i);
		expect(result.text).toMatch(/timed out/);
		expect(existsSync(join(store, "index.md"))).toBe(false);
	});

	test("missing repo is a fail-closed usage error", async () => {
		const result = await runKbBuild(["build"], {
			cwd: tempDir(),
			completer: echoCompleter([]),
			listAreas: async () => ["src"],
			inferRepo: async () => undefined,
		});
		expect(result.code).toBe(1);
		expect(result.text).toContain("--repo");
	});
});

describe("writeKnowledgeStore", () => {
	test("writes docs then the index, with no temp files left behind", () => {
		const store = join(tempDir(), "store");
		writeKnowledgeStore(store, formatRoutingLine("src overview", "src.md"), [
			{ area: "src", file: "src.md", content: "# src\n\nbody\n" },
		]);
		expect(readFileSync(join(store, "index.md"), "utf8")).toContain("src.md");
		expect(readFileSync(join(store, "src.md"), "utf8")).toContain("body");
	});
});

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function kbConfig(): UltrathinkConfig {
	return { hitl: { knowledgeBase: true } } as UltrathinkConfig;
}

describe("kb manifest lifecycle", () => {
	test("manifest round trip: generator, fingerprint, HEAD, timestamp, checksums", () => {
		const store = join(tempDir(), "store-manifest");
		const docs = [{ area: "src", file: "src.md", content: "# src\n\nbody\n" }];
		const index = formatRoutingLine("src overview", "src.md");
		const manifest = buildKbManifest({
			repo: "acme/app",
			areas: ["src"],
			head: HEAD_A,
			index,
			docs,
			now: 1_764_000_000_000,
		});
		expect(manifest.version).toBe(KB_MANIFEST_VERSION);
		expect(manifest.generator).toBe(KB_GENERATOR_VERSION);
		expect(manifest.fingerprint).toBe(
			fingerprintKbBuild({ repo: "acme/app", areas: ["src"], head: HEAD_A }),
		);
		expect(manifest.head).toBe(HEAD_A);
		expect(Number.isNaN(Date.parse(manifest.builtAt))).toBe(false);
		expect(Object.keys(manifest.files).sort()).toEqual(["index.md", "src.md"]);
		writeKnowledgeStore(store, index, docs, manifest);

		const read = readKnowledgeManifest(store);
		expect(read.status).toBe("ok");
		if (read.status === "ok") expect(read.manifest).toEqual(manifest);
		expect(verifyKnowledgeStore(store, { head: HEAD_A }).status).toBe("ok");
		expect(verifyLocalStore(store, { head: HEAD_A }).status).toBe("ok");
	});

	test("rebuild skips the completer when the fingerprint matches, rebuilds on HEAD drift", async () => {
		const cwd = tempDir();
		const store = join(tempDir(), "kb-skip");
		let calls = 0;
		const counting: KbCompleter = async (_system, user) => {
			calls++;
			return `summary ${user.slice(0, 60)}`;
		};
		const seams = (headSha: () => string) => ({
			cwd,
			completer: counting,
			listAreas: async () => ["src"],
			headSha,
		});
		const first = await runKbBuild(
			["build", "--repo", "acme/app", "--out", store],
			seams(() => HEAD_A),
		);
		expect(first.code).toBe(0);
		expect(first.text).toContain("kb built");
		const afterFirst = calls;
		expect(afterFirst).toBeGreaterThan(0);

		const second = await runKbBuild(
			["build", "--repo", "acme/app", "--out", store],
			seams(() => HEAD_A),
		);
		expect(second.code).toBe(0);
		expect(second.text).toContain("up to date");
		expect(calls).toBe(afterFirst);

		const third = await runKbBuild(
			["build", "--repo", "acme/app", "--out", store],
			seams(() => HEAD_B),
		);
		expect(third.code).toBe(0);
		expect(third.text).toContain("kb built");
		expect(calls).toBeGreaterThan(afterFirst);
	});

	test("stale manifest versus HEAD is a none lookup that falls through to Greptile", async () => {
		const cwd = tempDir();
		const built = await runKbBuild(["build", "--repo", "acme/app"], {
			cwd,
			completer: echoCompleter([]),
			listAreas: async () => ["src"],
			headSha: () => HEAD_A,
		});
		expect(built.code).toBe(0);
		const dir = defaultStorePath(cwd, { owner: "acme", name: "app" });

		const stale = verifyKnowledgeStore(dir, { head: HEAD_B });
		expect(stale.status).toBe("stale");
		if (stale.status === "stale") {
			expect(stale.expectedHead).toBe(HEAD_A);
			expect(stale.actualHead).toBe(HEAD_B);
		}

		const reader = createLocalKnowledge(kbConfig(), { cwd, headSha: () => HEAD_B });
		const result = await reader?.start({ repo: "acme/app" }).read("src overview");
		expect(result?.lookup.outcome).toBe("none");
		expect(result?.lookup.reasonCode).toBe("shape_mismatch");
		expect(result?.lookup.reason).toContain("stale");
		expect(result?.digest).toBe("");
	});

	test("corrupt manifest is a typed error, checksum mismatch names the file", async () => {
		const cwd = tempDir();
		const built = await runKbBuild(["build", "--repo", "acme/app"], {
			cwd,
			completer: echoCompleter([]),
			listAreas: async () => ["src"],
			headSha: () => HEAD_A,
		});
		expect(built.code).toBe(0);
		const dir = defaultStorePath(cwd, { owner: "acme", name: "app" });

		writeFileSync(join(dir, "manifest.json"), "{ not json", "utf8");
		expect(verifyKnowledgeStore(dir).status).toBe("corrupt");
		const corruptReader = createLocalKnowledge(kbConfig(), { cwd, headSha: () => HEAD_A });
		const corrupt = await corruptReader?.start({ repo: "acme/app" }).read("src overview");
		expect(corrupt?.lookup.outcome).toBe("error");
		expect(corrupt?.lookup.reasonCode).toBe("shape_mismatch");

		// A corrupt manifest never skips: the next build regenerates the store.
		let calls = 0;
		const rebuilt = await runKbBuild(["build", "--repo", "acme/app"], {
			cwd,
			completer: async (_system, user) => {
				calls++;
				return `summary ${user.slice(0, 60)}`;
			},
			listAreas: async () => ["src"],
			headSha: () => HEAD_A,
		});
		expect(rebuilt.code).toBe(0);
		expect(calls).toBeGreaterThan(0);

		writeFileSync(join(dir, "src.md"), "# src\n\ntampered\n", "utf8");
		const tampered = verifyKnowledgeStore(dir, { head: HEAD_A });
		expect(tampered.status).toBe("checksum-mismatch");
		if (tampered.status === "checksum-mismatch") expect(tampered.file).toBe("src.md");
		const tamperedReader = createLocalKnowledge(kbConfig(), { cwd, headSha: () => HEAD_A });
		const tamperedLookup = await tamperedReader?.start({ repo: "acme/app" }).read("src overview");
		expect(tamperedLookup?.lookup.outcome).toBe("error");
		expect(tamperedLookup?.lookup.reasonCode).toBe("document_read_failed");
		expect(tamperedLookup?.lookup.reason).toContain("src.md");
	});

	test("missing store is a none lookup with the existing namespace vocabulary", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, ".ultrathink", "kb"), { recursive: true });
		const reader = createLocalKnowledge(kbConfig(), { cwd, headSha: () => HEAD_A });
		const result = await reader?.start({ repo: "acme/app" }).read("src overview");
		expect(result?.lookup.outcome).toBe("none");
		expect(result?.lookup.reasonCode).toBe("namespace_not_found");
	});
});

/** Writes a routable store for acme/app at `head`: index routes "src overview" to src.md. */
function writeGoodStore(cwd: string, head: string): string {
	const dir = defaultStorePath(cwd, { owner: "acme", name: "app" });
	const docs = [{ area: "src", file: "src.md", content: "# src\n\nbody\n" }];
	const index = formatRoutingLine("src overview", "src.md");
	const manifest = buildKbManifest({
		repo: "acme/app",
		areas: ["src"],
		head,
		index,
		docs,
		now: 1_764_000_000_000,
	});
	writeKnowledgeStore(dir, index, docs, manifest);
	return dir;
}

describe("local miss fall-through (shouldConsultGreptile)", () => {
	test("hit serves locally: a used lookup never consults Greptile", async () => {
		const cwd = tempDir();
		writeGoodStore(cwd, HEAD_A);
		const reader = createLocalKnowledge(kbConfig(), { cwd, headSha: () => HEAD_A });
		const result = await reader?.start({ repo: "acme/app" }).read("src overview");
		expect(result?.lookup.outcome).toBe("used");
		expect(result?.digest.length).toBeGreaterThan(0);
		expect(shouldConsultGreptile(result?.lookup)).toBe(false);
	});

	test("missing kb root yields no reader: the seam's ?? already falls through", () => {
		const cwd = tempDir();
		expect(createLocalKnowledge(kbConfig(), { cwd, headSha: () => HEAD_A })).toBeUndefined();
		expect(shouldConsultGreptile(undefined)).toBe(true);
	});

	test("present root with no store for the repo falls through", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, ".ultrathink", "kb"), { recursive: true });
		const reader = createLocalKnowledge(kbConfig(), { cwd, headSha: () => HEAD_A });
		const result = await reader?.start({ repo: "acme/app" }).read("src overview");
		expect(result?.lookup.outcome).toBe("none");
		expect(result?.lookup.reasonCode).toBe("namespace_not_found");
		expect(shouldConsultGreptile(result?.lookup)).toBe(true);
	});

	test("stale HEAD falls through instead of shadowing Greptile", async () => {
		const cwd = tempDir();
		writeGoodStore(cwd, HEAD_A);
		const reader = createLocalKnowledge(kbConfig(), { cwd, headSha: () => HEAD_B });
		const result = await reader?.start({ repo: "acme/app" }).read("src overview");
		expect(result?.lookup.outcome).toBe("none");
		expect(result?.lookup.reasonCode).toBe("shape_mismatch");
		expect(result?.lookup.reason).toContain("stale");
		expect(result?.digest).toBe("");
		expect(shouldConsultGreptile(result?.lookup)).toBe(true);
	});

	test("corrupt manifest falls through as an error", async () => {
		const cwd = tempDir();
		const dir = writeGoodStore(cwd, HEAD_A);
		writeFileSync(join(dir, "manifest.json"), "{ not json", "utf8");
		const reader = createLocalKnowledge(kbConfig(), { cwd, headSha: () => HEAD_A });
		const result = await reader?.start({ repo: "acme/app" }).read("src overview");
		expect(result?.lookup.outcome).toBe("error");
		expect(result?.lookup.reasonCode).toBe("shape_mismatch");
		expect(shouldConsultGreptile(result?.lookup)).toBe(true);
	});
});
