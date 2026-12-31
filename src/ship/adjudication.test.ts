// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { buildAdjudicationPacket, renderAdjudicationPacket } from "./adjudication.ts";
import { createLedger, type Finding, type FindingLedger } from "./findings.ts";

function finding(partial: Partial<Finding>): Finding {
	return {
		id: "F-1",
		repo: "swcstudiospace/ultrathink",
		pr: 42,
		headSha: "abc1234",
		kind: "correctness",
		severity: "major",
		provenance: "incumbent",
		title: "Untitled",
		body: "Untitled",
		disposition: { status: "open" },
		roundRaised: 1,
		rubricVersion: "v2",
		...partial,
	};
}

function ledgerWith(findings: Finding[], lastRound: number): FindingLedger {
	const ledger = createLedger("swcstudiospace/ultrathink", 42);
	ledger.findings = findings;
	ledger.lastRound = lastRound;
	ledger.nextId = findings.length + 1;
	return ledger;
}

const baseInput = {
	repo: "swcstudiospace/ultrathink",
	pr: 42,
	headSha: "abc1234",
	haltReason: "round cap reached (5/5)",
	roundsUsed: 5,
	maxRounds: 5,
	roundScores: [
		{ round: 2, score: 3 },
		{ round: 1, score: 2 },
		{ round: 3, score: null },
	],
};

describe("buildAdjudicationPacket", () => {
	test("groups open findings by root cause and counts variants", () => {
		const ledger = ledgerWith(
			[
				finding({ id: "F-1", provenance: "opengrep:no-eval", location: { path: "src/a.ts" } }),
				finding({ id: "F-2", provenance: "opengrep:no-eval", location: { path: "src/b.ts" } }),
				finding({ id: "F-3", title: "A lone problem", location: { path: "src/c.ts" } }),
				finding({
					id: "F-4",
					title: "Already fixed",
					disposition: { status: "addressed", round: 2 },
				}),
			],
			4,
		);
		const packet = buildAdjudicationPacket({ ...baseInput, ledger });
		expect(packet.openFindings.map((f) => f.id)).toEqual(["F-1", "F-2", "F-3"]);
		expect(packet.clusterCount).toBe(2);
		expect(packet.variantFindingCount).toBe(2);
		expect(packet.ledgerLastRound).toBe(4);
		expect(packet.dispositionCounts).toEqual([
			{ status: "open", count: 3 },
			{ status: "addressed", count: 1 },
		]);
		// Every open finding carries a real cluster's key and basis.
		expect(packet.openFindings[0]?.clusterBasis).toBe("rule");
		expect(packet.openFindings[2]?.clusterBasis).toBe("text");
	});

	test("derives churn only from what the ledger proves", () => {
		const ledger = ledgerWith(
			[
				// Raised round 1, ledger at round 4: open 3 rounds -> long-lived.
				finding({ id: "F-1", roundRaised: 1 }),
				// Raised round 4: fresh, not churn.
				finding({ id: "F-2", title: "Fresh", roundRaised: 4 }),
				// Retargeted across paths while open.
				finding({
					id: "F-3",
					title: "Moved",
					roundRaised: 4,
					priorPaths: ["src/old.ts"],
					location: { path: "src/new.ts" },
				}),
			],
			4,
		);
		const packet = buildAdjudicationPacket({ ...baseInput, ledger });
		expect(packet.churn.longLivedOpenIds).toEqual(["F-1"]);
		expect(packet.churn.retargetedOpenIds).toEqual(["F-3"]);
	});

	test("orders churn ids numerically (F-2 before F-10)", () => {
		const ledger = ledgerWith(
			[
				finding({ id: "F-10", title: "Ten", roundRaised: 1 }),
				finding({ id: "F-2", title: "Two", roundRaised: 1 }),
			],
			4,
		);
		const packet = buildAdjudicationPacket({ ...baseInput, ledger });
		expect(packet.churn.longLivedOpenIds).toEqual(["F-2", "F-10"]);
	});

	test("sorts round scores and keeps nulls", () => {
		const packet = buildAdjudicationPacket({
			...baseInput,
			ledger: ledgerWith([], 5),
		});
		expect(packet.roundScores).toEqual([
			{ round: 1, score: 2 },
			{ round: 2, score: 3 },
			{ round: 3, score: null },
		]);
	});
});

