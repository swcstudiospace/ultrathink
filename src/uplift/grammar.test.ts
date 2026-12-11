// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	GRAMMAR_CORE_CHILDREN,
	GRAMMAR_EDITION,
	MAX_DEPTH,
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

const CORR = "corr_0abcdef12_3x7q";

function canonical(root: string, body: string, original = "the brief"): string {
	return toCanonicalSpecRecord(`<${root}>${body}</${root}>`, original, "test-session", CORR).xml;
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
		"<MERGE_GATE>merge only at review 5/5 and green CI</MERGE_GATE>" +
		'<UPLIFT_SERVICE><STATES><STATE name="IDLE" /><STATE name="PLANNED" /></STATES>' +
		'<TRANSITIONS><TRANSITION from="IDLE" to="PLANNED"><GUARD>all waves answered</GUARD></TRANSITION></TRANSITIONS></UPLIFT_SERVICE>' +
		"<KNOWLEDGE_INDEX><CORPUS_TO_KNOWLEDGE_INDEX_FLOW><SOURCE>corpus</SOURCE><DESTINATION>knowledge index</DESTINATION></CORPUS_TO_KNOWLEDGE_INDEX_FLOW></KNOWLEDGE_INDEX>" +
		"<REVIEW_DASHBOARD><REVIEW_QUEUE_WORKFLOW>review, score, merge</REVIEW_QUEUE_WORKFLOW></REVIEW_DASHBOARD>",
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
		expect(root.children.map((c) => c.name)).toContain("MERGE_GATE"); // P-P2 at root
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
		"<GRACEFUL_DEGRADATION>falls back to a static page</GRACEFUL_DEGRADATION>" +
		'<MARKETING_WEBSITE><STATES><STATE name="OPEN" /></STATES>' +
		'<TRANSITIONS><TRANSITION from="OPEN" to="ARCHIVED"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></MARKETING_WEBSITE>' +
		"<MARKETING_WEBSITE><WORKFLOW>second copy of the same surface</WORKFLOW></MARKETING_WEBSITE>" +
		"<KATALYST_ENGINE_3D>this surface is never closed" +
		"</BUILD_PROMPT>";

	test("validator reports all five failures in the §7.5 format", () => {
		const v = validateSpecGrammar(MALFORMED);
		expect(v.ok).toBe(false);
		const codes = v.failures.map((f) => `${f.check}/${f.code}`).sort();
		expect(codes).toEqual(
			[
				"duplicate/duplicate_surface",
				"nesting/fsm_dangling_transition",
				"nesting/orphan_spawn",
				"parse/malformed",
				"skeleton/missing_child",
			].sort(),
		);
		for (const f of v.failures) {
			expect(f.line).toMatch(/^GRAMMAR\/(parse|skeleton|nesting|duplicate)\/[a-z_]+: </);
		}
		expect(v.failures.find((f) => f.code === "missing_child")?.tag).toBe("AMBIGUITIES");
		expect(v.failures.find((f) => f.code === "fsm_dangling_transition")?.line).toContain(
			"ARCHIVED",
		);
	});

	test("repairSpecOnce fixes exactly (c) and (d); re-run still fails on (a), (b), (e) and rejects", () => {
		const outcome = repairSpecOnce(MALFORMED);
		expect(outcome.repairs.length).toBe(2);
		expect(outcome.repairs.join(" ")).toContain("MARKETING_WEBSITE");
		expect(outcome.repairs.join(" ")).toContain("GRACEFUL_DEGRADATION");
		// (b) is never repaired by invention.
		expect(outcome.xml).not.toContain("<AMBIGUITIES>");
		expect(outcome.result.ok).toBe(false);
		const codes = outcome.result.failures.map((f) => `${f.check}/${f.code}`).sort();
		expect(codes).toEqual(
			["nesting/fsm_dangling_transition", "parse/malformed", "skeleton/missing_child"].sort(),
		);
	});
});

describe("validator mechanics", () => {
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
});

describe("baseline regression: the 10 forensic specs parse standalone as canonical records", () => {
	interface Baseline {
		session: string;
		fragment: string;
		tags: string[];
	}
	// The baseline specs exist only root-stripped (render.ts strips the root, FORENSIC F6), so
	// the canonical form is reconstructed by re-wrapping each fragment in a root element.
	const baseline = JSON.parse(
		readFileSync(`${import.meta.dir}/fixtures/baseline-specs.json`, "utf8"),
	) as Baseline[];

	test("10/10 re-wrapped canonical records parse with zero parse failures (baseline: 0/10 raw)", () => {
		expect(baseline.length).toBe(10);
		for (const spec of baseline) {
			const record = `<UPLIFTED_PROMPT corr="${CORR}" grammar="${GRAMMAR_EDITION}"><ORIGINAL>baseline</ORIGINAL>${spec.fragment}</UPLIFTED_PROMPT>`;
			const { failures } = parseSpec(record);
			expect({ session: spec.session, failures: failures.map((f) => f.line) }).toEqual({
				session: spec.session,
				failures: [],
			});
			// Tag-set fidelity against FORENSIC §2.5's measured distinct-tag counts.
			const distinct = new Set(specTags(record).filter((t) => /^[A-Z][A-Z0-9_]*$/.test(t)));
			expect(distinct.size).toBe(spec.tags.length + 2); // + root + ORIGINAL
		}
	});
});
