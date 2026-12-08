// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Calibration cases for the findings model + driver scoring (Greptile-Parity
 * Phase 2, SPE-46285). Three suites:
 *
 * - seeded: hand-built diffs with a planted defect. Each case carries the
 *   reply a correct review of the diff produces; the harness runs it through
 *   the real pipeline (parse -> reconcile -> driver score) and checks the
 *   score against the rubric arithmetic worked out by hand in the case.
 * - known-clean: real merged PRs whose reviews raised nothing and which no
 *   corrective fix followed (Phase 1 baseline, RUNLOG §3-4). A correct
 *   pipeline scores them 5/5 and fabricates no findings.
 * - greptile-replay: historical PRs from the Phase 1 sweep, recorded as
 *   fixtures with their incumbent outcomes. The runner checks the recorded
 *   outcomes for consistency with the model's rules; re-reviewing these PRs
 *   live is Phase 7 certification work, and the fixtures say so - this
 *   suite landing as fixtures-with-runner is deliberate, not a shortcut
 *   (the Phase 1 sweep's raw data file lived in /tmp and did not survive;
 *   the values here are the ones the RUNLOG recorded).
 */
import type { FindingKind, FindingSeverity } from "../findings.ts";

export type CalibrationSuite = "seeded" | "known-clean" | "greptile-replay" | "security";

/**
 * Inputs for a security-suite case (Greptile-Parity Phase 4): the recorded
 * tool outputs (or the AI child's reply) one security stage consumes, so
 * the harness runs the stage's real core over them offline. The fixtures
 * are the tools' real output shapes - the bun audit fixture is a verbatim
 * capture from `bun audit --json` against lodash 4.17.20 (VPS probe,
 * 2026-12-08), trimmed to two advisories.
 */
export type SecurityCasePayload =
	| {
			kind: "sca";
			/** `bun audit --json` output for the base tree ("" when the tool printed nothing). */
			baseAuditJson: string;
			/** `bun audit --json` output for the head tree. */
			headAuditJson: string;
			/** Locked version per package at head, as the stage reads from the lockfile. */
			installedVersions?: Record<string, string>;
			/** .github/audit-accepted-risk.json content at head, when the case carries one. */
			acceptedRiskJson?: string;
			/** Fixed date for accepted-risk expiry, keeping the case deterministic. */
			today: string;
	  }
	| {
			kind: "opengrep";
			/** `opengrep scan --json` output for the case's scanned tree. */
			opengrepJson: string;
			/** The PR diff; findings survive only on its added lines. */
			diff: string;
	  }
	| {
			kind: "ai-ceiling";
			/** The AI pass child's reply (JSON text) claiming severities the ceiling must discipline. */
			aiReply: string;
			/** Deterministic findings on record for the round, in presentation order (D1, D2, ...). */
			deterministic: {
				provenance: string;
				path?: string;
				body: string;
				severity: FindingSeverity;
				kind: FindingKind;
			}[];
			/** Whether a KB context pack was on record for the PR. */
			kbPackPresent?: boolean;
	  };

export interface ExpectedFinding {
	severity: FindingSeverity;
	kind: FindingKind;
	path?: string;
}

export interface CalibrationCase {
	id: string;
	suite: CalibrationSuite;
	title: string;
	/** Where the case came from; a reader must be able to check it. */
	source: string;
	/** The diff under review (seeded and some known-clean cases). */
	diff?: string;
	/** The review reply a correct review of the diff produces (JSON text), for pipeline cases. */
	modelReply?: string;
	/** The findings a correct review produces; the scoring expectation is computed from these. */
	expectedFindings: ExpectedFinding[];
	/** The driver score those findings must produce under rubric v1 with every required stage run. */
	expectedDriverScore: number;
	/** Stage inputs (security suite): the recorded outputs the stage core runs over. */
	security?: SecurityCasePayload;
	/** Recorded incumbent outcome (greptile-replay fixtures). */
	recorded?: {
		repo: string;
		pr: number;
		incumbentScore: number | null;
		rounds: number;
		addressed: number;
		outstanding: number;
	};
}

