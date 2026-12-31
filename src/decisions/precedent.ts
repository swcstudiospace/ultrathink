// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Precedent-aware decisions (Ultrathink 40 feature 10). Pure: no
 * I/O, deterministic.
 *
 * Before Jev (or any decision path) asks a question, the recorded
 * rulings are consulted: a question that has already been settled
 * is answered FROM PRECEDENT and never re-asked. Two match grades:
 *
 *   - EXACT: the same question key and the same normalised question
 *     text — the settled ruling applies verbatim.
 *   - SIMILAR: the same question key and a high term overlap — the
 *     ruling is offered as precedent with its similarity printed;
 *     the caller decides whether it settles this instance (the
 *     default posture: similar precedent is surfaced, not silently
 *     applied).
 *
 * Every consultation is logged in the result — consulted, hit or
 * miss — so "we never re-ask settled questions" is auditable, not
 * asserted. The rulings corpus is supplied by the caller (the
 * Substrate recorded-rulings source maps onto this shape); this
 * module owns the matching, not the storage.
 *
 * COMPOSITION WITH COST ROUTING (feature 11): precedent is
 * consulted FIRST. An exact hit is the owner's own prior ruling on
 * this very question — it settles the question, and routing it to
 * the frontier for a second opinion would be exactly the re-ask
 * this feature exists to prevent. Routing governs the questions
 * precedent does NOT settle: misses (and similar hits the caller
 * declines) go through blast-radius routing before anyone is
 * asked. The two modules are deliberately separate so each
 * contract stays auditable on its own.
 */

/** One recorded ruling: a question that was asked once and settled. */
export interface Ruling {
	/** The decision point's key (e.g. the Jev question keys in questions.ts). */
	questionKey: string;
	/** The question as asked, verbatim. */
	question: string;
	/** The ruling that settled it, verbatim. */
	ruling: string;
	/** Who ruled it (owner, gate, session) — precedent carries its authority. */
	ruledBy: string;
	/** ISO date of the ruling. */
	ruledAt: string;
	/** Scope the ruling was given in; a ruling never silently escapes its scope. */
	scope?: string;
}

export interface PrecedentHit {
	ruling: Ruling;
	grade: "exact" | "similar";
	/** 1 for exact; the Jaccard term overlap for similar. */
	similarity: number;
}

export interface PrecedentConsultation {
	questionKey: string;
	consulted: true;
	hit: PrecedentHit | null;
	/** The line the audit record carries, whichever way it went. */
	auditLine: string;
}

/** Term-overlap at or above this is a SIMILAR precedent. */
export const PRECEDENT_SIMILARITY_BAR = 0.6;

function normalise(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function terms(text: string): Set<string> {
	return new Set(
		normalise(text)
			.split(/[^a-z0-9]+/)
			.filter((t) => t.length >= 3),
	);
}

/**
 * Consult the rulings before asking. Exact beats similar; among
 * similar hits the highest overlap wins, ties broken by the most
 * recent ruling. Scope matches strictly — a ruling given for one
 * programme does not settle another's question by resemblance,
 * and an unscoped query never inherits a scoped ruling.
 */
export function consultPrecedent(
	rulings: readonly Ruling[],
	questionKey: string,
	question: string,
	scope?: string,
): PrecedentConsultation {
	// Scope matches STRICTLY: a scoped ruling is admissible only for
	// a query in the same scope, and an unscoped query admits only
	// unscoped rulings. A caller who omits scope must never inherit
	// a ruling that was given inside one.
	const candidates = rulings.filter((r) => r.questionKey === questionKey && r.scope === scope);
	const wanted = normalise(question);
	let exact: Ruling | null = null;
	for (const ruling of candidates) {
		if (
			normalise(ruling.question) === wanted &&
			(exact === null || ruling.ruledAt > exact.ruledAt)
		) {
			exact = ruling;
		}
	}
	if (exact !== null) {
		return {
			questionKey,
			consulted: true,
			hit: { ruling: exact, grade: "exact", similarity: 1 },
			auditLine: `precedent: EXACT hit — settled ${exact.ruledAt} by ${exact.ruledBy}; not re-asked`,
		};
	}
	const wantedTerms = terms(question);
	let best: PrecedentHit | null = null;
	for (const ruling of candidates) {
		const rulingTerms = terms(ruling.question);
		const shared = [...wantedTerms].filter((t) => rulingTerms.has(t)).length;
		const union = new Set([...wantedTerms, ...rulingTerms]).size;
		const similarity = union === 0 ? 0 : shared / union;
		if (similarity < PRECEDENT_SIMILARITY_BAR) continue;
		if (
			best === null ||
			similarity > best.similarity ||
			(similarity === best.similarity && ruling.ruledAt > best.ruling.ruledAt)
		) {
			best = { ruling, grade: "similar", similarity: Math.round(similarity * 1000) / 1000 };
		}
	}
	return {
		questionKey,
		consulted: true,
		hit: best,
		auditLine: best
			? `precedent: SIMILAR hit (${best.similarity}) — settled ${best.ruling.ruledAt} by ${best.ruling.ruledBy}; surfaced, not silently applied`
			: "precedent: no ruling on record — the question may be asked",
	};
}
