// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Finding cards with snippet evidence (Phase 163; canonical fields Phase 167): every review finding is a
 * structured, hash-verified card - claim, file, lines, exact snippet, snippet hash, impact, optional
 * witness and optional per-finding confidence. A card whose snippet hash does not recompute never
 * reaches a verdict: `verifyFindingCard` invalidates it. `groundFindingCard` is the stronger check:
 * the snippet must equal the checked-out file lines at the reviewed head.
 *
 * Severity is never a freeform string from the model: it is derived from
 * (category, impact, proof) through the typed policy table below. Proof is
 * the evidence type - `static` and `test` evidence count as proven,
 * `llm_assertion` does not and is downgraded one step. Speculative cards are
 * still stored and shown, but separated from the scored findings so they can
 * never enter score math.
 *
 * `parseFindingCards` extends the Phase 158 strict-parser tradition: unknown
 * keys are rejected, an empty claim or impact is rejected, a missing snippet
 * is rejected, and no value is ever invented to fill a gap.
 */
import { createHash } from "node:crypto";

/** The closed set of finding categories. Anything else is rejected. */
const FINDING_CATEGORIES = [
	"correctness",
	"security",
	"performance",
	"maintainability",
	"testing",
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

/** The closed set of severities a card can carry. */
const SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** The closed set of impact levels: the blast radius if the finding is real. */
const IMPACT_LEVELS = ["low", "medium", "high"] as const;
export type ImpactLevel = (typeof IMPACT_LEVELS)[number];

/** How a finding is proven: static analysis, a failing test, or the model's bare assertion. */
const EVIDENCE_TYPES = ["static", "test", "llm_assertion"] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

/** A witness the prover can re-execute: a test file to re-run, or a type obligation to re-check. */
type FindingWitness = { kind: "test"; file: string } | { kind: "type"; file?: string };

/** One review finding: claim + citation + exact snippet + hash + impact, severity derived by policy. */
export interface FindingCard {
	id: string;
	claim: string;
	file: string;
	lines: [number, number];
	snippet: string;
	snippet_hash: string;
	category: FindingCategory;
	severity: Severity;
	impact: ImpactLevel;
	evidence_type: EvidenceType;
	speculative: boolean;
	witness?: FindingWitness;
	confidence?: number;
}

/**
 * Severity policy for proven evidence: `SEVERITY_POLICY[category][impact]`.
 * A typed table, not a model judgment - changing it is a release change.
 */
const SEVERITY_POLICY: Record<FindingCategory, Record<ImpactLevel, Severity>> = {
	correctness: { high: "critical", medium: "high", low: "medium" },
	security: { high: "critical", medium: "high", low: "medium" },
	performance: { high: "high", medium: "medium", low: "low" },
	maintainability: { high: "medium", medium: "low", low: "low" },
	testing: { high: "high", medium: "medium", low: "low" },
};

/** Severity ladder, weakest first; an unproven finding sits one step below its proven severity. */
const SEVERITY_LADDER: readonly Severity[] = ["low", "medium", "high", "critical"];

/**
 * Derive a card's severity from (category, impact, proof). Deterministic and
 * total: proven evidence (`static`, `test`) uses the policy table; an
 * `llm_assertion` is downgraded one step (floor `low`) because nothing has
 * proven it yet.
 *
 * An unmapped (category, impact) combo - reachable only via a runtime cast
 * past the closed-set guards, since the parser rejects anything outside
 * `FINDING_CATEGORIES`/`IMPACT_LEVELS` - is treated as unproven: floored to
 * `low`, never scored above it. This is an explicit branch, not a silent
 * weakening of `SEVERITY_POLICY`.
 */
export function deriveSeverity(
	category: FindingCategory,
	impact: ImpactLevel,
	evidenceType: EvidenceType,
): Severity {
	const proven: Severity | undefined = SEVERITY_POLICY[category][impact];
	// `noUncheckedIndexedAccess` makes indexed lookups `| undefined`; narrow
	// both the policy lookup and the ladder lookup to a total `Severity`.
	if (proven === undefined) return "low";
	if (evidenceType !== "llm_assertion") return proven;
	return SEVERITY_LADDER[Math.max(0, SEVERITY_LADDER.indexOf(proven) - 1)] ?? "low";
}

/**
 * Hash of a snippet citation: sha256 over the canonical tuple
 * `file "\n" start "\n" end "\n" snippet`. Any change to the path, the lines,
 * or one character of the snippet changes the hash.
 */
export function snippetHash(file: string, lines: [number, number], snippet: string): string {
	return createHash("sha256")
		.update([file, String(lines[0]), String(lines[1]), snippet].join("\n"), "utf8")
		.digest("hex");
}

/**
 * Stable identity across rounds: sha256 over file, category and the whitespace-normalized snippet.
 * Lines are excluded so the same finding keeps its key when surrounding code moves it up or down.
 */
export function stableFindingKey(card: Pick<FindingCard, "file" | "category" | "snippet">): string {
	const normalizedSnippet = card.snippet.trim().replace(/\s+/g, " ");
	return createHash("sha256")
		.update([card.file, card.category, normalizedSnippet].join("\n"), "utf8")
		.digest("hex");
}

/** Outcome of verifying a card; a bad hash or any structural violation invalidates it. */
export type CardVerification = { ok: true } | { ok: false; error: string };

function isFindingCategory(value: unknown): value is FindingCategory {
	return typeof value === "string" && (FINDING_CATEGORIES as readonly string[]).includes(value);
}

function isImpactLevel(value: unknown): value is ImpactLevel {
	return typeof value === "string" && (IMPACT_LEVELS as readonly string[]).includes(value);
}

function isEvidenceType(value: unknown): value is EvidenceType {
	return typeof value === "string" && (EVIDENCE_TYPES as readonly string[]).includes(value);
}

function isSeverity(value: unknown): value is Severity {
	return typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);
}

