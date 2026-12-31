// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { type ChangedRanges, changedRangesFromDiff } from "./finding-evidence.ts";
import {
	applyDispositionMarkers,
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
	rederiveImportedDispositions,
	readjudicateLedger,
	reverifyLedger,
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

	test("a finding citing only a file never clears on a change elsewhere in it; one citing no file never clears", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[
				{ ...raw({ body: "file-level issue", severity: "minor" }), line: undefined },
				{
					...raw({ body: "no location issue", severity: "minor" }),
					path: undefined,
					line: undefined,
				},
			],
			{ round: 1, headSha: "a".repeat(40) },
		);
		const evidence = { changedSince: () => changed("src/a.ts", 500, 500) };
		const { addressed } = reconcileRound(ledger, [], {
			round: 1,
			headSha: "b".repeat(40),
			...evidence,
		});
		expect(addressed).toEqual([]);
		expect(ledger.findings.map((f) => f.disposition.status)).toEqual(["open", "open"]);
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

	test("a blocker clears on one fresh head only when its line changed and the review dropped it", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({ severity: "blocker", kind: "security" })], {
			round: 1,
			headSha: "a".repeat(40),
		});
		const untouched = reconcileRound(ledger, [], {
			round: 1,
			headSha: "b".repeat(40),
			changedSince: () => changed("src/a.ts", 80, 90),
		});
		expect(untouched.addressed).toEqual([]);
		const fixed = reconcileRound(ledger, [], {
			round: 1,
			headSha: "c".repeat(40),
			changedSince: () => changed("src/a.ts", 12, 12),
		});
		expect(fixed.addressed.map((f) => f.id)).toEqual(["F-1"]);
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

