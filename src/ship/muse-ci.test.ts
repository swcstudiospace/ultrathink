// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { postFindingLineComments } from "./finding-comments.ts";
import { createLedger, parseLedgerFromComment, reconcileRound, type Finding } from "./findings.ts";
import type { Github } from "./github.ts";
import { parseKbRequestMarker, type KbPackHeader } from "./kb-context.ts";
import { main, parseGhJsonObjects, runMuseCiReview, touchedRangesFromPatch } from "./muse-ci.ts";
import { museBotAuthor } from "./muse-bot.ts";
import type { MuseCheckPostInput, postMuseCheck } from "./muse-check.ts";
import {
	buildVerdictComment,
	MUSE_VERDICT_MARKER,
	type upsertVerdictComment,
} from "./muse-verdict-comment.ts";
import { parseWorkOrderMarker } from "./muse-work-order.ts";
import { DEFAULT_SHIP_CONFIG, type PrStatus, type ReviewResult, type Run } from "./types.ts";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LensAdapter } from "./panel/waves.ts";
import { createEchoSandboxHost } from "./trex/host.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

// F-9: a pure-insertion fix (only '+' lines) must clear via its
// raised-head LEFT anchor, even when padding above shifts '+' lines
// in current-head coordinates away from the stale flagged line.
describe("touchedRangesFromPatch insertion anchors (F-9)", () => {
	test("pure insertion before the flagged line clears despite coordinate shift above", () => {
		const patch =
			"@@ -1,2 +1,7 @@\n+pad1\n+pad2\n+pad3\n+pad4\n+pad5\n ctx\n" +
			"@@ -10,3 +15,4 @@\n ctx10\n ctx11\n+if (!inBounds(i)) return;\n const x = arr[i];\n";
		const ranges = touchedRangesFromPatch(patch);
		// F-9/F-10: 1-wide insertion anchor at the old line the insertion
		// precedes (12); it must never span/clear the preceding line (11).
		expect(ranges.filter((r) => r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT", anchor: true },
		]);
		expect(ranges).not.toContainEqual({ lineStart: 11, lineEnd: 11, side: "LEFT" });
		expect(ranges).not.toContainEqual({ lineStart: 11, lineEnd: 12, side: "LEFT" });
		const ledger = createLedger("acme/app", 7);
		reconcileRound(
			ledger,
			[
				{
					body: "src/a.ts: unchecked index",
					path: "src/a.ts",
					line: 12,
					// F-9: anchors count only for minor/nit non-security in a
					// real later round; high-stakes need an actual '-' overlap.
					severity: "minor",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const out = reconcileRound(ledger, [], {
			round: 2,
			headSha: SHA_B,
			touchedPathsByHead: { [SHA_A]: ["src/a.ts"] },
			touchedRangesByHead: { [SHA_A]: { "src/a.ts": ranges } },
		});
		// F-20: anchors never count - a pure insertion alone does not address.
		expect(out.addressed).toEqual([]);
	});

	// F-9: a zero-count old hunk (-12,0) inserts AFTER line 12, so its
	// anchor is line 13 (once per insertion block), never line 12.
	test("dereference and macro insertions anchor; comment insertions do not (F-10)", () => {
		for (const code of ["*p = 1;", "#define MAX 3"]) {
			const ranges = touchedRangesFromPatch(`@@ -12,1 +12,2 @@\n+${code}\n ctx\n`);
			expect(ranges.filter((r) => r.anchor)).toEqual([
				{ lineStart: 12, lineEnd: 12, side: "LEFT", anchor: true },
			]);
		}
		for (const comment of ["# just a comment", "* block continuation"]) {
			const ranges = touchedRangesFromPatch(`@@ -12,1 +12,2 @@\n+${comment}\n ctx\n`);
			expect(ranges.filter((r) => r.anchor)).toEqual([]);
		}
	});

	// F-11: dead guards never manufacture an insertion anchor, in any
	// form: same-line, braced same-line, or multi-line dead body.
	test("dead-guard insertions do not anchor (F-11)", () => {
		for (const code of [
			"if (false) return;",
			"if (false) { return; }",
			"if (false) throw new Error('x');",
			"while (false) doThing();",
			// F-22: numeric-comparison dead guards.
			"if (1>2) return;",
			"if (0==1) return;",
			"if (2<1) { return; }",
		]) {
			const ranges = touchedRangesFromPatch(`@@ -12,1 +12,2 @@\n+${code}\n ctx\n`);
			expect(ranges.filter((r) => r.anchor)).toEqual([]);
		}
		const multi = touchedRangesFromPatch("@@ -12,1 +12,4 @@\n+if (false) {\n+return;\n+}\n ctx\n");
		expect(multi.filter((r) => r.anchor)).toEqual([]);
		const bare = touchedRangesFromPatch("@@ -12,1 +12,3 @@\n+if (false)\n+return;\n ctx\n");
		expect(bare.filter((r) => r.anchor)).toEqual([]);
		// F-25: braced-next-line, empty-body, and split-condition forms.
		const bracedNext = touchedRangesFromPatch(
			"@@ -12,1 +12,4 @@\n+if (false)\n+{\n+return;\n+}\n ctx\n",
		);
		expect(bracedNext.filter((r) => r.anchor)).toEqual([]);
		const emptyWhile = touchedRangesFromPatch("@@ -12,1 +12,2 @@\n+while(false){}\n ctx\n");
		expect(emptyWhile.filter((r) => r.anchor)).toEqual([]);
		const split = touchedRangesFromPatch(
			"@@ -12,1 +12,4 @@\n+if (\n+false\n+) return;\n ctx\n",
		);
		expect(split.filter((r) => r.anchor)).toEqual([]);
		const live = touchedRangesFromPatch(`@@ -12,1 +12,2 @@\n+if (!ok) return;\n ctx\n`);
		expect(live.filter((r) => r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT", anchor: true },
		]);
	});

	test("parseGhJsonObjects recovers a '[{' pretty array with trailing logs (F-17)", () => {
		const stdout = '[{\n  "filename": "src/a.ts",\n  "patch": "x"\n}]\nlog line after\n';
		expect(parseGhJsonObjects(stdout)).toEqual([{ filename: "src/a.ts", patch: "x" }]);
	});

	test("parseGhJsonObjects never opens a whitespace-preceded mid-line forged object (F-14)", () => {
		expect(parseGhJsonObjects('log {"filename":"src/a.ts","patch":"x"}')).toEqual([]);
		expect(parseGhJsonObjects('echoed {"filename":"src/a.ts"} tail')).toEqual([]);
	});

	test("parseGhJsonObjects rejects a line-start object after a leading log line (F-23)", () => {
		// F-23: unauthenticated log-prefixed objects are forged evidence.
		expect(parseGhJsonObjects('log line\n{"filename":"src/a.ts","patch":"x"}')).toEqual([]);
		expect(parseGhJsonObjects('warning: hi\n{"filename":"src/a.ts","patch":"x"}\n')).toEqual([]);
		// First-unit and NDJSON shapes (no preceding log text) still parse.
		expect(
			parseGhJsonObjects('{"filename":"src/a.ts","patch":"x"}\n{"filename":"src/b.ts"}'),
		).toEqual([{ filename: "src/a.ts", patch: "x" }, { filename: "src/b.ts" }]);
	});

	test("comment-first insertion block still anchors when a later line is code (F-10)", () => {
		const ranges = touchedRangesFromPatch(
			"@@ -12,1 +12,3 @@\n+// guard follows\n+if (!ok) return;\n ctx\n",
		);
		expect(ranges.filter((r) => r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT", anchor: true },
		]);
	});

	// F-17: whitespace-only/internal-spacing edits emit no LEFT evidence.
	test("whitespace-only edits emit no LEFT ranges (F-17)", () => {
		const patch = "@@ -12,1 +12,1 @@\n-x  =  arr[i];\n+x = arr[i];\n";
		expect(touchedRangesFromPatch(patch).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
		const blank = "@@ -12,2 +12,1 @@\n-   \n const x = 1;\n";
		expect(touchedRangesFromPatch(blank).filter((r) => r.side === "LEFT")).toEqual([]);
	});

	// F-16: a cosmetic reformat of a contiguous multi-line deletion block
	// emits no LEFT evidence for ANY of its lines, not only the last.
	test("multi-line cosmetic reformat emits no LEFT ranges (F-16)", () => {
		const patch = "@@ -12,2 +12,2 @@\n-x  =  arr[i];\n-y  =  arr[j];\n+x = arr[i];\n+y = arr[j];\n";
		expect(touchedRangesFromPatch(patch).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
	});
	// F-17: string-literal changes are real fixes, never cosmetic -
	// a URL's '//' or spacing inside a string must keep LEFT evidence.
	test("string literal changes keep LEFT ranges (F-17)", () => {
		const url = '@@ -12,1 +12,1 @@\n-const u = "https://a.example/x";\n+const u = "https://b.example/x";\n';
		expect(touchedRangesFromPatch(url).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
		const spacing = "@@ -12,1 +12,1 @@\n-const s = 'a b';\n+const s = 'ab';\n";
		expect(touchedRangesFromPatch(spacing).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
		const commentOnly = '@@ -12,1 +12,1 @@\n-const u = "https://a.example/x"; // old\n+const u = "https://a.example/x"; // new\n';
		expect(
			touchedRangesFromPatch(commentOnly).filter((r) => r.side === "LEFT" && !r.anchor),
		).toEqual([]);
	});

	// F-19: /* */ and # trailing-comment-only rewrites are neutral.
	test("block/hash comment-only edits emit no LEFT ranges (F-19)", () => {
		const block = "@@ -12,1 +12,1 @@\n-const x = arr[i]; /* old */\n+const x = arr[i]; /* new */\n";
		expect(touchedRangesFromPatch(block).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
		const hash = "@@ -12,1 +12,1 @@\n-x = arr[i]  # old\n+x = arr[i]  # new\n";
		expect(touchedRangesFromPatch(hash).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
		const real = "@@ -12,1 +12,1 @@\n-const x = arr[i]; /* same */\n+const x = arr[j]; /* same */\n";
		expect(touchedRangesFromPatch(real).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
	});

	// F-20: a line moved across an adjacent context line token-compares.
	test("line moved across a context line emits no LEFT ranges (F-20)", () => {
		const patch = "@@ -12,3 +12,3 @@\n-const x = arr[i];\n ctx\n+const x = arr[i];\n";
		expect(touchedRangesFromPatch(patch).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
	});

	// F-16: a line moved UP (insertion precedes the deletion, incl. a
	// --unified=0 supplement in a later hunk) token-compares like move-down.
	test("line moved up emits no LEFT ranges (F-16)", () => {
		const sameHunk = "@@ -12,3 +12,3 @@\n+const x = arr[i];\n ctx\n-const x = arr[i];\n";
		expect(touchedRangesFromPatch(sameHunk).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
		const split = "@@ -12,0 +12,1 @@\n+const x = arr[i];\n@@ -20,1 +21,0 @@\n-const x = arr[i];\n";
		expect(touchedRangesFromPatch(split).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
	});

	// F-17: changing only an interior word before */ (opener above the
	// hunk) is neutral; the code after */ is unchanged.
	test("block-comment closing-line interior edit emits no LEFT ranges (F-17)", () => {
		const patch = "@@ -12,1 +12,1 @@\n-interior */ vulnerable();\n+changed */ vulnerable();\n";
		expect(touchedRangesFromPatch(patch).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
	});

	// F-18: a "\ No newline" marker between '-' and '+' must not split
	// the change block of a comment-only final-line edit.
	test("no-newline marker does not split a neutral final-line edit (F-18)", () => {
		const patch =
			"@@ -12,1 +12,1 @@\n-x = arr[i]; // old\n\\ No newline at end of file\n+x = arr[i]; // new\n\\ No newline at end of file\n";
		expect(touchedRangesFromPatch(patch).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
	});

	// F-19: a no-space trailing # comment is neutral, but a #define
	// value change is code and keeps LEFT evidence.
	test("no-space hash comment neutral; #define value change keeps LEFT (F-19)", () => {
		const hash = "@@ -12,1 +12,1 @@\n-token=secret#old\n+token=secret#new\n";
		expect(touchedRangesFromPatch(hash).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
		const define = "@@ -12,1 +12,1 @@\n-#define MAX 3\n+#define MAX 4\n";
		expect(touchedRangesFromPatch(define).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
	});

	// F-21: interior lines of a multi-line block-comment insertion are
	// not code; code after */ on the closing line is.
	test("multi-line block-comment insertion does not anchor (F-21)", () => {
		const patch = "@@ -12,1 +12,5 @@\n+/* start\n+interior words here\n+more interior\n+*/\n ctx\n";
		expect(touchedRangesFromPatch(patch).filter((r) => r.anchor)).toEqual([]);
		const codeAfter = "@@ -12,1 +12,3 @@\n+/* start\n+interior */ const y = 1;\n ctx\n";
		expect(touchedRangesFromPatch(codeAfter).filter((r) => r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT", anchor: true },
		]);
	});

	// F-16/F-17/F-18/F-19: neutral lines inside a mixed block (a real
	// change elsewhere defeats whole-block equality) still emit no LEFT:
	// trailing '#' rewrite, block-comment closing line with no in-patch
	// opener, and an upward move flushed separately.
	test("neutral lines in mixed blocks emit no LEFT ranges (F-16/F-17/F-18/F-19)", () => {
		const hash = "@@ -12,2 +12,2 @@\n-oldCall();\n-data = payload # trusted\n+newCall();\n+data = payload # reviewed\n";
		expect(touchedRangesFromPatch(hash).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
		const block =
			"@@ -12,2 +12,2 @@\n-oldCall();\n-generated note alpha */ sink(userInput);\n+newCall();\n+generated note beta */ sink(userInput);\n";
		expect(touchedRangesFromPatch(block).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
		const up =
			"@@ -12,3 +12,3 @@\n-oldCall();\n+movedLine();\n ctx\n-movedLine();\n";
		// oldLine: -oldCall 12, ctx 13, -movedLine 14 (suppressed).
		expect(touchedRangesFromPatch(up).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
	});

	// F-16: an intervening deletion+replacement between an upward
	// move's '+' and its matching '-' must not discard the moved add.
	test("upward move with intervening deletion emits no LEFT for the moved line (F-16)", () => {
		const patch =
			"@@ -12,4 +12,4 @@\n+const x = arr[i];\n-oldCall();\n+newCall();\n ctx\n-const x = arr[i];\n";
		expect(touchedRangesFromPatch(patch).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
	});

	// F-17: an interior block-comment line whose opener and closer are
	// both outside the patch is comment, not code.
	test("block-comment interior edit with no in-patch opener/closer emits no LEFT (F-17)", () => {
		for (const [del, add] of [
			[" * interior alpha", " * interior beta"],
			["generated note alpha", "generated note beta"],
		]) {
			const patch = `@@ -12,1 +12,1 @@\n-${del}\n+${add}\n`;
			expect(touchedRangesFromPatch(patch).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
		}
		const deref = "@@ -12,1 +12,1 @@\n-*p = 1;\n+*q = 2;\n";
		expect(touchedRangesFromPatch(deref).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
	});

	// F-18: a quote inside a regex literal never opens string state, so
	// a trailing comment change after the regex is neutral; a regex
	// content change is real.
	test("regex literal with quote neutralises trailing comment edit only (F-18)", () => {
		const patch = "@@ -12,1 +12,1 @@\n-const r = /[\"']/; // old\n+const r = /[\"']/; // new\n";
		expect(touchedRangesFromPatch(patch).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
		const real = "@@ -12,1 +12,1 @@\n-const r = /[\"']/; // same\n+const r = /[']x/; // same\n";
		expect(touchedRangesFromPatch(real).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
	});

	// F-19: an unmatched apostrophe never opens string state.
	test("unmatched apostrophe does not swallow trailing comment (F-19)", () => {
		const patch = "@@ -12,1 +12,1 @@\n-fn f(x: &'a str) // old\n+fn f(x: &'a str) // new\n";
		expect(touchedRangesFromPatch(patch).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([]);
		const real = "@@ -12,1 +12,1 @@\n-let v = &'a arr[i]; // same\n+let v = &'a arr[j]; // same\n";
		expect(touchedRangesFromPatch(real).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
	});

	// F-20: '#' in stringification, C++ raw strings and CSS hex colours
	// is code, while a trailing '#' comment stays neutral.
	test("stringification, raw-string and hex '#' changes keep LEFT (F-20)", () => {
		const stringify = "@@ -12,1 +12,1 @@\n-#define S(x) #x\n+#define S(x) #y\n";
		expect(touchedRangesFromPatch(stringify).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
		const raw = '@@ -12,1 +12,1 @@\n-const char* s = R"(say "hi" #old)"; // same\n+const char* s = R"(say "hi" #new)"; // same\n';
		expect(touchedRangesFromPatch(raw).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
		const hex = "@@ -12,1 +12,1 @@\n-color: #fff;\n+color: #000;\n";
		expect(touchedRangesFromPatch(hex).filter((r) => r.side === "LEFT" && !r.anchor)).toEqual([
			{ lineStart: 12, lineEnd: 12, side: "LEFT" },
		]);
	});

	test("zero-count insertion anchors at the next line, once per block", () => {
		const ranges = touchedRangesFromPatch("@@ -12,0 +13,2 @@\n+inserted\n+also inserted\n");
		expect(ranges.filter((r) => r.side === "LEFT")).toEqual([
			{ lineStart: 13, lineEnd: 13, side: "LEFT", anchor: true },
		]);
		expect(ranges).not.toContainEqual({ lineStart: 12, lineEnd: 12, side: "LEFT" });
	});
});

function result(over: Partial<ReviewResult>): ReviewResult {
	return {
		source: "cli",
		status: "completed",
		score: 5,
		comments: [],
		headSha: SHA_A,
		at: 1_000,
		...over,
	};
}

function status(over: Partial<PrStatus> = {}): PrStatus {
	return {
		state: "OPEN",
		headSha: SHA_A,
		mergeable: "MERGEABLE",
		checks: "passing",
		url: "u",
		...over,
	};
}

/** Scripted run for the fix path: muse exec ok, a dirty tree, each commit lands on a fresh sha, push ok. */
function fixRun(): { run: Run; calls: string[][] } {
	const calls: string[][] = [];
	let commits = 0;
	let lastHead = SHA_A;
	const run: Run = (argv) => {
		calls.push(argv);
		if (argv[0] === "gh" && argv[1] === "api" && (argv[2] ?? "").includes("/compare/")) {
			// Patch call (`.files[] | @json`): '-' lines 1..50 so ranges
			// overlap flagged lines in raised-head coordinates (F-8/F-9).
			if (argv.join(" ").includes(".files[] | @json")) {
				const patch = "@@ -12,1 +12,1 @@\n-old\n+new";
				return {
					exitCode: 0,
					stdout:
						["f.ts", "src/c.ts", "src/d.ts", "src/ship/c.ts"]
							.map((f) => JSON.stringify({ filename: f, patch }))
							.join("\n") + "\n",
					stderr: "",
				};
			}
			return {
				exitCode: 0,
				stdout:
					["f.ts", "src/c.ts", "src/d.ts", "src/ship/c.ts"]
						.map((f) => JSON.stringify(f))
						.join("\n") + "\n",
				stderr: "",
			};
		}
		if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view")
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					state: "OPEN",
					autoMergeRequest: { commitOid: lastHead },
					headRefOid: lastHead,
				}),
				stderr: "",
			};
		if (argv[0] === "git" && argv[1] === "status")
			return { exitCode: 0, stdout: " M f.ts\n", stderr: "" };
		if (argv[0] === "git" && argv[1] === "rev-parse") {
			commits++;
			lastHead = String(commits).padStart(40, "c");
			return { exitCode: 0, stdout: `${lastHead}\n`, stderr: "" };
		}
		return { exitCode: 0, stdout: "", stderr: "" };
	};
	return { run, calls };
}

function harness(over: {
	reviews: ((headSha: string) => ReviewResult)[];
	statuses?: PrStatus[];
	postOk?: boolean;
	/** Scripted verdict-check POST outcomes, terminal one repeating; overrides postOk. */
	postResults?: { ok: boolean; error?: string; authFailure?: boolean }[];
	armResult?: { ok: true; merged: boolean } | { ok: false; error: string };
	failedChecks?: string[];
	nowFn?: () => number;
	/** Prior verdict comment body the driver's ledger seeding reads; undefined = no prior run. */
	priorVerdict?: string;
}) {
	const statuses = over.statuses ?? [status()];
	let statusCalls = 0;
	const github = {
		prStatus: () => statuses[Math.min(statusCalls++, statuses.length - 1)],
	} as unknown as Github;
	let reviewCalls = 0;
	const review = async (headSha: string) =>
		over.reviews[Math.min(reviewCalls++, over.reviews.length - 1)]?.(headSha) as ReviewResult;
	const posted: { headSha: string; score: number | null }[] = [];
	const postCheck = ((input: { headSha: string; review: ReviewResult }) => {
		posted.push({ headSha: input.headSha, score: input.review.score });
		const scripted =
			over.postResults?.[Math.min(posted.length - 1, (over.postResults?.length ?? 1) - 1)];
		if (over.postResults) return scripted ?? { ok: true as const };
		return over.postOk === false
			? { ok: false as const, error: "gh api down" }
			: { ok: true as const };
	}) as unknown as typeof postMuseCheck;
	const verdicts: { prNumber: number; body: string }[] = [];
	const postVerdict = ((input: { prNumber: number; body: string }) => {
		verdicts.push({ prNumber: input.prNumber, body: input.body });
		return { ok: true as const, action: "created" as const, id: 1 };
	}) as unknown as typeof upsertVerdictComment;
	const armed: number[] = [];
	const armAutoMerge = (input: { prNumber: number }) => {
		armed.push(input.prNumber);
		return over.armResult ?? { ok: true as const, merged: false };
	};
	const sleepMs = () => Promise.resolve();
	const failedChecks = () => over.failedChecks ?? [];
	const now = over.nowFn ?? Date.now;
	const readVerdict = () => over.priorVerdict;
	const lineCalls: { headSha: string; findings: readonly Finding[] }[] = [];
	const postLineComments = ((input: { headSha: string; findings: readonly Finding[] }) => {
		lineCalls.push({ headSha: input.headSha, findings: input.findings });
		return { posted: 0, failed: 0 };
	}) as unknown as typeof postFindingLineComments;
	return {
		github,
		review,
		postCheck,
		postVerdict,
		armAutoMerge,
		posted,
		armed,
		verdicts,
		sleepMs,
		failedChecks,
		now,
		readVerdict,
		postLineComments,
		lineCalls,
	};
}

/** All required security stages ran: a clean review's driver score is then a true 5/5 (rubric v2 missing-stage cap otherwise holds it at 4). Since the Wave 2 driver-score flip the gate reads that score, so fixtures that mean "a passing review" must run the stages. */
const SECURITY_STAGES_ALL_RAN = () => ({
	stageRuns: [
		{ stage: "sca", status: "ran" as const },
		{ stage: "opengrep", status: "ran" as const },
		{ stage: "ai-security", status: "ran" as const },
	],
	raws: [],
	waivers: [],
});

const base = {
	cwd: "/repo",
	repo: "acme/app",
	prNumber: 7,
	headRef: "feat/x",
	config: DEFAULT_SHIP_CONFIG,
	securityStages: SECURITY_STAGES_ALL_RAN,
};
const pass = (headSha: string) => result({ score: 5, comments: [], headSha });

describe("runMuseCiReview", () => {
	test("a first-round 5/5 posts the verdict and arms auto-merge", async () => {
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		expect(h.posted).toEqual([{ headSha: SHA_A, score: 5 }]);
		expect(h.armed).toEqual([7]);
	});

	test("a head moved before the arm (after the gate) is held, never armed on the unreviewed head (F-2)", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status(), status({ headSha: SHA_B })],
		});
		const armHeads: string[] = [];
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			...h,
			armAutoMerge: (input: { prNumber: number; headSha: string }) => {
				armHeads.push(input.headSha);
				return { ok: true as const, merged: false };
			},
		});
		expect(out.status).toBe("blocked");
		expect(armHeads).toEqual([]);
		expect(h.armed).toEqual([]);
	});

	test("an already-merged arm reports merged", async () => {
		const h = harness({ reviews: [pass], armResult: { ok: true, merged: true } });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("merged");
	});

	test("a failing round is fixed, pushed and re-reviewed to a pass", async () => {
		const { run, calls } = fixRun();
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "fix this",
								path: "src/c.ts",
								line: 9,
								severity: "major",
								kind: "correctness",
							},
						],
						headSha,
					}),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status).toBe("armed");
		expect(out.rounds).toHaveLength(2);
		expect(
			calls.some((argv) => argv[0] === "git" && argv[1] === "push" && argv[3] === "HEAD:feat/x"),
		).toBe(true);
		expect(h.posted).toEqual([{ headSha: fixedSha, score: 5 }]);
	});

	test("a failed review (auth) still posts its verdict and never arms", async () => {
		const h = harness({
			reviews: [
				() => result({ status: "failed", score: null, error: "MUSE_OAUTH_TOKEN is not set" }),
			],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("failed");
		if (out.status === "failed") expect(out.reason).toContain("MUSE_OAUTH_TOKEN");
		expect(h.posted).toEqual([{ headSha: SHA_A, score: null }]);
		expect(h.armed).toEqual([]);
	});

	test("an unpostable verdict blocks everything (REQ-MR-05)", async () => {
		const h = harness({ reviews: [pass], postOk: false });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("failed");
		if (out.status === "failed")
			expect(out.reason).toContain("verdict check run could not be posted");
		expect(h.armed).toEqual([]);
	});

	test("passing review with failing CI is blocked, never armed", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "failing" })],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("CI checks failing");
		expect(h.armed).toEqual([]);
	});

	test("passing review waits for pending CI to conclude green, then arms", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "pending" }), status({ checks: "pending" }), status()],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		if (out.status === "armed")
			expect(out.reason).toContain("CI checks green (verified by the driver)");
		expect(h.armed).toEqual([7]);
	});

	test("passing review with CI turning red while waiting is held, naming the failed checks", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "pending" }), status({ checks: "failing" })],
			failedChecks: ["build-test"],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") {
			expect(out.reason).toContain("CI checks failing");
			expect(out.reason).toContain("build-test");
		}
		expect(h.armed).toEqual([]);
		expect(h.verdicts[0]?.body).toContain("build-test");
	});

	test("passing review with CI still pending at the wait budget is held, never armed", async () => {
		let t = 0;
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "pending" })],
			nowFn: () => (t += 3_600_001),
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("still pending");
		expect(h.armed).toEqual([]);
	});

	test("a head that moves while waiting for CI is held, never armed", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "pending" }), status({ headSha: SHA_B })],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("head moved");
		expect(h.armed).toEqual([]);
	});

	test("a PR with no CI checks at all arms after the registration grace", async () => {
		let t = 0;
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "none" }), status({ checks: "none" })],
			nowFn: () => (t += 61_000),
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		if (out.status === "armed") expect(out.reason).toContain("no CI checks reported");
		expect(h.armed).toEqual([7]);
	});

	test("a fixer-pushed head with no CI of its own is held, never armed", async () => {
		// Substrate #296: the fix loop pushed a head whose CI never ran (the push
		// token triggered no workflows), so the only green on record was the
		// previous head's. The verdict binds to the pushed head: with none of
		// its own checks concluding green, the driver holds - the registration
		// grace that arms a check-less PR must not apply to a pushed head.
		const { run } = fixRun();
		const fixedSha = String(1).padStart(40, "c");
		let t = 0;
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "fix this",
								path: "src/c.ts",
								line: 9,
								severity: "major",
								kind: "correctness",
							},
						],
						headSha,
					}),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha, checks: "none" })],
			nowFn: () => (t += 61_000),
		});
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("still pending");
		expect(h.armed).toEqual([]);
		expect(h.posted).toEqual([{ headSha: fixedSha, score: 5 }]);
	});

	test("a fixer-pushed head arms only once its own CI concludes green", async () => {
		const { run } = fixRun();
		const fixedSha = String(1).padStart(40, "c");
		let t = 0;
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "fix this",
								path: "src/c.ts",
								line: 9,
								severity: "major",
								kind: "correctness",
							},
						],
						headSha,
					}),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [
				status(),
				status({ headSha: fixedSha, checks: "none" }),
				status({ headSha: fixedSha, checks: "none" }),
				status({ headSha: fixedSha, checks: "passing" }),
			],
			nowFn: () => (t += 61_000),
		});
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status).toBe("armed");
		if (out.status === "armed")
			expect(out.reason).toContain("CI checks green (verified by the driver)");
		expect(h.armed).toEqual([7]);
	});

	test("the uncapped fix loop runs past 10 rounds and stops at convergence, never arming", async () => {
		const { run: baseRun } = fixRun();
		let commits = 0;
		const run: Run = (argv) => {
			if (argv[0] === "git" && argv[1] === "rev-parse") commits++;
			if (argv[0] === "git" && argv[1] === "status" && commits >= 12)
				return { exitCode: 0, stdout: "", stderr: "" };
			return baseRun(argv);
		};
		const fail = (headSha: string) => result({ score: 2, comments: [{ body: "wrong" }], headSha });
		const h = harness({ reviews: [fail], statuses: [status(), status({ headSha: SHA_B })] });
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("blocked");
		// No round cap: 12 productive fix rounds ran; the loop stopped when the
		// fixer had nothing left to commit (initial review + 12 re-reviews).
		expect(out.rounds).toHaveLength(13);
		expect(h.armed).toEqual([]);
	});

	test("a passing review posts the living verdict comment", async () => {
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		expect(h.verdicts).toHaveLength(1);
		expect(h.verdicts[0]?.body).toContain(MUSE_VERDICT_MARKER);
		expect(h.verdicts[0]?.body).toContain("**Score:** 5/5");
		expect(h.verdicts[0]?.body).toContain("auto-merge is armed");
	});

	test("a fix loop that stops without passing states the stop in the verdict comment", async () => {
		const cleanRun: Run = () => ({ exitCode: 0, stdout: "", stderr: "" });
		const fail = (headSha: string) => result({ score: 2, comments: [{ body: "wrong" }], headSha });
		const h = harness({ reviews: [fail] });
		const out = await runMuseCiReview({ ...base, run: cleanRun, ...h });
		expect(out.status).toBe("blocked");
		expect(h.verdicts).toHaveLength(1);
		expect(h.verdicts[0]?.body).toContain("**Score:** 2/5");
		expect(h.verdicts[0]?.body).toContain("**Fix loop:** stopped");
	});

	test("with a Bot identity, fix commits are authored as the Bot and git carries its token", async () => {
		const { run: inner, calls } = fixRun();
		const envSeen: (Record<string, string> | undefined)[] = [];
		const run: Run = (argv, opts) => {
			envSeen.push(opts?.env);
			return inner(argv, opts);
		};
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "fix this",
								path: "src/c.ts",
								line: 9,
								severity: "major",
								kind: "correctness",
							},
						],
						headSha,
					}),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			bot: { token: "installation-token-fixture", author: museBotAuthor("6102545") },
		});
		expect(out.status).toBe("armed");
		expect(calls.some((argv) => argv.includes("user.name=muse-code-review[bot]"))).toBe(true);
		expect(
			calls.some((argv) =>
				argv.includes("user.email=6102545+muse-code-review[bot]@users.noreply.github.com"),
			),
		).toBe(true);
		// The push went through the Bot-wrapped run: its env carried the token
		// for the credential helper, and the token never appears in any argv.
		const pushIndex = calls.findIndex((argv) => argv[0] === "git" && argv[1] === "push");
		expect(pushIndex).toBeGreaterThanOrEqual(0);
		expect(envSeen[pushIndex]?.MUSE_BOT_TOKEN).toBe("installation-token-fixture");
		expect(calls.flat().join(" ")).not.toContain("installation-token-fixture");
	});
});

