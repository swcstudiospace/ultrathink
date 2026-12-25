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
 * per-repo citable verdict applies the census freshness budget - a wiki is
 * citable iff the branch exists and its head is no more than
 * FRESHNESS_BUDGET_DAYS older than main's head.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A single safe path component (no separators, traversal or leading dash/dot). */
export function isSafeComponent(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value !== "." &&
		value !== ".." &&
		/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) &&
		!value.includes("..") &&
		!value.endsWith(".")
	);
}
const ORG = "swcstudiospace";
const FRESHNESS_BUDGET_DAYS = 7;
const CACHE_TTL_MS = 60 * 60_000;
/** Small future derivedAt (writer clock ahead of reader) is clamped to fresh, not rejected. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** Texas checkout directory names that differ from the GitHub repo name. */
const CHECKOUT_DIRS: Record<string, string> = {
	ultrathink: "claude-ultrathink",
	realm: "agent-realm",
	substrate: "agent-substrate",
};

export type CoverageVerdict = "citable" | "stale" | "no-wiki" | "unknown";

interface CoverageRow {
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

const DAY_MS = 24 * 60 * 60_000;

export function verdictFor(
	wikiHead: { at: string } | null,
	mainHead: { at: string } | null,
): CoverageVerdict {
	if (wikiHead === null) return "no-wiki";
	if (mainHead === null) return "unknown";
	// Non-string `at` (malformed cache/object) is unknown, never a date diff.
	if (typeof wikiHead.at !== "string" || typeof mainHead.at !== "string") return "unknown";
	const behindMs = new Date(mainHead.at).getTime() - new Date(wikiHead.at).getTime();
	if (!Number.isFinite(behindMs)) return "unknown";
	// A wiki more than a day ahead of its default branch is not citable:
	// the ordering is untrustworthy (rewritten/re-based branch or gross
	// clock skew), not fresh. Up to a day ahead is tolerated because the
	// wiki workflow legitimately runs after the main push it answers.
	// Boundary: exactly -DAY_MS is still citable, beyond it is unknown.
	if (behindMs < -DAY_MS) return "unknown";
	return behindMs <= FRESHNESS_BUDGET_DAYS * DAY_MS ? "citable" : "stale";
}

/** Mapped checkout dir name for a repo, ignoring whether it exists right now. */
function expectedCheckoutDir(repo: string): string | null {
	if (!isSafeComponent(repo)) return null;
	const dir = Object.hasOwn(CHECKOUT_DIRS, repo) ? CHECKOUT_DIRS[repo]! : repo;
	return isSafeComponent(dir) ? dir : null;
}

function checkoutDirFor(repo: string, reposRoot: string): string | null {
	const dir = expectedCheckoutDir(repo);
	return dir !== null && existsSync(join(reposRoot, dir)) ? dir : null;
}

/**
 * Preferred estate checkout among CHECKOUT_DIRS, last listed wins
 * (substrate > realm > ultrathink), so an estate with all three
 * resolves to agent-substrate, not claude-ultrathink.
 */
export function preferredEstateCheckout(reposRoot: string): string | null {
	const dirs = Object.values(CHECKOUT_DIRS).filter(isSafeComponent);
	for (let i = dirs.length - 1; i >= 0; i--) {
		const dir = dirs[i]!;
		if (existsSync(join(reposRoot, dir))) return dir;
	}
	return null;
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
        isFork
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
	visibility: string | null;
	isArchived: boolean;
	isFork?: boolean;
	pushedAt: string | null;
	wiki: { target: { oid: string; committedDate: string } | null } | null;
	main: { target: { oid: string; committedDate: string } | null } | null;
}

function gh(args: string[], input?: string, timeoutMs = 60_000): Promise<string> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = execFile(
			"gh",
			args,
			{ timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
			(error, stdout, stderr) => {
				if (error) {
					// gh stderr is untrusted (PATH-controlled binary): strip
					// controls/newlines and bound length before it can be
					// printed as an error line.
					const detail = String(stderr ?? "")
						.replace(/[\0-\x1f\x7f-\x9f]/g, " ")
						.replace(/\s+/g, " ")
						.trim()
						.slice(0, 200);
					const fallback = String(error.message ?? "")
						.replace(/[\0-\x1f\x7f-\x9f]/g, " ")
						.replace(/\s+/g, " ")
						.trim()
						.slice(0, 200);
					rejectPromise(
						new Error(detail ? `openwiki coverage: gh failed: ${detail}` : fallback || "gh failed"),
					);
				} else resolvePromise(stdout);
			},
		);
		// The query body goes to the child's stdin; execFile's return
		// value (the ChildProcess) has no .end() of its own. Always end
		// stdin (even with no input) so a child awaiting EOF cannot hang
		// until timeout; a stdin error (EPIPE on early exit) is left to
		// the execFile callback, which rejects with gh's stderr.
		child.stdin?.on("error", () => undefined);
		if (child.stdin) child.stdin.end(input);
	});
}
function isValidCursor(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9+/=_-]+$/.test(value) && value.length <= 4096;
}

