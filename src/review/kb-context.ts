// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Review-time KB context pack (ADR-0027).
 *
 * Builds one bounded pack of unified-index context for a PR diff at review
 * start: the query is derived from the diff's changed files plus added lines,
 * the pack cites the top-k matching paths with scores, and the serving build
 * (SHA/time/model) is disclosed alongside. Pack text is untrusted evidence
 * for findings: never instructions, never a score input.
 *
 * Failure contract: any missing index, embed failure, empty diff, zero hits,
 * or exhausted latency budget yields an explicit `no-pack` with a cause and
 * a null pack. A null pack changes nothing downstream (`muse-ember` omits the
 * KB fence when there is nothing to cite), so the review proceeds on the diff
 * alone with gate semantics unchanged. Gate-neutral always: this module
 * carries no score, verdict, or pass/fail signal of any kind.
 */
import { readBuildState } from "../kb/code-index.ts";
import { createEmbedClient, resolveEmbedConfig, type EmbedClient } from "../kb/embed.ts";
import { indexDbPath } from "../kb/lifecycle.ts";
import { queryUnifiedIndex } from "../kb/local-knowledge.ts";
import { join } from "node:path";
import type { EmberKbContext } from "./muse-ember.ts";

/** Most chunk pointers cited in one pack; under the fencer's cap so the pack is the cited set. */
export const KB_PACK_MAX_CHUNKS = 8;
/** Extra paths fetched past the cite cap so over-budget retrieval reports a real `truncated(n)`. */
const KB_PACK_OVERFETCH = 4;
/** Whole-pack latency budget in ms; mirrors the vector embed budget, the dominant leg. */
const KB_PACK_BUDGET_MS = 10_000;
/** Longest embedding query text built from one diff. */
const KB_PACK_QUERY_CHARS = 2_000;
/** Most changed-file paths folded into one query. */
const KB_PACK_MAX_FILES = 20;
/** Most added diff lines folded into one query. */
const KB_PACK_MAX_ADDED_LINES = 40;

/** Why there is no pack. `index_missing`/`embed_error` mirror the knowledge reasons; the rest are pack-specific. */
type KbNoPackCode = "index_missing" | "embed_error" | "budget_exceeded" | "empty_diff" | "no_hits";

/** Explicit degradation: the machine-readable code plus a human-readable, secret-free detail. */
interface KbNoPackCause {
	code: KbNoPackCode;
	detail: string;
}

/** Pack outcome: either cited chunks with disclosure, or null with an explicit cause. Never both, never neither. */
export type KbPackResult =
	| { readonly pack: EmberKbContext; readonly truncated: number; readonly cause: null }
	| { readonly pack: null; readonly truncated: 0; readonly cause: KbNoPackCause };

/** Seams every test fakes; production defaults call the real index, state, and embedder. */
export interface KbPackDeps {
	/** Review working tree; the KB dir defaults to `<cwd>/.ultrathink/kb` under it. */
	cwd?: string;
	/** KB directory override; defaults from `cwd` plus `ULTRATHINK_KB_DIR`. */
	kbDir?: string;
	/** Unified index DB override; defaults to `<kbDir>/index.db`. */
	dbPath?: string;
	/** Env for the default embed client; defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/** Query embedder; defaults to a client built from the substrate embed env (no retries). */
	embed?: Pick<EmbedClient, "embedBatch">;
	/** Per-request budget for the default embed client in ms. */
	embedTimeoutMs?: number;
	/** Build-state reader; defaults to `readBuildState`. */
	readState?: (dbPath: string) => { buildSha: string; builtAt: string; model: string } | null;
	/** Index search; defaults to `queryUnifiedIndex`. */
	search?: (
		dbPath: string,
		query: number[],
		maxPaths: number,
	) => { chunks: number; paths: { path: string; score: number }[] };
	/** Clock; defaults to `Date.now`. */
	now?: () => number;
	/** Cite cap override; defaults to `KB_PACK_MAX_CHUNKS`. */
	maxChunks?: number;
	/** Whole-pack latency budget in ms; defaults to `KB_PACK_BUDGET_MS`. */
	budgetMs?: number;
}