describe("driver ledger re-adjudication (DESIGN §3/§4/§5)", () => {
	const HEAD_B = "b".repeat(40);
	function seeded(over: Partial<Finding> = {}): ReturnType<typeof createLedger> {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		if (Object.keys(over).length > 0) Object.assign(ledger.findings[0] as Finding, over);
		return ledger;
	}
	// §8.1 / task (1): resolved by later commit closes on next run's first round; rounds continue
	test("case1: later-commit resolution closes in the new run's first (continued) round", () => {
		const ledger = seeded();
		ledger.lastRound = 3;
		const nextRound = ledger.lastRound + 1;
		expect(nextRound).toBe(4);
		const { addressed } = reconcileRound(ledger, [], {
			round: nextRound,
			headSha: HEAD_B,
			changedSince: () => changed("src/a.ts", 12, 12),
		});
		expect(addressed.map((f) => f.id)).toEqual(["F-1"]);
		expect(ledger.lastRound).toBe(4);
	});
	// §8.2 / task (2)
	test("case2: deleted-file finding closes as superseded with evidence", () => {
		const ledger = seeded();
		const { closed } = readjudicateLedger(
			ledger,
			{
				changedFiles: ["src/a.ts"],
				deletedFiles: ["src/a.ts"],
				treeFiles: new Set(["src/other.ts"]),
			},
			{ round: 2, headSha: HEAD_B },
		);
		expect(closed.map((f) => f.id)).toEqual(["F-1"]);
		const f = ledger.findings[0] as Finding;
		expect(f.disposition.status).toBe("superseded");
		expect(f.disposition.evidence).toContain("absent from head tree");
		expect(f.disposition.headSha).toBe(HEAD_B);
		expect(f.roundResolved).toBe(2);
		expect(isOpenForScoring(f)).toBe(false);
	});
	// task (3) + §8.3
	test("case3: still-present defect stays open when re-raised", () => {
		const ledger = seeded();
		const snap = {
			changedFiles: ["src/a.ts"],
			treeFiles: new Set(["src/a.ts"]),
			fileContent: () => Array(100).fill("x").join("\n"),
		};
		expect(readjudicateLedger(ledger, snap, { round: 2, headSha: HEAD_B }).closed).toEqual([]);
		const { raised } = reconcileRound(ledger, [raw({})], { round: 2, headSha: HEAD_B });
		expect(raised.map((f) => f.id)).toEqual(["F-1"]);
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});
	// §8.4
	test("case4: still-present, reviewer silent: §3 does not over-close; addressed only in a later round with changed-line evidence", () => {
		const ledger = seeded();
		const snap = {
			changedFiles: [],
			treeFiles: new Set(["src/a.ts"]),
			fileContent: () => Array(100).fill("x").join("\n"),
		};
		readjudicateLedger(ledger, snap, { round: 2, headSha: HEAD_B });
		expect(ledger.findings[0]?.disposition.status).toBe("open");
		const noEvidence = reconcileRound(ledger, [], { round: 2, headSha: HEAD_B });
		expect(noEvidence.addressed).toEqual([]);
		const withEvidence = reconcileRound(ledger, [], {
			round: 3,
			headSha: "c".repeat(40),
			changedSince: () => changed("src/a.ts", 12, 12),
		});
		expect(withEvidence.addressed.map((f) => f.id)).toEqual(["F-1"]);
	});
	// §8.5 / task (4)
	test("case5: rounds continue across runs; legacy ledger without lastRound seeds as 0", () => {
		const ledger = createLedger("acme/app", 7);
		ledger.lastRound = 7;
		expect(ledger.lastRound + 1).toBe(8);
		const legacy = parseLedgerFromComment(
			`<!-- ${FINDINGS_LEDGER_MARKER}:v2 ${Buffer.from(JSON.stringify({ repo: "acme/app", pr: 7, rubricVersion: "v2", nextId: 2, findings: [] }), "utf8").toString("base64")} -->`,
		);
		expect(legacy?.lastRound).toBe(0);
	});
	// §8.6 / task (5)
	test("case6: audit trail round-trips: closures keep evidence/headSha/roundResolved, ids unchanged", () => {
		const ledger = seeded();
		readjudicateLedger(
			ledger,
			{ changedFiles: ["src/a.ts"], deletedFiles: ["src/a.ts"], treeFiles: new Set(["x.ts"]) },
			{ round: 5, headSha: HEAD_B },
		);
		ledger.lastRound = 5;
		const parsed = parseLedgerFromComment(ledgerCommentBlock(ledger));
		expect(parsed?.findings).toHaveLength(1);
		expect(parsed?.findings[0]?.id).toBe("F-1");
		expect(parsed?.findings[0]?.disposition.evidence).toBeTruthy();
		expect(parsed?.findings[0]?.disposition.headSha).toBe(HEAD_B);
		expect(parsed?.findings[0]?.roundResolved).toBe(5);
		expect(parsed?.lastRound).toBe(5);
	});
	// §8.7 / task (6)(7)
	test("case7: disposition markers: author gate, reason gate, disputed semantics", () => {
		const mk = () => seeded();
		const owner = [
			{
				id: 99,
				author: "acme",
				body: "muse-disposition: F-1 false-positive not a defect, verified by probe",
			},
		];
		const l1 = mk();
		const r1 = applyDispositionMarkers(l1, owner, {
			round: 2,
			headSha: HEAD_B,
			allowedAuthors: ["acme", "muse-code-review[bot]"],
		});
		expect(r1.applied).toHaveLength(1);
		expect(l1.findings[0]?.disposition.status).toBe("false-positive");
		expect(l1.findings[0]?.disposition.by).toBe("acme");
		expect(l1.findings[0]?.disposition.evidence).toContain("99");
		expect(isOpenForScoring(l1.findings[0] as Finding)).toBe(false);
		const l2 = mk();
		const r2 = applyDispositionMarkers(
			l2,
			[{ id: 100, author: "acme", body: "muse-disposition: F-1 waived" }],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(r2.applied).toEqual([]);
		expect(r2.ignored[0]?.reason).toBe("no reason");
		expect(l2.findings[0]?.disposition.status).toBe("open");
		const l3 = mk();
		const r3 = applyDispositionMarkers(
			l3,
			[{ id: 101, author: "stranger", body: "muse-disposition: F-1 waived some reason" }],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(r3.applied).toEqual([]);
		expect(r3.ignored[0]?.reason).toContain("allowlisted");
		const l4 = mk();
		applyDispositionMarkers(
			l4,
			[
				{
					id: 102,
					author: "acme",
					body: "muse-disposition: F-1 disputed I disagree because reasons",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(l4.findings[0]?.disposition.status).toBe("disputed");
		expect(isOpenForScoring(l4.findings[0] as Finding)).toBe(true);
		// disputed exempt from §3
		expect(
			readjudicateLedger(
				l4,
				{ changedFiles: [], treeFiles: new Set(["x.ts"]) },
				{ round: 3, headSha: HEAD_B },
			).closed,
		).toEqual([]);
		// second owner marker resolves the dispute
		applyDispositionMarkers(
			l4,
			[{ id: 103, author: "acme", body: "muse-disposition: F-1 waived accepted after review" }],
			{ round: 3, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(l4.findings[0]?.disposition.status).toBe("waived");
		expect(isOpenForScoring(l4.findings[0] as Finding)).toBe(false);
	});
	// §8.8 / task (8)
	test("case8: score interaction: superseded major not scored; one open minor = 4.5; all-stale = 5", () => {
		const sup = finding({
			disposition: { status: "superseded", round: 2, evidence: "e", headSha: HEAD_B },
		});
		const minor = finding({ id: "F-2", severity: "minor" });
		expect(computeDriverScore([sup, minor], RAN).score).toBe(4.5);
		expect(computeDriverScore([sup], RAN).score).toBe(5);
	});
	// §8.9 / task (9)
	test("case9: idempotence on a fixed head", () => {
		const ledger = seeded();
		const snap = {
			changedFiles: ["src/a.ts"],
			deletedFiles: ["src/a.ts"],
			treeFiles: new Set(["x.ts"]),
		};
		readjudicateLedger(ledger, snap, { round: 2, headSha: HEAD_B });
		const once = serialiseLedger(ledger);
		readjudicateLedger(ledger, snap, { round: 2, headSha: HEAD_B });
		expect(serialiseLedger(ledger)).toBe(once);
	});
	// §8.10 / task (10)
	test("case10: fail-open when snapshot unavailable", () => {
		const ledger = seeded();
		expect(
			readjudicateLedger(ledger, { changedFiles: [] }, { round: 2, headSha: HEAD_B }).closed,
		).toEqual([]);
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});
	test("normalisation: ./ and backslash paths present in tree are not superseded; hostile paths are sanitised in evidence", () => {
		for (const p of [
			"./src/a.ts",
			"src\\a.ts",
			"src/./a.ts",
			"src//a.ts",
			"/src/a.ts",
			"SRC/A.TS",
			"src/x/../a.ts",
		]) {
			const ledger = seeded({ location: { path: p, lineStart: 12, side: "RIGHT" } });
			const { closed } = readjudicateLedger(
				ledger,
				{
					changedFiles: [p],
					treeFiles: new Set(["src/a.ts"]),
					fileContent: () => "x\n".repeat(100),
				},
				{ round: 2, headSha: HEAD_B },
			);
			expect(closed).toEqual([]);
			expect(ledger.findings[0]?.disposition.status).toBe("open");
		}
		const hostile = seeded({
			location: { path: "src/a`ts\n# injected", lineStart: 1, side: "RIGHT" },
		});
		readjudicateLedger(
			ledgerSafe(hostile),
			{
				changedFiles: ["src/a`ts\n# injected"],
				deletedFiles: ["src/a`ts\n# injected"],
				treeFiles: new Set(["src/a.ts"]),
			},
			{ round: 2, headSha: HEAD_B },
		);
		const ev = hostile.findings[0]?.disposition.evidence ?? "";
		expect(ev).not.toContain("\n");
		expect(ev).not.toContain("`");
		expect(ev).not.toContain("#");
		function ledgerSafe(l: ReturnType<typeof seeded>) {
			return l;
		}
	});
	test("§3.2: line past EOF never closes on length alone (compaction shifts defects up); empty tree with confirmed deletion still fires §3.1", () => {
		const mkLedger = (line: number) => {
			const l = createLedger("acme/app", 7);
			reconcileRound(l, [raw({ line })], { round: 1, headSha: "a".repeat(40) });
			return l;
		};
		const snap = {
			changedFiles: ["src/a.ts"],
			treeFiles: new Set(["src/a.ts"]),
			fileContent: () => "a\nb\n",
		};
		const pastEof = mkLedger(3);
		expect(readjudicateLedger(pastEof, snap, { round: 2, headSha: HEAD_B }).closed).toEqual([]);
		expect(pastEof.findings[0]?.disposition.status).toBe("open");
		const lastLine = mkLedger(2);
		expect(readjudicateLedger(lastLine, snap, { round: 2, headSha: HEAD_B }).closed).toEqual([]);
		const emptyTree = mkLedger(12);
		expect(
			readjudicateLedger(
				emptyTree,
				{ changedFiles: ["src/a.ts"], deletedFiles: ["src/a.ts"], treeFiles: new Set<string>() },
				{ round: 2, headSha: HEAD_B },
			).closed,
		).toHaveLength(1);
	});
	test("F-3/F-5/F-6/F-8/F-9 regressions", () => {
		// Scenario conflict resolved for DESIGN s8: an earlier fix-loop
		// round expected a merely-changed in-tree file (src/existing.ts)
		// to defer this closure, but that reading makes the s8 seeded
		// and F-5 integration cases (and the PR #503 F-4..F-9 case this
		// programme exists to fix) unclosable - a deleted anchor with
		// other changed files in the tree is the normal case, not an
		// exception. Only added files defer (F-7); changed files do not.
		const moved = seeded({ location: { path: "src/old/util.ts", lineStart: 12, side: "RIGHT" } });
		const rel = readjudicateLedger(
			moved,
			{
				changedFiles: ["src/old/util.ts", "src/existing.ts"],
				deletedFiles: ["src/old/util.ts"],
				treeFiles: new Set(["src/existing.ts"]),
			},
			{ round: 2, headSha: HEAD_B },
		);
		expect(rel.closed).toHaveLength(1);
		expect(moved.findings[0]?.disposition.status).toBe("superseded");
		const caseLed = seeded();
		const { raised } = reconcileRound(caseLed, [raw({ path: "SRC/A.TS" })], {
			round: 2,
			headSha: HEAD_B,
		});
		expect(raised.map((f) => f.id)).toEqual(["F-1"]);
		expect(caseLed.findings).toHaveLength(1);
		const fenceLed = seeded();
		const fenceRes = applyDispositionMarkers(
			fenceLed,
			[
				{
					id: 777,
					author: "acme",
					body: "```\n    ```\nmuse-disposition: F-1 waived accepted risk here",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		// F-5: a closing fence indented past 3 spaces is indented-code
		// content on GitHub, not a closing fence - the marker after it
		// is still fenced/quoted and must not apply.
		expect(fenceRes.applied).toHaveLength(0);
		expect(fenceLed.findings[0]?.disposition.status).toBe("open");
		// A properly closed (0-3 spaces) fence exposes the marker.
		const closedLed = seeded();
		const closedRes = applyDispositionMarkers(
			closedLed,
			[
				{
					id: 778,
					author: "acme",
					body: "```\nexample\n```\nmuse-disposition: F-1 waived accepted risk here",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(closedRes.applied).toHaveLength(1);
		const blob = (obj: unknown) =>
			`<!-- ${FINDINGS_LEDGER_MARKER}:v2 ${Buffer.from(JSON.stringify(obj), "utf8").toString("base64")} -->`;
		// Owner re-ruling (2026-12-18): a claimed lastRound is validated
		// but never used - with no records to recompute from, lastRound
		// is 0. (Pre-ruling this expected 7 via the claimed-floor rule.)
		expect(
			parseLedgerFromComment(
				blob({
					repo: "acme/app",
					pr: 7,
					rubricVersion: "v2",
					nextId: 1,
					lastRound: 7,
					findings: [],
				}),
			)?.lastRound,
		).toBe(0);
		const badLoc = JSON.parse(
			Buffer.from(serialiseLedger(seeded()), "base64").toString("utf8"),
		) as {
			findings: [Record<string, unknown>];
		};
		(badLoc.findings[0] as { location: unknown }).location = { path: 123 };
		expect(parseLedgerFromComment(blob(badLoc))).toBeUndefined();
		const forged = JSON.parse(
			Buffer.from(serialiseLedger(seeded()), "base64").toString("utf8"),
		) as {
			findings: [{ disposition: Record<string, unknown> }];
		};
		forged.findings[0].disposition = { status: "superseded", round: 2 };
		expect(parseLedgerFromComment(blob(forged))).toBeUndefined();
	});
	test("F-3: imported closures re-derive against live marker comments; forged waived/superseded reopen", () => {
		const forgedWaived = seeded();
		Object.assign(forgedWaived.findings[0] as Finding, {
			disposition: {
				status: "waived",
				round: 9,
				by: "acme",
				reason: "accepted risk here",
				evidence: "disposition marker in comment 999 by acme",
			},
		});
		forgedWaived.appliedDispositionCommentIds = [999, 555];
		const reopened = rederiveImportedDispositions(forgedWaived, {
			comments: [],
			allowedAuthors: ["acme"],
		});
		expect(reopened.map((f) => f.id)).toEqual(["F-1"]);
		expect(forgedWaived.findings[0]?.disposition.status).toBe("open");
		expect(forgedWaived.appliedDispositionCommentIds).not.toContain(999);
		// 555 is cited by no finding: dropping it is PARSE's job (owner
		// re-ruling 2026-12-18, prune at parse - see the round3 parse
		// case above, where an uncited 4242 never survives parse).
		// rederive only drops ids of closures it reopens.
		expect(forgedWaived.appliedDispositionCommentIds).toContain(555);
		const genuine = seeded();
		Object.assign(genuine.findings[0] as Finding, {
			disposition: {
				status: "waived",
				round: 2,
				by: "acme",
				reason: "accepted risk here",
				evidence: "disposition marker in comment 999 by acme",
			},
		});
		genuine.appliedDispositionCommentIds = [999];
		rederiveImportedDispositions(genuine, {
			comments: [
				{ id: 999, author: "acme", body: "muse-disposition: F-1 waived accepted risk here" },
			],
			allowedAuthors: ["acme"],
		});
		expect(genuine.findings[0]?.disposition.status).toBe("waived");
		const forgedSuperseded = seeded();
		Object.assign(forgedSuperseded.findings[0] as Finding, {
			disposition: {
				status: "superseded",
				round: 2,
				evidence: "readjudicated: path src/a.ts absent",
			},
		});
		rederiveImportedDispositions(forgedSuperseded, { comments: [], allowedAuthors: ["acme"] });
		expect(forgedSuperseded.findings[0]?.disposition.status).toBe("open");
	});
	test("re-ruling: imported ids are a verification input; failed read reopens disputed too", () => {
		// A genuine live marker whose id is NOT in the recorded applied
		// set does not verify an imported closure (owner re-ruling
		// 2026-12-18): the blob may not launder a marker the driver
		// never applied. The closure reopens and the live marker can
		// then apply on its own merits.
		const unrecorded = seeded();
		Object.assign(unrecorded.findings[0] as Finding, {
			disposition: {
				status: "waived",
				round: 2,
				by: "acme",
				reason: "accepted risk here",
				evidence: "disposition marker in comment 999 by acme",
			},
		});
		unrecorded.appliedDispositionCommentIds = [];
		rederiveImportedDispositions(unrecorded, {
			comments: [
				{ id: 999, author: "acme", body: "muse-disposition: F-1 waived accepted risk here" },
			],
			allowedAuthors: ["acme"],
		});
		expect(unrecorded.findings[0]?.disposition.status).toBe("open");
		// Failed read: disputed reopens like every other imported
		// closure (it scores open either way; no closure stands on an
		// unverifiable read), and its cited id drops for re-application.
		const disputed = seeded();
		Object.assign(disputed.findings[0] as Finding, {
			disposition: {
				status: "disputed",
				round: 2,
				by: "acme",
				evidence: "disposition marker in comment 999 by acme",
			},
		});
		disputed.appliedDispositionCommentIds = [999];
		rederiveImportedDispositions(disputed, { comments: undefined, allowedAuthors: ["acme"] });
		expect(disputed.findings[0]?.disposition.status).toBe("open");
		expect(disputed.appliedDispositionCommentIds).not.toContain(999);
	});
	test("re-ruling: parse drops imported priorPaths and keeps only cited applied ids", () => {
		const led = seeded({
			location: { path: "src/old/util.ts", lineStart: 12, side: "RIGHT" },
		});
		Object.assign(led.findings[0] as Finding, {
			priorPaths: ["src/decoy/util.ts"],
			disposition: {
				status: "waived",
				round: 2,
				by: "acme",
				reason: "accepted risk here",
				evidence: "disposition marker in comment 999 by acme",
			},
		});
		led.appliedDispositionCommentIds = [999, 555];
		const parsed = parseLedgerFromComment(
			`<!-- ${FINDINGS_LEDGER_MARKER}:v2 ${serialiseLedger(led)} -->`,
		);
		// Aliases are recomputed in-run from the live snapshot, never
		// imported; the cited id (999) survives for rederive's
		// verification, the uncited one (555) is pruned at parse.
		expect(parsed?.findings[0]?.priorPaths).toBeUndefined();
		expect(parsed?.appliedDispositionCommentIds).toEqual([999]);
	});
	test("F-28: alias re-raise of an unverified-relocation finding binds the id but never moves its anchor", () => {
		const amb = seeded({
			location: { path: "src/old/util.ts", lineStart: 12, side: "RIGHT" },
		});
		readjudicateLedger(
			amb,
			{
				changedFiles: ["src/old/util.ts", "src/x/util.ts"],
				deletedFiles: ["src/old/util.ts"],
				addedFiles: ["src/x/util.ts"],
				treeFiles: new Set(["src/x/util.ts"]),
			},
			{ round: 2, headSha: HEAD_B },
		);
		expect(amb.findings[0]?.disposition.evidence).toContain("unverified relocation candidate");
		const raisedHead = amb.findings[0]?.headSha;
		const { raised } = reconcileRound(amb, [raw({ path: "src/x/util.ts" })], {
			round: 3,
			headSha: "c".repeat(40),
		});
		expect(raised.map((f) => f.id)).toEqual(["F-1"]);
		expect(amb.findings[0]?.location?.path).toBe("src/old/util.ts");
		expect(amb.findings[0]?.headSha).toBe(raisedHead);
	});
	test("F-41: a similarity rename to a candidate does not defeat the unverified-relocation pin", () => {
		const amb = seeded({
			location: { path: "src/old/util.ts", lineStart: 12, side: "RIGHT" },
		});
		readjudicateLedger(
			amb,
			{
				changedFiles: ["src/old/util.ts", "src/x/util.ts"],
				deletedFiles: ["src/old/util.ts"],
				addedFiles: ["src/x/util.ts"],
				treeFiles: new Set(["src/x/util.ts"]),
			},
			{ round: 2, headSha: HEAD_B },
		);
		expect(amb.findings[0]?.disposition.evidence).toContain("unverified relocation candidate");
		const pinnedHead = amb.findings[0]?.headSha;
		// A later run whose diff similarity-reclassifies the move as a
		// rename to the candidate: the pin holds - no retarget, no head
		// stamp, evidence intact; the target is aliased as a candidate.
		readjudicateLedger(
			amb,
			{
				changedFiles: ["src/old/util.ts", "src/x/util.ts"],
				renames: new Map([["src/old/util.ts", "src/x/util.ts"]]),
				treeFiles: new Set(["src/x/util.ts"]),
			},
			{ round: 3, headSha: "c".repeat(40) },
		);
		expect(amb.findings[0]?.location?.path).toBe("src/old/util.ts");
		expect(amb.findings[0]?.headSha).toBe(pinnedHead);
		expect(amb.findings[0]?.disposition.evidence).toContain("unverified relocation candidate");
		expect(amb.findings[0]?.priorPaths).toContain("src/x/util.ts");
	});
	test("F-42: an open decoy finding's marker-shaped evidence does not pin an applied id at parse", () => {
		const led = seeded();
		Object.assign(led.findings[0] as Finding, {
			disposition: {
				status: "open",
				round: 1,
				evidence: "disposition marker in comment 999 by acme",
			},
		});
		led.appliedDispositionCommentIds = [999];
		const parsed = parseLedgerFromComment(
			`<!-- ${FINDINGS_LEDGER_MARKER}:v2 ${serialiseLedger(led)} -->`,
		);
		expect(parsed?.appliedDispositionCommentIds).toEqual([]);
	});
	test("F-29: a list marker followed by 5+ spaces makes the fence line indented code, not a fence", () => {
		// "-     ```" is a list item whose content is an indented code
		// block on GitHub: the backticks do NOT open a fence, so the
		// marker after them is visible text and applies. The pre-fix
		// stripContainers ate the spaces and swallowed the marker as
		// fenced content.
		const led = seeded();
		const res = applyDispositionMarkers(
			led,
			[
				{
					id: 960,
					author: "acme",
					body: "-     ```\nmuse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(res.applied).toHaveLength(1);
		expect(led.findings[0]?.disposition.status).toBe("waived");
	});
	test("markers: author gate is case-insensitive; replaying an applied comment does not rewrite its round", () => {
		const ledger = seeded();
		const comments = [
			{ id: 301, author: "ACME", body: "muse-disposition: F-1 waived accepted risk" },
		];
		const first = applyDispositionMarkers(ledger, comments, {
			round: 2,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(first.applied).toHaveLength(1);
		expect(ledger.findings[0]?.disposition.round).toBe(2);
		const replay = applyDispositionMarkers(ledger, comments, {
			round: 9,
			headSha: "c".repeat(40),
			allowedAuthors: ["acme"],
		});
		expect(replay.applied).toEqual([]);
		expect(ledger.findings[0]?.disposition.status).toBe("waived");
		expect(ledger.findings[0]?.disposition.round).toBe(2);
		expect(ledger.appliedDispositionCommentIds).toContain(301);
		// A waived finding re-raised by the reviewer is not reopened in place.
		const { raised } = reconcileRound(ledger, [raw({})], { round: 3, headSha: "c".repeat(40) });
		expect(raised.map((f) => f.id)).toEqual(["F-2"]);
		expect(ledger.findings[0]?.disposition.status).toBe("waived");
	});
	test("case2b: shrunk file (compaction shifts defect up) never closes on length alone (§3.2 removed)", () => {
		const ledger = seeded();
		const snap = {
			changedFiles: ["src/a.ts"],
			treeFiles: new Set(["src/a.ts"]),
			fileContent: () => "only\nthree\nlines",
		};
		const { closed } = readjudicateLedger(ledger, snap, { round: 2, headSha: HEAD_B });
		expect(closed).toEqual([]);
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});
	test("F-1: absent path without confirmed deletion stays open; confirmed rename retargets and stays open", () => {
		const moved = seeded();
		expect(
			readjudicateLedger(
				moved,
				{ changedFiles: ["src/b.ts"], treeFiles: new Set(["src/b.ts"]) },
				{ round: 2, headSha: HEAD_B },
			).closed,
		).toEqual([]);
		expect(moved.findings[0]?.disposition.status).toBe("open");
		const renamed = seeded();
		readjudicateLedger(
			renamed,
			{
				changedFiles: ["src/b.ts"],
				deletedFiles: ["src/a.ts"],
				renames: new Map([["src/a.ts", "src/b.ts"]]),
				treeFiles: new Set(["src/b.ts"]),
			},
			{ round: 2, headSha: HEAD_B },
		);
		expect(renamed.findings[0]?.disposition.status).toBe("open");
		expect(renamed.findings[0]?.location?.path).toBe("src/b.ts");
	});
	test("F-4 relocation: confirmed deletion with any added file stays open at original path (no basename retarget/supersede); ambiguous match stays open", () => {
		const relocated = seeded({
			location: { path: "src/old/util.ts", lineStart: 12, side: "RIGHT" },
		});
		const rel = readjudicateLedger(
			relocated,
			{
				changedFiles: ["src/old/util.ts", "src/new/util.ts"],
				deletedFiles: ["src/old/util.ts"],
				addedFiles: ["src/new/util.ts"],
				treeFiles: new Set(["src/new/util.ts"]),
			},
			{ round: 2, headSha: HEAD_B },
		);
		expect(rel.closed).toEqual([]);
		expect(relocated.findings[0]?.disposition.status).toBe("open");
		// F-4: a single same-basename candidate is an unverified relocation
		// decoy risk - no retarget, no head stamp; candidate is aliased so a
		// re-raise there binds this id.
		expect(relocated.findings[0]?.location?.path).toBe("src/old/util.ts");
		expect(relocated.findings[0]?.priorPaths).toContain("src/new/util.ts");
		const ambiguous = seeded({
			location: { path: "src/old/util.ts", lineStart: 12, side: "RIGHT" },
		});
		const amb = readjudicateLedger(
			ambiguous,
			{
				changedFiles: ["src/old/util.ts", "src/x/util.ts", "src/y/util.ts"],
				deletedFiles: ["src/old/util.ts"],
				addedFiles: ["src/x/util.ts", "src/y/util.ts"],
				treeFiles: new Set(["src/x/util.ts", "src/y/util.ts"]),
			},
			{ round: 2, headSha: HEAD_B },
		);
		expect(amb.closed).toEqual([]);
		expect(ambiguous.findings[0]?.disposition.status).toBe("open");
		expect(ambiguous.findings[0]?.location?.path).toBe("src/old/util.ts");
		const gone = seeded({ location: { path: "src/old/util.ts", lineStart: 12, side: "RIGHT" } });
		const del = readjudicateLedger(
			gone,
			{
				changedFiles: ["src/old/util.ts", "src/new/other.ts"],
				deletedFiles: ["src/old/util.ts"],
				addedFiles: ["src/new/other.ts"],
				treeFiles: new Set(["src/new/other.ts"]),
			},
			{ round: 2, headSha: HEAD_B },
		);
		// F-3: an added file with a different basename is not a plausible
		// relocation, so the confirmed deletion supersedes.
		expect(del.closed.map((f) => f.id)).toEqual(["F-1"]);
		expect(gone.findings[0]?.disposition.status).toBe("superseded");
		// F-4: the same-basename deferral must not stamp the raised head, so
		// this round's reconcile cannot address it on silence.
		expect(relocated.findings[0]?.headSha).toBe("a".repeat(40));
		const silent = reconcileRound(relocated, [], {
			round: 2,
			headSha: HEAD_B,
			changedSince: () => changed("src/old/util.ts", 12, 12),
		});
		expect(silent.addressed).toEqual([]);
	});
	test("round3 F-3/F-4/F-5/F-6 regressions", () => {
		const blob = (obj: unknown) =>
			`<!-- ${FINDINGS_LEDGER_MARKER}:v2 ${Buffer.from(JSON.stringify(obj), "utf8").toString("base64")} -->`;
		// Owner re-ruling (2026-12-18, GATE-538-LANDING6) reverses the
		// landing-3 calls this test used to encode: lastRound/nextId are
		// recomputed from the records ONLY (a claimed lastRound is
		// validated but never honoured, not even as a floor), and
		// applied ids are PRUNED AT PARSE to ids a finding's marker
		// evidence cites - 4242 is cited by no finding, so it is dropped.
		const empty = parseLedgerFromComment(
			blob({
				repo: "acme/app",
				pr: 7,
				rubricVersion: "v2",
				nextId: 99,
				lastRound: 99,
				appliedDispositionCommentIds: [4242],
				findings: [],
			}),
		);
		expect(empty?.lastRound).toBe(0);
		expect(empty?.nextId).toBe(1);
		expect(empty?.appliedDispositionCommentIds).toEqual([]);
		// F-3: addressed without evidence/headSha rejected whole; a
		// well-formed imported addressed still reopens in rederive.
		const forged = JSON.parse(
			Buffer.from(serialiseLedger(seeded()), "base64").toString("utf8"),
		) as { findings: [{ disposition: Record<string, unknown> }] };
		forged.findings[0].disposition = { status: "addressed", round: 2 };
		expect(parseLedgerFromComment(blob(forged))).toBeUndefined();
		const addr = seeded();
		Object.assign(addr.findings[0] as Finding, {
			disposition: {
				status: "addressed",
				round: 2,
				headSha: HEAD_B,
				evidence: "addressed: location src/a.ts changed between x and y",
			},
		});
		rederiveImportedDispositions(addr, { comments: [], allowedAuthors: ["acme"] });
		expect(addr.findings[0]?.disposition.status).toBe("open");
		// F-6: a list-indented fence is code on GitHub; its marker is quoted.
		const listLed = seeded();
		const listRes = applyDispositionMarkers(
			listLed,
			[
				{
					id: 950,
					author: "acme",
					body: "- ```\nmuse-disposition: F-1 waived accepted risk after review\n- ```",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(listRes.applied).toEqual([]);
		expect(listLed.findings[0]?.disposition.status).toBe("open");
		// F-5/F-7: ambiguous candidates never stamp the raised head, silence
		// never addresses on deletion churn, and a re-raise at any candidate
		// binds the same id via the alias.
		const amb = seeded({
			location: { path: "src/old/util.ts", lineStart: 12, side: "RIGHT" },
		});
		const snap = {
			changedFiles: ["src/old/util.ts", "src/x/util.ts", "src/y/util.ts"],
			deletedFiles: ["src/old/util.ts"],
			addedFiles: ["src/x/util.ts", "src/y/util.ts"],
			treeFiles: new Set(["src/x/util.ts", "src/y/util.ts"]),
		};
		readjudicateLedger(amb, snap, { round: 2, headSha: HEAD_B });
		readjudicateLedger(amb, snap, { round: 3, headSha: "c".repeat(40) });
		expect(amb.findings[0]?.headSha).toBe("a".repeat(40));
		const ambSilent = reconcileRound(amb, [], {
			round: 3,
			headSha: "c".repeat(40),
			changedSince: () => changed("src/old/util.ts", 12, 12),
		});
		expect(ambSilent.addressed).toEqual([]);
		const raised = reconcileRound(amb, [raw({ path: "src/y/util.ts" })], {
			round: 4,
			headSha: "d".repeat(40),
		});
		expect(raised.raised.map((f) => f.id)).toEqual(["F-1"]);
		expect(amb.findings).toHaveLength(1);
		// F-6: the alias-bound re-raise at a decoy candidate must not
		// clear the unverified-relocation evidence, so a later benign
		// touch + silence at the decoy cannot silence-address F-1.
		expect(amb.findings[0]?.disposition.evidence).toContain("unverified relocation candidate");
		const decoyTouch = reconcileRound(amb, [], {
			round: 5,
			headSha: "e".repeat(40),
			changedSince: () => changed("src/y/util.ts", 12, 12),
		});
		expect(decoyTouch.addressed).toEqual([]);
		expect(amb.findings[0]?.disposition.status).toBe("open");
	});
	test("F-3: owner markers honoured (no PR-author ban, DESIGN §4); single-word reason and bot markers ignored; resolved is terminal", () => {
		// No PR-author self-waiver ban: on this single-operator estate the
		// repo owner is DESIGN §4's designated disposition author and
		// authors these PRs, so an allowlisted owner marker applies even
		// on the owner's own PR.
		const selfLedger = seeded();
		const self = applyDispositionMarkers(
			selfLedger,
			[
				{
					id: 901,
					author: "acme",
					body: "muse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(self.applied).toHaveLength(1);
		expect(selfLedger.findings[0]?.disposition.status).toBe("waived");
		const weakLedger = seeded();
		const weak = applyDispositionMarkers(
			weakLedger,
			[{ id: 902, author: "acme", body: "muse-disposition: F-1 waived later" }],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(weak.applied).toEqual([]);
		expect(weak.ignored[0]?.reason).toBe("reason too short");
		// F-2: bot logins are never allowlisted by the caller (muse-ci
		// builds the allowlist owner-only), so no bot comment surface -
		// verdict, standalone or buried - can mint a disposition.
		const botLedger = seeded();
		const bot = applyDispositionMarkers(
			botLedger,
			[
				{
					id: 903,
					author: "muse-code-review[bot]",
					body: "<!-- muse-code-review-verdict -->\nmuse-disposition: F-1 waived accepted risk after review",
				},
				{
					id: 904,
					author: "muse-code-review[bot]",
					body: "muse-disposition: F-1 waived accepted risk after review",
				},
				{
					id: 907,
					author: "github-actions[bot]",
					body: "note:\nmuse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(bot.applied).toEqual([]);
		expect(
			bot.ignored.some((i) => i.commentId === 904 && i.reason === "author not allowlisted"),
		).toBe(true);
		expect(
			bot.ignored.some((i) => i.commentId === 907 && i.reason === "author not allowlisted"),
		).toBe(true);
		expect(botLedger.findings[0]?.disposition.status).toBe("open");
		const termLedger = seeded();
		applyDispositionMarkers(
			termLedger,
			[
				{
					id: 905,
					author: "acme",
					body: "muse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		const reopen = applyDispositionMarkers(
			termLedger,
			[
				{
					id: 906,
					author: "acme",
					body: "muse-disposition: F-1 disputed I disagree because reasons",
				},
			],
			{ round: 3, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		// F-5: a corrective owner marker is not ignored forever - latest wins.
		expect(reopen.applied).toHaveLength(1);
		expect(termLedger.findings[0]?.disposition.status).toBe("disputed");
	});
	test("issue #543: ignored markers do NOT burn their one-shot id; an applied marker does", () => {
		// Owner ruling 2026-12-18 (issue #543) reverses the F-3 one-shot
		// semantics: a comment id enters appliedDispositionCommentIds ONLY
		// when one of its markers was actually applied. The old
		// record-on-ignore behaviour burned the one-shot of markers the
		// driver itself had refused - on PR #503 both owner markers were
		// ignored ("author not allowlisted", the org-slug defect) and
		// their ids burned in the same pass, so no corrected repost could
		// ever be consumed.
		const ledger = seeded();
		const unknown = [
			{ id: 910, author: "acme", body: "muse-disposition: F-2 waived accepted risk after review" },
		];
		const first = applyDispositionMarkers(ledger, unknown, {
			round: 2,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(first.applied).toEqual([]);
		expect(first.ignored[0]?.reason).toBe("unknown finding id");
		expect(ledger.appliedDispositionCommentIds ?? []).not.toContain(910);
		// F-2 now exists; replaying the same comment applies its marker -
		// the earlier ignore consumed nothing.
		reconcileRound(ledger, [raw({ body: "second issue", path: "src/b.ts" })], {
			round: 3,
			headSha: HEAD_B,
		});
		const replay = applyDispositionMarkers(ledger, unknown, {
			round: 4,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(replay.applied).toHaveLength(1);
		expect(ledger.findings.find((f) => f.id === "F-2")?.disposition.status).toBe("waived");
		expect(ledger.appliedDispositionCommentIds).toContain(910);
		// An applied marker DOES burn its id (idempotence preserved): a
		// third pass over the same comment is a no-op.
		const third = applyDispositionMarkers(ledger, unknown, {
			round: 5,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(third.applied).toEqual([]);
		expect(ledger.findings.find((f) => f.id === "F-2")?.disposition.round).toBe(4);
		// Author-gated ignores likewise leave the id unconsumed, so the
		// same comment applies once its author is authorised.
		const gated = seeded();
		applyDispositionMarkers(
			gated,
			[
				{
					id: 911,
					author: "stranger",
					body: "muse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(gated.appliedDispositionCommentIds ?? []).not.toContain(911);
		const gatedReplay = applyDispositionMarkers(
			gated,
			[
				{
					id: 911,
					author: "stranger",
					body: "muse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 3, headSha: HEAD_B, allowedAuthors: ["stranger"] },
		);
		expect(gatedReplay.applied).toHaveLength(1);
		expect(gated.findings[0]?.disposition.status).toBe("waived");
	});
	test("issue #543 / F-12: a mixed comment does not burn the id of its ignored sibling marker", () => {
		// Consumption is per marker, not per comment: when one marker in a
		// comment applies and a sibling is ignored (here: unknown finding
		// id), the comment id must stay unconsumed so the sibling can still
		// apply on a later run once its finding exists.
		const ledger = seeded();
		const mixed = [
			{
				id: 915,
				author: "acme",
				body: "muse-disposition: F-1 waived accepted risk after review\nmuse-disposition: F-2 waived accepted risk after review",
			},
		];
		const first = applyDispositionMarkers(ledger, mixed, {
			round: 2,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(first.applied).toHaveLength(1);
		expect(first.ignored[0]?.reason).toBe("unknown finding id");
		expect(ledger.appliedDispositionCommentIds ?? []).not.toContain(915);
		// F-2 now exists; replaying the same comment applies its marker.
		reconcileRound(ledger, [raw({ body: "second issue", path: "src/b.ts" })], {
			round: 3,
			headSha: HEAD_B,
		});
		const replay = applyDispositionMarkers(ledger, mixed, {
			round: 4,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(ledger.findings.find((f) => f.id === "F-2")?.disposition.status).toBe("waived");
		expect(replay.ignored).toEqual([]);
		// Every marker in the comment has now applied: the id is recorded.
		expect(ledger.appliedDispositionCommentIds).toContain(915);
		// F-15: the replay did NOT re-apply the F-1 sibling - its
		// disposition keeps the round-2 provenance of its first
		// application instead of being re-stamped at round 4.
		expect(ledger.findings.find((f) => f.id === "F-1")?.disposition.round).toBe(2);
		expect(replay.applied.map((f) => f.id)).toEqual(["F-2"]);
	});
	test("F-3 fence: marker inside a fenced example is documentation, not a disposition; marker after the closing fence applies", () => {
		const ledger = seeded();
		const fenced = applyDispositionMarkers(
			ledger,
			[
				{
					id: 920,
					author: "acme",
					body: "Example:\n```\nmuse-disposition: F-1 waived accepted risk after review\n```",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(fenced.applied).toEqual([]);
		expect(fenced.ignored).toEqual([]);
		expect(ledger.findings[0]?.disposition.status).toBe("open");
		const after = applyDispositionMarkers(
			ledger,
			[
				{
					id: 921,
					author: "acme",
					body: "~~~\nmuse-disposition: F-1 false-positive not a defect, verified by probe\n~~~\nmuse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(after.applied).toHaveLength(1);
		expect(ledger.findings[0]?.disposition.status).toBe("waived");
		// An unclosed fence swallows the rest of the comment.
		const unclosed = seeded();
		const swallowed = applyDispositionMarkers(
			unclosed,
			[
				{
					id: 922,
					author: "acme",
					body: "```ts\nmuse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(swallowed.applied).toEqual([]);
		expect(unclosed.findings[0]?.disposition.status).toBe("open");
	});
	test("round2 regressions F-6/F-7/F-8", () => {
		// F-6: marker inside an HTML comment is quoted; after --> it is visible.
		const htmlLed = seeded();
		const htmlRes = applyDispositionMarkers(
			htmlLed,
			[
				{
					id: 930,
					author: "acme",
					body: "<!-- muse-disposition: F-1 waived accepted risk after review -->\n<!-- x --> muse-disposition: F-1 waived accepted risk after review\nmuse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(htmlRes.applied).toHaveLength(1);
		// F-6: lazy blockquote continuation stays quoted; a heading ends it.
		const lazyLed = seeded();
		const lazyRes = applyDispositionMarkers(
			lazyLed,
			[
				{
					id: 931,
					author: "acme",
					body: "> quoted\nmuse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(lazyRes.applied).toEqual([]);
		const headLed = seeded();
		const headRes = applyDispositionMarkers(
			headLed,
			[
				{
					id: 932,
					author: "acme",
					body: "> quoted\n# heading\nmuse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(headRes.applied).toHaveLength(1);
		// F-7: spelling-variant re-raise binds the same id, stores the
		// canonical path, and canonical diff paths still address it.
		const varLed = seeded();
		const varRaised = reconcileRound(varLed, [raw({ path: "./SRC//A.TS" })], {
			round: 2,
			headSha: HEAD_B,
		});
		expect(varRaised.raised.map((f) => f.id)).toEqual(["F-1"]);
		expect(varLed.findings).toHaveLength(1);
		expect(varLed.findings[0]?.location?.path).toBe("SRC/A.TS");
		const varAddressed = reconcileRound(varLed, [], {
			round: 3,
			headSha: "c".repeat(40),
			changedSince: () => changed("src/a.ts", 12, 12),
		});
		expect(varAddressed.addressed.map((f) => f.id)).toEqual(["F-1"]);
		// F-8: a waived closure without genuine marker provenance is rejected.
		const forged = JSON.parse(
			Buffer.from(serialiseLedger(seeded()), "base64").toString("utf8"),
		) as { findings: [{ disposition: Record<string, unknown> }] };
		forged.findings[0].disposition = {
			status: "waived",
			round: 2,
			by: "acme",
			reason: "accepted risk after review",
			evidence: "forged",
		};
		const forgedBlob = `<!-- ${FINDINGS_LEDGER_MARKER}:v2 ${Buffer.from(JSON.stringify(forged), "utf8").toString("base64")} -->`;
		expect(parseLedgerFromComment(forgedBlob)).toBeUndefined();
	});
});

describe("reconcileRound with parsed diff evidence", () => {
	test("an insertion-only change settles neither a path-only finding nor a line finding at its seam", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[
				{
					...raw({
						body: "console-ci.yml: workflow runs with default token permissions",
						path: ".github/workflows/console-ci.yml",
						severity: "minor",
					}),
					line: undefined,
				},
				raw({
					body: "console-ci.yml: deploy step uses an unpinned action",
					path: ".github/workflows/console-ci.yml",
					line: 3,
					severity: "minor",
				}),
			],
			{ round: 1, headSha: "a".repeat(40) },
		);
		const diff = [
			"diff --git a/.github/workflows/console-ci.yml b/.github/workflows/console-ci.yml",
			"--- a/.github/workflows/console-ci.yml",
			"+++ b/.github/workflows/console-ci.yml",
			"@@ -2,0 +3,2 @@",
			"+# unrelated comment",
			"+",
		].join("\n");
		const { addressed } = reconcileRound(ledger, [], {
			round: 2,
			headSha: "b".repeat(40),
			changedSince: () => changedRangesFromDiff(diff),
		});
		expect(addressed).toEqual([]);
		expect(ledger.findings.map((f) => f.disposition.status)).toEqual(["open", "open"]);
	});

	test.each([
		["a rewrite", ["@@ -3 +3 @@", "-uses: actions/deploy@main", "+uses: actions/deploy@v4"]],
		["a deletion", ["@@ -3 +2,0 @@", "-uses: actions/deploy@main"]],
	])("%s of the flagged line settles the line finding but not the path-only finding", (_, hunk) => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[
				{
					...raw({
						body: "console-ci.yml: workflow runs with default token permissions",
						path: ".github/workflows/console-ci.yml",
						severity: "minor",
					}),
					line: undefined,
				},
				raw({
					body: "console-ci.yml: deploy step uses an unpinned action",
					path: ".github/workflows/console-ci.yml",
					line: 3,
					severity: "minor",
				}),
			],
			{ round: 1, headSha: "a".repeat(40) },
		);
		const diff = [
			"diff --git a/.github/workflows/console-ci.yml b/.github/workflows/console-ci.yml",
			"--- a/.github/workflows/console-ci.yml",
			"+++ b/.github/workflows/console-ci.yml",
			...hunk,
		].join("\n");
		const { addressed } = reconcileRound(ledger, [], {
			round: 2,
			headSha: "b".repeat(40),
			changedSince: () => changedRangesFromDiff(diff),
		});
		expect(addressed.map((f) => f.id)).toEqual(["F-2"]);
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});

	test("a deletion elsewhere in the file settles neither the path-only finding nor the line finding", () => {
		// A change elsewhere in a file is not evidence the flagged construct
		// changed: a path-only finding has no line to check, so it never settles
		// on silence, and a cited line must itself change.
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[
				{
					...raw({
						body: "console-ci.yml: workflow runs with default token permissions",
						path: ".github/workflows/console-ci.yml",
						severity: "minor",
					}),
					line: undefined,
				},
				raw({
					body: "console-ci.yml: deploy step uses an unpinned action",
					path: ".github/workflows/console-ci.yml",
					line: 3,
					severity: "minor",
				}),
			],
			{ round: 1, headSha: "a".repeat(40) },
		);
		const diff = [
			"diff --git a/.github/workflows/console-ci.yml b/.github/workflows/console-ci.yml",
			"--- a/.github/workflows/console-ci.yml",
			"+++ b/.github/workflows/console-ci.yml",
			"@@ -40 +39,0 @@",
			"-# unrelated comment",
		].join("\n");
		const { addressed } = reconcileRound(ledger, [], {
			round: 2,
			headSha: "b".repeat(40),
			changedSince: () => changedRangesFromDiff(diff),
		});
		expect(addressed).toEqual([]);
		expect(ledger.findings.map((f) => f.disposition.status)).toEqual(["open", "open"]);
	});

	test("a path-only finding re-raised with a line moves to that line and settles when it changes", () => {
		const ledger = createLedger("acme/app", 7);
		const pathOnly = raw({
			body: "console-ci.yml: workflow runs with default token permissions",
			path: ".github/workflows/console-ci.yml",
			severity: "minor",
		});
		reconcileRound(ledger, [{ ...pathOnly, line: undefined }], {
			round: 1,
			headSha: "a".repeat(40),
		});
		const reraised = reconcileRound(ledger, [{ ...pathOnly, line: 5 }], {
			round: 2,
			headSha: "b".repeat(40),
		});
		expect(reraised.raised.map((f) => f.id)).toEqual(["F-1"]);
		expect(ledger.findings[0]?.location).toEqual({
			path: ".github/workflows/console-ci.yml",
			lineStart: 5,
			side: "RIGHT",
		});
		const { addressed } = reconcileRound(ledger, [], {
			round: 3,
			headSha: "c".repeat(40),
			changedSince: () =>
				changedRangesFromDiff(
					[
						"diff --git a/.github/workflows/console-ci.yml b/.github/workflows/console-ci.yml",
						"--- a/.github/workflows/console-ci.yml",
						"+++ b/.github/workflows/console-ci.yml",
						"@@ -5 +5 @@",
						"-permissions: write-all",
						"+permissions: read-all",
					].join("\n"),
				),
		});
		expect(addressed.map((f) => f.id)).toEqual(["F-1"]);
	});
});

describe("driver ledger stale-verified re-verification (ledger carry-over fix, §3.3)", () => {
	const HEAD_B = "b".repeat(40);
	const CONSTRUCT = "const result = computeUnsafeThing(input);";
	const withConstruct = (over: Partial<Finding> = {}): ReturnType<typeof createLedger> => {
		const ledger = createLedger("acme/app", 7);
		ledger.findings.push(
			finding({
				location: { path: "src/a.ts", lineStart: 12, side: "RIGHT" },
				evidence: "flagged line:\n```ts\n" + CONSTRUCT + "\n```",
				body: "the flagged construct runs unchecked",
				...over,
			}),
		);
		return ledger;
	};
	const snapWith = (content: string | undefined) => ({
		changedFiles: ["src/a.ts"],
		fileContent: () => content,
	});

	test("acceptance 1: construct-absent finding settles superseded with stale-verified evidence", () => {
		const ledger = withConstruct();
		const { closed } = reverifyLedger(
			ledger,
			snapWith("const safe = computeCheckedThing(input);\n"),
			{
				round: 2,
				headSha: HEAD_B,
			},
		);
		expect(closed.map((f) => f.id)).toEqual(["F-1"]);
		const f = ledger.findings[0] as Finding;
		expect(f.disposition.status).toBe("superseded");
		expect(f.disposition.evidence).toBe(`stale-verified: cited construct absent at ${HEAD_B}`);
		expect(f.disposition.headSha).toBe(HEAD_B);
		expect(f.roundResolved).toBe(2);
		expect(isOpenForScoring(f)).toBe(false);
	});

	test("acceptance 2: construct-present finding stays open", () => {
		const ledger = withConstruct();
		const { closed } = reverifyLedger(
			ledger,
			snapWith("export function run(input: string) {\n\t" + CONSTRUCT + "\n}\n"),
			{ round: 2, headSha: HEAD_B },
		);
		expect(closed).toEqual([]);
		expect(ledger.findings[0]?.disposition.status).toBe("open");
		expect(ledger.findings[0]?.roundResolved).toBeUndefined();
	});

	test("acceptance 3: disputed finding is untouched by the pass", () => {
		const ledger = withConstruct({ disposition: { status: "disputed" } });
		const { closed } = reverifyLedger(ledger, snapWith("const safe = 1;\n"), {
			round: 2,
			headSha: HEAD_B,
		});
		expect(closed).toEqual([]);
		expect(ledger.findings[0]?.disposition.status).toBe("disputed");
	});

	test("acceptance 4: no-line findings are unchanged (never settled on silence)", () => {
		const noLine = withConstruct({ location: { path: "src/a.ts" } });
		expect(
			reverifyLedger(noLine, snapWith("const safe = 1;\n"), { round: 2, headSha: HEAD_B }).closed,
		).toEqual([]);
		expect(noLine.findings[0]?.disposition.status).toBe("open");
		const noLocation = withConstruct({ location: undefined });
		expect(
			reverifyLedger(noLocation, snapWith("const safe = 1;\n"), { round: 2, headSha: HEAD_B })
				.closed,
		).toEqual([]);
		expect(noLocation.findings[0]?.disposition.status).toBe("open");
	});

	test("semantic claim with no cited construct stays open; unreadable file fails open", () => {
		const semantic = withConstruct({ evidence: undefined, body: "this design is questionable" });
		expect(
			reverifyLedger(semantic, snapWith("const safe = 1;\n"), { round: 2, headSha: HEAD_B }).closed,
		).toEqual([]);
		expect(semantic.findings[0]?.disposition.status).toBe("open");
		const unreadable = withConstruct();
		expect(
			reverifyLedger(unreadable, snapWith(undefined), { round: 2, headSha: HEAD_B }).closed,
		).toEqual([]);
		expect(unreadable.findings[0]?.disposition.status).toBe("open");
	});
});

describe("stale-verified pass - review round 1 regressions (PR #732 F-1..F-4)", () => {
	const HEAD_B = "b".repeat(40);
	const CONSTRUCT = "const result = computeUnsafeThing(input);";
	const mk = (over: Partial<Finding> = {}): ReturnType<typeof createLedger> => {
		const ledger = createLedger("acme/app", 7);
		ledger.findings.push(
			finding({
				location: { path: "src/a.ts", lineStart: 12, side: "RIGHT" },
				evidence: "flagged line:\n```ts\n" + CONSTRUCT + "\n```",
				body: "the flagged construct runs unchecked",
				...over,
			}),
		);
		return ledger;
	};
	const snapWith = (content: string | undefined) => ({
		changedFiles: ["src/a.ts"],
		fileContent: () => content,
	});

	test("F-2: a re-indented, line-wrapped construct at head still counts as present", () => {
		const ledger = mk();
		const wrapped =
			"export function run(input: string) {\n\t\tconst result =\n\t\t\tcomputeUnsafeThing(input);\n}\n";
		expect(reverifyLedger(ledger, snapWith(wrapped), { round: 2, headSha: HEAD_B }).closed).toEqual(
			[],
		);
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});

	test("F-1/F-3: fenced constructs govern; prose inline spans neither close nor block", () => {
		// Fenced construct present at head, prose span renamed away -> stays open.
		const present = mk({ body: "see `theOldHelperName` for context" });
		expect(
			reverifyLedger(present, snapWith(CONSTRUCT + "\n"), { round: 2, headSha: HEAD_B }).closed,
		).toEqual([]);
		// Fenced construct absent, prose span still present in file -> closes on the fenced citation.
		const absent = mk({ body: "see `theOldHelperName` for context" });
		const { closed } = reverifyLedger(absent, snapWith("call theOldHelperName(now);\n"), {
			round: 2,
			headSha: HEAD_B,
		});
		expect(closed.map((f) => f.id)).toEqual(["F-1"]);
	});

	test("F-4: tilde fences are recognised as citations", () => {
		const ledger = mk({ evidence: "flagged line:\n~~~ts\n" + CONSTRUCT + "\n~~~" });
		const { closed } = reverifyLedger(ledger, snapWith("const safe = 1;\n"), {
			round: 2,
			headSha: HEAD_B,
		});
		expect(closed.map((f) => f.id)).toEqual(["F-1"]);
	});
});

describe("owner-decided findings are terminal (ULTRATHINK-57)", () => {
	const HEAD_B = "b".repeat(40);
	const HEAD_C = "c".repeat(40);
	function seededDecided(): ReturnType<typeof createLedger> {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const applied = applyDispositionMarkers(
			ledger,
			[
				{
					id: 501,
					author: "acme",
					body: "muse-disposition: F-1 decided owner ruling: the flagged rows stay removed",
				},
			],
			{ round: 1, headSha: "a".repeat(40), allowedAuthors: ["acme"] },
		);
		expect(applied.applied).toHaveLength(1);
		return ledger;
	}

	test("a decided marker from an allowlisted author closes the finding terminally", () => {
		const ledger = seededDecided();
		const f = ledger.findings[0] as Finding;
		expect(f.disposition.status).toBe("decided");
		expect(f.disposition.by).toBe("acme");
		expect(f.disposition.reason).toContain("owner ruling");
		expect(f.disposition.evidence).toContain("501");
		expect(isOpenForScoring(f)).toBe(false);
		expect(computeDriverScore(ledger.findings, RAN).score).toBe(5);
	});

	test("a decided marker without a sufficient reason is ignored", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const r = applyDispositionMarkers(
			ledger,
			[{ id: 502, author: "acme", body: "muse-disposition: F-1 decided because" }],
			{ round: 1, headSha: "a".repeat(40), allowedAuthors: ["acme"] },
		);
		expect(r.applied).toEqual([]);
		expect(r.ignored[0]?.reason).toBe("reason too short");
		expect(ledger.findings[0]?.disposition.status).toBe("open");
	});

	test("a re-raise on a later head does not reopen a decided finding, even over changed code", () => {
		const ledger = seededDecided();
		// The substrate PR #585 shape: the loop changes the very lines the
		// ruling was about, and the reviewer raises the same point again.
		const result = reconcileRound(ledger, [raw({})], {
			round: 2,
			headSha: HEAD_B,
			changedSince: () => changed("src/a.ts", 12, 12),
		});
		expect(ledger.findings).toHaveLength(1);
		expect(ledger.findings[0]?.disposition.status).toBe("decided");
		expect(result.raised.map((f) => f.id)).not.toContain("F-2");
		expect(result.repeats.map((r) => r.finding.id)).toEqual(["F-1"]);
		expect(computeDriverScore(ledger.findings, RAN).score).toBe(5);
		// And again on a third head: still closed, still no new record.
		const again = reconcileRound(ledger, [raw({})], { round: 3, headSha: HEAD_C });
		expect(ledger.findings).toHaveLength(1);
		expect(again.repeats.map((r) => r.finding.id)).toEqual(["F-1"]);
	});

	test("readjudicateLedger leaves a decided finding untouched", () => {
		const ledger = seededDecided();
		const { closed } = readjudicateLedger(
			ledger,
			{ changedFiles: ["src/a.ts"], deletedFiles: ["src/a.ts"], treeFiles: new Set(["x.ts"]) },
			{ round: 2, headSha: HEAD_B },
		);
		expect(closed).toEqual([]);
		expect(ledger.findings[0]?.disposition.status).toBe("decided");
	});

	test("only a reopen marker moves a decided finding; other markers are ignored", () => {
		const ledger = seededDecided();
		const waive = applyDispositionMarkers(
			ledger,
			[{ id: 503, author: "acme", body: "muse-disposition: F-1 waived accepted risk here" }],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(waive.applied).toEqual([]);
		expect(waive.ignored[0]?.reason).toContain("terminal owner ruling");
		expect(ledger.findings[0]?.disposition.status).toBe("decided");
		const reopen = applyDispositionMarkers(
			ledger,
			[
				{
					id: 504,
					author: "acme",
					body: "muse-disposition: F-1 reopen the ruling no longer holds",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(reopen.applied).toHaveLength(1);
		const f = ledger.findings[0] as Finding;
		expect(f.disposition.status).toBe("open");
		expect(f.disposition.evidence).toContain("504");
		expect(isOpenForScoring(f)).toBe(true);
		// After the reopen, a re-raise binds the same record again.
		const result = reconcileRound(ledger, [raw({})], { round: 3, headSha: HEAD_C });
		expect(result.raised.map((x) => x.id)).toEqual(["F-1"]);
	});

	test("a reopen marker on a finding that is not decided is ignored", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const r = applyDispositionMarkers(
			ledger,
			[
				{
					id: 505,
					author: "acme",
					body: "muse-disposition: F-1 reopen the ruling no longer holds",
				},
			],
			{ round: 1, headSha: "a".repeat(40), allowedAuthors: ["acme"] },
		);
		expect(r.applied).toEqual([]);
		expect(r.ignored[0]?.reason).toContain("only to a decided finding");
	});

	test("F-15: a replayed decided marker in an un-burned mixed comment is satisfied, not ignored", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const mixed = [
			{
				id: 510,
				author: "acme",
				body: "muse-disposition: F-1 decided owner ruling: the flagged rows stay removed\nmuse-disposition: F-2 waived accepted risk after review",
			},
		];
		const first = applyDispositionMarkers(ledger, mixed, {
			round: 1,
			headSha: "a".repeat(40),
			allowedAuthors: ["acme"],
		});
		expect(first.applied.map((f) => f.id)).toEqual(["F-1"]);
		expect(first.ignored[0]?.reason).toBe("unknown finding id");
		expect(ledger.appliedDispositionCommentIds ?? []).not.toContain(510);
		reconcileRound(ledger, [raw({ body: "second issue", path: "src/b.ts" })], {
			round: 2,
			headSha: HEAD_B,
		});
		const replay = applyDispositionMarkers(ledger, mixed, {
			round: 3,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(replay.ignored).toEqual([]);
		expect(replay.applied.map((f) => f.id)).toEqual(["F-2"]);
		const decided = ledger.findings.find((f) => f.id === "F-1") as Finding;
		expect(decided.disposition.status).toBe("decided");
		expect(decided.disposition.round).toBe(1);
		expect(ledger.findings.find((f) => f.id === "F-2")?.disposition.status).toBe("waived");
		expect(ledger.appliedDispositionCommentIds).toContain(510);
		// A decided marker from a different comment is still terminal-ignored.
		const distinct = applyDispositionMarkers(
			ledger,
			[
				{
					id: 511,
					author: "acme",
					body: "muse-disposition: F-1 decided owner ruling: the flagged rows stay removed",
				},
			],
			{ round: 4, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(distinct.applied).toEqual([]);
		expect(distinct.ignored[0]?.reason).toContain("terminal owner ruling");
	});

	test("F-15: a replayed reopen marker in an un-burned mixed comment is satisfied, not ignored", () => {
		const ledger = seededDecided();
		const mixed = [
			{
				id: 512,
				author: "acme",
				body: "muse-disposition: F-1 reopen the ruling no longer holds\nmuse-disposition: F-2 waived accepted risk after review",
			},
		];
		const first = applyDispositionMarkers(ledger, mixed, {
			round: 2,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(first.applied.map((f) => f.id)).toEqual(["F-1"]);
		expect(first.ignored[0]?.reason).toBe("unknown finding id");
		expect(ledger.appliedDispositionCommentIds ?? []).not.toContain(512);
		reconcileRound(ledger, [raw({ body: "second issue", path: "src/b.ts" })], {
			round: 3,
			headSha: HEAD_B,
		});
		const replay = applyDispositionMarkers(ledger, mixed, {
			round: 4,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(replay.ignored).toEqual([]);
		expect(replay.applied.map((f) => f.id)).toEqual(["F-2"]);
		const reopened = ledger.findings.find((f) => f.id === "F-1") as Finding;
		expect(reopened.disposition.status).toBe("open");
		expect(reopened.disposition.round).toBe(2);
		expect(reopened.disposition.evidence).toContain("512");
		expect(ledger.findings.find((f) => f.id === "F-2")?.disposition.status).toBe("waived");
		expect(ledger.appliedDispositionCommentIds).toContain(512);
	});

	test("F-4: a replayed decided marker cannot undo a later reopen, even across serialise/parse", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const mixed = [
			{
				id: 520,
				author: "acme",
				body: "muse-disposition: F-1 decided owner ruling: the flagged rows stay removed\nmuse-disposition: F-2 waived accepted risk after review",
			},
		];
		applyDispositionMarkers(ledger, mixed, {
			round: 1,
			headSha: "a".repeat(40),
			allowedAuthors: ["acme"],
		});
		expect(ledger.appliedDispositionCommentIds ?? []).not.toContain(520);
		const reopenComment = [
			{ id: 521, author: "acme", body: "muse-disposition: F-1 reopen the ruling no longer holds" },
		];
		applyDispositionMarkers(ledger, reopenComment, {
			round: 2,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(ledger.findings[0]?.disposition.status).toBe("open");
		// Across runs the ledger round-trips; the decided record must survive
		// even though the reopen overwrote the disposition evidence citing it.
		const parsed = parseLedgerFromComment(ledgerCommentBlock(ledger)) as ReturnType<
			typeof createLedger
		>;
		reconcileRound(parsed, [raw({ body: "second issue", path: "src/b.ts" })], {
			round: 3,
			headSha: HEAD_B,
		});
		const replay = applyDispositionMarkers(parsed, [...mixed, ...reopenComment], {
			round: 4,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(replay.ignored).toEqual([]);
		expect(replay.applied.map((f) => f.id)).toEqual(["F-2"]);
		const f1 = parsed.findings.find((f) => f.id === "F-1") as Finding;
		expect(f1.disposition.status).toBe("open");
		expect(f1.disposition.round).toBe(2);
		expect(f1.disposition.evidence).toContain("521");
		expect(parsed.findings.find((f) => f.id === "F-2")?.disposition.status).toBe("waived");
		expect(parsed.appliedDispositionCommentIds).toContain(520);
	});

	test("F-4: a replayed reopen marker cannot undo a later decided marker", () => {
		const ledger = seededDecided();
		const mixed = [
			{
				id: 530,
				author: "acme",
				body: "muse-disposition: F-1 reopen the ruling no longer holds\nmuse-disposition: F-2 waived accepted risk after review",
			},
		];
		applyDispositionMarkers(ledger, mixed, {
			round: 2,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(ledger.appliedDispositionCommentIds ?? []).not.toContain(530);
		const decideComment = [
			{
				id: 531,
				author: "acme",
				body: "muse-disposition: F-1 decided owner ruling: the flagged rows stay removed",
			},
		];
		applyDispositionMarkers(ledger, decideComment, {
			round: 3,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(ledger.findings[0]?.disposition.status).toBe("decided");
		reconcileRound(ledger, [raw({ body: "second issue", path: "src/b.ts" })], {
			round: 4,
			headSha: HEAD_B,
		});
		const replay = applyDispositionMarkers(ledger, [...mixed, ...decideComment], {
			round: 5,
			headSha: HEAD_B,
			allowedAuthors: ["acme"],
		});
		expect(replay.ignored).toEqual([]);
		expect(replay.applied.map((f) => f.id)).toEqual(["F-2"]);
		const f1 = ledger.findings.find((f) => f.id === "F-1") as Finding;
		expect(f1.disposition.status).toBe("decided");
		expect(f1.disposition.round).toBe(3);
		expect(f1.disposition.evidence).toContain("531");
		expect(ledger.appliedDispositionCommentIds).toContain(530);
	});

	test("a decided closure survives serialise/parse and re-derives only against its live marker", () => {
		const ledger = seededDecided();
		const parsed = parseLedgerFromComment(ledgerCommentBlock(ledger));
		expect(parsed?.findings[0]?.disposition.status).toBe("decided");
		// Genuine marker still live: the closure stands.
		const genuine = seededDecided();
		const kept = rederiveImportedDispositions(genuine, {
			comments: [
				{
					id: 501,
					author: "acme",
					body: "muse-disposition: F-1 decided owner ruling: the flagged rows stay removed",
				},
			],
			allowedAuthors: ["acme"],
		});
		expect(kept).toEqual([]);
		expect(genuine.findings[0]?.disposition.status).toBe("decided");
		// Marker gone: the imported closure is not trusted and reopens.
		const forged = seededDecided();
		const reopened = rederiveImportedDispositions(forged, {
			comments: [],
			allowedAuthors: ["acme"],
		});
		expect(reopened.map((f) => f.id)).toEqual(["F-1"]);
		expect(forged.findings[0]?.disposition.status).toBe("open");
	});

	test("F-8: a historical waived record does not satisfy a waiver replayed on a decided finding", () => {
		const ledger = seededDecided();
		const f = ledger.findings[0] as Finding;
		// A record from before the decision, as an imported blob could carry.
		f.appliedDispositionMarkers = [
			...(f.appliedDispositionMarkers ?? []),
			{ commentId: 541, status: "waived" as const },
		];
		const r = applyDispositionMarkers(
			ledger,
			[
				{
					id: 541,
					author: "acme",
					body: "muse-disposition: F-1 waived accepted risk after review",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(r.applied).toEqual([]);
		expect(r.ignored[0]?.reason).toContain("decided (terminal owner ruling)");
		expect(f.disposition.status).toBe("decided");
		expect(ledger.appliedDispositionCommentIds ?? []).not.toContain(541);
	});

	test("F-9: a reopen marker on an open finding is not satisfied by forged legacy evidence and mints no record", () => {
		const ledger = createLedger("acme/app", 7);
		reconcileRound(ledger, [raw({})], { round: 1, headSha: "a".repeat(40) });
		const f = ledger.findings[0] as Finding;
		// Imported evidence text claims a reopen from comment 542; this
		// ledger never decided the finding, so no reopen ever fired.
		f.disposition = {
			status: "open",
			round: 1,
			evidence: "disposition marker in comment 542 by acme",
		};
		const r = applyDispositionMarkers(
			ledger,
			[
				{
					id: 542,
					author: "acme",
					body: "muse-disposition: F-1 reopen the ruling no longer holds",
				},
			],
			{ round: 2, headSha: HEAD_B, allowedAuthors: ["acme"] },
		);
		expect(r.applied).toEqual([]);
		expect(r.ignored[0]?.reason).toBe("reopen applies only to a decided finding");
		expect(f.disposition.status).toBe("open");
		expect(f.appliedDispositionMarkers ?? []).toEqual([]);
		expect(ledger.appliedDispositionCommentIds ?? []).not.toContain(542);
	});

	test("F-7/F-10: a failed comment read drops every imported applied-marker record", () => {
		const ledger = seededDecided();
		const f = ledger.findings[0] as Finding;
		// A forged extra record rides along with the genuine decided one.
		f.appliedDispositionMarkers = [
			...(f.appliedDispositionMarkers ?? []),
			{ commentId: 999, status: "decided" as const },
		];
		const reopened = rederiveImportedDispositions(ledger, {
			comments: undefined,
			allowedAuthors: ["acme"],
		});
		expect(reopened.map((x) => x.id)).toEqual(["F-1"]);
		expect(f.disposition.status).toBe("open");
		expect(f.appliedDispositionMarkers ?? []).toEqual([]);
	});
});