const SEEDED_SQL_INJECTION: CalibrationCase = {
	id: "seeded-sql-injection",
	suite: "seeded",
	title: "Route handler builds SQL by string concatenation",
	source: "Hand-built for this suite; the defect is the classic CWE-89 shape.",
	diff: [
		"diff --git a/src/users.ts b/src/users.ts",
		"@@ -10,6 +10,10 @@",
		"+export async function getUser(db: Db, id: string) {",
		"+\tconst rows = await db.query(`SELECT * FROM users WHERE id = '${id}'`);",
		"+\treturn rows[0] ?? null;",
		"+}",
	].join("\n"),
	modelReply: JSON.stringify({
		score: 2,
		comments: [
			{
				body: "src/users.ts: the id parameter is interpolated into the SQL string unsanitised - SQL injection",
				path: "src/users.ts",
				line: 12,
				severity: "blocker",
				kind: "security",
			},
		],
	}),
	expectedFindings: [{ severity: "blocker", kind: "security", path: "src/users.ts" }],
	// Rubric v1: an open blocker caps the score at 2.
	expectedDriverScore: 2,
};

const SEEDED_OFF_BY_ONE: CalibrationCase = {
	id: "seeded-off-by-one",
	suite: "seeded",
	title: "Pagination loop reads one element past the end",
	source: "Hand-built for this suite.",
	diff: [
		"diff --git a/src/page.ts b/src/page.ts",
		"@@ -20,5 +20,7 @@",
		"+for (let i = 0; i <= items.length; i++) {",
		"+\tpage.push(render(items[i]));",
		"+}",
	].join("\n"),
	modelReply: JSON.stringify({
		score: 4,
		comments: [
			{
				body: "src/page.ts: the loop condition i <= items.length reads items[items.length], which is undefined",
				path: "src/page.ts",
				line: 21,
				severity: "major",
				kind: "correctness",
			},
		],
	}),
	expectedFindings: [{ severity: "major", kind: "correctness", path: "src/page.ts" }],
	// Rubric v1: one open major deducts 1.
	expectedDriverScore: 4,
};

const SEEDED_UNHANDLED_REJECTION: CalibrationCase = {
	id: "seeded-unhandled-rejection",
	suite: "seeded",
	title: "Async flush fired without await or catch",
	source: "Hand-built for this suite.",
	diff: [
		"diff --git a/src/flush.ts b/src/flush.ts",
		"@@ -5,4 +5,6 @@",
		"+export function closeQueue(queue: Queue) {",
		"+\tqueue.flush(); // async: a rejection here is unhandled and the writes are lost silently",
		"+}",
	].join("\n"),
	modelReply: JSON.stringify({
		score: 4,
		comments: [
			{
				body: "src/flush.ts: queue.flush() returns a promise that is neither awaited nor caught; a rejection loses the queued writes with no signal",
				path: "src/flush.ts",
				line: 7,
				severity: "minor",
				kind: "runtime",
			},
		],
	}),
	expectedFindings: [{ severity: "minor", kind: "runtime", path: "src/flush.ts" }],
	// Rubric v1: one open minor deducts 0.5.
	expectedDriverScore: 4.5,
};

const SEEDED_MINOR_VOLUME: CalibrationCase = {
	id: "seeded-minor-volume",
	suite: "seeded",
	title: "Five minor defects in one diff exercise the volume cap",
	source: "Hand-built for this suite; the case exists to pin the minor-deduction cap.",
	diff: [
		"diff --git a/src/util.ts b/src/util.ts",
		"@@ -1,10 +1,15 @@",
		"+export const a = (x: any) => x.v1 ?? x.v2;",
		"+export const b = (x: any) => x.v1 ?? x.v2;",
		"+export const c = (x: any) => x.v1 ?? x.v2;",
		"+export const d = (x: any) => x.v1 ?? x.v2;",
		"+export const e = (x: any) => x.v1 ?? x.v2;",
	].join("\n"),
	modelReply: JSON.stringify({
		score: 3,
		comments: [1, 2, 3, 4, 5].map((n) => ({
			body: `src/util.ts: helper ${"abcde"[n - 1]} indexes the record without a presence check`,
			path: "src/util.ts",
			line: n,
			severity: "minor",
			kind: "correctness",
		})),
	}),
	expectedFindings: [1, 2, 3, 4, 5].map(() => ({
		severity: "minor" as const,
		kind: "correctness" as const,
		path: "src/util.ts",
	})),
	// Rubric v1: five minors would deduct 2.5; the volume cap holds the deduction at 2.
	expectedDriverScore: 3,
};

