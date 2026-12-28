// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	createLedger,
	ledgerCommentBlock,
	parseLedgerFromComment,
	reconcileRound,
	RUBRIC_VERSION,
	type Finding,
	type FindingLedger,
	type RawFinding,
	INCUMBENT_PROVENANCE,
} from "./findings.ts";
import {
	buildFindingsReturnBundle,
	resolveReturnAddressee,
	sanitiseCommitAuthor,
} from "./findings-return.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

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
		headSha: SHA_A,
		kind: "correctness",
		severity: "major",
		provenance: "incumbent",
		title: "t",
		body: "the loop never terminates on an empty list",
		location: { path: "src/a.ts", lineStart: 12 },
		disposition: { status: "open" },
		roundRaised: 1,
		rubricVersion: RUBRIC_VERSION,
		...over,
	};
}

/** A ledger with one reconciled finding and a findings-return record written against it. */
function returnedLedger(): FindingLedger {
	const ledger = createLedger("acme/app", 7);
	reconcileRound(ledger, [raw({})], { round: 1, headSha: SHA_A });
	ledger.findingsReturn = {
		round: 2,
		headSha: SHA_A,
		findingIds: ["F-1"],
		addressedTo: "ove-author",
		addressedVia: "pr-author",
	};
	return ledger;
}

describe("findings-return ledger record", () => {
	test("the record round-trips through the verdict comment block", () => {
		const parsed = parseLedgerFromComment(`## verdict\n\n${ledgerCommentBlock(returnedLedger())}`);
		expect(parsed?.findingsReturn).toEqual({
			round: 2,
			headSha: SHA_A,
			findingIds: ["F-1"],
			addressedTo: "ove-author",
			addressedVia: "pr-author",
		});
	});

	test("a recorded final score round-trips with the record", () => {
		const ledger = returnedLedger();
		if (ledger.findingsReturn)
			ledger.findingsReturn.finalScore = { score: 4.5, headSha: SHA_B, round: 3 };
		const parsed = parseLedgerFromComment(ledgerCommentBlock(ledger));
		expect(parsed?.findingsReturn?.finalScore).toEqual({ score: 4.5, headSha: SHA_B, round: 3 });
	});

	test("a record naming a finding the ledger does not hold is refused wholesale", () => {
		const ledger = returnedLedger();
		if (ledger.findingsReturn) ledger.findingsReturn.findingIds = ["F-99"];
		expect(parseLedgerFromComment(ledgerCommentBlock(ledger))).toBeUndefined();
	});

	test("a final score the rubric cannot produce is refused wholesale", () => {
		const ledger = returnedLedger();
		if (ledger.findingsReturn)
			ledger.findingsReturn.finalScore = { score: 4.3, headSha: SHA_B, round: 3 };
		expect(parseLedgerFromComment(ledgerCommentBlock(ledger))).toBeUndefined();
	});

	test("a final score recorded before the return round is refused wholesale", () => {
		const ledger = returnedLedger();
		if (ledger.findingsReturn)
			ledger.findingsReturn.finalScore = { score: 4, headSha: SHA_B, round: 1 };
		expect(parseLedgerFromComment(ledgerCommentBlock(ledger))).toBeUndefined();
	});

	test("a malformed return head is refused wholesale", () => {
		const ledger = returnedLedger();
		if (ledger.findingsReturn) ledger.findingsReturn.headSha = "not-a-sha";
		expect(parseLedgerFromComment(ledgerCommentBlock(ledger))).toBeUndefined();
	});
});

describe("resolveReturnAddressee", () => {
	const bots = ["muse-code-review[bot]", "Muse Fixer", "github-actions[bot]"];

	test("the originating head's commit author is the session identity", () => {
		expect(
			resolveReturnAddressee({
				commitAuthor: "Ove Session",
				prAuthor: "ove-login",
				botNames: bots,
			}),
		).toEqual({ addressedTo: "Ove Session", addressedVia: "session" });
	});

	test("a bot commit author falls back to the PR author", () => {
		expect(
			resolveReturnAddressee({
				commitAuthor: "muse-code-review[bot]",
				prAuthor: "ove-login",
				botNames: bots,
			}),
		).toEqual({ addressedTo: "ove-login", addressedVia: "pr-author" });
	});

	test("fixture filler is not a session identity", () => {
		expect(
			resolveReturnAddressee({ commitAuthor: "x", prAuthor: "ove-login", botNames: bots }),
		).toEqual({ addressedTo: "ove-login", addressedVia: "pr-author" });
	});

	test("no usable identity still addresses the bundle, to the PR author generically", () => {
		expect(
			resolveReturnAddressee({ commitAuthor: undefined, prAuthor: undefined, botNames: bots }),
		).toEqual({
			addressedTo: "the PR author",
			addressedVia: "pr-author",
		});
	});

	test("sanitiseCommitAuthor strips comment-hostile characters and bounds the name", () => {
		expect(sanitiseCommitAuthor("  Ove <script>alert</script> ")).toBe("Ove scriptalertscript");
		expect(sanitiseCommitAuthor("xxxxxx")).toBeUndefined();
		expect(sanitiseCommitAuthor("   ")).toBeUndefined();
		expect(sanitiseCommitAuthor(undefined)).toBeUndefined();
	});
});

describe("buildFindingsReturnBundle", () => {
	test("the bundle names the cap, the addressee, the contract and every open finding", () => {
		const body = buildFindingsReturnBundle({
			repo: "acme/app",
			prNumber: 7,
			addressedTo: "ove-author",
			addressedVia: "pr-author",
			roundsUsed: 10,
			maxRounds: 10,
			headSha: SHA_A,
			score: 3,
			caps: [],
			findings: [finding({})],
		});
		expect(body).toContain("muse:findings-returned:v1");
		expect(body).toContain("@ove-author");
		expect(body).toContain("10/10 rounds");
		expect(body).toContain("**F-1**");
		expect(body).toContain("src/a.ts:12");
		expect(body).toContain("merges on green CI regardless of that score");
		expect(body).toContain("no Session Lane handoff was opened");
	});

	test("a session addressee is named as the originating session", () => {
		const body = buildFindingsReturnBundle({
			repo: "acme/app",
			prNumber: 7,
			addressedTo: "Ove Session",
			addressedVia: "session",
			roundsUsed: 10,
			maxRounds: 10,
			headSha: SHA_A,
			score: null,
			findings: [],
		});
		expect(body).toContain("the originating session (Ove Session)");
		expect(body).toContain("None open for scoring");
	});
});
