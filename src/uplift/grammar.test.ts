// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ROOT_TAGS } from "../types.ts";
import {
	GRAMMAR_CORE_CHILDREN,
	GRAMMAR_EDITION,
	MAX_DEPTH,
	MAX_PARSE_INPUT_LENGTH,
	canonicalSpecPath,
	parseSpec,
	repairSpecOnce,
	specDigest,
	specMaxDepth,
	specTags,
	toCanonicalSpecRecord,
	validateSpecGrammar,
	type GrammarFailure,
	type GrammarWarning,
	type SpecNode,
} from "./grammar.ts";
import { TAG_REGISTRY, isRegisteredTag, type TagContentType } from "./tag-registry.ts";
import { UPLIFT_SYSTEM_PROMPT } from "./prompt.ts";

const CORR = "corr_0abcdef12_3x7q";

function canonical(root: string, body: string, original = "the brief"): string {
	// Manual stamping, NOT toCanonicalSpecRecord (F-29): many fixtures below are
	// deliberately malformed inputs to repair/validation, which the certifying
	// producer now correctly rejects. This helper only stamps + adds ORIGINAL.
	return `<${root} corr="${CORR}" grammar="${GRAMMAR_EDITION}"><ORIGINAL>${original}</ORIGINAL>${body}</${root}>`;
}

const CORE =
	"<SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c</CONTEXT><SCOPE>s</SCOPE><CONSTRAINTS>k</CONSTRAINTS>" +
	"<ACCEPTANCE_CRITERIA>observable outcome</ACCEPTANCE_CRITERIA><OUT_OF_SCOPE>o</OUT_OF_SCOPE>" +
	"<ASSUMPTIONS>an assumption</ASSUMPTIONS><AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>";

function findAll(root: SpecNode, name: string): SpecNode[] {
	const out: SpecNode[] = [];
	const walk = (n: SpecNode): void => {
		if (n.name === name) out.push(n);
		for (const c of n.children) walk(c);
	};
	walk(root);
	return out;
}

function childText(root: SpecNode, name: string): string {
	return root.children.find((c) => c.name === name)?.text.trim() ?? "";
}

/** Universal properties P-U1..P-U6 (GRAMMAR §8.1) asserted for one benchmark spec. */
function expectUniversal(xml: string, expectedRoot: string): void {
	const v = validateSpecGrammar(xml);
	expect(v.failures.map((f) => f.line)).toEqual([]);
	expect(v.ok).toBe(true);
	expect(v.root?.name).toBe(expectedRoot); // P-U1
	expect(v.root?.attrs.corr).toBe(CORR); // P-U3
	expect(v.root?.attrs.grammar).toBe(GRAMMAR_EDITION); // P-U3
	expect(specMaxDepth(xml)).toBeLessThanOrEqual(4); // P-U4
	expect(specTags(xml)).not.toContain("ITEM"); // P-U6
	expect(specTags(xml)).not.toContain("CONTENT");
	expect(specTags(xml)).not.toContain("SECTION");
}

const BUILD_SPEC = canonical(
	"BUILD_PROMPT",
	CORE +
		"<CLIENTS_LIST_PAGE><CLIENTS_TABLE_WORKFLOW>list, filter, paginate</CLIENTS_TABLE_WORKFLOW>" +
		"<SECURITY_AND_VALIDATION>escape rendered names</SECURITY_AND_VALIDATION></CLIENTS_LIST_PAGE>" +
		"<ADD_EDIT_CLIENT_MODAL><GRACEFUL_DEGRADATION>modal falls back to a page on script failure</GRACEFUL_DEGRADATION></ADD_EDIT_CLIENT_MODAL>",
	"build a clients page with an add/edit modal",
);

const FIX_SPEC = canonical(
	"FIX_PROMPT",
	CORE +
		"<CHECKOUT_SERVICE><CHECKOUT_WORKFLOW>cart, pay, confirm - the pay step double-charges</CHECKOUT_WORKFLOW>" +
		"<GRACEFUL_DEGRADATION>on provider failure the order stays unpaid and retryable</GRACEFUL_DEGRADATION></CHECKOUT_SERVICE>",
	"fix the checkout double-charge",
);

const RESEARCH_SPEC = canonical(
	"RESEARCH_PROMPT",
	CORE.replace(
		"<AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>",
		"<AMBIGUITIES>which provider retains audit logs longest? (default: assume 90 days)</AMBIGUITIES>",
	) +
		"<AUDIT_LOG_PROVIDERS><CURRENT_STATE>providers not yet compared</CURRENT_STATE></AUDIT_LOG_PROVIDERS>",
	"research audit log providers",
);

const CHANGE_SPEC = canonical(
	"CHANGE_PROMPT",
	CORE +
		"<BILLING_MODULE><CURRENT_STATE>invoices are generated synchronously in the request</CURRENT_STATE>" +
		"<ADDITIVE_ONLY>no schema change; new queue is additive</ADDITIVE_ONLY></BILLING_MODULE>",
	"move invoice generation to a queue, additively",
);

const PROGRAMME_SPEC = canonical(
	"BUILD_PROMPT",
	CORE +
		'<UPLIFT_SERVICE><STATES><STATE name="IDLE" /><STATE name="PLANNED" /></STATES>' +
		'<TRANSITIONS><TRANSITION from="IDLE" to="PLANNED"><GUARD>all waves answered</GUARD></TRANSITION></TRANSITIONS></UPLIFT_SERVICE>' +
		"<KNOWLEDGE_INDEX><CORPUS_TO_KNOWLEDGE_INDEX_FLOW><SOURCE>corpus</SOURCE><DESTINATION>knowledge index</DESTINATION></CORPUS_TO_KNOWLEDGE_INDEX_FLOW></KNOWLEDGE_INDEX>" +
		"<REVIEW_DASHBOARD><REVIEW_QUEUE_WORKFLOW>review, score, merge</REVIEW_QUEUE_WORKFLOW><MERGE_GATE>merge only at review 5/5 and green CI</MERGE_GATE></REVIEW_DASHBOARD>",
	"programme: uplift, indexing and review dashboard",
);

describe("property-based acceptance per request type (GRAMMAR §8.1)", () => {
	test("build: P-U*, P-B1 surfaces per named surface, P-B2 depth-3 subsections, P-B3 criteria", () => {
		expectUniversal(BUILD_SPEC, "BUILD_PROMPT");
		const root = parseSpec(BUILD_SPEC).root!;
		for (const surface of ["CLIENTS_LIST_PAGE", "ADD_EDIT_CLIENT_MODAL"]) {
			const sections = findAll(root, surface);
			expect(sections.length).toBe(1); // P-B1
			expect(sections[0]!.children.some((c) => c.depth === 3)).toBe(true); // P-B2
		}
		expect(childText(root, "ACCEPTANCE_CRITERIA").length).toBeGreaterThan(0); // P-B3
	});

	test("fix: P-U*, P-F1 workflow under the affected surface, P-F2 risk as §3.4 tags", () => {
		expectUniversal(FIX_SPEC, "FIX_PROMPT");
		const root = parseSpec(FIX_SPEC).root!;
		const surface = findAll(root, "CHECKOUT_SERVICE")[0]!;
		expect(surface.children.map((c) => c.name)).toContain("CHECKOUT_WORKFLOW"); // P-F1
		expect(surface.children.map((c) => c.name)).toContain("GRACEFUL_DEGRADATION"); // P-F2
	});

	test("research: P-U*, P-R1 AMBIGUITIES non-empty, P-R2 ASSUMPTIONS co-occurs with surfaces", () => {
		expectUniversal(RESEARCH_SPEC, "RESEARCH_PROMPT");
		const root = parseSpec(RESEARCH_SPEC).root!;
		expect(childText(root, "AMBIGUITIES").length).toBeGreaterThan(0); // P-R1
		expect(findAll(root, "AUDIT_LOG_PROVIDERS").length).toBe(1);
		expect(childText(root, "ASSUMPTIONS").length).toBeGreaterThan(0); // P-R2 co-occurrence
	});

	test("change: P-U*, P-C1 CURRENT_STATE per changed surface, P-C2 local constraint tags", () => {
		expectUniversal(CHANGE_SPEC, "CHANGE_PROMPT");
		const root = parseSpec(CHANGE_SPEC).root!;
		const surface = findAll(root, "BILLING_MODULE")[0]!;
		expect(surface.children.map((c) => c.name)).toContain("CURRENT_STATE"); // P-C1
		expect(surface.children.map((c) => c.name)).toContain("ADDITIVE_ONLY"); // P-C2
	});

	test("programme: P-U*, P-P1 >=3 surfaces, P-P2 gate at root, P-P3 FSM shared vocabulary", () => {
		expectUniversal(PROGRAMME_SPEC, "BUILD_PROMPT");
		const root = parseSpec(PROGRAMME_SPEC).root!;
		const surfaces = root.children.filter((c) =>
			["UPLIFT_SERVICE", "KNOWLEDGE_INDEX", "REVIEW_DASHBOARD"].includes(c.name),
		);
		expect(surfaces.length).toBe(3); // P-P1
		expect(findAll(root, "MERGE_GATE")[0]?.parent?.name).toBe("REVIEW_DASHBOARD"); // P-P2 nested under its surface (never root)
		const states = findAll(root, "STATE");
		expect(states.length).toBe(2); // P-P3: states are attribute values, not tags
		expect(states.map((s) => s.attrs.name)).toEqual(["IDLE", "PLANNED"]);
		// P-P4 is INACTIVE until D-G2 ratification; the _FLOW shape is asserted as form only.
		expect(findAll(root, "CORPUS_TO_KNOWLEDGE_INDEX_FLOW").length).toBe(1);
	});

	test("P-U7 fit-to-data differential: different types and different surfaces differ beyond the core", () => {
		const core = new Set([
			"ORIGINAL",
			"SYSTEM_ROLE",
			"CONTEXT",
			"APP_CONTEXT",
			"SCOPE",
			"CONSTRAINTS",
			"ACCEPTANCE_CRITERIA",
			"OUT_OF_SCOPE",
			"ASSUMPTIONS",
			"AMBIGUITIES",
		]);
		const diff = (a: string, b: string) =>
			[...new Set(specTags(a))].filter((t) => !new Set(specTags(b)).has(t) && !core.has(t));
		expect(diff(BUILD_SPEC, RESEARCH_SPEC).length).toBeGreaterThan(0);
		expect(diff(RESEARCH_SPEC, BUILD_SPEC).length).toBeGreaterThan(0);
		// Same type, different surfaces: each names its own surface the other lacks.
		const otherBuild = canonical(
			"BUILD_PROMPT",
			`${CORE}<PAYMENTS_PAGE><PAYMENTS_WORKFLOW>pay</PAYMENTS_WORKFLOW></PAYMENTS_PAGE>`,
			"build a payments page",
		);
		expect(specTags(otherBuild)).toContain("PAYMENTS_PAGE");
		expect(specTags(BUILD_SPEC)).not.toContain("PAYMENTS_PAGE");
		expect(specTags(BUILD_SPEC)).toContain("CLIENTS_LIST_PAGE");
		expect(specTags(otherBuild)).not.toContain("CLIENTS_LIST_PAGE");
	});
});

describe("the deliberately malformed fixture (GRAMMAR §8.2)", () => {
	const MALFORMED =
		`<BUILD_PROMPT corr="${CORR}" grammar="${GRAMMAR_EDITION}">` +
		"<ORIGINAL>x</ORIGINAL>" +
		CORE.replace("<AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>", "") +
		"<CURRENT_STATE>falls back to a static page</CURRENT_STATE>" +
		'<MARKETING_WEBSITE><STATES><STATE name="OPEN" /></STATES>' +
		'<TRANSITIONS><TRANSITION from="OPEN" to="ARCHIVED"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></MARKETING_WEBSITE>' +
		"<MARKETING_WEBSITE><WORKFLOW>second copy of the same surface</WORKFLOW></MARKETING_WEBSITE>" +
		"<KATALYST_ENGINE_3D>this surface is never closed" +
		"</BUILD_PROMPT>";

	test("F-6: a parse failure short-circuits skeleton/nesting/duplicate on the partial tree", () => {
		const v = validateSpecGrammar(MALFORMED);
		expect(v.ok).toBe(false);
		// The tolerant tree is partial after the unclosed surface, so the other
		// defects in this fixture (missing AMBIGUITIES, orphan, duplicate,
		// dangling FSM) are NOT reliably verifiable from it and must not be
		// reported as checked: parse failures alone are the verdict.
		expect(v.failures.map((f) => `${f.check}/${f.code}`)).toEqual(["parse/malformed"]);
		for (const f of v.failures) {
			expect(f.line).toMatch(/^GRAMMAR\/parse\/[a-z_]+: </);
		}
	});

	test("repairSpecOnce fixes exactly (c) and (d); re-run still fails on (a), (b), (e) and rejects", () => {
		const outcome = repairSpecOnce(MALFORMED);
		expect(outcome.repairs.length).toBe(2);
		expect(outcome.repairs.join(" ")).toContain("MARKETING_WEBSITE");
		expect(outcome.repairs.join(" ")).toContain("CURRENT_STATE");
		// (b) is never repaired by invention.
		expect(outcome.xml).not.toContain("<AMBIGUITIES>");
		expect(outcome.result.ok).toBe(false);
		// F-6: re-validation short-circuits on the surviving parse failure;
		// skeleton/FSM verdicts are not computed from the partial tree.
		const codes = outcome.result.failures.map((f) => `${f.check}/${f.code}`).sort();
		expect(codes).toEqual(["parse/malformed"]);
	});
});