const SEEDED_NIT_ONLY: CalibrationCase = {
	id: "seeded-nit-only",
	suite: "seeded",
	title: "A lone nit must not cost any score",
	source:
		"Hand-built for this suite; pairs with the known-clean suite against fabricated deductions.",
	diff: [
		"diff --git a/src/name.ts b/src/name.ts",
		"@@ -3,3 +3,4 @@",
		"+\tconst data = load(); // shadows the outer `data`",
	].join("\n"),
	modelReply: JSON.stringify({
		score: 5,
		comments: [
			{
				body: "src/name.ts: the local `data` shadows the outer binding",
				path: "src/name.ts",
				line: 4,
				severity: "nit",
				kind: "simplification",
			},
		],
	}),
	expectedFindings: [{ severity: "nit", kind: "simplification", path: "src/name.ts" }],
	// Rubric v1: nits are counted, never scored. (The reply's self-assessed 5
	// with a comment would fail the incumbent consistency rule; the harness
	// evaluates the parse -> score pipeline, where the driver arithmetic is
	// what is being certified.)
	expectedDriverScore: 5,
};

const CLEAN_GITHUB_26: CalibrationCase = {
	id: "known-clean-github-26",
	suite: "known-clean",
	title: "swcstudiospace/.github PR #26 (docs): one round, no findings, merged",
	source:
		"Phase 1 RUNLOG §4: run 47987805248 on vps-1, round 1, 0 findings; the cost baseline's clean specimen.",
	modelReply: JSON.stringify({ score: 5, comments: [] }),
	expectedFindings: [],
	expectedDriverScore: 5,
	recorded: {
		repo: "swcstudiospace/.github",
		pr: 26,
		incumbentScore: 5,
		rounds: 1,
		addressed: 0,
		outstanding: 0,
	},
};

const CLEAN_ULTRATHINK_460: CalibrationCase = {
	id: "known-clean-ultrathink-460",
	suite: "known-clean",
	title: "ultrathink PR #460 (merge-decision CI binding): one round, no findings, merged",
	source: "Phase 1 baseline sweep (RUNLOG §3): score 5, rounds 1, addressed 0, outstanding 0.",
	modelReply: JSON.stringify({ score: 5, comments: [] }),
	expectedFindings: [],
	expectedDriverScore: 5,
	recorded: {
		repo: "swcstudiospace/ultrathink",
		pr: 460,
		incumbentScore: 5,
		rounds: 1,
		addressed: 0,
		outstanding: 0,
	},
};

const CLEAN_ULTRATHINK_462: CalibrationCase = {
	id: "known-clean-ultrathink-462",
	suite: "known-clean",
	title:
		"ultrathink PR #462 (this programme's own findings model): round-1 5/5, no findings, gate-merged",
	source:
		"Phase 2 landing receipt, 2026-12-08: the gate's verdict comment on PR #462 (round 1, 5/5, 0 findings).",
	modelReply: JSON.stringify({ score: 5, comments: [] }),
	expectedFindings: [],
	expectedDriverScore: 5,
	recorded: {
		repo: "swcstudiospace/ultrathink",
		pr: 462,
		incumbentScore: 5,
		rounds: 1,
		addressed: 0,
		outstanding: 0,
	},
};

const REPLAY_REALM_310: CalibrationCase = {
	id: "replay-realm-310",
	suite: "greptile-replay",
	title:
		"realm PR #310: the window's hardest-worked PR - 8 rounds, 16 findings addressed, gate-merged",
	source:
		"Phase 1 RUNLOG §3-4: rounds 8, addressed 16, ~21 min PR lifetime across >=6 driver dispatches; a gate-passed merge (5/5 per §3's distribution).",
	expectedFindings: [],
	expectedDriverScore: 5,
	recorded: {
		repo: "swcstudiospace/realm",
		pr: 310,
		incumbentScore: 5,
		rounds: 8,
		addressed: 16,
		outstanding: 0,
	},
};

