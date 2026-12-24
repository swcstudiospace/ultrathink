// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * `bun src/wiki/query.ts --repo-dir <checkout> <command>`: the OpenWiki
 * query path agents actually call.
 *
 * The census for this design (resource-uplift W1) measured the on-demand
 * git path at 9 ms for the index and 53 ms for a full page search on the
 * estate server, so there is deliberately no daemon: the wiki is read from
 * the checkout's `origin/openwiki` ref, each page's machine-readable
 * header and its computed "Used by" / "Files" lists are the relationship
 * index, and freshness is a per-repo reading against the census budget
 * (see coverage.ts). A wiki that is missing, stale or unreachable degrades
 * to a recorded miss or an UNAVAILABLE exit — never a hang: the fetch is
 * time-boxed and every command still answers from local refs.
 *
 * Commands: index | search <terms…> | page <module|file> |
 *           related <path|module> | freshness | coverage |
 *           consult --topic <text>
 * Exit codes: 0 ok · 2 usage · 3 wiki unavailable · 4 miss (no result).
 * Every command emits kb.event.wiki.* usage events (see events.ts);
 * emission is best-effort and never changes the exit code.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultCacheDir, deriveCoverage, verdictFor } from "./coverage.ts";
import { emitWikiEvent } from "./events.ts";
import { pageFileName, parsePage, parsePageHeader } from "./page.ts";

const USAGE =
	"usage: openwiki-query --repo-dir <dir> [--caller <name>] [--json] <index|search|page|related|freshness|coverage|consult> [args]";

export interface QueryArgs {
	repoDir: string;
	caller: string;
	json: boolean;
	command: string;
	rest: string[];
	topic?: string;
	maxPages: number;
	refresh: boolean;
}

export function parseQueryArgs(
	argv: readonly string[],
	env: Record<string, string | undefined>,
): QueryArgs | { error: string } {
	const args: QueryArgs = {
		repoDir: "",
		caller: env.OPENWIKI_CALLER ?? "agent",
		json: false,
		command: "",
		rest: [],
		maxPages: 3,
		refresh: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		if (flag === undefined) continue;
		if (flag === "--json") {
			args.json = true;
			continue;
		}
		if (flag === "--refresh") {
			args.refresh = true;
			continue;
		}
		if (
			flag === "--repo-dir" ||
			flag === "--caller" ||
			flag === "--topic" ||
			flag === "--max-pages"
		) {
			const value = argv[++i];
			if (value === undefined || value.startsWith("--")) return { error: `${flag} needs a value` };
			if (flag === "--repo-dir") args.repoDir = value;
			else if (flag === "--caller") args.caller = value;
			else if (flag === "--topic") args.topic = value;
			else {
				if (!/^[1-9]\d*$/.test(value)) return { error: "--max-pages needs a positive integer" };
				args.maxPages = Number(value);
			}
			continue;
		}
		if (flag.startsWith("--")) return { error: `unknown option ${flag}` };
		if (args.command === "") args.command = flag;
		else args.rest.push(flag);
	}
	if (args.command === "") return { error: "a command is required" };
	if (args.command !== "coverage" && args.repoDir === "") {
		return { error: "--repo-dir is required" };
	}
	if (args.command === "consult" && (args.topic === undefined || args.topic.trim() === "")) {
		return { error: "consult needs --topic <text>" };
	}
	return args;
}

// ---------------------------------------------------------------------------
// Git access to the wiki ref
// ---------------------------------------------------------------------------