describe("validator mechanics", () => {
	test("F-13: identical verdicts at distinct locations are each reported, up to the cap", () => {
		// Each stray "]]>" is its own location; the record-keyed dedupe collapsed them.
		const two = validateSpecGrammar("<ROOT>a]]>b]]>c</ROOT>");
		expect(two.failures.filter((f) => f.detail.includes("]]>")).length).toBe(2);
		// Adversarial volume stays bounded by the cap instead of growing without limit.
		const many = validateSpecGrammar(`<ROOT>${"]]>".repeat(5000)}</ROOT>`);
		expect(many.failures.length).toBeGreaterThan(2);
		expect(many.failures.length).toBeLessThan(5000);
	});

	test("a rendered plan-text fragment fails parse with no_root (F6 is diagnosable)", () => {
		const v = validateSpecGrammar("<SYSTEM_ROLE>r</SYSTEM_ROLE><SCOPE>s</SCOPE>");
		expect(v.ok).toBe(false);
		expect(v.failures[0]?.code).toBe("no_root");
		expect(v.failures[0]?.line).toContain("not a canonical spec record");
	});

	test("depth beyond 4 fails; a singular doublet is repaired into the plural", () => {
		const deep = canonical(
			"BUILD_PROMPT",
			CORE +
				"<OUTER_SURFACE><MIDDLE_SECTION><INNER_SECTION><DEEP_SECTION>x</DEEP_SECTION></INNER_SECTION></MIDDLE_SECTION></OUTER_SURFACE>",
		);
		const v = validateSpecGrammar(deep);
		expect(v.failures.map((f) => f.code)).toContain("depth_exceeded");

		const doublet = canonical("BUILD_PROMPT", `${CORE}<AMBIGUITY>one thing</AMBIGUITY>`);
		const dv = validateSpecGrammar(doublet);
		expect(dv.failures.map((f) => f.code)).toContain("vocabulary_doublet");
		const repaired = repairSpecOnce(doublet);
		expect(repaired.result.ok).toBe(true);
		expect(repaired.xml).not.toContain("<AMBIGUITY>");
		expect(repaired.xml).toContain("one thing");
	});

	test("generic containers and unregistered coinages are warnings, not failures (D-G6)", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				"<CLIENTS_LIST_PAGE><ITEM>x</ITEM><BRAND_NEW_THING>y</BRAND_NEW_THING></CLIENTS_LIST_PAGE>",
		);
		const v = validateSpecGrammar(xml);
		expect(v.ok).toBe(true);
		const codes = v.warnings.map((w) => w.code);
		expect(codes).toContain("generic_container");
		expect(codes).toContain("grammar_extension_proposed");
	});

	test("F-5: specMaxDepth fails closed above the cap for any unparseable input", () => {
		// Unclosed deep nesting: tolerant tree is depth 7, so a <=4 gate fails it.
		expect(specMaxDepth("<BUILD_PROMPT><A><B><C><D><E><F>")).toBe(7);
		// Shallow malformed trees must never pass a <=MAX_DEPTH gate: fail
		// closed at MAX_DEPTH+1 despite their true depth being under the cap.
		expect(specMaxDepth("<BUILD_PROMPT><A>")).toBeGreaterThan(MAX_DEPTH);
		expect(specMaxDepth("<BUILD_PROMPT><A><B></A></B></BUILD_PROMPT>")).toBeGreaterThan(MAX_DEPTH);
		expect(specMaxDepth("no xml")).toBeGreaterThan(MAX_DEPTH);
	});

	test("exported grammar surface: core slots, depth cap, registry shape", () => {
		expect(MAX_DEPTH).toBe(4);
		expect(GRAMMAR_CORE_CHILDREN.length).toBe(9);
		expect(canonicalSpecPath("s1")).toBe("state/s1.spec.xml");
		expect(TAG_REGISTRY.length).toBeGreaterThan(40);
		const types = new Set<TagContentType>(TAG_REGISTRY.map((entry) => entry.type));
		expect(types.has("fsm")).toBe(true);
		const failure: GrammarFailure = validateSpecGrammar("no xml").failures[0]!;
		expect(failure.code).toBe("no_root");
		const warnings: GrammarWarning[] = validateSpecGrammar(BUILD_SPEC).warnings;
		expect(Array.isArray(warnings)).toBe(true);
	});

	test("canonical record: digest is stable, path is the D-G5 sibling form, registry is consulted", () => {
		const rec = toCanonicalSpecRecord(
			`<BUILD_PROMPT>${CORE}</BUILD_PROMPT>`,
			"orig",
			"abc123",
			CORR,
		);
		expect(rec.path).toBe("state/abc123.spec.xml");
		expect(rec.digest).toBe(specDigest(rec.xml));
		expect(rec.xml).toContain(`grammar="${GRAMMAR_EDITION}"`);
		expect(rec.xml).toContain(`corr="${CORR}"`);
		expect(validateSpecGrammar(rec.xml).ok).toBe(true);
		expect(isRegisteredTag("GRACEFUL_DEGRADATION")).toBe(true);
		expect(isRegisteredTag("BRAND_NEW_THING")).toBe(false);
	});

	test("F-6: unclosed model ORIGINAL strips content through the root close (no leaked siblings)", () => {
		// Leaked CORE after an unclosed ORIGINAL must not satisfy the skeleton.
		expect(() =>
			toCanonicalSpecRecord(
				`<BUILD_PROMPT><ORIGINAL>paraphrase ${CORE}</BUILD_PROMPT>`,
				"orig",
				"s1",
			),
		).toThrow();
		expect(() =>
			toCanonicalSpecRecord(
				`<BUILD_PROMPT><x:ORIGINAL xmlns:x="urn:x">paraphrase ${CORE}</BUILD_PROMPT>`,
				"orig",
				"s1",
			),
		).toThrow();
		// Trailing unclosed ORIGINAL after the core: only the paraphrase goes.
		const rec = toCanonicalSpecRecord(
			`<BUILD_PROMPT>${CORE}<ORIGINAL>paraphrase</BUILD_PROMPT>`,
			"orig",
			"s1",
		);
		expect(rec.xml).not.toContain("paraphrase");
		expect(rec.xml.match(/<ORIGINAL>/g)?.length).toBe(1);
		expect(validateSpecGrammar(rec.xml).ok).toBe(true);
	});
});

describe("baseline regression: distinct-tag vocabulary oracle only (text-free fixture, F-7: no real-fragment parse claim)", () => {
	interface Baseline {
		session: string;
		tags: string[];
	}
	// F-5/F-6: the fixture is deliberately text-free - only each session's distinct
	// tag vocabulary is retained (the full forensic fragment text exposed
	// internal programme details). The records below are SYNTHETIC placeholders
	// re-wrapped per tag: this test asserts only that the reconstructed records
	// parse and that distinct-tag counts reproduce FORENSIC §2.5. It does NOT
	// parse the real forensic fragments (their nesting, attributes, repeated-tag
	// multiplicity and malformed/root-stripped shapes are not in this repo) and
	// must not be cited as a 10/10 parse of the real baselines. Parser coverage
	// for those shapes is synthetic and lives in the next test.
	const baseline = JSON.parse(
		readFileSync(`${import.meta.dir}/fixtures/baseline-specs.json`, "utf8"),
	) as Baseline[];
	// FORENSIC §2.5 measured distinct-tag counts, in fixture session order.
	// Hardcoded here (independent of the fixture) so dropping, duplicating,
	// or renaming-to-an-existing tag in baseline-specs.json fails below.
	const FORENSIC_DISTINCT_TAG_COUNTS = [32, 18, 26, 39, 26, 52, 39, 22, 30, 30];

	test("reconstructed placeholder records (synthetic, NOT a parse of the real forensic fragments) are well-formed; distinct-tag counts only", () => {
		expect(baseline.length).toBe(10);
		expect(FORENSIC_DISTINCT_TAG_COUNTS.length).toBe(baseline.length);
		for (const [index, spec] of baseline.entries()) {
			const fragment = spec.tags.map((t) => `<${t}>x</${t}>`).join("");
			const record = `<UPLIFTED_PROMPT corr="${CORR}" grammar="${GRAMMAR_EDITION}"><ORIGINAL>baseline</ORIGINAL>${fragment}</UPLIFTED_PROMPT>`;
			const { failures } = parseSpec(record);
			expect({ session: spec.session, failures: failures.map((f) => f.line) }).toEqual({
				session: spec.session,
				failures: [],
			});
			// F-11: run the FULL gate too, not just parseSpec. Baselines predate the grammar,
			// so non-parse failures (skeleton/orphan/depth/duplicate) are expected and are
			// NOT asserted away - but parse-check must stay clean and lines well-formed.
			// This test therefore claims parse-standalone only, never gate-pass.
			const gated = validateSpecGrammar(record);
			expect(gated.root).not.toBeNull();
			expect(gated.failures.filter((f) => f.check === "parse")).toEqual([]);
			for (const f of gated.failures) {
				expect(f.line).toMatch(/^GRAMMAR\/(parse|skeleton|nesting|duplicate)\/[a-z_]+: </);
			}
			// Tag-set fidelity against the hardcoded FORENSIC §2.5 counts above
			// (never derived from the fixture): + root + ORIGINAL from the re-wrap.
			const distinct = new Set(specTags(record).filter((t) => /^[A-Z][A-Z0-9_]*$/.test(t)));
			expect(distinct.size).toBe(FORENSIC_DISTINCT_TAG_COUNTS[index]! + 2);
		}
	});

	// F-6: synthetic shape coverage for the fragment shapes the text-free fixture
	// cannot carry (nesting depth, quoted attributes, self-closing leaves,
	// repeated-tag multiplicity, unclosed and root-stripped malformed forms).
	// Tag names are drawn from the first baseline's vocabulary; text is inert.
	test("baseline shapes (synthetic): nesting/quoted-attr/self-closing/repeated parse; unclosed and root-stripped fail diagnosably", () => {
		const tags = baseline[0]!.tags;
		const [a, b, c] = [tags[0]!, tags[1]!, tags[2]!];
		const wrap = (body: string) =>
			`<UPLIFTED_PROMPT corr="${CORR}" grammar="${GRAMMAR_EDITION}"><ORIGINAL>baseline</ORIGINAL>${body}</UPLIFTED_PROMPT>`;
		const nested = wrap(`<${a} data-x="1>2"><${b}>x</${b}><${c}/></${a}>`);
		expect(parseSpec(nested).failures.filter((f) => f.check === "parse")).toEqual([]);
		expect(specMaxDepth(nested)).toBe(3);
		expect(specTags(nested)).toEqual(expect.arrayContaining([a, b, c]));
		const repeated = wrap("<SCOPE>one</SCOPE><SCOPE>two</SCOPE>");
		expect(parseSpec(repeated).failures.filter((f) => f.check === "parse")).toEqual([]);
		expect(validateSpecGrammar(repeated).failures.map((f) => f.code)).toContain(
			"duplicate_surface",
		);
		const unclosed = wrap(`<${a}>never closed`);
		expect(parseSpec(unclosed).failures.map((f) => f.code)).toContain("malformed");
		const stripped = tags.map((t) => `<${t}>x</${t}>`).join("");
		expect(validateSpecGrammar(stripped).failures[0]?.code).toBe("no_root");
	});
});

