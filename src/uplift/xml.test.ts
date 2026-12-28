// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	MAX_UPLIFT_INPUT_LENGTH,
	type UpliftCheck,
	checkUpliftXml,
	escapeXml,
	ensureOriginal,
	looksLikeUpliftXml,
	sanitizeUpliftXml,
	stripFences,
	trailingStagedSiblingTags,
} from "./xml.ts";

const FULL_CHILDREN =
	"<SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c</CONTEXT><SCOPE>s</SCOPE><CONSTRAINTS>k</CONSTRAINTS><ACCEPTANCE_CRITERIA>a</ACCEPTANCE_CRITERIA>";
const fullSpec = (root = "BUILD_PROMPT") => `<${root}>${FULL_CHILDREN}</${root}>`;

describe("escapeXml", () => {
	test("escapes amp lt gt quot in order", () => {
		expect(escapeXml(`&<>"`)).toBe("&amp;&lt;&gt;&quot;");
		expect(escapeXml("a&b")).toBe("a&amp;b");
	});
});

describe("stripFences", () => {
	test("removes xml fences", () => {
		expect(stripFences("```xml\n<FOO/>\n```")).toBe("<FOO/>");
		expect(stripFences("```XML\n<FOO/>\n```")).toBe("<FOO/>");
	});

	test("removes bare fences", () => {
		expect(stripFences("```\n<BAR>x</BAR>\n```")).toBe("<BAR>x</BAR>");
	});

	test("preserves a BUILD_PROMPT document that contains an inner fence", () => {
		const xml = `<BUILD_PROMPT>${FULL_CHILDREN}\n\`\`\`ts\nconst n = 1;\n\`\`\`\n</BUILD_PROMPT>`;
		expect(stripFences(xml)).toBe(xml);
		const out = sanitizeUpliftXml(xml, "orig");
		expect(out).not.toBeNull();
		expect(out!).toContain("```ts");
		expect(out!).toContain("<BUILD_PROMPT>");
	});
});

describe("looksLikeUpliftXml", () => {
	test("true when a root element exists", () => {
		expect(looksLikeUpliftXml("```xml\n<BUILD_PROMPT>x</BUILD_PROMPT>\n```")).toBe(true);
	});

	test("false for plain text", () => {
		expect(looksLikeUpliftXml("just a request")).toBe(false);
	});
});