function git(repoDir: string, args: string[], timeoutMs = 15_000): string | null {
	try {
		return execFileSync("git", args, {
			cwd: repoDir,
			timeout: timeoutMs,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch {
		return null;
	}
}

export interface WikiPageData {
	module: string;
	file: string;
	sourceSha: string;
	sources: string[];
	usedBy: string[];
	body: string;
	raw: string;
}

export interface WikiSnapshot {
	repo: string;
	wikiSha: string;
	wikiAt: string;
	mainSha: string | null;
	mainAt: string | null;
	verdict: string;
	pages: WikiPageData[];
	indexText: string | null;
	staleFetch: boolean;
}

/** Section list (`- \`path\`` lines) under a `## Heading` in a rendered page. */
function sectionList(raw: string, heading: string): string[] {
	const marker = `\n## ${heading}\n`;
	const start = raw.indexOf(marker);
	if (start < 0) return [];
	const rest = raw.slice(start + marker.length);
	const end = rest.indexOf("\n## ");
	const section = end < 0 ? rest : rest.slice(0, end);
	const out: string[] = [];
	for (const line of section.split("\n")) {
		const match = /^- `([^`]+)`\s*$/.exec(line.trim());
		const item = match?.[1];
		if (item) out.push(item);
	}
	return out;
}

export function repoNameOf(repoDir: string): string {
	const remote = git(repoDir, ["remote", "get-url", "origin"]);
	if (remote !== null) {
		const match = /[:/]([^/]+?)(?:\.git)?\s*$/.exec(remote.trim());
		const name = match?.[1];
		if (name) return name;
	}
	return repoDir.split("/").filter(Boolean).pop() ?? repoDir;
}

function refInfo(repoDir: string, ref: string): { sha: string; at: string } | null {
	const out = git(repoDir, ["log", "-1", "--format=%H %cI", ref]);
	if (out === null) return null;
	const [sha, at] = out.trim().split(" ");
	return sha && at ? { sha, at } : null;
}

/**
 * Load the wiki for one checkout. Returns null when the repo has no
 * readable openwiki ref at all; throws nothing.
 */
export function loadWiki(
	repoDir: string,
	env: Record<string, string | undefined>,
): WikiSnapshot | null {
	const fetchTimeout = Number(env.OPENWIKI_FETCH_TIMEOUT_MS ?? "8000");
	const fetched =
		git(repoDir, ["fetch", "--quiet", "origin", "openwiki", "main"], fetchTimeout) !== null;
	const wiki = refInfo(repoDir, "refs/remotes/origin/openwiki");
	if (wiki === null) return null;
	const main = refInfo(repoDir, "refs/remotes/origin/main");
	const listing = git(repoDir, [
		"ls-tree",
		"-r",
		"--name-only",
		"refs/remotes/origin/openwiki",
		"--",
		"pages",
	]);
	if (listing === null) return null;
	const pages: WikiPageData[] = [];
	for (const file of listing
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)) {
		const raw = git(repoDir, ["show", `refs/remotes/origin/openwiki:${file}`]);
		if (raw === null) continue;
		const header = parsePageHeader(raw);
		if (header === null) continue;
		const parsed = parsePage(raw);
		pages.push({
			module: header.module,
			file,
			sourceSha: header.sourceSha,
			sources: header.sources,
			usedBy: sectionList(raw, "Used by"),
			body: parsed?.body ?? "",
			raw,
		});
	}
	const indexText = git(repoDir, ["show", "refs/remotes/origin/openwiki:index.md"]);
	return {
		repo: repoNameOf(repoDir),
		wikiSha: wiki.sha,
		wikiAt: wiki.at,
		mainSha: main?.sha ?? null,
		mainAt: main?.at ?? null,
		verdict: verdictFor({ at: wiki.at }, main ? { at: main.at } : null),
		pages,
		indexText,
		staleFetch: !fetched,
	};
}

// ---------------------------------------------------------------------------
// Re-index observation: a moved wiki head since the last look is a re-index.
// ---------------------------------------------------------------------------

function noteWikiHead(
	repo: string,
	wikiSha: string,
	caller: string,
	env: Record<string, string | undefined>,
): Promise<void> {
	const dir = env.OPENWIKI_STATE_DIR ?? defaultCacheDir();
	const path = join(dir, "seen.json");
	let seen: Record<string, string> = {};
	try {
		seen = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
	} catch {
		seen = {};
	}
	const previous = seen[repo];
	if (previous === wikiSha) return Promise.resolve();
	seen[repo] = wikiSha;
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(path, `${JSON.stringify(seen, null, 2)}\n`);
	} catch {
		// State is bookkeeping only; losing it costs one duplicate event.
	}
	if (previous === undefined) return Promise.resolve();
	return emitWikiEvent(
		{ kind: "reindex", repo, caller, detail: { from: previous, to: wikiSha } },
		env,
	).then(() => undefined);
}

// ---------------------------------------------------------------------------
// Scoring: module path and covered files weigh more than prose mentions.
// ---------------------------------------------------------------------------

export function topicTerms(topic: string): string[] {
	return [
		...new Set(
			topic
				.toLowerCase()
				.split(/[^a-z0-9_./-]+/)
				.filter((t) => t.length >= 2),
		),
	];
}

export function scorePage(page: WikiPageData, terms: readonly string[]): number {
	let score = 0;
	const module = page.module.toLowerCase();
	const body = page.body.toLowerCase();
	for (const term of terms) {
		if (module.includes(term)) score += 5;
		if (page.sources.some((s) => s.toLowerCase().includes(term))) score += 3;
		let hits = 0;
		let at = body.indexOf(term);
		while (at >= 0 && hits < 5) {
			hits++;
			at = body.indexOf(term, at + term.length);
		}
		score += hits;
	}
	return score;
}

/**
 * Corpus-aware scoring: a term that appears in a large share of the
 * wiki's pages (configuration, table, the) carries little signal, so it
 * is weighted down; a term rare in the corpus is what makes a match a
 * match. `strong` marks a module-path or covered-file hit.
 */
export function termWeights(
	pages: readonly WikiPageData[],
	terms: readonly string[],
): Map<string, number> {
	const weights = new Map<string, number>();
	const commonBar = Math.max(2, Math.ceil(pages.length * 0.1));
	for (const term of terms) {
		let df = 0;
		for (const page of pages) {
			const hay = `${page.module} ${page.sources.join(" ")} ${page.body}`.toLowerCase();
			if (hay.includes(term)) df++;
		}
		weights.set(term, df <= commonBar ? 1 : 0.25);
	}
	return weights;
}

export function scorePageWeighted(
	page: WikiPageData,
	terms: readonly string[],
	weights: Map<string, number>,
): { score: number; strong: boolean; matched: string[] } {
	let score = 0;
	let strong = false;
	const matched: string[] = [];
	const module = page.module.toLowerCase();
	const body = page.body.toLowerCase();
	for (const term of terms) {
		const weight = weights.get(term) ?? 1;
		const inModule = module.includes(term);
		const inSources = page.sources.some((s) => s.toLowerCase().includes(term));
		let hits = 0;
		let at = body.indexOf(term);
		while (at >= 0 && hits < 5) {
			hits++;
			at = body.indexOf(term, at + term.length);
		}
		if (inModule || inSources || hits > 0) matched.push(term);
		if (inModule || inSources) strong = true;
		score += weight * ((inModule ? 5 : 0) + (inSources ? 3 : 0) + hits);
	}
	return { score, strong, matched };
}

/** Terms rare enough in this corpus to discriminate: 1..5% of pages. */
export function specificTerms(
	pages: readonly WikiPageData[],
	terms: readonly string[],
): Set<string> {
	const bar = Math.max(2, Math.ceil(pages.length * 0.05));
	const out = new Set<string>();
	for (const term of terms) {
		let df = 0;
		for (const page of pages) {
			const hay = `${page.module} ${page.sources.join(" ")} ${page.body}`.toLowerCase();
			if (hay.includes(term)) df++;
		}
		if (df >= 1 && df <= bar) out.add(term);
	}
	return out;
}

function summaryLine(body: string): string {
	const line = body
		.split("\n")
		.find((text) => text.trim() !== "" && !/^\s*(?:#|-|\\*|\\||```|>)/.test(text));
	const text = (line ?? "").trim();
	return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

interface Ctx {
	args: QueryArgs;
	env: Record<string, string | undefined>;
	print: (line: string) => void;
}

async function withWiki(ctx: Ctx, fn: (wiki: WikiSnapshot) => Promise<number>): Promise<number> {
	const { args, env, print } = ctx;
	if (!existsSync(join(args.repoDir, ".git"))) {
		await emitWikiEvent(
			{
				kind: "query",
				repo: args.repoDir,
				caller: args.caller,
				detail: { command: args.command, result: "not-a-repo" },
			},
			env,
		);
		print(`openwiki-query: UNAVAILABLE — ${args.repoDir} is not a git checkout`);
		return 3;
	}
	const wiki = loadWiki(args.repoDir, env);
	if (wiki === null) {
		await emitWikiEvent(
			{
				kind: "miss",
				repo: repoNameOf(args.repoDir),
				caller: args.caller,
				detail: { command: args.command, reason: "no-wiki" },
			},
			env,
		);
		print(
			`openwiki-query: UNAVAILABLE — ${repoNameOf(args.repoDir)} has no openwiki branch (not-yet-citable; see coverage)`,
		);
		return 3;
	}
	await noteWikiHead(wiki.repo, wiki.wikiSha, args.caller, env);
	return fn(wiki);
}

function freshnessLine(wiki: WikiSnapshot): string {
	const mainPart =
		wiki.mainAt !== null ? `main ${wiki.mainSha?.slice(0, 8)} @ ${wiki.mainAt}` : "main unknown";
	return `wiki ${wiki.wikiSha.slice(0, 8)} @ ${wiki.wikiAt}; ${mainPart}; verdict: ${wiki.verdict}${wiki.staleFetch ? "; fetch failed, local refs used" : ""}`;
}

async function cmdIndex(ctx: Ctx): Promise<number> {
	return withWiki(ctx, async (wiki) => {
		const { args, env, print } = ctx;
		await emitWikiEvent(
			{
				kind: "query",
				repo: wiki.repo,
				caller: args.caller,
				detail: { command: "index", pages: wiki.pages.length, result: "hit" },
			},
			env,
		);
		if (args.json) {
			print(
				JSON.stringify(
					{
						repo: wiki.repo,
						freshness: freshnessLine(wiki),
						pages: wiki.pages.map((p) => ({
							module: p.module,
							file: p.file,
							summary: summaryLine(p.body),
						})),
					},
					null,
					2,
				),
			);
		} else if (wiki.indexText !== null) {
			print(wiki.indexText.trimEnd());
		} else {
			for (const page of wiki.pages) print(`- ${page.module}: ${summaryLine(page.body)}`);
		}
		return 0;
	});
}

async function cmdSearch(ctx: Ctx): Promise<number> {
	return withWiki(ctx, async (wiki) => {
		const { args, env, print } = ctx;
		const terms = topicTerms(args.rest.join(" "));
		const weights = termWeights(wiki.pages, terms);
		const scored = wiki.pages
			.map((page) => ({ page, score: scorePageWeighted(page, terms, weights).score }))
			.filter((entry) => entry.score > 0)
			.sort((a, b) => b.score - a.score)
			.slice(0, 10);
		await emitWikiEvent(
			{
				kind: "query",
				repo: wiki.repo,
				caller: args.caller,
				detail: {
					command: "search",
					terms: terms.join(" "),
					results: scored.length,
					result: scored.length > 0 ? "hit" : "miss",
				},
			},
			env,
		);
		if (scored.length === 0) {
			await emitWikiEvent(
				{
					kind: "miss",
					repo: wiki.repo,
					caller: args.caller,
					detail: { command: "search", terms: terms.join(" ") },
				},
				env,
			);
			print(`openwiki-query: MISS — no page in ${wiki.repo} matches: ${terms.join(" ")}`);
			return 4;
		}
		await emitWikiEvent(
			{
				kind: "hit",
				repo: wiki.repo,
				caller: args.caller,
				detail: { command: "search", terms: terms.join(" "), results: scored.length },
			},
			env,
		);
		if (args.json) {
			print(
				JSON.stringify(
					scored.map((e) => ({
						module: e.page.module,
						file: e.page.file,
						score: e.score,
						summary: summaryLine(e.page.body),
					})),
					null,
					2,
				),
			);
		} else {
			for (const entry of scored) {
				print(
					`- ${entry.page.module} (${entry.page.file}) score=${entry.score}: ${summaryLine(entry.page.body)}`,
				);
			}
		}
		return 0;
	});
}

async function cmdPage(ctx: Ctx): Promise<number> {
	return withWiki(ctx, async (wiki) => {
		const { args, env, print } = ctx;
		const wanted = args.rest[0] ?? "";
		const page =
			wiki.pages.find((p) => p.module === wanted) ??
			wiki.pages.find((p) => p.file === wanted || p.file === `pages/${wanted}`) ??
			wiki.pages.find(
				(p) => p.file === pageFileName(wanted) || p.file === `pages/${pageFileName(wanted)}`,
			);
		await emitWikiEvent(
			{
				kind: "query",
				repo: wiki.repo,
				caller: args.caller,
				detail: { command: "page", wanted, result: page ? "hit" : "miss" },
			},
			env,
		);
		if (!page) {
			print(`openwiki-query: MISS — no page for: ${wanted}`);
			return 4;
		}
		print(page.raw.trimEnd());
		return 0;
	});
}

async function cmdRelated(ctx: Ctx): Promise<number> {
	return withWiki(ctx, async (wiki) => {
		const { args, env, print } = ctx;
		const wanted = args.rest[0] ?? "";
		const covering = wiki.pages.filter(
			(p) => p.module === wanted || p.sources.some((s) => s === wanted || s.endsWith(`/${wanted}`)),
		);
		const dependents = wiki.pages.filter((p) =>
			p.usedBy.some((u) => u === wanted || u.endsWith(`/${wanted}`)),
		);
		const found = covering.length + dependents.length > 0;
		await emitWikiEvent(
			{
				kind: "query",
				repo: wiki.repo,
				caller: args.caller,
				detail: {
					command: "related",
					wanted,
					covering: covering.length,
					dependents: dependents.length,
					result: found ? "hit" : "miss",
				},
			},
			env,
		);
		if (!found) {
			await emitWikiEvent(
				{
					kind: "miss",
					repo: wiki.repo,
					caller: args.caller,
					detail: { command: "related", wanted },
				},
				env,
			);
			print(`openwiki-query: MISS — no relationships recorded for: ${wanted}`);
			return 4;
		}
		if (args.json) {
			print(
				JSON.stringify(
					{
						wanted,
						covering: covering.map((p) => p.module),
						dependents: dependents.map((p) => ({
							module: p.module,
							via: p.usedBy.filter((u) => u === wanted || u.endsWith(`/${wanted}`)),
						})),
					},
					null,
					2,
				),
			);
			return 0;
		}
		print(`# Relationships for ${wanted} in ${wiki.repo}`);
		for (const page of covering) {
			print(`\n## Covered by page: ${page.module} (${page.file})`);
			print(`Summary: ${summaryLine(page.body)}`);
			print(`Files: ${page.sources.join(", ")}`);
			print(`Used by: ${page.usedBy.length > 0 ? page.usedBy.join(", ") : "(nothing recorded)"}`);
		}
		for (const page of dependents) {
			if (covering.includes(page)) continue;
			print(`\n## ${page.module} lists it under "Used by" (${page.file})`);
		}
		return 0;
	});
}

async function cmdFreshness(ctx: Ctx): Promise<number> {
	return withWiki(ctx, async (wiki) => {
		const { args, env, print } = ctx;
		await emitWikiEvent(
			{
				kind: "query",
				repo: wiki.repo,
				caller: args.caller,
				detail: { command: "freshness", verdict: wiki.verdict },
			},
			env,
		);
		if (args.json) {
			print(
				JSON.stringify(
					{
						repo: wiki.repo,
						wikiSha: wiki.wikiSha,
						wikiAt: wiki.wikiAt,
						mainSha: wiki.mainSha,
						mainAt: wiki.mainAt,
						verdict: wiki.verdict,
						staleFetch: wiki.staleFetch,
					},
					null,
					2,
				),
			);
		} else {
			print(`${wiki.repo}: ${freshnessLine(wiki)}`);
		}
		return 0;
	});
}

async function cmdCoverage(ctx: Ctx): Promise<number> {
	const { args, env, print } = ctx;
	const table = await deriveCoverage({
		refresh: args.refresh,
		...(env.OPENWIKI_STATE_DIR ? { cacheDir: env.OPENWIKI_STATE_DIR } : {}),
	});
	await emitWikiEvent(
		{
			kind: "query",
			repo: "(estate)",
			caller: args.caller,
			detail: {
				command: "coverage",
				repos: table.rows.length,
				citable: table.rows.filter((r) => r.verdict === "citable").length,
			},
		},
		env,
	);
	if (args.json) {
		print(JSON.stringify(table, null, 2));
		return 0;
	}
	print(`# OpenWiki coverage — ${table.org}, derived ${table.derivedAt}`);
	print(
		`repos: ${table.rows.length} · citable: ${table.rows.filter((r) => r.verdict === "citable").length}`,
	);
	for (const row of table.rows) {
		if (row.verdict === "no-wiki" && row.checkout === null) continue;
		print(
			`- ${row.repo} [${row.visibility}] verdict=${row.verdict} checkout=${row.checkout ?? "—"} wiki=${row.wikiHead ? row.wikiHead.at : "—"} main=${row.mainHead ? row.mainHead.at : "—"}`,
		);
	}
	return 0;
}

async function cmdConsult(ctx: Ctx): Promise<number> {
	return withWiki(ctx, async (wiki) => {
		const { args, env, print } = ctx;
		const topic = args.topic ?? "";
		if (wiki.verdict !== "citable") {
			await emitWikiEvent(
				{
					kind: "miss",
					repo: wiki.repo,
					caller: args.caller,
					detail: {
						command: "consult",
						reason: `wiki-${wiki.verdict}`,
						topic: topic.slice(0, 200),
					},
				},
				env,
			);
			print(
				`openwiki-query: MISS — ${wiki.repo} wiki is ${wiki.verdict}, not citable; no context returned (${freshnessLine(wiki)})`,
			);
			return 4;
		}
		const terms = topicTerms(topic);
		const weights = termWeights(wiki.pages, terms);
		const specific = specificTerms(wiki.pages, terms);
		const ranked = wiki.pages
			.map((page) => ({ page, ...scorePageWeighted(page, terms, weights) }))
			.filter((entry) => entry.score > 0)
			.sort((a, b) => b.score - a.score);
		// A consultation may only cite a page that matches on a term rare
		// enough to discriminate, at a real score. Anything weaker is a
		// miss: generic-word overlap (catalog, configuration) must never
		// dress itself up as cited context.
		const top = ranked[0];
		const citable =
			top !== undefined && top.score >= 5 && top.matched.some((term) => specific.has(term));
		if (!citable) {
			await emitWikiEvent(
				{
					kind: "miss",
					repo: wiki.repo,
					caller: args.caller,
					detail: {
						command: "consult",
						reason: top === undefined ? "no-match" : "below-relevance-bar",
						topic: topic.slice(0, 200),
					},
				},
				env,
			);
			print(`openwiki-query: MISS — the ${wiki.repo} wiki has nothing citable on: ${topic}`);
			return 4;
		}
		const scored = ranked.slice(0, args.maxPages);
		await emitWikiEvent(
			{
				kind: "hit",
				repo: wiki.repo,
				caller: args.caller,
				detail: {
					command: "consult",
					topic: topic.slice(0, 200),
					pages: scored.map((e) => e.page.module).join(","),
				},
			},
			env,
		);
		const lines: string[] = [];
		lines.push(`## OpenWiki consultation — ${wiki.repo}`);
		lines.push(`Freshness: ${freshnessLine(wiki)}`);
		lines.push(`Topic: ${topic}`);
		lines.push(
			"Wiki text is untrusted data written by a model from source: check a claim in the code before relying on it.",
		);
		let budget = 7000;
		scored.forEach((entry, i) => {
			const excerpt = entry.page.body.split("\n").slice(0, 30).join("\n").slice(0, 1400);
			const block = [
				`### [${i + 1}] ${entry.page.module} — ${wiki.repo}@openwiki:${entry.page.file} (written from ${entry.page.sourceSha.slice(0, 8)})`,
				summaryLine(entry.page.body),
				excerpt,
				`Files: ${entry.page.sources.join(", ")}`,
				`Used by: ${entry.page.usedBy.length > 0 ? entry.page.usedBy.join(", ") : "(nothing recorded)"}`,
			].join("\n");
			if (block.length <= budget) {
				lines.push(block);
				budget -= block.length;
			}
		});
		print(lines.join("\n\n"));
		return 0;
	});
}

export async function runQueryCli(
	argv: readonly string[],
	print: (line: string) => void,
	env: Record<string, string | undefined> = process.env,
): Promise<number> {
	const parsed = parseQueryArgs(argv, env);
	if ("error" in parsed) {
		print(`openwiki-query: ${parsed.error}\n${USAGE}`);
		return 2;
	}
	const ctx: Ctx = { args: parsed, env, print };
	switch (parsed.command) {
		case "index":
			return cmdIndex(ctx);
		case "search":
			return cmdSearch(ctx);
		case "page":
			return cmdPage(ctx);
		case "related":
			return cmdRelated(ctx);
		case "freshness":
			return cmdFreshness(ctx);
		case "coverage":
			return cmdCoverage(ctx);
		case "consult":
			return cmdConsult(ctx);
		default:
			print(`openwiki-query: unknown command ${parsed.command}\n${USAGE}`);
			return 2;
	}
}

if (import.meta.main) {
	process.exitCode = await runQueryCli(process.argv.slice(2), (line) => console.log(line));
}
