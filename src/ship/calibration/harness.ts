// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Calibration harness for the findings model + driver scoring
 * (Greptile-Parity Phase 2, SPE-46285). The harness certifies the DRIVER,
 * offline and deterministically: for every case carrying a model reply it
 * runs the real pipeline (parseReview -> reconcileRound -> computeDriverScore)
 * and checks the findings and the score against the case's hand-worked
 * expectation. For greptile-replay fixtures (no reply to run - the raw
 * sweep data did not survive, and the findings' severities were never
 * recorded) it checks the recorded incumbent outcome for consistency with
 * the model's own rules; re-reviewing those PRs live is Phase 7
 * certification work, and this harness does not pretend otherwise.
 *
 * Run it via `bun scripts/run-calibration.ts` (report + exit code) or from
 * the test suite (harness.test.ts), which fails on any case failure.
 */
import { enforceAiCeiling, parseAiReply } from "../ai-security.ts";
import { parseReview } from "../claude-review.ts";
import {
	computeDriverScore,
	createLedger,
	reconcileRound,
	type Finding,
	type RawFinding,
	type StageRun,
} from "../findings.ts";
import { opengrepFindingsFromOutput } from "../opengrep.ts";
import {
	applyScaWaivers,
	parseAcceptedRisk,
	parseBunAudit,
	scaFindingsFromAudits,
} from "../sca.ts";
import { parseDiffAddedLines } from "../security.ts";
import {
	CALIBRATION_CASES,
	type CalibrationCase,
	type CalibrationSuite,
	type SecurityCasePayload,
} from "./cases.ts";

export interface CaseResult {
	id: string;
	suite: CalibrationSuite;
	ok: boolean;
	detail: string;
}

const STAGES_RAN: readonly StageRun[] = [
	{ stage: "incumbent", status: "ran" },
	{ stage: "sca", status: "ran" },
	{ stage: "opengrep", status: "ran" },
	{ stage: "ai-security", status: "ran" },
];

/** Every stage the driver runs, recorded as ran: the security cases score against the full stage roster. */
const ALL_STAGES_RAN: readonly StageRun[] = [
	{ stage: "incumbent", status: "ran" },
	{ stage: "sca", status: "ran" },
	{ stage: "opengrep", status: "ran" },
	{ stage: "ai-security", status: "ran" },
];

/**
 * Runs a security case's recorded stage inputs through the stage's real
 * core (Greptile-Parity Phase 4): the same pure functions the CI driver
 * calls, over fixtures in the tools' real output shapes. The findings are
 * reconciled into a ledger (waivers applied for SCA) and scored with
 * every stage recorded as ran.
 */