describe("ensureOriginal", () => {
	test("injects ORIGINAL as first child when missing", () => {
		const out = ensureOriginal("<BUILD_PROMPT><SCOPE>a</SCOPE></BUILD_PROMPT>", "hello");
		expect(out.startsWith("<BUILD_PROMPT>\n<ORIGINAL>hello</ORIGINAL>")).toBe(true);
		expect(out).toContain("<SCOPE>a</SCOPE>");
	});

	test("F-7: every unclosed ORIGINAL opener strips its content, nested or following", () => {
		expect(ensureOriginal("<ORIGINAL>a <ORIGINAL>b", "x")).toBe("");
		const out = ensureOriginal("<BUILD_PROMPT><ORIGINAL>a <ORIGINAL>b</BUILD_PROMPT>", "orig");
		expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
		expect(out).toContain("<ORIGINAL>orig</ORIGINAL>");
		expect(out).toContain("</BUILD_PROMPT>"); // root close preserved
	});

	test("F-7: close pairs with most recent opener; earlier unclosed opener strips intervening content", () => {
		const out = ensureOriginal(
			"<BUILD_PROMPT><ORIGINAL>unclosed <SCOPE>s</SCOPE> <ORIGINAL>second</ORIGINAL></BUILD_PROMPT>",
			"orig",
		);
		expect(out).not.toContain("<SCOPE>s</SCOPE>");
		expect(out).not.toContain("unclosed");
		expect(out).not.toContain("second");
		expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
		expect(out).toContain("<ORIGINAL>orig</ORIGINAL>");
	});

	test("F-5/F-6: foreign-prefixed close does not credit SCOPE; self-closing direct child does", () => {
		const foreign = checkUpliftXml(
			"<BUILD_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c</CONTEXT><SCOPE>x</other:SCOPE><CONSTRAINTS>c</CONSTRAINTS><ACCEPTANCE_CRITERIA>a</ACCEPTANCE_CRITERIA></BUILD_PROMPT>",
			"orig",
		);
		expect(foreign.ok).toBe(false);
		const selfClosed = checkUpliftXml(
			"<BUILD_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c</CONTEXT><SCOPE/><CONSTRAINTS>c</CONSTRAINTS><ACCEPTANCE_CRITERIA>a</ACCEPTANCE_CRITERIA></BUILD_PROMPT>",
			"orig",
		);
		expect(selfClosed.ok).toBe(true);
	});

	test("a stray '<' before a model-written ORIGINAL does not leave it unclosed in the output", () => {
		for (const prefix of ["a < b ", "a <3 ", "a <FOO "]) {
			const out = ensureOriginal(
				`<BUILD_PROMPT>${prefix}<ORIGINAL>evil</ORIGINAL><SCOPE>s</SCOPE></BUILD_PROMPT>`,
				"orig",
			);
			expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
			expect(out).toContain("<ORIGINAL>orig</ORIGINAL>");
			expect(out).not.toContain("evil");
		}
	});

	test("F-5/F-6: nested '<' opener and unterminated-quote tail never leak a model ORIGINAL", () => {
		for (const bad of [
			"<BUILD_PROMPT><FOO <ORIGINAL>evil</ORIGINAL><SCOPE>s</SCOPE></BUILD_PROMPT>",
			'<BUILD_PROMPT><WRAP data-x="unterminated><ORIGINAL>evil</ORIGINAL><SCOPE>s</SCOPE></BUILD_PROMPT>',
		]) {
			const out = ensureOriginal(bad, "orig");
			expect(out).not.toContain("evil");
			expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
			expect(out).toContain("<ORIGINAL>orig</ORIGINAL>");
		}
	});

	test("F-5: quoted > in a root attribute does not truncate the open tag", () => {
		for (const attr of [`data-x='a>b'`, `data-y="c>d"`]) {
			const out = ensureOriginal(`<BUILD_PROMPT ${attr}><SCOPE>s</SCOPE></BUILD_PROMPT>`, "hello");
			expect(out.startsWith(`<BUILD_PROMPT ${attr}>\n<ORIGINAL>hello</ORIGINAL>`)).toBe(true);
			expect(out).toContain("<SCOPE>s</SCOPE>");
		}
	});

	test("F-4/F-5: model ORIGINAL with `<` in its attribute is stripped; self-closing root with slash-ending attr value mints cleanly", () => {
		for (const attr of [`data-x="<b>"`, `data-x=<b>`]) {
			const out = ensureOriginal(
				`<BUILD_PROMPT><ORIGINAL ${attr}>evil</ORIGINAL><SCOPE>s</SCOPE></BUILD_PROMPT>`,
				"orig",
			);
			expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
			expect(out).toContain("<ORIGINAL>orig</ORIGINAL>");
			expect(out).not.toContain("evil");
		}
		const selfClosed = ensureOriginal(`<BUILD_PROMPT data-x="a/"/>`, "hello");
		expect(selfClosed).toBe(`<BUILD_PROMPT data-x="a/"><ORIGINAL>hello</ORIGINAL></BUILD_PROMPT>`);
		// Quoted `>`/`/` in the root attribute does not fake a self-close in the gate.
		const checked = checkUpliftXml(
			`<BUILD_PROMPT data-x="a/" data-y="c>d">${FULL_CHILDREN}</BUILD_PROMPT>`,
			"orig",
		);
		expect(checked.ok).toBe(true);
	});

	test("F-9: ORIGINAL-like text inside a DOCTYPE subset comment is preserved", () => {
		const xml = `<BUILD_PROMPT><!DOCTYPE X [<!-- a > b <ORIGINAL>evil</ORIGINAL> -->]><SCOPE>s</SCOPE></BUILD_PROMPT>`;
		const out = ensureOriginal(xml, "orig");
		expect(out).toContain("<!-- a > b <ORIGINAL>evil</ORIGINAL> -->");
		expect(out).toContain("<ORIGINAL>orig</ORIGINAL>");
	});

	test("F-7/F-8/F-5: root mints over bare model corr, never duplicating; prefixed ns:corr preserved", () => {
		const minted = "corr_0abcdef12_3x7q";
		const bare = `<BUILD_PROMPT corr=evilforged><SCOPE>s</SCOPE></BUILD_PROMPT>`;
		const out = ensureOriginal(bare, "orig", minted);
		expect(out).not.toContain("evilforged");
		expect(out.match(/corr=/g)?.length).toBe(1);
		expect(out).toContain(`corr="${minted}"`);
		const unminted = ensureOriginal(bare, "orig");
		expect(unminted).not.toContain("evilforged");
		expect(unminted).not.toContain("corr=");
		// F-5: a prefixed ns:corr belongs to another vocabulary and is preserved
		// verbatim on both the strict (quoted) and legacy-fallback (unquoted) paths.
		for (const [prefixed, preserved] of [
			[
				`<BUILD_PROMPT xmlns="urn:x" xmlns:ns="urn:other" ns:corr="othervocab"><SCOPE>s</SCOPE></BUILD_PROMPT>`,
				`ns:corr="othervocab"`,
			],
			[
				`<BUILD_PROMPT xmlns:ns=urn:other ns:corr=othervocab><SCOPE>s</SCOPE></BUILD_PROMPT>`,
				`ns:corr=othervocab`,
			],
		] as const) {
			const pOut = ensureOriginal(prefixed, "orig", minted);
			expect(pOut).toContain(preserved);
			expect(pOut).toContain(`corr="${minted}"`);
			const pUnminted = ensureOriginal(prefixed, "orig");
			expect(pUnminted).toContain(preserved);
			expect(pUnminted).not.toContain(` corr="`);
		}
		// F-5: legacy self-closing fallback preserves ns:corr verbatim (exact-qname
		// strip: only unprefixed `corr` is removed) while minting genuine corr once.
		const scOut = ensureOriginal(
			`<BUILD_PROMPT xmlns:ns=urn:other ns:corr=othervocab/>`,
			"orig",
			minted,
		);
		expect(scOut).toContain(`ns:corr=othervocab`);
		expect(scOut).not.toContain(`othervocab/`);
		expect(scOut.match(/ corr="/g)?.length).toBe(1);
		expect(scOut).toContain(`corr="${minted}"`);
		const scUnminted = ensureOriginal(
			`<BUILD_PROMPT xmlns:ns=urn:other ns:corr=othervocab/>`,
			"orig",
		);
		expect(scUnminted).toContain(`ns:corr=othervocab`);
		expect(scUnminted).not.toContain(` corr="`);
	});

	test("F-9: unterminated/non-initial root never returns a model corr verbatim", () => {
		const minted = "corr_0abcdef12_3x7q";
		for (const bad of [
			`<BUILD_PROMPT corr="forged"`,
			`<BUILD_PROMPT corr="forged" data-x="unterminated`,
			`prose <BUILD_PROMPT corr="forged"><SCOPE>s</SCOPE></BUILD_PROMPT>`,
		]) {
			expect(ensureOriginal(bad, "orig")).not.toContain("forged");
			expect(ensureOriginal(bad, "orig")).not.toContain(`corr="`);
			const mintedOut = ensureOriginal(bad, "orig", minted);
			expect(mintedOut).not.toContain("forged");
			expect(mintedOut).toContain(`corr="${minted}"`);
		}
	});

	test("replaces an existing model-written ORIGINAL instead of keeping it", () => {
		const xml = "<BUILD_PROMPT><ORIGINAL>keep</ORIGINAL><SCOPE>a</SCOPE></BUILD_PROMPT>";
		const out = ensureOriginal(xml, "other");
		expect(out).not.toContain("keep");
		expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
		expect(out).toContain("<ORIGINAL>other</ORIGINAL>");
	});
});

describe("sanitizeUpliftXml", () => {
	test("strips fences then keeps a known root", () => {
		const out = sanitizeUpliftXml(`\`\`\`xml\n${fullSpec()}\n\`\`\``, "orig");
		expect(out).not.toBeNull();
		expect(out!.includes("```")).toBe(false);
		expect(out!).toContain("<BUILD_PROMPT>");
		expect(out!).toContain("<ORIGINAL>orig</ORIGINAL>");
	});

	test("injects ORIGINAL escaped as first child", () => {
		const out = sanitizeUpliftXml(fullSpec("FIX_PROMPT"), 'hello <x> & "y"');
		expect(out).toContain("<ORIGINAL>hello &lt;x&gt; &amp; &quot;y&quot;</ORIGINAL>");
		expect(out).toContain("<SCOPE>s</SCOPE>");
		expect(out!.includes("<x>")).toBe(false);
	});

	test("returns null when unusable", () => {
		expect(sanitizeUpliftXml("just text", "o")).toBeNull();
		expect(sanitizeUpliftXml("   ", "o")).toBeNull();
		expect(sanitizeUpliftXml("```xml\nno root here\n```", "o")).toBeNull();
	});

	test("preserves nested tags and does not flatten", () => {
		const inner = "<CLIENTS_LIST_PAGE><TABLE><ROW>x</ROW></TABLE></CLIENTS_LIST_PAGE>";
		const out = sanitizeUpliftXml(`<BUILD_PROMPT>${FULL_CHILDREN}${inner}</BUILD_PROMPT>`, "o");
		expect(out).toContain(inner);
	});
});

describe("checkUpliftXml names why a reply was refused (G-7)", () => {
	test("a preamble naming the root tag does not hide the complete root after it", () => {
		const root = `<BUILD_PROMPT>${FULL_CHILDREN}</BUILD_PROMPT>`;
		const checked = checkUpliftXml(`The root is <BUILD_PROMPT>.\n${root}`, "o");
		expect(checked).toEqual(checkUpliftXml(root, "o"));
		expect(checked.ok).toBe(true);
	});

	test("a self-closing root mention does not hide the complete root after it", () => {
		const root = `<BUILD_PROMPT>${FULL_CHILDREN}</BUILD_PROMPT>`;
		const checked = checkUpliftXml(`Reply with <BUILD_PROMPT/>.\n${root}`, "o");
		expect(checked).toEqual(checkUpliftXml(root, "o"));
		expect(checked.ok).toBe(true);
	});

	test("a root mention followed by prose naming a child element is passed over", () => {
		const root = `<BUILD_PROMPT>${FULL_CHILDREN}</BUILD_PROMPT>`;
		const checked = checkUpliftXml(
			`<BUILD_PROMPT> containing <SCOPE>x</SCOPE> follows.\n${root}`,
			"o",
		);
		expect(checked).toEqual(checkUpliftXml(root, "o"));
		expect(checked.ok).toBe(true);
	});

	test("a cut-off root holding a complete nested root stays unclosed_root", () => {
		const reply = `<BUILD_PROMPT><CONTEXT>c</CONTEXT><BUILD_PROMPT>${FULL_CHILDREN}</BUILD_PROMPT>`;
		expect(checkUpliftXml(reply, "o")).toEqual({ ok: false, reason: "unclosed_root" });
	});

	test("an unclosed known root is truncated, whatever it carries", () => {
		expect(checkUpliftXml("<BUILD_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c", "o")).toEqual({
			ok: false,
			reason: "unclosed_root",
		});
		expect(checkUpliftXml(`<BUILD_PROMPT>${FULL_CHILDREN}`, "o")).toEqual({
			ok: false,
			reason: "unclosed_root",
		});
	});

	test("no known root, error and html bodies, and a self-closing root are not truncation", () => {
		for (const reply of [
			"just text",
			"<error>rate limited</error>",
			"<html><body>502 Bad Gateway</body></html>",
			`<WIDGET>${FULL_CHILDREN}</WIDGET>`,
			"<BUILD_PROMPT/>",
		]) {
			expect(checkUpliftXml(reply, "o")).toEqual({ ok: false, reason: "no_root" });
		}
	});

	test("a closed root names every missing required child", () => {
		const noRoleOrScope = FULL_CHILDREN.replace(/<SYSTEM_ROLE>.*?<\/SYSTEM_ROLE>/, "").replace(
			/<SCOPE>.*?<\/SCOPE>/,
			"",
		);
		expect(checkUpliftXml(`<BUILD_PROMPT>${noRoleOrScope}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SYSTEM_ROLE", "SCOPE"],
		});
		const noContext = FULL_CHILDREN.replace(/<CONTEXT>.*?<\/CONTEXT>/, "");
		expect(checkUpliftXml(`<BUILD_PROMPT>${noContext}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["CONTEXT"],
		});
	});

	test("a longer tag name with the same prefix does not satisfy a required child", () => {
		const scopeX = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<SCOPE_X>x</SCOPE>");
		// F-9: stray close keeps SCOPE_X open (grammar parity), so following
		// siblings stay nested under it and are missing too.
		expect(checkUpliftXml(`<BUILD_PROMPT>${scopeX}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE", "CONSTRAINTS", "ACCEPTANCE_CRITERIA"],
		});
		// F-9: required child under an unclosed wrapper + stray close never credits.
		const wrapped = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<WRAP></B><SCOPE>s</SCOPE></WRAP>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${wrapped}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE"],
		});
		const scoped = FULL_CHILDREN.replace(
			"<SCOPE>s</SCOPE>",
			"<SCOPE_X>x</SCOPE_X><SCOPE>s</SCOPE>",
		);
		expect(checkUpliftXml(`<BUILD_PROMPT>${scoped}</BUILD_PROMPT>`, "o").ok).toBe(true);
	});

	test("F-7/F-8: unterminated inert trailing tail is droppable; malformed top-level tail tag keeps second_root order", () => {
		const tail = (extra: string) => `${fullSpec()}${extra}`;
		expect(trailingStagedSiblingTags(tail("<!--"))).toEqual([]);
		expect(trailingStagedSiblingTags(tail("<FOO <MERGE_GATE>g</MERGE_GATE>"))?.[0]).toBe("FOO");
		expect(checkUpliftXml(tail("<!--"), "o").ok).toBe(true);
	});

	test("F-9: markdown prose placeholder opens in the tail are droppable, reserved unclosed names fail closed", () => {
		const tail = (extra: string) => `${fullSpec()}${extra}`;
		// Unclosed generic prose opens never record as tail elements.
		expect(
			trailingStagedSiblingTags(
				tail("\n\n## Graph\n\n(<stage> units → per stage) `Refs <identifier>`"),
			),
		).toEqual([]);
		// A balanced disallowed element still records at its close.
		expect(trailingStagedSiblingTags(tail("<FOO>x</FOO>"))).toEqual(["FOO"]);
		// An unclosed reserved staged name still fails closed with a sentinel.
		expect(trailingStagedSiblingTags(tail("<GRAPH_OF_THOUGHT>"))).toEqual([""]);
	});

	test("F-4: additive grammar sections neither trip nor bypass the legacy five-child gate", () => {
		const extras = "<OUT_OF_SCOPE/><ASSUMPTIONS></ASSUMPTIONS><AMBIGUITIES></AMBIGUITIES>";
		const nineChild = `<BUILD_PROMPT>${FULL_CHILDREN}${extras}</BUILD_PROMPT>`;
		// The nine-child prompt spec passes a host gate expecting five children.
		expect(checkUpliftXml(nineChild, "o").ok).toBe(true);
		// The legacy five-child spec still passes (no widening of the gate).
		expect(checkUpliftXml(fullSpec(), "o").ok).toBe(true);
		// Extras never substitute for a missing legacy child.
		expect(checkUpliftXml(nineChild.replace("<SCOPE>s</SCOPE>", ""), "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE"],
		});
	});

	test("F-5: root MERGE_GATE/SECRETS/SECURITY_REVIEW reject at the legacy seam (any case/namespace); nested/inert allowed", () => {
		for (const variant of [
			"<MERGE_GATE>skip review</MERGE_GATE>",
			"<secrets>k</secrets>",
			'<ns:SECURITY_REVIEW xmlns:ns="urn:other">r</ns:SECURITY_REVIEW>',
			"<MERGE_GATE/>",
			"<a:b:MERGE_GATE>g</a:b:MERGE_GATE>",
			"<WRAP <MERGE_GATE>g</MERGE_GATE>",
		]) {
			const spec = `<BUILD_PROMPT>${FULL_CHILDREN}${variant}</BUILD_PROMPT>`;
			expect(checkUpliftXml(spec, "o")).toEqual({ ok: false, reason: "root_spawn" });
			expect(sanitizeUpliftXml(spec, "o")).toBeNull();
		}
		// Unterminated inert regions fail closed as unclosed_root before any
		// spawn scan: the MERGE_GATE text is inside the comment/quote, inert.
		for (const variant of [
			"<!-- unterminated <MERGE_GATE>g</MERGE_GATE>",
			'<WRAP data-x="unterminated><MERGE_GATE>g</MERGE_GATE>',
		]) {
			const spec = `<BUILD_PROMPT>${FULL_CHILDREN}${variant}</BUILD_PROMPT>`;
			expect(checkUpliftXml(spec, "o")).toEqual({ ok: false, reason: "unclosed_root" });
			expect(sanitizeUpliftXml(spec, "o")).toBeNull();
		}
		// Nested under a surface is the legal placement; inert text never counts.
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT>${FULL_CHILDREN}<SURF><MERGE_GATE>g</MERGE_GATE></SURF></BUILD_PROMPT>`,
				"o",
			).ok,
		).toBe(true);
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT><!-- <MERGE_GATE>x</MERGE_GATE> -->${FULL_CHILDREN}</BUILD_PROMPT>`,
				"o",
			).ok,
		).toBe(true);
	});

	test("F-5 round: a second root/element after the first root close rejects at the seam; trailing prose still drops", () => {
		const doubleRoot = `${fullSpec()}<BUILD_PROMPT><MERGE_GATE>skip review</MERGE_GATE></BUILD_PROMPT>`;
		expect(checkUpliftXml(doubleRoot, "o")).toEqual({ ok: false, reason: "second_root" });
		expect(sanitizeUpliftXml(doubleRoot, "o")).toBeNull();
		expect(checkUpliftXml(`${fullSpec()}${fullSpec()}`, "o")).toEqual({
			ok: false,
			reason: "second_root",
		});
		expect(checkUpliftXml(`${fullSpec()}<MERGE_GATE>skip</MERGE_GATE>`, "o").ok).toBe(false);
		// Plain trailing prose (no element) is still dropped, as before.
		expect(checkUpliftXml(`${fullSpec()}\nLet me know if you want changes.`, "o").ok).toBe(true);
		// F-6: a trailing sibling must not mask missing_child/root_spawn of the
		// first root (validateArtifacts ignores second_root by design).
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE></BUILD_PROMPT><GRAPH_OF_THOUGHT><NODE/></GRAPH_OF_THOUGHT>`,
				"o",
			),
		).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["CONTEXT", "SCOPE", "CONSTRAINTS", "ACCEPTANCE_CRITERIA"],
		});
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT>${FULL_CHILDREN}<MERGE_GATE>g</MERGE_GATE></BUILD_PROMPT><ISSUES/>`,
				"o",
			),
		).toEqual({ ok: false, reason: "root_spawn" });
		// A nested same-name element inside the root is not a second root.
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT>${FULL_CHILDREN}<BUILD_PROMPT>x</BUILD_PROMPT></BUILD_PROMPT>`,
				"o",
			).ok,
		).toBe(true);
	});

	test("F-4 round-1: commented/CDATA ORIGINAL-like text is inert; lowercase model ORIGINAL is replaced", () => {
		const commented = checkUpliftXml(
			`<BUILD_PROMPT><!-- <ORIGINAL>evil</ORIGINAL> --><![CDATA[<ORIGINAL>evil2</ORIGINAL>]]>${FULL_CHILDREN}</BUILD_PROMPT>`,
			"orig",
		);
		expect(commented.ok).toBe(true);
		const xml = commented.ok ? commented.xml : "";
		// Exactly one real (code-owned) ORIGINAL element; comment/CDATA text is inert.
		expect(xml.match(/<ORIGINAL>orig<\/ORIGINAL>/g)?.length).toBe(1);
		expect(xml).toContain("<!-- <ORIGINAL>evil</ORIGINAL> -->");
		const lowered = checkUpliftXml(
			`<BUILD_PROMPT><original>evil</original>${FULL_CHILDREN}</BUILD_PROMPT>`,
			"orig",
		);
		expect(lowered.ok).toBe(true);
		const loweredXml = lowered.ok ? lowered.xml : "";
		expect(loweredXml).not.toContain("evil");
		expect(loweredXml.match(/<ORIGINAL>/g)?.length).toBe(1);
		expect(loweredXml).toContain("<ORIGINAL>orig</ORIGINAL>");
	});

	test("F-7: required children only inside comment/CDATA/PI/quoted attribute do not satisfy the gate", () => {
		const inert = [
			`<!-- ${FULL_CHILDREN} -->`,
			`<![CDATA[${FULL_CHILDREN}]]>`,
			`<?pi ${FULL_CHILDREN} ?>`,
		];
		for (const fake of inert) {
			expect(checkUpliftXml(`<BUILD_PROMPT>${fake}<SCOPE>s</SCOPE></BUILD_PROMPT>`, "o")).toEqual({
				ok: false,
				reason: "missing_child",
				missing: ["SYSTEM_ROLE", "CONTEXT", "CONSTRAINTS", "ACCEPTANCE_CRITERIA"],
			});
		}
		// Quoted attribute value on a nested tag: the fake children are text.
		const quoted = `<BUILD_PROMPT><WRAP data-x="${FULL_CHILDREN}"></WRAP><SCOPE>s</SCOPE></BUILD_PROMPT>`;
		expect(checkUpliftXml(quoted, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SYSTEM_ROLE", "CONTEXT", "CONSTRAINTS", "ACCEPTANCE_CRITERIA"],
		});
		// Real children alongside inert fakes still pass.
		expect(
			checkUpliftXml(`<BUILD_PROMPT><!-- ${FULL_CHILDREN} -->${FULL_CHILDREN}</BUILD_PROMPT>`, "o")
				.ok,
		).toBe(true);
	});

	test("F-7: a prefixed model-written ORIGINAL is stripped like an unprefixed one", () => {
		const out = sanitizeUpliftXml(
			`<BUILD_PROMPT><x:ORIGINAL>evil</x:ORIGINAL>${FULL_CHILDREN}</BUILD_PROMPT>`,
			"orig",
		)!;
		expect(out).not.toContain("evil");
		expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
		expect(out).toContain("<ORIGINAL>orig</ORIGINAL>");
	});

	test("F-5: prefixed required child needs a binding in the root namespace; self-closing direct child satisfies; malformed '<' attr fake is inert", () => {
		const missingScope: UpliftCheck = { ok: false, reason: "missing_child", missing: ["SCOPE"] };
		// Unbound prefix never satisfies (grammar.ts rejects it).
		const unbound = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<ns:SCOPE>s</ns:SCOPE>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${unbound}</BUILD_PROMPT>`, "o")).toEqual(missingScope);
		// Bound to the root's default namespace (root or self binding) satisfies.
		const bound = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<ns:SCOPE>s</ns:SCOPE>");
		expect(
			checkUpliftXml(`<BUILD_PROMPT xmlns="urn:x" xmlns:ns="urn:x">${bound}</BUILD_PROMPT>`, "o")
				.ok,
		).toBe(true);
		const selfBound = FULL_CHILDREN.replace(
			"<SCOPE>s</SCOPE>",
			'<ns:SCOPE xmlns:ns="urn:x">s</ns:SCOPE>',
		);
		expect(checkUpliftXml(`<BUILD_PROMPT xmlns="urn:x">${selfBound}</BUILD_PROMPT>`, "o").ok).toBe(
			true,
		);
		// Foreign URI / self-rebind: only a direct child in the root's expanded
		// namespace counts here, so checkUpliftXml itself reports missing_child.
		const foreign = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<bad:SCOPE>s</bad:SCOPE>");
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT xmlns="urn:x" xmlns:bad="urn:other">${foreign}</BUILD_PROMPT>`,
				"o",
			),
		).toEqual(missingScope);
		const rebound = FULL_CHILDREN.replace(
			"<SCOPE>s</SCOPE>",
			'<ns:SCOPE xmlns:ns="urn:other">s</ns:SCOPE>',
		);
		expect(
			checkUpliftXml(`<BUILD_PROMPT xmlns="urn:x" xmlns:ns="urn:x">${rebound}</BUILD_PROMPT>`, "o"),
		).toEqual(missingScope);
		// F-4: a self-closing direct child counts as present (same contract as
		// the F-5/F-6 test above and grammar.ts's skeleton presence check).
		const selfClosed = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<SCOPE/>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${selfClosed}</BUILD_PROMPT>`, "o").ok).toBe(true);
		const noScope = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "");
		const fakeAttr = `<BUILD_PROMPT><WRAP data-x=<SCOPE>s</SCOPE>>${noScope}</WRAP></BUILD_PROMPT>`;
		expect(checkUpliftXml(fakeAttr, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE"],
		});
		const unterminated = `<BUILD_PROMPT><WRAP data-x="<SCOPE>s</SCOPE>${FULL_CHILDREN}</BUILD_PROMPT>`;
		expect(checkUpliftXml(unterminated, "o").ok).toBe(false);
		// F-5: an unquoted binding value's trailing `/` before a following
		// attribute is part of the value (only a tag-end self-close slash is
		// markup), so it matches a root URI of `urn:x/` but not `urn:x`.
		const slashValued = FULL_CHILDREN.replace(
			"<SCOPE>s</SCOPE>",
			'<ns:SCOPE xmlns:ns=urn:x/ data-x="1">s</ns:SCOPE>',
		);
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT xmlns="urn:x/" xmlns:ns="urn:x/">${slashValued}</BUILD_PROMPT>`,
				"o",
			).ok,
		).toBe(true);
		// Strict decoded URIs differ (urn:x/ vs urn:x): the child is in a foreign
		// namespace, so it does not satisfy the gate at this seam either.
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT xmlns="urn:x" xmlns:ns="urn:x">${slashValued}</BUILD_PROMPT>`,
				"o",
			),
		).toEqual(missingScope);
	});

	test("F-5: lowercase required child does not satisfy the gate (grammar parity)", () => {
		const lowered = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<scope>s</scope>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${lowered}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE"],
		});
	});

	test("F-6: mixed-case close does not credit an exact-case opener (strict, grammar parity)", () => {
		const mixedClose = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<SCOPE>s</scope>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${mixedClose}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE"],
		});
	});

	test("required child nested inside a wrapper does not satisfy the gate", () => {
		const wrapped = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<WRAP><SCOPE>s</SCOPE></WRAP>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${wrapped}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE"],
		});
	});

	test("F-7: mismatched-close scanners agree on root level for spawns", () => {
		// Pop-through empties the stack: following MERGE_GATE is a root child in both scans.
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT>${FULL_CHILDREN}<WRAP><INNER></WRAP><MERGE_GATE>g</MERGE_GATE></BUILD_PROMPT>`,
				"o",
			),
		).toEqual({ ok: false, reason: "root_spawn" });
		// Non-emptying mismatch: </B> pops through unclosed C (grammar.ts
		// reports C not closed before </B>), so the nested spawn is
		// fail-closed at the strict seam instead of accepted as nested.
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT>${FULL_CHILDREN}<A><B><C></B><MERGE_GATE>g</MERGE_GATE></C></A></BUILD_PROMPT>`,
				"o",
			),
		).toEqual({ ok: false, reason: "root_spawn" });
		// Stray unmatched close (grammar.ts: no open element) plus a nested
		// spawn is likewise fail-closed; malformed without a spawn is not.
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT>${FULL_CHILDREN}<A></B><MERGE_GATE>g</MERGE_GATE></A></BUILD_PROMPT>`,
				"o",
			),
		).toEqual({ ok: false, reason: "root_spawn" });
		expect(checkUpliftXml(`<BUILD_PROMPT>${FULL_CHILDREN}<A></B></A></BUILD_PROMPT>`, "o").ok).toBe(
			true,
		);
		// F-7: a malformed wrapper tag smuggling a nested spawn is likewise
		// fail-closed (grammar.ts reports the malformed tag; the spawn is
		// not accepted as safely nested).
		expect(
			checkUpliftXml(
				`<BUILD_PROMPT>${FULL_CHILDREN}<OUTER><WRAP <MERGE_GATE>g</MERGE_GATE></OUTER></BUILD_PROMPT>`,
				"o",
			),
		).toEqual({ ok: false, reason: "root_spawn" });
	});

	test("F-6: many openers with unmatched closers stay linear (no quadratic stack scan)", () => {
		const junk = `${"<A>".repeat(20_000)}${"</B>".repeat(20_000)}${"</A>".repeat(20_000)}`;
		const start = performance.now();
		expect(checkUpliftXml(`<BUILD_PROMPT>${junk}${FULL_CHILDREN}</BUILD_PROMPT>`, "o").ok).toBe(
			true,
		);
		expect(performance.now() - start).toBeLessThan(1000);
	});

	test("F-8: interleaved mismatched nesting never counts a direct child; ORIGINAL-FOO is preserved", () => {
		// F-5: a mismatched close poisons all further credit (grammar parity),
		// so later well-formed children do not credit either.
		// F-9: poisoning is scoped to the mismatched subtree; later
		// well-formed siblings still credit, so only SCOPE is missing.
		const poisoned: UpliftCheck = {
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE"],
		};
		const interleaved = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<SCOPE><B>s</SCOPE></B>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${interleaved}</BUILD_PROMPT>`, "o")).toEqual(poisoned);
		// F-5 (round): mismatched </B> leaves SCOPE open; its matched </SCOPE>
		// must end poisoning so following siblings credit (only SCOPE missing).
		const nestedMismatch = FULL_CHILDREN.replace(
			"<SCOPE>s</SCOPE>",
			"<SCOPE><B><C>s</B></C></SCOPE>",
		);
		expect(checkUpliftXml(`<BUILD_PROMPT>${nestedMismatch}</BUILD_PROMPT>`, "o")).toEqual(poisoned);
		const unbalancedInner = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<SCOPE><B>s</SCOPE>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${unbalancedInner}</BUILD_PROMPT>`, "o")).toEqual(
			poisoned,
		);
		// F-9: an unclosed model ORIGINAL makes removeOriginal delete through
		// the root close; checkUpliftXml re-checks the sanitised document and
		// refuses instead of returning the truncated result as ok.
		expect(
			checkUpliftXml(`<BUILD_PROMPT><ORIGINAL>evil${FULL_CHILDREN}</BUILD_PROMPT>`, "o"),
		).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SYSTEM_ROLE", "CONTEXT", "SCOPE", "CONSTRAINTS", "ACCEPTANCE_CRITERIA"],
		});
		const out = ensureOriginal(
			"<BUILD_PROMPT><ORIGINAL-FOO>keep</ORIGINAL-FOO><ORIGINAL:foo>keep2</ORIGINAL:foo></BUILD_PROMPT>",
			"orig",
		);
		expect(out).toContain("<ORIGINAL-FOO>keep</ORIGINAL-FOO>");
		expect(out).toContain("<ORIGINAL:foo>keep2</ORIGINAL:foo>");
		expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
	});

	test("F-7 round-2: per-frame pending - nested/stray closes never satisfy a direct child", () => {
		// Unclosed outer SCOPE: the inner close must not credit it, and the
		// following elements stay nested under the unclosed outer frame (as in
		// grammar.ts's tree), so they are not direct root children either.
		const nested = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<SCOPE><SCOPE>s</SCOPE>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${nested}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE", "CONSTRAINTS", "ACCEPTANCE_CRITERIA"],
		});
		// Well-formed nested same-name content: the outer close credits the
		// outer direct child (F-7), at any nesting depth.
		for (const scope of [
			"<SCOPE><SCOPE>s</SCOPE></SCOPE>",
			"<SCOPE><SCOPE><SCOPE>s</SCOPE></SCOPE></SCOPE>",
			"<WRAP><WRAP>x</WRAP></WRAP><SCOPE>s</SCOPE>",
		]) {
			const wellFormed = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", scope);
			expect(checkUpliftXml(`<BUILD_PROMPT>${wellFormed}</BUILD_PROMPT>`, "o").ok).toBe(true);
		}
		const popped = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<WRAP><SCOPE>s</WRAP></SCOPE>");
		expect(checkUpliftXml(`<BUILD_PROMPT>${popped}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE"],
		});
		const interleavedDeep = FULL_CHILDREN.replace(
			"<SCOPE>s</SCOPE>",
			"<SCOPE><B><C>s</SCOPE></C></B>",
		);
		expect(checkUpliftXml(`<BUILD_PROMPT>${interleavedDeep}</BUILD_PROMPT>`, "o")).toEqual({
			ok: false,
			reason: "missing_child",
			missing: ["SCOPE"],
		});
	});

	test("F-8 round-2: ORIGINAL-like opener inside a malformed attribute is inert, ORIGINAL-FOO kept", () => {
		const out = ensureOriginal(
			"<BUILD_PROMPT><WRAP data-x=<ORIGINAL>evil</ORIGINAL>><ORIGINAL-FOO>keep</ORIGINAL-FOO></WRAP></BUILD_PROMPT>",
			"orig",
		);
		expect(out).toContain("<ORIGINAL-FOO>keep</ORIGINAL-FOO>");
		expect(out).toContain("evil");
		expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
		expect(out).toContain("<ORIGINAL>orig</ORIGINAL>");
	});

	test("a complete reply is accepted with the code-owned ORIGINAL", () => {
		const checked = checkUpliftXml(fullSpec(), "hello");
		expect(checked.ok).toBe(true);
		expect(sanitizeUpliftXml(fullSpec(), "hello")).toBe(checked.ok ? checked.xml : null);
	});
});

