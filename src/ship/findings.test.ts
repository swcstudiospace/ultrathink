// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	computeDriverScore,
	createLedger,
	DEFAULT_FINDING_KIND,
	DEFAULT_FINDING_SEVERITY,
	FINDING_KINDS,
	FINDING_SEVERITIES,
	FINDINGS_LEDGER_MARKER,
	findingEvidenceEligible,
	findingMatchKey,
	findingTitle,
	INCUMBENT_PROVENANCE,
	isOpenForScoring,
	ledgerCommentBlock,
	normaliseKind,
	normaliseSeverity,
	parseLedgerFromComment,
	reconcileRound,
	RUBRIC_V2,
	RUBRIC_VERSION,
	serialiseLedger,
	type Finding,
	type FindingDisposition,
	type FindingLedger,
	type FindingDispositionStatus,
	type FindingLocation,
	type RawFinding,
	type StageRun,
	type TouchedRange,
} from "./findings.ts";

const RAN: StageRun[] = [
	{ stage: "incumbent", status: "ran" },
	{ stage: "sca", status: "ran" },
	{ stage: "opengrep", status: "ran" },
	{ stage: "ai-security", status: "ran" },
];

function raw(over: Partial<RawFinding>): RawFinding {
	return {
		body: "src/a.ts: the loop never terminates on an empty list",
		path: "src/a.ts",
		line: 12,
		severity: "major",
		kind: "correctness",
		provenance: INCUMBENT_PROVENANCE,
		...over,
	};
}

function finding(over: Partial<Finding>): Finding {
	return {
		id: "F-1",
		repo: "acme/app",
		pr: 7,
		headSha: "a".repeat(40),
		kind: "correctness",
		severity: "major",
		provenance: "incumbent",
		title: "t",
		body: "b",
		disposition: { status: "open" },
		roundRaised: 1,
		rubricVersion: RUBRIC_VERSION,
		...over,
	};
}

describe("computeDriverScore (rubric v2)", () => {
	test("no findings and every stage ran is a full 5/5", () => {
		const score = computeDriverScore([], RAN);
		expect(score.score).toBe(5);
		expect(score.stagesComplete).toBe(true);
		expect(score.caps).toEqual([]);
	});

	test("one open major deducts 1", () => {
		expect(computeDriverScore([finding({})], RAN).score).toBe(4);
	});

	test("one open minor deducts 0.5", () => {
		expect(computeDriverScore([finding({ severity: "minor" })], RAN).score).toBe(4.5);
	});

	test("nits are counted, never scored", () => {
		const score = computeDriverScore([finding({ severity: "nit" })], RAN);
		expect(score.score).toBe(5);
		expect(score.openNits).toBe(1);
	});

	test("an open blocker caps at 2 even alongside lesser findings", () => {
		const score = computeDriverScore(
			[finding({ severity: "blocker" }), finding({ id: "F-2", severity: "minor" })],
			RAN,
		);
		expect(score.score).toBe(2);
		expect(score.caps[0]).toContain("blocker");
	});

	test("the minor deduction is volume-capped at 2", () => {
		const minors = Array.from({ length: 7 }, (_, i) =>
			finding({ id: `F-${i + 1}`, severity: "minor" }),
		);
		const score = computeDriverScore(minors, RAN);
		expect(score.minorDeduction).toBe(2);
		expect(score.score).toBe(3);
	});

	test("a required stage that did not run caps at 4 and is disclosed", () => {
		const score = computeDriverScore(
			[],
			RAN.map((r) => (r.stage === "incumbent" ? { ...r, status: "skipped" as const } : r)),
		);
		expect(score.score).toBe(4);
		expect(score.missingStages).toEqual(["incumbent"]);
		expect(score.stagesComplete).toBe(false);
		expect(score.caps[0]).toContain("did not run");
	});

	test("a security stage that did not run caps at 4 under the v2 roster", () => {
		const score = computeDriverScore(
			[],
			RAN.map((r) => (r.stage === "opengrep" ? { ...r, status: "failed" as const } : r)),
		);
		expect(score.score).toBe(4);
		expect(score.missingStages).toEqual(["opengrep"]);
		expect(score.stagesComplete).toBe(false);
		expect(score.caps[0]).toContain("opengrep");
	});

	test("addressed findings do not count; disputed ones still do", () => {
		const addressed = computeDriverScore(
			[finding({ disposition: { status: "addressed", round: 2 } })],
			RAN,
		);
		expect(addressed.score).toBe(5);
		const disputed = computeDriverScore([finding({ disposition: { status: "disputed" } })], RAN);
		expect(disputed.score).toBe(4);
	});

	test("a waived finding resolves only with a reason", () => {
		const waived: FindingDispositionStatus = "waived";
		expect(waived).toBe("waived");
		expect(
			computeDriverScore([finding({ disposition: { status: "waived", by: "ove" } })], RAN).score,
		).toBe(4);
		expect(
			computeDriverScore(
				[finding({ disposition: { status: "waived", by: "ove", reason: "accepted risk" } })],
				RAN,
			).score,
		).toBe(5);
	});

	test("the score never drops below 0", () => {
		const majors = Array.from({ length: 9 }, (_, i) => finding({ id: `F-${i + 1}` }));
		expect(computeDriverScore(majors, RAN).score).toBe(0);
	});
});