describe("F-4/F-5 round-2: structural parents, quoted > in root attribute", () => {
	test("misplaced FSM/data-flow leaves fail structural_parent; repair does not re-nest root leaves", () => {
		for (const frag of [
			"<SURF><GUARD>always</GUARD></SURF>",
			'<SURF><STATE name="A" /></SURF>',
			"<SURF><ENTRY_ACTION>go</ENTRY_ACTION></SURF>",
			"<SURF><EXIT_ACTION>stop</EXIT_ACTION></SURF>",
			"<SURF><SOURCE>s</SOURCE></SURF>",
			"<SURF><DESTINATION>d</DESTINATION></SURF>",
			'<SURF><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></SURF>',
		]) {
			const v = validateSpecGrammar(canonical("BUILD_PROMPT", CORE + frag));
			expect(v.failures.map((f) => f.code)).toContain("structural_parent");
		}
		const orphan = canonical("BUILD_PROMPT", `${CORE}<SURF>s</SURF><GUARD>always</GUARD>`);
		const r = repairSpecOnce(orphan);
		expect(r.repairs.join(" ")).not.toContain("re-nested");
		expect(r.result.ok).toBe(false);
		// F-7: a root TRANSITION is an FSM leaf, not re-nestable surface content.
		const rootTransition = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF>s</SURF><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION>`,
		);
		const rt = repairSpecOnce(rootTransition);
		expect(rt.repairs.join(" ")).not.toContain("re-nested");
		expect(rt.result.failures.map((f) => f.code)).toContain("structural_parent");
	});
	test("quoted > in root attribute survives toCanonicalSpecRecord", () => {
		const rec = toCanonicalSpecRecord(
			`<BUILD_PROMPT data-x='a>b' data-y="c>d">${CORE}</BUILD_PROMPT>`,
			"orig",
			"s1",
		);
		expect(rec.xml).toContain(`data-x='a>b'`);
		expect(validateSpecGrammar(rec.xml).ok).toBe(true);
	});
});

describe("review findings F-1..F-14 (round-1 regressions)", () => {
	test("F-1: FSM under a sub-surface passes (structural exemption); rogue deep GUARD fails", () => {
		const nested = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><SUB><STATES><STATE name="A"><ENTRY_ACTION>go</ENTRY_ACTION></STATE></STATES>' +
				'<TRANSITIONS><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></SUB></SURF>',
		);
		expect(validateSpecGrammar(nested).ok).toBe(true);
		const rogue = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><A><B><C><GUARD>x</GUARD></C></B></A></SURF>`,
		);
		expect(validateSpecGrammar(rogue).failures.map((f) => f.code)).toContain("depth_exceeded");
	});

	test("F-2/F-3: dangling + guard-count checked for TRANSITIONs in any layout / direct / no STATES", () => {
		const elsewhere = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><STATES><STATE name="OPEN" /></STATES><WRAP><TRANSITIONS><TRANSITION from="OPEN" to="GONE"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></WRAP></SURF>',
		);
		expect(validateSpecGrammar(elsewhere).failures.map((f) => f.code)).toContain(
			"fsm_dangling_transition",
		);
		const direct = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><STATES><STATE name="OPEN" /></STATES><TRANSITION from="OPEN" to="OPEN"></TRANSITION></SURF>',
		);
		expect(validateSpecGrammar(direct).failures.map((f) => f.code)).toContain("fsm_guard_count");
		const noStates = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><TRANSITION from="X" to="Y"><GUARD>always</GUARD></TRANSITION></SURF>`,
		);
		expect(
			validateSpecGrammar(noStates).failures.filter((f) => f.code === "fsm_dangling_transition")
				.length,
		).toBe(2);
	});

	test("F-4/F-14: doublet repair is order-independent and handles every root singular; nested singular is local", () => {
		const before = canonical("BUILD_PROMPT", `<AMBIGUITY>before</AMBIGUITY>${CORE}`);
		const r1 = repairSpecOnce(before);
		expect(r1.result.ok).toBe(true);
		expect(r1.xml.match(/before/g)?.length).toBe(1);
		const multi = canonical(
			"BUILD_PROMPT",
			`<AMBIGUITY>aaa</AMBIGUITY><ASSUMPTION>bbb</ASSUMPTION>${CORE}`,
		);
		const r2 = repairSpecOnce(multi);
		expect(r2.result.ok).toBe(true);
		expect(r2.xml).toContain("aaa");
		expect(r2.xml).toContain("bbb");
		const nestedLocal = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><ASSUMPTION>local</ASSUMPTION><CONSTRAINT>localc</CONSTRAINT></SURF>`,
		);
		expect(validateSpecGrammar(nestedLocal).failures.map((f) => f.code)).not.toContain(
			"vocabulary_doublet",
		);
		const noPlural = canonical(
			"BUILD_PROMPT",
			CORE.replace("<AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>", "") +
				"<AMBIGUITY>onlyone</AMBIGUITY>",
		);
		// F-6: lone singular is reported, never renamed into an invented plural.
		const loneRepair = repairSpecOnce(noPlural);
		expect(loneRepair.xml).toContain("<AMBIGUITY>onlyone</AMBIGUITY>");
		expect(loneRepair.xml).not.toContain("<AMBIGUITIES>onlyone</AMBIGUITIES>");
		expect(loneRepair.result.failures.map((f) => f.code)).toContain("vocabulary_doublet");
		// F-6: same for a lone root CONSTRAINT with no CONSTRAINTS sibling.
		const loneConstraint = canonical(
			"BUILD_PROMPT",
			`${CORE.replace("<CONSTRAINTS>k</CONSTRAINTS>", "")}<CONSTRAINT>onlyc</CONSTRAINT>`,
		);
		const lcRepair = repairSpecOnce(loneConstraint);
		expect(lcRepair.xml).toContain("<CONSTRAINT>onlyc</CONSTRAINT>");
		expect(lcRepair.result.failures.map((f) => f.code)).toContain("vocabulary_doublet");
	});

	test("F-5/F-6: duplicate merge keeps nested same-tag content; self-closing surface never an orphan target", () => {
		const dup = canonical(
			"BUILD_PROMPT",
			CORE +
				"<MARKETING_WEBSITE><WORKFLOW>one</WORKFLOW></MARKETING_WEBSITE>" +
				"<MARKETING_WEBSITE><MARKETING_WEBSITE>inner</MARKETING_WEBSITE></MARKETING_WEBSITE>",
		);
		const r = repairSpecOnce(dup);
		expect(r.result.ok).toBe(true);
		expect(r.xml).toContain("inner");
		expect(r.xml).toContain("one");
		const lone = canonical(
			"BUILD_PROMPT",
			`${CORE}<LONE_SURFACE/><CURRENT_STATE>x</CURRENT_STATE>`,
		);
		const ro = repairSpecOnce(lone);
		expect(ro.repairs.join(" ")).not.toContain("re-nested");
		expect(ro.xml).toContain("<LONE_SURFACE/>");
		expect(ro.result.failures.filter((f) => f.check === "parse")).toEqual([]);
		expect(ro.result.failures.map((f) => f.code)).toContain("orphan_spawn");
	});

	test("F-7: parser handles single-quoted attrs, > in attrs, comments/CDATA/PI; rejects stray <, outside text, second root", () => {
		const manual =
			`<BUILD_PROMPT grammar='adaptive-tag-grammar/1' corr='${CORR}' data-x="a>b">` +
			`<ORIGINAL>o</ORIGINAL>${CORE}</BUILD_PROMPT>`;
		const v = validateSpecGrammar(manual);
		expect(v.ok).toBe(true);
		expect(v.root?.attrs["data-x"]).toBe("a>b");
		expect(v.warnings.map((w) => w.code)).not.toContain("grammar_stamp_missing");
		const fancy = canonical(
			"BUILD_PROMPT",
			CORE.replace(
				"<SCOPE>s</SCOPE>",
				"<SCOPE><!-- <div> --><?pi x?><![CDATA[<span>]]>text</SCOPE>",
			),
		);
		expect(parseSpec(fancy).failures).toEqual([]);
		const stray = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE>a < b</SCOPE>"),
		);
		expect(parseSpec(stray).failures.map((f) => f.code)).toContain("malformed");
		expect(parseSpec(`junk${fancy}`).failures.map((f) => f.code)).toContain("malformed");
		expect(parseSpec(`${fancy}<EXTRA>x</EXTRA>`).failures.map((f) => f.code)).toContain(
			"malformed",
		);
	});

	test("F-4: expanded-name keys do not collide across namespaces at '_' boundaries; repair does not merge them", () => {
		const xml =
			`<BUILD_PROMPT xmlns:a="urn:a" xmlns:b="urn:a_B" corr="${CORR}" grammar="${GRAMMAR_EDITION}">` +
			`<ORIGINAL>o</ORIGINAL>${CORE}<b:C>one</b:C><a:B_C>two</a:B_C></BUILD_PROMPT>`;
		const v = validateSpecGrammar(xml);
		expect(v.failures.map((f) => f.code)).not.toContain("duplicate_surface");
		const r = repairSpecOnce(xml);
		expect(r.repairs.join(" ")).not.toContain("merged duplicate");
		expect(r.xml).toContain("one");
		expect(r.xml).toContain("two");
	});

	test("F-5: PI target must be followed by whitespace or ?> (<?pi?x?> is malformed; <?pi?> and <?pi x?> pass)", () => {
		const bad = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE><?pi?x?>text</SCOPE>"),
		);
		expect(parseSpec(bad).failures.map((f) => f.code)).toContain("malformed");
		const bare = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE><?pi?>text</SCOPE>"),
		);
		expect(parseSpec(bare).failures).toEqual([]);
		const spaced = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE><?pi x?>text</SCOPE>"),
		);
		expect(parseSpec(spaced).failures).toEqual([]);
	});

	test("F-8/F-9/F-10: canonical record verifies root+stamp, escapes ORIGINAL, path rejects traversal", () => {
		const rec = toCanonicalSpecRecord(
			`<?xml version="1.0"?><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`,
			"</SCOPE><INJECTED>x</INJECTED>",
			"s1",
			CORR,
		);
		expect(rec.xml).toContain("&lt;/SCOPE&gt;");
		expect(specTags(rec.xml)).not.toContain("INJECTED");
		expect(rec.xml).toContain(`grammar="${GRAMMAR_EDITION}"`);
		expect(validateSpecGrammar(rec.xml).ok).toBe(true);
		expect(() => toCanonicalSpecRecord("<NOPE>x</NOPE>", "o", "s1")).toThrow();
		expect(() => canonicalSpecPath("../evil")).toThrow();
		expect(() => canonicalSpecPath("a/b")).toThrow();
		expect(() => canonicalSpecPath("..")).toThrow();
	});

	test("F-4: default-namespace root keeps one code-owned ORIGINAL; prefixed model ORIGINAL stripped; prefixed root rejected", () => {
		const nsRoot = (extraAttrs: string, body: string) =>
			`<BUILD_PROMPT xmlns="urn:spec"${extraAttrs}>${body}</BUILD_PROMPT>`;
		const rec1 = toCanonicalSpecRecord(nsRoot("", CORE), "orig", "s1", CORR);
		expect(validateSpecGrammar(rec1.xml).ok).toBe(true);
		const orig1 = parseSpec(rec1.xml).root!.children.filter((c) => c.name === "ORIGINAL");
		expect(orig1.length).toBe(1);
		expect(orig1[0]!.namespaceURI).toBe("urn:spec");

		const rec2 = toCanonicalSpecRecord(
			nsRoot(' xmlns:u="urn:spec"', `<u:ORIGINAL>paraphrase</u:ORIGINAL>${CORE}`),
			"verbatim",
			"s1",
			CORR,
		);
		expect(rec2.xml).not.toContain("paraphrase");
		expect(validateSpecGrammar(rec2.xml).ok).toBe(true);

		const rec3 = toCanonicalSpecRecord(
			nsRoot(' xmlns:x="urn:other"', `<x:ORIGINAL>paraphrase</x:ORIGINAL><x:ORIGINAL/>${CORE}`),
			"verbatim",
			"s1",
			CORR,
		);
		expect(rec3.xml).not.toContain("paraphrase");
		expect(validateSpecGrammar(rec3.xml).ok).toBe(true);
		expect(parseSpec(rec3.xml).root!.children.filter((c) => c.name === "ORIGINAL").length).toBe(1);

		expect(() =>
			toCanonicalSpecRecord(
				`<u:BUILD_PROMPT xmlns:u="urn:spec">${CORE}</u:BUILD_PROMPT>`,
				"verbatim",
				"s1",
			),
		).toThrow();
	});

	test("F-4/F-5/F-6: expanded-name STATE/TRANSITION resolution is consistent; ORIGINAL stripping is span-based and context-aware", () => {
		const fsm = (stateAttrs: string, from: string) =>
			canonical(
				"BUILD_PROMPT",
				CORE +
					`<SURF><b:STATES><b:STATE ${stateAttrs} /></b:STATES>` +
					`<b:TRANSITIONS><b:TRANSITION b:from="${from}" b:to="${from}"><b:GUARD>always</b:GUARD></b:TRANSITION></b:TRANSITIONS></SURF>`,
			).replace("<BUILD_PROMPT ", '<BUILD_PROMPT xmlns:a="urn:a" xmlns:b="urn:b" ');
		// b:name (element-namespace candidate) is the declared name in both cases.
		expect(
			validateSpecGrammar(fsm('a:name="X" b:name="A"', "A")).failures.map((f) => f.code),
		).not.toContain("fsm_dangling_transition");
		expect(
			validateSpecGrammar(fsm('a:name="A" b:name="X"', "A")).failures.map((f) => f.code),
		).toContain("fsm_dangling_transition");
		expect(
			validateSpecGrammar(fsm('a:name="A" b:name="X"', "X")).failures.map((f) => f.code),
		).not.toContain("fsm_dangling_transition");
		// ORIGINAL-like text in a comment/CDATA and a quoted ">" survive; the real
		// prefixed model ORIGINAL is stripped by parsed span, exactly one remains.
		const tricky = CORE.replace(
			"<SCOPE>s</SCOPE>",
			'<SCOPE data-x="a>b"><!-- <ORIGINAL>fake</ORIGINAL> --><![CDATA[<x:ORIGINAL>fake2</x:ORIGINAL>]]>s</SCOPE>',
		).replace("<CONTEXT>c</CONTEXT>", "<CONTEXT>c</CONTEXT><x:ORIGINAL>paraphrase</x:ORIGINAL>");
		const rec = toCanonicalSpecRecord(
			`<BUILD_PROMPT xmlns="urn:spec" xmlns:x="urn:other">${tricky}</BUILD_PROMPT>`,
			"verbatim",
			"s1",
			CORR,
		);
		expect(rec.xml).not.toContain("paraphrase");
		expect(rec.xml).toContain("<!-- <ORIGINAL>fake</ORIGINAL> -->");
		expect(rec.xml).toContain("<![CDATA[<x:ORIGINAL>fake2</x:ORIGINAL>]]>");
		expect(rec.xml).toContain('data-x="a>b"');
		expect(validateSpecGrammar(rec.xml).ok).toBe(true);
		const rootNs = parseSpec(rec.xml).root!.namespaceURI ?? "";
		const originals = parseSpec(rec.xml).root!.children.filter((c) => c.name === "ORIGINAL");
		expect(originals.length).toBe(1);
		expect(originals[0]!.namespaceURI).toBe(rootNs);
	});

	test("F-13: repeated CRITERION/ITEM/DECISION rows under list parents are not duplicates", () => {
		const rows = canonical(
			"BUILD_PROMPT",
			CORE.replace(
				"<ACCEPTANCE_CRITERIA>observable outcome</ACCEPTANCE_CRITERIA>",
				"<ACCEPTANCE_CRITERIA><CRITERION>a</CRITERION><CRITERION>b</CRITERION></ACCEPTANCE_CRITERIA>",
			).replace("<SCOPE>s</SCOPE>", "<SCOPE><ITEM>a</ITEM><ITEM>b</ITEM></SCOPE>"),
		);
		const v = validateSpecGrammar(rows);
		expect(v.failures.map((f) => f.code)).not.toContain("duplicate_surface");
		expect(v.ok).toBe(true);
		// F-37: DECISION is a single choice and CRITERION repeats only under
		// ACCEPTANCE_CRITERIA - repeated DECISION / CRITERION-under-surface are duplicates.
		const badRows = canonical(
			"BUILD_PROMPT",
			CORE +
				"<SURF><DECISION>d1</DECISION><DECISION>d2</DECISION><CRITERION>a</CRITERION><CRITERION>b</CRITERION></SURF>",
		);
		expect(validateSpecGrammar(badRows).failures.map((f) => f.code)).toContain("duplicate_surface");
	});
});