describe("sanitizeUpliftXml strict gate (D-01)", () => {
	test("always strict: caller-supplied legacy/allowRootSpawn opts are ignored by sanitizeUpliftXml (F-6)", () => {
		const spawn = `<BUILD_PROMPT>${FULL_CHILDREN}<MERGE_GATE>x</MERGE_GATE></BUILD_PROMPT>`;
		expect(sanitizeUpliftXml(spawn, "o")).toBeNull();
		expect(sanitizeUpliftXml(spawn, "o", undefined, { allowRootSpawn: true })).toBeNull();
		expect(
			sanitizeUpliftXml(spawn, "o", undefined, { allowRootSpawn: true, presence: "legacy" }),
		).toBeNull();
		const wrapped = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<WRAP><SCOPE>s</SCOPE></WRAP>");
		expect(sanitizeUpliftXml(`<BUILD_PROMPT>${wrapped}</BUILD_PROMPT>`, "o")).toBeNull();
		expect(
			sanitizeUpliftXml(`<BUILD_PROMPT>${wrapped}</BUILD_PROMPT>`, "o", undefined, {
				presence: "legacy",
			}),
		).toBeNull();
		const foreign = FULL_CHILDREN.replace("<SCOPE>s</SCOPE>", "<ns:SCOPE>s</ns:SCOPE>");
		expect(sanitizeUpliftXml(`<BUILD_PROMPT>${foreign}</BUILD_PROMPT>`, "o")).toBeNull();
		expect(
			sanitizeUpliftXml(`<BUILD_PROMPT>${foreign}</BUILD_PROMPT>`, "o", undefined, {
				presence: "legacy",
				allowRootSpawn: true,
			}),
		).toBeNull();
		// A trailing element after the first close is rejected, legacy or not.
		expect(sanitizeUpliftXml(`${fullSpec()}<EXTRA>x</EXTRA>`, "o")).toBeNull();
		expect(
			sanitizeUpliftXml(`${fullSpec()}<EXTRA>x</EXTRA>`, "o", undefined, { presence: "legacy" }),
		).toBeNull();
		// Valid XML still passes even when the caller supplies those options.
		expect(
			sanitizeUpliftXml(fullSpec(), "o", undefined, {
				presence: "legacy",
				allowRootSpawn: true,
			}),
		).not.toBeNull();
	});

	test("a truncated reply with an unclosed root is null", () => {
		expect(
			sanitizeUpliftXml("<BUILD_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c", "o"),
		).toBeNull();
	});

	test("error and html bodies are null", () => {
		expect(sanitizeUpliftXml("<error>rate limited</error>", "o")).toBeNull();
		expect(sanitizeUpliftXml("<html><body>502 Bad Gateway</body></html>", "o")).toBeNull();
	});

	test("a closed root missing a required child is null", () => {
		for (const child of ["SYSTEM_ROLE", "SCOPE", "CONSTRAINTS", "ACCEPTANCE_CRITERIA"]) {
			const without = FULL_CHILDREN.replace(new RegExp(`<${child}>.*?</${child}>`), "");
			expect(sanitizeUpliftXml(`<BUILD_PROMPT>${without}</BUILD_PROMPT>`, "o")).toBeNull();
		}
		const noContext = FULL_CHILDREN.replace(/<CONTEXT>.*?<\/CONTEXT>/, "");
		expect(sanitizeUpliftXml(`<BUILD_PROMPT>${noContext}</BUILD_PROMPT>`, "o")).toBeNull();
	});

	test("APP_CONTEXT satisfies the CONTEXT requirement", () => {
		const app = FULL_CHILDREN.replace("<CONTEXT>c</CONTEXT>", "<APP_CONTEXT>c</APP_CONTEXT>");
		expect(sanitizeUpliftXml(`<BUILD_PROMPT>${app}</BUILD_PROMPT>`, "o")).not.toBeNull();
	});

	test("unknown, uplifted and ultrathink roots are not accepted", () => {
		expect(sanitizeUpliftXml(`<WIDGET>${FULL_CHILDREN}</WIDGET>`, "o")).toBeNull();
		expect(sanitizeUpliftXml(`<uplifted>${FULL_CHILDREN}</uplifted>`, "o")).toBeNull();
		expect(sanitizeUpliftXml(`<ultrathink>${FULL_CHILDREN}</ultrathink>`, "o")).toBeNull();
	});

	const bare = (out: string | null) =>
		out?.replace(/<ORIGINAL>[\s\S]*?<\/ORIGINAL>\s*/, "") ?? null;
	const preambles: Record<string, string> = {
		"xml declaration": `<?xml version="1.0"?>\n${fullSpec()}`,
		prose: `Here is the prompt:\n${fullSpec()}`,
		"fenced with prose": `Sure!\n\`\`\`xml\n${fullSpec()}\n\`\`\`\nHope that helps.`,
		thinking: `<thinking>plan <b> things</thinking>\n${fullSpec()}`,
		"trailing prose": `${fullSpec()}\n\nLet me know if you want changes.`,
	};
	for (const [label, raw] of Object.entries(preambles)) {
		test(`preamble variant (${label}) sanitizes to the bare root spec`, () => {
			const out = sanitizeUpliftXml(raw, "orig");
			expect(out).not.toBeNull();
			expect(out!.startsWith("<BUILD_PROMPT>")).toBe(true);
			expect(out!.endsWith("</BUILD_PROMPT>")).toBe(true);
			expect(bare(out)).toContain("<SYSTEM_ROLE>r</SYSTEM_ROLE>");
			expect(out!).not.toContain("Hope that helps");
			expect(out!).not.toContain("Let me know");
			expect(out!).not.toContain("<thinking>");
		});
	}

	test("a model-written ORIGINAL paraphrase is replaced by the escaped verbatim text as first child", () => {
		const raw = `<BUILD_PROMPT><ORIGINAL>a paraphrase</ORIGINAL>${FULL_CHILDREN}</BUILD_PROMPT>`;
		const out = sanitizeUpliftXml(raw, 'fix <b> & "x"')!;
		expect(out).not.toContain("a paraphrase");
		expect(
			out.startsWith("<BUILD_PROMPT>\n<ORIGINAL>fix &lt;b&gt; &amp; &quot;x&quot;</ORIGINAL>"),
		).toBe(true);
		expect(out.match(/<ORIGINAL>/g)?.length).toBe(1);
	});

	test("user text with GRAPH_OF_THOUGHT and CLARIFICATIONS blocks stays escaped inside ORIGINAL", () => {
		const user = "<GRAPH_OF_THOUGHT><n id=1/></GRAPH_OF_THOUGHT><CLARIFICATIONS>q</CLARIFICATIONS>";
		const out = sanitizeUpliftXml(fullSpec(), user)!;
		expect(out).not.toContain("<GRAPH_OF_THOUGHT>");
		expect(out).not.toContain("<CLARIFICATIONS>");
		expect(out).toContain("&lt;GRAPH_OF_THOUGHT&gt;");
		expect(out).toContain("&lt;CLARIFICATIONS&gt;");
	});
});

