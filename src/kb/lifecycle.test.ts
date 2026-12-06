// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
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
	KbFetchError,
	KbLockError,
	KbPathError,
	localDocPath,
	readIndexState,
	readState,
	resolveKbDir,
	syncKb,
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
		expect(resolveKbDir({ cwd: "/repo", env: {} })).toBe("/repo/.ultrathink/kb");
		expect(resolveKbDir({ cwd: "/repo", env: {}, knowledgeDir: "from-config" })).toBe(
			"/repo/from-config",
		);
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
		expect(resolveKbDir({ cwd: "/repo", env: {}, knowledgeDir: "" })).toBe("/repo/.ultrathink/kb");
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
