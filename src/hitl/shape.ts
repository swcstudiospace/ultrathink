// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Decision-shape dedup for HTIL: fingerprint a question by the decision, its
 * options and its context (impact) class — never by node, id or answer — and
 * propose (never apply) inheritance of a prior answer for a repeat shape.
 *
 * Inheritance is a proposal only: the human confirms or overrides, and
 * high-impact classes (U2: `data`, `ship`, `spend`, `identity`) never inherit
 * at all — they are always asked fresh. Only decisions with a U2 provenance
 * (`jev`, `default`, `local-rubric`) participate as priors.
 */
import { isDecisionProvenance } from "../decisions/provenance.ts";
import type { ImpactClass } from "../decisions/ledger.ts";

/** The high-impact classes that are never inherited: they are always asked fresh. */
export const HIGH_IMPACT_CLASSES: readonly ImpactClass[] = ["data", "ship", "spend", "identity"];

/** True for the impact classes that refuse inheritance. */
export function isHighImpactClass(impactClass: string | undefined): boolean {
	return impactClass !== undefined && HIGH_IMPACT_CLASSES.includes(impactClass as ImpactClass);
}

/** A question reduced to the fields that make its decision shape. Ids, node ids and answers are never part of it. */
export interface HitlShapeInput {
	question: string;
	options?: readonly (string | { label: string })[];
	/** Context class of the decision; the U2 `ImpactClass` when known. */
	impactClass?: string;
	/** Alias for `impactClass` at call sites that name it a context class. */
	contextClass?: string;
	blocking?: boolean;
}

/** One prior answer a repeat shape may inherit from. `question`/`shapeFingerprint` prove the shape; a bare
 * `{nodeId, answer}` entry is taken to be same-shape already (the caller filtered it). */
export interface AnsweredPrior {
	nodeId: string;
	answer: string;
	question?: string;
	options?: readonly (string | { label: string })[];
	impactClass?: string;
	contextClass?: string;
	blocking?: boolean;
	shapeFingerprint?: string;
	/** U2 provenance of the prior decision; when present, only `jev`/`default`/`local-rubric` participate. */
	provenance?: unknown;
}

/** A proposal to inherit a prior answer. `inherit: true` still requires a human confirm — never automatic. */
export interface InheritanceProposal {
	inherit: boolean;
	priorNodeId?: string;
	priorAnswer?: string;
}

function normalize(text: string): string {
	return text
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[?.!:;,\s]+$/, "");
}

function contextClassOf(input: HitlShapeInput): string {
	return normalize(input.impactClass ?? input.contextClass ?? "other") || "other";
}

function optionLabels(input: HitlShapeInput): string[] {
	return (input.options ?? []).map((option) =>
		normalize(typeof option === "string" ? option : option.label),
	);
}

/** FNV-1a over the canonical shape string: deterministic across runs, independent of node, id and answer. */
function fnv1a(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

/**
 * The fingerprint of a question's decision shape: normalized decision text,
 * option labels in order, context class and blocking bit. Two questions at
 * different nodes with the same decision, options and class share a
 * fingerprint; a different decision, option set or class does not.
 */
export function shapeFingerprint(question: string | HitlShapeInput): string {
	const input: HitlShapeInput = typeof question === "string" ? { question } : question;
	const canonical = [
		normalize(input.question),
		optionLabels(input).join("\u0001"),
		contextClassOf(input),
		input.blocking ? "blocking" : "open",
	].join("\n");
	return `shape-${fnv1a(canonical)}`;
}

/**
 * Propose inheritance of the most recent same-shape prior answer. Returns
 * `{ inherit: false }` when the question is high-impact, no same-shape prior
 * exists, or every prior lacks a participating provenance. A `true` proposal
 * is never applied on its own: {@link resolveInheritance} records the human's
 * confirm or override.
 */
export function proposeInheritance(
	question: string | HitlShapeInput,
	answered: readonly AnsweredPrior[],
): InheritanceProposal {
	const input: HitlShapeInput = typeof question === "string" ? { question } : question;
	if (isHighImpactClass(input.impactClass ?? input.contextClass)) return { inherit: false };
	const fingerprint = shapeFingerprint(input);
	const candidates = answered.filter((prior) => {
		if (!prior.nodeId.trim() || !prior.answer.trim()) return false;
		if (prior.provenance !== undefined && !isDecisionProvenance(prior.provenance)) return false;
		if (prior.shapeFingerprint !== undefined) return prior.shapeFingerprint === fingerprint;
		if (prior.question !== undefined) {
			return (
				shapeFingerprint({
					question: prior.question,
					options: prior.options,
					impactClass: prior.impactClass,
					contextClass: prior.contextClass,
					blocking: prior.blocking,
				}) === fingerprint
			);
		}
		return true;
	});
	const prior = candidates[candidates.length - 1];
	if (!prior) return { inherit: false };
	return { inherit: true, priorNodeId: prior.nodeId, priorAnswer: prior.answer };
}

/** The outcome of the human's inheritance decision: the confirmed prior answer, or the fresh override. */
export interface InheritanceResolution {
	answer?: string;
	inherited: boolean;
}

/**
 * Record a confirm or an override of a proposal. `confirmed: true` takes the
 * prior answer; otherwise `overrideAnswer` is the fresh answer. Without a
 * proposal there is nothing to inherit, so the override stands on its own.
 */
export function resolveInheritance(
	proposal: InheritanceProposal,
	confirmed: boolean,
	overrideAnswer?: string,
): InheritanceResolution {
	const override = overrideAnswer?.trim() || undefined;
	if (!proposal.inherit || proposal.priorAnswer === undefined) {
		return { inherited: false, answer: override };
	}
	if (confirmed) return { inherited: true, answer: proposal.priorAnswer };
	return { inherited: false, answer: override };
}