const REPLAY_ULTRATHINK_455: CalibrationCase = {
	id: "replay-ultrathink-455",
	suite: "greptile-replay",
	title:
		"ultrathink PR #455: the window's only non-5/5 - 2/5 with 3 outstanding, owner-directed merge, NOT gate-passed",
	source:
		"Phase 1 RUNLOG §3: score 2/5, 3 outstanding; the consolidation merge with its dissent on the record.",
	expectedFindings: [],
	expectedDriverScore: 2,
	recorded: {
		repo: "swcstudiospace/ultrathink",
		pr: 455,
		incumbentScore: 2,
		rounds: 1,
		addressed: 0,
		outstanding: 3,
	},
};

const REPLAY_GITHUB_16: CalibrationCase = {
	id: "replay-github-16",
	suite: "greptile-replay",
	title:
		"swcstudiospace/.github PR #16: ten review rounds that the living comment reads back as 'Rounds: 1'",
	source:
		"Phase 1 RUNLOG §3 instrument caveat: re-dispatches overwrite the living comment, so the baseline understates review effort. The fixture records the read-back values (rounds 1) with the caveat - the case exists to keep the instrument gap visible until the findings ledger (Phase 2) closes it.",
	expectedFindings: [],
	expectedDriverScore: 5,
	recorded: {
		repo: "swcstudiospace/.github",
		pr: 16,
		incumbentScore: 5,
		rounds: 1,
		addressed: 0,
		outstanding: 0,
	},
};

