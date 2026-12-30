// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	clusterFindings,
	clusterSummaryLines,
	rootCauseKey,
	titleSignature,
	variantClusters,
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

	test("keeps wording: different words are different signatures", () => {
		expect(titleSignature("Missing guard")).not.toBe(titleSignature("Missing index"));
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
	});
});

describe("clusterSummaryLines", () => {
	test("renders nothing when there are no variant clusters", () => {
		const clusters = clusterFindings([finding({ title: "One" }), finding({ title: "Two" })]);
		expect(clusterSummaryLines(clusters, 2)).toEqual([]);
	});

	test("renders a headline and one line per variant cluster", () => {
		const clusters = clusterFindings([
			finding({ provenance: "opengrep:r1", location: { path: "src/a.ts" } }),
			finding({ provenance: "opengrep:r1", location: { path: "src/b.ts" } }),
			finding({ title: "Solo" }),
		]);
		const lines = clusterSummaryLines(clusters, 3);
		expect(lines.some((line) => line.includes("3 outstanding"))).toBe(true);
		expect(lines.some((line) => line.includes("2 root cause(s)"))).toBe(true);
		expect(lines.some((line) => line.includes("2 variants"))).toBe(true);
	});
});
