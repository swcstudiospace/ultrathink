// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../ship/types.ts";
import {
	computeIndexStatus,
	computeStatus,
	describeKbStatus,
	formatProvenance,
	INDEX_STALE_AFTER_MS,
	indexDbPath,
	kbRepoSubdir,
	KbFetchError,
	KbLockError,
	KbPathError,
	localDocPath,
	readIndexState,
	readRegistryState,
	readState,
	resolveKbDir,
	syncKb,
	syncAllKb,
	type KbFetch,
	type KbState,
} from "./lifecycle.ts";
import { routeDocuments } from "./local-knowledge.ts";
import {
	KNOWLEDGE_REASONS,
	KNOWLEDGE_STAGE_NAMES,
	type KnowledgeReason,
	type KnowledgeStageName,
} from "./knowledge-probe.ts";

const SHA = "abc1234deadbeef";
const BUILT_AT = new Date("2026-12-05T00:00:00.000Z");

/** Catalog in the real WikiCatalogResponse JSON shape (camelCase), one nested branch. */
function catalogBody(items?: unknown[]): string {
	return JSON.stringify({
		owner: "acme",
		repo: "widgets",
		defaultPath: "overview",
		items: items ?? [
			{ title: "Overview", path: "overview", order: 0, hasContent: true, children: [] },
			{
				title: "Guide",
				path: "guide",
				order: 1,
				hasContent: false,
				children: [
					{ title: "Setup", path: "guide/setup", order: 0, hasContent: true, children: [] },
				],
			},
		],
	});
}

const DOCS: Record<string, { title: string; content: string }> = {
	overview: { title: "Overview", content: "# Overview\n\nHello.\n" },
	"guide/setup": { title: "Setup", content: "# Setup\n\nInstall it.\n" },
};

interface FakeKbOptions {
	catalog?: string;
	failDocPath?: string;
	failRepo?: string;
	catalogStatus?: number;
}

function fakeFetch(opts: FakeKbOptions = {}): {
	fetch: KbFetch;
	urls: string[];
	headers: Record<string, string>[];
} {
	const urls: string[] = [];
	const headers: Record<string, string>[] = [];
	const fetchFn: KbFetch = async (url, init) => {
		urls.push(url);
		headers.push(init?.headers ?? {});
		if (opts.failRepo && url.includes(`/wiki/${opts.failRepo}/`))
			return { status: 500, text: async () => "internal error" };
		if (url.endsWith("/catalog"))
			return { status: opts.catalogStatus ?? 200, text: async () => opts.catalog ?? catalogBody() };
		const docMarker = "/doc/";
		const at = url.indexOf(docMarker);
		if (at >= 0) {
			const path = decodeURIComponent(url.slice(at + docMarker.length));
			if (path === opts.failDocPath) return { status: 500, text: async () => "internal error" };
			const doc = DOCS[path];
			if (!doc) return { status: 404, text: async () => "not found" };
			// WikiDocResponse JSON shape.
			return {
				status: 200,
				text: async () => JSON.stringify({ path, title: doc.title, content: doc.content }),
			};
		}
		return { status: 404, text: async () => "not found" };
	};
	return { fetch: fetchFn, urls, headers };
}

function sha256(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

/** Fetch seam over a mutable path-to-content map; optionally serves per-doc catalog hashes. */
function mutableFetch(
	docs: { [path: string]: string },
	opts: { hashes?: boolean; failPath?: string } = {},
): { fetch: KbFetch; urls: string[] } {
	const urls: string[] = [];
	const fetchFn: KbFetch = async (url) => {
		urls.push(url);
		if (url.endsWith("/catalog")) {
			const items = Object.entries(docs).map(([path, content], index) => ({
				title: path,
				path,
				order: index,
				hasContent: true,
				children: [],
				...(opts.hashes ? { hash: sha256(content) } : {}),
			}));
			return { status: 200, text: async () => JSON.stringify({ items }) };
		}
		const docMarker = "/doc/";
		const at = url.indexOf(docMarker);
		if (at >= 0) {
			const path = decodeURIComponent(url.slice(at + docMarker.length));
			if (path === opts.failPath) return { status: 500, text: async () => "internal error" };
			const content = docs[path];
			if (content === undefined) return { status: 404, text: async () => "not found" };
			return {
				status: 200,
				text: async () => JSON.stringify({ path, title: path, content }),
			};
		}
		return { status: 404, text: async () => "not found" };
	};
	return { fetch: fetchFn, urls };
}

function fakeRun(git: { branch?: string; headSha?: string; fail?: boolean } = {}): Run {
	return (argv) => {
		const joined = argv.join(" ");
		if (git.fail) return { exitCode: 1, stdout: "", stderr: "not a git repository" };
		if (joined === "git rev-parse --abbrev-ref HEAD")
			return { exitCode: 0, stdout: `${git.branch ?? "main"}\n`, stderr: "" };
		if (joined === "git rev-parse HEAD")
			return { exitCode: 0, stdout: `${git.headSha ?? SHA}\n`, stderr: "" };
		return { exitCode: 1, stdout: "", stderr: `unexpected: ${joined}` };
	};
}

function tmpKbDir(): string {
	return join(mkdtempSync(join(tmpdir(), "ultrathink-kb-lifecycle-")), "kb");
}

function snapshot(dir: string): Map<string, string> {
	const files = new Map<string, string>();
	const walk = (current: string, prefix: string): void => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(join(current, entry.name), rel);
			else files.set(rel, readFileSync(join(current, entry.name), "utf8"));
		}
	};
	if (existsSync(dir)) walk(dir, "");
	return files;
}

function syncDeps(dir: string, fetchFn: KbFetch, run: Run = fakeRun()) {
	return {
		fetch: fetchFn,
		run,
		dir,
		baseUrl: "http://localhost:5265/",
		repo: "acme/widgets",
		env: {} as Record<string, string | undefined>,
		now: () => BUILT_AT,
	};
}