function scoreFromSecurityCase(
	calibrationCase: CalibrationCase,
): { score: number; findings: Finding[] } | { error: string } {
	const payload: SecurityCasePayload | undefined = calibrationCase.security;
	if (!payload) return { error: "security case carries no stage payload" };
	const ledger = createLedger("calibration/harness", 1);
	try {
		if (payload.kind === "sca") {
			const core = scaFindingsFromAudits({
				base: parseBunAudit(payload.baseAuditJson),
				head: parseBunAudit(payload.headAuditJson),
				lockfile: "bun.lock",
				installedVersions: new Map(Object.entries(payload.installedVersions ?? {})),
				acceptedRisks: parseAcceptedRisk(payload.acceptedRiskJson ?? ""),
				today: payload.today,
			});
			reconcileRound(ledger, core.raws, { round: 1, headSha: "calibration" });
			applyScaWaivers(ledger, core.waivers, 1);
		} else if (payload.kind === "opengrep") {
			const { raws } = opengrepFindingsFromOutput(
				payload.opengrepJson,
				parseDiffAddedLines(payload.diff),
			);
			reconcileRound(ledger, raws, { round: 1, headSha: "calibration" });
		} else if (payload.kind === "ai-ceiling") {
			const parsed = parseAiReply(payload.aiReply);
			if (!parsed.ok) return { error: parsed.error };
			const deterministicRaws: RawFinding[] = payload.deterministic.map((d) => ({
				body: d.body,
				...(d.path ? { path: d.path } : {}),
				severity: d.severity,
				kind: d.kind,
				provenance: d.provenance,
			}));
			const outcome = enforceAiCeiling(parsed.findings, {
				deterministicRefs: new Set(payload.deterministic.map((_, i) => `D${i + 1}`)),
				kbPackPresent: payload.kbPackPresent ?? false,
			});
			reconcileRound(ledger, [...deterministicRaws, ...outcome.raws], {
				round: 1,
				headSha: "calibration",
			});
		} else {
			// Unreachable while SecurityCasePayload has three kinds; kept so a
			// future fourth kind fails the case loudly instead of scoring it.
			const kind: string = (payload as { kind: string }).kind;
			return { error: `security payload kind "${kind}" is not wired into the harness yet` };
		}
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
	return {
		score: computeDriverScore(ledger.findings, ALL_STAGES_RAN).score,
		findings: ledger.findings,
	};
}

/** Scores a case's expected findings directly (no reply to parse). */
function scoreFromExpected(calibrationCase: CalibrationCase): {
	score: number;
	findings: Finding[];
} {
	const ledger = createLedger("calibration/harness", 1);
	const raws: RawFinding[] = calibrationCase.expectedFindings.map((expected, i) => ({
		body: `${calibrationCase.title} (expected finding ${i + 1})`,
		...(expected.path ? { path: expected.path } : {}),
		severity: expected.severity,
		kind: expected.kind,
		provenance: "incumbent",
	}));
	reconcileRound(ledger, raws, { round: 1, headSha: "calibration" });
	return {
		score: computeDriverScore(ledger.findings, STAGES_RAN).score,
		findings: ledger.findings,
	};
}

/** Runs a case's model reply through the real parse -> reconcile -> score pipeline. */
function scoreFromReply(
	calibrationCase: CalibrationCase,
): { score: number; findings: Finding[] } | { error: string } {
	const parsed = parseReview(calibrationCase.modelReply as string);
	if (!parsed.ok) return { error: `model reply did not parse: ${parsed.error}` };
	const ledger = createLedger("calibration/harness", 1);
	const raws: RawFinding[] = parsed.comments.map((comment) => ({
		body: comment.body,
		...(comment.path ? { path: comment.path } : {}),
		...(comment.line ? { line: comment.line } : {}),
		severity: comment.severity,
		kind: comment.kind,
		provenance: "incumbent",
	}));
	reconcileRound(ledger, raws, { round: 1, headSha: "calibration" });
	return {
		score: computeDriverScore(ledger.findings, STAGES_RAN).score,
		findings: ledger.findings,
	};
}

function findingsMatch(findings: readonly Finding[], calibrationCase: CalibrationCase): boolean {
	if (findings.length !== calibrationCase.expectedFindings.length) return false;
	const actual = findings.map((f) => `${f.severity}/${f.kind}/${f.location?.path ?? ""}`).sort();
	const expected = calibrationCase.expectedFindings
		.map((e) => `${e.severity}/${e.kind}/${e.path ?? ""}`)
		.sort();
	return actual.every((value, i) => value === expected[i]);
}

/** Evaluates one case. Pure and offline: no network, no model call, no clock. */
export function evaluateCase(calibrationCase: CalibrationCase): CaseResult {
	const fail = (detail: string): CaseResult => ({
		id: calibrationCase.id,
		suite: calibrationCase.suite,
		ok: false,
		detail,
	});
	if (calibrationCase.suite === "greptile-replay") {
		// Fixtures-with-runner: the recorded outcome is checked against the
		// model's consistency rules (an incumbent score below 5 must come
		// with outstanding findings; a clean record must read 5/5). The
		// driver score itself cannot be recomputed - severities were never
		// recorded - and the case does not claim it can.
		const recorded = calibrationCase.recorded;
		if (!recorded) return fail("replay fixture carries no recorded outcome");
		if (
			recorded.outstanding > 0 &&
			(recorded.incumbentScore === null || recorded.incumbentScore >= 5)
		) {
			return fail(
				`recorded outcome is inconsistent: ${recorded.outstanding} outstanding finding(s) with incumbent score ${recorded.incumbentScore}/5`,
			);
		}
		if (recorded.outstanding === 0 && recorded.incumbentScore !== 5) {
			return fail(
				`recorded outcome is inconsistent: nothing outstanding but incumbent score ${recorded.incumbentScore}/5`,
			);
		}
		return {
			id: calibrationCase.id,
			suite: calibrationCase.suite,
			ok: true,
			detail: `recorded outcome consistent (${recorded.repo}#${recorded.pr}: score ${recorded.incumbentScore}/5, rounds ${recorded.rounds}, addressed ${recorded.addressed}, outstanding ${recorded.outstanding}); live re-review is Phase 7 work`,
		};
	}
	const scored =
		calibrationCase.suite === "security"
			? scoreFromSecurityCase(calibrationCase)
			: calibrationCase.modelReply
				? scoreFromReply(calibrationCase)
				: scoreFromExpected(calibrationCase);
	if ("error" in scored) return fail(scored.error);
	if (!findingsMatch(scored.findings, calibrationCase)) {
		return fail(
			`findings mismatch: got [${scored.findings.map((f) => `${f.severity}/${f.kind}`).join(", ")}], expected [${calibrationCase.expectedFindings.map((e) => `${e.severity}/${e.kind}`).join(", ")}]`,
		);
	}
	if (scored.score !== calibrationCase.expectedDriverScore) {
		return fail(
			`driver score ${scored.score}/5, expected ${calibrationCase.expectedDriverScore}/5 under rubric v2`,
		);
	}
	return {
		id: calibrationCase.id,
		suite: calibrationCase.suite,
		ok: true,
		detail: `driver score ${scored.score}/5 as expected; ${scored.findings.length} finding(s) matched`,
	};
}

/** Evaluates every case (or one suite) in declaration order. */
export function runCalibration(
	cases: readonly CalibrationCase[] = CALIBRATION_CASES,
	suite?: CalibrationSuite,
): CaseResult[] {
	return cases.filter((c) => !suite || c.suite === suite).map(evaluateCase);
}

/** One-line-per-case report plus a summary line; the CLI prints this verbatim. */
export function summariseCalibration(results: readonly CaseResult[]): string {
	const lines = results.map(
		(result) => `${result.ok ? "PASS" : "FAIL"}  ${result.id} (${result.suite}): ${result.detail}`,
	);
	const passed = results.filter((r) => r.ok).length;
	lines.push(
		`calibration: ${passed}/${results.length} cases pass (suites: seeded, known-clean, greptile-replay fixtures, security)`,
	);
	return lines.join("\n");
}