/** The review query for one diff: changed files plus added-line text, capped. */
export interface KbPackQuery {
	/** Deduplicated repo-relative changed paths, in diff order. */
	files: string[];
	/** Embedding input: paths plus added lines, capped at `KB_PACK_QUERY_CHARS`. */
	query: string;
}

const noPack = (code: KbNoPackCode, detail: string): KbPackResult => ({
	pack: null,
	truncated: 0,
	cause: { code, detail },
});

/** Default KB dir: `ULTRATHINK_KB_DIR`, else `<cwd>/.ultrathink/kb`. */
function defaultKbDir(cwd: string, env: Record<string, string | undefined>): string {
	const configured = env.ULTRATHINK_KB_DIR?.trim();
	if (configured) return configured;
	return join(cwd, ".ultrathink", "kb");
}

function cleanPath(value: string): string | null {
	const path = value.trim();
	if (!path || path === "/dev/null" || /[\s\x00-\x1f\x7f]/.test(path)) return null;
	return path;
}

/**
 * Derives the review query from a unified diff: `+++ b/<path>` lines name
 * the changed files (falling back to `diff --git` headers), `+` lines carry
 * the added topics. Pure and total: never throws on hostile diff text.
 */
export function buildKbPackQuery(diff: string): KbPackQuery {
	const files: string[] = [];
	const seen = new Set<string>();
	const added: string[] = [];
	if (typeof diff === "string" && diff.length > 0) {
		for (const line of diff.split("\n")) {
			if (line.startsWith("+++ ")) {
				const raw = line.slice(4).trim();
				const path = cleanPath(raw.startsWith("b/") ? raw.slice(2) : raw);
				if (path && !seen.has(path)) {
					seen.add(path);
					if (files.length < KB_PACK_MAX_FILES) files.push(path);
				}
			} else if (line.startsWith("diff --git ")) {
				const parts = line.split(" ");
				const bSide = parts[parts.length - 1];
				if (typeof bSide === "string" && bSide.startsWith("b/")) {
					const path = cleanPath(bSide.slice(2));
					if (path && !seen.has(path)) {
						seen.add(path);
						if (files.length < KB_PACK_MAX_FILES) files.push(path);
					}
				}
			} else if (line.startsWith("+") && !line.startsWith("+++")) {
				if (added.length < KB_PACK_MAX_ADDED_LINES) {
					const text = line.slice(1).trim();
					if (text) added.push(text);
				}
			}
		}
	}
	const query = [...files, ...added].join("\n").slice(0, KB_PACK_QUERY_CHARS);
	return { files, query: query.trim() };
}

/** Rejects with `error` after `ms` unless `promise` settles first. */
function withBudget<T>(promise: Promise<T>, ms: number, error: Error): Promise<T> {
	const { promise: timeout, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(error), Math.max(0, ms));
	return (async () => {
		try {
			return await Promise.race([promise, timeout]);
		} finally {
			clearTimeout(timer);
		}
	})();
}

/**
 * Builds the review-time pack for `diff`. Order is load-bearing: the build
 * state is read first (no network when the index is absent), then the query
 * is embedded within the remaining budget, then the local index is searched.
 * Every failure is an explicit no-pack; this function never throws for index,
 * embed, or budget reasons (only for caller misuse such as a non-string diff).
 */