describe("resolveKbDir", () => {
	test("flag beats env beats knowledgeDir beats the .ultrathink/kb default, all cwd-relative", () => {
		expect(
			resolveKbDir({ cwd: "/repo", env: { XDG_CONFIG_HOME: "/no-shared-kb-for-tests" } }),
		).toBe("/repo/.ultrathink/kb");
		expect(
			resolveKbDir({
				cwd: "/repo",
				env: { XDG_CONFIG_HOME: "/no-shared-kb-for-tests" },
				knowledgeDir: "from-config",
			}),
		).toBe("/repo/from-config");
		expect(resolveKbDir({ cwd: "/repo", env: {}, knowledgeDir: "/srv/kb" })).toBe("/srv/kb");
		expect(
			resolveKbDir({
				cwd: "/repo",
				env: { ULTRATHINK_KB_DIR: "from-env" },
				knowledgeDir: "from-config",
			}),
		).toBe("/repo/from-env");
		expect(
			resolveKbDir({
				cwd: "/repo",
				env: { ULTRATHINK_KB_DIR: "from-env" },
				knowledgeDir: "from-config",
				dir: "/abs/kb",
			}),
		).toBe("/abs/kb");
	});

	test("empty or whitespace values fall through to the next tier", () => {
		expect(
			resolveKbDir({ cwd: "/repo", env: { ULTRATHINK_KB_DIR: "  " }, knowledgeDir: "from-config" }),
		).toBe("/repo/from-config");
		expect(
			resolveKbDir({
				cwd: "/repo",
				env: { XDG_CONFIG_HOME: "/no-shared-kb-for-tests" },
				knowledgeDir: "",
			}),
		).toBe("/repo/.ultrathink/kb");
	});

	test("fallback: existing cwd-local KB beats shared, shared beats the default", () => {
		const root = mkdtempSync(join(tmpdir(), "ultrathink-resolve-"));
		const sharedHome = join(root, "config-home");
		const shared = join(sharedHome, "ultrathink", "kb");
		mkdirSync(shared, { recursive: true });
		const env = { XDG_CONFIG_HOME: sharedHome };
		expect(resolveKbDir({ cwd: root, env })).toBe(shared);
		const local = join(root, ".ultrathink", "kb");
		mkdirSync(local, { recursive: true });
		expect(resolveKbDir({ cwd: root, env })).toBe(local);
		expect(resolveKbDir({ cwd: root, env, dir: "/abs/kb" })).toBe("/abs/kb");
	});

	test("fallback: neither local nor shared exists -> cwd-local default", () => {
		const root = mkdtempSync(join(tmpdir(), "ultrathink-resolve-none-"));
		expect(resolveKbDir({ cwd: root, env: { XDG_CONFIG_HOME: join(root, "no-config") } })).toBe(
			join(root, ".ultrathink", "kb"),
		);
	});
});

describe("computeStatus", () => {
	const state: KbState = {
		repo: "acme/widgets",
		branch: "main",
		headSha: SHA,
		builtAt: BUILT_AT.toISOString(),
		source: "http://localhost:5265",
		docCount: 1,
	};

	test("missing, empty, stale and fresh are all distinct", () => {
		const git = { branch: "main", headSha: SHA };
		const missing = tmpKbDir();
		expect(computeStatus(missing, git)).toBe("missing");

		const empty = tmpKbDir();
		mkdirSync(empty, { recursive: true });
		writeFileSync(join(empty, "kb-state.json"), JSON.stringify(state));
		expect(computeStatus(empty, git)).toBe("empty");

		writeFileSync(join(empty, "overview.md"), "# Overview\n");
		expect(computeStatus(empty, git)).toBe("fresh");
		expect(computeStatus(empty, { branch: "main", headSha: "different" })).toBe("stale");
		expect(computeStatus(empty, null)).toBe("stale");
	});

	test("multi-repo registry: never missing; fresh on any entry match, stale otherwise, empty with no docs", () => {
		const git = { branch: "main", headSha: SHA };
		const dir = tmpKbDir();
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "kb-state.json"),
			JSON.stringify({
				docCount: 2,
				repos: [
					{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 1 },
					{ repo: "acme/gadgets", branch: "main", headSha: "othersha", docCount: 1 },
				],
			}),
		);
		expect(readRegistryState(dir)).toEqual({
			docCount: 2,
			repos: [
				{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 1 },
				{ repo: "acme/gadgets", branch: "main", headSha: "othersha", docCount: 1 },
			],
		});
		expect(readState(dir)?.repos).toHaveLength(2);
		expect(readState(dir)?.docCount).toBe(2);
		expect(computeStatus(dir, git)).toBe("empty");
		writeFileSync(join(dir, "overview.md"), "# Overview\n");
		expect(computeStatus(dir, git)).toBe("fresh");
		expect(computeStatus(dir, { branch: "main", headSha: "othersha" })).toBe("fresh");
		expect(computeStatus(dir, { branch: "main", headSha: "different" })).toBe("stale");
		expect(computeStatus(dir, null)).toBe("stale");
		const described = describeKbStatus(dir, git);
		const joined = described.lines.join("\n");
		expect(joined).toContain("status: fresh");
		expect(joined).toContain("repos: 2");
		expect(joined).toContain("docCount: 2");
		expect(described.repos).toHaveLength(2);
	});
});