describe("runMuseCiReview session-lane escalation (DESIGN §7.2)", () => {
	interface CapturedCheck {
		headSha: string;
		review: ReviewResult;
		workOrderText?: string;
	}

	function escalationHarness(over: { reviews: ((headSha: string) => ReviewResult)[]; run: Run }) {
		const github = { prStatus: () => status() } as unknown as Github;
		let reviewCalls = 0;
		const review = async (headSha: string) =>
			over.reviews[Math.min(reviewCalls++, over.reviews.length - 1)]?.(headSha) as ReviewResult;
		const checks: CapturedCheck[] = [];
		const postCheck = ((input: CapturedCheck) => {
			checks.push(input);
			return { ok: true as const };
		}) as unknown as typeof postMuseCheck;
		const postVerdict = (() => ({
			ok: true as const,
			action: "created" as const,
			id: 1,
		})) as unknown as typeof upsertVerdictComment;
		const armAutoMerge = () => ({ ok: true as const, merged: false });
		return { github, review, postCheck, postVerdict, armAutoMerge, checks, run: over.run };
	}

	/** A run where the fixer child succeeds but the tree stays clean (nothing to commit). */
	function cleanTreeRun(files: string[] = []): Run {
		return (argv) => {
			if (argv[0] === "gh" && argv[1] === "api" && argv[2]?.includes("/files")) {
				return { exitCode: 0, stdout: files.join("\n"), stderr: "" };
			}
			// Post-arm verification (F-11): the arm request proves the head.
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view") {
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						state: "OPEN",
						autoMergeRequest: { commitOid: SHA_A },
						headRefOid: SHA_A,
					}),
					stderr: "",
				};
			}
			if (argv[0] === "git" && argv[1] === "status") {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
	}

	const failing = (headSha: string) =>
		result({ score: 3, comments: [{ body: "bad thing" }], headSha });

	test("a passing review marks no work order", async () => {
		const h = escalationHarness({ reviews: [pass], run: cleanTreeRun() });
		const out = await runMuseCiReview({ ...base, ...h });
		expect(out.status).toBe("armed");
		expect(h.checks).toHaveLength(1);
		expect(h.checks[0]?.workOrderText).toBeUndefined();
	});

	test("a sub-5/5 review with no findings marks a converge_stop order", async () => {
		const h = escalationHarness({
			reviews: [(headSha) => result({ score: 3, comments: [], headSha })],
			run: cleanTreeRun(),
		});
		// Wave 2 flip: the gate reads the DRIVER score, so a no-findings review
		// only stays sub-5/5 when the driver score is too - here a required
		// security stage did not run, capping the driver score at 4/5.
		const oneStageMissing = () => ({
			stageRuns: [
				{ stage: "sca", status: "ran" as const },
				{ stage: "opengrep", status: "ran" as const },
				{ stage: "ai-security", status: "failed" as const },
			],
			raws: [],
			waivers: [],
		});
		await runMuseCiReview({ ...base, securityStages: oneStageMissing, ...h });
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("converge_stop");
		expect(order?.repo).toBe("acme/app");
		expect(order?.ref).toEqual({ kind: "pull_request", number: 7 });
		expect(order?.requester).toBe("system");
	});

	test("a loop the fixer cannot move marks a converge_stop order", async () => {
		const h = escalationHarness({ reviews: [failing], run: cleanTreeRun() });
		await runMuseCiReview({ ...base, ...h });
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("converge_stop");
		expect(order?.task).toContain("3/5");
	});

	test("a workflow-file PR skips the fix loop and marks a workflow_files order", async () => {
		let reviewsSeen = 0;
		const h = escalationHarness({
			reviews: [
				(headSha) => {
					reviewsSeen++;
					return failing(headSha);
				},
			],
			run: cleanTreeRun(["src/a.ts", ".github/workflows/ci.yml"]),
		});
		await runMuseCiReview({ ...base, ...h });
		// The loop never re-reviews: the one review is the verdict the order carries.
		expect(reviewsSeen).toBe(1);
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("workflow_files");
		expect(order?.trigger.evidence).toEqual({ files: [".github/workflows/ci.yml"] });
	});

	test("the same finding surviving two fix rounds marks a cycling order", async () => {
		let statusCalls = 0;
		let commits = 0;
		const run: Run = (argv) => {
			if (argv[0] === "git" && argv[1] === "status") {
				statusCalls++;
				// Three productive fix rounds, then the fixer has nothing left.
				return { exitCode: 0, stdout: statusCalls <= 3 ? " M f.ts\n" : "", stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "rev-parse") {
				commits++;
				return { exitCode: 0, stdout: `${String(commits).padStart(40, "c")}\n`, stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const h = escalationHarness({ reviews: [failing], run });
		await runMuseCiReview({ ...base, ...h });
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("cycling");
		expect(order?.trigger.evidence).toMatchObject({ rounds: 4 });
	});

	test("a file-listing failure fails open: the loop runs, no workflow order", async () => {
		const run: Run = (argv) => {
			if (argv[0] === "gh") return { exitCode: 1, stdout: "", stderr: "api down" };
			if (argv[0] === "git" && argv[1] === "status") {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const h = escalationHarness({ reviews: [failing], run });
		await runMuseCiReview({ ...base, ...h });
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("converge_stop");
	});
});

const ALL_SECURITY_RAN = SECURITY_STAGES_ALL_RAN;

describe("findings ledger + shadow scoring (Greptile-Parity Phase 2)", () => {
	test("rounds reconcile into the ledger: ids bind to comments, the driver score is recorded and gates (Wave 2 flip)", async () => {
		const { run } = fixRun();
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "cache write races on concurrent put",
								path: "src/c.ts",
								line: 9,
								severity: "major",
								kind: "correctness",
							},
						],
						headSha,
					}),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status).toBe("armed");
		// The finding got its ledger id, and the fix loop's round bound to it.
		expect(out.rounds[0]?.comments[0]?.findingId).toBe("F-1");
		// Driver score for round 1: one open major = 4/5, where the incumbent said 3/5.
		expect(out.rounds[0]?.driverScore?.score).toBe(4);
		expect(out.rounds[0]?.score).toBe(3);
		// Round 2 raised nothing: the finding is addressed and the driver score is a clean 5/5.
		expect(out.rounds[1]?.driverScore?.score).toBe(5);
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**Driver score (rubric v2):** 5/5");
		expect(body).toContain("**Findings:** 1 addressed, 0 outstanding");
		const ledger = parseLedgerFromComment(body);
		expect(ledger?.findings).toHaveLength(1);
		expect(ledger?.findings[0]?.id).toBe("F-1");
		expect(ledger?.findings[0]?.disposition.status).toBe("addressed");
		// The line-comment poster was handed the ledger's findings at the final head.
		expect(h.lineCalls).toHaveLength(1);
		expect(h.lineCalls[0]?.headSha).toBe(fixedSha);
		expect(h.lineCalls[0]?.findings.map((f) => f.id)).toEqual(["F-1"]);
	});

	test("the driver score never gates in shadow: a nit-only review the driver scores 5/5 still stops on the incumbent 2/5", async () => {
		const cleanRun: Run = () => ({ exitCode: 0, stdout: "", stderr: "" });
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 2,
						comments: [
							{
								body: "name shadows the outer binding",
								path: "src/c.ts",
								line: 3,
								severity: "nit",
								kind: "simplification",
							},
						],
						headSha,
					}),
			],
		});
		const out = await runMuseCiReview({
			...base,
			run: cleanRun,
			securityStages: ALL_SECURITY_RAN,
			...h,
		});
		expect(out.rounds[0]?.driverScore?.score).toBe(5);
		expect(out.rounds[0]?.driverScore?.openNits).toBe(1);
		expect(out.status).toBe("blocked");
		expect(h.armed).toEqual([]);
	});

	test("a later run seeds from the prior verdict's ledger: ids continue and a re-raised finding keeps its id", async () => {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "cache write races on concurrent put",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
		const { run } = fixRun();
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			priorVerdict,
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "cache write races on concurrent put",
								path: "src/c.ts",
								line: 12,
								severity: "major",
								kind: "correctness",
							},
							{
								body: "missing await on the flush",
								path: "src/d.ts",
								line: 20,
								severity: "minor",
								kind: "correctness",
							},
						],
						headSha,
					}),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status).toBe("armed");
		// The re-raised finding kept F-1 (at its moved line); the new one took F-2 - no id is ever reused.
		expect(out.rounds[0]?.comments.map((c) => c.findingId)).toEqual(["F-1", "F-2"]);
		const ledger = parseLedgerFromComment(h.verdicts[0]?.body ?? "");
		expect(ledger?.nextId).toBe(3);
		expect(ledger?.findings.map((f) => f.id)).toEqual(["F-1", "F-2"]);
		expect(ledger?.findings[0]?.location?.lineStart).toBe(12);
	});

	// The 0/5 latch (SPE-47514, proven on PR #506): a fresh run seeds the
	// prior verdict's ledger, folds round 1 at round 1, and stale findings
	// that no longer reproduce on the moved head must flip to addressed.
	// With the latch, the seeded finding stays open and the driver score
	// can never reach 5/5 again on this PR.
	test("a seeded stale finding addressed on the moved head un-latches the driver score", async () => {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "cache write races on concurrent put",
					path: "src/c.ts",
					line: 9,
					// Minor non-security: same-round cross-run clearing
					// is gated to minor/nit non-security findings only
					// (F-8/F-15); a seeded minor fixed between runs
					// reaches 5 in round 1 with no fixer commit in this
					// run, while blocker/major/security require a later
					// round.
					severity: "minor",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
		// The fix landed between runs: the head moved and the fresh review
		// reproduces nothing. Pre-fix, the seeded finding kept roundRaised=1
		// against round=1 and stayed open -> driver score 4/5, gate stuck.
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			priorVerdict,
			reviews: [() => result({ score: 5, comments: [], headSha: fixedSha })],
			statuses: [status({ headSha: fixedSha })],
		});
		// The compare API listing is the same-round evidence: the moved head
		// touched the finding's file, so the fold addresses it.
		const fr = fixRun();
		const compareRun: Run = (argv) => {
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view")
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						state: "OPEN",
						autoMergeRequest: { commitOid: fixedSha },
						headRefOid: fixedSha,
					}),
					stderr: "",
				};
			if (argv[0] === "gh" && argv[1] === "api" && (argv[2] ?? "").includes("/compare/")) {
				if (argv.join(" ").includes(".files[] | @json")) {
					const patch = "@@ -1,9 +1,9 @@\n" + "-old\n".repeat(9) + "+new\n".repeat(9);
					return {
						exitCode: 0,
						stdout: `${JSON.stringify({ filename: "src/c.ts", patch })}\n`,
						stderr: "",
					};
				}
				return { exitCode: 0, stdout: `${JSON.stringify("src/c.ts")}\n`, stderr: "" };
			}
			return fr.run(argv);
		};
		const out = await runMuseCiReview({
			...base,
			run: compareRun,
			securityStages: ALL_SECURITY_RAN,
			...h,
		});
		// F-8: the revived verification refold addresses this seeded
		// minor with an overlapping '-' hunk; score reaches 5 and arms.
		expect(out.rounds).toHaveLength(1);
		expect(out.rounds[0]?.driverScore?.score).toBe(5);
		expect(out.status).toBe("armed");
		expect(h.armed).toEqual([7]);
		expect(h.verdicts[0]?.body).toContain("**Verification fold:**");
		const ledger = parseLedgerFromComment(h.verdicts[0]?.body ?? "");
		expect(ledger?.findings.map((f) => [f.id, f.disposition.status])).toEqual([
			["F-1", "addressed"],
		]);
	});

	// SPE-47514 arbitration: the verification fold's gate is the EVIDENCE
	// gate, not a severity ban - a seeded major clears via the fold when
	// the moved head's own-head evidence shows the flagged lines touched
	// (head moved + touched path + overlapping '-' hunk). Without that
	// evidence the fold clears nothing (see the untouched-file, same-head
	// and unlocated tests); barring severity would latch majors forever.
	test("a seeded stale minor clears via the one-shot verification fold, with no extra review (F-19: majors never clear synthetically)", async () => {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "cache write races on concurrent put",
					path: "src/c.ts",
					line: 9,
					severity: "minor",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
		// The fix landed between runs: the head moved, the touched-path
		// evidence names the finding's file, and the fresh review reproduces
		// nothing (self 5/5, zero comments). Round 1 alone cannot clear a
		// major, so the driver re-folds once at round 2 and arms.
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			priorVerdict,
			reviews: [() => result({ score: 5, comments: [], headSha: fixedSha })],
			statuses: [status({ headSha: fixedSha })],
		});
		const fr = fixRun();
		const compareRun: Run = (argv) => {
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view")
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						state: "OPEN",
						autoMergeRequest: { commitOid: fixedSha },
						headRefOid: fixedSha,
					}),
					stderr: "",
				};
			if (argv[0] === "gh" && argv[1] === "api" && (argv[2] ?? "").includes("/compare/")) {
				if ((argv[4] ?? "").includes("filename"))
					return { exitCode: 0, stdout: `${JSON.stringify("src/c.ts")}\n`, stderr: "" };
				// LEFT ('-') ranges: RIGHT-side finding lines compare only
				// against raised-head coordinates (F-8).
				return {
					exitCode: 0,
					stdout: `${JSON.stringify({ filename: "src/c.ts", patch: "@@ -1,12 +1,12 @@\n-old\n-old\n-old\n-old\n-old\n-old\n-old\n-old\n-old\n-old\n-old\n-old\n" })}\n`,
					stderr: "",
				};
			}
			return fr.run(argv);
		};
		const out = await runMuseCiReview({
			...base,
			run: compareRun,
			securityStages: ALL_SECURITY_RAN,
			...h,
		});
		// One review only: the fold reuses round 1's inputs, never a model call.
		expect(out.rounds).toHaveLength(1);
		expect(out.rounds[0]?.driverScore?.score).toBe(5);
		expect(out.status).toBe("armed");
		expect(h.verdicts[0]?.body).toContain("**Verification fold:** 1 seeded stale finding(s)");
		const ledger = parseLedgerFromComment(h.verdicts[0]?.body ?? "");
		expect(ledger?.findings.map((f) => [f.id, f.disposition.status, f.roundResolved])).toEqual([
			["F-1", "addressed", 2],
		]);
	});

	test("the verification fold never clears a major whose file the moved head left untouched", async () => {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "cache write races on concurrent put",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
		// Cosmetic commit: the head moved but the finding's file is not in
		// the per-head diff. Anti-gaming holds: no clear, no arm, and the
		// verdict records no fold.
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			priorVerdict,
			reviews: [() => result({ score: 5, comments: [], headSha: fixedSha })],
			statuses: [status({ headSha: fixedSha })],
		});
		const fr = fixRun();
		const compareRun: Run = (argv) =>
			argv[0] === "gh" && argv[1] === "api" && (argv[2] ?? "").includes("/compare/")
				? { exitCode: 0, stdout: `${JSON.stringify("docs/readme.md")}\n`, stderr: "" }
				: fr.run(argv);
		const out = await runMuseCiReview({
			...base,
			run: compareRun,
			securityStages: ALL_SECURITY_RAN,
			...h,
		});
		expect(out.rounds[0]?.driverScore?.score).toBe(4);
		expect(out.status).toBe("blocked");
		expect(h.armed).toEqual([]);
		expect(h.verdicts[0]?.body).not.toContain("**Verification fold:**");
	});

	test("an unlocated seeded finding does not trigger the verification fold", async () => {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "deploy key rotates without audit",
					severity: "major",
					kind: "security",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
		// Unlocated findings have no file evidence to fold on: the gate
		// fails them closed, so the fold must not run and the run stays
		// the honest converge-stop escalation.
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			priorVerdict,
			reviews: [() => result({ score: 5, comments: [], headSha: fixedSha })],
			statuses: [status({ headSha: fixedSha })],
		});
		const cleanTree: Run = () => ({ exitCode: 0, stdout: "", stderr: "" });
		const out = await runMuseCiReview({
			...base,
			run: cleanTree,
			securityStages: ALL_SECURITY_RAN,
			...h,
		});
		expect(out.rounds).toHaveLength(1);
		expect(out.rounds[0]?.driverScore?.openMajors).toBe(1);
		expect(out.status).toBe("blocked");
		expect(h.verdicts[0]?.body).not.toContain("**Verification fold:**");
	});

	test("a seeded major reproduced at the same head is never folded away", async () => {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "stale",
					path: "src/c.ts",
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
		// The new run reviews the SAME head and reproduces nothing: no head
		// move means no evidence, so the fold does not run and the finding
		// stays open.
		const h = harness({
			priorVerdict,
			reviews: [() => result({ score: 5, comments: [], headSha: SHA_A })],
		});
		const cleanTree: Run = () => ({ exitCode: 0, stdout: "", stderr: "" });
		const out = await runMuseCiReview({
			...base,
			run: cleanTree,
			securityStages: ALL_SECURITY_RAN,
			...h,
		});
		expect(out.status).toBe("blocked");
		expect(out.rounds[0]?.driverScore?.openMajors).toBe(1);
	});

	test("a head moved after the arm call is held and auto-merge disable is attempted (F-10)", async () => {
		const h = harness({
			reviews: [pass],
			// start, fresh-before-gate, pre-arm check all on SHA_A; the
			// post-arm re-check sees SHA_B (a seam that ignored headSha).
			statuses: [status(), status(), status(), status({ headSha: SHA_B })],
		});
		const { run, calls } = fixRun();
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("head moved after auto-merge arm");
		expect(calls.some((argv) => argv.includes("--disable-auto"))).toBe(true);
	});

	test("an arm that already merged reports merged even when the head re-read differs (F-10)", async () => {
		const h = harness({
			reviews: [pass],
			armResult: { ok: true, merged: true },
			statuses: [status(), status(), status(), status({ headSha: SHA_B })],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("merged");
	});

	test("a seeded finding reproduced on the same head stays open: the score does not clear without evidence", async () => {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "cache write races on concurrent put",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
		// The fresh run reviews the SAME head the finding was raised on and
		// reproduces it (identical body/path/kind): identity holds, it stays
		// open at the same id, and the score keeps counting it - the latch
		// fix never clears a finding that is still there. Every git/child
		// run reports a clean tree, so the fixer commits nothing and the
		// loop stops after the initial round.
		const cleanTree: Run = () => ({ exitCode: 0, stdout: "", stderr: "" });
		const h = harness({
			priorVerdict,
			reviews: [
				(headSha) =>
					result({
						score: 4,
						comments: [
							{
								body: "cache write races on concurrent put",
								path: "src/c.ts",
								severity: "major",
								kind: "correctness",
							},
						],
						headSha,
					}),
			],
		});
		const out = await runMuseCiReview({
			...base,
			run: cleanTree,
			securityStages: ALL_SECURITY_RAN,
			...h,
		});
		expect(out.rounds[0]?.driverScore?.openMajors).toBe(1);
		expect(out.rounds[0]?.driverScore?.score).toBe(4);
		expect(out.rounds[0]?.comments[0]?.findingId).toBe("F-1");
		expect(out.status).toBe("blocked");
	});
});

