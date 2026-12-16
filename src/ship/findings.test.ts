// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { changedRangesFromDiff, type ChangedRanges } from "./finding-evidence.ts";
import {
	computeDriverScore,
	createLedger,
	DEFAULT_FINDING_KIND,
	DEFAULT_FINDING_SEVERITY,
	FINDING_KINDS,
	FINDING_SEVERITIES,
	FINDINGS_LEDGER_MARKER,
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
	type FindingDispositionStatus,
	type FindingLocation,
	type RawFinding,
	type StageRun,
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

/** Raised-head ranges as `git diff -U0` would report them for one file. */
function changed(path: string, start: number, end: number): ChangedRanges {
	return new Map([[path, [[start, end] as const]]]);
}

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

	test("a re-raised finding keeps its id at its new line; one the fix changed and the review dropped is addressed", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[
				raw({ severity: "minor" }),
				raw({ body: "second issue", path: "src/b.ts", severity: "minor" }),
			],
			{ round: 1, headSha: "a".repeat(40) },
		);
		const second = reconcileRound(ledger, [raw({ line: 30, severity: "minor" })], {
			round: 2,
			headSha: "b".repeat(40),
			changedSince: () => changed("src/b.ts", 12, 12),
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

	test("a finding the reviewer merely stopped mentioning stays open: no evidence, no clear", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ severity: "minor" })], { round: 1, headSha: "a".repeat(40) });
		for (const changedSince of [undefined, () => changed("src/other.ts", 1, 99)]) {
			const { addressed } = reconcileRound(ledger, [], {
				round: 1,
				headSha: "b".repeat(40),
				...(changedSince ? { changedSince } : {}),
			});
			expect(addressed).toEqual([]);
		}
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});

	test("a repeat review of the same head is not a fresh review", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ severity: "minor" })], { round: 1, headSha: "a".repeat(40) });
		const { addressed } = reconcileRound(ledger, [], {
			round: 2,
			headSha: "a".repeat(40),
			changedSince: () => changed("src/a.ts", 12, 12),
		});
		expect(addressed).toEqual([]);
	});

	test("blockers and security findings need two distinct clean heads; a re-raise resets the count", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ severity: "blocker" })], { round: 1, headSha: "a".repeat(40) });
		const evidence = { changedSince: () => changed("src/a.ts", 12, 12) };
		const first = reconcileRound(ledger, [], { round: 1, headSha: "b".repeat(40), ...evidence });
		expect(first.addressed).toEqual([]);
		// The same head again adds nothing.
		reconcileRound(ledger, [], { round: 2, headSha: "b".repeat(40), ...evidence });
		expect(ledger.findings[0]?.cleanHeads).toEqual(["b".repeat(40)]);
		// Evidence + two clean heads alone never clear a blocker (F-17).
		expect(ledger.findings[0]?.disposition.status).toBe("open");
		// A re-raise (the reviewer sees it again) restarts the count.
		reconcileRound(ledger, [raw({ severity: "blocker" })], { round: 1, headSha: "c".repeat(40) });
		expect(ledger.findings[0]?.cleanHeads).toBeUndefined();
		reconcileRound(ledger, [], { round: 1, headSha: "d".repeat(40), ...evidence });
		const unconfirmed = reconcileRound(ledger, [], { round: 1, headSha: "e".repeat(40), ...evidence });
		expect(unconfirmed.addressed).toEqual([]);
		expect(ledger.findings[0]?.disposition.status).toBe("open");
		const done = reconcileRound(ledger, [], {
			round: 1,
			headSha: "f".repeat(40),
			...evidence,
			confirmedAddressed: new Set(["F-1"]),
		});
		expect(done.addressed.map((f) => f.id)).toEqual(["F-1"]);
	});

	test("iterated trivial heads never clear a security finding without confirmation", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ severity: "major", kind: "security" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		const evidence = { changedSince: () => changed("src/a.ts", 12, 12) };
		for (const head of ["b", "c", "d", "e"]) {
			const { addressed } = reconcileRound(ledger, [], {
				round: 1,
				headSha: head.repeat(40),
				...evidence,
			});
			expect(addressed).toEqual([]);
		}
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});

	test("an unlocated finding never clears on disappearance, however many clean heads", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ path: undefined, line: undefined, severity: "minor" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		for (const head of ["b", "c"]) {
			const { addressed } = reconcileRound(ledger, [], {
				round: 1,
				headSha: head.repeat(40),
				changedSince: () => changed("src/a.ts", 12, 12),
			});
			expect(addressed).toEqual([]);
		}
		expect(ledger.findings[0]?.cleanHeads).toBeUndefined();
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});

	test("a path-only finding never clears on a change anywhere in its file", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ line: undefined, severity: "minor" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		for (const head of ["b", "c"]) {
			const { addressed } = reconcileRound(ledger, [], {
				round: 1,
				headSha: head.repeat(40),
				changedSince: () => changed("src/a.ts", 1, 99),
			});
			expect(addressed).toEqual([]);
		}
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});

	test("a located finding whose line moved outside the ranges clears after two clean heads", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ severity: "minor" })], { round: 1, headSha: "a".repeat(40) });
		// Insertion above displaces raised line 12 (maps to 14); no range covers it.
		const diff =
			"diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1,2 @@\n+x\n+y\n";
		const moved = { changedSince: () => changedRangesFromDiff(diff) };
		const first = reconcileRound(ledger, [], { round: 1, headSha: "b".repeat(40), ...moved });
		expect(first.addressed).toEqual([]);
		const second = reconcileRound(ledger, [], { round: 1, headSha: "c".repeat(40), ...moved });
		expect(second.addressed.map((f) => f.id)).toEqual(["F-1"]);
	});

	test("a same-file edit that does not displace the raised line never clears it as moved", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[raw({ severity: "blocker", kind: "security" })],
			{ round: 1, headSha: "a".repeat(40) },
		);
		// Same-size rewrite above (and a change below): line 12 maps to 12, byte-identical.
		const diff =
			"diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-a\n-b\n+a2\n+b2\n@@ -20 +20 @@\n-old\n+new\n";
		const trivial = { changedSince: () => changedRangesFromDiff(diff) };
		for (const head of ["b", "c", "d"]) {
			const { addressed } = reconcileRound(ledger, [], {
				round: 1,
				headSha: head.repeat(40),
				...trivial,
			});
			expect(addressed).toEqual([]);
		}
		expect(ledger.findings[0]?.disposition.status).toBe("open");
		expect(ledger.findings[0]?.cleanHeads).toBeUndefined();
	});

	test("changedSince is looked up once per distinct raised head per round", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[raw({ severity: "minor" }), raw({ body: "second", severity: "minor" })],
			{ round: 1, headSha: "a".repeat(40) },
		);
		let calls = 0;
		reconcileRound(ledger, [], {
			round: 1,
			headSha: "b".repeat(40),
			changedSince: () => {
				calls++;
				return changed("src/other.ts", 1, 1);
			},
		});
		expect(calls).toBe(1);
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
