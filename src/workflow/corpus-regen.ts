// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Live conformance corpus regeneration (Ultrathink 40 feature
 * 28). Pure: no I/O, deterministic.
 *
 * The conformance corpus (conformance-corpus.ts) is seeded from
 * the reference FSM's state matrix. Seeds go stale as surfaces
 * evolve; this module regenerates the corpus from LIVE TRAFFIC —
 * the transition walks real runs actually took, supplied by the
 * caller from the loop's recorded transitions. Regeneration is a
 * merge with provenance, not a replacement:
 *
 *   - walks the live traffic took join the corpus as cases,
 *     marked with their source and first-seen record;
 *   - seed cases no live walk has ever taken are KEPT but marked
 *     unexercised — an untested legal walk is information, not
 *     rubbish;
 *   - live walks the seed does not know are reported as NEW
 *     SURFACE: the FSM grew, and the corpus says so out loud.
 *
 * The traffic feed itself (the host's recorded transitions) is
 * the caller's seam; this module owns the merge arithmetic.
 */

export interface CorpusCase {
	/** The walk: state names in order. */
	walk: string[];
	origin: "seed" | "live";
	/** For live cases: the record the walk was first seen in. */
	source?: string;
	/** How many live records took this walk. */
	observations: number;
}

export interface LiveWalk {
	walk: string[];
	/** The record this walk was observed in (a run id, a receipt). */
	source: string;
}

export interface RegenReport {
	cases: CorpusCase[];
	seedCases: number;
	liveCases: number;
	/** Seed cases no live walk has taken — kept, marked by their zero observations. */
	unexercisedSeedCases: number;
	/** Live walks the seed never contained: the surface grew. */
	newSurfaceWalks: string[];
	summary: string;
}

function walkKey(walk: readonly string[]): string {
	// Length-prefixed: state names may contain any separator, so a
	// plain join would let ["a>b", "c"] and ["a", "b>c"] collide
	// into one key and merge two different walks into one case.
	return walk.map((state) => `${state.length}:${state}`).join("|");
}

/** Regenerate the corpus: merge live walks into the seed corpus with provenance. */
export function regenerateCorpus(
	seed: readonly CorpusCase[],
	live: readonly LiveWalk[],
): RegenReport {
	const byKey = new Map<string, CorpusCase>();
	for (const seedCase of seed) {
		const key = walkKey(seedCase.walk);
		const existing = byKey.get(key);
		if (existing) {
			// Duplicate seed walks merge, observations summed — never
			// a silent last-wins that loses a recorded count.
			existing.observations += seedCase.observations;
		} else {
			// The seed's own recorded observations are the starting
			// count; live traffic adds to them, never resets them.
			byKey.set(key, { ...seedCase, origin: "seed" });
		}
	}
	const newSurfaceWalks: string[] = [];
	for (const liveWalk of live) {
		const key = walkKey(liveWalk.walk);
		const existing = byKey.get(key);
		if (existing) {
			existing.observations += 1;
		} else {
			byKey.set(key, {
				walk: [...liveWalk.walk],
				origin: "live",
				source: liveWalk.source,
				observations: 1,
			});
			newSurfaceWalks.push(key);
		}
	}
	const cases = [...byKey.values()].sort((a, b) => walkKey(a.walk).localeCompare(walkKey(b.walk)));
	const seedCases = cases.filter((c) => c.origin === "seed").length;
	const liveCases = cases.filter((c) => c.origin === "live").length;
	const unexercisedSeedCases = cases.filter(
		(c) => c.origin === "seed" && c.observations === 0,
	).length;
	return {
		cases,
		seedCases,
		liveCases,
		unexercisedSeedCases,
		newSurfaceWalks,
		summary: `corpus regenerated: ${cases.length} case(s) (${seedCases} seed, ${liveCases} from live traffic), ${unexercisedSeedCases} seed case(s) never exercised live, ${newSurfaceWalks.length} new-surface walk(s)`,
	};
}