describe("review findings F-16..F-22 (round-2 regressions)", () => {
	test("F-16: missing/empty endpoints and unnamed STATE fail", () => {
		const missing = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><STATES><STATE name="A" /></STATES><TRANSITION><GUARD>always</GUARD></TRANSITION></SURF>',
		);
		expect(
			validateSpecGrammar(missing).failures.filter((f) => f.code === "fsm_dangling_transition")
				.length,
		).toBe(2);
		const empty = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><STATES><STATE name="A" /></STATES><TRANSITION from="" to="A"><GUARD>always</GUARD></TRANSITION></SURF>',
		);
		expect(validateSpecGrammar(empty).failures.map((f) => f.code)).toContain(
			"fsm_dangling_transition",
		);
		const unnamed = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><STATES><STATE /><STATE name="A" /></STATES></SURF>`,
		);
		expect(validateSpecGrammar(unnamed).failures.map((f) => f.code)).toContain("fsm_unnamed_state");
	});

	test("F-17: sibling surface STATES do not satisfy a transition; same-surface does", () => {
		const cross = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF_A><STATES><STATE name="A" /></STATES></SURF_A><SURF_B><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></SURF_B>',
		);
		expect(
			validateSpecGrammar(cross).failures.filter((f) => f.code === "fsm_dangling_transition")
				.length,
		).toBe(2);
		const rootFsm = canonical(
			"BUILD_PROMPT",
			CORE +
				'<STATES><STATE name="A" /></STATES><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION>',
		);
		expect(validateSpecGrammar(rootFsm).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
	});

	test("F-5: unresolved FSM scopes never share a mutable declared set (no cross-scope/cross-call pollution)", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF_A><TRANSITION from="X" to="X"><GUARD>always</GUARD></TRANSITION></SURF_A><SURF_B><TRANSITION from="X" to="X"><GUARD>always</GUARD></TRANSITION></SURF_B><TRANSITION from="X" to="X"><GUARD>always</GUARD></TRANSITION>',
		);
		const first = validateSpecGrammar(xml).failures.filter(
			(f) => f.code === "fsm_dangling_transition",
		).length;
		const second = validateSpecGrammar(xml).failures.filter(
			(f) => f.code === "fsm_dangling_transition",
		).length;
		expect(first).toBe(6);
		expect(second).toBe(first);
	});

	test("F-18: prompt-permitted root placements are not orphans", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				"<WORKFLOW>subject steps</WORKFLOW><SECURITY_AND_VALIDATION>spec-wide risk</SECURITY_AND_VALIDATION><GRACEFUL_DEGRADATION>spec-wide fallback</GRACEFUL_DEGRADATION><DECISION>spec-wide choice</DECISION><DATA_FLOWS>flows</DATA_FLOWS>",
		);
		const v = validateSpecGrammar(xml);
		expect(v.failures.map((f) => f.code)).not.toContain("orphan_spawn");
		expect(v.ok).toBe(true);
	});

	test("F-19: RESEARCH AMBIGUITIES must be non-empty; descendant rows count", () => {
		const emptyXml = canonical(
			"RESEARCH_PROMPT",
			CORE.replace(
				"<AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>",
				"<AMBIGUITIES/>",
			),
		);
		expect(validateSpecGrammar(emptyXml).failures.map((f) => f.code)).toContain(
			"empty_ambiguities",
		);
		const rows = canonical(
			"RESEARCH_PROMPT",
			CORE.replace(
				"<AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>",
				"<AMBIGUITIES><AMBIGUITY>which?</AMBIGUITY></AMBIGUITIES>",
			),
		);
		expect(validateSpecGrammar(rows).ok).toBe(true);
	});

	test("F-20: pathological nesting returns depth_exceeded, never throws", () => {
		const deep =
			"<BUILD_PROMPT><ORIGINAL>o</ORIGINAL>" +
			CORE +
			"<A>".repeat(5000) +
			"x" +
			"</A>".repeat(5000) +
			"</BUILD_PROMPT>";
		expect(() => parseSpec(deep)).not.toThrow();
		expect(parseSpec(deep).failures.map((f) => f.code)).toContain("depth_exceeded");
		const v = validateSpecGrammar(deep);
		expect(v.ok).toBe(false);
		expect(v.failures.map((f) => f.code)).toContain("depth_exceeded");
		// F-4: parser depth cap is small (32) and failure paths stay bounded.
		const bounded = parseSpec(`<BUILD_PROMPT>${"<A>".repeat(500)}x`);
		expect(bounded.failures.map((f) => f.code)).toContain("depth_exceeded");
		for (const f of bounded.failures) expect(f.path.length).toBeLessThan(200);
	});

	test("F-5: scan depth_exceeded survives a full failure list (specMaxDepth fail-closed)", () => {
		const deep = `${"\u0008".repeat(99)}<BUILD_PROMPT>${"<A>".repeat(40)}x`;
		expect(parseSpec(deep).failures.map((f) => f.code)).toContain("depth_exceeded");
		expect(specMaxDepth(deep)).toBeGreaterThan(MAX_DEPTH);
	});

	test("F-21: DOCTYPE internal subset, entities and namespaced attrs agree with XML", () => {
		const xml =
			'<!DOCTYPE BUILD_PROMPT [<!ENTITY x "a>b">]><BUILD_PROMPT corr="' +
			CORR +
			'" grammar="' +
			GRAMMAR_EDITION +
			'"><ORIGINAL>o</ORIGINAL>' +
			CORE +
			'<SURF><STATES><STATE name="A&amp;B" /></STATES><TRANSITION from="A&amp;B" to="A&amp;B"><GUARD>always</GUARD></TRANSITION></SURF></BUILD_PROMPT>';
		expect(
			validateSpecGrammar(xml).failures.filter((f) => f.code === "fsm_dangling_transition"),
		).toEqual([]);
		const ns = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF xmlns="urn:x" xmlns:ns="urn:x"><STATES><STATE ns:name="A" /></STATES><TRANSITION ns:from="A" ns:to="A"><GUARD>always</GUARD></TRANSITION></SURF>',
		);
		expect(validateSpecGrammar(ns).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
	});

	test("F-5: same-namespace ns:corr is not aliased into attrs.corr; genuine corr still wins", () => {
		const forged = "corr_11111111_forged";
		const xml =
			`<BUILD_PROMPT xmlns="urn:x" xmlns:ns="urn:x" ns:corr="${forged}" grammar="${GRAMMAR_EDITION}">` +
			`<ORIGINAL>o</ORIGINAL>${CORE}</BUILD_PROMPT>`;
		const parsed = parseSpec(xml);
		expect(parsed.root?.attrs.corr).toBeUndefined();
		expect(parsed.root?.attrs["ns:corr"]).toBe(forged);
		const genuine =
			`<BUILD_PROMPT xmlns="urn:x" xmlns:ns="urn:x" corr="${CORR}" ns:corr="${forged}" grammar="${GRAMMAR_EDITION}">` +
			`<ORIGINAL>o</ORIGINAL>${CORE}</BUILD_PROMPT>`;
		expect(parseSpec(genuine).root?.attrs.corr).toBe(CORR);
	});

	test("F-22 (F-35): reconstructed baseline placeholders parse standalone (parse-only; NOT the actual fragments)", () => {
		// F-6 correction: the fixture is text-free, so these are synthetic placeholder
		// records rebuilt from each session's distinct tag list - NOT the actual
		// forensic fragments. This asserts only parse-clean/root-present for the
		// reconstruction and makes NO claim about the real fragments or full-gate
		// pass for pre-grammar baselines (see the F-11 test above).
		const baseline = JSON.parse(
			readFileSync(`${import.meta.dir}/fixtures/baseline-specs.json`, "utf8"),
		) as { session: string; tags: string[] }[];
		expect(baseline.length).toBe(10);
		for (const spec of baseline) {
			const fragment = spec.tags.map((t) => `<${t}>x</${t}>`).join("");
			const record = `<UPLIFTED_PROMPT corr="${CORR}" grammar="${GRAMMAR_EDITION}"><ORIGINAL>baseline</ORIGINAL>${fragment}</UPLIFTED_PROMPT>`;
			expect(parseSpec(record).failures.filter((f) => f.check === "parse")).toEqual([]);
			expect(validateSpecGrammar(record).root).not.toBeNull();
		}
	});

	test("F-27/F-48: sibling sub-surface of same top surface satisfies; other top surface does not", () => {
		const cross = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><SUB_A><STATES><STATE name="A" /></STATES></SUB_A><SUB_B><TRANSITIONS><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></SUB_B></SURF>',
		);
		expect(
			validateSpecGrammar(cross).failures.filter((f) => f.code === "fsm_dangling_transition")
				.length,
		).toBe(0);
		const same = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><SUB_B><STATES><STATE name="A" /></STATES><TRANSITIONS><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></SUB_B></SURF>',
		);
		expect(validateSpecGrammar(same).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
	});

	test("F-28/F-39/F-40: custom entities, invalid numeric refs, duplicate/bare attrs, unbound prefixes fail parse", () => {
		const ent = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><STATES><STATE name="&x;" /></STATES></SURF>`,
		);
		expect(parseSpec(ent).failures.map((f) => f.code)).toContain("malformed");
		const badNum = canonical("BUILD_PROMPT", `${CORE}<SURF>&#0;&#xD800;</SURF>`);
		expect(parseSpec(badNum).failures.filter((f) => f.check === "parse").length).toBeGreaterThan(0);
		const dup = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><STATES><STATE name="A" name="B" /></STATES></SURF>`,
		);
		expect(parseSpec(dup).failures.map((f) => f.code)).toContain("malformed");
		const bare = canonical("BUILD_PROMPT", `${CORE}<SURF><STATES><STATE name /></STATES></SURF>`);
		expect(parseSpec(bare).failures.map((f) => f.code)).toContain("malformed");
		const unbound = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><STATES><STATE ns:name="A" /></STATES></SURF>`,
		);
		expect(parseSpec(unbound).failures.map((f) => f.code)).toContain("malformed");
	});

	test("F-29/F-30: canonical producer rejects malformed/missing-core records; path rejects trailing dot/reserved/long ids", () => {
		expect(() =>
			toCanonicalSpecRecord(`<BUILD_PROMPT>${CORE}</BUILD_PROMPT><EXTRA>x</EXTRA>`, "o", "s1"),
		).toThrow();
		expect(() =>
			toCanonicalSpecRecord("<BUILD_PROMPT><SCOPE>s</SCOPE></BUILD_PROMPT>", "o", "s1"),
		).toThrow();
		expect(() => canonicalSpecPath("evil.")).toThrow();
		expect(() => canonicalSpecPath("CON")).toThrow();
		expect(() => canonicalSpecPath("CON.")).toThrow();
		expect(() => canonicalSpecPath("CON.foo")).toThrow();
		expect(() => canonicalSpecPath("CON.txt")).toThrow();
		expect(() => canonicalSpecPath("COM1.txt")).toThrow();
		// F-4: dotted non-reserved ids succeed; only the stem before the first
		// dot is tested against Windows reserved device names. Trailing -/_
		// is stripped from that stem before the check (F-8), so con-.txt /
		// con_.txt reduce to CON and reject, like con- / con_ below.
		expect(() => canonicalSpecPath("con-.txt")).toThrow();
		expect(() => canonicalSpecPath("con_.txt")).toThrow();
		expect(canonicalSpecPath("COM1x.txt")).toBe("state/COM1x.txt.spec.xml");
		expect(canonicalSpecPath("s1.spec")).toBe("state/s1.spec.spec.xml");
		expect(() => canonicalSpecPath("a".repeat(129))).toThrow();
		expect(canonicalSpecPath("a".repeat(128))).toBe(`state/${"a".repeat(128)}.spec.xml`);
		expect(canonicalSpecPath("s1")).toBe("state/s1.spec.xml");
		// F-4: hyphen/underscore are legitimate trailing chars; empty dot segments reject.
		expect(canonicalSpecPath("s1-")).toBe("state/s1-.spec.xml");
		expect(canonicalSpecPath("s1_")).toBe("state/s1_.spec.xml");
		// F-8: trailing -/_ is legitimate for every stem (only trailing dot
		// and exact reserved stems reject); pins the non-contradictory rule.
		expect(canonicalSpecPath("a-")).toBe("state/a-.spec.xml");
		expect(canonicalSpecPath("a_")).toBe("state/a_.spec.xml");
		expect(() => canonicalSpecPath("con-")).toThrow();
		expect(() => canonicalSpecPath("con_")).toThrow();
		expect(() => canonicalSpecPath("a..b")).toThrow();
		expect(() => canonicalSpecPath("CON..txt")).toThrow();
		// F-9: every malformed position-0 declaration takes the same invalid-declaration path.
		expect(() =>
			toCanonicalSpecRecord(`<?xml?><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`, "o", "s1"),
		).toThrow(/invalid XML declaration/);
		expect(() =>
			toCanonicalSpecRecord(`<?xmlfoo?><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`, "o", "s1"),
		).toThrow(/invalid XML declaration/);
		// F-10: attribute-bearing singular is not merged (attributes would be lost).
		const attrRepair = repairSpecOnce(
			canonical("BUILD_PROMPT", `${CORE}<AMBIGUITY id="x">only</AMBIGUITY>`),
		);
		expect(attrRepair.xml).toContain('<AMBIGUITY id="x">only</AMBIGUITY>');
		expect(attrRepair.repairs.join(" ")).not.toContain("normalised doublet");
		// F-6 round-2: malformed first duplicate sibling is never a merge target.
		const badFirst = canonical("BUILD_PROMPT", `${CORE}<SURF><B></SURF><SURF>later</SURF>`);
		const badRepair = repairSpecOnce(badFirst);
		expect(badRepair.repairs.join(" ")).not.toContain("merged duplicate");
		expect(badRepair.xml).toContain("later");
	});

	test("F-31/F-8: empty surface is an orphan-repair candidate; direct TRANSITION beyond cap is NOT depth-exempt", () => {
		const lone = canonical(
			"BUILD_PROMPT",
			`${CORE}<LONE_SURFACE></LONE_SURFACE><CURRENT_STATE>x</CURRENT_STATE>`,
		);
		const ro = repairSpecOnce(lone);
		expect(ro.repairs.join(" ")).toContain("re-nested");
		expect(ro.xml).toContain("<CURRENT_STATE>x</CURRENT_STATE></LONE_SURFACE>");
		const direct = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><A><B><C><STATES><STATE name="A" /></STATES></C><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></B></A></SURF>',
		);
		expect(
			validateSpecGrammar(direct).failures.filter(
				(f) => f.code === "depth_exceeded" && f.tag === "TRANSITION",
			).length,
		).toBeGreaterThan(0);
	});
});

describe("review findings F-47..F-50 (round-4 regressions)", () => {
	test("F-8: duplicate merge refused when later open tag carries a namespace binding", () => {
		const dup = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF xmlns="urn:x" xmlns:ns="urn:x"><WIDGET>one</WIDGET><WIDGET xmlns:ns="urn:other"><ns:INNER/></WIDGET></SURF>`,
		);
		const r = repairSpecOnce(dup);
		expect(r.xml).toContain("<ns:INNER/>");
		expect(r.result.ok).toBe(false);
	});
	test("F-6: duplicate merge refused when later open tag carries non-xmlns attributes", () => {
		const dup = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><WIDGET>one</WIDGET><WIDGET id="later" data-x="y">two</WIDGET></SURF>`,
		);
		const r = repairSpecOnce(dup);
		expect(r.xml).toContain("<WIDGET>one</WIDGET>");
		expect(r.xml).toContain('<WIDGET id="later" data-x="y">two</WIDGET>');
		expect(r.repairs.join(" ")).not.toContain("merged duplicate");
		expect(r.result.ok).toBe(false);
	});
	test("F-47: bound ns: elements are visible to FSM/skeleton checks", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF xmlns:ns="urn:x"><ns:STATES><ns:STATE name="A" /></ns:STATES><ns:TRANSITIONS><ns:TRANSITION from="A" to="GONE"><ns:GUARD>always</ns:GUARD></ns:TRANSITION></ns:TRANSITIONS></SURF>',
		);
		const v = validateSpecGrammar(xml);
		expect(v.failures.map((f) => f.code)).toContain("fsm_dangling_transition");
		expect(parseSpec(xml).root?.children.find((c) => c.name === "SURF")?.children[0]?.name).toBe(
			"STATES",
		);
	});
	test("F-4: unprefixed FSM attributes resolve on default-namespace elements", () => {
		const fsm = (stateAttrs: string, from: string) =>
			canonical(
				"BUILD_PROMPT",
				CORE +
					`<SURF xmlns="urn:x" xmlns:ns="urn:x"><STATES><STATE ${stateAttrs} /></STATES>` +
					`<TRANSITIONS><TRANSITION from="${from}" to="A"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></SURF>`,
			);
		// Genuine unprefixed name/from/to (empty attribute namespace) resolve
		// even though the elements are in the urn:x default namespace, and
		// the exported attrs alignment keeps the same values.
		const plain = fsm('name="A"', "A");
		expect(validateSpecGrammar(plain).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
		const walk = (n: import("./grammar.ts").SpecNode): import("./grammar.ts").SpecNode[] => [
			n,
			...n.children.flatMap(walk),
		];
		const transition = walk(parseSpec(plain).root!).find((n) => n.name === "TRANSITION");
		expect(transition?.namespaceURI).toBe("urn:x");
		expect(transition?.attrs.from).toBe("A");
		expect(transition?.attrs.to).toBe("A");
		// Genuine unprefixed wins over a same-namespace prefixed sibling.
		expect(
			validateSpecGrammar(fsm('name="A" ns:name="B"', "A")).failures.map((f) => f.code),
		).not.toContain("fsm_dangling_transition");
		expect(
			validateSpecGrammar(fsm('name="A" ns:name="B"', "B")).failures.map((f) => f.code),
		).toContain("fsm_dangling_transition");
	});
	test("F-48: STATES nested deeper under same surface satisfies its transition", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><WRAP><STATES><STATE name="A" /></STATES></WRAP><TRANSITIONS><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></SURF>',
		);
		expect(validateSpecGrammar(xml).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
	});
	test("F-49: unclosed duplicate/orphan is never spliced, content not stranded as passing", () => {
		const dup = canonical("BUILD_PROMPT", `${CORE}<SURF>one</SURF><SURF>two-unclosed`);
		const r = repairSpecOnce(dup);
		expect(r.result.ok).toBe(false);
		expect(r.result.failures.map((f) => f.code)).toContain("malformed");
		const orphan = canonical("BUILD_PROMPT", `${CORE}<SURF>s</SURF><CURRENT_STATE>unclosed-orphan`);
		const ro = repairSpecOnce(orphan);
		expect(ro.repairs.join(" ")).not.toContain("re-nested");
		expect(ro.result.ok).toBe(false);
	});
	test("F-50: truncation reports unclosed_root/malformed; depth_exceeded emitted once per path", () => {
		const deep =
			"<BUILD_PROMPT><ORIGINAL>o</ORIGINAL>" +
			CORE +
			"<A>".repeat(1500) +
			"x" +
			"</A>".repeat(1500) +
			"</BUILD_PROMPT>";
		const p = parseSpec(deep);
		expect(p.failures.map((f) => f.code)).toContain("depth_exceeded");
		expect(p.failures.map((f) => f.code)).toContain("unclosed_root");
		expect(p.failures.map((f) => f.code)).toContain("malformed");
		const v = validateSpecGrammar(deep);
		// F-6: parse depth_exceeded short-circuits nesting checks on the
		// truncated tree; the parse failure is the verdict (never ok).
		expect(v.ok).toBe(false);
		expect(
			v.failures.filter((f) => f.check === "parse" && f.code === "depth_exceeded").length,
		).toBeGreaterThanOrEqual(1);
		expect(v.failures.filter((f) => f.check === "nesting")).toEqual([]);
	});
});