const VISIBILITIES = new Set(["PUBLIC", "PRIVATE", "INTERNAL"]);
function validOid(v: unknown): v is string {
	return typeof v === "string" && v.length <= 64 && /^[0-9a-f]{7,64}$/i.test(v);
}
function validDate(v: unknown): v is string {
	return typeof v === "string" && v.length <= 64 && Number.isFinite(new Date(v).getTime());
}
async function fetchCoverageRows(reposRoot: string): Promise<CoverageRow[]> {
	const rows: CoverageRow[] = [];
	let cursor: string | null = null;
	// Bound pagination AND total time: a looping/compromised/trickling gh
	// must not hang derivation for 20 pages * the per-page timeout.
	const deadline = Date.now() + 120_000;
	for (let pageNum = 0; pageNum < 20; pageNum++) {
		if (cursor !== null && !isValidCursor(cursor)) throw new Error("openwiki coverage: bad cursor");
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) throw new Error("openwiki coverage: derivation deadline exceeded");
		const body = JSON.stringify({
			query: QUERY,
			variables: { login: ORG, ...(cursor ? { cursor } : {}) },
		});
		const parsed = JSON.parse(
			await gh(["api", "graphql", "--input", "-"], body, Math.min(60_000, remainingMs)),
		) as {
			data?: {
				organization: {
					repositories: {
						pageInfo: { hasNextPage: boolean; endCursor: string | null };
						nodes: (GhNode | null)[];
					};
				} | null;
			} | null;
			errors?: unknown;
		};
		const page = parsed.data?.organization?.repositories;
		if (!page || !Array.isArray(page.nodes) || !page.pageInfo) {
			throw new Error("openwiki coverage: malformed GraphQL response");
		}
		for (const node of page.nodes) {
			if (node === null || !isSafeComponent(node.name) || node.isArchived || node.isFork) {
				continue;
			}
			const headOf = (ref: GhNode["wiki"]): { oid: string; at: string } | null =>
				ref?.target != null && validOid(ref.target.oid) && validDate(ref.target.committedDate)
					? { oid: ref.target.oid, at: ref.target.committedDate }
					: null;
			const wikiHead = headOf(node.wiki);
			const mainHead = headOf(node.main);
			rows.push({
				repo: node.name,
				visibility:
					typeof node.visibility === "string" && VISIBILITIES.has(node.visibility.toUpperCase())
						? node.visibility.toUpperCase()
						: "unknown",
				archived: node.isArchived,
				pushedAt: validDate(node.pushedAt) ? (node.pushedAt as string) : "",
				wikiHead,
				mainHead,
				checkout: checkoutDirFor(node.name, reposRoot),
				verdict: verdictFor(wikiHead, mainHead),
			});
		}
		if (!page.pageInfo.hasNextPage) break;
		if (pageNum === 19) throw new Error("openwiki coverage: too many GraphQL pages");
		const next = page.pageInfo.endCursor;
		// A repeated/null/invalid cursor with hasNextPage would loop forever
		// (or send a bogus cursor to gh): validate it now, not only at the
		// next loop top, so a bad first-page cursor is rejected immediately.
		if (!next || !isValidCursor(next) || next === cursor) {
			throw new Error("openwiki coverage: GraphQL pagination cursor did not advance");
		}
		cursor = next;
	}
	// Code-unit order, not localeCompare: locale/ICU ordering differs by
	// environment and would make cache/live outputs non-deterministic.
	return rows.sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0));
}

export function defaultCacheDir(): string {
	return join(homedir(), ".local", "share", "openwiki");
}

export function defaultReposRoot(): string {
	return join(homedir(), "src", "repos");
}