describe("normalisation defaults (rubric v2)", () => {
	test("unusable severity falls back to major; unusable kind to correctness", () => {
		expect(DEFAULT_FINDING_SEVERITY).toBe("major");
		expect(DEFAULT_FINDING_KIND).toBe("correctness");
		expect(normaliseSeverity("blocker")).toBe("blocker");
		expect(normaliseSeverity("critical")).toBe(DEFAULT_FINDING_SEVERITY);
		expect(normaliseSeverity(undefined)).toBe(DEFAULT_FINDING_SEVERITY);
		expect(normaliseKind("security")).toBe("security");
		expect(normaliseKind("style")).toBe(DEFAULT_FINDING_KIND);
		expect(normaliseKind(42)).toBe(DEFAULT_FINDING_KIND);
	});

	test("every declared severity and kind normalises to itself", () => {
		for (const severity of FINDING_SEVERITIES) expect(normaliseSeverity(severity)).toBe(severity);
		for (const kind of FINDING_KINDS) expect(normaliseKind(kind)).toBe(kind);
	});

	test("the rubric constants are the published v1 values", () => {
		expect(RUBRIC_VERSION).toBe("v2");
		expect(RUBRIC_V2.version).toBe(RUBRIC_VERSION);
		expect(RUBRIC_V2.requiredStages).toEqual(["incumbent", "sca", "opengrep", "ai-security"]);
		expect(RUBRIC_V2.blockerCap).toBe(2);
		expect(RUBRIC_V2.majorDeduction).toBe(1);
		expect(RUBRIC_V2.minorDeduction).toBe(0.5);
		expect(RUBRIC_V2.minorDeductionCap).toBe(2);
		expect(RUBRIC_V2.missingStageCap).toBe(4);
		expect(createLedger("acme/app", 7).rubricVersion).toBe(RUBRIC_VERSION);
	});
});