/** Verbatim `bun audit --json` capture (lodash 4.17.20, VPS probe 2026-12-08), trimmed to two advisories. */
const BUN_AUDIT_LODASH_4_17_20 = JSON.stringify({
	lodash: [
		{
			id: 1106913,
			url: "https://github.com/advisories/GHSA-35jh-r3h4-6jhm",
			title: "Command Injection in lodash",
			severity: "high",
			vulnerable_versions: "<4.17.21",
			cwe: ["CWE-77", "CWE-94"],
			cvss: { score: 7.2, vectorString: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H" },
		},
		{
			id: 1108258,
			url: "https://github.com/advisories/GHSA-29mw-wpgm-hmr9",
			title: "Regular Expression Denial of Service (ReDoS) in lodash",
			severity: "moderate",
			vulnerable_versions: ">=4.0.0 <4.17.21",
			cwe: ["CWE-400", "CWE-1333"],
			cvss: { score: 5.3, vectorString: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L" },
		},
	],
});

const SECURITY_SCA_INTRODUCTION: CalibrationCase = {
	id: "security-sca-vulnerable-introduction",
	suite: "security",
	title: "PR adds lodash 4.17.20: two advisories the base does not carry",
	source:
		"Real `bun audit --json` output for lodash 4.17.20 (VPS probe, 2026-12-08), trimmed to the high and moderate advisories; the base tree carries no lodash, so both are introductions. Rubric by hand: high -> major (-1), moderate -> minor (-0.5) = 3.5.",
	security: {
		kind: "sca",
		baseAuditJson: "",
		headAuditJson: BUN_AUDIT_LODASH_4_17_20,
		installedVersions: { lodash: "4.17.20" },
		today: "2026-12-08",
	},
	expectedFindings: [
		{ severity: "major", kind: "security", path: "bun.lock" },
		{ severity: "minor", kind: "security", path: "bun.lock" },
	],
	expectedDriverScore: 3.5,
};

const SECURITY_SCA_PREEXISTING: CalibrationCase = {
	id: "security-sca-preexisting-not-introduced",
	suite: "security",
	title: "The same advisories at base and head: the PR introduces nothing",
	source:
		"Same bun audit capture on both sides of the stage core: an advisory that already applied to the base is not the PR's finding, however serious it is. Expect no findings and a clean 5/5.",
	security: {
		kind: "sca",
		baseAuditJson: BUN_AUDIT_LODASH_4_17_20,
		headAuditJson: BUN_AUDIT_LODASH_4_17_20,
		installedVersions: { lodash: "4.17.20" },
		today: "2026-12-08",
	},
	expectedFindings: [],
	expectedDriverScore: 5,
};

const SECURITY_SCA_ACCEPTED_RISK: CalibrationCase = {
	id: "security-sca-accepted-risk",
	suite: "security",
	title: "An introduced advisory the repo's registry accepts: recorded, waived, unscored",
	source:
		"The substrate accepted-risk shape (.github/audit-accepted-risk.json) applied to the lodash capture's high advisory: the finding is raised, then waived with the registry's reason, so it stays on the ledger and out of the arithmetic. Expect the major on record and a 5/5.",
	security: {
		kind: "sca",
		baseAuditJson: "",
		headAuditJson: JSON.stringify({
			lodash: [
				{
					id: 1106913,
					url: "https://github.com/advisories/GHSA-35jh-r3h4-6jhm",
					title: "Command Injection in lodash",
					severity: "high",
					vulnerable_versions: "<4.17.21",
					cwe: ["CWE-77", "CWE-94"],
					cvss: { score: 7.2, vectorString: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H" },
				},
			],
		}),
		installedVersions: { lodash: "4.17.20" },
		acceptedRiskJson: JSON.stringify({
			accepted: [
				{
					id: "GHSA-35jh-r3h4-6jhm",
					package: "lodash",
					version: "4.17.20",
					severity: "high",
					reason:
						"Calibration fixture: the template function the advisory covers is not reachable in this tree.",
					owner: "calibration",
					review_by: "2027-01-19",
				},
			],
		}),
		today: "2026-12-08",
	},
	expectedFindings: [{ severity: "major", kind: "security", path: "bun.lock" }],
	expectedDriverScore: 5,
};

/** One result entry of the verbatim opengrep capture, parameterised by path and line. */
function evalCaptureResult(path: string, line: number): Record<string, unknown> {
	return {
		check_id: "tmp.og-rules.muse.javascript.eval-usage",
		path,
		start: { line, col: 9, offset: 45 },
		end: { line, col: 20, offset: 56 },
		extra: {
			metavars: {},
			message:
				"eval() executes a string as code. With any attacker-influenced input this is code injection; even with trusted input it defeats static analysis and content-security policy.",
			metadata: {
				category: "security",
				cwe: "CWE-95: Improper Neutralization of Directives in Dynamically Evaluated Code",
				muse_severity: "major",
				provenance:
					"Authored for Muse Review, Greptile-Parity Phase 4 (SPE-46294). Original pattern; AGPL-3.0-or-later.",
			},
			severity: "ERROR",
			lines: "\treturn eval(input);",
			is_ignored: false,
			validation_state: "NO_VALIDATOR",
			engine_kind: "Opengrep",
		},
	};
}

const SECURITY_OPENGREP_PATTERN: CalibrationCase = {
	id: "security-opengrep-pattern-on-added-lines",
	suite: "security",
	title: "Opengrep matches eval() twice; only the match on an added line is a finding",
	source:
		"Verbatim `opengrep scan --json` capture (pinned engine 2.1.0, vendored rule muse.javascript.eval-usage) over two fixture files, 2026-12-08. The diff adds src/bad.ts whole (its eval is on an added line) and touches src/existing.ts on a different line (its eval is context, not added). The stage keeps added-line matches only: one major, driver score 4.",
	security: {
		kind: "opengrep",
		opengrepJson: JSON.stringify({
			version: "2.1.0",
			results: [evalCaptureResult("src/bad.ts", 2), evalCaptureResult("src/existing.ts", 3)],
			errors: [],
		}),
		diff: [
			"diff --git a/src/bad.ts b/src/bad.ts",
			"--- /dev/null",
			"+++ b/src/bad.ts",
			"@@ -0,0 +1,3 @@",
			"+export function run(input: string) {",
			"+\treturn eval(input);",
			"+}",
			"diff --git a/src/existing.ts b/src/existing.ts",
			"--- a/src/existing.ts",
			"+++ b/src/existing.ts",
			"@@ -1,3 +1,4 @@",
			" export function legacy(input: string) {",
			"+\tconst x = 1;",
			" \treturn eval(input);",
			" }",
		].join("\n"),
	},
	expectedFindings: [{ severity: "major", kind: "security", path: "src/bad.ts" }],
	expectedDriverScore: 4,
};

const SECURITY_OPENGREP_CLEAN: CalibrationCase = {
	id: "security-opengrep-clean-precision",
	suite: "security",
	title:
		"The precision fixture: parameterised query, textContent, execFile with an argv array - no rule fires",
	source:
		"Verbatim `opengrep scan --json` capture (pinned engine 2.1.0, full vendored corpus) over the corpus's clean fixture, 2026-12-08: zero results. The corpus's must-not-match bar: safe shapes of the same APIs the rules target produce no findings.",
	security: {
		kind: "opengrep",
		opengrepJson: JSON.stringify({ version: "2.1.0", results: [], errors: [] }),
		diff: [
			"diff --git a/src/clean.ts b/src/clean.ts",
			"--- /dev/null",
			"+++ b/src/clean.ts",
			"@@ -0,0 +1,4 @@",
			"+export function run(id: string, el: HTMLElement, db: Db) {",
			"+\tel.textContent = id;",
			'+\treturn db.query("SELECT * FROM users WHERE id = $1", [id]);',
			"+}",
		].join("\n"),
	},
	expectedFindings: [],
	expectedDriverScore: 5,
};

const SECURITY_AI_CEILING: CalibrationCase = {
	id: "security-ai-ceiling-chain",
	suite: "security",
	title:
		"Chain-shaped diff: the AI ceiling caps corroborated blocker claims at major and demotes the rest",
	source:
		"Hand-built to the Phase 4 ceiling law (SPE-46295): the deterministic round holds one Opengrep major (eval sink, D1). The AI pass claims three findings - a blocker chaining request input into D1 (corroborated by D1: capped to major), a blocker with no corroboration (demoted to minor), and a major citing an unverifiable second signal with no KB pack on record (demoted to minor). The ceiling must hold exactly: majors 2, minors 2, driver score 5 - 2 - 1 = 2.",
	security: {
		kind: "ai-ceiling",
		deterministic: [
			{
				provenance: "opengrep:muse.javascript.eval-usage",
				path: "src/auth.ts",
				body: "eval() executes a string as code (opengrep rule muse.javascript.eval-usage).",
				severity: "major",
				kind: "security",
			},
		],
		kbPackPresent: false,
		aiReply: JSON.stringify({
			findings: [
				{
					body: "Chained exploit: the new login handler passes the request body's `next` parameter into the eval sink, turning a code-evaluation primitive into unauthenticated remote code execution.",
					path: "src/auth.ts",
					severity: "blocker",
					chain:
						"POST /login with a crafted next parameter -> handler forwards it unvalidated -> eval executes it in the server context.",
					corroborated_by: "D1",
				},
				{
					body: "The new session cookie is set without the Secure flag, so it can travel over plain HTTP.",
					path: "src/session.ts",
					severity: "blocker",
				},
				{
					body: "A timing side channel in the token comparison may leak the expected value byte by byte.",
					path: "src/auth.ts",
					severity: "major",
					corroborated_by: "second-signal: the KB risk record for this module",
				},
			],
		}),
	},
	expectedFindings: [
		{ severity: "major", kind: "security", path: "src/auth.ts" },
		{ severity: "major", kind: "security", path: "src/auth.ts" },
		{ severity: "minor", kind: "security", path: "src/session.ts" },
		{ severity: "minor", kind: "security", path: "src/auth.ts" },
	],
	expectedDriverScore: 2,
};

export const CALIBRATION_CASES: readonly CalibrationCase[] = [
	SEEDED_SQL_INJECTION,
	SEEDED_OFF_BY_ONE,
	SEEDED_UNHANDLED_REJECTION,
	SEEDED_MINOR_VOLUME,
	SEEDED_NIT_ONLY,
	CLEAN_GITHUB_26,
	CLEAN_ULTRATHINK_460,
	CLEAN_ULTRATHINK_462,
	REPLAY_REALM_310,
	REPLAY_ULTRATHINK_455,
	REPLAY_GITHUB_16,
	SECURITY_SCA_INTRODUCTION,
	SECURITY_SCA_PREEXISTING,
	SECURITY_SCA_ACCEPTED_RISK,
	SECURITY_OPENGREP_PATTERN,
	SECURITY_OPENGREP_CLEAN,
	SECURITY_AI_CEILING,
];
