// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The estate coverage source for OpenWiki.
 *
 * The /kb component's old coverage list (kb/repos.json) was PUBLIC-only and
 * generated once on 2026-12-10, so it cannot say which estate repos have a
 * wiki, let alone whether one is fresh enough to cite. This module derives
 * the answer live from the estate's actual repo set: every non-archived
 * repo in the GitHub org, its `openwiki` branch head and its `main` head,
 * fetched in a few GraphQL pages. Results are cached for an hour; the
 * per-repo citable verdict applies the census freshness budget — a wiki is
 * citable iff the branch exists and its head is no more than
 * FRESHNESS_BUDGET_DAYS older than main's head.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ORG = "swcstudiospace";
export const FRESHNESS_BUDGET_DAYS = 7;
const CACHE_TTL_MS = 60 * 60_000;

/** Texas checkout directory names that differ from the GitHub repo name. */
export const CHECKOUT_DIRS: Record<string, string> = {
	ultrathink: "claude-ultrathink",
	realm: "agent-realm",
	substrate: "agent-substrate",
};

export type CoverageVerdict = "citable" | "stale" | "no-wiki" | "unknown";

export interface CoverageRow {
	repo: string;
	visibility: string;
	archived: boolean;
	pushedAt: string;
	wikiHead: { oid: string; at: string } | null;
	mainHead: { oid: string; at: string } | null;
	/** Texas checkout directory under ~/src/repos, when one exists. */
	checkout: string | null;
	verdict: CoverageVerdict;
}

export interface CoverageTable {
	derivedAt: string;
	org: string;
	rows: CoverageRow[];
}

export function verdictFor(
	wikiHead: { at: string } | null,
	mainHead: { at: string } | null,
): CoverageVerdict {
	if (wikiHead === null) return "no-wiki";
	if (mainHead === null) return "unknown";
	const behindMs = new Date(mainHead.at).getTime() - new Date(wikiHead.at).getTime();
	return behindMs <= FRESHNESS_BUDGET_DAYS * 24 * 60 * 60_000 ? "citable" : "stale";
}

export function checkoutDirFor(repo: string, reposRoot: string): string | null {
	const dir = CHECKOUT_DIRS[repo] ?? repo;
	return existsSync(join(reposRoot, dir)) ? dir : null;
}

const QUERY = `
query($login: String!, $cursor: String) {
  organization(login: $login) {
    repositories(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        visibility
        isArchived
        pushedAt
        wiki: ref(qualifiedName: "refs/heads/openwiki") {
          target { ... on Commit { oid committedDate } }
        }
        main: defaultBranchRef {
          target { ... on Commit { oid committedDate } }
        }
      }
    }
  }
}`;

interface GhNode {
	name: string;
	visibility: string;
	isArchived: boolean;
	pushedAt: string;
	wiki: { target: { oid: string; committedDate: string } | null } | null;
	main: { target: { oid: string; committedDate: string } | null } | null;
}

function gh(args: string[]): Promise<string> {
	return new Promise((resolvePromise, rejectPromise) => {
		execFile("gh", args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
			if (error) rejectPromise(error);
			else resolvePromise(stdout);
		});
	});
}

export async function fetchCoverageRows(reposRoot: string): Promise<CoverageRow[]> {
	const rows: CoverageRow[] = [];
	let cursor: string | null = null;
	for (;;) {
		const args = ["api", "graphql", "-f", `query=${QUERY}`, "-f", `login=${ORG}`];
		if (cursor !== null) args.push("-f", `cursor=${cursor}`);
		const parsed = JSON.parse(await gh(args)) as {
			data: {
				organization: {
					repositories: {
						pageInfo: { hasNextPage: boolean; endCursor: string };
						nodes: GhNode[];
					};
				};
			};
		};
		const page = parsed.data.organization.repositories;
		for (const node of page.nodes) {
			if (node.isArchived) continue;
			const wikiHead =
				node.wiki?.target != null
					? { oid: node.wiki.target.oid, at: node.wiki.target.committedDate }
					: null;
			const mainHead =
				node.main?.target != null
					? { oid: node.main.target.oid, at: node.main.target.committedDate }
					: null;
			rows.push({
				repo: node.name,
				visibility: node.visibility,
				archived: node.isArchived,
				pushedAt: node.pushedAt,
				wikiHead,
				mainHead,
				checkout: checkoutDirFor(node.name, reposRoot),
				verdict: verdictFor(wikiHead, mainHead),
			});
		}
		if (!page.pageInfo.hasNextPage) break;
		cursor = page.pageInfo.endCursor;
	}
	return rows.sort((a, b) => a.repo.localeCompare(b.repo));
}

export function defaultCacheDir(): string {
	return join(homedir(), ".local", "share", "openwiki");
}

export function defaultReposRoot(): string {
	return join(homedir(), "src", "repos");
}

/** Live coverage, served from the one-hour cache when it is still fresh. */
export async function deriveCoverage(options?: {
	reposRoot?: string;
	cacheDir?: string;
	now?: Date;
	refresh?: boolean;
}): Promise<CoverageTable> {
	const reposRoot = options?.reposRoot ?? defaultReposRoot();
	const cacheDir = options?.cacheDir ?? defaultCacheDir();
	const now = options?.now ?? new Date();
	const cachePath = join(cacheDir, "coverage.json");
	if (options?.refresh !== true && existsSync(cachePath)) {
		try {
			const cached = JSON.parse(readFileSync(cachePath, "utf8")) as CoverageTable;
			if (now.getTime() - new Date(cached.derivedAt).getTime() < CACHE_TTL_MS) {
				return cached;
			}
		} catch {
			// A corrupt cache is a cache miss, not an error.
		}
	}
	const table: CoverageTable = {
		derivedAt: now.toISOString(),
		org: ORG,
		rows: await fetchCoverageRows(reposRoot),
	};
	try {
		mkdirSync(cacheDir, { recursive: true });
		writeFileSync(cachePath, `${JSON.stringify(table, null, 2)}\n`);
	} catch {
		// The cache is an optimisation; failing to write it changes nothing.
	}
	return table;
}
