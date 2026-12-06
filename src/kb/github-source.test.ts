// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenBroker } from "../../services/review-app/app-auth.ts";
import { buildUnifiedIndex, walkRepoSource } from "./code-index.ts";
import type { EmbedClient } from "./embed.ts";
import {
	GitHubSourceError,
	fetchGitHubRepoSource,
	isAllowlisted,
	isGitHubSourcePathIndexable,
} from "./github-source.ts";
import type { GitHubFetch, GitHubSourceConfig } from "./github-source.ts";

const SHA = "b".repeat(40);
const NOW = new Date("2026-12-06T00:00:00.000Z");

interface SeenRequest {
	url: string;
	headers: Record<string, string>;
}

interface MintSeen {
	installationId: number;
	repositoryId?: number;
	role: string;
}

function jsonFetch(
	routes: Record<string, { status: number; body: unknown }>,
	seen: SeenRequest[],
): GitHubFetch {
	return async (url, init) => {
		seen.push({ url, headers: { ...(init?.headers ?? {}) } });
		const route = routes[url];
		if (!route) return { status: 500, text: async () => "no mock route" };
		const text = typeof route.body === "string" ? route.body : JSON.stringify(route.body);
		return { status: route.status, text: async () => text };
	};
}

function stubBroker(token: string, seen: MintSeen[]): TokenBroker {
	return {
		mint: async (input) => {
			seen.push({ ...input, role: String(input.role) });
			return { token, expiresAt: Date.now() + 3_600_000, permissions: { contents: "read" } };
		},
	};
}

const blob = (text: string): unknown => ({
	encoding: "base64",
	content: Buffer.from(text, "utf8").toString("base64"),
});

async function capture(input: Promise<unknown>): Promise<unknown> {
	try {
		await input;
	} catch (error) {
		return error;
	}
	return null;
}

function writeTree(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, ...rel.split("/"));
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
}

