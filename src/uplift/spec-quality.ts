// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Uplift quality scoring + ambiguity radar (Ultrathink 40 features 5
 * and 6). Pure: no I/O, no clock, deterministic.
 *
 * Feature 5 — every spec is scored before it reaches the operator:
 * completeness (are the required sections present and non-empty),
 * ambiguity (hedges, placeholders and unresolved questions left in
 * the operative sections), and testability (do the acceptance
 * criteria read as checks, or as prose). A spec below the bar
 * carries REVISION DIRECTIVES — the specific edits a revision pass
 * must make — so the below-bar loop is mechanical, not vibes.
 *
 * Feature 6 — the ambiguity radar: the same signals, ranked as
 * HITL questions WITH DEFAULTS, produced at plan time. A question
 * the spec already answers is never asked; a question with a
 * default never blocks (the estate rule: questions take defaults,
 * cards are for decisions).
 *
 * The section model mirrors the uplift contract in xml.ts (the
 * five required children, plus the nine-section form's
 * OUT_OF_SCOPE / ASSUMPTIONS / AMBIGUITIES). This module scores the
 * text it is given; it does not re-validate the XML — that stays
 * checkUpliftXml's job.
 */

/** Sections the uplift contract requires (xml.ts REQUIRED_CHILDREN). */
const REQUIRED_SECTIONS: readonly string[] = [
	"SYSTEM_ROLE",
	"CONTEXT",
	"SCOPE",
	"CONSTRAINTS",
	"ACCEPTANCE_CRITERIA",
];

/** Sections the nine-section form adds; present-and-filled earns completeness credit. */
const EXTENDED_SECTIONS: readonly string[] = ["OUT_OF_SCOPE", "ASSUMPTIONS", "AMBIGUITIES"];

/** The bar a spec must clear; below it, the revision directives are the work order. */
export const SPEC_QUALITY_BAR = 0.7;

const HEDGE_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
	{ pattern: /\bTBD\b/g, label: "TBD placeholder" },
	{ pattern: /\bTODO\b/g, label: "TODO placeholder" },
	{ pattern: /\bto be (decided|determined|confirmed)\b/gi, label: "deferred decision" },
	{ pattern: /\bsomehow\b/gi, label: "unmechanised 'somehow'" },
	{
		pattern: /\bas (needed|appropriate|required)\b/gi,
		label: "unbounded discretion ('as needed/appropriate')",
	},
	{ pattern: /\betc\.\B/g, label: "open-ended 'etc.'" },
	{ pattern: /\band so on\b/gi, label: "open-ended 'and so on'" },
	{ pattern: /\bif necessary\b/gi, label: "conditional without a decider ('if necessary')" },
	{ pattern: /\[(?:insert|placeholder|tbc)[^\]]*\]/gi, label: "bracketed placeholder" },
];

/** Extract a section's inner text (sections are flat children of the root; first occurrence wins). */
export function extractSection(xml: string, tag: string): string | null {
	const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
	return match ? (match[1] as string).trim() : null;
}

export interface AmbiguitySignal {
	section: string;
	kind: string;
	excerpt: string;
}

/** Every hedge/placeholder/unresolved-question signal in the operative sections. */
export function ambiguitySignals(xml: string): AmbiguitySignal[] {
	const signals: AmbiguitySignal[] = [];
	for (const section of [...REQUIRED_SECTIONS, ...EXTENDED_SECTIONS]) {
		const body = extractSection(xml, section);
		if (body === null) continue;
		// AMBIGUITIES is where unresolved questions BELONG; signals
		// there are the radar working, not defects.
		if (section === "AMBIGUITIES") continue;
		for (const { pattern, label } of HEDGE_PATTERNS) {
			for (const hit of body.matchAll(pattern)) {
				signals.push({
					section,
					kind: label,
					excerpt: excerptAround(body, hit.index ?? 0),
				});
			}
		}
		if (section === "SCOPE" || section === "CONSTRAINTS" || section === "ACCEPTANCE_CRITERIA") {
			for (const line of body.split("\n")) {
				if (line.includes("?")) {
					signals.push({
						section,
						kind: "unresolved question in an operative section",
						excerpt: line.trim().slice(0, 120),
					});
				}
			}
		}
	}
	return signals;
}

function excerptAround(text: string, index: number): string {
	const start = Math.max(0, index - 30);
	return text
		.slice(start, index + 50)
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 100);
}

/** Split an ACCEPTANCE_CRITERIA body into individual criteria lines. */
export function criteriaLines(body: string): string[] {
	return body
		.split("\n")
		.map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
		.filter((line) => line.length > 0);
}