function isValidRow(value: unknown): value is CoverageRow {
	if (typeof value !== "object" || value === null) return false;
	const row = value as Record<string, unknown>;
	const head = (h: unknown): boolean =>
		h === null ||
		(typeof h === "object" &&
			validOid((h as { oid?: unknown }).oid) &&
			validDate((h as { at?: unknown }).at));
	// Validate heads to typed {at:string} before any verdict recomputation:
	// never cast unvalidated cache objects into verdictFor.
	const typedHead = (h: unknown): { at: string } | null | undefined =>
		h === null
			? null
			: validDate((h as { at?: unknown }).at)
				? { at: (h as { at: string }).at }
				: undefined;
	const wikiHead = typedHead(row.wikiHead);
	const mainHead = typedHead(row.mainHead);
	if (wikiHead === undefined || mainHead === undefined) return false;
	const visibility = typeof row.visibility === "string" ? row.visibility.trim().toUpperCase() : "";
	return (
		isSafeComponent(row.repo) &&
		typeof row.visibility === "string" &&
		(VISIBILITIES.has(visibility) || visibility === "UNKNOWN") &&
		row.archived === false &&
		typeof row.pushedAt === "string" &&
		(row.pushedAt === "" || Number.isFinite(new Date(row.pushedAt).getTime())) &&
		head(row.wikiHead) &&
		head(row.mainHead) &&
		// Checkout validity is a shape check (mapped dir name or null), NOT
		// a live existsSync: a deleted/created checkout must not invalidate
		// an otherwise fresh cache or force a refetch.
		(row.checkout === null || row.checkout === expectedCheckoutDir(row.repo as string)) &&
		(row.verdict === "citable" ||
			row.verdict === "stale" ||
			row.verdict === "no-wiki" ||
			row.verdict === "unknown") &&
		// Consistency only: the cache is fully trusted (same-uid directory);
		// recomputing from stored heads catches inconsistent rows but a
		// same-uid writer can rewrite heads consistently - see docs.
		verdictFor(wikiHead, mainHead) === row.verdict
	);
}

function parseCache(text: string, now: Date): CoverageTable | null {
	const value: unknown = JSON.parse(text);
	if (typeof value !== "object" || value === null) return null;
	const table = value as Partial<CoverageTable>;
	if (table.org !== ORG || typeof table.derivedAt !== "string" || !Array.isArray(table.rows)) {
		return null;
	}
	const age = now.getTime() - new Date(table.derivedAt).getTime();
	// age < 0 within CLOCK_SKEW_MS (boundary inclusive) is clock skew:
	// treat as just-written and clamp derivedAt to now below.
	if (!Number.isFinite(age) || age < -CLOCK_SKEW_MS || age >= CACHE_TTL_MS) return null;
	if (!table.rows.every((row) => isValidRow(row))) return null;
	// isValidRow accepts visibility case-insensitively; serve the canonical
	// stored form, and clamp a future derivedAt to now so the served table
	// never claims a derivation that has not happened yet.
	for (const row of table.rows) {
		const vis = row.visibility.trim().toUpperCase();
		row.visibility = vis === "UNKNOWN" ? "unknown" : vis;
	}
	if (age < 0) table.derivedAt = now.toISOString();
	return table as CoverageTable;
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
			// Never trust a symlinked or foreign-owned cache file: a
			// planted symlink/foreign cache must not serve citable
			// verdicts. Same-uid forgery remains out of scope (no
			// signature is possible without a key), hence symlink+owner.
			const st = lstatSync(cachePath);
			const uidOk =
				typeof process.getuid !== "function" || st.uid === process.getuid();
			if (!st.isSymbolicLink() && st.isFile() && uidOk) {
				const cached = parseCache(readFileSync(cachePath, "utf8"), now);
				if (cached !== null) return cached;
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
		mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
		if (lstatSync(cacheDir).isSymbolicLink()) throw new Error("coverage cache dir is a symlink");
		try {
			chmodSync(cacheDir, 0o700);
		} catch {
			// Best effort: an existing dir may not be ours to chmod.
		}
		// Atomic rename: concurrent readers never see a partial file.
		// Unpredictable tmp name: threads/processes never collide and a
		// pre-planted symlink at a predictable path cannot be followed.
		const tmpPath = join(cacheDir, `.coverage.json.${randomUUID()}.tmp`);
		writeFileSync(tmpPath, `${JSON.stringify(table, null, 2)}\n`, { mode: 0o600 });
		renameSync(tmpPath, cachePath);
		try {
			chmodSync(cachePath, 0o600);
		} catch {
			// Best effort: rename replaced any pre-existing loose file with
			// the 0600 tmp file, so this only tightens exotic cases.
		}
	} catch {
		// The cache is an optimisation; failing to write it changes nothing.
	}
	return table;
}
