// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Executable acceptance criteria (Ultrathink 40 feature 9). Pure:
 * no I/O, deterministic.
 *
 * A plan's acceptance criteria are compiled into CHECKS a gate can
 * actually run, instead of prose it ignores. The compiler classifies
 * each criterion by what would settle it:
 *
 *   - a backticked path           -> file-exists check
 *   - a backticked command        -> command check (its exit code)
 *   - a named test                 -> test check
 *   - a numeric threshold          -> metric check
 *   - anything else                -> MANUAL check
 *
 * A manual check is recorded, never dropped and never silently
 * passed: it is the honest residue — criteria a human must settle —
 * and the summary counts it as unrun until a fact says otherwise.
 * Facts come from the caller through `AcceptanceFacts`; this module
 * never touches a filesystem, a shell or a test runner itself. The
 * file set must be the caller's COMPLETE observed listing: a target
 * absent from it is absent, not merely unchecked.
 */
import { criteriaLines } from "../uplift/spec-quality.ts";

export type AcceptanceCheckKind = "file-exists" | "command" | "test" | "metric" | "manual";

export interface AcceptanceCheck {
	/** The criterion as written in the spec. */
	criterion: string;
	kind: AcceptanceCheckKind;
	/** What the check observes: a path, a command, a test name, or a threshold expression. */
	target: string | null;
	/** Why it classified this way — the audit trail for the classification itself. */
	basis: string;
}

const METRIC_PATTERN =
	/(>=|<=|≥|≤|>|<|\bno more than\b|\bat least\b|\bat most\b|\bunder\b|\bover\b)[^.;\n]*\d/;

export function compileCriterion(criterion: string): AcceptanceCheck {
	const backticked = /`([^`]+)`/.exec(criterion)?.[1]?.trim();
	if (backticked) {
		if (!/\s/.test(backticked) && (/[/.]/.test(backticked) || /^[a-z0-9_-]+$/i.test(backticked))) {
			// A single path-like token. A bare word with no path
			// shape reads as a test name more often than a file.
			if (/[/.]/.test(backticked)) {
				return { criterion, kind: "file-exists", target: backticked, basis: "backticked path" };
			}
			return {
				criterion,
				kind: "test",
				target: backticked,
				basis: "backticked bare name — read as a test name",
			};
		}
		return { criterion, kind: "command", target: backticked, basis: "backticked command line" };
	}
	const testNamed = /\btest(?:s|ing)?\s+(?:named\s+|called\s+)?["']?([A-Za-z0-9_./-]+)["']?/i.exec(
		criterion,
	);
	if (testNamed && !METRIC_PATTERN.test(criterion)) {
		return { criterion, kind: "test", target: testNamed[1], basis: "names a test" };
	}
	if (METRIC_PATTERN.test(criterion)) {
		const hit = METRIC_PATTERN.exec(criterion);
		return {
			criterion,
			kind: "metric",
			target: hit ? criterion.slice(hit.index).slice(0, 80) : null,
			basis: "carries a numeric threshold",
		};
	}
	return {
		criterion,
		kind: "manual",
		target: null,
		basis: "no machine-observable target in the criterion as written",
	};
}

/** Compile every criterion in an ACCEPTANCE_CRITERIA body (or a whole spec XML). */
export function compileAcceptanceCriteria(source: string): AcceptanceCheck[] {
	const body = source.includes("<ACCEPTANCE_CRITERIA>")
		? (/<ACCEPTANCE_CRITERIA>([\s\S]*?)<\/ACCEPTANCE_CRITERIA>/.exec(source)?.[1] ?? "")
		: source;
	return criteriaLines(body).map(compileCriterion);
}

export interface AcceptanceFacts {
	filesPresent: ReadonlySet<string>;
	commandExitCodes: ReadonlyMap<string, number>;
	testsPassing: ReadonlySet<string>;
	testsFailing: ReadonlySet<string>;
	metricSatisfied: ReadonlySet<string>;
	/** Criteria (exact text) a human has settled, with the outcome recorded elsewhere. */
	manualSettled: ReadonlySet<string>;
}

export type CheckOutcome = "pass" | "fail" | "unrun";

export interface EvaluatedCheck extends AcceptanceCheck {
	outcome: CheckOutcome;
}

export interface AcceptanceSummary {
	total: number;
	passing: number;
	failing: number;
	unrun: number;
	manual: number;
	checks: EvaluatedCheck[];
}

/**
 * Evaluate compiled checks against caller-supplied facts. Absence
 * of a fact is UNRUN, never a pass — a gate that cannot see the
 * evidence does not get to claim it.
 */
export function evaluateAcceptance(
	checks: readonly AcceptanceCheck[],
	facts: AcceptanceFacts,
): AcceptanceSummary {
	const evaluated: EvaluatedCheck[] = checks.map((check) => {
		let outcome: CheckOutcome = "unrun";
		switch (check.kind) {
			case "file-exists":
				if (check.target) {
					outcome = facts.filesPresent.has(check.target) ? "pass" : "fail";
				}
				break;
			case "command":
				if (check.target && facts.commandExitCodes.has(check.target)) {
					outcome = facts.commandExitCodes.get(check.target) === 0 ? "pass" : "fail";
				}
				break;
			case "test":
				if (check.target) {
					outcome = facts.testsPassing.has(check.target)
						? "pass"
						: facts.testsFailing.has(check.target)
							? "fail"
							: "unrun";
				}
				break;
			case "metric":
				outcome = facts.metricSatisfied.has(check.criterion) ? "pass" : "unrun";
				break;
			case "manual":
				outcome = facts.manualSettled.has(check.criterion) ? "pass" : "unrun";
				break;
		}
		return { ...check, outcome };
	});
	return {
		total: evaluated.length,
		passing: evaluated.filter((c) => c.outcome === "pass").length,
		failing: evaluated.filter((c) => c.outcome === "fail").length,
		unrun: evaluated.filter((c) => c.outcome === "unrun").length,
		manual: evaluated.filter((c) => c.kind === "manual").length,
		checks: evaluated,
	};
}