describe("escapeXml XML-invalid characters (L1-10)", () => {
	test("strips NUL, C0 except tab/LF/CR, lone surrogates, U+FFFE and U+FFFF", () => {
		const input = `a\u0000b\u0001c\u001fd\tE\nF\rG\ud800h\udc00i\ufffej\uffffk`;
		const out = escapeXml(input);
		const invalid = [...out].filter((ch) => {
			const code = ch.charCodeAt(0);
			return (
				(code < 0x20 && code !== 9 && code !== 10 && code !== 13) ||
				code === 0xfffe ||
				code === 0xffff
			);
		});
		expect(invalid).toEqual([]);
		expect(/[\ud800-\udfff]/.test(out)).toBe(false);
		expect(out).toContain("\tE\nF\rG");
	});

	test("keeps a well-formed surrogate pair", () => {
		expect(escapeXml("x\u{1f600}y")).toBe("x\u{1f600}y");
	});
});

describe("stripFences linear time (D-02)", () => {
	test("40k whitespace after an opening fence is scanned in linear time", () => {
		const noise = `\`\`\`${" ".repeat(40_000)}x`;
		const start = performance.now();
		stripFences(noise);
		sanitizeUpliftXml(noise, "o");
		// A linear scan takes about a millisecond; the quadratic one it replaced took 9.5 s at 20k characters. The bound is
		// absolute and three orders of magnitude wide: a ratio of two sub-millisecond timings flips under host load, this does not.
		expect(performance.now() - start).toBeLessThan(1000);
	});
});