describe("syncKb parent registry clear", () => {
	test("trimmed failed membership clears even when parent repos is shape-different (F-3)", async () => {
		const root = mkdtempSync(join(tmpdir(), "ultrathink-kb-parent-"));
		const parent = join(root, "kb");
		const dir = join(parent, "acme--widgets");
		mkdirSync(parent, { recursive: true });
		writeFileSync(
			join(parent, "kb-state.json"),
			JSON.stringify({ docCount: 0, repos: "shape-different", failed: [" acme/widgets "] }),
		);
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		const cleared = JSON.parse(readFileSync(join(parent, "kb-state.json"), "utf8")) as {
			failed?: unknown;
		};
		expect(cleared.failed).toBeUndefined();
	});

	test("a registry another writer holds is left alone", async () => {
		const parent = join(mkdtempSync(join(tmpdir(), "ultrathink-kb-parent-held-")), "kb");
		mkdirSync(parent, { recursive: true });
		const registry = JSON.stringify({ docCount: 0, repos: [], failed: ["acme/widgets"] });
		writeFileSync(join(parent, "kb-state.json"), registry);
		writeFileSync(join(parent, ".registry.lock"), "");
		await syncKb(syncDeps(join(parent, "acme--widgets"), fakeFetch().fetch));
		expect(readFileSync(join(parent, "kb-state.json"), "utf8")).toBe(registry);
	});

	test("a lock left by a dead process is cleared and the next sync gets through", async () => {
		const parent = join(mkdtempSync(join(tmpdir(), "ultrathink-kb-parent-stale-")), "kb");
		mkdirSync(parent, { recursive: true });
		writeFileSync(
			join(parent, "kb-state.json"),
			JSON.stringify({ docCount: 0, repos: [], failed: ["acme/widgets"] }),
		);
		writeFileSync(join(parent, ".registry.lock"), "");
		const old = new Date("2020-01-01T00:00:00.000Z");
		utimesSync(join(parent, ".registry.lock"), old, old);
		const dir = join(parent, "acme--widgets");
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		const cleared = JSON.parse(readFileSync(join(parent, "kb-state.json"), "utf8"));
		expect(cleared.failed).toBeUndefined();
	});

	test("a parent-registry write failure does not fail a completed sync (F-3)", async () => {
		const root = mkdtempSync(join(tmpdir(), "ultrathink-kb-parent-ro-"));
		const parent = join(root, "kb");
		const dir = join(parent, "acme--widgets");
		mkdirSync(parent, { recursive: true });
		writeFileSync(
			join(parent, "kb-state.json"),
			JSON.stringify({
				docCount: 1,
				repos: [{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 1 }],
				failed: ["acme/widgets"],
			}),
		);
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		// Re-list the failure, make the parent read-only, and sync again
		// (already-current path): the clear write fails and must be swallowed.
		writeFileSync(
			join(parent, "kb-state.json"),
			JSON.stringify({ docCount: 1, repos: [], failed: ["acme/widgets"] }),
		);
		chmodSync(parent, 0o555);
		try {
			const again = await syncKb(syncDeps(dir, fakeFetch().fetch));
			expect(again.alreadyCurrent).toBe(true);
		} finally {
			chmodSync(parent, 0o755);
		}
	});
});

describe("localDocPath", () => {
	test("enforces the .md suffix and rejects traversal", () => {
		expect(localDocPath("guide/setup")).toBe("guide/setup.md");
		expect(localDocPath("guide/setup.md")).toBe("guide/setup.md");
		expect(() => localDocPath("../evil.md")).toThrow(KbPathError);
		expect(() => localDocPath("/abs.md")).toThrow(KbPathError);
		expect(() => localDocPath("a//b.md")).toThrow(KbPathError);
	});
});