// Verdict-post resilience (runs 49576356261 / 49576528801): the review
// scored, then the hour-old Bot installation token 401'd at the terminal
// POST. The driver must retry after refreshing the credential, and on
// terminal failure label the loss distinctly and emit the re-postable
// payload to the job log.
describe("verdict post resilience", () => {
	test("a 401 verdict post is retried after re-minting the Bot token and succeeds", async () => {
		const h = harness({
			reviews: [pass],
			postResults: [
				{ ok: false, error: "gh: Bad credentials (HTTP 401)", authFailure: true },
				{ ok: true },
			],
		});
		let remints = 0;
		const { run, calls } = fixRun();
		const out = await runMuseCiReview({
			...base,
			run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "stale-token",
				// F-14: known-fresh expiry; the 401 below is the trigger.
				expiresAt: Date.now() + 3_600_000,
				author: museBotAuthor("6102545"),
				remint: async () => {
					remints++;
					return "fresh-token";
				},
			},
			postRetryDelaysMs: [0],
		});
		expect(out.status).toBe("armed");
		expect(remints).toBe(1);
		// The retried gh children run under the fresh token: the verdict
		// comment path (gh api issues/comments) was reached with it.
		const ghAfter = calls.filter((argv) => argv[0] === "gh");
		expect(ghAfter.length).toBeGreaterThan(0);
	});

	test("terminal post failure names the auth loss and never arms (REQ-MR-05 holds)", async () => {
		const h = harness({
			reviews: [pass],
			postResults: [{ ok: false, error: "gh: Bad credentials (HTTP 401)", authFailure: true }],
		});
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "stale-token",
				author: museBotAuthor("6102545"),
				remint: async () => undefined,
			},
			postRetryDelaysMs: [0, 0],
		});
		expect(out.status).toBe("failed");
		if (out.status === "failed") {
			expect(out.reason).toContain("verdict-post-auth-lost");
			expect(out.reason).toContain("rerun the Ultrathink Muse Review workflow");
		}
		expect(h.armed).toEqual([]);
	});

	test("a non-auth post failure retries too but keeps the plain loss reason", async () => {
		const h = harness({
			reviews: [pass],
			postResults: [{ ok: false, error: "gh: validation failed" }],
		});
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			postRetryDelaysMs: [0, 0],
		});
		expect(out.status).toBe("failed");
		if (out.status === "failed") {
			expect(out.reason).toContain("verdict check run could not be posted");
			expect(out.reason).not.toContain("verdict-post-auth-lost");
		}
		// Retries happened: one initial + two scheduled attempts.
		expect(h.posted.length).toBe(3);
	});

	test("a non-auth post failure never remints", async () => {
		const h = harness({
			reviews: [pass],
			postResults: [{ ok: false, error: "gh: validation failed" }],
		});
		let remints = 0;
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "t",
				// F-14: known-fresh expiry isolates the non-auth path.
				expiresAt: Date.now() + 3_600_000,
				author: museBotAuthor("6102545"),
				remint: async () => {
					remints++;
					return "fresh";
				},
			},
			postRetryDelaysMs: [0],
		});
		expect(out.status).toBe("failed");
		expect(remints).toBe(0);
		expect(h.posted.length).toBe(2);
	});

	test("an auth loss with an empty retry schedule still gets one refresh retry", async () => {
		const h = harness({
			reviews: [pass],
			postResults: [
				{ ok: false, error: "gh: Bad credentials (HTTP 401)", authFailure: true },
				{ ok: true },
			],
		});
		let remints = 0;
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "stale",
				// F-14: known-fresh expiry; the auth loss drives the remint.
				expiresAt: Date.now() + 3_600_000,
				author: museBotAuthor("6102545"),
				remint: async () => {
					remints++;
					return "fresh";
				},
			},
			postRetryDelaysMs: [],
		});
		expect(out.status).toBe("armed");
		expect(remints).toBe(1);
	});

	test("an auth loss with no remint seam stops at once, labelled auth-lost", async () => {
		const h = harness({
			reviews: [pass],
			postResults: [{ ok: false, error: "gh: Bad credentials (HTTP 401)", authFailure: true }],
		});
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: { token: "stale", author: museBotAuthor("6102545") },
			postRetryDelaysMs: [0, 0],
		});
		expect(out.status).toBe("failed");
		if (out.status === "failed") expect(out.reason).toContain("verdict-post-auth-lost");
		expect(h.posted.length).toBe(1);
	});

	test("an early 401 followed by a different error keeps the auth-lost label", async () => {
		const h = harness({
			reviews: [pass],
			postResults: [
				{ ok: false, error: "gh: Bad credentials (HTTP 401)", authFailure: true },
				{ ok: false, error: "gh: validation failed" },
			],
		});
		let remints = 0;
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "stale",
				// F-14: known-fresh expiry; the 401 drives the remint.
				expiresAt: Date.now() + 3_600_000,
				author: museBotAuthor("6102545"),
				remint: async () => {
					remints++;
					return "fresh";
				},
			},
			postRetryDelaysMs: [0, 0],
		});
		expect(out.status).toBe("failed");
		if (out.status === "failed") expect(out.reason).toContain("verdict-post-auth-lost");
		expect(remints).toBe(1);
	});

	test("a legacy string remint still expires ~1h later, so a second phase refreshes again", async () => {
		let fakeNow = 1_000_000;
		const h = harness({ reviews: [pass], nowFn: () => fakeNow });
		const origPost = h.postCheck;
		h.postCheck = ((input: MuseCheckPostInput) => {
			fakeNow = 4_600_000;
			return origPost(input);
		}) as unknown as typeof postMuseCheck;
		let remints = 0;
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "stale",
				expiresAt: 1_000_000,
				author: museBotAuthor("6102545"),
				remint: async () => `fresh-${++remints}`,
			},
			postRetryDelaysMs: [0],
		});
		expect(out.status).toBe("armed");
		expect(remints).toBe(2);
	});

	test("a failed near-expiry remint still attempts publication with the current credential (F-13)", async () => {
		const fakeNow = 1_000_000;
		const h = harness({ reviews: [pass], nowFn: () => fakeNow });
		let remints = 0;
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "still-valid",
				// Inside the 60s margin but not yet lapsed: best-effort.
				expiresAt: fakeNow + 30_000,
				author: museBotAuthor("6102545"),
				remint: async () => {
					remints++;
					return undefined;
				},
			},
			postRetryDelaysMs: [0],
		});
		expect(out.status).toBe("armed");
		expect(remints).toBeGreaterThan(0);
		expect(h.posted.length).toBeGreaterThan(0);
	});

	test("a known-lapsed credential whose refresh fails fails closed as verdict-post-auth-lost (F-9)", async () => {
		const fakeNow = 1_000_000;
		const h = harness({ reviews: [pass], nowFn: () => fakeNow });
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "lapsed",
				expiresAt: fakeNow - 1_000,
				author: museBotAuthor("6102545"),
				remint: async () => undefined,
			},
			postRetryDelaysMs: [0],
		});
		expect(out.status).toBe("failed");
		if (out.status === "failed") expect(out.reason).toContain("verdict-post-auth-lost");
		expect(h.posted).toEqual([]);
		expect(h.armed).toEqual([]);
	});
});

