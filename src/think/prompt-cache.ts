// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Prompt-cache engineering (Ultrathink 40 feature 17). Pure: no
 * I/O, deterministic.
 *
 * Provider prompt caches pay off when a prompt's PREFIX is stable
 * across runs: the same bytes in the same order, with everything
 * volatile pushed behind the stable part. This module owns the
 * three primitives:
 *
 *   - STRUCTURE: a prompt is assembled as stable segments first,
 *     volatile segments last — the assembly order IS the cache
 *     strategy, and it is explicit in the call, not emergent.
 *   - LINT: volatile content found inside the stable prefix
 *     (timestamps, session ids, uuid-shaped tokens) is flagged —
 *     one volatile byte in the prefix invalidates the whole
 *     cached prefix behind it.
 *   - REPORT: per-run cache hit rates from the provider usage
 *     records, aggregated honestly — a run with no cache data
 *     reports null, never a fabricated zero.
 */

export interface StructuredPrompt {
	/** The stable prefix: byte-identical across runs of the same prompt family. */
	prefix: string;
	/** The volatile suffix: everything run-specific. */
	suffix: string;
	/** prefix + suffix, ready to send. */
	text: string;
}

/** Assemble a prompt cache-first: stable segments in order, then volatile ones. */
export function structurePrompt(
	stableSegments: readonly string[],
	volatileSegments: readonly string[],
): StructuredPrompt {
	const prefix = stableSegments.filter((segment) => segment.length > 0).join("\n");
	const suffix = volatileSegments.filter((segment) => segment.length > 0).join("\n");
	const parts = [prefix, suffix].filter((part) => part.length > 0);
	return { prefix, suffix, text: parts.join("\n") };
}

const VOLATILE_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
	{ pattern: /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/, label: "a timestamp" },
	{ pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, label: "a uuid" },
	{ pattern: /\bsession[-_ ]?id\b/i, label: "a session id reference" },
	{ pattern: /\b\d{10,}\b/, label: "an epoch or long numeric id" },
];

export interface PrefixFinding {
	label: string;
	excerpt: string;
}

/** Flag volatile content sitting inside what is supposed to be the stable prefix. */
export function lintStablePrefix(prefix: string): PrefixFinding[] {
	const findings: PrefixFinding[] = [];
	for (const { pattern, label } of VOLATILE_PATTERNS) {
		const hit = pattern.exec(prefix);
		if (hit) {
			findings.push({ label, excerpt: hit[0].slice(0, 40) });
		}
	}
	return findings;
}

export interface CacheUsageRecord {
	runId: string;
	/** Tokens read from the provider cache on this run; null when the provider reported none. */
	cacheReadTokens: number | null;
	/** Total input tokens on this run. */
	inputTokens: number;
}

export interface CacheReport {
	perRun: { runId: string; hitRate: number | null }[];
	/** Aggregate over runs that reported cache data; null when none did. */
	overallHitRate: number | null;
	runsWithData: number;
	runsTotal: number;
}

/** Per-run and aggregate cache hit rates, from provider usage records. */
export function cacheReport(records: readonly CacheUsageRecord[]): CacheReport {
	const perRun = records.map((record) => ({
		runId: record.runId,
		hitRate:
			record.cacheReadTokens === null || record.inputTokens === 0
				? null
				: Math.round((record.cacheReadTokens / record.inputTokens) * 1000) / 1000,
	}));
	const withData = records.filter((r) => r.cacheReadTokens !== null && r.inputTokens > 0);
	const overallHitRate =
		withData.length === 0
			? null
			: Math.round(
					(withData.reduce((sum, r) => sum + (r.cacheReadTokens ?? 0), 0) /
						withData.reduce((sum, r) => sum + r.inputTokens, 0)) *
						1000,
				) / 1000;
	return { perRun, overallHitRate, runsWithData: withData.length, runsTotal: records.length };
}