describe("syncKb", () => {
	test("happy path writes docs, index and state stamped with the git sha", async () => {
		const dir = tmpKbDir();
		const { fetch: fetchFn, urls } = fakeFetch();
		const result = await syncKb(syncDeps(dir, fetchFn));

		expect(result.alreadyCurrent).toBe(false);
		expect(result.docCount).toBe(2);
		expect(readFileSync(join(dir, "overview.md"), "utf8")).toBe("# Overview\n\nHello.\n");
		expect(readFileSync(join(dir, "guide", "setup.md"), "utf8")).toBe("# Setup\n\nInstall it.\n");
		const index = readFileSync(join(dir, "index.md"), "utf8");
		expect(index).toContain("- Overview -> [`overview.md`](overview.md)");
		expect(index).toContain("- Setup -> [`guide/setup.md`](guide/setup.md)");
		expect(readState(dir)).toEqual({
			repo: "acme/widgets",
			branch: "main",
			headSha: SHA,
			builtAt: BUILT_AT.toISOString(),
			source: "http://localhost:5265",
			docCount: 2,
			buildSha: SHA,
			embedModel: "",
			chunkCount: 2,
			docHashes: {
				"overview.md": sha256("# Overview\n\nHello.\n"),
				"guide/setup.md": sha256("# Setup\n\nInstall it.\n"),
			},
		});
		expect(urls[0]).toBe("http://localhost:5265/api/v1/wiki/acme/widgets/catalog");
		expect(urls).toContain("http://localhost:5265/api/v1/wiki/acme/widgets/doc/guide/setup");
		expect(existsSync(join(dir, ".sync.lock"))).toBe(false);
		expect(computeStatus(dir, { branch: "main", headSha: SHA })).toBe("fresh");
	});

	test("the generated index routes through the reader's routeDocuments (producer/consumer contract)", async () => {
		const dir = tmpKbDir();
		// One doc carries a blank title: its routing description must derive from the path.
		const { fetch: fetchFn } = fakeFetch({
			catalog: catalogBody([
				{ title: "", path: "overview", order: 0, hasContent: true, children: [] },
				{ title: "Setup", path: "guide/setup", order: 1, hasContent: true, children: [] },
			]),
		});
		const result = await syncKb(syncDeps(dir, fetchFn));
		const index = readFileSync(join(dir, "index.md"), "utf8");
		expect(index).toContain("- overview -> [`overview.md`](overview.md)");

		const bySetup = routeDocuments({ index, paths: result.docs, topic: "setup guide", maxDocs: 3 });
		expect(bySetup.entries).toBe(2);
		expect(bySetup.selected).toEqual(["guide/setup.md"]);
		const byOverview = routeDocuments({
			index,
			paths: result.docs,
			topic: "overview",
			maxDocs: 3,
		});
		expect(byOverview.selected).toEqual(["overview.md"]);
	});

	test("second sync at the same HEAD with same bytes is alreadyCurrent and rewrites nothing", async () => {
		const dir = tmpKbDir();
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		const past = new Date("2020-01-01T00:00:00.000Z");
		for (const file of ["overview.md", "kb-state.json"]) utimesSync(join(dir, file), past, past);

		const second = await syncKb({
			...syncDeps(dir, fakeFetch().fetch),
			now: () => new Date("2026-12-06T00:00:00.000Z"),
		});
		expect(second.alreadyCurrent).toBe(true);
		expect(second.docCount).toBe(2);
		expect(statSync(join(dir, "overview.md")).mtimeMs).toBe(past.getTime());
		expect(statSync(join(dir, "kb-state.json")).mtimeMs).toBe(past.getTime());
		expect(readState(dir)?.builtAt).toBe(BUILT_AT.toISOString());
	});

	test("a state without docHashes removes only the dropped docs its index.md linked", async () => {
		const dir = tmpKbDir();
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		const state = readState(dir);
		delete state?.docHashes;
		writeFileSync(join(dir, "kb-state.json"), JSON.stringify(state));
		writeFileSync(join(dir, "notes.md"), "hand written\n");

		const { fetch: fetchFn } = fakeFetch({
			catalog: catalogBody([
				{ title: "Overview", path: "overview", order: 0, hasContent: true, children: [] },
			]),
		});
		const result = await syncKb(syncDeps(dir, fetchFn));

		expect(result.removedDocs).toEqual(["guide/setup.md"]);
		expect(existsSync(join(dir, "notes.md"))).toBe(true);
	});

	test("a state without docHashes deletes nothing once index.md was edited by hand", async () => {
		const dir = tmpKbDir();
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		const state = readState(dir);
		delete state?.docHashes;
		writeFileSync(join(dir, "kb-state.json"), JSON.stringify(state));
		writeFileSync(join(dir, "notes.md"), "hand written\n");
		const index = readFileSync(join(dir, "index.md"), "utf8");
		writeFileSync(join(dir, "index.md"), `${index}- see [notes](notes.md)\n`);

		const { fetch: fetchFn } = fakeFetch({
			catalog: catalogBody([
				{ title: "Overview", path: "overview", order: 0, hasContent: true, children: [] },
			]),
		});
		const result = await syncKb(syncDeps(dir, fetchFn));

		expect(result.removedDocs).toEqual([]);
		expect(existsSync(join(dir, "notes.md"))).toBe(true);
	});

	test("an old-format index.md at the same HEAD self-heals instead of reporting alreadyCurrent", async () => {
		const dir = tmpKbDir();
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		// Simulate a tree written before the routing-format index existed.
		writeFileSync(
			join(dir, "index.md"),
			"# Knowledge Base - acme/widgets\n\n- [Overview](overview.md)\n- [Setup](guide/setup.md)\n",
		);

		const later = new Date("2026-12-06T00:00:00.000Z");
		const resynced = await syncKb({ ...syncDeps(dir, fakeFetch().fetch), now: () => later });
		expect(resynced.alreadyCurrent).toBe(false);
		const index = readFileSync(join(dir, "index.md"), "utf8");
		expect(index).toContain("- Overview -> [`overview.md`](overview.md)");
		expect(index).toContain("- Setup -> [`guide/setup.md`](guide/setup.md)");
		// The swap rewrites state with the new builtAt; doc bytes are unchanged.
		expect(readState(dir)?.builtAt).toBe(later.toISOString());
		expect(readFileSync(join(dir, "overview.md"), "utf8")).toBe("# Overview\n\nHello.\n");
	});

	test("a 500 mid-sync preserves the previous dir bytes and leaves no temp or lock", async () => {
		const dir = tmpKbDir();
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		const before = snapshot(dir);

		const failing = fakeFetch({ failDocPath: "guide/setup" });
		const promise = syncKb(syncDeps(dir, failing.fetch, fakeRun({ headSha: "newsha" })));
		await expect(promise).rejects.toBeInstanceOf(KbFetchError);
		await promise.catch((error: unknown) => {
			expect(error).toBeInstanceOf(KbFetchError);
			if (error instanceof KbFetchError) {
				expect(error.status).toBe(500);
				expect(error.url).toContain("/doc/guide/setup");
			}
		});
		expect(snapshot(dir)).toEqual(before);
		expect(readState(dir)?.headSha).toBe(SHA);
		expect(existsSync(join(dir, ".sync.lock"))).toBe(false);
		expect(readdirSync(join(dir, "..")).filter((name) => name.includes(".tmp-"))).toEqual([]);
	});

	test("non-2xx catalog and invalid JSON are KbFetchErrors naming status and url", async () => {
		const dir = tmpKbDir();
		await expect(
			syncKb(syncDeps(dir, fakeFetch({ catalogStatus: 503 }).fetch)),
		).rejects.toMatchObject({ status: 503 });
		await expect(syncKb(syncDeps(dir, fakeFetch({ catalog: "not json" }).fetch))).rejects.toThrow(
			"not valid JSON",
		);
		expect(existsSync(dir)).toBe(false);
	});

	test("a held lock rejects naming the holder and writes nothing", async () => {
		const dir = tmpKbDir();
		mkdirSync(join(dir, ".."), { recursive: true });
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, ".sync.lock"), "pid=9999 startedAt=2026-12-05T00:00:00.000Z\n");
		const promise = syncKb(syncDeps(dir, fakeFetch().fetch));
		await expect(promise).rejects.toBeInstanceOf(KbLockError);
		await promise.catch((error: unknown) => {
			if (error instanceof Error) expect(error.message).toContain("9999");
		});
		// Nothing added: the dir holds only the other holder's lock, left in place.
		expect(readdirSync(dir).sort()).toEqual([".sync.lock"]);
	});

	test("a traversal path in the catalog fails without touching the existing dir", async () => {
		const dir = tmpKbDir();
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		const before = snapshot(dir);
		const evil = fakeFetch({
			catalog: catalogBody([
				{ title: "Evil", path: "../evil.md", order: 0, hasContent: true, children: [] },
			]),
		});
		await expect(syncKb(syncDeps(dir, evil.fetch, fakeRun({ headSha: "newsha" })))).rejects.toThrow(
			KbPathError,
		);
		expect(snapshot(dir)).toEqual(before);
		expect(existsSync(join(dir, "..", "evil.md"))).toBe(false);
	});

	test("token env adds the Authorization header and never appears in error text", async () => {
		const dir = tmpKbDir();
		const token = "sekret-token-value";
		const seen: Record<string, string>[] = [];
		const fetchFn: KbFetch = async (_url, init) => {
			seen.push(init?.headers ?? {});
			return { status: 500, text: async () => `boom ${token}` };
		};
		const promise = syncKb({
			...syncDeps(dir, fetchFn),
			env: { ULTRATHINK_KB_TOKEN: token },
		});
		await expect(promise).rejects.toBeInstanceOf(KbFetchError);
		await promise.catch((error: unknown) => {
			if (error instanceof Error) expect(error.message).not.toContain(token);
		});
		expect(seen[0]?.authorization).toBe(`Bearer ${token}`);
	});

	test("git unavailable records an empty headSha and unknown branch, never an invented sha", async () => {
		const dir = tmpKbDir();
		const result = await syncKb(syncDeps(dir, fakeFetch().fetch, fakeRun({ fail: true })));
		expect(result.state.headSha).toBe("");
		expect(result.state.branch).toBe("unknown");
		expect(result.docCount).toBe(2);
	});

	test("incremental sync writes only the changed doc, deletes removed docs, leaves others untouched", async () => {
		const dir = tmpKbDir();
		const docs: { [path: string]: string } = {
			overview: "# Overview\n\nHello.\n",
			"guide/setup": "# Setup\n\nInstall it.\n",
			"guide/extra": "# Extra\n",
			"solo/only": "# Only\n",
		};
		await syncKb(syncDeps(dir, mutableFetch(docs).fetch));
		const past = new Date("2020-01-01T00:00:00.000Z");
		utimesSync(join(dir, "overview.md"), past, past);

		docs["guide/setup"] = "# Setup\n\nChanged.\n";
		delete docs["guide/extra"];
		delete docs["solo/only"];
		const result = await syncKb(syncDeps(dir, mutableFetch(docs).fetch));

		expect(result.alreadyCurrent).toBe(false);
		expect(result.changedDocs).toEqual(["guide/setup.md"]);
		expect(result.removedDocs).toEqual(["guide/extra.md", "solo/only.md"]);
		expect(readFileSync(join(dir, "guide", "setup.md"), "utf8")).toBe("# Setup\n\nChanged.\n");
		expect(readFileSync(join(dir, "overview.md"), "utf8")).toBe("# Overview\n\nHello.\n");
		expect(statSync(join(dir, "overview.md")).mtimeMs).toBe(past.getTime());
		expect(existsSync(join(dir, "guide", "extra.md"))).toBe(false);
		expect(existsSync(join(dir, "solo"))).toBe(false);
		expect(readState(dir)?.docCount).toBe(2);
		expect(readState(dir)?.docHashes?.["guide/setup.md"]).toBe(sha256("# Setup\n\nChanged.\n"));
		expect(readState(dir)?.docHashes?.["guide/extra.md"]).toBeUndefined();
	});

	test("catalog hashes skip doc content fetches for unchanged docs", async () => {
		const dir = tmpKbDir();
		const overviewContent = "# Overview\n\nHello.\n";
		const docs: { [path: string]: string } = {
			overview: overviewContent,
			"guide/setup": "# Setup\n\nInstall it.\n",
		};
		await syncKb(syncDeps(dir, mutableFetch(docs, { hashes: true }).fetch));
		expect(readState(dir)?.docHashes?.["overview.md"]).toBe(sha256(overviewContent));

		const second = mutableFetch(docs, { hashes: true });
		const result = await syncKb(syncDeps(dir, second.fetch));
		expect(second.urls.filter((url) => url.includes("/doc/"))).toEqual([]);
		expect(second.urls).toHaveLength(1);
		expect(result.alreadyCurrent).toBe(true);
		expect(result.changedDocs).toEqual([]);
		expect(result.removedDocs).toEqual([]);

		docs.overview = "# Overview\n\nChanged upstream.\n";
		const third = mutableFetch(docs, { hashes: true });
		const changed = await syncKb(syncDeps(dir, third.fetch));
		const docUrls = third.urls.filter((url) => url.includes("/doc/"));
		expect(docUrls).toHaveLength(1);
		expect(docUrls[0]).toContain("/doc/overview");
		expect(changed.changedDocs).toEqual(["overview.md"]);
	});

	test("a fetch failure mid-sync writes nothing on the incremental path", async () => {
		const dir = tmpKbDir();
		const docs: { [path: string]: string } = {
			overview: "# Overview\n\nHello.\n",
			"guide/setup": "# Setup\n\nInstall it.\n",
		};
		await syncKb(syncDeps(dir, mutableFetch(docs).fetch));
		const before = snapshot(dir);

		docs.overview = "# Overview\n\nChanged upstream.\n";
		await expect(
			syncKb(syncDeps(dir, mutableFetch(docs, { failPath: "overview" }).fetch)),
		).rejects.toBeInstanceOf(KbFetchError);
		expect(snapshot(dir)).toEqual(before);
	});
});

