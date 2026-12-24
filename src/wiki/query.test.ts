// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { verdictFor } from "./coverage.ts";
import { pageFileName, renderIndex, renderPage } from "./page.ts";
import { loadWiki, parseQueryArgs, runQueryCli, scorePage, topicTerms } from "./query.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), "openwiki-query-"));
	roots.push(root);
	return root;
}

function git(root: string, args: string[], env: Record<string, string> = {}): void {
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd: root,
		stdio: "pipe",
		env: { ...process.env, ...env },
	});
}

function write(root: string, path: string, text: string): void {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
}

const ALPHA_BODY =
	"The alpha module owns the widget registry.\n\nIt validates widget names before they are stored.";
const BETA_BODY =
	"The beta module renders widgets for the console.\n\nIt reads the registry through the alpha interface.";

/** A demo repo: main with two source files, an openwiki branch with two pages. */
function demoRepo(wikiDaysAgo = 0): string {
	const root = scratch();
	git(root, ["init", "-q", "-b", "main"]);
	write(root, "src/alpha.ts", "export const alpha = 1;\n");
	write(root, "src/beta.ts", "import { alpha } from './alpha';\nexport const beta = alpha;\n");
	git(root, ["add", "-A"]);
	git(root, ["commit", "-q", "-m", "main"]);
	git(root, ["checkout", "-q", "--orphan", "openwiki"]);
	git(root, ["rm", "-q", "-rf", "."]);
	const pages = [
		{
			module: "src/alpha",
			body: ALPHA_BODY,
			sources: ["src/alpha.ts"],
			importers: ["src/beta.ts"],
		},
		{
			module: "src/beta",
			body: BETA_BODY,
			sources: ["src/beta.ts"],
			importers: [],
		},
	];
	for (const page of pages) {
		write(
			root,
			`pages/${pageFileName(page.module)}`,
			renderPage(
				{ module: page.module, sourcesHash: "h", sourceSha: "abc1234", sources: page.sources },
				page.body,
				page.importers,
			),
		);
	}
	write(root, "index.md", renderIndex(pages));
	git(root, ["add", "-A"]);
	const when = new Date(Date.now() - wikiDaysAgo * 24 * 60 * 60_000).toISOString();
	git(root, ["commit", "-q", "-m", "wiki"], {
		GIT_AUTHOR_DATE: when,
		GIT_COMMITTER_DATE: when,
	});
	git(root, ["remote", "add", "origin", root]);
	git(root, ["update-ref", "refs/remotes/origin/openwiki", "refs/heads/openwiki"]);
	git(root, ["update-ref", "refs/remotes/origin/main", "refs/heads/main"]);
	git(root, ["checkout", "-q", "main"]);
	return root;
}

function testEnv(root: string): Record<string, string | undefined> {
	return { OPENWIKI_EVENTS: "0", OPENWIKI_STATE_DIR: join(root, "state") };
}

describe("parseQueryArgs", () => {
	test("parses a full command line", () => {
		const parsed = parseQueryArgs(
			["--repo-dir", "/x", "--caller", "test", "consult", "--topic", "widget registry"],
			{},
		);
		expect("error" in parsed).toBe(false);
		if (!("error" in parsed)) {
			expect(parsed.command).toBe("consult");
			expect(parsed.topic).toBe("widget registry");
			expect(parsed.caller).toBe("test");
		}
	});
	test("rejects consult without a topic and a missing repo dir", () => {
		expect("error" in parseQueryArgs(["--repo-dir", "/x", "consult"], {})).toBe(true);
		expect("error" in parseQueryArgs(["index"], {})).toBe(true);
		expect("error" in parseQueryArgs(["--repo-dir", "/x", "index", "--bogus"], {})).toBe(true);
	});
});

describe("verdictFor", () => {
	test("no branch is no-wiki; a wiki far behind main is stale", () => {
		expect(verdictFor(null, { at: "2026-12-25T00:00:00Z" })).toBe("no-wiki");
		expect(verdictFor({ at: "2026-12-01T00:00:00Z" }, { at: "2026-12-25T00:00:00Z" })).toBe(
			"stale",
		);
		expect(verdictFor({ at: "2026-12-24T00:00:00Z" }, { at: "2026-12-25T00:00:00Z" })).toBe(
			"citable",
		);
	});
});