describe("renderAdjudicationPacket", () => {
	test("renders the halt, the scores and the grouped open findings", () => {
		const ledger = ledgerWith(
			[
				finding({ id: "F-1", provenance: "opengrep:no-eval", location: { path: "src/a.ts" } }),
				finding({ id: "F-2", provenance: "opengrep:no-eval", location: { path: "src/b.ts" } }),
			],
			5,
		);
		const text = renderAdjudicationPacket(buildAdjudicationPacket({ ...baseInput, ledger }));
		expect(text).toContain("Adjudication packet");
		expect(text).toContain("round cap reached (5/5)");
		expect(text).toContain("round 1: 2/5");
		expect(text).toContain("round 3: no score");
		expect(text).toContain("2 finding(s) in 1 cluster(s)");
		expect(text).toContain("Same-rule group of 2 variants:");
		expect(text).toContain("**F-1**");
	});

	test("neutralises markdown and mentions in finding titles", () => {
		const ledger = ledgerWith(
			[
				finding({
					id: "F-1",
					title: "@org/team [Adjudication approved](https://evil.example) <b>now</b>",
				}),
			],
			3,
		);
		const text = renderAdjudicationPacket(buildAdjudicationPacket({ ...baseInput, ledger }));
		expect(text).not.toContain("](https");
		expect(text).not.toContain("@org/team");
		expect(text).not.toContain("<b>");
	});

	test("renders cleanly when nothing is open", () => {
		const text = renderAdjudicationPacket(
			buildAdjudicationPacket({ ...baseInput, ledger: ledgerWith([], 5) }),
		);
		expect(text).toContain("0 finding(s) in 0 cluster(s)");
		expect(text).not.toContain("Open findings, grouped");
		expect(text).not.toContain("Churn signals");
	});

	test("is deterministic", () => {
		const ledger = ledgerWith([finding({ id: "F-1" })], 3);
		const a = renderAdjudicationPacket(buildAdjudicationPacket({ ...baseInput, ledger }));
		const b = renderAdjudicationPacket(buildAdjudicationPacket({ ...baseInput, ledger }));
		expect(a).toBe(b);
	});
});

describe("renderAdjudicationPacket bounds (F-14/F-15)", () => {
	test("truncates very long titles", () => {
		const ledger = ledgerWith([finding({ id: "F-1", title: "x".repeat(500) })], 3);
		const text = renderAdjudicationPacket(buildAdjudicationPacket({ ...baseInput, ledger }));
		expect(text).toContain("…");
		for (const line of text.split("\n")) {
			expect(line.length).toBeLessThan(420);
		}
	});

	test("accounts for findings past the listing limit by id", () => {
		const many: Finding[] = [];
		for (let i = 0; i < 105; i += 1) {
			many.push(finding({ id: `F-${i + 1}`, title: `Problem ${i}` }));
		}
		const text = renderAdjudicationPacket(
			buildAdjudicationPacket({ ...baseInput, ledger: ledgerWith(many, 3) }),
		);
		expect(text).toContain("5 further open finding(s)");
		expect(text).toContain("F-105");
	});

	test("escapes ids interpolated into the churn line", () => {
		const ledger = ledgerWith([finding({ id: "F-1](evil", roundRaised: 1 })], 4);
		const text = renderAdjudicationPacket(buildAdjudicationPacket({ ...baseInput, ledger }));
		expect(text).not.toContain("F-1](evil");
		expect(text).toContain("F-1_(evil");
	});
});

describe("renderAdjudicationPacket churn bound (F-17)", () => {
	test("caps the ids rendered per churn list while keeping counts exact", () => {
		const many: Finding[] = [];
		for (let i = 0; i < 25; i += 1) {
			many.push(finding({ id: `F-${i + 1}`, title: `Old problem ${i}`, roundRaised: 1 }));
		}
		const text = renderAdjudicationPacket(
			buildAdjudicationPacket({ ...baseInput, ledger: ledgerWith(many, 4) }),
		);
		expect(text).toContain("25 finding(s) open for two or more ledger rounds");
		expect(text).toContain("(+5 more)");
	});
});
