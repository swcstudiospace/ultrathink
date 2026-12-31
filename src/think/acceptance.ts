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
 * never touches a filesystem, a shell or a test runner itself. Every
 * kind is symmetric: a positive fact passes, a negative fact fails,
 * and no fact at all is UNRUN — partial caller knowledge degrades
 * to unrun, never to a fabricated pass or fail.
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

const COMMAND_RUNNERS: ReadonlySet<string> = new Set([
	"bun",
	"bunx",
	"npm",
	"npx",
	"node",
	"deno",
	"git",
	"gh",
	"python3",
	"python",
	"cargo",
	"mix",
	"yarn",
	"pnpm",
	"make",
	"docker",
	"kubectl",
	"tailscale",
	"curl",
]);

/**
 * Does a backticked span read as a command line? A span ending in a
 * colon is a literal label (\`Ship readiness:\`), and a prose phrase
 * is not a command just because it is backticked: the first token
 * must be a known runner or a path-like executable, with arguments
 * after it.
 */
function looksLikeCommand(span: string): boolean {
	if (span.endsWith(":")) return false;
	const tokens = span.split(/\s+/);
	if (tokens.length < 2) return false;
	const head = tokens[0] as string;
	return COMMAND_RUNNERS.has(head) || /[/.]/.test(head);
}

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
		if (looksLikeCommand(backticked)) {
			return { criterion, kind: "command", target: backticked, basis: "backticked command line" };
		}
		// A backticked literal or phrase: fall through — the rest of
		// the chain classifies the criterion as written.
	}
	const testNamed = /\btest(?:s|ing)?\s+(?:named\s+|called\s+)?["']?([A-Za-z0-9_./-]+)["']?/i.exec(
		criterion,
	);
	// The captured word must be shaped like a test NAME (an internal
	// separator or path character): "All 18 readiness tests pass"
	// captures "pass." — a verb with the sentence's full stop — and
	// must not become a test check.
	const testName = (testNamed?.[1] as string | undefined)?.replace(/\.$/, "");
	const nameShaped =
		testName !== undefined && (/[-_/]/.test(testName) || /\.[a-z]/i.test(testName));
	if (testNamed && nameShaped && !METRIC_PATTERN.test(criterion)) {
		return { criterion, kind: "test", target: testName as string, basis: "names a test" };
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
	/** Files the caller probed and found ABSENT — absence from filesPresent alone is unrun, not fail. */
	filesAbsent: ReadonlySet<string>;
	commandExitCodes: ReadonlyMap<string, number>;
	testsPassing: ReadonlySet<string>;
	testsFailing: ReadonlySet<string>;
	metricSatisfied: ReadonlySet<string>;
	/** Criteria (exact text) whose threshold the caller observed VIOLATED. */
	metricViolated: ReadonlySet<string>;
	/** Criteria (exact text) a human has settled, with the outcome recorded elsewhere. */
	manualSettled: ReadonlySet<string>;
	/** Criteria (exact text) a human examined and REJECTED. */
	manualRejected: ReadonlySet<string>;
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
					outcome = facts.filesPresent.has(check.target)
						? "pass"
						: facts.filesAbsent.has(check.target)
							? "fail"
							: "unrun";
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
				outcome = facts.metricSatisfied.has(check.criterion)
					? "pass"
					: facts.metricViolated.has(check.criterion)
						? "fail"
						: "unrun";
				break;
			case "manual":
				outcome = facts.manualSettled.has(check.criterion)
					? "pass"
					: facts.manualRejected.has(check.criterion)
						? "fail"
						: "unrun";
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