function isValidLines(value: unknown): value is [number, number] {
	if (!Array.isArray(value) || value.length !== 2) return false;
	const [start, end] = value;
	return (
		typeof start === "number" &&
		typeof end === "number" &&
		Number.isInteger(start) &&
		Number.isInteger(end) &&
		start >= 1 &&
		end >= start
	);
}

type WitnessParse = { ok: true; witness?: FindingWitness } | { ok: false; error: string };

function parseFindingWitness(value: unknown): WitnessParse {
	if (value === undefined) return { ok: true };
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ok: false, error: "witness is not a JSON object" };
	}
	const record = value as Record<string, unknown>;
	const unknownKey = Object.keys(record).find((key) => key !== "kind" && key !== "file");
	if (unknownKey !== undefined)
		return { ok: false, error: `witness has unknown key "${unknownKey}"` };
	if (record.file !== undefined && (typeof record.file !== "string" || !record.file.trim())) {
		return { ok: false, error: "witness file is not a non-empty string" };
	}
	if (record.kind === "test") {
		if (typeof record.file !== "string" || !record.file.trim()) {
			return { ok: false, error: "test witness has no file" };
		}
		return { ok: true, witness: { kind: "test", file: record.file } };
	}
	if (record.kind === "type") {
		return {
			ok: true,
			witness:
				typeof record.file === "string" ? { kind: "type", file: record.file } : { kind: "type" },
		};
	}
	return { ok: false, error: 'witness kind is not "test" or "type"' };
}

function isFindingWitness(value: unknown): value is FindingWitness {
	const parsed = parseFindingWitness(value);
	return parsed.ok && parsed.witness !== undefined;
}