describe("review findings F-54..F-59 (round-5 regressions)", () => {
	test("F-54: canonical producer rejects trailing content after the single root", () => {
		const base = `<BUILD_PROMPT>${CORE}</BUILD_PROMPT>`;
		expect(() => toCanonicalSpecRecord(`${base}<![CDATA[x]]>`, "o", "s1")).toThrow();
		expect(() => toCanonicalSpecRecord(`${base}junk`, "o", "s1")).toThrow();
		expect(() => toCanonicalSpecRecord(`${base}<EXTRA>x</EXTRA>`, "o", "s1")).toThrow();
	});
	test("F-55/F-56: subtree-unclosed splices refused; empty surface re-nests orphan", () => {
		const bad = canonical("BUILD_PROMPT", `${CORE}<AMBIGUITY><B>bold</AMBIGUITY>`);
		const r = repairSpecOnce(bad);
		expect(r.xml).toContain("<AMBIGUITY>");
		expect(r.result.ok).toBe(false);
		const lone = canonical(
			"BUILD_PROMPT",
			`${CORE}<CURRENT_STATE>x</CURRENT_STATE><LONE_SURFACE></LONE_SURFACE>`,
		);
		const ro = repairSpecOnce(lone);
		expect(ro.repairs.join(" ")).toContain("re-nested");
		expect(ro.xml).toContain("<CURRENT_STATE>x</CURRENT_STATE></LONE_SURFACE>");
	});
	test("F-57: qname-mismatched close, multi-colon names, local-duplicate attrs, ns root fail parse", () => {
		const mismatch = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF xmlns:ns="urn:x"><ns:STATES><ns:STATE name="A" /></STATES></SURF>`,
		);
		expect(parseSpec(mismatch).failures.map((f) => f.code)).toContain("malformed");
		const multi = canonical("BUILD_PROMPT", `${CORE}<SURF><a:b:STATE /></SURF>`);
		expect(parseSpec(multi).failures.map((f) => f.code)).toContain("malformed");
		const localDup = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF xmlns:ns="urn:x"><STATES><STATE name="A" ns:name="B" /></STATES></SURF>`,
		);
		expect(parseSpec(localDup).failures.filter((f) => f.check === "parse")).toEqual([]); // F-6: differing expanded names are legal
		const sameUri = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF xmlns:a="urn:x" xmlns:b="urn:x"><STATES><STATE a:name="A" b:name="B" /></STATES></SURF>',
		);
		expect(parseSpec(sameUri).failures.map((f) => f.code)).toContain("malformed"); // F-6: same expanded name is a duplicate
		const closeAttrs = canonical("BUILD_PROMPT", `${CORE}<SURF></SURF foo="x">`);
		expect(parseSpec(closeAttrs).failures.map((f) => f.code)).toContain("malformed");
		expect(
			parseSpec(`<ns:BUILD_PROMPT xmlns:ns="urn:x">${CORE}</ns:BUILD_PROMPT>`).failures.map(
				(f) => f.code,
			),
		).toContain("no_root");
	});
	test("F-58: spec-wide risk tags at root are not orphans and are never re-nested", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				"<SURF>s</SURF><SECURITY_REVIEW>r</SECURITY_REVIEW><HARDENING>h</HARDENING><SECRETS>k</SECRETS>",
		);
		expect(validateSpecGrammar(xml).failures.map((f) => f.code)).not.toContain("orphan_spawn");
		expect(repairSpecOnce(xml).repairs.join(" ")).not.toContain("re-nested");
	});
	test("F-6 round-3: huge ancestor names are segment-bounded in failure paths (no quadratic pathOf)", () => {
		const huge = "A".repeat(5000);
		const xml = `<BUILD_PROMPT><${huge}>${'<C xmlns:xml="urn:x"></C>'.repeat(200)}</${huge}></BUILD_PROMPT>`;
		const { failures } = validateSpecGrammar(xml);
		expect(failures.length).toBeGreaterThan(0);
		expect(failures.length).toBeLessThanOrEqual(100);
		expect(JSON.stringify(failures).length).toBeLessThan(20000);
	});

	test("F-8: huge element names are bounded in failure tag, path and detail (second root, unmatched close, reserved prefix)", () => {
		const huge = "A".repeat(5000);
		const cases = [
			`<BUILD_PROMPT>${CORE}</BUILD_PROMPT><${huge}>x</${huge}>`,
			`<BUILD_PROMPT>${CORE}</${huge}></BUILD_PROMPT>`,
			`<BUILD_PROMPT>${CORE}<xmlns:${huge}>x</xmlns:${huge}></BUILD_PROMPT>`,
			`<BUILD_PROMPT>${CORE}<${huge} xmlns:xmlns="urn:x">x</${huge}></BUILD_PROMPT>`,
		];
		for (const xml of cases) {
			const { failures } = parseSpec(xml);
			expect(failures.length).toBeGreaterThan(0);
			for (const f of failures) {
				expect(f.line.length).toBeLessThan(600);
				expect(f.tag.length).toBeLessThanOrEqual(83);
				expect(f.path.length).toBeLessThan(600);
				expect(f.line).not.toContain("A".repeat(500));
			}
			expect(JSON.stringify(failures).length).toBeLessThan(20000);
		}
	});

	test("F-4: root MERGE_GATE/SECRETS/SECURITY_REVIEW fail as root_spawn (any case/namespace) and are refused canonically", () => {
		for (const variant of [
			"<MERGE_GATE>g</MERGE_GATE>",
			"<secrets>k</secrets>",
			'<ns:SECURITY_REVIEW xmlns:ns="urn:other">r</ns:SECURITY_REVIEW>',
		]) {
			const xml = canonical("BUILD_PROMPT", `${CORE}<SURF>s</SURF>${variant}`);
			const v = validateSpecGrammar(xml);
			expect(v.ok).toBe(false);
			expect(v.failures.map((f) => f.code)).toContain("root_spawn");
			expect(() => toCanonicalSpecRecord(xml, "o", "s1")).toThrow();
		}
		const nested = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><MERGE_GATE>g</MERGE_GATE><SECRETS>k</SECRETS></SURF>`,
		);
		expect(validateSpecGrammar(nested).failures.map((f) => f.code)).not.toContain("root_spawn");
	});
	test("F-59: wide duplicate set repairs (bounded reparses over a linear scan)", () => {
		const wide = canonical("BUILD_PROMPT", CORE + "<SURF>x</SURF>".repeat(50));
		const r = repairSpecOnce(wide);
		expect(r.result.failures.filter((f) => f.check === "parse")).toEqual([]);
		expect(r.xml.match(/<SURF>/g)?.length).toBe(1);
	});
});

describe("review findings F-66..F-67 (round-6 regressions)", () => {
	test("F-66: bare & in text/attrs and in-content declarations fail parse; valid forms pass", () => {
		const bareText = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE>a & b</SCOPE>"),
		);
		expect(parseSpec(bareText).failures.map((f) => f.code)).toContain("malformed");
		expect(validateSpecGrammar(bareText).ok).toBe(false);
		const bareAttr = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><STATES><STATE name="A & B" /></STATES></SURF>`,
		);
		expect(parseSpec(bareAttr).failures.map((f) => f.code)).toContain("malformed");
		const declInContent = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE><!DOCTYPE SCOPE>x</SCOPE>"),
		);
		expect(parseSpec(declInContent).failures.map((f) => f.code)).toContain("malformed");
		const entityInContent = canonical("BUILD_PROMPT", `${CORE}<SURF><!ENTITY x "y">z</SURF>`);
		expect(parseSpec(entityInContent).failures.map((f) => f.code)).toContain("malformed");
		const good = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE>a &amp; b</SCOPE>"),
		);
		expect(parseSpec(good).failures.filter((f) => f.check === "parse")).toEqual([]);
	});
	test("F-5 round-1: '&' immediately after comment/CDATA/PI terminators is entity-scanned", () => {
		for (const frag of ["<!--x-->&bad;", "<![CDATA[x]]>&bad;", "<?pi x?>&bad;"]) {
			const xml = canonical(
				"BUILD_PROMPT",
				CORE.replace("<SCOPE>s</SCOPE>", `<SCOPE>${frag}</SCOPE>`),
			);
			expect(parseSpec(xml).failures.map((f) => f.code)).toContain("malformed");
		}
	});
	test("F-67: oversize wide input is a bounded size_exceeded rejection, repair does not reparse-loop", () => {
		const wide = canonical("BUILD_PROMPT", CORE + "<SURF>x</SURF>".repeat(100_000));
		expect(wide.length).toBeGreaterThan(MAX_PARSE_INPUT_LENGTH);
		const p = parseSpec(wide);
		expect(p.root).toBeNull();
		expect(p.failures.map((f) => f.code)).toContain("size_exceeded");
		expect(validateSpecGrammar(wide).ok).toBe(false);
		const r = repairSpecOnce(wide);
		expect(r.repairs).toEqual([]);
		expect(r.result.ok).toBe(false);
		expect(() => toCanonicalSpecRecord(wide, "o", "s1")).toThrow();
	});
	test("F-7 round-1: nested prefixed model ORIGINAL stripped; unparseable/oversize input fails closed", () => {
		const nested = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF xmlns:x="urn:x"><x:ORIGINAL>evil</x:ORIGINAL>text</SURF>`,
		);
		const rec = toCanonicalSpecRecord(nested, "orig text", "s1");
		expect(rec.xml).not.toContain("evil");
		expect(validateSpecGrammar(rec.xml).ok).toBe(true);
		const oversize =
			`<BUILD_PROMPT>${CORE}<x:ORIGINAL>evil</x:ORIGINAL>` +
			"<SURF>x</SURF>".repeat(100_000) +
			"</BUILD_PROMPT>";
		expect(() => toCanonicalSpecRecord(oversize, "o", "s1")).toThrow();
	});
	test("F-9 round-1: huge duplicate set repair budget is size-bounded", () => {
		const wide = canonical("BUILD_PROMPT", CORE + "<SURF>x</SURF>".repeat(10_000));
		expect(wide.length).toBeGreaterThan(100_000);
		const r = repairSpecOnce(wide);
		expect(r.repairs.length).toBeLessThanOrEqual(10);
		expect(r.result.ok).toBe(false);
	});
	test("repair budget is shared across all three phases (100 total, not per phase)", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE + "<CONSTRAINT>x</CONSTRAINT>".repeat(60) + "<SURF>x</SURF>".repeat(60),
		);
		const r = repairSpecOnce(xml);
		expect(r.repairs.filter((x) => x.includes("normalised doublet"))).toHaveLength(60);
		expect(r.repairs.length).toBeLessThanOrEqual(100);
		expect(r.repairs.filter((x) => x.includes("merged duplicate sibling")).length).toBeLessThan(59);
	});
});

describe("review findings F-1..F-8 (round-7 regressions)", () => {
	test("F-1: literal < in attribute value fails parse and canonical stamping", () => {
		const bad = canonical("BUILD_PROMPT", `${CORE}<SURF data-x='<b>'>x</SURF>`);
		expect(parseSpec(bad).failures.map((f) => f.code)).toContain("malformed");
		expect(validateSpecGrammar(bad).ok).toBe(false);
		const esc = canonical("BUILD_PROMPT", `${CORE}<SURF data-x="&lt;b&gt;">x</SURF>`);
		expect(parseSpec(esc).failures.filter((f) => f.check === "parse")).toEqual([]);
	});
	test("F-2: &; &0; &#; &#x; &#X41; and bare & are malformed entities", () => {
		for (const ent of ["&;", "&0;", "&#;", "&#x;", "&#X41;", "&amp B"]) {
			const xml = canonical(
				"BUILD_PROMPT",
				CORE.replace("<SCOPE>s</SCOPE>", `<SCOPE>a ${ent} b</SCOPE>`),
			);
			expect(parseSpec(xml).failures.map((f) => f.code)).toContain("malformed");
			// F-5: `&#X41;` (uppercase X) stays unexpanded in the tolerant tree.
			expect(parseSpec(xml).root!.children.find((c) => c.name === "SCOPE")!.text).toContain(ent);
		}
	});
	test("F-4: STATEs in a different namespace URI do not satisfy a TRANSITION", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF xmlns:a="urn:a" xmlns:b="urn:b"><a:STATES><a:STATE name="A" /></a:STATES><b:TRANSITIONS><b:TRANSITION from="A" to="A"><b:GUARD>always</b:GUARD></b:TRANSITION></b:TRANSITIONS></SURF>',
		);
		expect(validateSpecGrammar(xml).failures.map((f) => f.code)).toContain(
			"fsm_dangling_transition",
		);
		const same = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF xmlns:a="urn:a"><a:STATES><a:STATE name="A" /></a:STATES><a:TRANSITIONS><a:TRANSITION from="A" to="A"><a:GUARD>always</a:GUARD></a:TRANSITION></a:TRANSITIONS></SURF>',
		);
		expect(validateSpecGrammar(same).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
	});
	test("F-5/F-3: root HOSTING_DECISION is orphan and never re-nested under a sole surface", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF>s</SURF><HOSTING_DECISION>cloud</HOSTING_DECISION>`,
		);
		expect(validateSpecGrammar(xml).failures.map((f) => f.code)).toContain("orphan_spawn");
		const r = repairSpecOnce(xml);
		expect(r.repairs.join(" ")).not.toContain("re-nested");
		expect(r.xml).toContain("<HOSTING_DECISION>cloud</HOSTING_DECISION></BUILD_PROMPT>");
		expect(r.result.ok).toBe(false);
	});
	test("F-6: repair reparse budget is shared across phases (<=100 repairs)", () => {
		const wide = canonical("BUILD_PROMPT", CORE + "<SURF>x</SURF>".repeat(150));
		const r = repairSpecOnce(wide);
		expect(r.repairs.length).toBeLessThanOrEqual(100);
		expect(r.result.ok).toBe(false);
	});
});

describe("review findings F-1..F-4 (round-8 regressions)", () => {
	test("F-6: leading comment/PI prolog is rejected in parse; any prolog is rejected in the canonical record", () => {
		for (const prolog of ["<!--c-->", "<?pi x?>"]) {
			const xml = `${prolog}<BUILD_PROMPT>${CORE}</BUILD_PROMPT>`;
			expect(parseSpec(xml).failures.map((f) => f.code)).toContain("malformed");
			expect(() => toCanonicalSpecRecord(xml, "orig text", "s1", CORR)).toThrow();
		}
		// A valid DOCTYPE parses cleanly (round-10 contract) but is never
		// preserved into a canonical record.
		const doctypeXml = `<!DOCTYPE BUILD_PROMPT><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`;
		expect(parseSpec(doctypeXml).failures.map((f) => f.code)).not.toContain("malformed");
		expect(() => toCanonicalSpecRecord(doctypeXml, "orig text", "s1", CORR)).toThrow();
	});
	test("F-4: prompt root list stays in sync with ROOT_TAGS; unknown/prefixed roots rejected", () => {
		const section = UPLIFT_SYSTEM_PROMPT.slice(
			UPLIFT_SYSTEM_PROMPT.indexOf("Pick exactly one root:"),
			UPLIFT_SYSTEM_PROMPT.indexOf("Required children"),
		);
		const listed = [...section.matchAll(/^- ([A-Z_]+) -/gm)].map((m) => m[1]);
		expect(listed).toEqual([...ROOT_TAGS]);
		const unknown = `<FOO_PROMPT>${CORE}</FOO_PROMPT>`;
		const parsed = parseSpec(unknown);
		expect(parsed.root).toBeNull();
		expect(parsed.failures[0]?.code).toBe("no_root");
		expect(() => toCanonicalSpecRecord(unknown, "o", "s1")).toThrow();
		const prefixed = `<u:BUILD_PROMPT xmlns:u="urn:x">${CORE}</u:BUILD_PROMPT>`;
		expect(parseSpec(prefixed).failures[0]?.code).toBe("no_root");
		expect(() => toCanonicalSpecRecord(prefixed, "o", "s1")).toThrow();
	});
	test("F-2: prompt root list agrees with registry for DESIGN_SYSTEM_CONTINUITY (root:false)", () => {
		expect(TAG_REGISTRY.find((e) => e.tag === "DESIGN_SYSTEM_CONTINUITY")?.root).toBe(false);
		const section = UPLIFT_SYSTEM_PROMPT.slice(
			UPLIFT_SYSTEM_PROMPT.indexOf("Add when relevant"),
			UPLIFT_SYSTEM_PROMPT.indexOf("Shape hint"),
		);
		expect(section).not.toContain("\n- DESIGN_SYSTEM_CONTINUITY");
		expect(section).toContain("DESIGN_SYSTEM_CONTINUITY under its surface");
	});
	test("F-3: namespaced duplicate/doublet repair preserves qualified names", () => {
		const dup = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF xmlns:ns="urn:x"><ns:WIDGET/><ns:WIDGET>inner</ns:WIDGET></SURF>`,
		);
		const rd = repairSpecOnce(dup);
		expect(rd.xml).toContain("<ns:WIDGET>inner</ns:WIDGET>");
		expect(rd.xml).not.toContain("<WIDGET>");
		const noPlural =
			`<BUILD_PROMPT xmlns:ns="urn:x" corr="${CORR}" grammar="${GRAMMAR_EDITION}"><ORIGINAL>o</ORIGINAL>` +
			CORE.replace("<AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>", "") +
			"<ns:AMBIGUITY>only</ns:AMBIGUITY></BUILD_PROMPT>";
		// F-7: a foreign-namespace singular is not the core doublet - left untouched.
		expect(repairSpecOnce(noPlural).xml).toContain("<ns:AMBIGUITY>only</ns:AMBIGUITY>");
		expect(repairSpecOnce(noPlural).xml).not.toContain("<ns:AMBIGUITIES>");
		const selfClosingPlural =
			`<BUILD_PROMPT xmlns:ns="urn:x" corr="${CORR}" grammar="${GRAMMAR_EDITION}"><ORIGINAL>o</ORIGINAL>` +
			CORE.replace(
				"<AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>",
				"<ns:AMBIGUITIES/>",
			) +
			"<ns:AMBIGUITY>x</ns:AMBIGUITY></BUILD_PROMPT>";
		expect(repairSpecOnce(selfClosingPlural).xml).toContain("<ns:AMBIGUITY>x</ns:AMBIGUITY>");
		expect(repairSpecOnce(selfClosingPlural).xml).toContain("<ns:AMBIGUITIES/>");
	});
	test("F-4: PHASE repeats only under PHASES or a surface-like depth-2 parent, not a core section", () => {
		const underCore = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE><PHASE>a</PHASE><PHASE>b</PHASE></SCOPE>"),
		);
		expect(validateSpecGrammar(underCore).failures.map((f) => f.code)).toContain(
			"duplicate_surface",
		);
		const underSurface = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><PHASE>a</PHASE><PHASE>b</PHASE></SURF>`,
		);
		expect(validateSpecGrammar(underSurface).failures.map((f) => f.code)).not.toContain(
			"duplicate_surface",
		);
		const underPhases = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><PHASES><PHASE>a</PHASE><PHASE>b</PHASE></PHASES></SURF>`,
		);
		expect(validateSpecGrammar(underPhases).failures.map((f) => f.code)).not.toContain(
			"duplicate_surface",
		);
	});
});