const CHECK_SHAPED = /(\d|`[^`]+`|\/|\.[a-z]{2,4}\b|%|>=|<=|≥|≤)/;

export interface SpecQuality {
	completeness: number;
	ambiguity: number;
	testability: number;
	overall: number;
	belowBar: boolean;
	signals: AmbiguitySignal[];
	/** The work order for the revision pass; empty when the spec clears the bar cleanly. */
	directives: string[];
}

/**
 * Score one uplifted spec. All subscores are 0..1 (1 = best).
 * Deterministic: the same spec always earns the same score.
 */
export function scoreSpec(xml: string): SpecQuality {
	const directives: string[] = [];

	let requiredPresent = 0;
	for (const section of REQUIRED_SECTIONS) {
		const body = extractSection(xml, section);
		if (body !== null && body.length > 0) requiredPresent += 1;
		else directives.push(`Add a non-empty ${section} section — the uplift contract requires it.`);
	}
	let extendedPresent = 0;
	for (const section of EXTENDED_SECTIONS) {
		const body = extractSection(xml, section);
		if (body !== null && body.length > 0) extendedPresent += 1;
	}
	const completeness = Math.min(
		1,
		(requiredPresent / REQUIRED_SECTIONS.length) * 0.85 +
			(extendedPresent / EXTENDED_SECTIONS.length) * 0.15,
	);

	const signals = ambiguitySignals(xml);
	const ambiguity = Math.max(0, 1 - signals.length * 0.15);
	for (const signal of signals.slice(0, 5)) {
		directives.push(
			`Resolve the ${signal.kind} in ${signal.section} ("${signal.excerpt}") — name the value, or record the default it takes.`,
		);
	}

	const criteriaBody = extractSection(xml, "ACCEPTANCE_CRITERIA");
	const criteria = criteriaBody ? criteriaLines(criteriaBody) : [];
	let testability = 0;
	if (criteria.length > 0) {
		const shaped = criteria.filter(
			(line) =>
				/\b(?:shall|must|will|is|are|exists?|exports?|contains?|returns?|renders?|shows?|pass(?:es)?|fails?)\b/i.test(
					line,
				) && CHECK_SHAPED.test(line),
		).length;
		testability = shaped / criteria.length;
		if (testability < 1) {
			directives.push(
				`Rewrite the unshaped acceptance criteria as checks (${criteria.length - shaped} of ${criteria.length}): name the artefact, the threshold, and how it is observed.`,
			);
		}
	} else {
		directives.push(
			"Write acceptance criteria — a spec without them cannot be tested, only believed.",
		);
	}

	const overall = completeness * 0.4 + ambiguity * 0.3 + testability * 0.3;
	const roundedOverall = round2(overall);
	return {
		completeness: round2(completeness),
		ambiguity: round2(ambiguity),
		testability: round2(testability),
		overall: roundedOverall,
		// The verdict is computed from the ROUNDED score — the number
		// the reader sees — so a rendered 0.70 can never sit beside a
		// contradictory verdict.
		belowBar: roundedOverall < SPEC_QUALITY_BAR,
		signals,
		directives,
	};
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

export interface RadarQuestion {
	question: string;
	/** The answer the work takes when nobody answers — asking never blocks. */
	defaultAnswer: string;
	impact: "high" | "medium" | "low";
	source: string;
}

const IMPACT_ORDER: Record<RadarQuestion["impact"], number> = { high: 0, medium: 1, low: 2 };

/**
 * The ambiguity radar (feature 6): the spec's own ambiguities as
 * ranked HITL questions with defaults, produced before execution —
 * not discovered mid-build. Operative-section signals rank high
 * (they steer the build); missing whole slots rank by what they
 * leave undecided.
 */
export function ambiguityRadar(xml: string): RadarQuestion[] {
	const questions: RadarQuestion[] = [];
	for (const signal of ambiguitySignals(xml)) {
		questions.push({
			question: `The spec leaves this open in ${signal.section}: "${signal.excerpt}" — what governs here?`,
			defaultAnswer:
				"The recorded default for this programme governs; the ambiguity is resolved in the revision pass before execution.",
			impact: signal.section === "SCOPE" || signal.section === "CONSTRAINTS" ? "high" : "medium",
			source: `${signal.section}: ${signal.kind}`,
		});
	}
	if (!extractSection(xml, "CONSTRAINTS")) {
		questions.push({
			question:
				"The spec names no constraints — what binds this work (budgets, gates, forbidden moves)?",
			defaultAnswer: "The estate's standing constraints apply; nothing task-specific is added.",
			impact: "high",
			source: "missing CONSTRAINTS",
		});
	}
	if (!extractSection(xml, "OUT_OF_SCOPE")) {
		questions.push({
			question: "The spec does not say what is out of scope — where does this work stop?",
			defaultAnswer: "Scope is exactly the SCOPE section; anything outside it is out.",
			impact: "medium",
			source: "missing OUT_OF_SCOPE",
		});
	}
	const ambiguities = extractSection(xml, "AMBIGUITIES");
	if (ambiguities !== null && ambiguities.length > 0) {
		for (const line of criteriaLines(ambiguities).slice(0, 5)) {
			questions.push({
				question: line.endsWith("?")
					? line
					: `Ambiguity recorded by the uplift: ${line} — what governs?`,
				defaultAnswer: "The default recorded beside the question in the plan governs.",
				impact: "medium",
				source: "AMBIGUITIES section",
			});
		}
	}
	return questions.sort((a, b) => IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact]);
}

/** One-line rendering for gates and comments. */
export function renderSpecQuality(quality: SpecQuality): string {
	const verdict = quality.belowBar ? "BELOW BAR — revision pass required" : "clears the bar";
	return `Spec quality ${quality.overall.toFixed(2)} (completeness ${quality.completeness.toFixed(2)} · ambiguity ${quality.ambiguity.toFixed(2)} · testability ${quality.testability.toFixed(2)}) — ${verdict}.`;
}
