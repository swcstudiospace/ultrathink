// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	deriveSeverity,
	groundFindingCard,
	groundFindingCards,
	parseFindingCards,
	snippetHash,
	stableFindingKey,
	verifyFindingCard,
	type FindingCard,
} from "./finding-card.ts";

const FILE = "src/review/cascade.ts";
const LINES: [number, number] = [10, 12];
const SNIPPET = "export function runCascade(): void {";

function validEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "F1",
		claim: "runCascade can drop a blocker finding",
		file: FILE,
		lines: [...LINES],
		snippet: SNIPPET,
		category: "correctness",
		impact: "high",
		evidence_type: "static",
		speculative: false,
		...overrides,
	};
}

function validCard(): FindingCard {
	const parsed = parseFindingCards(JSON.stringify({ findings: [validEntry()] }));
	if (!parsed.ok || parsed.findings.length !== 1) throw new Error("fixture failed to parse");
	const card = parsed.findings[0] as FindingCard;
	return card;
}

describe("snippetHash", () => {
	test("hashes the canonical tuple path + lines + snippet", () => {
		const expected = createHash("sha256")
			.update([FILE, String(LINES[0]), String(LINES[1]), SNIPPET].join("\n"), "utf8")
			.digest("hex");
		expect(snippetHash(FILE, LINES, SNIPPET)).toBe(expected);
	});

	test("a one-character change anywhere in the tuple changes the hash", () => {
		const base = snippetHash(FILE, LINES, SNIPPET);
		expect(snippetHash(`${FILE}x`, LINES, SNIPPET)).not.toBe(base);
		expect(snippetHash(FILE, [10, 13], SNIPPET)).not.toBe(base);
		expect(snippetHash(FILE, LINES, `${SNIPPET} `)).not.toBe(base);
	});
});

describe("stableFindingKey", () => {
	test("survives line drift and whitespace-only snippet changes", () => {
		const a = stableFindingKey({ file: FILE, category: "correctness", snippet: "const x = 1;" });
		const b = stableFindingKey({
			file: FILE,
			category: "correctness",
			snippet: "  const   x\n= 1;  ",
		});
		expect(a).toBe(b);
		expect(
			stableFindingKey({ file: FILE, category: "security", snippet: "const x = 1;" }),
		).not.toBe(a);
	});
});

describe("groundFindingCard", () => {
	function groundedCard(overrides: Record<string, unknown> = {}): FindingCard {
		const parsed = parseFindingCards(
			JSON.stringify({
				findings: [validEntry({ lines: [2, 2], snippet: "const x = 1;", ...overrides })],
			}),
		);
		if (!parsed.ok || parsed.findings.length !== 1)
			throw new Error("grounding fixture failed to parse");
		return parsed.findings[0] as FindingCard;
	}

	const fileText = "const a = 0;\nconst x = 1;\nconst z = 2;\n";

	test("a snippet equal to the checkout lines grounds", () => {
		expect(groundFindingCard(groundedCard(), fileText)).toEqual({ ok: true });
		expect(groundFindingCards([groundedCard()], { [FILE]: fileText })).toEqual({ ok: true });
	});

	test("a fabricated snippet fails closed and names the card", () => {
		const result = groundFindingCard(groundedCard({ snippet: "const y = 2;" }), fileText);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.cardId).toBe("F1");
			expect(result.error).toContain("does not match");
		}
	});

	test("a missing file or out-of-range lines fail closed", () => {
		expect(groundFindingCard(groundedCard(), undefined).ok).toBe(false);
		expect(groundFindingCard(groundedCard({ lines: [9, 9] }), fileText).ok).toBe(false);
	});
});

describe("deriveSeverity", () => {
	test("policy table maps (category, impact) to severity for proven evidence", () => {
		expect(deriveSeverity("correctness", "high", "static")).toBe("critical");
		expect(deriveSeverity("security", "medium", "test")).toBe("high");
		expect(deriveSeverity("performance", "low", "static")).toBe("low");
		expect(deriveSeverity("maintainability", "high", "static")).toBe("medium");
	});

	test("an unproven llm_assertion is downgraded one step, floored at low", () => {
		expect(deriveSeverity("security", "high", "llm_assertion")).toBe("high");
		expect(deriveSeverity("performance", "low", "llm_assertion")).toBe("low");
	});
});

describe("verifyFindingCard", () => {
	test("a valid card verifies", () => {
		expect(verifyFindingCard(validCard())).toEqual({ ok: true });
	});

	test("a hash mismatch invalidates the card", () => {
		const tampered = { ...validCard(), snippet_hash: "0".repeat(64) };
		const result = verifyFindingCard(tampered);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("hash");
	});

	test("a tampered severity that disagrees with the policy invalidates the card", () => {
		const card = validCard();
		const tampered: FindingCard = { ...card, severity: "low" };
		expect(verifyFindingCard(tampered).ok).toBe(false);
	});
});