// F-8/F-11/F-12/F-13 regression block.
describe("compare saturation, arm pin verification, token expiry (F-8/F-11/F-12/F-13)", () => {
	function seededMinor() {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "cache write races on concurrent put",
					path: "src/c.ts",
					line: 9,
					severity: "minor",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		return buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
	}

	test("F-8: a saturated (>300) compare listing does not miss the touched finding file", async () => {
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			priorVerdict: seededMinor(),
			reviews: [() => result({ score: 5, comments: [], headSha: fixedSha })],
			statuses: [status({ headSha: fixedSha })],
		});
		const fr = fixRun();
		const filler =
			Array.from({ length: 300 }, (_, i) => JSON.stringify(`filler/file-${i}.ts`)).join("\n") +
			"\n";
		let sweepCalls = 0;
		const run: Run = (argv) => {
			if (argv[0] === "git" && argv[1] === "diff") {
				// F-9: name supplement vs patch supplement are distinct calls;
				// the patch call must supply the range the truncated compare lacks.
				if (argv.includes("--name-only")) return { exitCode: 0, stdout: "src/c.ts\0", stderr: "" };
				const patch = "@@ -1,12 +1,12 @@\n" + "-old\n".repeat(12);
				return { exitCode: 0, stdout: patch, stderr: "" };
			}
			if (argv[0] === "gh" && argv[1] === "api" && (argv[2] ?? "").includes("/compare/")) {
				// F-10: the per-commit sweep's commits listing must not run
				// when the local diff already succeeded.
				if (argv.some((a) => a.includes(".commits"))) sweepCalls++;
				// F-11: the patches call needs LEFT ranges on the finding line.
				if (argv.join(" ").includes(".files[] | @json")) {
					// F-9: real truncation - src/c.ts is beyond the 300 files,
					// so the compare patch listing does NOT contain it; only
					// the local-diff supplement can supply its range.
					const patch = "@@ -1,12 +1,12 @@\n" + "-old\n".repeat(12);
					return {
						exitCode: 0,
						stdout: `${JSON.stringify({ filename: "filler/file-0.ts", patch })}\n`,
						stderr: "",
					};
				}
				return { exitCode: 0, stdout: filler, stderr: "" };
			}
			if (argv[0] === "gh" && argv[1] === "api" && (argv[2] ?? "").includes("/commits/"))
				sweepCalls++;
			return fr.run(argv);
		};
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		// SPE-47514 arbitration: same round does not clear; the synthetic
		// verification refold does, on the local-diff supplement's
		// overlapping '-' evidence, with no per-commit sweep (F-10).
		expect(out.rounds).toHaveLength(1);
		expect(out.rounds[0]?.driverScore?.score).toBe(5);
		expect(sweepCalls).toBe(0);
		const ledger = parseLedgerFromComment(h.verdicts[0]?.body ?? "");
		expect(ledger?.findings.map((f) => f.disposition.status)).toEqual(["addressed"]);
	});

	test("F-13: a persistent non-auth compare failure never remints or retries the compare", async () => {
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			priorVerdict: seededMinor(),
			reviews: [() => result({ score: 5, comments: [], headSha: fixedSha })],
			statuses: [status({ headSha: fixedSha })],
		});
		const fr = fixRun();
		let compares = 0;
		const run: Run = (argv) => {
			if (argv[0] === "gh" && argv[1] === "api" && (argv[2] ?? "").includes("/compare/")) {
				compares++;
				return { exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
			}
			return fr.run(argv);
		};
		let remints = 0;
		const out = await runMuseCiReview({
			...base,
			run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "t",
				// F-14: known-fresh expiry isolates the non-auth compare.
				expiresAt: Date.now() + 3_600_000,
				author: museBotAuthor("6102545"),
				remint: async () => {
					remints++;
					return "fresh";
				},
			},
		});
		expect(remints).toBe(0);
		expect(compares).toBe(1);
		expect(out.rounds[0]?.driverScore?.score).toBe(4.5);
	});

	test("F-12: an estimated expiry crossed with a failing remint still attempts publication", async () => {
		let fakeNow = 1_000_000;
		const h = harness({ reviews: [pass], nowFn: () => fakeNow });
		const origPost = h.postCheck;
		h.postCheck = ((input: MuseCheckPostInput) => {
			fakeNow = 5_000_000;
			return origPost(input);
		}) as unknown as typeof postMuseCheck;
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "still-valid",
				author: museBotAuthor("6102545"),
				remint: async () => undefined,
			},
			postRetryDelaysMs: [0],
		});
		expect(out.status).toBe("armed");
	});

	// F-18: an estimated (55-minute) expiry crossed while a remint
	// transiently fails is not an authoritative lapse - publication is
	// still attempted instead of failing closed as verdict-post-auth-lost.
	test("F-18: an estimated expiry crossed with a failing remint still attempts publication", async () => {
		let fakeNow = 1_000_000;
		const h = harness({ reviews: [pass], nowFn: () => fakeNow });
		const origPost = h.postCheck;
		h.postCheck = ((input: MuseCheckPostInput) => {
			fakeNow = 1_000_000 + 3_600_000;
			return origPost(input);
		}) as unknown as typeof postMuseCheck;
		let remints = 0;
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			securityStages: ALL_SECURITY_RAN,
			...h,
			bot: {
				token: "stale",
				expiresAt: 1_000_000,
				author: museBotAuthor("6102545"),
				remint: async () => (++remints === 1 ? "fresh-legacy" : undefined),
			},
			postRetryDelaysMs: [0],
		});
		expect(remints).toBeGreaterThan(1);
		expect(out.status).toBe("armed");
		if (out.status === "failed") expect(out.reason).not.toContain("verdict-post-auth-lost");
	});

	// F-19: a failed auto-merge disable on the !armed.ok mayHaveArmed path
	// surfaces the UNSAFE still-armed state in the outcome reason.
	test("F-19: a failed disable after a mayHaveArmed arm failure is surfaced in the reason", async () => {
		const h = harness({ reviews: [pass] });
		const fr = fixRun();
		const run: Run = (argv) =>
			argv.includes("--disable-auto")
				? { exitCode: 1, stdout: "", stderr: "gh: cannot disable" }
				: fr.run(argv);
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			armAutoMerge: () => ({
				ok: false as const,
				error: "gh pr view failed after arm",
				mayHaveArmed: true,
			}),
		});
		expect(out.status).toBe("failed");
		if (out.status === "failed") {
			expect(out.reason).toContain("gh pr view failed after arm");
			expect(out.reason).toContain("UNSAFE");
			expect(out.reason).toContain("disable FAILED");
		}
	});

	test("F-11: an arm on a different commit than reviewed is disabled and held, even if the head re-read still matches", async () => {
		const h = harness({ reviews: [pass] });
		const fr = fixRun();
		const run: Run = (argv) => {
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view")
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						state: "OPEN",
						autoMergeRequest: { commitOid: SHA_B },
					}),
					stderr: "",
				};
			return fr.run(argv);
		};
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("head moved after auto-merge arm");
		expect(fr.calls.some((argv) => argv.includes("--disable-auto"))).toBe(true);
	});

	test("F-20: an arm whose autoMergeRequest reports no commit is unverified and fails closed (older gh)", async () => {
		const h = harness({ reviews: [pass] });
		const fr = fixRun();
		const run: Run = (argv) => {
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view")
				return {
					exitCode: 0,
					// Older gh: request present, commitOid/commit.oid absent.
					// headRefOid EQUALS the reviewed head (SHA_A via harness
					// default arm view is overridden here) - F-13: current
					// head must never substitute for the armed commit.
					stdout: JSON.stringify({ state: "OPEN", autoMergeRequest: {}, headRefOid: SHA_A }),
					stderr: "",
				};
			return fr.run(argv);
		};
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		// F-20: no reported armed commit = unverified arm, even when
		// headRefOid matches; fail closed and disable attempted.
		expect(out.status === "blocked" || out.status === "failed").toBe(true);
		if (out.status === "blocked" || out.status === "failed")
			expect(out.reason).toContain("could not be verified");
		expect(fr.calls.some((argv) => argv.includes("--disable-auto"))).toBe(true);
	});

	// F-11: a throwing post-arm gh pr view (view stays undefined) must
	// fail closed with a disable attempt, never fall through to armed.
	test("F-11: a throwing post-arm gh pr view fails closed and disables auto-merge", async () => {
		const h = harness({ reviews: [pass] });
		const fr = fixRun();
		const run: Run = (argv) => {
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view")
				throw new Error("view blew up");
			return fr.run(argv);
		};
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status === "blocked" || out.status === "failed").toBe(true);
		if (out.status === "blocked" || out.status === "failed")
			expect(out.reason).toContain("could not be verified");
		expect(fr.calls.some((argv) => argv.includes("--disable-auto"))).toBe(true);
	});

	// F-13 + SPE-47514 arbitration: a seeded round-3 MAJOR clears via the
	// synthetic refold at round 4 - the refold round is strictly later by
	// design, and the moved-head touched-hunk evidence gates it, not a
	// severity ban.
	test("F-13: a seeded round-3 finding clears via refold at round 4", async () => {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "cache write races on concurrent put",
					path: "src/c.ts",
					line: 9,
					severity: "minor",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 3, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
		const fixedSha = String(1).padStart(40, "c");
		const h = harness({
			priorVerdict,
			reviews: [() => result({ score: 5, comments: [], headSha: fixedSha })],
			statuses: [status({ headSha: fixedSha })],
		});
		const fr = fixRun();
		const compareRun: Run = (argv) => {
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view")
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						state: "OPEN",
						autoMergeRequest: { commitOid: fixedSha },
						headRefOid: fixedSha,
					}),
					stderr: "",
				};
			if (argv[0] === "gh" && argv[1] === "api" && (argv[2] ?? "").includes("/compare/")) {
				if (argv.join(" ").includes(".files[] | @json"))
					return {
						exitCode: 0,
						stdout: `${JSON.stringify({ filename: "src/c.ts", patch: "@@ -1,12 +1,12 @@\n" + "-old\n".repeat(12) })}\n`,
						stderr: "",
					};
				return { exitCode: 0, stdout: `${JSON.stringify("src/c.ts")}\n`, stderr: "" };
			}
			return fr.run(argv);
		};
		const out = await runMuseCiReview({
			...base,
			run: compareRun,
			securityStages: ALL_SECURITY_RAN,
			...h,
		});
		expect(out.rounds[0]?.driverScore?.score).toBe(5);
		expect(out.status).toBe("armed");
		const ledger = parseLedgerFromComment(h.verdicts[0]?.body ?? "");
		expect(ledger?.findings.map((f) => [f.id, f.disposition.status, f.roundResolved])).toEqual([
			["F-1", "addressed", 4],
		]);
	});
});

