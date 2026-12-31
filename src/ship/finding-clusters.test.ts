// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	clusterFindings,
	clusterSummaryLines,
	compareFindingIds,
	escapeInlineText,
	openSeverity,
	rootCauseKey,
	severityRank,
	titleSignature,
	variantClusters,
	type FindingCluster,
} from "./finding-clusters.ts";
import type { Finding } from "./findings.ts";

let seq = 0;
function finding(partial: Partial<Finding>): Finding {
	seq += 1;
	return {
		id: `F-${seq}`,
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

describe("titleSignature", () => {
	test("masks volatile tokens and normalises case and whitespace", () => {
		expect(titleSignature("  Missing   Guard at Line 412 (sha 81afbfd7) ")).toBe(
			"missing guard at line # (sha #)",
		);
		expect(titleSignature("Timeout after 30s")).toBe(titleSignature("timeout after 60s"));
	});

	test("never masks pure a-f English words (they are not shas)", () => {
		expect(titleSignature("Cache effaced by the facade")).toBe("cache effaced by the facade");
		expect(titleSignature("deadbeef is not a sha here")).toBe("deadbeef is not a sha here");
		// ...while real hex ids carrying a digit still mask.
		expect(titleSignature("regression from f4c2d48e")).toBe("regression from #");
	});

	test("keeps wording: different words are different signatures", () => {
		expect(titleSignature("Missing guard")).not.toBe(titleSignature("Missing index"));
	});
});

describe("severityRank (F-13)", () => {
	test("pins the severity order the whole module derives from", () => {
		expect(severityRank("blocker")).toBeLessThan(severityRank("major"));
		expect(severityRank("major")).toBeLessThan(severityRank("minor"));
		expect(severityRank("minor")).toBeLessThan(severityRank("nit"));
	});
});

describe("compareFindingIds", () => {
	test("orders numerically, not lexicographically", () => {
		expect(compareFindingIds("F-2", "F-10")).toBeLessThan(0);
		expect(compareFindingIds("F-10", "F-2")).toBeGreaterThan(0);
		expect(compareFindingIds("F-3", "F-3")).toBe(0);
	});
});

describe("escapeInlineText", () => {
	test("neutralises markdown links, images, tags and quotes", () => {
		const out = escapeInlineText('[click](https://evil.example) ![x](y) <b>"q"</b>');
		expect(out).not.toContain("](");
		expect(out).not.toContain("<");
		expect(out).not.toContain('"');
		expect(out).not.toContain("`");
	});

	test("breaks @mentions with a zero-width space", () => {
		const out = escapeInlineText("ping @org/team now");
		expect(out).not.toContain("@org/team");
		expect(out).toContain("@\u200borg/team");
	});

	test("collapses control characters and whitespace", () => {
		expect(escapeInlineText("a\n\n  b\tc")).toBe("a b c");
	});
});

describe("rootCauseKey", () => {
	test("rule-raised findings key on the rule, not the location", () => {
		const a = finding({
			provenance: "opengrep:no-eval",
			location: { path: "src/a.ts" },
		});
		const b = finding({
			provenance: "opengrep:no-eval",
			location: { path: "src/deep/b.ts" },
		});
		expect(rootCauseKey(a)).toBe(rootCauseKey(b));
	});

	test("kind separates clusters even under one rule", () => {
		const a = finding({ provenance: "sca:GHSA-1", kind: "security" });
		const b = finding({ provenance: "sca:GHSA-1", kind: "correctness" });
		expect(rootCauseKey(a)).not.toBe(rootCauseKey(b));
	});

	test("rule groups and text groups carry different bases", () => {
		const clusters = clusterFindings([
			finding({ provenance: "opengrep:no-eval" }),
			finding({ title: "A model complaint" }),
		]);
		const rule = clusters.find((c) => c.basis === "rule");
		const text = clusters.find((c) => c.basis === "text");
		expect(rule?.key).toContain("opengrep:no-eval");
		expect(text?.key).toContain("a model complaint");
	});
});

describe("clusterFindings", () => {
	test("groups rule variants across files into one cluster", () => {
		const clusters = clusterFindings([
			finding({ provenance: "opengrep:no-eval", location: { path: "src/a.ts" } }),
			finding({
				provenance: "opengrep:no-eval",
				location: { path: "src/b.ts" },
				severity: "blocker",
			}),
			finding({ provenance: "opengrep:no-eval", location: { path: "src/c.ts" } }),
			finding({ title: "Something else entirely" }),
		]);
		expect(clusters).toHaveLength(2);
		const big = variantClusters(clusters);
		expect(big).toHaveLength(1);
		expect(big[0]?.members).toHaveLength(3);
		expect(big[0]?.paths).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
		// Representative is the most severe member.
		expect(big[0]?.representative.severity).toBe("blocker");
	});

	test("groups model findings whose titles differ only in volatile tokens", () => {
		const clusters = clusterFindings([
			finding({
				title: "Retry loop never gives up after 3 attempts",
				location: { path: "src/x.ts" },
			}),
			finding({
				title: "Retry loop never gives up after 9 attempts",
				location: { path: "src/y.ts" },
			}),
		]);
		expect(clusters).toHaveLength(1);
		expect(clusters[0]?.members).toHaveLength(2);
	});

	test("does not merge different kinds or different wording", () => {
		const clusters = clusterFindings([
			finding({ title: "Cache is never invalidated", kind: "correctness" }),
			finding({ title: "Cache is never invalidated", kind: "security" }),
			finding({ title: "Cache is invalidated twice", kind: "correctness" }),
		]);
		expect(clusters).toHaveLength(3);
	});

	test("is deterministic under input reordering", () => {
		const set = [
			finding({ provenance: "opengrep:r1", location: { path: "src/a.ts" } }),
			finding({ provenance: "opengrep:r1", location: { path: "src/b.ts" } }),
			finding({ title: "Solo" }),
		];
		const forward = clusterFindings(set).map((c) => c.key);
		const reversed = clusterFindings([...set].reverse()).map((c) => c.key);
		expect(forward).toEqual(reversed);
	});

	test("openCount follows scoring openness, not raw disposition text", () => {
		const clusters = clusterFindings([
			finding({ provenance: "opengrep:r1" }),
			finding({
				provenance: "opengrep:r1",
				disposition: { status: "addressed", round: 2 },
			}),
			finding({
				provenance: "opengrep:r1",
				// A waive without a reason does not resolve for scoring.
				disposition: { status: "waived" },
			}),
		]);
		expect(clusters[0]?.members).toHaveLength(3);
		expect(clusters[0]?.openCount).toBe(2);
		expect(clusters[0]?.openMembers).toHaveLength(2);
	});

	test("a cluster with only one open member is not a variant cluster", () => {
		const clusters = clusterFindings([
			finding({ provenance: "opengrep:r1" }),
			finding({
				provenance: "opengrep:r1",
				disposition: { status: "addressed", round: 2 },
			}),
		]);
		expect(variantClusters(clusters)).toEqual([]);
		expect(clusterSummaryLines(clusters)).toEqual([]);
	});
});

describe("clusterSummaryLines", () => {
	test("renders nothing when there are no variant clusters", () => {
		const clusters = clusterFindings([finding({ title: "One" }), finding({ title: "Two" })]);
		expect(clusterSummaryLines(clusters)).toEqual([]);
	});

	test("labels rule groups as same-rule groups, never root causes", () => {
		const clusters = clusterFindings([
			finding({ provenance: "opengrep:r1", location: { path: "src/a.ts" } }),
			finding({ provenance: "opengrep:r1", location: { path: "src/b.ts" } }),
			finding({ title: "Solo" }),
		]);
		const lines = clusterSummaryLines(clusters);
		expect(lines.some((line) => line.includes("3 outstanding"))).toBe(true);
		expect(lines.some((line) => line.includes("1 same-rule group(s)"))).toBe(true);
		expect(lines.some((line) => line.startsWith("- Same-rule group:"))).toBe(true);
		expect(lines.some((line) => line.includes("2 open variants"))).toBe(true);
	});

	test("counts and lists open members only", () => {
		const clusters = clusterFindings([
			finding({ id: "F-1", provenance: "opengrep:r1" }),
			finding({ id: "F-2", provenance: "opengrep:r1" }),
			finding({
				id: "F-3",
				provenance: "opengrep:r1",
				disposition: { status: "addressed", round: 2 },
			}),
		]);
		const lines = clusterSummaryLines(clusters);
		const variantLine = lines.find((line) => line.startsWith("- Same-rule group:"));
		expect(variantLine).toContain("2 open variants");
		expect(variantLine).toContain("F-1");
		expect(variantLine).not.toContain("F-3");
	});
});

describe("escapeInlineText autolinks (F-10)", () => {
	test("breaks bare URL autolinks while keeping the text readable", () => {
		const out = escapeInlineText("see https://evil.example/collect and www.evil.example");
		expect(out).not.toContain("https://");
		expect(out).toContain("https:\u200b//evil.example/collect");
		expect(out).not.toContain("www.evil");
		expect(out).toContain("www.\u200bevil.example");
	});
});

describe("variantClusters ordering and overflow (F-9)", () => {
	test("orders severity before size so a blocker cluster cannot be buried", () => {
		const clusters = clusterFindings([
			finding({ provenance: "opengrep:decoy", severity: "minor" }),
			finding({ provenance: "opengrep:decoy", severity: "minor" }),
			finding({ provenance: "opengrep:decoy", severity: "minor" }),
			finding({ provenance: "opengrep:decoy", severity: "minor" }),
			finding({ title: "The real blocker", severity: "blocker" }),
			finding({ title: "The real blocker", severity: "blocker" }),
		]);
		const variants = variantClusters(clusters);
		expect(variants[0]?.representative.severity).toBe("blocker");
	});

	test("renders every variant cluster by default — no cap to hide behind", () => {
		const many: Finding[] = [];
		for (let i = 0; i < 12; i += 1) {
			many.push(
				finding({ id: `F-${100 + i * 2}`, provenance: `opengrep:rule-${i}` }),
				finding({ id: `F-${101 + i * 2}`, provenance: `opengrep:rule-${i}` }),
			);
		}
		const lines = clusterSummaryLines(clusterFindings(many));
		const clusterLines = lines.filter((line) => line.startsWith("- Same-rule group:"));
		expect(clusterLines).toHaveLength(12);
		expect(lines.some((line) => line.includes("more cluster(s)"))).toBe(false);
	});

	test("an explicit cap accounts for omitted clusters compactly, never silently", () => {
		const many: Finding[] = [];
		for (let i = 0; i < 12; i += 1) {
			many.push(
				finding({ id: `F-${100 + i * 2}`, provenance: `opengrep:rule-${i}` }),
				finding({ id: `F-${101 + i * 2}`, provenance: `opengrep:rule-${i}` }),
			);
		}
		const lines = clusterSummaryLines(clusterFindings(many), 10);
		const fullLines = lines.filter((line) => line.startsWith("- Same-rule group:"));
		const compactLines = lines.filter((line) => line.startsWith("- Also:"));
		expect(fullLines).toHaveLength(10);
		expect(compactLines).toHaveLength(2);
		// Every cluster is accounted for: full or compact, by id.
		const text = lines.join("\n");
		for (let i = 0; i < 12; i += 1) {
			expect(text).toContain(`F-${100 + i * 2}`);
		}
	});

	test("orders clusters by OPEN severity, not by a closed member (F-12)", () => {
		const clusters = clusterFindings([
			// Cluster A: its blocker is addressed; only minors remain open.
			finding({
				provenance: "opengrep:rule-a",
				severity: "blocker",
				disposition: { status: "addressed", round: 2 },
			}),
			finding({ provenance: "opengrep:rule-a", severity: "minor" }),
			finding({ provenance: "opengrep:rule-a", severity: "minor" }),
			// Cluster B: two open majors.
			finding({ provenance: "opengrep:rule-b", severity: "major" }),
			finding({ provenance: "opengrep:rule-b", severity: "major" }),
		]);
		const variants = variantClusters(clusters);
		expect(openSeverity(variants[0] as FindingCluster)).toBe("major");
		expect(openSeverity(variants[1] as FindingCluster)).toBe("minor");
		const lines = clusterSummaryLines(clusters);
		expect(lines.some((line) => line.includes("most severe: minor"))).toBe(true);
	});

	test("bounds the summary length under a pathological round (F-15)", () => {
		const many: Finding[] = [];
		const letters = "ghijklmnopqrstuvwxyz";
		for (let i = 0; i < 60; i += 1) {
			// Distinct WORDS (digits would be masked into one signature).
			const word = `${letters[i % 20]}${letters[Math.floor(i / 20) % 20]}${letters[Math.floor(i / 400)]}`;
			const title = `Cluster ${word} ` + "x".repeat(300);
			many.push(
				finding({ id: `F-${200 + i * 2}`, title, provenance: "incumbent" }),
				finding({ id: `F-${201 + i * 2}`, title, provenance: "incumbent" }),
			);
		}
		const lines = clusterSummaryLines(clusterFindings(many));
		const text = lines.join("\n");
		expect(text.length).toBeLessThan(26_000);
		expect(text).toContain("Further variant clusters");
		// Every cluster's representative id is accounted for somewhere.
		for (let i = 0; i < 60; i += 1) {
			expect(text).toContain(`F-${200 + i * 2}`);
		}
	});
});

describe("escapeInlineText character references (F-16)", () => {
	test("escapes & first so smuggled character references stay inert", () => {
		expect(escapeInlineText("&#64;org/team")).toBe("&amp;_64;org/team");
		expect(escapeInlineText("Fish & Chips")).toBe("Fish &amp; Chips");
		expect(escapeInlineText("a&#58;//b")).not.toContain("&#58;");
	});
});

describe("escapeInlineText www after punctuation (F-18)", () => {
	test("de-links www. even when punctuation became an underscore before it", () => {
		const out = escapeInlineText('"www.evil.example"');
		expect(out).not.toContain("www.evil");
		expect(out).toContain("www.\u200bevil.example");
	});
});