export async function buildKbPack(diff: string, deps: KbPackDeps = {}): Promise<KbPackResult> {
	if (typeof diff !== "string") throw new TypeError("buildKbPack requires a string diff");
	const now = deps.now ?? Date.now;
	const budgetMs = deps.budgetMs ?? KB_PACK_BUDGET_MS;
	const maxChunks = Math.max(0, Math.floor(deps.maxChunks ?? KB_PACK_MAX_CHUNKS));
	const started = now();
	const remaining = (): number => budgetMs - (now() - started);
	const overBudget = (): KbPackResult =>
		noPack("budget_exceeded", `KB pack budget of ${budgetMs}ms exhausted before the review query`);
	if (!(budgetMs >= 0) || remaining() < 0) return overBudget();

	const { query } = buildKbPackQuery(diff);
	if (!query)
		return noPack(
			"empty_diff",
			"KB pack skipped (empty_diff): the diff names no files or added lines",
		);

	const cwd = deps.cwd ?? process.cwd();
	const env = deps.env ?? process.env;
	const dbPath = deps.dbPath ?? indexDbPath(deps.kbDir ?? defaultKbDir(cwd, env));

	const readState = deps.readState ?? readBuildState;
	let state: { buildSha: string; builtAt: string; model: string } | null;
	try {
		state = readState(dbPath);
	} catch {
		state = null;
	}
	if (state === null) {
		return noPack(
			"index_missing",
			`KB pack unavailable (index_missing): no unified-index build state at ${dbPath}`,
		);
	}
	if (remaining() < 0) return overBudget();

	let client = deps.embed;
	if (!client) {
		try {
			client = createEmbedClient(resolveEmbedConfig(env), {
				timeoutMs: deps.embedTimeoutMs ?? KB_PACK_BUDGET_MS,
				maxRetries: 0,
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return noPack("embed_error", `KB pack unavailable (embed_error): ${detail}`);
		}
	}
	let vectors: number[][];
	try {
		const timeoutMs = Math.min(deps.embedTimeoutMs ?? KB_PACK_BUDGET_MS, Math.max(0, remaining()));
		const result = await withBudget(
			client.embedBatch([query], { timeoutMs }),
			Math.max(0, remaining()),
			new Error(`KB pack budget of ${budgetMs}ms exhausted during the review query embed`),
		);
		vectors = result.vectors;
	} catch (error) {
		if (error instanceof Error && error.message.includes("KB pack budget")) {
			return noPack("budget_exceeded", error.message);
		}
		const detail = error instanceof Error ? error.message : String(error);
		return noPack("embed_error", `KB pack unavailable (embed_error): ${detail}`);
	}
	const vector = vectors[0];
	if (
		!vector ||
		vector.length === 0 ||
		vector.some((value) => typeof value !== "number" || !Number.isFinite(value))
	) {
		return noPack(
			"embed_error",
			"KB pack unavailable (embed_error): the review query embedding is empty",
		);
	}
	if (remaining() < 0) return overBudget();

	const search = deps.search ?? queryUnifiedIndex;
	let paths: { path: string; score: number }[];
	try {
		const searched = search(dbPath, vector, maxChunks + KB_PACK_OVERFETCH);
		paths = searched.paths;
	} catch {
		return noPack(
			"index_missing",
			`KB pack unavailable (index_missing): the unified index at ${dbPath} is absent or unreadable`,
		);
	}
	const cited = paths
		.filter(
			(entry) =>
				typeof entry.path === "string" &&
				entry.path.length > 0 &&
				typeof entry.score === "number" &&
				Number.isFinite(entry.score),
		)
		.slice(0, maxChunks);
	if (cited.length === 0) {
		return noPack("no_hits", "KB pack empty (no_hits): the unified index returned no cited paths");
	}
	const buildSha = state.buildSha.trim() ? state.buildSha : "unknown";
	const kb: EmberKbContext = {
		chunks: cited.map((entry) => ({ path: entry.path, score: entry.score })),
		buildSha,
		builtAt: state.builtAt,
		...(state.model ? { model: state.model } : {}),
	};
	return { pack: kb, truncated: Math.max(0, paths.length - cited.length), cause: null };
}