describe("index provenance (phase 184)", () => {
	test("state round-trips buildSha, embedModel and chunkCount", async () => {
		const dir = tmpKbDir();
		const result = await syncKb({
			...syncDeps(dir, fakeFetch().fetch),
			index: { buildSha: SHA, embedModel: "mini-1", chunkCount: 42 },
		});
		expect(result.state.buildSha).toBe(SHA);
		expect(result.state.embedModel).toBe("mini-1");
		expect(result.state.chunkCount).toBe(42);
		expect(readState(dir)).toEqual(result.state);
	});

	test("pre-index state files backfill provenance instead of reading null", () => {
		const dir = tmpKbDir();
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "kb-state.json"),
			JSON.stringify({
				repo: "acme/widgets",
				branch: "main",
				headSha: SHA,
				builtAt: BUILT_AT.toISOString(),
				source: "http://localhost:5265",
				docCount: 2,
			}),
		);
		writeFileSync(join(dir, "overview.md"), "# Overview\n");
		const state = readState(dir);
		expect(state?.buildSha).toBe(SHA);
		expect(state?.embedModel).toBe("");
		expect(state?.chunkCount).toBe(2);
		expect(computeStatus(dir, { branch: "main", headSha: SHA })).toBe("fresh");
	});

	test("a provenance change alone defeats the alreadyCurrent fast path", async () => {
		const dir = tmpKbDir();
		await syncKb(syncDeps(dir, fakeFetch().fetch));
		const resynced = await syncKb({
			...syncDeps(dir, fakeFetch().fetch),
			index: { buildSha: SHA, embedModel: "mini-2", chunkCount: 7 },
		});
		expect(resynced.alreadyCurrent).toBe(false);
		expect(readState(dir)?.embedModel).toBe("mini-2");
		expect(readState(dir)?.chunkCount).toBe(7);
	});

	test("disclosure lines name build SHA, time and model", async () => {
		const dir = tmpKbDir();
		await syncKb({
			...syncDeps(dir, fakeFetch().fetch),
			index: { buildSha: SHA, embedModel: "mini-1", chunkCount: 9 },
		});
		const state = readState(dir);
		const line = formatProvenance(state);
		expect(line).toContain(SHA);
		expect(line).toContain(BUILT_AT.toISOString());
		expect(line).toContain("mini-1");
		const described = describeKbStatus(dir, { branch: "main", headSha: SHA });
		expect(described.status).toBe("fresh");
		const joined = described.lines.join("\n");
		expect(joined).toContain(SHA);
		expect(joined).toContain(BUILT_AT.toISOString());
		expect(joined).toContain("mini-1");
		expect(joined).toContain("status: fresh");
	});

	test("probe codes are additive-only: every prior reason and stage survives in order", () => {
		const priorReasons: KnowledgeReason[] = [
			"disabled",
			"no_credential",
			"needs_login",
			"tenant_required",
			"repo_unresolved",
			"namespace_not_found",
			"no_documents",
			"routing_table_missing",
			"no_route_match",
			"document_read_failed",
			"timeout",
			"transport_error",
			"shape_mismatch",
			"breaker_open",
			"aborted",
		];
		expect([...KNOWLEDGE_REASONS].slice(0, priorReasons.length)).toEqual(priorReasons);
		expect(KNOWLEDGE_REASONS).toContain("embed_error");
		expect(KNOWLEDGE_REASONS).toContain("index_missing");
		expect(KNOWLEDGE_REASONS).toContain("index_stale");
		const priorStages: KnowledgeStageName[] = [
			"gate",
			"credential",
			"repo",
			"namespace",
			"document_list",
			"index_read",
			"routing_entries_parsed",
			"lexical_match",
			"document_reads",
			"digest",
		];
		expect([...KNOWLEDGE_STAGE_NAMES].slice(0, priorStages.length)).toEqual(priorStages);
	});

	test("swap discipline is intact for the new artifacts: a failed resync keeps old provenance", async () => {
		const dir = tmpKbDir();
		await syncKb({
			...syncDeps(dir, fakeFetch().fetch),
			index: { buildSha: SHA, embedModel: "mini-1", chunkCount: 9 },
		});
		const before = readState(dir);
		const failing = fakeFetch({ failDocPath: "guide/setup" });
		await expect(
			syncKb(syncDeps(dir, failing.fetch, fakeRun({ headSha: "newsha" }))),
		).rejects.toBeInstanceOf(KbFetchError);
		expect(readState(dir)).toEqual(before);
		expect(readState(dir)?.embedModel).toBe("mini-1");
		expect(existsSync(join(dir, ".sync.lock"))).toBe(false);
		expect(readdirSync(join(dir, "..")).filter((name) => name.includes(".tmp-"))).toEqual([]);
	});

	test("index dimension: missing without artifacts, stale on SHA move or age, present otherwise", async () => {
		const dir = tmpKbDir();
		mkdirSync(dir, { recursive: true });
		expect(computeIndexStatus(dir, { branch: "main", headSha: SHA })).toBe("missing");
		expect(readIndexState(dir)).toBeNull();
		expect(indexDbPath(dir).endsWith("index.db")).toBe(true);

		// Plant a fresh builder sidecar plus an (empty) DB file.
		writeFileSync(indexDbPath(dir), "");
		const builtAt = new Date("2026-12-06T00:00:00.000Z").toISOString();
		writeFileSync(
			`${indexDbPath(dir)}.state.json`,
			JSON.stringify({
				buildSha: SHA,
				builtAt,
				model: "mini-1",
				chunkCount: 9,
				docCount: 2,
				source: dir,
				skipped: [],
			}),
		);
		const freshNow = (): Date => new Date("2026-12-06T12:00:00.000Z");
		expect(computeIndexStatus(dir, { branch: "main", headSha: SHA }, freshNow)).toBe("present");
		expect(readIndexState(dir)?.embedModel).toBe("mini-1");
		// SHA leg: HEAD moved past the serving build.
		expect(computeIndexStatus(dir, { branch: "main", headSha: "different" }, freshNow)).toBe(
			"stale",
		);
		// Time leg: older than INDEX_STALE_AFTER_MS even at the same SHA.
		const oldNow = (): Date => new Date(Date.parse(builtAt) + INDEX_STALE_AFTER_MS + 1000);
		expect(computeIndexStatus(dir, { branch: "main", headSha: SHA }, oldNow)).toBe("stale");
	});
});