describe("KB context interop (Greptile-Parity Phase 3)", () => {
	interface CapturedKbCheck {
		headSha: string;
		review: ReviewResult;
		workOrderText?: string;
		kbRequestText?: string;
	}

	function kbHarness(over: {
		reviews: ((headSha: string) => ReviewResult)[];
		run: Run;
		readKbPack?: () => KbPackHeader | undefined;
	}) {
		const github = { prStatus: () => status() } as unknown as Github;
		let reviewCalls = 0;
		const review = async (headSha: string) =>
			over.reviews[Math.min(reviewCalls++, over.reviews.length - 1)]?.(headSha) as ReviewResult;
		const checks: CapturedKbCheck[] = [];
		const postCheck = ((input: CapturedKbCheck) => {
			checks.push(input);
			return { ok: true as const };
		}) as unknown as typeof postMuseCheck;
		const verdicts: { prNumber: number; body: string }[] = [];
		const postVerdict = ((input: { prNumber: number; body: string }) => {
			verdicts.push({ prNumber: input.prNumber, body: input.body });
			return { ok: true as const, action: "created" as const, id: 1 };
		}) as unknown as typeof upsertVerdictComment;
		const armAutoMerge = () => ({ ok: true as const, merged: false });
		return {
			github,
			review,
			postCheck,
			postVerdict,
			armAutoMerge,
			checks,
			verdicts,
			run: over.run,
			...(over.readKbPack ? { readKbPack: over.readKbPack } : {}),
		};
	}

	/** Serves the PR file list; every other child succeeds with empty output. */
	function filesRun(files: string[]): Run {
		return (argv) => {
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view")
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						state: "OPEN",
						autoMergeRequest: { commitOid: SHA_A },
						headRefOid: SHA_A,
					}),
					stderr: "",
				};
			if (argv[0] === "gh" && argv[1] === "api" && argv[2]?.includes("/files")) {
				return { exitCode: 0, stdout: files.join("\n"), stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
	}

	test("the verdict check carries a KB request for the PR's parts, and the verdict records it", async () => {
		const h = kbHarness({
			reviews: [pass],
			run: filesRun(["src/ship/muse-ci.ts", "src/ship/kb-context.ts", "README.md"]),
		});
		const out = await runMuseCiReview({ ...base, ...h });
		expect(out.status).toBe("armed");
		const request = parseKbRequestMarker(h.checks[0]?.kbRequestText ?? "");
		expect(request?.repo).toBe("acme/app");
		expect(request?.ref).toEqual({ kind: "pull_request", number: 7 });
		expect(request?.head_sha).toBe(SHA_A);
		expect(request?.parts).toEqual([
			{ part: "src/ship", files: ["src/ship/kb-context.ts", "src/ship/muse-ci.ts"] },
			{ part: "(repo root)", files: ["README.md"] },
		]);
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**KB context (shadow):** pack requested for 2 part(s)");
		expect(body).toContain("no pack on record yet");
		expect(body).toContain("not fed to the reviewer in Phase 3");
	});

	test("no file list, no request - and the verdict says so instead of inventing one", async () => {
		const downRun: Run = (argv) => {
			if (argv[0] === "gh") return { exitCode: 1, stdout: "", stderr: "api down" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const h = kbHarness({ reviews: [pass], run: downRun });
		await runMuseCiReview({ ...base, ...h });
		expect(h.checks[0]?.kbRequestText).toBeUndefined();
		expect(h.verdicts[0]?.body ?? "").toContain(
			"no pack requested (the PR's file list was unavailable)",
		);
	});

	test("a pack on record is cited in the verdict and stamps the findings raised under it", async () => {
		const pack: KbPackHeader = {
			repo: "acme/app",
			pr: 7,
			head_sha: "beefbeef",
			as_of: "2026-12-08T06:20:11.000Z",
			corpus_manifest: 997,
			repo_docs: 179,
			coverage: [
				{ part: "src/ship", status: "covered", sources: ["docs", "graph", "memory"] },
				{ part: "(repo root)", status: "none", sources: [] },
			],
		};
		const h = kbHarness({
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "cache write races on concurrent put",
								path: "src/ship/c.ts",
								line: 9,
								severity: "major",
								kind: "correctness",
							},
						],
						headSha,
					}),
			],
			run: filesRun(["src/ship/c.ts"]),
			readKbPack: () => pack,
		});
		await runMuseCiReview({ ...base, ...h });
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("Pack on record: assembled 2026-12-08T06:20:11.000Z for head beefbeef");
		expect(body).toContain("corpus manifest 997, 179 docs under this repo's key");
		expect(body).toContain("src/ship: covered (docs, graph, memory); (repo root): no coverage");
		const ledger = parseLedgerFromComment(body);
		expect(ledger?.findings[0]?.kbPackPresent).toBe(true);
	});
});

