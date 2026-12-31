// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * One HITL card service (Ultrathink 40 feature 34). Pure: no I/O,
 * deterministic.
 *
 * Three surfaces raise questions a human must decide — Ultrathink
 * questions, Core blocks, and Realm gates — and they used to be
 * three different shapes in three different places. This module
 * is the single card MODEL they all map onto: one card shape,
 * whatever raised it, carrying the question, the default it takes
 * if nobody answers, and its source. And the write-back is the
 * point: every ruling on a card converts into a PRECEDENT record
 * in feature 10's shape, so a question settled once — on any
 * surface — is a question the estate never has to ask twice.
 *
 * The rendering and delivery of cards belongs to the host's card
 * surface; this module owns the model and the write-back, which
 * are the parts that must not drift between surfaces.
 */
import type { Ruling } from "./precedent.ts";

export type CardSource = "ultrathink-question" | "core-block" | "realm-gate";

export interface HitlCard {
	id: string;
	source: CardSource;
	/** The question, in plain language, consequence first. */
	question: string;
	/** The answer the work takes when nobody answers — a card with no default is a blocker in costume. */
	defaultAnswer: string;
	/** The programme or context the card belongs to (the precedent scope, on write-back). */
	scope?: string;
	raisedAt: string;
}

export interface CardRuling {
	cardId: string;
	/** The ruling as the human gave it. */
	ruling: string;
	ruledBy: string;
	ruledAt: string;
}

/**
 * Convert a card ruling into a precedent record (feature 10's
 * Ruling shape). The question key is the card's source-qualified
 * id family: `card:<source>` — precedent consults it by key, so a
 * settled Core block and a settled Realm gate never blur into one
 * another's precedents.
 */
export function rulingToPrecedent(card: HitlCard, ruling: CardRuling): Ruling {
	return {
		questionKey: `card:${card.source}`,
		question: card.question,
		ruling: ruling.ruling,
		ruledBy: ruling.ruledBy,
		ruledAt: ruling.ruledAt,
		...(card.scope !== undefined ? { scope: card.scope } : {}),
	};
}

/** Group a card queue by source for the one surface that renders them all. */
export function groupCards(cards: readonly HitlCard[]): Record<CardSource, HitlCard[]> {
	const groups: Record<CardSource, HitlCard[]> = {
		"ultrathink-question": [],
		"core-block": [],
		"realm-gate": [],
	};
	for (const card of cards) groups[card.source].push(card);
	return groups;
}
