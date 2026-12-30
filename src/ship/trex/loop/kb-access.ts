// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * TREX KB access (Ultrathink Continuum Upgrade W6, ULTRATHINK-166): the
 * path-scoped, size-capped, freshness-recorded KB read the TREX loop
 * assembles beside a fixer session.
 *
 * The read itself is the KB read interface's (`src/kb/read-interface.ts`,
 * built in W3 for exactly this consumer): this module is the thinnest
 * adapter over `queryKb`. It derives the query parts from the run's
 * error files (path scope, via the review side's own `deriveKbParts`),
 * queries each part, and folds the results into one bounded record.
 * Freshness is the interface's own verdict, carried verbatim per part -
 * never restated, never rounded up.
 *
 * Advisory by construction (the programme's settled default): a missing
 * or unreachable KB is a recorded status, never a failure - TREX
 * proceeds on the diff alone. This module never throws, and it is
 * read-only by construction: KB writes stay with ingestion and the
 * incremental module.
 *
 * Posture: wiki text is model-written and untrusted. The read interface
 * sanitises every excerpt; the record built here is structured data on
 * the loop artefact only. It is NOT carried to the fixer session: the
 * estate's posture for KB context is recorded, not fed (the review
 * side's Phase 3 precedent in src/ship/kb-context.ts), and feeding is a
 * later, separately-decided step. The fixer prompt likewise keeps its
 * IDs-and-command-only shape (see fixer.ts).
 *
 * Provenance: the query path fetches the snapshot from the repo's
 * `openwiki` branch on origin (src/wiki/query.ts `loadWiki`) - never
 * from the checkout's working tree. The scope's cwd supplies only the
 * git context for that fetch. The freshness verdict is the load's own,
 * computed over origin refs; it is recorded verbatim and is not a host
 * attestation of the wiki's content, which stays untrusted.
 */
import type { KbQueryResult } from "../../../kb/read-interface.ts";
import { deriveKbParts } from "../../kb-context.ts";

/** Total hits a TREX KB context may carry, across all parts. */
const TREX_KB_MAX_HITS = 12;
/** Total excerpt characters a TREX KB context may carry, across all hits. */
const TREX_KB_MAX_CHARS = 6_000;
/** Per-part query limit handed to the read interface. */
const TREX_KB_PART_LIMIT = 4;

/** The read interface's query function shape (its `deps` seam is not TREX's concern). */
export type TrexKbQueryFn = (input: {
	repoDir: string;
	topic: string;
	limit?: number;
	env?: Record<string, string | undefined>;
}) => Promise<KbQueryResult>;

/** One KB page in a TREX context: identity, score, bounded excerpt (already sanitised by the interface). */
export type TrexKbHit = Pick<
	KbQueryResult["hits"][number],
	"file" | "module" | "score" | "excerpt"
>;

/** One path-scoped part of a TREX KB context, with the interface's freshness verdict verbatim. */
export interface TrexKbPartContext {
	part: string;
	files: readonly string[];
	/** The interface's freshness for this part's snapshot; null when the query itself failed (see `error`). */
	freshness: KbQueryResult["freshness"] | null;
	/** The query failure's message when `freshness` is null; the part contributes no hits. */
	error?: string;
	hits: readonly TrexKbHit[];
}

/**
 * The complete KB context record for one TREX run: provenance first,
 * then the parts. `missing` = no part's wiki could be read at all;
 * `empty` = the KB answered but no page matched the scope (or there was
 * no scope); `present` = at least one hit. Advisory in every state.
 */
export interface TrexKbContext {
	kind: "trex-kb-context";
	/**
	 * Where the snapshot comes from, by the query path's contract: the
	 * repo's `openwiki` branch on origin, fetched at query time - never
	 * the checkout's working tree.
	 */
	snapshotSource: "origin-openwiki";
	/** The read interface contract version the hits came through; null when nothing was queried. */
	interfaceVersion: string | null;
	status: "present" | "empty" | "missing";
	/** Why the context is not `present`, when a single sentence says it (no scope, query failure). */
	reason?: string;
	parts: readonly TrexKbPartContext[];
	totalHits: number;
	totalChars: number;
	/** True when the size caps dropped at least one hit the queries returned. */
	truncated: boolean;
}

/**
 * The loop's KB seam: given the run's scope, produce its KB context.
 * Returning undefined declines (the run records no context); a context
 * with status `missing` records that the KB was consulted and absent.
 * Implementations must not throw - `createTrexKbAccess` never does.
 */
export type TrexKbAccess = (scope: {
	repo: string;
	cwd: string;
	files: readonly string[];
}) => Promise<TrexKbContext | undefined>;

/**
 * Assembles one TREX KB context from the read interface. Never throws:
 * a part whose query fails is recorded with `freshness: null` and the
 * failure's message, and contributes no hits.
 */
async function fetchTrexKbContext(
	input: {
		repo: string;
		repoDir: string;
		files: readonly string[];
		env?: Record<string, string | undefined>;
	},
	deps: { queryKb: TrexKbQueryFn },
): Promise<TrexKbContext> {
	const parts = deriveKbParts(input.files);
	if (parts.length === 0) {
		return {
			kind: "trex-kb-context",
			snapshotSource: "origin-openwiki",
			interfaceVersion: null,
			status: "empty",
			reason: "no scoped files",
			parts: [],
			totalHits: 0,
			totalChars: 0,
			truncated: false,
		};
	}
	const partContexts: TrexKbPartContext[] = [];
	let interfaceVersion: string | null = null;
	let totalHits = 0;
	let totalChars = 0;
	let truncated = false;
	for (const part of parts) {
		let result: KbQueryResult;
		try {
			result = await deps.queryKb({
				repoDir: input.repoDir,
				topic: part.part,
				limit: TREX_KB_PART_LIMIT,
				...(input.env !== undefined ? { env: input.env } : {}),
			});
		} catch (error) {
			partContexts.push({
				part: part.part,
				files: part.files,
				freshness: null,
				error: error instanceof Error ? error.message : String(error),
				hits: [],
			});
			continue;
		}
		interfaceVersion ??= result.interfaceVersion;
		const hits: TrexKbHit[] = [];
		for (const hit of result.hits) {
			if (totalHits >= TREX_KB_MAX_HITS || totalChars + hit.excerpt.length > TREX_KB_MAX_CHARS) {
				truncated = true;
				break;
			}
			hits.push({ file: hit.file, module: hit.module, score: hit.score, excerpt: hit.excerpt });
			totalHits += 1;
			totalChars += hit.excerpt.length;
		}
		if (hits.length < result.hits.length) truncated = true;
		partContexts.push({ part: part.part, files: part.files, freshness: result.freshness, hits });
	}
	const anyReadable = partContexts.some(
		(part) => part.freshness !== null && part.freshness.status !== "missing",
	);
	const status: TrexKbContext["status"] =
		totalHits > 0 ? "present" : anyReadable ? "empty" : "missing";
	return {
		kind: "trex-kb-context",
		snapshotSource: "origin-openwiki",
		interfaceVersion,
		status,
		...(status === "missing"
			? { reason: "no part's wiki could be read" }
			: status === "empty"
				? { reason: "no page matched the scoped parts" }
				: {}),
		parts: partContexts,
		totalHits,
		totalChars,
		truncated,
	};
}

let defaultQueryKbPromise: Promise<TrexKbQueryFn> | undefined;

/** The production query binding: the read interface, loaded lazily so seam-only consumers never pull the wiki path in. */
function defaultQueryKb(): Promise<TrexKbQueryFn> {
	defaultQueryKbPromise ??= import("../../../kb/read-interface.ts")
		.then((mod) => mod.queryKb)
		.catch((error: unknown) => {
			// A rejected import must not poison the process: clear the
			// cache so the next call retries the import (review F-3).
			defaultQueryKbPromise = undefined;
			throw error;
		});
	return defaultQueryKbPromise;
}

/** A `missing` context with a reason: the advisory record of a KB that could not be consulted at all. */
export function trexKbMissingContext(reason: string): TrexKbContext {
	return {
		kind: "trex-kb-context",
		snapshotSource: "origin-openwiki",
		interfaceVersion: null,
		status: "missing",
		reason,
		parts: [],
		totalHits: 0,
		totalChars: 0,
		truncated: false,
	};
}

/**
 * The production TREX KB access: the scope's checkout is the KB's repo
 * dir (the wiki snapshot rides the checkout, per the query path's own
 * contract). Advisory end to end - any failure inside the assembly is
 * a recorded `missing` context, never a throw into the loop.
 */
export function createTrexKbAccess(deps: { queryKb?: TrexKbQueryFn } = {}): TrexKbAccess {
	return async (scope) => {
		try {
			const queryKb = deps.queryKb ?? (await defaultQueryKb());
			return await fetchTrexKbContext(
				{ repo: scope.repo, repoDir: scope.cwd, files: scope.files },
				{ queryKb },
			);
		} catch (error) {
			return trexKbMissingContext(error instanceof Error ? error.message : String(error));
		}
	};
}

/** One host-side line naming what the KB gave a run, for the loop's transition record. */
export function summarizeTrexKbContext(context: TrexKbContext): string {
	if (context.status !== "present")
		return `KB context ${context.status} (${context.reason ?? "no hits"})`;
	const stale = context.parts.some((part) => part.freshness?.status === "stale");
	return `KB context present: ${context.totalHits} hit(s) across ${context.parts.length} part(s), freshness ${stale ? "stale" : "fresh"}${context.truncated ? ", capped" : ""}`;
}