describe("runMuseCiReview default review closure (hierarchy)", () => {
	const museJsonl = (reviewJson: string): string =>
		`${JSON.stringify({
			payload_type: "run.terminal.completed",
			payload: { terminal: "completed", reason: "completed", text: reviewJson },
		})}\n`;

	/** Runs the driver with NO injected review seam: the default closure under test. Records the posted review. */
	async function runWithClosureEnv() {
		const posted: ReviewResult[] = [];
		const github = { prStatus: () => status() } as unknown as Github;
		const postCheck = ((input: { review: ReviewResult }) => {
			posted.push(input.review);
			return { ok: true as const };
		}) as unknown as typeof postMuseCheck;
		const postVerdict = (() => ({
			ok: true as const,
			action: "created" as const,
			id: 1,
		})) as unknown as typeof upsertVerdictComment;
		const run: Run = (argv) => {
			if (argv[0] === "muse") {
				return { exitCode: 0, stdout: museJsonl('{"score": 5, "comments": []}'), stderr: "" };
			}
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view")
				return {
					exitCode: 0,
					// Serves both the base-branch read and the post-arm
					// verification (F-11): arm request proves the head.
					stdout: JSON.stringify({
						baseRefName: "master",
						state: "OPEN",
						autoMergeRequest: { commitOid: SHA_A },
						headRefOid: SHA_A,
					}),
					stderr: "",
				};
			if (argv[0] === "gh") return { exitCode: 0, stdout: '{"baseRefName":"master"}', stderr: "" };
			if (argv[0] === "git" && argv[1] === "diff")
				return { exitCode: 0, stdout: "diff --git a/f.ts b/f.ts\n+x\n", stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const outcome = await runMuseCiReview({
			...base,
			run,
			github,
			postCheck,
			postVerdict,
			armAutoMerge: () => ({ ok: true as const, merged: false }),
			sleepMs: () => Promise.resolve(),
			failedChecks: () => [],
			readVerdict: () => undefined,
			readKbPack: () => undefined,
			postLineComments: (() => ({ posted: 0, failed: 0 })) as never,
			now: () => 1_000,
		});
		return { outcome, posted };
	}

	/** Pins process.env to muse-token-only hierarchy conditions for one run, then restores it. */
	async function withClosureEnv<T>(
		hierarchy: string | undefined,
		fn: () => Promise<T>,
	): Promise<T> {
		const keys = [
			"MUSE_OAUTH_TOKEN",
			"ULTRATHINK_REVIEW_HIERARCHY",
			"ULTRATHINK_OPENROUTER_KEY",
			"OPENROUTER_API_KEY",
			"QWEN_API_KEY",
			"HOME",
		] as const;
		const saved = new Map(keys.map((key) => [key, process.env[key]]));
		process.env.MUSE_OAUTH_TOKEN = "muse-token-test";
		process.env.HOME = "/nonexistent-ci-home";
		delete process.env.ULTRATHINK_OPENROUTER_KEY;
		delete process.env.OPENROUTER_API_KEY;
		delete process.env.QWEN_API_KEY;
		if (hierarchy === undefined) delete process.env.ULTRATHINK_REVIEW_HIERARCHY;
		else process.env.ULTRATHINK_REVIEW_HIERARCHY = hierarchy;
		try {
			return await fn();
		} finally {
			for (const key of keys) {
				const value = saved.get(key);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}

	test("hierarchy on (default): the default closure stamps the winning muse leg", async () => {
		const { outcome, posted } = await withClosureEnv(undefined, runWithClosureEnv);
		expect(outcome.status).toBe("armed");
		expect(posted[0]?.model).toBe("muse-ember-1.1");
		expect(posted[0]?.signalSource).toBe("muse-ember");
	});

	test("ULTRATHINK_REVIEW_HIERARCHY=off pins the single muse reviewer (no stamp)", async () => {
		const { outcome, posted } = await withClosureEnv("off", runWithClosureEnv);
		expect(outcome.status).toBe("armed");
		expect(posted[0]?.model).toBeUndefined();
		expect(posted[0]?.signalSource).toBeUndefined();
	});

	test("main exits 2 when no hierarchy leg has credentials (and when hierarchy is off)", async () => {
		const env: Record<string, string | undefined> = {
			REPO: "acme/app",
			PR_NUMBER: "7",
			HEAD_REF: "feat/x",
			HOME: "/nonexistent-ci-home",
		};
		expect(await main(env)).toBe(2);
		expect(await main({ ...env, ULTRATHINK_REVIEW_HIERARCHY: "off" })).toBe(2);
	});
});
/** Fake panel adapters: every lens ran, the security lens with its trio stages. */
function fakePanelAdapters(): LensAdapter[] {
	const securityRuns = [
		{ stage: "security", status: "ran" as const },
		{ stage: "sca", status: "ran" as const },
		{ stage: "opengrep", status: "ran" as const },
		{ stage: "ai-security", status: "ran" as const },
	];
	const mk = (lens: LensAdapter["lens"]): LensAdapter => ({
		lens,
		estimatedTokens: 10,
		run: async () => ({
			stageRuns: lens === "security" ? securityRuns : [{ stage: lens, status: "ran" as const }],
			raws: [],
		}),
	});
	return [mk("ember"), mk("claude"), mk("security"), mk("kb-context"), mk("adversary")];
}

describe("five-suite shadow wiring (panel/TREX/enforcement/calibration/KB)", () => {
	test("panel skipped without a secret: the review still completes and records it", async () => {
		const { run } = fixRun();
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: {},
			...h,
		});
		expect(out.status).toBe("armed");
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**Panel (shadow):** skipped");
		expect(body).toContain("secret-missing");
	});

	test("panel runs with injected adapters and a secret; merge behaviour is unchanged", async () => {
		const { run } = fixRun();
		const artifacts: string[] = [];
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: { MUSE_PANEL_SECRET: "panel-secret-1234567890" },
			ciSuites: {
				panelAdapters: fakePanelAdapters(),
				fetchDiff: () => ({ diff: "diff --git a/f.ts b/f.ts\n+hi\n", base: "main" }),
				writeArtifact: (name) => artifacts.push(name),
			},
			...h,
		});
		expect(out.status).toBe("armed");
		expect(h.armed).toEqual([7]);
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**Panel (shadow):** ran");
		expect(artifacts).toContain("shadow-1.json");
	});

	test("TREX skipped without a Realm transport, then runs against an injected host", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "muse-ci-trex-"));
		mkdirSync(join(cwd, ".muse"), { recursive: true });
		writeFileSync(
			join(cwd, ".muse", "repro-plan.json"),
			JSON.stringify({
				repo: "acme/app",
				steps: [{ cmd: ["bun", "test"] }],
				timeoutMs: 1000,
				rehearsalRequired: false,
			}),
		);
		const { run } = fixRun();
		const skippedHarness = harness({ reviews: [pass] });
		const skipped = await runMuseCiReview({
			...base,
			cwd,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: {},
			...skippedHarness,
		});
		expect(skipped.status).toBe("armed");
		expect(skippedHarness.verdicts[0]?.body ?? "").toContain("realm-transport-missing");

		const artifacts: string[] = [];
		const liveHarness = harness({ reviews: [pass] });
		const live = await runMuseCiReview({
			...base,
			cwd,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: {},
			ciSuites: {
				sandboxHost: createEchoSandboxHost(),
				writeArtifact: (name) => artifacts.push(name),
			},
			...liveHarness,
		});
		expect(live.status).toBe("armed");
		const body = liveHarness.verdicts[0]?.body ?? "";
		expect(body).toContain("**TREX (shadow):** ran");
		expect(body).toContain("reproduced=yes");
		expect(body).toContain("**TREX evidence (shadow):**");
		expect(artifacts).toContain("trex-1.json");
	});

	test("calibration gate is recorded and never blocks, even when it would block", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "muse-ci-cal-"));
		const ledgerPath = join(cwd, "ledger.jsonl");
		let counter = 0;
		const lines = [
			...Array.from({ length: 18 }, () => ({
				headSha: (++counter).toString(16).padStart(7, "0"),
				predictedConfidence: 0.9,
				outcome: "accepted",
				source: "muse",
				model: "muse-ember-1.0",
			})),
			...Array.from({ length: 2 }, () => ({
				headSha: (++counter).toString(16).padStart(7, "0"),
				predictedConfidence: 0.9,
				outcome: "rejected",
				source: "muse",
				model: "muse-ember-1.0",
			})),
		].map((record) => JSON.stringify(record));
		writeFileSync(ledgerPath, lines.join("\n"));
		const { run } = fixRun();
		const h = harness({
			reviews: [(headSha) => result({ score: 5, comments: [], confidence: 0.5, headSha })],
		});
		const out = await runMuseCiReview({
			...base,
			cwd,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: { MUSE_CALIBRATION_LEDGER: ledgerPath },
			...h,
		});
		// Eligible ledger + confidence 0.5 would block under a live gate; shadow wiring only records it.
		expect(out.status).toBe("armed");
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**Calibration (shadow):** blocking-recorded");
		expect(body).toContain("does not block");
		expect(body).toContain("**Enforcement:**");
	});

	test("KB feed opt-in records not-fed with injected adapters", async () => {
		const { run } = fixRun();
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: { MUSE_PANEL_SECRET: "panel-secret-1234567890", MUSE_KB_FEED: "on" },
			ciSuites: {
				panelAdapters: fakePanelAdapters(),
				fetchDiff: () => ({ diff: "diff --git a/f.ts b/f.ts\n+hi\n", base: "main" }),
				writeArtifact: () => undefined,
			},
			...h,
		});
		expect(out.status).toBe("armed");
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**KB feed:** not fed");
		expect(body).toContain("injected");
	});
});