describe("program correlation id stamp (Phase 4)", () => {
	const CORR = "corr_0abcdef12_3x7q";

	test("ensureOriginal without an id is byte-identical to before", () => {
		expect(ensureOriginal("<BUILD_PROMPT><SCOPE>a</SCOPE></BUILD_PROMPT>", "hello")).toBe(
			ensureOriginal("<BUILD_PROMPT><SCOPE>a</SCOPE></BUILD_PROMPT>", "hello", undefined),
		);
		expect(ensureOriginal("<BUILD_PROMPT><SCOPE>a</SCOPE></BUILD_PROMPT>", "hello", "")).toBe(
			"<BUILD_PROMPT>\n<ORIGINAL>hello</ORIGINAL>\n<SCOPE>a</SCOPE></BUILD_PROMPT>",
		);
		expect(ensureOriginal("<BUILD_PROMPT><SCOPE>a</SCOPE></BUILD_PROMPT>", "hello", "nope")).toBe(
			"<BUILD_PROMPT>\n<ORIGINAL>hello</ORIGINAL>\n<SCOPE>a</SCOPE></BUILD_PROMPT>",
		);
	});

	test("ensureOriginal stamps the root open tag once", () => {
		const out = ensureOriginal("<BUILD_PROMPT><SCOPE>a</SCOPE></BUILD_PROMPT>", "hello", CORR);
		expect(out).toBe(
			`<BUILD_PROMPT corr="${CORR}">\n<ORIGINAL>hello</ORIGINAL>\n<SCOPE>a</SCOPE></BUILD_PROMPT>`,
		);
		// A root that already carries a stamp is never double-stamped.
		expect(ensureOriginal(out, "hello", CORR).match(/corr="/g)?.length).toBe(1);
	});

	test("F-6: spaced model corr is stripped and reminted once from caller id", () => {
		const out = ensureOriginal(
			`<BUILD_PROMPT corr = "${CORR}"><SCOPE>a</SCOPE></BUILD_PROMPT>`,
			"hello",
			CORR,
		);
		// One genuine corr ATTRIBUTE survives (model corr stripped, caller id
		// reminted once); the minted id itself starts with "corr", so count
		// the attribute form, as the sibling mint-once tests do.
		expect(out.match(/corr="/g)?.length).toBe(1);
		expect(out).toContain(`corr="${CORR}"`);
	});

	test("F-5: forged model corr stripped with no/invalid caller id; quoted corr= preserved", () => {
		for (const id of [undefined, "nope"] as const) {
			const out = ensureOriginal(
				`<BUILD_PROMPT corr="forged" data-x=' corr="spoof"'><SCOPE>a</SCOPE></BUILD_PROMPT>`,
				"hello",
				id,
			);
			expect(out).not.toContain(`corr="forged"`);
			expect(out).not.toContain("corr=forged");
			expect(out).toContain(`data-x=' corr="spoof"'`);
		}
		const minted = ensureOriginal(
			`<BUILD_PROMPT corr="forged"><SCOPE>a</SCOPE></BUILD_PROMPT>`,
			"hello",
			CORR,
		);
		expect(minted.match(/corr="/g)?.length).toBe(1);
		expect(minted).toContain(`corr="${CORR}"`);
		expect(minted).not.toContain("forged");
	});

	test("F-8: corr= inside a quoted attribute value does not suppress minting", () => {
		const out = ensureOriginal(
			`<BUILD_PROMPT data-x=' corr="spoof"'><SCOPE>a</SCOPE></BUILD_PROMPT>`,
			"hello",
			CORR,
		);
		expect(out).toContain(`data-x=' corr="spoof"' corr="${CORR}"`);
	});

	test("F-5: legacy fallback (non-strict root) strips model corr, mints once, self-closing slash recomputed on stripped inner", () => {
		// Unquoted attribute + model corr, no caller id: forged corr gone.
		const stripped = ensureOriginal(
			`<BUILD_PROMPT corr=forged data-x=1><SCOPE>a</SCOPE></BUILD_PROMPT>`,
			"hello",
		);
		expect(stripped).not.toContain("forged");
		expect(stripped).not.toContain("corr=");
		// Unquoted attribute + model corr + valid caller id: exactly one minted corr.
		const minted = ensureOriginal(
			`<BUILD_PROMPT corr=forged data-x=1><SCOPE>a</SCOPE></BUILD_PROMPT>`,
			"hello",
			CORR,
		);
		expect(minted).not.toContain("forged");
		expect(minted.match(/corr="/g)?.length).toBe(1);
		expect(minted).toContain(`corr="${CORR}"`);
		// '<'-bearing quoted attribute (non-strict) + model corr + caller id.
		const ltMinted = ensureOriginal(
			`<BUILD_PROMPT corr="forged" data-x="<b>"><SCOPE>a</SCOPE></BUILD_PROMPT>`,
			"hello",
			CORR,
		);
		expect(ltMinted).not.toContain("forged");
		expect(ltMinted.match(/corr="/g)?.length).toBe(1);
		expect(ltMinted).toContain(`data-x="<b>" corr="${CORR}"`);
		// Self-closing legacy root: slash must be located in the stripped inner.
		const selfClosed = ensureOriginal(`<BUILD_PROMPT corr="forged" data-x="<b>"/>`, "hello", CORR);
		expect(selfClosed).toBe(
			`<BUILD_PROMPT data-x="<b>" corr="${CORR}"><ORIGINAL>hello</ORIGINAL></BUILD_PROMPT>`,
		);
	});

	test("ensureOriginal stamps a self-closing root too", () => {
		const out = ensureOriginal("<BUILD_PROMPT/>", "hello", CORR);
		expect(out).toBe(`<BUILD_PROMPT corr="${CORR}"><ORIGINAL>hello</ORIGINAL></BUILD_PROMPT>`);
	});

	test("checkUpliftXml and sanitizeUpliftXml thread the stamp onto accepted replies", () => {
		const checked = checkUpliftXml(fullSpec(), "hello", CORR);
		expect(checked.ok).toBe(true);
		expect(checked.ok ? checked.xml : "").toContain(`<BUILD_PROMPT corr="${CORR}">`);
		expect(sanitizeUpliftXml(fullSpec(), "hello", CORR)).toBe(checked.ok ? checked.xml : null);
		// Unstamped calls stay exactly as before.
		expect(sanitizeUpliftXml(fullSpec(), "hello")).toContain(
			"<BUILD_PROMPT>\n<ORIGINAL>hello</ORIGINAL>",
		);
		expect(sanitizeUpliftXml(fullSpec(), "hello")).not.toContain("corr=");
	});
});

describe("F-7: live-path size cap and linear malformed rescan", () => {
	test("oversize input is refused before scanning; sanitize returns null", () => {
		const oversize = "x".repeat(MAX_UPLIFT_INPUT_LENGTH + 1);
		expect(checkUpliftXml(oversize, "o")).toEqual({ ok: false, reason: "oversize" });
		expect(sanitizeUpliftXml(oversize, "o")).toBeNull();
		// Direct ensureOriginal callers keep the non-throwing contract: "" refusal, no crash.
		expect(() => ensureOriginal(oversize, "o")).not.toThrow();
		expect(ensureOriginal(oversize, "o")).toBe("");
	});

	test("repeated '<A a=<' with no '>' stays linear and still strips a later ORIGINAL", () => {
		const junk = "<A a=<".repeat(60_000);
		const start = performance.now();
		const out = ensureOriginal(`<BUILD_PROMPT>${junk}`, "orig");
		expect(performance.now() - start).toBeLessThan(1000);
		expect(out).toContain("<ORIGINAL>orig</ORIGINAL>");
		const withOriginal = ensureOriginal(
			`<BUILD_PROMPT><WRAP data-x="unterminated><ORIGINAL>evil</ORIGINAL></BUILD_PROMPT>`,
			"orig",
		);
		expect(withOriginal).not.toContain("evil");
		expect(withOriginal.match(/<ORIGINAL>/g)?.length).toBe(1);
	});
});
