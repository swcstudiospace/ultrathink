// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	type AcceptanceFacts,
	compileAcceptanceCriteria,
	compileCriterion,
	evaluateAcceptance,
} from "./acceptance.ts";

const SPEC = `<UPLIFTED_PROMPT>
<ACCEPTANCE_CRITERIA>
- The module \`src/ship/readiness.ts\` exists.
- Running \`bun test src/ship\` exits clean.
- The test named readiness-blocks-on-open-blockers passes.
- p95 latency stays under 200 ms.
- The operator is happy with the result.
</ACCEPTANCE_CRITERIA>
</UPLIFTED_PROMPT>`;

const EMPTY_FACTS: AcceptanceFacts = {
	filesPresent: new Set(),
	filesAbsent: new Set(),
	commandExitCodes: new Map(),
	testsPassing: new Set(),
	testsFailing: new Set(),
	metricSatisfied: new Set(),
	metricViolated: new Set(),
	manualSettled: new Set(),
	manualRejected: new Set(),
};

describe("compileAcceptanceCriteria (feature 9)", () => {
	test("classifies each criterion by what would settle it", () => {
		const checks = compileAcceptanceCriteria(SPEC);
		expect(checks.map((c) => c.kind)).toEqual([
			"file-exists",
			"command",
			"test",
			"metric",
			"manual",
		]);
		expect(checks[0]!.target).toBe("src/ship/readiness.ts");
		expect(checks[1]!.target).toBe("bun test src/ship");
	});

	test("nothing is dropped: prose criteria become manual checks", () => {
		const check = compileCriterion("Users are happy with the result.");
		expect(check.kind).toBe("manual");
		expect(check.target).toBeNull();
	});
});

describe("evaluateAcceptance", () => {
	test("absence of a fact is unrun, never a pass — or a fail", () => {
		const summary = evaluateAcceptance(compileAcceptanceCriteria(SPEC), EMPTY_FACTS);
		expect(summary.failing).toBe(0);
		expect(summary.passing).toBe(0);
		expect(summary.unrun).toBe(5);
		expect(summary.manual).toBe(1);
	});

	test("a probed-absent file fails; a violated metric and a rejected manual fail too", () => {
		const checks = compileAcceptanceCriteria(SPEC);
		const facts: AcceptanceFacts = {
			...EMPTY_FACTS,
			filesAbsent: new Set(["src/ship/readiness.ts"]),
			metricViolated: new Set([checks[3]!.criterion]),
			manualRejected: new Set([checks[4]!.criterion]),
		};
		const summary = evaluateAcceptance(checks, facts);
		expect(summary.failing).toBe(3);
	});

	test("a backticked literal phrase is not a command (F-2)", () => {
		const check = compileCriterion("The line containing `Ship readiness:` is rendered.");
		expect(check.kind).toBe("manual");
	});

	test("'tests pass' prose does not compile to a test named 'pass' (F-3)", () => {
		const check = compileCriterion("All 18 readiness tests pass.");
		expect(check.kind).not.toBe("test");
	});

	test("supplied facts settle their checks", () => {
		const checks = compileAcceptanceCriteria(SPEC);
		const facts: AcceptanceFacts = {
			...EMPTY_FACTS,
			filesPresent: new Set(["src/ship/readiness.ts"]),
			commandExitCodes: new Map([["bun test src/ship", 0]]),
			testsPassing: new Set(["readiness-blocks-on-open-blockers"]),
			metricSatisfied: new Set([checks[3]!.criterion]),
			manualSettled: new Set([checks[4]!.criterion]),
		};
		const summary = evaluateAcceptance(checks, facts);
		expect(summary.passing).toBe(5);
		expect(summary.failing).toBe(0);
		expect(summary.unrun).toBe(0);
	});

	test("a failing command and a failing test read as fail", () => {
		const checks = compileAcceptanceCriteria(SPEC);
		const facts: AcceptanceFacts = {
			...EMPTY_FACTS,
			filesPresent: new Set(["src/ship/readiness.ts"]),
			commandExitCodes: new Map([["bun test src/ship", 1]]),
			testsFailing: new Set(["readiness-blocks-on-open-blockers"]),
		};
		const summary = evaluateAcceptance(checks, facts);
		expect(summary.failing).toBe(2);
	});
});