describe("reconcileRound", () => {
	test("first round allocates sequential ids and opens the findings", () => {
		const ledger = createLedger("acme/app", 7);
		const { raised, addressed } = reconcileRound(ledger, [raw({}), raw({ body: "other" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		expect(raised.map((f) => f.id)).toEqual(["F-1", "F-2"]);
		expect(addressed).toEqual([]);
		expect(ledger.nextId).toBe(3);
		expect(raised[0]?.location).toEqual({ path: "src/a.ts", lineStart: 12, side: "RIGHT" });
	});

	test("a finding absent from the next round is addressed; a re-raised one keeps its id at its new line", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({}), raw({ body: "second issue", path: "src/b.ts" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		const second = reconcileRound(ledger, [raw({ line: 30 })], {
			round: 2,
			headSha: "b".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/b.ts"] },
			touchedRangesByHead: {
				["a".repeat(40)]: { "src/b.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }] },
			},
		});
		expect(second.raised.map((f) => f.id)).toEqual(["F-1"]);
		expect(second.raised[0]?.location?.lineStart).toBe(30);
		expect(second.addressed.map((f) => f.id)).toEqual(["F-2"]);
		expect(second.addressed[0]?.roundResolved).toBe(2);
		// ids are never reused: the next new finding is F-3, not the freed F-2.
		const third = reconcileRound(ledger, [raw({ body: "third issue" })], {
			round: 3,
			headSha: "c".repeat(40),
		});
		expect(third.raised.map((f) => f.id)).toEqual(["F-3"]);
	});

	test("a disputed finding is not auto-addressed by disappearance", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const f = ledger.findings[0] as Finding;
		f.disposition = { status: "disputed", round: 1 };
		const { addressed } = reconcileRound(ledger, [], { round: 2, headSha: "b".repeat(40) });
		expect(addressed).toEqual([]);
		expect(f.disposition.status).toBe("disputed");
	});

	// The cross-run latch (SPE-47514): a fresh driver run seeds its ledger
	// from the prior verdict comment and folds its first round at round 1.
	// With only `roundRaised < round` nothing could ever clear there, so the
	// driver score latched below 5/5 forever. A fold reviewing a DIFFERENT
	// head that no longer reproduces the finding is that evidence.
	test("a fold at a moved head addresses a stale finding at the same round only with touched-path evidence", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[
				raw({ severity: "minor" }),
				raw({ body: "second issue", path: "src/b.ts", severity: "minor" }),
			],
			{
				round: 1,
				headSha: "a".repeat(40),
			},
		);
		// Head moved but no evidence the diff touched the findings' files
		// (e.g. a trivial commit): nothing auto-addresses.
		const noEvidence = reconcileRound(ledger, [], { round: 1, headSha: "b".repeat(40) });
		expect(noEvidence.addressed).toEqual([]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBeLessThan(5);
		// F-9: a same-round cross-run fold never clears even minor
		// findings on touched evidence alone (cosmetic touch + miss).
		const fold = reconcileRound(ledger, [], {
			round: 1,
			headSha: "b".repeat(40),
			touchedPaths: ["src/a.ts", "src/b.ts"],
		});
		expect(fold.addressed).toEqual([]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBeLessThan(5);
		// A later round at the moved head with touched evidence clears.
		const later = reconcileRound(ledger, [], {
			round: 2,
			headSha: "b".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts", "src/b.ts"] },
			touchedRangesByHead: {
				["a".repeat(40)]: {
					"src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }],
					"src/b.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }],
				},
			},
		});
		expect(later.addressed.map((f) => f.id)).toEqual(["F-1", "F-2"]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBe(5);
	});

	test("a later-round fold with no evidence channel clears under the legacy rule; supplied-empty evidence fails closed (F-17)", () => {
		const mk = () => {
			const l = createLedger("acme/app", 7);
			reconcileRound(l, [raw({})], { round: 1, headSha: "a".repeat(40) });
			return l;
		};
		// Same round, moved head, no evidence supplied: not addressed.
		expect(reconcileRound(mk(), [], { round: 1, headSha: "b".repeat(40) }).addressed).toEqual([]);
		// F-13: absent opt-in is fail-closed; explicit opt-in requires a
		// later round AND a moved head (same head never clears).
		expect(reconcileRound(mk(), [], { round: 2, headSha: "b".repeat(40) }).addressed).toEqual([]);
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "b".repeat(40),
				allowLegacyLaterRoundWithoutEvidence: true,
			}).addressed.map((f) => f.id),
		).toEqual(["F-1"]);
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "a".repeat(40),
				allowLegacyLaterRoundWithoutEvidence: true,
			}).addressed,
		).toEqual([]);
		// Explicit opt-out restores fail-closed for no-evidence callers.
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "b".repeat(40),
				allowLegacyLaterRoundWithoutEvidence: false,
			}).addressed,
		).toEqual([]);
		// Evidence supplied but empty (the shipped driver): fail closed.
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: {},
				touchedRangesByHead: {},
			}).addressed,
		).toEqual([]);
	});

	test("ranges cannot substitute for a missing per-head path entry; a missing per-head ranges entry falls back to path evidence (F-8/F-9/F-10)", () => {
		const mk = () => {
			const l = createLedger("acme/app", 7);
			reconcileRound(l, [raw({ severity: "major" })], { round: 1, headSha: "a".repeat(40) });
			return l;
		};
		// Union ranges overlap the flagged line, but per-head paths carry only
		// ANOTHER head: no cross-head leak, nothing clears.
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["b".repeat(40)]: ["src/a.ts"] },
				touchedRanges: { "src/a.ts": [{ lineStart: 12, lineEnd: 12 }] },
			}).addressed,
		).toEqual([]);
		// Own-head touched path + supplied-but-empty ranges entry: fail closed.
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: { ["a".repeat(40)]: {} },
			}).addressed,
		).toEqual([]);
		// F-11: a present-but-unhelpful ranges channel (empty entry set by
		// the driver on patch-fetch failure) fails closed; no overlap from
		// a '+' (RIGHT, current-head) range also fails closed (F-8), while
		// a '-' (LEFT, raised-head) overlap clears.
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: { ["a".repeat(40)]: {} },
			}).addressed,
		).toEqual([]);
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: {
					["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "RIGHT" }] },
				},
			}).addressed,
		).toEqual([]);
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: {
					["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }] },
				},
			}).addressed.map((f) => f.id),
		).toEqual(["F-1"]);
		// F-8: own-head path but NO ranges entry for that head (ranges for
		// another head only): fail closed, matching findingEvidenceEligible.
		expect(
			reconcileRound(mk(), [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: {
					["c".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }] },
				},
			}).addressed,
		).toEqual([]);
	});

	// F-13: a verification-style re-fold (same raws/evidence at round 2)
	// addresses the seeded candidate, but a divergent raw (identity
	// includes opening text) was re-raised as a NEW open finding in round
	// 1 and stays open through the re-fold, so the score stays capped.
	test("re-fold addresses seeded candidate while a divergent raw's new finding stays open (F-13)", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ body: "src/a.ts: original wording" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		const evidence = {
			headSha: "b".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			touchedRangesByHead: {
				["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" as const }] },
			},
		};
		const divergent = raw({ body: "src/a.ts: reworded wording" });
		const r1 = reconcileRound(ledger, [divergent], { round: 1, ...evidence });
		expect(r1.raised.map((f) => f.id)).toEqual(["F-2"]);
		expect(r1.addressed).toEqual([]);
		const r2 = reconcileRound(ledger, [divergent], { round: 2, ...evidence });
		expect(r2.addressed.map((f) => f.id)).toEqual(["F-1"]);
		expect(ledger.findings.map((f) => [f.id, f.disposition.status])).toEqual([
			["F-1", "addressed"],
			["F-2", "open"],
		]);
		const score = computeDriverScore(ledger.findings, RAN);
		expect(score.openMajors).toBe(1);
		expect(score.score).toBe(4);
	});

	// F-8: a whitespace-padded ledger path matches the exact per-head
	// touched path (Set.has returns false, not nullish, on a miss).
	// F-10: a path-only located finding clears on any comparable hunk
	// in its file under a ranges channel.
	test("trimmed per-head path fallback and path-only ranges overlap (F-8/F-10)", () => {
		const padded = createLedger("acme/app", 7);
		reconcileRound(
			padded,
			[
				{
					body: "padded path defect",
					path: " src/a.ts ",
					line: 12,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: "a".repeat(40) },
		);
		expect(
			reconcileRound(padded, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: {
					["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }] },
				},
			}).addressed.map((f) => f.id),
		).toEqual(["F-1"]);
		const pathOnly = createLedger("acme/app", 7);
		reconcileRound(
			pathOnly,
			[
				{
					body: "path only defect",
					path: "src/a.ts",
					severity: "minor",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: "a".repeat(40) },
		);
		// F-9: path-only never auto-addresses on any comparable hunk.
		expect(
			reconcileRound(pathOnly, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: {
					["a".repeat(40)]: { "src/a.ts": [{ lineStart: 3, lineEnd: 3, side: "LEFT" }] },
				},
			}).addressed.map((f) => f.id),
		).toEqual([]);
	});

	// F-9: an insertion anchor alone never clears a high-stakes finding
	// in a real later round (cosmetic pad / ineffective guard before the
	// flagged line); an actual '-' overlap does. Anchors still count for
	// minor/nit non-security findings in a real later round, but never
	// through the synthetic refold (excludeInsertionAnchors).
	test("insertion anchors never clear high-stakes findings (F-9)", () => {
		const anchorOnly: readonly TouchedRange[] = [
			{ lineStart: 12, lineEnd: 12, side: "LEFT", anchor: true },
		];
		const mk = (over: Partial<RawFinding>) => {
			const l = createLedger("acme/app", 7);
			reconcileRound(l, [raw(over)], { round: 1, headSha: "a".repeat(40) });
			return l;
		};
		const fold = (
			l: FindingLedger,
			ranges: readonly TouchedRange[],
			extra: { excludeInsertionAnchors?: boolean } = {},
		) =>
			reconcileRound(l, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: { ["a".repeat(40)]: { "src/a.ts": ranges } },
				...extra,
			});
		for (const over of [
			{ severity: "blocker" as const },
			{ severity: "major" as const },
			{ severity: "minor" as const, kind: "security" as const },
		]) {
			const l = mk(over);
			expect(fold(l, anchorOnly).addressed).toEqual([]);
			expect(l.findings[0]?.disposition.status).toBe("open");
			expect(
				fold(l, [{ lineStart: 12, lineEnd: 12, side: "LEFT" }]).addressed.map((f) => f.id),
			).toEqual(["F-1"]);
		}
		for (const over of [{ severity: "minor" as const }, { severity: "nit" as const }]) {
			const l = mk(over);
			// F-20: anchors never count for any finding in any round.
			expect(fold(l, anchorOnly).addressed).toEqual([]);
			const l2 = mk(over);
			expect(fold(l2, anchorOnly, { excludeInsertionAnchors: true }).addressed).toEqual([]);
		}
	});

	// F-10: a LEFT (base-side) finding with a line never auto-addresses -
	// its line is in base coordinates, incomparable to raised-head '-'
	// ranges - even when a '-' range numerically overlaps it. Manual
	// waived/false-positive disposition is the only resolution. A
	// path-only LEFT finding (no base line) follows the path-only rule.
	test("LEFT findings with a line require manual disposition (F-10)", () => {
		const rangesByHead = {
			["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" as const }] },
		};
		const leftLined = finding({
			location: { path: "src/a.ts", lineStart: 12, side: "LEFT" },
		});
		expect(
			findingEvidenceEligible(leftLined, { ["a".repeat(40)]: ["src/a.ts"] }, rangesByHead),
		).toBe(false);
		const ledger = createLedger("acme/app", 7);
		ledger.findings.push(leftLined);
		ledger.nextId = 2;
		const out = reconcileRound(ledger, [], {
			round: 2,
			headSha: "b".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			touchedRangesByHead: rangesByHead,
		});
		expect(out.addressed).toEqual([]);
		expect(leftLined.disposition.status).toBe("open");
		// F-10: LEFT lined also fails closed with NO ranges channel
		// (touched-path alone, and even the legacy opt-in).
		const leftNoRanges = createLedger("acme/app", 7);
		const leftLined2 = finding({
			severity: "minor",
			location: { path: "src/a.ts", lineStart: 12, side: "LEFT" },
		});
		leftNoRanges.findings.push(leftLined2);
		leftNoRanges.nextId = 2;
		expect(
			reconcileRound(leftNoRanges, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			}).addressed,
		).toEqual([]);
		const leftLegacy = createLedger("acme/app", 7);
		const leftLined3 = finding({
			severity: "minor",
			location: { path: "src/a.ts", lineStart: 12, side: "LEFT" },
		});
		leftLegacy.findings.push(leftLined3);
		leftLegacy.nextId = 2;
		expect(
			reconcileRound(leftLegacy, [], {
				round: 2,
				headSha: "b".repeat(40),
				allowLegacyLaterRoundWithoutEvidence: true,
			}).addressed,
		).toEqual([]);
		expect(leftLined2.disposition.status).toBe("open");
		expect(leftLined3.disposition.status).toBe("open");
		// Path-only LEFT (minor): no base line to map, clears on any
		// comparable hunk in a real later round; the refold filter (F-9)
		// fails closed for path-only findings.
		const leftPathOnly = finding({
			severity: "minor",
			location: { path: "src/a.ts", side: "LEFT" },
		});
		expect(
			findingEvidenceEligible(leftPathOnly, { ["a".repeat(40)]: ["src/a.ts"] }, rangesByHead),
		).toBe(false);
		const ledger2 = createLedger("acme/app", 7);
		ledger2.findings.push(leftPathOnly);
		ledger2.nextId = 2;
		// F-9: path-only LEFT also never auto-addresses.
		expect(
			reconcileRound(ledger2, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: rangesByHead,
			}).addressed.map((f) => f.id),
		).toEqual([]);
	});

	// F-8: findingEvidenceEligible requires the finding's path in its own
	// head's touched paths (and a moved head when supplied); ranges alone
	// do not make a candidate. F-9: union ranges never supply per-head
	// evidence alongside a per-head touched-path channel.
	// F-21: the refold gate is a severity BAN - blocker/major/security
	// NEVER clear synthetically, however strong the '-' overlap; only
	// minor/nit non-security candidates clear on moved-head own-path
	// overlapping '-' evidence. Cosmetic/no-evidence, same-head and
	// same-round folds make nothing a candidate at any severity.
	test("evidence eligibility requires own-head touched path; union ranges cannot leak (F-8/F-9)", () => {
		const f = finding({
			severity: "major",
			location: { path: "src/a.ts", lineStart: 12, side: "RIGHT" },
		});
		const ranges = {
			["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" as const }] },
		};
		expect(findingEvidenceEligible(f, { ["a".repeat(40)]: ["src/other.ts"] }, ranges)).toBe(false);
		expect(findingEvidenceEligible(f, {}, ranges)).toBe(false);
		expect(
			findingEvidenceEligible(f, { ["a".repeat(40)]: ["src/a.ts"] }, ranges, "a".repeat(40)),
		).toBe(false);
		// Rubric: blocker/major/security NEVER clear through the
		// synthetic refold; only a real later round clears them.
		expect(findingEvidenceEligible(f, { ["a".repeat(40)]: ["src/a.ts"] }, ranges)).toBe(false);
		expect(findingEvidenceEligible(f, { ["a".repeat(40)]: ["src/a.ts"] }, ranges, "b".repeat(40), 2)).toBe(false);
		// A cosmetic head move (own-head ranges present, no overlapping
		// hunk) makes nothing a candidate, at any severity.
		expect(
			findingEvidenceEligible(
				f,
				{ ["a".repeat(40)]: ["src/a.ts"] },
				{
					["a".repeat(40)]: {
						"src/a.ts": [{ lineStart: 99, lineEnd: 99, side: "LEFT" as const }],
					},
				},
			),
		).toBe(false);
		// A same-head refold clears nothing: raised head == fold head.
		expect(
			findingEvidenceEligible(f, { ["a".repeat(40)]: ["src/a.ts"] }, ranges, "a".repeat(40), 2),
		).toBe(false);
		// laterRound binds every severity: a fold at the finding's own
		// round is never eligible, even with full evidence.
		expect(
			findingEvidenceEligible(f, { ["a".repeat(40)]: ["src/a.ts"] }, ranges, "b".repeat(40), 1),
		).toBe(false);
		// Non-security minors keep the same evidence gate.
		const minorF = finding({
			severity: "minor",
			location: { path: "src/a.ts", lineStart: 12, side: "RIGHT" },
		});
		expect(findingEvidenceEligible(minorF, { ["a".repeat(40)]: ["src/a.ts"] }, ranges)).toBe(true);
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		expect(
			reconcileRound(ledger, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRanges: { "src/a.ts": [{ lineStart: 12, lineEnd: 12 }] },
			}).addressed,
		).toEqual([]);
		// F-17: ranges evidence never substitutes for a missing per-head
		// touched-path entry - a ranges-only caller clears nothing.
		const ledger2 = createLedger("acme/app", 7);
		reconcileRound(ledger2, [raw({})], { round: 1, headSha: "a".repeat(40) });
		expect(
			reconcileRound(ledger2, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedRanges: { "src/a.ts": [{ lineStart: 12, lineEnd: 12 }] },
			}).addressed.map((x) => x.id),
		).toEqual([]);
		// F-17: union ranges never supply evidence alongside any supplied
		// path channel, so union paths + union ranges clears nothing.
		const ledger3 = createLedger("acme/app", 7);
		reconcileRound(ledger3, [raw({})], { round: 1, headSha: "a".repeat(40) });
		expect(
			reconcileRound(ledger3, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPaths: ["src/a.ts"],
				touchedRanges: { "src/a.ts": [{ lineStart: 12, lineEnd: 12 }] },
			}).addressed.map((x) => x.id),
		).toEqual([]);
		// Anchors never count for any finding in any round (rubric),
		// in a real later round or the synthetic refold.
		const ledger4 = createLedger("acme/app", 7);
		reconcileRound(ledger4, [raw({})], { round: 1, headSha: "a".repeat(40) });
		expect(
			reconcileRound(ledger4, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPaths: ["src/a.ts"],
				touchedRanges: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT", anchor: true }] },
			}).addressed.map((x) => x.id),
		).toEqual([]);
		const ledger5 = createLedger("acme/app", 7);
		reconcileRound(ledger5, [raw({})], { round: 1, headSha: "a".repeat(40) });
		expect(
			reconcileRound(ledger5, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPaths: ["src/a.ts"],
				touchedRanges: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT", anchor: true }] },
				excludeInsertionAnchors: true,
			}).addressed,
		).toEqual([]);
		// Same-round folds never clear, even on strong overlap evidence.
		const ledger6 = createLedger("acme/app", 7);
		reconcileRound(ledger6, [raw({})], { round: 3, headSha: "a".repeat(40) });
		expect(
			reconcileRound(ledger6, [], {
				round: 1,
				headSha: "b".repeat(40),
				touchedPaths: ["src/a.ts"],
				touchedRanges: { "src/a.ts": [{ lineStart: 12, lineEnd: 12 }] },
			}).addressed.map((x) => x.id),
		).toEqual([]);
	});

	// SPE-47514 arbitration: unlocated findings have no file/hunk evidence
	// to fold on, so the candidate filter mirrors reconcileRound's
	// unlocated rule - minor/nit non-security only, strictly later on a
	// verifiably moved head; unlocated blocker/major/security never.
	test("unlocated refold eligibility follows the laterRound+headMoved rule by severity (arbitration)", () => {
		const ranges = {
			["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" as const }] },
		};
		const touched = { ["a".repeat(40)]: ["src/a.ts"] };
		const unlocatedSecurity = finding({ severity: "major", kind: "security", location: undefined });
		expect(findingEvidenceEligible(unlocatedSecurity, touched, ranges, "b".repeat(40), 2)).toBe(
			false,
		);
		const unlocatedBlocker = finding({ severity: "blocker", location: undefined });
		expect(findingEvidenceEligible(unlocatedBlocker, touched, ranges, "b".repeat(40), 2)).toBe(
			false,
		);
		const unlocatedMinor = finding({ severity: "minor", location: undefined });
		// F-21: later round + moved head alone is never evidence - fail closed.
		expect(findingEvidenceEligible(unlocatedMinor, touched, ranges, "b".repeat(40), 2)).toBe(false);
		// Same head: not a candidate.
		expect(findingEvidenceEligible(unlocatedMinor, touched, ranges, "a".repeat(40), 2)).toBe(false);
		// Same round: not a candidate.
		expect(findingEvidenceEligible(unlocatedMinor, touched, ranges, "b".repeat(40), 1)).toBe(false);
		// No fold-head/round supplied: fail closed.
		expect(findingEvidenceEligible(unlocatedMinor, touched, ranges)).toBe(false);
	});

	test("per-head touched evidence cannot clear a finding raised on another head (F-2)", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ severity: "minor" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		const wrongHead = reconcileRound(ledger, [], {
			round: 1,
			headSha: "c".repeat(40),
			touchedPathsByHead: { ["b".repeat(40)]: ["src/a.ts"] },
		});
		expect(wrongHead.addressed).toEqual([]);
		// F-9: right-head evidence at the same round does not clear a
		// minor either; a later round with that evidence does.
		const rightHead = reconcileRound(ledger, [], {
			round: 1,
			headSha: "c".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
		});
		expect(rightHead.addressed).toEqual([]);
		const laterRound = reconcileRound(ledger, [], {
			round: 2,
			headSha: "c".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			touchedRangesByHead: {
				["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }] },
			},
		});
		expect(laterRound.addressed.map((f) => f.id)).toEqual(["F-1"]);
	});

	test("a stale blocker clears only on head change, and an open blocker still caps", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ severity: "blocker" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		// Same head, same round: the blocker is NOT auto-cleared - blocking
		// handling is not weakened by the latch fix.
		const sameHead = reconcileRound(ledger, [], { round: 1, headSha: "a".repeat(40) });
		expect(sameHead.addressed).toEqual([]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBe(RUBRIC_V2.blockerCap);
		// The head moves via a trivial commit elsewhere: still NOT cleared.
		const trivial = reconcileRound(ledger, [], {
			round: 1,
			headSha: "b".repeat(40),
			touchedPaths: ["README.md"],
		});
		expect(trivial.addressed).toEqual([]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBe(RUBRIC_V2.blockerCap);
		// F-8 gate: even with per-head touched evidence on a moved head, a
		// same-round fold never clears a blocker - a cosmetic touch plus a
		// reviewer miss in a fresh run must not launder it to 5/5.
		const movedHead = reconcileRound(ledger, [], {
			round: 1,
			headSha: "b".repeat(40),
			touchedPaths: ["src/a.ts"],
		});
		expect(movedHead.addressed).toEqual([]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBe(RUBRIC_V2.blockerCap);
		// A later round on the touched, moved head may clear it.
		const later = reconcileRound(ledger, [], {
			round: 2,
			headSha: "b".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			touchedRangesByHead: {
				["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }] },
			},
		});
		// Head already moved to b... above without addressing; the finding's
		// headSha is still a... (same-head fold clears nothing), so the
		// later-round fold at b... with touched + ranges evidence clears it.
		expect(later.addressed.map((f) => f.id)).toEqual(["F-1"]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBe(5);
	});

	test("a later-round cosmetic commit that did not touch the file does not clear a major (F-1)", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const cosmetic = reconcileRound(ledger, [], {
			round: 2,
			headSha: "b".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["README.md"] },
		});
		expect(cosmetic.addressed).toEqual([]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBe(4);
		const fixed = reconcileRound(ledger, [], {
			round: 2,
			headSha: "b".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			touchedRangesByHead: {
				["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }] },
			},
		});
		expect(fixed.addressed.map((f) => f.id)).toEqual(["F-1"]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBe(5);
	});

	test("a seeded finding with no recorded headSha is not auto-addressed at the same round (F-1)", () => {
		const ledger = createLedger("acme/app", 7);
		const legacy = finding({ headSha: undefined as unknown as string });
		ledger.findings.push(legacy);
		ledger.nextId = 2;
		const fold = reconcileRound(ledger, [], { round: 1, headSha: "b".repeat(40) });
		expect(fold.addressed).toEqual([]);
		expect(legacy.disposition.status).toBe("open");
	});

	test("a fold over the SAME head at the same round clears nothing (anti-gaming)", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({}), raw({ body: "other", path: "src/z.ts" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		const fold = reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		// "other" was not reproduced, but the head never moved: no evidence
		// it is fixed, so it stays open and keeps counting.
		expect(fold.addressed).toEqual([]);
		expect(fold.raised.map((f) => f.id)).toEqual(["F-1"]);
		const open = ledger.findings.filter((f) => f.disposition.status === "open");
		expect(open.map((f) => f.id)).toEqual(["F-1", "F-2"]);
	});

	// F-8: with evidence supplied (the shipped driver), a fold at the SAME
	// head clears nothing at any round; the no-evidence legacy rule for a
	// local fixer flow is covered by the F-17 test above.
	test("a later round at the same head clears nothing when evidence is supplied (F-8/F-15)", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const fold = reconcileRound(ledger, [], {
			round: 2,
			headSha: "a".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
		});
		expect(fold.addressed).toEqual([]);
		const moved = reconcileRound(ledger, [], {
			round: 2,
			headSha: "b".repeat(40),
			touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			touchedRangesByHead: {
				["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }] },
			},
		});
		expect(moved.addressed.map((f) => f.id)).toEqual(["F-1"]);
		const unlocated = createLedger("acme/app", 7);
		reconcileRound(unlocated, [raw({ path: undefined, severity: "minor" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		expect(
			reconcileRound(unlocated, [], {
				round: 2,
				headSha: "a".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			}).addressed,
		).toEqual([]);
		// F-21: evidence-supplied fold never addresses an unlocated finding.
		expect(
			reconcileRound(unlocated, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			}).addressed.map((f) => f.id),
		).toEqual([]);
	});

	test("same-round located findings never clear on touch alone, any severity (F-9)", () => {
		for (const over of [
			{ severity: "major" as const },
			{ severity: "minor" as const },
			{ severity: "nit" as const },
			{ severity: "minor" as const, kind: "security" as const },
		]) {
			const ledger = createLedger("acme/app", 7);
			reconcileRound(ledger, [raw(over)], { round: 1, headSha: "a".repeat(40) });
			const sameRound = reconcileRound(ledger, [], {
				round: 1,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
			});
			expect(sameRound.addressed).toEqual([]);
			// F-17: no ranges channel at all - touched-path evidence
			// suffices only for minor/nit non-security; high-stakes
			// (major / security-kind) require a supplied ranges channel
			// with overlapping '-' hunk, so they clear nothing here.
			const hs = over.severity === "major" || over.kind === "security";
			expect(
				reconcileRound(ledger, [], {
					round: 2,
					headSha: "b".repeat(40),
					touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				}).addressed.map((f) => f.id),
			).toEqual(hs ? [] : ["F-1"]);
			const later = reconcileRound(ledger, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: ["src/a.ts"] },
				touchedRangesByHead: {
					["a".repeat(40)]: { "src/a.ts": [{ lineStart: 12, lineEnd: 12, side: "LEFT" }] },
				},
			});
			expect(later.addressed).toEqual([]);
		}
	});

	test("unlocated major/security findings never auto-address (F-8)", () => {
		for (const over of [
			{ severity: "major" as const, path: undefined },
			{ severity: "minor" as const, kind: "security" as const, path: undefined },
		]) {
			const ledger = createLedger("acme/app", 7);
			reconcileRound(ledger, [raw(over)], { round: 1, headSha: "a".repeat(40) });
			expect(reconcileRound(ledger, [], { round: 2, headSha: "b".repeat(40) }).addressed).toEqual(
				[],
			);
		}
	});

	test("empty-string touched evidence never auto-addresses an unlocated blocker (F-8)", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ path: undefined, severity: "blocker" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		const f = ledger.findings[0] as Finding;
		f.location = { path: "" }; // seeded ledger conflating unlocated with ""
		expect(
			reconcileRound(ledger, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPaths: [""],
			}).addressed,
		).toEqual([]);
		expect(
			reconcileRound(ledger, [], {
				round: 2,
				headSha: "b".repeat(40),
				touchedPathsByHead: { ["a".repeat(40)]: [""] },
			}).addressed,
		).toEqual([]);
		expect(f.disposition.status).toBe("open");
	});

	test("a finding re-raised at the moved head keeps its id and follows the head", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const fold = reconcileRound(ledger, [raw({ line: 42 })], { round: 1, headSha: "b".repeat(40) });
		expect(fold.addressed).toEqual([]);
		expect(fold.raised.map((f) => f.id)).toEqual(["F-1"]);
		expect(ledger.findings[0]?.headSha).toBe("b".repeat(40));
	});

	test("a disputed finding is exempt from the cross-run head-change address too", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const f = ledger.findings[0] as Finding;
		f.disposition = { status: "disputed", round: 1 };
		const fold = reconcileRound(ledger, [], { round: 1, headSha: "b".repeat(40) });
		expect(fold.addressed).toEqual([]);
		expect(f.disposition.status).toBe("disputed");
		// It still counts against the score while disputed.
		expect(computeDriverScore(ledger.findings, RAN).score).toBeLessThan(5);
	});

	test("the same finding raised twice in one round yields one record", () => {
		const ledger = createLedger("acme/app", 7);
		const { raised } = reconcileRound(ledger, [raw({}), raw({})], {
			round: 1,
			headSha: "a".repeat(40),
		});
		expect(raised).toHaveLength(1);
		expect(ledger.findings).toHaveLength(1);
	});

	test("the match key ignores the line number but not the path or kind", () => {
		const a = findingMatchKey({ path: "x.ts", kind: "correctness", body: "same text" });
		const b = findingMatchKey({ path: "x.ts", kind: "correctness", body: "same   text" });
		expect(a).toBe(b);
		expect(findingMatchKey({ path: "y.ts", kind: "correctness", body: "same text" })).not.toBe(a);
		expect(findingMatchKey({ path: "x.ts", kind: "security", body: "same text" })).not.toBe(a);
	});
});

describe("ledger serialisation", () => {
	test("the ledger round-trips through the verdict comment block, hostile text included", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ body: "breaks --> out of the comment\nsecond line" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		const body = `## verdict\n\n${ledgerCommentBlock(ledger)}`;
		const parsed = parseLedgerFromComment(body);
		expect(parsed?.findings).toHaveLength(1);
		expect(parsed?.findings[0]?.body).toContain("-->");
		expect(parsed?.nextId).toBe(2);
	});

	test("unusable blocks parse to undefined, never a partial ledger", () => {
		expect(parseLedgerFromComment("no block here")).toBeUndefined();
		expect(
			parseLedgerFromComment(`<!-- ${FINDINGS_LEDGER_MARKER}:v1 !!!not-base64-json!!! -->`),
		).toBeUndefined();
		const wrongShape = Buffer.from(JSON.stringify({ repo: 3 }), "utf8").toString("base64");
		expect(
			parseLedgerFromComment(`<!-- ${FINDINGS_LEDGER_MARKER}:v1 ${wrongShape} -->`),
		).toBeUndefined();
	});

	test("serialiseLedger is the base64 JSON the block carries", () => {
		const ledger = createLedger("acme/app", 7);
		const decoded: unknown = JSON.parse(
			Buffer.from(serialiseLedger(ledger), "base64").toString("utf8"),
		);
		expect(decoded).toEqual(JSON.parse(JSON.stringify(ledger)));
		expect(ledgerCommentBlock(ledger)).toContain(FINDINGS_LEDGER_MARKER);
	});
});

describe("findingTitle / isOpenForScoring", () => {
	test("the title is the first non-empty line", () => {
		expect(findingTitle("\n\n  hello world  \nmore")).toBe("hello world");
		expect(findingTitle("")).toBe("untitled finding");
	});

	test("addressed is closed; open and disputed are open", () => {
		const addressed: FindingDisposition = { status: "addressed", round: 2 };
		const disputed: FindingDisposition = { status: "disputed" };
		expect(isOpenForScoring(finding({}))).toBe(true);
		expect(isOpenForScoring(finding({ disposition: addressed }))).toBe(false);
		expect(isOpenForScoring(finding({ disposition: disputed }))).toBe(true);
	});

	test("a finding's location is a path with an optional line range", () => {
		const location: FindingLocation = { path: "src/a.ts", lineStart: 3, lineEnd: 9, side: "RIGHT" };
		const located = finding({ location });
		expect(located.location).toEqual(location);
	});
});