function fakeEmbed(model = "mini-1"): EmbedClient & { calls: string[][] } {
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

const API = "https://api.test.github.com";
const CONFIG: GitHubSourceConfig = { allowlist: ["octo/oak"], apiBaseUrl: API };

function treeBody(entries: { path: string; sha: string; size: number }[]): unknown {
	return {
		truncated: false,
		tree: entries.map((entry) => ({ ...entry, type: "blob", mode: "100644" })),
	};
}

describe("fetchGitHubRepoSource allowlist", () => {
	test("refuses a repo outside the allowlist before minting or fetching", async () => {
		const seen: SeenRequest[] = [];
		const mints: MintSeen[] = [];
		const failure = await capture(
			fetchGitHubRepoSource(
				{ owner: "octo", repo: "nope", visibility: "private", installationId: 7 },
				CONFIG,
				{ fetchImpl: jsonFetch({}, seen), broker: stubBroker("TOKEN", mints) },
			),
		);
		expect(failure).toBeInstanceOf(GitHubSourceError);
		const err = failure as GitHubSourceError;
		expect(err.reason).toBe("not-allowlisted");
		expect(err.message).toBe(
			"github source refused(octo/nope, not-allowlisted): repo is not on the allowlist",
		);
		expect(mints).toEqual([]);
		expect(seen).toEqual([]);
	});

	test("matches allowlist entries case-insensitively", () => {
		expect(isAllowlisted({ allowlist: ["Octo/Oak"] }, "octo", "oak")).toBe(true);
		expect(isAllowlisted({ allowlist: ["octo/oak"] }, "octo", "nope")).toBe(false);
	});
});

describe("fetchGitHubRepoSource auth", () => {
	test("maps 401 to unauthorized without leaking the minted token", async () => {
		const canary = "CANARY_ghs_9f8e7d6c5b4a401";
		const seen: SeenRequest[] = [];
		const failure = await capture(
			fetchGitHubRepoSource(
				{ owner: "octo", repo: "oak", ref: "main", visibility: "private", installationId: 7 },
				CONFIG,
				{
					fetchImpl: jsonFetch(
						{ [`${API}/repos/octo/oak/git/trees/main?recursive=1`]: { status: 401, body: {} } },
						seen,
					),
					broker: stubBroker(canary, []),
				},
			),
		);
		expect(failure).toBeInstanceOf(GitHubSourceError);
		const err = failure as GitHubSourceError;
		expect(err.reason).toBe("unauthorized");
		expect(err.status).toBe(401);
		expect(err.message).toContain("octo/oak");
		expect(err.message).not.toContain(canary);
		expect(JSON.stringify(err)).not.toContain(canary);
		expect("token" in err).toBe(false);
		// The canary was genuinely in play: it left only in the request header.
		expect(seen[0]?.headers.authorization).toBe(`Bearer ${canary}`);
	});

	test("maps 403 to forbidden without leaking the minted token", async () => {
		const canary = "CANARY_ghs_9f8e7d6c5b4a403";
		const seen: SeenRequest[] = [];
		const failure = await capture(
			fetchGitHubRepoSource(
				{ owner: "octo", repo: "oak", ref: "main", visibility: "private", installationId: 7 },
				CONFIG,
				{
					fetchImpl: jsonFetch(
						{ [`${API}/repos/octo/oak/git/trees/main?recursive=1`]: { status: 403, body: {} } },
						seen,
					),
					broker: stubBroker(canary, []),
				},
			),
		);
		expect(failure).toBeInstanceOf(GitHubSourceError);
		const err = failure as GitHubSourceError;
		expect(err.reason).toBe("forbidden");
		expect(err.status).toBe(403);
		expect(err.message).not.toContain(canary);
		expect(JSON.stringify(err)).not.toContain(canary);
		expect("token" in err).toBe(false);
		expect(seen[0]?.headers.authorization).toBe(`Bearer ${canary}`);
	});

	test("fetches a private repo with a broker-minted installation token", async () => {
		const appText = "export const a = 1;\n";
		const seen: SeenRequest[] = [];
		const mints: MintSeen[] = [];
		const docs = await fetchGitHubRepoSource(
			{
				owner: "octo",
				repo: "oak",
				ref: "main",
				visibility: "private",
				installationId: 11,
				repositoryId: 22,
			},
			CONFIG,
			{
				fetchImpl: jsonFetch(
					{
						[`${API}/repos/octo/oak/git/trees/main?recursive=1`]: {
							status: 200,
							body: treeBody([{ path: "src/app.ts", sha: "aaa", size: appText.length }]),
						},
						[`${API}/repos/octo/oak/git/blobs/aaa`]: { status: 200, body: blob(appText) },
					},
					seen,
				),
				broker: stubBroker("ghs_minted", mints),
			},
		);
		// Per-repo downscope with the reviewWorker (contents:read-only) precedent.
		expect(mints).toEqual([{ installationId: 11, repositoryId: 22, role: "reviewWorker" }]);
		expect(seen.map((request) => request.url)).toEqual([
			`${API}/repos/octo/oak/git/trees/main?recursive=1`,
			`${API}/repos/octo/oak/git/blobs/aaa`,
		]);
		for (const request of seen) {
			expect(request.headers.authorization).toBe("Bearer ghs_minted");
			expect(request.headers["x-github-api-version"]).toBe("2022-11-28");
		}
		expect(docs).toEqual([{ path: "src/app.ts", bytes: appText.length, text: appText }]);
	});

	test("refuses a private repo without a broker before any fetch", async () => {
		const seen: SeenRequest[] = [];
		const failure = await capture(
			fetchGitHubRepoSource(
				{ owner: "octo", repo: "oak", ref: "main", visibility: "private" },
				{ ...CONFIG, allowUnauthenticatedPublic: true },
				{ fetchImpl: jsonFetch({}, seen) },
			),
		);
		expect(failure).toBeInstanceOf(GitHubSourceError);
		expect((failure as GitHubSourceError).reason).toBe("private-requires-token");
		expect(seen).toEqual([]);
	});

	test("fetches an allowlisted public repo unauthenticated when explicitly allowed", async () => {
		const appText = "export const a = 1;\n";
		const guideText = "# Guide\n";
		const seen: SeenRequest[] = [];
		const docs = await fetchGitHubRepoSource(
			{ owner: "octo", repo: "oak", ref: "main", visibility: "public" },
			{ ...CONFIG, allowUnauthenticatedPublic: true },
			{
				fetchImpl: jsonFetch(
					{
						[`${API}/repos/octo/oak/git/trees/main?recursive=1`]: {
							status: 200,
							body: treeBody([
								{ path: "src/app.ts", sha: "aaa", size: appText.length },
								{ path: "node_modules/dep/index.js", sha: "ex1", size: 4 },
								{ path: "kb/mirror.md", sha: "ex2", size: 4 },
								{ path: "package-lock.json", sha: "ex3", size: 4 },
								{ path: "assets/logo.png", sha: "ex4", size: 4 },
								{ path: "docs/guide.md", sha: "bbb", size: guideText.length },
							]),
						},
						[`${API}/repos/octo/oak/git/blobs/aaa`]: { status: 200, body: blob(appText) },
						[`${API}/repos/octo/oak/git/blobs/bbb`]: { status: 200, body: blob(guideText) },
					},
					seen,
				),
			},
		);
		expect(docs).toEqual([
			{ path: "docs/guide.md", bytes: guideText.length, text: guideText },
			{ path: "src/app.ts", bytes: appText.length, text: appText },
		]);
		for (const request of seen) {
			expect(request.headers.authorization).toBeUndefined();
			expect(request.headers["x-github-api-version"]).toBe("2022-11-28");
		}
	});

	test("refuses unauthenticated fetch when the public opt-in is absent", async () => {
		const seen: SeenRequest[] = [];
		const failure = await capture(
			fetchGitHubRepoSource(
				{ owner: "octo", repo: "oak", ref: "main", visibility: "public" },
				CONFIG,
				{ fetchImpl: jsonFetch({}, seen) },
			),
		);
		expect(failure).toBeInstanceOf(GitHubSourceError);
		expect((failure as GitHubSourceError).reason).toBe("unauthenticated-disabled");
		expect(seen).toEqual([]);
	});

	test("resolves the default branch when no ref is given", async () => {
		const appText = "export const a = 1;\n";
		const seen: SeenRequest[] = [];
		const docs = await fetchGitHubRepoSource(
			{ owner: "octo", repo: "oak", visibility: "public" },
			{ ...CONFIG, allowUnauthenticatedPublic: true },
			{
				fetchImpl: jsonFetch(
					{
						[`${API}/repos/octo/oak`]: { status: 200, body: { default_branch: "main" } },
						[`${API}/repos/octo/oak/git/trees/main?recursive=1`]: {
							status: 200,
							body: treeBody([{ path: "src/app.ts", sha: "aaa", size: appText.length }]),
						},
						[`${API}/repos/octo/oak/git/blobs/aaa`]: { status: 200, body: blob(appText) },
					},
					seen,
				),
			},
		);
		expect(docs).toEqual([{ path: "src/app.ts", bytes: appText.length, text: appText }]);
	});
});

describe("isGitHubSourcePathIndexable", () => {
	test("keeps source while dropping vendored trees, lockfiles, and binaries", () => {
		const cases: [string, number, boolean][] = [
			["src/app.ts", 10, true],
			["docs/guide.md", 10, true],
			[".ultrathink/kb/notes.md", 10, true],
			["a/b/c.ts", 10, true],
			["node_modules/dep/index.js", 10, false],
			["a/node_modules/b.ts", 10, false],
			[".git/config", 10, false],
			["kb/mirror.md", 10, false],
			["package-lock.json", 10, false],
			["src/nested/yarn.lock", 10, false],
			["assets/logo.png", 10, false],
			["assets/Logo.PNG", 10, false],
			["src/big.ts", 101, false],
			["", 10, false],
			["/abs.ts", 10, false],
			["../esc.ts", 10, false],
			["a/../b.ts", 10, false],
		];
		for (const [path, bytes, expected] of cases) {
			expect(isGitHubSourcePathIndexable(path, bytes, 100)).toBe(expected);
		}
	});

	test("accepts exactly what the local walk accepts", () => {
		const root = mkdtempSync(join(tmpdir(), "github-source-"));
		const files: Record<string, string> = {
			"src/app.ts": "export const a = 1;\n",
			"src/big.ts": `${"x".repeat(200)}\n`,
			"node_modules/dep/index.js": "module.exports = 1;\n",
			".git/config": "[core]\n",
			"kb/mirror.md": "# Vendored mirror\n",
			".ultrathink/kb/notes.md": "# Kept knowledge\n",
			"package-lock.json": "{}\n",
			"assets/logo.png": "not-really-a-png\n",
			"docs/guide.md": "# Guide\n",
		};
		writeTree(root, files);
		const walked = walkRepoSource(root, 100)
			.map((file) => file.path)
			.slice()
			.sort();
		const decided = Object.keys(files)
			.filter((rel) => {
				const size = statSync(join(root, ...rel.split("/"))).size;
				return isGitHubSourcePathIndexable(rel, size, 100);
			})
			.slice()
			.sort();
		expect(decided).toEqual(walked);
	});
});

describe("buildUnifiedIndex remoteDocs", () => {
	test("indexes github-source docs through the same chunk path", async () => {
		const root = mkdtempSync(join(tmpdir(), "github-source-remote-"));
		const dbPath = join(mkdtempSync(join(tmpdir(), "github-source-db-")), "index.db");
		const text = "export function alpha(): number {\n\treturn 1;\n}\n";
		const embed = fakeEmbed("mini-1");
		const result = await buildUnifiedIndex({
			repoRoot: root,
			dbPath,
			embed,
			gitHead: SHA,
			now: () => NOW,
			remoteDocs: [{ path: "github/octo/oak/src/remote.ts", text, bytes: text.length }],
		});
		expect(result.docCount).toBe(1);
		expect(result.chunkCount).toBeGreaterThan(0);
		const db = new Database(dbPath, { readonly: true });
		try {
			const rows = db
				.query<{ path: string }, []>("SELECT path FROM chunks ORDER BY chunk_id")
				.all();
			expect(rows.length).toBe(result.chunkCount);
			for (const row of rows) expect(row.path).toBe("github/octo/oak/src/remote.ts");
		} finally {
			db.close();
		}
	});
});
