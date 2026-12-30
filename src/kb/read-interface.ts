// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * read-interface.ts, the KB read interface (Ultrathink Continuum
 * Upgrade W3, ULTRATHINK-163).
 *
 * The KB's query path already exists (`src/wiki/query.ts`: load a
 * repo's wiki snapshot, rank its pages against a topic). What TREX
 * (W6) and the Omp UI (W7) need is a stable, read-only surface over
 * it that neither reaches into the query module's internals nor
 * restates its ranking, this module is that surface: the thinnest
 * adapter over `loadWiki` + `topicTerms`/`scorePage`, with the one
 * addition consumers cannot derive for themselves after the fact,
 * freshness: every result carries the snapshot's provenance (wiki
 * sha/at, main sha/at, the load's own verdict, and whether the load
 * was a stale fetch or was truncated), so a consumer can see how old
 * what it is reading is, in the result shape itself.
 *
 * Read-only by construction: the adapter exposes no write, sync or
 * generation path, and none is planned on this interface, KB writes
 * stay with the lifecycle module. Consumers pin
 * `KB_READ_INTERFACE_VERSION`; the result shape changes only with a
 * version bump.
 *
 * `kbConnection` serves consumers that need the connection and its
 * freshness without a topic (the Omp UI's OpenWiki display, W7): the
 * same load and the same freshness, with the hits left out.
 */
import {
	loadWiki,
	sanitizeUntrusted,
	scorePage,
	topicTerms,
	type WikiSnapshot,
} from "../wiki/query.ts";

/** The read interface contract version. Consumers (TREX W6, Omp UI W7) pin this. */
export const KB_READ_INTERFACE_VERSION = "1.0.0";

/** Hit bounds: a query returns at most this many pages, whatever the caller asks for. */
export const KB_READ_MAX_HITS = 25;
const DEFAULT_HITS = 8;
const EXCERPT_CHARS = 400;

/**
 * How fresh the KB behind a result is. `missing` = no readable wiki
 * for the repo at all; `stale` = a wiki was read but it is behind
 * main, the fetch fell back to a stale copy, or the corpus was
 * truncated; `fresh` = the load's own verdict says the wiki stands
 * at main. The raw verdict and both heads ride along so a consumer
 * never has to trust the summary alone.
 */
export interface KbFreshness {
	status: "fresh" | "stale" | "missing";
	/** The query path's own verdict string, verbatim; null when there is no snapshot. */
	verdict: string | null;
	wikiSha: string | null;
	wikiAt: string | null;
	mainSha: string | null;
	mainAt: string | null;
	/** True when the snapshot came from a stale fetch fallback. */
	staleFetch: boolean;
	/** The fetch error the load recorded, when one did. */
	fetchError: string | null;
	/** True when the page load stopped at its deadline with a partial corpus. */
	truncated: boolean;
}

/** One ranked KB page: identity, score, the sources it cites, and a bounded excerpt. */
interface KbQueryHit {
	file: string;
	module: string;
	score: number;
	sources: readonly string[];
	usedBy: readonly string[];
	excerpt: string;
}

/** The result of one KB read: provenance first, then the hits. */
export interface KbQueryResult {
	interfaceVersion: string;
	repo: string;
	topic: string;
	freshness: KbFreshness;
	hits: KbQueryHit[];
}

export interface KbReadDeps {
	/** Loader seam: production is the wiki query path's `loadWiki`; tests inject a fake snapshot. */
	loadWiki?: typeof loadWiki;
}

function freshnessOf(snapshot: WikiSnapshot | null): KbFreshness {
	if (snapshot === null) {
		return {
			status: "missing",
			verdict: null,
			wikiSha: null,
			wikiAt: null,
			mainSha: null,
			mainAt: null,
			staleFetch: false,
			fetchError: null,
			truncated: false,
		};
	}
	const status: KbFreshness["status"] =
		snapshot.staleFetch || snapshot.truncated || snapshot.verdict !== "fresh" ? "stale" : "fresh";
	return {
		status,
		verdict: snapshot.verdict,
		wikiSha: snapshot.wikiSha,
		wikiAt: snapshot.wikiAt,
		mainSha: snapshot.mainSha,
		mainAt: snapshot.mainAt,
		staleFetch: snapshot.staleFetch,
		fetchError: snapshot.fetchError,
		truncated: snapshot.truncated,
	};
}

/**
 * Queries one repo's KB for a topic. Never throws for a missing or
 * unreadable wiki, that is a `missing` freshness with no hits, the
 * same answer the query path itself gives. The excerpt is passed
 * through the query path's untrusted-content sanitiser, as every
 * other KB consumer does: wiki text is model-written and untrusted.
 */
export async function queryKb(
	input: {
		repoDir: string;
		topic: string;
		limit?: number;
		env?: Record<string, string | undefined>;
	},
	deps: KbReadDeps = {},
): Promise<KbQueryResult> {
	const load = deps.loadWiki ?? loadWiki;
	const snapshot = await load(input.repoDir, input.env ?? process.env);
	const requested = input.limit;
	const limit = Math.min(
		Math.max(
			1,
			typeof requested === "number" && Number.isFinite(requested)
				? Math.floor(requested)
				: DEFAULT_HITS,
		),
		KB_READ_MAX_HITS,
	);
	const terms = topicTerms(input.topic);
	const hits: KbQueryHit[] =
		snapshot === null
			? []
			: snapshot.pages
					.map((page) => ({ page, score: scorePage(page, terms) }))
					.filter(({ score }) => score > 0)
					.sort((a, b) => b.score - a.score)
					.slice(0, limit)
					.map(({ page, score }) => ({
						file: page.file,
						module: page.module,
						score,
						sources: page.sources,
						usedBy: page.usedBy,
						excerpt: sanitizeUntrusted(page.body).slice(0, EXCERPT_CHARS),
					}));
	return {
		interfaceVersion: KB_READ_INTERFACE_VERSION,
		repo: snapshot?.repo ?? input.repoDir,
		topic: input.topic,
		freshness: freshnessOf(snapshot),
		hits,
	};
}

/** The KB connection as a display needs it: whether a wiki was readable at all, and how fresh it is. */
export interface KbConnection {
	interfaceVersion: string;
	repo: string;
	/** True when a wiki snapshot was readable; false is the `missing` freshness, with no wiki behind it. */
	connected: boolean;
	freshness: KbFreshness;
}

/**
 * Probes one repo's KB connection and freshness without a topic: the
 * load `queryKb` makes, with the hits left out. Never throws for a
 * missing or unreadable wiki, that is `connected: false` with the
 * `missing` freshness, the same answer the query path itself gives.
 */
export async function kbConnection(
	input: { repoDir: string; env?: Record<string, string | undefined> },
	deps: KbReadDeps = {},
): Promise<KbConnection> {
	const load = deps.loadWiki ?? loadWiki;
	const snapshot = await load(input.repoDir, input.env ?? process.env);
	return {
		interfaceVersion: KB_READ_INTERFACE_VERSION,
		repo: snapshot?.repo ?? input.repoDir,
		connected: snapshot !== null,
		freshness: freshnessOf(snapshot),
	};
}