describe("kbRepoSubdir", () => {
	test("maps org/name to a single org--name path segment", () => {
		expect(kbRepoSubdir("acme/widgets")).toBe("acme--widgets");
		expect(kbRepoSubdir("my-org/my.repo")).toBe("my-org--my.repo");
	});

	test("rejects anything that is not exactly org/name", () => {
		expect(() => kbRepoSubdir("widgets")).toThrow("--repo must be org/name");
		expect(() => kbRepoSubdir("a/b/c")).toThrow(Error);
		expect(() => kbRepoSubdir("/widgets")).toThrow(Error);
		expect(() => kbRepoSubdir("acme/")).toThrow(Error);
		expect(() => kbRepoSubdir("acme/../evil")).toThrow(Error);
	});
});

describe("syncAllKb", () => {
	test("writes per-repo subdirs, a merged prefixed index and a multi-repo root state", async () => {
		const dir = tmpKbDir();
		const result = await syncAllKb({
			fetch: fakeFetch().fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos: [{ repo: "acme/widgets" }, { repo: "acme/gadgets", branch: "release" }],
		});
		expect(result.failed).toEqual([]);
		expect(result.docCount).toBe(4);
		expect(result.synced).toEqual([
			{
				repo: "acme/widgets",
				dir: join(dir, "acme--widgets"),
				docCount: 2,
				changedDocs: ["overview.md", "guide/setup.md"],
				removedDocs: [],
				alreadyCurrent: false,
			},
			{
				repo: "acme/gadgets",
				dir: join(dir, "acme--gadgets"),
				docCount: 2,
				changedDocs: ["overview.md", "guide/setup.md"],
				removedDocs: [],
				alreadyCurrent: false,
			},
		]);
		expect(readFileSync(join(dir, "acme--widgets", "overview.md"), "utf8")).toBe(
			"# Overview\n\nHello.\n",
		);
		expect(readFileSync(join(dir, "acme--gadgets", "guide", "setup.md"), "utf8")).toBe(
			"# Setup\n\nInstall it.\n",
		);
		expect(readState(join(dir, "acme--widgets"))?.repo).toBe("acme/widgets");
		expect(readState(join(dir, "acme--gadgets"))?.branch).toBe("release");

		const index = readFileSync(join(dir, "index.md"), "utf8");
		expect(index).toContain("## acme/widgets (2 docs)");
		expect(index).toContain("## acme/gadgets (2 docs)");
		expect(index).toContain(
			"- Overview -> [`acme--widgets/overview.md`](acme--widgets/overview.md)",
		);
		expect(index).toContain(
			"- Setup -> [`acme--gadgets/guide/setup.md`](acme--gadgets/guide/setup.md)",
		);
		expect(index).not.toContain("[`overview.md`](overview.md)");
		expect(index).not.toContain("# Knowledge Base - acme/widgets");

		const routed = routeDocuments({
			index,
			paths: [
				"acme--widgets/overview.md",
				"acme--widgets/guide/setup.md",
				"acme--gadgets/overview.md",
				"acme--gadgets/guide/setup.md",
			],
			topic: "setup guide",
			maxDocs: 3,
		});
		expect(routed.entries).toBe(4);
		expect(routed.selected).toContain("acme--widgets/guide/setup.md");

		const rootState = JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8")) as {
			docCount: number;
			repos: { repo: string; branch: string; headSha: string; docCount: number }[];
		};
		expect(rootState).toEqual({
			docCount: 4,
			repos: [
				{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 2 },
				{ repo: "acme/gadgets", branch: "release", headSha: SHA, docCount: 2 },
			],
		});
		expect(Object.keys(rootState).sort()).toEqual(["docCount", "repos"]);
	});

	test("one repo failing fetch does not abort the rest and is reported", async () => {
		const dir = tmpKbDir();
		const result = await syncAllKb({
			fetch: fakeFetch({ failRepo: "acme/broken" }).fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos: [{ repo: "acme/broken" }, { repo: "acme/widgets" }],
		});
		expect(result.synced).toEqual([
			{
				repo: "acme/widgets",
				dir: join(dir, "acme--widgets"),
				docCount: 2,
				changedDocs: ["overview.md", "guide/setup.md"],
				removedDocs: [],
				alreadyCurrent: false,
			},
		]);
		expect(result.failed).toHaveLength(1);
		expect(result.failed[0]?.repo).toBe("acme/broken");
		expect(result.failed[0]?.error).toContain("500");
		expect(result.docCount).toBe(2);
		expect(existsSync(join(dir, "acme--widgets", "overview.md"))).toBe(true);
		expect(existsSync(join(dir, "acme--broken"))).toBe(false);
		const rootState = JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8")) as {
			docCount: number;
			repos: { repo: string; branch: string; headSha: string; docCount: number }[];
		};
		expect(rootState.repos).toEqual([
			{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 2 },
		]);
		expect(readFileSync(join(dir, "index.md"), "utf8")).not.toContain("acme/broken");
	});

	test("a no-change syncAllKb does not rewrite the root index or registry state", async () => {
		const dir = tmpKbDir();
		const deps = {
			fetch: fakeFetch().fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos: [{ repo: "acme/widgets" }],
		};
		await syncAllKb(deps);
		const past = new Date("2020-01-01T00:00:00.000Z");
		for (const file of ["index.md", "kb-state.json"]) utimesSync(join(dir, file), past, past);

		const result = await syncAllKb({
			...deps,
			now: () => new Date("2026-12-06T00:00:00.000Z"),
		});
		expect(result.failed).toEqual([]);
		expect(result.synced[0]?.alreadyCurrent).toBe(true);
		expect(statSync(join(dir, "index.md")).mtimeMs).toBe(past.getTime());
		expect(statSync(join(dir, "kb-state.json")).mtimeMs).toBe(past.getTime());
	});

	test("failed repos keep prior registry entries; all-fail leaves roots untouched", async () => {
		const dir = tmpKbDir();
		const repos = [{ repo: "acme/widgets" }, { repo: "acme/gadgets", branch: "release" }];
		await syncAllKb({
			fetch: fakeFetch().fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos,
		});
		const rootIndex = readFileSync(join(dir, "index.md"), "utf8");
		const registry = readFileSync(join(dir, "kb-state.json"), "utf8");

		// Partial failure: gadgets keeps its prior entry and index section.
		const partial = await syncAllKb({
			fetch: fakeFetch({ failRepo: "acme/gadgets" }).fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos,
		});
		expect(partial.failed).toHaveLength(1);
		expect(partial.docCount).toBe(4);
		const partialRegistry = readFileSync(join(dir, "kb-state.json"), "utf8");
		expect(JSON.parse(partialRegistry)).toEqual({
			...JSON.parse(registry),
			failed: ["acme/gadgets"],
		});
		expect(readFileSync(join(dir, "index.md"), "utf8")).toContain("## acme/gadgets (2 docs)");

		// Every repo failing: the root files stay byte-identical, counts preserved.
		const allFailed = await syncAllKb({
			fetch: fakeFetch({ catalogStatus: 500 }).fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos,
		});
		expect(allFailed.failed).toHaveLength(2);
		expect(allFailed.synced).toEqual([]);
		expect(allFailed.docCount).toBe(4);
		expect(readFileSync(join(dir, "index.md"), "utf8")).toBe(rootIndex);
		expect(readFileSync(join(dir, "kb-state.json"), "utf8")).toBe(partialRegistry);
	});

	test("a repo listed twice in repos syncs once and is counted once", async () => {
		const dir = tmpKbDir();
		const result = await syncAllKb({
			fetch: fakeFetch().fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos: [{ repo: "acme/widgets" }, { repo: "acme/widgets" }],
		});
		expect(result.synced).toHaveLength(1);
		expect(result.failed).toEqual([]);
		expect(result.docCount).toBe(2);
		const index = readFileSync(join(dir, "index.md"), "utf8");
		expect(index.match(/## acme\/widgets \(2 docs\)/g) ?? []).toHaveLength(1);
		const rootState = JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8")) as {
			docCount: number;
			repos: { repo: string }[];
		};
		expect(rootState.docCount).toBe(2);
		expect(rootState.repos).toHaveLength(1);
	});

	test("repos removed from the manifest lose their subdirs so orphaned docs stop influencing lookups", async () => {
		const dir = tmpKbDir();
		await syncAllKb({
			fetch: fakeFetch().fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos: [{ repo: "acme/widgets" }, { repo: "acme/gadgets", branch: "release" }],
		});
		expect(existsSync(join(dir, "acme--gadgets", "overview.md"))).toBe(true);

		await syncAllKb({
			fetch: fakeFetch().fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos: [{ repo: "acme/widgets" }],
		});
		expect(existsSync(join(dir, "acme--gadgets"))).toBe(false);
		expect(readFileSync(join(dir, "index.md"), "utf8")).not.toContain("acme/gadgets");
	});

	test("an unparseable prior repo slug is skipped without aborting later repos", async () => {
		const dir = tmpKbDir();
		await syncAllKb({
			fetch: fakeFetch().fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos: [{ repo: "acme/widgets" }, { repo: "acme/gadgets", branch: "release" }],
		});
		// Seed an unparseable slug first in the prior registry: it must be
		// skipped (retained + orphan loops), not abort syncAllKb.
		writeFileSync(
			join(dir, "kb-state.json"),
			`${JSON.stringify(
				{
					docCount: 13,
					repos: [
						{ repo: "bogus", branch: "main", headSha: SHA, docCount: 9 },
						{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 2 },
						{ repo: "acme/gadgets", branch: "release", headSha: SHA, docCount: 2 },
					],
				},
				null,
				"\t",
			)}\n`,
			"utf8",
		);
		const result = await syncAllKb({
			fetch: fakeFetch().fetch,
			run: fakeRun(),
			dir,
			baseUrl: "http://localhost:5265/",
			env: {},
			now: () => BUILT_AT,
			repos: [{ repo: "bogus" }, { repo: "acme/widgets" }],
		});
		expect(result.failed.map((entry) => entry.repo)).toEqual(["bogus"]);
		expect(result.synced.map((entry) => entry.repo)).toEqual(["acme/widgets"]);
		expect(result.docCount).toBe(2);
		expect(existsSync(join(dir, "acme--widgets", "overview.md"))).toBe(true);
		expect(existsSync(join(dir, "acme--gadgets"))).toBe(false);
		const rootState = JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8")) as {
			repos: { repo: string }[];
		};
		expect(rootState.repos.map((entry) => entry.repo)).toEqual(["acme/widgets"]);
	});
});