function isConfidenceValue(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Verify a card at render time. Rejects a missing or empty snippet, an invalid
 * line range, an unknown category/impact/evidence type, an empty impact, a
 * snippet hash that does not recompute, and a severity that disagrees with the
 * policy table - a stored severity is checked, never trusted.
 */
export function verifyFindingCard(card: FindingCard): CardVerification {
	if (typeof card.file !== "string" || !card.file.trim()) {
		return { ok: false, error: "finding card has no file" };
	}
	if (!isValidLines(card.lines)) {
		return { ok: false, error: "finding card lines are not a valid [start, end] range" };
	}
	if (typeof card.snippet !== "string" || card.snippet.length === 0) {
		return { ok: false, error: "finding card has no snippet" };
	}
	if (!isFindingCategory(card.category)) {
		return { ok: false, error: "finding card category is not in the closed set" };
	}
	if (!isImpactLevel(card.impact)) {
		return { ok: false, error: "finding card impact is empty or unknown" };
	}
	if (!isEvidenceType(card.evidence_type)) {
		return { ok: false, error: "finding card evidence_type is not in the closed set" };
	}
	if (typeof card.speculative !== "boolean") {
		return { ok: false, error: "finding card speculative is not a boolean" };
	}
	if (typeof card.claim !== "string" || !card.claim.trim()) {
		return { ok: false, error: "finding card has no claim" };
	}
	if (card.witness !== undefined && !isFindingWitness(card.witness)) {
		return { ok: false, error: "finding card witness is not a test/type witness" };
	}
	if (card.confidence !== undefined && !isConfidenceValue(card.confidence)) {
		return { ok: false, error: "finding card confidence is not a number 0-1" };
	}
	if (card.snippet_hash !== snippetHash(card.file, card.lines, card.snippet)) {
		return { ok: false, error: "finding card snippet hash does not match its snippet" };
	}
	if (!isSeverity(card.severity)) {
		return { ok: false, error: "finding card severity is not in the closed set" };
	}
	if (card.severity !== deriveSeverity(card.category, card.impact, card.evidence_type)) {
		return { ok: false, error: "finding card severity disagrees with the policy table" };
	}
	return { ok: true };
}

/** Outcome of grounding cards against checkout bytes; the first mismatch names its card. */
export type CardGrounding = { ok: true } | { ok: false; error: string; cardId: string };

/**
 * Ground one card in the checked-out file text at the reviewed head: the card must verify and its
 * snippet must equal the file's [start, end] lines. A fabricated or drifted snippet fails here, so a
 * caller can fail the whole review closed instead of silently dropping the card and raising the score.
 */
export function groundFindingCard(card: FindingCard, fileText: string | undefined): CardGrounding {
	const verification = verifyFindingCard(card);
	if (!verification.ok) return { ok: false, error: verification.error, cardId: card.id };
	if (fileText === undefined) {
		return {
			ok: false,
			error: `finding card file is not in the checkout: ${card.file}`,
			cardId: card.id,
		};
	}
	const fileLines = fileText.split(/\r?\n/);
	const [start, end] = card.lines;
	if (end > fileLines.length) {
		return { ok: false, error: `finding card lines are outside ${card.file}`, cardId: card.id };
	}
	const actual = fileLines.slice(start - 1, end).join("\n");
	if (actual !== card.snippet) {
		return {
			ok: false,
			error: `finding card snippet does not match ${card.file}:${start}-${end} at the reviewed head`,
			cardId: card.id,
		};
	}
	return { ok: true };
}

/** Ground every card against a path -> file-text map; the first mismatch fails closed. */
export function groundFindingCards(
	cards: readonly FindingCard[],
	files: Readonly<Record<string, string>>,
): CardGrounding {
	for (const card of cards) {
		const grounded = groundFindingCard(card, files[card.file]);
		if (!grounded.ok) return grounded;
	}
	return { ok: true };
}

/** Keys the strict parser accepts on one finding entry. `snippet_hash` and `severity` are derived, never parsed. */
const FINDING_KEYS = [
	"id",
	"claim",
	"file",
	"lines",
	"snippet",
	"category",
	"impact",
	"evidence_type",
	"speculative",
	"witness",
	"confidence",
] as const;

/** Outcome of the strict parse: scored findings and speculative findings, separated. */
export type ParsedFindingCards =
	| { ok: true; findings: FindingCard[]; speculative: FindingCard[] }
	| { ok: false; error: string };

/**
 * Strict parser for model stdout: one JSON object, optionally inside a single
 * code fence, with exactly one `findings` array. Every entry must carry a
 * non-empty id, claim, file, exact snippet, valid lines, a closed-set category
 * and evidence type, a non-empty impact, and a boolean `speculative`; a
 * witness and per-finding confidence are optional but strictly shaped when
 * present. Unknown keys on the envelope or on an entry are rejected, and
 * nothing is invented to fill a gap. Each accepted entry gets its
 * `snippet_hash` and policy-derived `severity` computed here. Speculative
 * entries are returned separately so they are stored without ever entering
 * score math.
 */
export function parseFindingCards(stdout: string): ParsedFindingCards {
	const text = stdout
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/, "");
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { ok: false, error: "finding cards reply is not JSON" };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ok: false, error: "finding cards reply is not a JSON object" };
	}
	const envelope = value as Record<string, unknown>;
	const envelopeKeys = Object.keys(envelope);
	if (envelopeKeys.length !== 1 || envelopeKeys[0] !== "findings") {
		const unknown = envelopeKeys.find((key) => key !== "findings");
		return {
			ok: false,
			error: unknown
				? `finding cards reply has unknown key "${unknown}"`
				: "finding cards reply has no findings array",
		};
	}
	if (!Array.isArray(envelope.findings)) {
		return { ok: false, error: "finding cards findings is not an array" };
	}
	const findings: FindingCard[] = [];
	const speculative: FindingCard[] = [];
	for (const [index, entry] of envelope.findings.entries()) {
		const where = `finding at index ${index}`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			return { ok: false, error: `${where} is not a JSON object` };
		}
		const record = entry as Record<string, unknown>;
		const unknownKey = Object.keys(record).find(
			(key) => !(FINDING_KEYS as readonly string[]).includes(key),
		);
		if (unknownKey !== undefined) {
			return { ok: false, error: `${where} has unknown key "${unknownKey}"` };
		}
		if (typeof record.id !== "string" || !record.id.trim()) {
			return { ok: false, error: `${where} has no id` };
		}
		if (typeof record.file !== "string" || !record.file.trim()) {
			return { ok: false, error: `${where} has no file` };
		}
		if (!isValidLines(record.lines)) {
			return { ok: false, error: `${where} lines are not a valid [start, end] range` };
		}
		if (typeof record.snippet !== "string" || record.snippet.length === 0) {
			return { ok: false, error: `${where} has no snippet` };
		}
		if (!isFindingCategory(record.category)) {
			return { ok: false, error: `${where} category is not in the closed set` };
		}
		if (record.impact === undefined || record.impact === null || record.impact === "") {
			return { ok: false, error: `${where} has empty impact` };
		}
		if (!isImpactLevel(record.impact)) {
			return { ok: false, error: `${where} impact is not in the closed set` };
		}
		if (!isEvidenceType(record.evidence_type)) {
			return { ok: false, error: `${where} evidence_type is not in the closed set` };
		}
		if (typeof record.speculative !== "boolean") {
			return { ok: false, error: `${where} speculative is not a boolean` };
		}
		if (typeof record.claim !== "string" || !record.claim.trim()) {
			return { ok: false, error: `${where} has no claim` };
		}
		const witness = parseFindingWitness(record.witness);
		if (!witness.ok) {
			return { ok: false, error: `${where} ${witness.error}` };
		}
		if (record.confidence !== undefined && !isConfidenceValue(record.confidence)) {
			return { ok: false, error: `${where} confidence is not a number 0-1` };
		}
		const card: FindingCard = {
			id: record.id,
			claim: record.claim.trim(),
			file: record.file,
			lines: [record.lines[0], record.lines[1]],
			snippet: record.snippet,
			snippet_hash: snippetHash(record.file, record.lines, record.snippet),
			category: record.category,
			severity: deriveSeverity(record.category, record.impact, record.evidence_type),
			impact: record.impact,
			evidence_type: record.evidence_type,
			speculative: record.speculative,
			...(witness.witness ? { witness: witness.witness } : {}),
			...(record.confidence !== undefined ? { confidence: record.confidence } : {}),
		};
		const verification = verifyFindingCard(card);
		if (!verification.ok) {
			return { ok: false, error: `${where}: ${verification.error}` };
		}
		(card.speculative ? speculative : findings).push(card);
	}
	return { ok: true, findings, speculative };
}