describe("review findings F-1..F-7 (round-9 regressions)", () => {
	test("F-1: CONTEXT and APP_CONTEXT together fail skeleton", () => {
		const both = canonical(
			"BUILD_PROMPT",
			CORE.replace("<CONTEXT>c</CONTEXT>", "<CONTEXT>c</CONTEXT><APP_CONTEXT>app</APP_CONTEXT>"),
		);
		const v = validateSpecGrammar(both);
		expect(v.ok).toBe(false);
		expect(v.failures.some((f) => f.check === "skeleton")).toBe(true);
	});
	test("F-2: sole spec-wide root section is never an orphan-repair candidate", () => {
		for (const wide of ["MERGE_GATE", "SECURITY_REVIEW", "WORKFLOW", "DATA_FLOWS"]) {
			const xml = canonical(
				"BUILD_PROMPT",
				`${CORE}<${wide}>wide</${wide}><CURRENT_STATE>x</CURRENT_STATE>`,
			);
			const r = repairSpecOnce(xml);
			expect(r.repairs.join(" ")).not.toContain("re-nested");
			expect(r.xml).toContain("<CURRENT_STATE>x</CURRENT_STATE></BUILD_PROMPT>");
			expect(r.result.failures.map((f) => f.code)).toContain("orphan_spawn");
		}
	});
	test("F-3: root TRANSITIONS container / root wrapper transitions see root-direct STATES", () => {
		const container = canonical(
			"BUILD_PROMPT",
			CORE +
				'<STATES><STATE name="A" /></STATES><TRANSITIONS><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></TRANSITIONS>',
		);
		expect(validateSpecGrammar(container).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
		const wrapper = canonical(
			"BUILD_PROMPT",
			CORE +
				'<STATES><STATE name="A" /></STATES><WRAP><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></WRAP>',
		);
		expect(validateSpecGrammar(wrapper).failures.map((f) => f.code)).toContain(
			"fsm_dangling_transition",
		); // F-4: surface-like WRAP does not leak root scope
	});
	test("F-4/F-6: DOCTYPE subset comments terminate promptly; any DOCTYPE is rejected in a canonical record", () => {
		const bad =
			"<!DOCTYPE BUILD_PROMPT [<!--" +
			"<!--x".repeat(1000) +
			"]>" +
			canonical("BUILD_PROMPT", CORE);
		expect(parseSpec(bad).failures.map((f) => f.code)).toContain("malformed");
		const good = `<!DOCTYPE BUILD_PROMPT [<!-- a > b -->]>${canonical("BUILD_PROMPT", CORE)}`;
		expect(parseSpec(good).failures.map((f) => f.code)).not.toContain("malformed");
		expect(validateSpecGrammar(good).ok).toBe(true);
		expect(() => toCanonicalSpecRecord(good, "o", "s1")).toThrow();
	});
	test("F-5: lone self-closing namespaced singular is reported, never renamed (F-6)", () => {
		// Same expanded namespace as the root (default xmlns + ns: both urn:x):
		// a root-ns singular doublet with no plural sibling is never renamed -
		// renaming would invent the plural section (F-6 lone-singular rule).
		const noPlural =
			`<BUILD_PROMPT xmlns="urn:x" xmlns:ns="urn:x" corr="${CORR}" grammar="${GRAMMAR_EDITION}"><ORIGINAL>o</ORIGINAL>` +
			CORE.replace("<AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>", "") +
			"<ns:AMBIGUITY/></BUILD_PROMPT>";
		const r = repairSpecOnce(noPlural);
		expect(r.xml).toContain("<ns:AMBIGUITY/>");
		expect(r.xml).not.toContain("<ns:AMBIGUITIES>");
		expect(r.result.failures.map((f) => f.code)).toContain("vocabulary_doublet");
	});
	test("F-6: repeated PHASE under a spec-wide root section is a duplicate", () => {
		const underWorkflow = canonical(
			"BUILD_PROMPT",
			`${CORE}<WORKFLOW><PHASE>a</PHASE><PHASE>b</PHASE></WORKFLOW>`,
		);
		expect(validateSpecGrammar(underWorkflow).failures.map((f) => f.code)).toContain(
			"duplicate_surface",
		);
	});
	test("F-7/F-6: combined prologs reject; unterminated prolog comment rejects", () => {
		for (const prolog of [
			`<?xml version="1.0"?><!--c-->`,
			`<!--c--><?pi x?>`,
			`<!DOCTYPE BUILD_PROMPT><!--c-->`,
		]) {
			expect(() =>
				toCanonicalSpecRecord(
					`${prolog}<BUILD_PROMPT>${CORE}</BUILD_PROMPT>`,
					"orig text",
					"s1",
					CORR,
				),
			).toThrow();
		}
		expect(() =>
			toCanonicalSpecRecord(`<!--unterminated<BUILD_PROMPT>${CORE}</BUILD_PROMPT>`, "o", "s1"),
		).toThrow();
	});
});

describe("review findings F-4..F-9 (round-10 regressions)", () => {
	test("F-4: surface with no STATES does not see root-direct STATES", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				'<STATES><STATE name="A" /></STATES><SURF><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></SURF>',
		);
		expect(
			validateSpecGrammar(xml).failures.filter((f) => f.code === "fsm_dangling_transition").length,
		).toBe(2);
	});
	test("F-5: root TRANSITIONS with nested STATES sees only its own scope", () => {
		const toRoot = canonical(
			"BUILD_PROMPT",
			CORE +
				'<STATES><STATE name="A" /></STATES><TRANSITIONS><STATES><STATE name="B" /></STATES><TRANSITION from="A" to="B"><GUARD>always</GUARD></TRANSITION></TRANSITIONS>',
		);
		expect(
			validateSpecGrammar(toRoot).failures.filter((f) => f.code === "fsm_dangling_transition")
				.length,
		).toBe(1);
		const toOwn = canonical(
			"BUILD_PROMPT",
			CORE +
				'<STATES><STATE name="A" /></STATES><TRANSITIONS><STATES><STATE name="B" /></STATES><TRANSITION from="B" to="B"><GUARD>always</GUARD></TRANSITION></TRANSITIONS>',
		);
		expect(validateSpecGrammar(toOwn).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
	});
	test("F-6 round-1/F-5: unprefixed attribute wins over prefixed (expanded-name semantics)", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF xmlns:ns="urn:x"><STATES><STATE name="A" ns:name="B" /></STATES></SURF>`,
		);
		const state = parseSpec(xml).root!.children.find((c) => c.name === "SURF")!.children[0]!
			.children[0]!;
		// F-6 round-1: unprefixed name (no namespace) is a different expanded
		// name from ns:name and wins; the prefixed value stays under its own key.
		expect(state.attrs.name).toBe("A");
		expect(state.attrs["ns:name"]).toBe("B");
		const fsmXml = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><b:STATES><b:STATE name="X" b:name="A" /></b:STATES>' +
				'<b:TRANSITIONS><b:TRANSITION from="B" b:from="A" b:to="A" to="B"><b:GUARD>always</b:GUARD></b:TRANSITION></b:TRANSITIONS></SURF>',
		).replace("<BUILD_PROMPT ", '<BUILD_PROMPT xmlns:b="urn:b" ');
		const fsmRoot = parseSpec(fsmXml).root!;
		const stateNode = findAll(fsmRoot, "STATE")[0]!;
		const transitionNode = findAll(fsmRoot, "TRANSITION")[0]!;
		expect(stateNode.attrs.name).toBe("X");
		expect(stateNode.attrs["b:name"]).toBe("A");
		expect(transitionNode.attrs.from).toBe("B");
		expect(transitionNode.attrs.to).toBe("B");
		// Declared state is X (unprefixed); from/to B therefore dangle.
		expect(validateSpecGrammar(fsmXml).failures.map((f) => f.code)).toContain(
			"fsm_dangling_transition",
		);
	});
	test("F-5 round-2: many foreign-prefixed attributes resolve in one pass (no O(A^2) alignment)", () => {
		const foreign = Array.from({ length: 12_000 }, (_, i) => `other:a${i}="v${i}"`).join(" ");
		const xml = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF xmlns:other="urn:other" xmlns:same="urn:self">` +
				`<same:WIDGET ${foreign} other:from="bad" same:from="good" same:to="P" to="U" same:name="N" />` +
				`</SURF>`,
		);
		const started = Date.now();
		const widget = findAll(parseSpec(xml).root!, "WIDGET")[0]!;
		expect(Date.now() - started).toBeLessThan(5_000);
		// Foreign-prefixed attributes never resolve as the plain local...
		expect(widget.attrs.a0).toBeUndefined();
		expect(widget.attrs.a11999).toBeUndefined();
		expect(widget.attrs["other:a0"]).toBe("v0");
		// ...the first same-element-namespace prefixed attribute wins...
		expect(widget.attrs.from).toBe("good");
		expect(widget.attrs.name).toBe("N");
		// ...and a genuine unprefixed attribute wins regardless of order.
		expect(widget.attrs.to).toBe("U");
	});
	test("F-7: deep chain repair completes without quadratic rescans", () => {
		const deep = canonical("BUILD_PROMPT", `${CORE + "<A>".repeat(900)}x${"</A>".repeat(900)}`);
		const r = repairSpecOnce(deep);
		expect(r.result.ok).toBe(false);
		expect(r.result.failures.map((f) => f.code)).toContain("depth_exceeded");
	});
	test("F-8: sole generic <ITEM> is never an orphan re-nesting candidate", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			`${CORE}<ITEM><CURRENT_STATE>x</CURRENT_STATE></ITEM><CURRENT_STATE>y</CURRENT_STATE>`,
		);
		const r = repairSpecOnce(xml);
		expect(r.repairs.join(" ")).not.toContain("re-nested");
		expect(r.result.failures.map((f) => f.code)).toContain("orphan_spawn");
	});
	test("round2 F-4/F-5/F-6: proto attrs retained, reserved xml PI and empty ns bindings fail parse", () => {
		const protoRoot = parseSpec(
			canonical("BUILD_PROMPT", `${CORE}<SURF __proto__="p" constructor="c" toString="t">x</SURF>`),
		).root!;
		const surf = protoRoot.children.find((c) => c.name === "SURF")!;
		const attrOf = (o: Record<string, string>, k: string): string | undefined => o[k];
		expect(attrOf(surf.attrs, "__proto__")).toBe("p");
		expect(attrOf(surf.attrs, "constructor")).toBe("c");
		expect(attrOf(surf.attrs, "toString")).toBe("t");
		const plain = parseSpec(canonical("BUILD_PROMPT", `${CORE}<SURF>x</SURF>`)).root!.children.find(
			(c) => c.name === "SURF",
		)!;
		expect("constructor" in plain.attrs).toBe(false);
		expect(plain.attrs.constructor).toBeUndefined();
		for (const pi of ["<?xml v?>", "<?XML v?>", "<?Xml v?>"])
			expect(
				parseSpec(
					canonical("BUILD_PROMPT", CORE.replace("<SCOPE>s</SCOPE>", `<SCOPE>${pi}text</SCOPE>`)),
				).failures.map((f) => f.code),
			).toContain("malformed");
		expect(parseSpec(`<?xml version="1.0"?>${canonical("BUILD_PROMPT", CORE)}`).failures).toEqual(
			[],
		);
		// Trailing non-XML whitespace (NBSP, form feed) is not declaration S.
		for (const bad of [" ", "\f"])
			expect(
				parseSpec(`<?xml version="1.0"${bad}?>${canonical("BUILD_PROMPT", CORE)}`).failures.map(
					(f) => f.code,
				),
			).toContain("malformed");
		expect(
			parseSpec(` <?xml version="1.0"?>${canonical("BUILD_PROMPT", CORE)}`).failures.map(
				(f) => f.code,
			),
		).toContain("malformed");
		expect(
			parseSpec(
				canonical("BUILD_PROMPT", `${CORE}<SURF xmlns:ns=""><ns:WIDGET>x</ns:WIDGET></SURF>`),
			).failures.map((f) => f.code),
		).toContain("malformed");
		expect(
			parseSpec(canonical("BUILD_PROMPT", `${CORE}<SURF xmlns="">x</SURF>`)).failures.map(
				(f) => f.code,
			),
		).toContain("malformed");
	});
});

describe("review findings F-2/F-3 (round-11 regressions)", () => {
	test("F-7: identical TRANSITION split between root and root TRANSITIONS is a duplicate", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			`${CORE}<STATES><STATE name="A"/></STATES><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION><TRANSITIONS><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></TRANSITIONS>`,
		);
		expect(
			validateSpecGrammar(xml).failures.filter((f) => f.code === "fsm_duplicate_transition"),
		).toHaveLength(1);
	});

	test("F-2: surface with no STATES never unions root-direct STATES", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			`${CORE}<STATES><STATE name="root-state"/></STATES><SURFACE_A><TRANSITIONS><TRANSITION from="root-state" to="root-state"/></TRANSITIONS></SURFACE_A>`,
		);
		const dangling = validateSpecGrammar(xml).failures.filter(
			(f) => f.code === "fsm_dangling_transition",
		);
		expect(dangling).toHaveLength(2);
	});

	test("F-2: non-surface wrapper with own STATES never unions root-direct STATES", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			`${CORE}<STATES><STATE name="root-only"/></STATES><TRANSITIONS><STATES><STATE name="own-state"/></STATES><TRANSITION from="own-state" to="root-only"/></TRANSITIONS>`,
		);
		const dangling = validateSpecGrammar(xml).failures.filter(
			(f) => f.code === "fsm_dangling_transition",
		);
		expect(dangling).toHaveLength(1);
		expect(dangling[0]?.line ?? "").toContain('to="root-only"');
	});

	test("F-3: grammar= inside another attribute value does not suppress stamping", () => {
		const rec = toCanonicalSpecRecord(
			`<BUILD_PROMPT data-x=" grammar=">${CORE}</BUILD_PROMPT>`,
			"orig",
			"f3stamp",
			CORR,
		);
		expect(rec.xml).toContain(`grammar="${GRAMMAR_EDITION}"`);
		expect(validateSpecGrammar(rec.xml).ok).toBe(true);
	});
});