describe("sync ownership and partial failure", () => {
	const deps = (dir: string, fetch: KbFetch) => ({
		fetch,
		run: fakeRun(),
		dir,
		baseUrl: "http://localhost:5265/",
		env: {},
		now: () => BUILT_AT,
	});

	test("never deletes files or directories a sync did not write", async () => {
		const dir = tmpKbDir();
		mkdirSync(join(dir, "my--notes"), { recursive: true });
		writeFileSync(join(dir, "notes.md"), "mine\n");
		writeFileSync(join(dir, "my--notes", "a.md"), "mine\n");
		const docs: { [path: string]: string } = { overview: "# O\n", extra: "# E\n" };
		const first = await syncKb({ ...deps(dir, mutableFetch(docs).fetch), repo: "acme/widgets" });
		expect(first.removedDocs).toEqual([]);
		delete docs.extra;
		const second = await syncKb({ ...deps(dir, mutableFetch(docs).fetch), repo: "acme/widgets" });
		expect(second.removedDocs).toEqual(["extra.md"]);
		expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("mine\n");

		await syncAllKb({ ...deps(dir, fakeFetch().fetch), repos: [{ repo: "acme/widgets" }] });
		expect(readFileSync(join(dir, "my--notes", "a.md"), "utf8")).toBe("mine\n");
	});

	test("a partly failed multi-repo sync is stale until every repo syncs", async () => {
		const dir = tmpKbDir();
		const repos = [{ repo: "acme/widgets" }, { repo: "acme/broken" }];
		const git = { branch: "main", headSha: SHA };
		await syncAllKb({ ...deps(dir, fakeFetch({ failRepo: "acme/broken" }).fetch), git, repos });
		expect(computeStatus(dir, git)).toBe("stale");
		await syncAllKb({ ...deps(dir, fakeFetch().fetch), git, repos });
		expect(computeStatus(dir, git)).toBe("fresh");
	});
});