describe("scoring", () => {
	test("module and file matches outweigh prose mentions", () => {
		const page = {
			module: "src/alpha",
			file: "pages/x.md",
			sourceSha: "abc",
			sources: ["src/alpha.ts"],
			usedBy: [],
			body: "nothing relevant",
			raw: "",
		};
		expect(scorePage(page, topicTerms("alpha"))).toBeGreaterThan(
			scorePage({ ...page, module: "src/other", sources: [] }, topicTerms("alpha")),
		);
	});
});

describe("loadWiki", () => {
	test("loads pages with headers, files and used-by edges", () => {
		const root = demoRepo();
		const wiki = loadWiki(root, testEnv(root));
		expect(wiki).not.toBeNull();
		expect(wiki?.pages.length).toBe(2);
		const alpha = wiki?.pages.find((p) => p.module === "src/alpha");
		expect(alpha?.sources).toEqual(["src/alpha.ts"]);
		expect(alpha?.usedBy).toEqual(["src/beta.ts"]);
		expect(wiki?.verdict).toBe("citable");
	});
	test("a repo without an openwiki ref loads as null", () => {
		const root = scratch();
		git(root, ["init", "-q", "-b", "main"]);
		write(root, "a.txt", "x\n");
		git(root, ["add", "-A"]);
		git(root, ["commit", "-q", "-m", "main"]);
		expect(loadWiki(root, testEnv(root))).toBeNull();
	});
});

describe("runQueryCli", () => {
	async function run(root: string, argv: string[]): Promise<{ code: number; out: string }> {
		const lines: string[] = [];
		const code = await runQueryCli(["--repo-dir", root, ...argv], (line) => lines.push(line), {
			...process.env,
			...testEnv(root),
		});
		return { code, out: lines.join("\n") };
	}

	test("index lists the pages", async () => {
		const root = demoRepo();
		const { code, out } = await run(root, ["index"]);
		expect(code).toBe(0);
		expect(out).toContain("src/alpha");
	});

	test("search hits and misses honestly", async () => {
		const root = demoRepo();
		const hit = await run(root, ["search", "widget", "registry"]);
		expect(hit.code).toBe(0);
		expect(hit.out).toContain("src/alpha");
		const miss = await run(root, ["search", "iceberg", "catalog"]);
		expect(miss.code).toBe(4);
		expect(miss.out).toContain("MISS");
	});

	test("related shows coverage and used-by edges", async () => {
		const root = demoRepo();
		const { code, out } = await run(root, ["related", "src/alpha.ts"]);
		expect(code).toBe(0);
		expect(out).toContain("src/alpha");
		expect(out).toContain("src/beta");
	});

	test("consult returns a cited block; an unmatched topic is a miss", async () => {
		const root = demoRepo();
		const hit = await run(root, ["consult", "--topic", "how does the widget registry work"]);
		expect(hit.code).toBe(0);
		expect(hit.out).toContain("OpenWiki consultation");
		expect(hit.out).toContain("@openwiki:pages/");
		const miss = await run(root, ["consult", "--topic", "quantum ledger anchoring"]);
		expect(miss.code).toBe(4);
		expect(miss.out).toContain("MISS");
	});

	test("a stale wiki is not citable and consult refuses it", async () => {
		const root = demoRepo(10);
		const fresh = await run(root, ["freshness"]);
		expect(fresh.out).toContain("stale");
		const consult = await run(root, ["consult", "--topic", "widget registry"]);
		expect(consult.code).toBe(4);
		expect(consult.out).toContain("not citable");
	});

	test("a repo with no wiki answers UNAVAILABLE, exit 3", async () => {
		const root = scratch();
		git(root, ["init", "-q", "-b", "main"]);
		write(root, "a.txt", "x\n");
		git(root, ["add", "-A"]);
		git(root, ["commit", "-q", "-m", "main"]);
		const { code, out } = await run(root, ["index"]);
		expect(code).toBe(3);
		expect(out).toContain("UNAVAILABLE");
	});
});