describe("review findings F-4..F-8 (round-10 regressions)", () => {
	test("F-4: reserved-name variants and trailing punctuation session ids rejected", () => {
		for (const bad of ["CONSOLE", "COM0", "com0", "con.", "CON "])
			expect(() => canonicalSpecPath(bad), bad).toThrow();
		expect(canonicalSpecPath("s1")).toBe("state/s1.spec.xml");
	});
	test("F-6/F-8: unbound prefixed from/to fail closed; reserved names decided on written filename", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><STATES><STATE name="A" /></STATES><TRANSITION a:from="A" a:to="A"><GUARD>always</GUARD></TRANSITION></SURF>`,
		);
		// Fail-closed contract (F-28, real-XML parity): an unbound prefix is a
		// parse-level malformed failure, and validateSpecGrammar reports parse
		// failures alone as the complete verdict on the partial tree (F-6
		// short-circuit, locked by "a parse failure short-circuits
		// skeleton/nesting/duplicate"). The from/to values are never resolved,
		// so the spec is refused without needing the dangling-FSM code path.
		expect(validateSpecGrammar(xml).failures.map((f) => f.code)).toContain("malformed");
		for (const bad of ["CON.foo", "con.txt", "COM1.txt"])
			expect(() => canonicalSpecPath(bad), bad).toThrow();
		expect(canonicalSpecPath("COM1x")).toBe("state/COM1x.spec.xml");
	});
	test("F-5/F-6 round-2: exact-segment reserved names; foreign-only FSM attrs do not resolve", () => {
		expect(() => canonicalSpecPath("con-.txt")).toThrow();
		expect(() => canonicalSpecPath("con_.txt")).toThrow();
		const xml = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF xmlns:a="urn:a"><STATES><STATE a:name="A" /></STATES><TRANSITION a:from="A" a:to="A"><GUARD>always</GUARD></TRANSITION></SURF>`,
		);
		expect(validateSpecGrammar(xml).failures.map((f) => f.code)).toContain(
			"fsm_dangling_transition",
		);
	});
	test("F-5: foreign-namespace FSM leaf under same-local parent is not depth-exempt", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF xmlns:b="urn:b"><A><B><TRANSITIONS><b:TRANSITION from="A" to="A"><b:GUARD>x</b:GUARD></b:TRANSITION></TRANSITIONS></B></A></SURF>',
		);
		expect(specMaxDepth(xml)).toBeGreaterThan(4);
		expect(validateSpecGrammar(xml).failures.map((f) => f.code)).toContain("depth_exceeded");
	});
	test("F-6: STATE buried under STATES wrapper declares no state", () => {
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF><STATES><WRAP><STATE name="A" /></WRAP></STATES><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></SURF>',
		);
		expect(validateSpecGrammar(xml).failures.map((f) => f.code)).toContain(
			"fsm_dangling_transition",
		);
	});
	test("F-4/F-5/F-11 (round-1): COM10 allowed, invalid XML declaration rejected, root WRAP does not leak scope", () => {
		// F-4 round-1: only single-digit COM/LPT names are Windows-reserved.
		expect(canonicalSpecPath("COM10")).toBe("state/COM10.spec.xml");
		expect(canonicalSpecPath("LPT10")).toBe("state/LPT10.spec.xml");
		// F-8 round-1: space/punct-before-dot reserved forms rejected; lookalikes pass.
		for (const bad of ["CON .txt", "aux .txt", "COM1 .x"])
			expect(() => canonicalSpecPath(bad), bad).toThrow();
		// F-8 round-2: trailing -/_ stripped from stem before reserved check.
		expect(() => canonicalSpecPath("con-.txt")).toThrow();
		expect(() => canonicalSpecPath("con_.txt")).toThrow();
		expect(canonicalSpecPath("COM1x")).toBe("state/COM1x.spec.xml");
		expect(canonicalSpecPath("CONSOLE1")).toBe("state/CONSOLE1.spec.xml");
		// F-5 round-1: a version-less/malformed declaration fails closed in the
		// producer instead of being silently stripped; a valid one is stripped.
		expect(() =>
			toCanonicalSpecRecord("<?xml?><BUILD_PROMPT><SCOPE>s</SCOPE></BUILD_PROMPT>", "o", "s1"),
		).toThrow();
		expect(() =>
			toCanonicalSpecRecord(
				`<?xml version="2.0"?>${canonical("BUILD_PROMPT", CORE)}`,
				"the brief",
				"s1",
			),
		).toThrow();
		const rec = toCanonicalSpecRecord(
			`<?xml version="1.0"?>${canonical("BUILD_PROMPT", CORE)}`,
			"the brief",
			"s1",
		);
		expect(rec.xml.startsWith("<BUILD_PROMPT")).toBe(true);
		// F-11 round-1: TRANSITION under WRAP inside root TRANSITIONS sees no
		// root STATES, while the direct root-container form still does.
		const wrapped = canonical(
			"BUILD_PROMPT",
			CORE +
				'<STATES><STATE name="A" /></STATES><TRANSITIONS><WRAP><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></WRAP></TRANSITIONS>',
		);
		expect(validateSpecGrammar(wrapped).failures.map((f) => f.code)).toContain(
			"fsm_dangling_transition",
		);
		const direct = canonical(
			"BUILD_PROMPT",
			CORE +
				'<STATES><STATE name="A" /></STATES><TRANSITIONS><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></TRANSITIONS>',
		);
		expect(validateSpecGrammar(direct).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
	});
	test("F-7: expanded-name duplicate/skeleton/orphan/doublet checks", () => {
		const diffNs = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF xmlns:a="urn:a" xmlns:b="urn:b"><a:WIDGET>one</a:WIDGET><b:WIDGET>two</b:WIDGET></SURF>',
		);
		expect(validateSpecGrammar(diffNs).failures.map((f) => f.code)).not.toContain(
			"duplicate_surface",
		);
		const repaired = repairSpecOnce(diffNs);
		expect(repaired.repairs.join(" ")).not.toContain("merged duplicate");
		expect(repaired.xml).toContain("one");
		expect(repaired.xml).toContain("two");
		const foreignScope = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", '<ns:SCOPE xmlns:ns="urn:x">s</ns:SCOPE>'),
		);
		expect(
			validateSpecGrammar(foreignScope).failures.some(
				(f) => f.code === "missing_child" && f.tag === "SCOPE",
			),
		).toBe(true);
		const foreignOrphan = canonical(
			"BUILD_PROMPT",
			`${CORE}<ns:CURRENT_STATE xmlns:ns="urn:x">x</ns:CURRENT_STATE>`,
		);
		expect(validateSpecGrammar(foreignOrphan).failures.map((f) => f.code)).not.toContain(
			"orphan_spawn",
		);
		const foreignDoublet = canonical(
			"BUILD_PROMPT",
			`${CORE}<ns:AMBIGUITY xmlns:ns="urn:x">x</ns:AMBIGUITY>`,
		);
		expect(validateSpecGrammar(foreignDoublet).failures.map((f) => f.code)).not.toContain(
			"vocabulary_doublet",
		);
	});
	test("F-4/F-5/F-6: ]]>/comment/invalid-char, attr normalisation, namespace-safe repair", () => {
		// F-4: character-data, comment and invalid-character rejection
		const cdataBad = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE>a ]]> b</SCOPE>"),
		);
		expect(parseSpec(cdataBad).failures.map((f) => f.code)).toContain("malformed");
		expect(validateSpecGrammar(cdataBad).ok).toBe(false);
		const commentBad = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE><!-- a -- b -->x</SCOPE>"),
		);
		expect(parseSpec(commentBad).failures.map((f) => f.code)).toContain("malformed");
		const ctrlText = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE>ab</SCOPE>"),
		);
		expect(parseSpec(ctrlText).failures.map((f) => f.code)).toContain("malformed");
		const ctrlAttr = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF><STATES><STATE name="AB" /></STATES></SURF>`,
		);
		expect(parseSpec(ctrlAttr).failures.map((f) => f.code)).toContain("malformed");
		const good4 = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", "<SCOPE><!-- a - b --><![CDATA[x]]y]]>ok</SCOPE>"),
		);
		expect(parseSpec(good4).failures.filter((f) => f.check === "parse")).toEqual([]);
		// F-5: literal TAB/LF/CR normalise to space; character references preserved
		const fsm = (nameAttr: string, fromAttr: string) =>
			canonical(
				"BUILD_PROMPT",
				CORE +
					`<SURF><STATES><STATE name="${nameAttr}" /></STATES><TRANSITION from="${fromAttr}" to="${fromAttr}"><GUARD>always</GUARD></TRANSITION></SURF>`,
			);
		const tabState = parseSpec(fsm("A\tB", "A B")).root!;
		expect(findAll(tabState, "STATE")[0]!.attrs.name).toBe("A B");
		expect(findAll(tabState, "STATE")[0]!.attrs.name).toBe("A B");
		expect(parseSpec(fsm("A&#9;B", "x")).root!.children.length).toBeGreaterThan(0);
		expect(findAll(parseSpec(fsm("A&#9;B", "x")).root!, "STATE")[0]!.attrs.name).toBe("A\tB");
		expect(findAll(parseSpec(fsm("A\nB", "x")).root!, "STATE")[0]!.attrs.name).toBe("A B");
		expect(findAll(parseSpec(fsm("A\r\nB", "x")).root!, "STATE")[0]!.attrs.name).toBe("A B");
		expect(validateSpecGrammar(fsm("A\tB", "A B")).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
		expect(validateSpecGrammar(fsm("A&#9;B", "A\tB")).failures.map((f) => f.code)).toContain(
			"fsm_dangling_transition",
		);
		// F-6: namespace-lossy merge / re-nesting refused; safe cases still repair
		const dupLossy = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF>one</SURF><SURF xmlns:ns="urn:x"><ns:WIDGET>inner</ns:WIDGET></SURF>`,
		);
		const rLossy = repairSpecOnce(dupLossy);
		expect(rLossy.repairs.join(" ")).not.toContain("merged duplicate");
		expect(rLossy.result.failures.filter((f) => f.check === "parse")).toEqual([]);
		expect(rLossy.result.failures.map((f) => f.code)).toContain("duplicate_surface");
		const dupSafe = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF xmlns:ns="urn:x">one</SURF><SURF xmlns:ns="urn:x"><ns:WIDGET>inner</ns:WIDGET></SURF>`,
		);
		const rSafe = repairSpecOnce(dupSafe);
		expect(rSafe.repairs.join(" ")).toContain("merged duplicate");
		expect(rSafe.result.ok).toBe(true);
		const orphanLossy =
			`<BUILD_PROMPT corr="${CORR}" grammar="${GRAMMAR_EDITION}" xmlns:ns="urn:root"><ORIGINAL>o</ORIGINAL>${CORE}` +
			`<SURF xmlns:ns="urn:surf">s</SURF><CURRENT_STATE><ns:WIDGET>w</ns:WIDGET></CURRENT_STATE></BUILD_PROMPT>`;
		const roLossy = repairSpecOnce(orphanLossy);
		expect(roLossy.repairs.join(" ")).not.toContain("re-nested");
		expect(roLossy.result.failures.map((f) => f.code)).toContain("orphan_spawn");
		const orphanSafe =
			`<BUILD_PROMPT corr="${CORR}" grammar="${GRAMMAR_EDITION}" xmlns:ns="urn:root"><ORIGINAL>o</ORIGINAL>${CORE}` +
			`<SURF>s</SURF><CURRENT_STATE><ns:WIDGET>w</ns:WIDGET></CURRENT_STATE></BUILD_PROMPT>`;
		expect(repairSpecOnce(orphanSafe).repairs.join(" ")).toContain("re-nested");
		// Default-namespace analogue (F-4): unprefixed elements relying on the
		// default xmlns are uses too (prefix ""). A surface binding a different
		// default must refuse the re-nest; a surface binding only a prefixed
		// xmlns:a leaves the default unchanged and may re-nest.
		const defOrphanLossy =
			`<BUILD_PROMPT corr="${CORR}" grammar="${GRAMMAR_EDITION}" xmlns="urn:root"><ORIGINAL>o</ORIGINAL>${CORE}` +
			`<SURF xmlns="urn:surf">s</SURF><CURRENT_STATE><WIDGET>w</WIDGET></CURRENT_STATE></BUILD_PROMPT>`;
		const rDefLossy = repairSpecOnce(defOrphanLossy);
		expect(rDefLossy.repairs.join(" ")).not.toContain("re-nested");
		expect(rDefLossy.result.failures.map((f) => f.code)).toContain("orphan_spawn");
		const defOrphanSafe =
			`<BUILD_PROMPT corr="${CORR}" grammar="${GRAMMAR_EDITION}" xmlns="urn:root"><ORIGINAL>o</ORIGINAL>${CORE}` +
			`<SURF xmlns:a="urn:a">s</SURF><CURRENT_STATE><WIDGET>w</WIDGET></CURRENT_STATE></BUILD_PROMPT>`;
		expect(repairSpecOnce(defOrphanSafe).repairs.join(" ")).toContain("re-nested");
		// Merge analogue: later's discarded open tag carries the default xmlns
		// its unprefixed child relies on; first/later share the expanded name.
		const defDupLossy = canonical(
			"BUILD_PROMPT",
			`${CORE}<WRAP xmlns:ns="urn:x"><ns:SURF xmlns:ns="urn:x">one</ns:SURF>` +
				`<ns:SURF xmlns:ns="urn:x" xmlns="urn:y"><WIDGET>inner</WIDGET></ns:SURF></WRAP>`,
		);
		const rDefDup = repairSpecOnce(defDupLossy);
		expect(rDefDup.repairs.join(" ")).not.toContain("merged duplicate");
		expect(rDefDup.result.failures.map((f) => f.code)).toContain("duplicate_surface");
	});
	test("F-8: producer rejects whitespace before <?xml; quoted > in declaration handled", () => {
		expect(() =>
			toCanonicalSpecRecord(
				` <?xml version="1.0"?><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`,
				"o",
				"s1",
			),
		).toThrow();
		// F-4: `a>b` is not a legal EncName - a conforming parser rejects it, so
		// the quote-aware declaration scan must not truncate at the quoted `>`
		// and accept; both surfaces fail closed. A legal encoding still strips.
		expect(() =>
			toCanonicalSpecRecord(
				`<?xml version="1.0" encoding="a>b"?><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`,
				"o",
				"s1",
			),
		).toThrow();
		expect(
			parseSpec(
				`<?xml version="1.0" encoding="a>b"?>${canonical("BUILD_PROMPT", CORE)}`,
			).failures.map((f) => f.code),
		).toContain("malformed");
		const rec = toCanonicalSpecRecord(
			`<?xml version="1.0" encoding="UTF-8"?><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`,
			"o",
			"s1",
		);
		expect(validateSpecGrammar(rec.xml).ok).toBe(true);
	});
	test("F-4/F-5/F-6/F-7 (round 1): XML whitespace, subset comments, PI targets, dangling detail", () => {
		const good = canonical("BUILD_PROMPT", CORE);
		const hasMalformed = (xml: string) =>
			validateSpecGrammar(xml).failures.some((f) => f.code === "malformed");
		const NBSP = "\u00A0";
		expect(hasMalformed(NBSP + good)).toBe(true);
		expect(hasMalformed(good + NBSP)).toBe(true);
		expect(
			hasMalformed(
				`<BUILD_PROMPT\u00A0corr="${CORR}" grammar="${GRAMMAR_EDITION}"><ORIGINAL>o</ORIGINAL>${CORE}</BUILD_PROMPT>`,
			),
		).toBe(true);
		expect(() =>
			toCanonicalSpecRecord(`\u00A0<BUILD_PROMPT>${CORE}</BUILD_PROMPT>`, "o", "s1"),
		).toThrow();
		expect(hasMalformed(`<!DOCTYPE BUILD_PROMPT [ <!-- a -- b --> ]>${good}`)).toBe(true);
		expect(
			parseSpec(`<!DOCTYPE BUILD_PROMPT [ <!-- a - b --> ]>${good}`).failures.filter(
				(f) => f.code === "malformed",
			),
		).toEqual([]);
		expect(() =>
			toCanonicalSpecRecord(
				`<!DOCTYPE BUILD_PROMPT [ <!-- a -- b --> ]><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`,
				"o",
				"s1",
			),
		).toThrow();
		expect(hasMalformed(`<??>${good}`)).toBe(true);
		expect(hasMalformed(`<? foo?>${good}`)).toBe(true);
		expect(hasMalformed(`<?9foo?>${good}`)).toBe(true);
		const dangling = validateSpecGrammar(
			canonical(
				"BUILD_PROMPT",
				`${CORE}<MARKETING_WEBSITE><STATES><STATE name="OPEN" /></STATES><TRANSITIONS><TRANSITION from="OPEN" to="&#10;FORGED"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></MARKETING_WEBSITE>`,
			),
		);
		const f = dangling.failures.find((x) => x.code === "fsm_dangling_transition");
		expect(f).toBeDefined();
		expect(f!.line).not.toContain("\n");
		expect(f!.line).not.toContain("\r");
		expect(f!.line).toContain("\\nFORGED");
	});
});

describe("review findings F-4..F-8 (PI escape, hot-scan cap, DOCTYPE name/subset)", () => {
	test("F-4: invalid PI target with U+2028/U+2029/U+0085 is escaped in the one-line failure", () => {
		for (const sep of ["\u2028", "\u2029", "\u0085"]) {
			const out = parseSpec(`<?x${sep}GRAMMAR/parse/malformed?>${canonical("BUILD_PROMPT", CORE)}`);
			const f = out.failures.find((x) => x.detail.includes("is not a valid Name"));
			expect(f).toBeDefined();
			expect(f!.line).not.toContain(sep);
			expect(f!.line).not.toMatch(/[\n\r]/);
		}
	});
	test("F-5: hot scans retain at most the failure cap", () => {
		const noisy = ` `.repeat(500) + canonical("BUILD_PROMPT", CORE);
		expect(parseSpec(noisy).failures.length).toBeLessThanOrEqual(100);
		expect(parseSpec("&x;".repeat(500)).failures.length).toBeLessThanOrEqual(100);
	});
	test("F-6: DOCTYPE subset rejects bad comments/PIs internally; F-8: DOCTYPE name must match root", () => {
		const good = canonical("BUILD_PROMPT", CORE);
		const hasMalformed = (xml: string) =>
			validateSpecGrammar(xml).failures.some((x) => x.code === "malformed");
		expect(hasMalformed(`<!DOCTYPE BUILD_PROMPT [<!-- a -- b -->]>${good}`)).toBe(true);
		expect(hasMalformed(`<!DOCTYPE BUILD_PROMPT [<!-- a --->]>${good}`)).toBe(true);
		expect(hasMalformed(`<!DOCTYPE BUILD_PROMPT [<?9foo x?>]>${good}`)).toBe(true);
		expect(hasMalformed(`<!DOCTYPE BUILD_PROMPT [<?xml x?>]>${good}`)).toBe(true);
		expect(hasMalformed(`<!DOCTYPE OTHER [<!-- ok -->]><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`)).toBe(
			true,
		);
		expect(hasMalformed(`<!DOCTYPE OTHER><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`)).toBe(true);
		expect(() =>
			toCanonicalSpecRecord(`<!DOCTYPE OTHER><BUILD_PROMPT>${CORE}</BUILD_PROMPT>`, "o", "s1"),
		).toThrow();
		expect(validateSpecGrammar(`<!DOCTYPE BUILD_PROMPT [<!-- ok --><?pi x?>]>${good}`).ok).toBe(
			true,
		);
	});
});

describe("review findings F-4/F-5/F-6 (current-head regressions)", () => {
	test("F-4: reserved-prefix diagnostic escapes decoded line breaks in the attribute value", () => {
		for (const [raw, shown] of [
			["&#10;GRAMMAR/parse/malformed: forged", "\\nGRAMMAR/parse/malformed: forged"],
			["&#x2028;GRAMMAR/parse/malformed: forged", "\\u2028GRAMMAR/parse/malformed: forged"],
			["&#x2029;GRAMMAR/parse/malformed: forged", "\\u2029GRAMMAR/parse/malformed: forged"],
		] as const) {
			const xml =
				`<BUILD_PROMPT xmlns:xml="${raw}" corr="${CORR}" grammar="${GRAMMAR_EDITION}">` +
				`<ORIGINAL>o</ORIGINAL>${CORE}</BUILD_PROMPT>`;
			const f = parseSpec(xml).failures.find((x) => x.detail.includes("reserved prefix xml"));
			expect(f).toBeDefined();
			expect(f!.line).not.toMatch(/[\n\r\u2028\u2029]/);
			expect(f!.line).toContain(shown);
		}
	});
	test("F-5: PIs in a DOCTYPE internal subset are skipped as units by declaration scanning", () => {
		const good = canonical("BUILD_PROMPT", CORE);
		for (const prolog of [
			"<!DOCTYPE BUILD_PROMPT [<?pi a ] b?>]>",
			"<!DOCTYPE BUILD_PROMPT [<?pi a [ b?>]>",
			'<!DOCTYPE BUILD_PROMPT [<?pi a " ] <!-- b?>]>',
			"<!DOCTYPE BUILD_PROMPT [<?pi <!-- a -- b --> c?>]>",
		]) {
			const v = validateSpecGrammar(`${prolog}${good}`);
			expect({ prolog, failures: v.failures.map((f) => f.line) }).toEqual({ prolog, failures: [] });
			expect(v.ok).toBe(true);
		}
		// An unterminated PI inside the subset still fails closed, not silently accepted.
		expect(
			validateSpecGrammar(`<!DOCTYPE BUILD_PROMPT [<?pi a ]>${good}`).failures.map((f) => f.code),
		).toContain("malformed");
	});
});

describe("review findings F-4..F-9 (CI round regressions)", () => {
	test("F-6: truncated deep input keeps true depth; F-5: self-closing root fails grammar verification cleanly", () => {
		const truncated = `<BUILD_PROMPT>${"<A>".repeat(1005)}`;
		expect(specMaxDepth(truncated)).toBeGreaterThan(MAX_DEPTH);
		expect(() => toCanonicalSpecRecord("<BUILD_PROMPT/>", "o", "s1")).toThrow(
			/grammar verification/,
		);
	});
	test("F-7: self-closing plural absorbs a singular doublet; F-9/F-2: &#X41; flagged and unexpanded in tolerant tree", () => {
		const body =
			CORE.replace("<AMBIGUITIES>an open question (default: proceed)</AMBIGUITIES>", "") +
			"<AMBIGUITIES/><AMBIGUITY>q?</AMBIGUITY>";
		const repaired = repairSpecOnce(canonical("BUILD_PROMPT", body));
		expect(repaired.repairs.join(" ")).toContain("normalised doublet");
		expect(repaired.result.ok).toBe(true);
		const ent = parseSpec(canonical("BUILD_PROMPT", `${CORE}<SURF data-x="&#X41;">x</SURF>`));
		expect(ent.failures.map((f) => f.code)).toContain("malformed");
		// Uppercase &#X is not XML (only lowercase &#x), so decodeEntities
		// leaves it unexpanded - consistent with the F-2 text expectation.
		expect(findAll(ent.root!, "SURF")[0]!.attrs["data-x"]).toBe("&#X41;");
	});
	test("F-8: deep chain with comment/CDATA/PI gaps validates (depth_exceeded) with text intact", () => {
		// 20 nested A stays under MAX_PARSE_DEPTH=32 (parser truncates at 32
		// and never assigns text beyond it) while exceeding the grammar cap 4.
		const deep = canonical(
			"BUILD_PROMPT",
			`${CORE}<SURF>${"<A><!-- c --><![CDATA[t]]><?pi p?>".repeat(20)}leaf${"</A>".repeat(20)}</SURF>`,
		);
		const v = validateSpecGrammar(deep);
		expect(v.failures.map((f) => f.code)).toContain("depth_exceeded");
		const allA = findAll(v.root!, "A");
		expect(allA[allA.length - 1]!.text).toContain("leaf");
	});
});

describe("review findings F-4..F-11 (round-12 regressions)", () => {
	test("F-5: no_root stays failures[0] past the failure cap; F-6: critical truncation failures survive noisy input", () => {
		const noRoot = parseSpec(`${"\u0001".repeat(150)}<SCOPE>s</SCOPE>`);
		expect(noRoot.root).toBeNull();
		expect(noRoot.failures[0]?.code).toBe("no_root");
		expect(noRoot.failures.length).toBeLessThanOrEqual(100);
		const noisyDeep =
			"<BUILD_PROMPT><ORIGINAL>o</ORIGINAL>" +
			CORE +
			"<!-- -- -->".repeat(150) +
			"<A>".repeat(1500) +
			"x" +
			"</A>".repeat(1500) +
			"</BUILD_PROMPT>";
		const codes = parseSpec(noisyDeep).failures.map((f) => f.code);
		expect(codes).toContain("depth_exceeded");
		expect(codes).toContain("unclosed_root");
	});
	test("F-7: PHASE under a foreign-namespace depth-2 section is a duplicate; F-8: no root-STATES leak under WORKFLOW/SCOPE", () => {
		const foreignPhase = canonical(
			"BUILD_PROMPT",
			`${CORE}<ns:SURF xmlns:ns="urn:x"><ns:PHASE>a</ns:PHASE><ns:PHASE>b</ns:PHASE></ns:SURF>`,
		);
		expect(validateSpecGrammar(foreignPhase).failures.map((f) => f.code)).toContain(
			"duplicate_surface",
		);
		const workflow = canonical(
			"BUILD_PROMPT",
			CORE +
				'<STATES><STATE name="A" /></STATES><WORKFLOW><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></WORKFLOW>',
		);
		expect(
			validateSpecGrammar(workflow).failures.filter((f) => f.code === "fsm_dangling_transition")
				.length,
		).toBe(2);
		const scope = canonical(
			"BUILD_PROMPT",
			`${CORE.replace("<SCOPE>s</SCOPE>", '<SCOPE><TRANSITION from="A" to="A"><GUARD>always</GUARD></TRANSITION></SCOPE>')}<STATES><STATE name="A" /></STATES>`,
		);
		expect(
			validateSpecGrammar(scope).failures.filter((f) => f.code === "fsm_dangling_transition")
				.length,
		).toBe(2);
	});
	test("F-10: canonical producer restamps a stale grammar attribute (either quote); F-11: expanded-name from resolution", () => {
		for (const stale of ['grammar="old"', "grammar='old'"]) {
			const rec = toCanonicalSpecRecord(
				`<BUILD_PROMPT ${stale}>${CORE}</BUILD_PROMPT>`,
				"orig",
				"s1",
				CORR,
			);
			expect(rec.xml).toContain(`grammar="${GRAMMAR_EDITION}"`);
			expect(rec.xml).not.toContain("old");
			expect(validateSpecGrammar(rec.xml).ok).toBe(true);
		}
		const xml = canonical(
			"BUILD_PROMPT",
			CORE +
				'<SURF xmlns:a="urn:a" xmlns:b="urn:b"><b:STATES><b:STATE name="y" /></b:STATES>' +
				'<b:TRANSITIONS><b:TRANSITION a:from="x" b:from="y" to="y"><b:GUARD>always</b:GUARD></b:TRANSITION></b:TRANSITIONS></SURF>',
		);
		expect(validateSpecGrammar(xml).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
	});
});

describe("review findings F-4..F-9 (latest CI round)", () => {
	test("F-4: oversize input surfaces above MAX_DEPTH, never 0", () => {
		expect(specMaxDepth("x".repeat(MAX_PARSE_INPUT_LENGTH + 1))).toBeGreaterThan(MAX_DEPTH);
	});
	test("F-5: unmatched close flood stays within the failure cap", () => {
		const xml = `<BUILD_PROMPT>${"<A>".repeat(200)}${"</B>".repeat(2000)}</BUILD_PROMPT>`;
		expect(parseSpec(xml).failures.length).toBeLessThanOrEqual(100);
	});
	test("F-6/F-7: trimmed STATE names resolve; duplicate STATE/TRANSITION fail", () => {
		const fsm = (states: string, transitions: string) =>
			canonical(
				"BUILD_PROMPT",
				`${CORE}<SURF><STATES>${states}</STATES><TRANSITIONS>${transitions}</TRANSITIONS></SURF>`,
			);
		const tr = (from: string, guard = "always") =>
			`<TRANSITION from="${from}" to="${from}"><GUARD>${guard}</GUARD></TRANSITION>`;
		const padded = fsm('<STATE name=" A " />', tr("A"));
		expect(validateSpecGrammar(padded).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
		const paddedFrom = fsm('<STATE name="A" />', tr(" A "));
		expect(validateSpecGrammar(paddedFrom).failures.map((f) => f.code)).not.toContain(
			"fsm_dangling_transition",
		);
		const dupState = fsm('<STATE name="A" /><STATE name=" A " />', tr("A"));
		expect(validateSpecGrammar(dupState).failures.map((f) => f.code)).toContain(
			"fsm_duplicate_state",
		);
		const dupTr = fsm('<STATE name="A" /><STATE name="B" />', tr("A") + tr("A"));
		expect(validateSpecGrammar(dupTr).failures.map((f) => f.code)).toContain(
			"fsm_duplicate_transition",
		);
		const diffGuard = fsm('<STATE name="A" /><STATE name="B" />', tr("A") + tr("A", "ready"));
		expect(validateSpecGrammar(diffGuard).failures.map((f) => f.code)).not.toContain(
			"fsm_duplicate_transition",
		);
	});
	test("F-8: canonicalSpecPath error escapes line separators; F-9: fixture is redacted", () => {
		for (const sep of ["\u2028", "\u2029", "\u0085"]) {
			let msg = "";
			try {
				canonicalSpecPath(`a${sep}b`);
			} catch (e) {
				msg = (e as Error).message;
			}
			expect(msg).not.toContain(sep);
			expect(msg).toContain(`\\u${sep.codePointAt(0)!.toString(16).padStart(4, "0")}`);
		}
		const fixture = readFileSync(`${import.meta.dir}/fixtures/baseline-specs.json`, "utf8");
		expect(fixture).not.toContain("~/src/repos/");
		expect(fixture).not.toContain("~/workspace/");
		expect(fixture).not.toContain("/opt/agent-substrate");
		expect(fixture).not.toContain("bcd0465b52905adb644fa98a59225ec61baa38ce");
	});
});

describe("review findings F-4/F-5 (encoding EncName, entity-scan linearity)", () => {
	test("F-4: encoding values with > or other non-EncName chars are malformed; legal EncNames pass", () => {
		for (const enc of ["a>b", "a b", "1UTF", "a/b", "a?b"]) {
			expect(
				parseSpec(
					`<?xml version="1.0" encoding="${enc}"?>${canonical("BUILD_PROMPT", CORE)}`,
				).failures.map((f) => f.code),
				enc,
			).toContain("malformed");
		}
		for (const enc of ["UTF-8", "ISO-8859-1", "utf_8.x"]) {
			expect(
				parseSpec(`<?xml version="1.0" encoding="${enc}"?>${canonical("BUILD_PROMPT", CORE)}`)
					.failures,
				enc,
			).toEqual([]);
		}
	});
	test("F-5: entity-dense text far from the next < parses in linear time", () => {
		const dense = canonical(
			"BUILD_PROMPT",
			CORE.replace("<SCOPE>s</SCOPE>", `<SCOPE>${"&amp;x".repeat(50_000)}</SCOPE>`),
		);
		const start = performance.now();
		const out = parseSpec(dense);
		expect(performance.now() - start).toBeLessThan(2000);
		expect(out.failures.filter((f) => f.code === "malformed")).toEqual([]);
	});
});