describe("parseFindingCards", () => {
	test("a valid card parses with derived hash and severity, and verifies", () => {
		const parsed = parseFindingCards(JSON.stringify({ findings: [validEntry()] }));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.findings).toHaveLength(1);
		expect(parsed.speculative).toHaveLength(0);
		const card = parsed.findings[0] as FindingCard;
		expect(card.snippet_hash).toBe(snippetHash(FILE, LINES, SNIPPET));
		expect(card.severity).toBe("critical");
		expect(verifyFindingCard(card)).toEqual({ ok: true });
	});

	test("a missing snippet is rejected", () => {
		const entry = validEntry();
		delete entry.snippet;
		const parsed = parseFindingCards(JSON.stringify({ findings: [entry] }));
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain("snippet");
	});

	test("an empty snippet is rejected", () => {
		const parsed = parseFindingCards(JSON.stringify({ findings: [validEntry({ snippet: "" })] }));
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain("snippet");
	});

	test("an empty impact is rejected", () => {
		const parsed = parseFindingCards(JSON.stringify({ findings: [validEntry({ impact: "" })] }));
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain("impact");
	});

	test("unknown keys are rejected, on the envelope and on an entry", () => {
		const entryRejected = parseFindingCards(
			JSON.stringify({ findings: [validEntry({ surprise: true })] }),
		);
		expect(entryRejected.ok).toBe(false);
		if (!entryRejected.ok) expect(entryRejected.error).toContain("unknown key");
		const envelopeRejected = parseFindingCards(JSON.stringify({ findings: [], extra: 1 }));
		expect(envelopeRejected.ok).toBe(false);
		if (!envelopeRejected.ok) expect(envelopeRejected.error).toContain("unknown key");
	});

	test("derived fields in the input are rejected, never trusted", () => {
		const parsed = parseFindingCards(
			JSON.stringify({ findings: [validEntry({ severity: "low", snippet_hash: "0".repeat(64) })] }),
		);
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain("unknown key");
	});

	test("speculative findings are stored and separated from scored findings", () => {
		const parsed = parseFindingCards(
			JSON.stringify({
				findings: [
					validEntry(),
					validEntry({ id: "F2", speculative: true, evidence_type: "llm_assertion" }),
				],
			}),
		);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.findings.map((c) => c.id)).toEqual(["F1"]);
		expect(parsed.speculative.map((c) => c.id)).toEqual(["F2"]);
		expect(parsed.findings.every((c) => !c.speculative)).toBe(true);
		expect(parsed.speculative.every((c) => c.speculative)).toBe(true);
	});

	test("an invalid line range is rejected", () => {
		const parsed = parseFindingCards(
			JSON.stringify({ findings: [validEntry({ lines: [12, 10] })] }),
		);
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain("lines");
	});

	test("a category outside the closed set is rejected", () => {
		const parsed = parseFindingCards(
			JSON.stringify({ findings: [validEntry({ category: "vibes" })] }),
		);
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain("category");
	});

	test("a missing or blank claim is rejected", () => {
		const parsed = parseFindingCards(JSON.stringify({ findings: [validEntry({ claim: "   " })] }));
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain("claim");
	});

	test("witness and per-finding confidence parse when strictly shaped", () => {
		const parsed = parseFindingCards(
			JSON.stringify({
				findings: [
					validEntry({
						claim: "  unchecked input reaches the sink  ",
						witness: { kind: "test", file: "src/review/cascade.test.ts" },
						confidence: 0.9,
					}),
				],
			}),
		);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const card = parsed.findings[0] as FindingCard;
		expect(card.claim).toBe("unchecked input reaches the sink");
		expect(card.witness).toEqual({ kind: "test", file: "src/review/cascade.test.ts" });
		expect(card.confidence).toBe(0.9);
	});

	test("a malformed witness or out-of-range confidence is rejected", () => {
		const badWitness = parseFindingCards(
			JSON.stringify({ findings: [validEntry({ witness: { kind: "test" } })] }),
		);
		expect(badWitness.ok).toBe(false);
		if (!badWitness.ok) expect(badWitness.error).toContain("witness");
		const badConfidence = parseFindingCards(
			JSON.stringify({ findings: [validEntry({ confidence: 1.5 })] }),
		);
		expect(badConfidence.ok).toBe(false);
		if (!badConfidence.ok) expect(badConfidence.error).toContain("confidence");
	});

	test("malformed JSON is rejected without inventing data", () => {
		const parsed = parseFindingCards("not json at all");
		expect(parsed.ok).toBe(false);
	});
});
