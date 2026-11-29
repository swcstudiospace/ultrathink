// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// Unit tests for the bun-native textual mutant runner (Phase 126, Wave 1B).
// Generation tests run on in-memory fixtures; the report test injects a stub
// test runner so no real `bun test` subprocess runs here.

import { describe, expect, test } from "bun:test";
import {
	applyMutant,
	generateMutants,
	maskLine,
	matchAccepted,
	runMutation,
	type AcceptedEntry,
	type Mutant,
} from "./mutate-workflow.ts";

function kindsFor(source: string): Mutant[] {
	return generateMutants("src/workflow/fixture.ts", source, { maxMutantsPerFile: 100 });
}

describe("mutate-workflow comparison flips", () => {
	test("all six operators flip to their complement", () => {
		const cases: Readonly<Record<string, string>> = {
			"===": "!==",
			"!==": "===",
			"<": ">=",
			">": "<=",
			"<=": ">",
			">=": "<",
		};
		for (const [op, flip] of Object.entries(cases)) {
			const mutants = kindsFor(`if (a ${op} b) {\n}\n`).filter((m) => m.kind === "comparison-flip");
			expect(mutants.length).toBe(1);
			expect(mutants[0]?.original).toBe(op);
			expect(mutants[0]?.replacement).toBe(flip);
			expect(mutants[0]?.line).toBe(1);
			// Applying the mutant splices exactly the operator span.
			const applied = applyMutant(`if (a ${op} b) {\n}\n`, mutants[0] as Mutant);
			expect(applied).toBe(`if (a ${flip} b) {\n}\n`);
		}
	});

	test("operators inside strings and comments never mutate", () => {
		const source = `const s = "a === b"; // x !== y\nif (a === s) {\n}\n`;
		const mutants = kindsFor(source).filter((m) => m.kind === "comparison-flip");
		expect(maskLine(`const s = "a === b"; // x !== y`).includes("==")).toBe(false);
		expect(mutants[0]?.line).toBe(2);
	});
});

describe("mutate-workflow boundary shifts", () => {
	test("numeric literals in guards shift by ±1", () => {
		const mutants = kindsFor("if (count >= 2) {\n}\n").filter((m) => m.kind === "boundary");
		expect(mutants.map((m) => m.replacement)).toEqual(["3", "1"]);
		expect(mutants.every((m) => m.original === "2")).toBe(true);
	});

	test("plain assignments are not guards, so their literals never mutate", () => {
		const mutants = kindsFor("const x = 5;\nlet y = x + 1;\n");
		expect(mutants.filter((m) => m.kind === "boundary")).toEqual([]);
	});
});

describe("mutate-workflow negation", () => {
	test("bare if condition is wrapped", () => {
		const mutants = kindsFor("if (ready) {\n}\n").filter((m) => m.kind === "negation");
		expect(mutants.length).toBe(1);
		expect(applyMutant("if (ready) {\n}\n", mutants[0] as Mutant)).toBe("if (!(ready)) {\n}\n");
	});

	test("existing bang in an if condition is dropped", () => {
		const mutants = kindsFor("if (!done) {\n}\n").filter((m) => m.kind === "negation");
		expect(mutants.length).toBe(1);
		expect(applyMutant("if (!done) {\n}\n", mutants[0] as Mutant)).toBe("if (done) {\n}\n");
	});

	test("boolean operators flip on guard lines", () => {
		const mutants = kindsFor("if (a && b) {\n}\n").filter((m) => m.kind === "negation");
		const flips = mutants.filter((m) => m.description.startsWith("flip boolean operator"));
		expect(flips.length).toBe(1);
		expect(flips[0]?.original).toBe("&&");
		expect(flips[0]?.replacement).toBe("||");
	});
});

describe("mutate-workflow early-return deletion", () => {
	test("single-line guarded return is deleted", () => {
		const source = "if (bad) return;\n";
		const mutants = kindsFor(source).filter((m) => m.kind === "early-return");
		expect(mutants.length).toBe(1);
		expect(applyMutant(source, mutants[0] as Mutant)).toBe("if (bad) ;\n");
	});

	test("return on the line under an if is deleted", () => {
		const source = "if (!ok) {\n  return null;\n}\n";
		const mutants = kindsFor(source).filter((m) => m.kind === "early-return");
		expect(mutants.length).toBe(1);
		expect(mutants[0]?.line).toBe(2);
		expect(applyMutant(source, mutants[0] as Mutant)).toBe("if (!ok) {\n\n}\n");
	});

	test("unguarded returns are left alone", () => {
		const mutants = kindsFor("function f() {\n  return 1;\n}\n").filter(
			(m) => m.kind === "early-return",
		);
		expect(mutants).toEqual([]);
	});
});

describe("mutate-workflow generation limits", () => {
	test("per-file cap keeps line order and unique ids", () => {
		const source = "if (a === b) {\n}\nif (c !== d) {\n}\nif (e < f) {\n}\n";
		const mutants = generateMutants("src/workflow/fixture.ts", source, {
			maxMutantsPerFile: 2,
		});
		expect(mutants.length).toBe(2);
		expect(mutants[0]?.line).toBe(1);
		expect(new Set(mutants.map((m) => m.id)).size).toBe(2);
	});
});

describe("mutate-workflow accept-list", () => {
	const mutant = kindsFor("if (a === b) {\n}\n").find((m) => m.kind === "comparison-flip");
	if (mutant === undefined) {
		throw new Error("fixture must yield a comparison mutant");
	}

	test("line+kind match accepts with the recorded reason", () => {
		const accepted: AcceptedEntry[] = [
			{ file: "src/workflow/fixture.ts", line: 1, kind: "comparison-flip", reason: "same branch" },
		];
		expect(matchAccepted(mutant, accepted)?.reason).toBe("same branch");
	});

	test("wrong line, kind, or original never matches", () => {
		const miss: AcceptedEntry[] = [
			{ file: "src/workflow/fixture.ts", line: 2, reason: "no" },
			{ file: "src/workflow/fixture.ts", line: 1, kind: "boundary", reason: "no" },
			{ file: "src/workflow/fixture.ts", line: 1, original: "!==", reason: "no" },
			{ file: "src/workflow/other.ts", line: 1, reason: "no" },
		];
		expect(matchAccepted(mutant, miss)).toBeUndefined();
	});
});

describe("mutate-workflow report", () => {
	test("stubbed run yields per-mutant verdicts, summary, and skips", async () => {
		const dir = `${Bun.env.TMPDIR ?? "/tmp"}/mutate-test-${process.pid}`;
		const file = `${dir}/fake-guard.ts`;
		const source = [
			"export function check(n: number): boolean {",
			"  if (n === 0) {",
			"    return false;",
			"  }",
			"  return true;",
			"}",
			"",
		].join("\n");
		await Bun.write(file, `${source}\n`);

		let calls = 0;
		const report = await runMutation({
			files: [file, "src/workflow/missing.ts"],
			maxMutantsPerFile: 25,
			timeoutMs: 1000,
			accepted: [{ file, line: 3, kind: "early-return", reason: "equivalent exit" }],
			testFilesFor: async (f) => (f === file ? [`${dir}/fake-guard.test.ts`] : []),
			runTests: async () => {
				calls += 1;
				// First two mutants die; the rest survive the stub suite.
				const passed = calls > 2;
				return { passed, output: passed ? "3 pass" : "1 fail" };
			},
		});

		expect(report.files).toEqual([file, "src/workflow/missing.ts"]);
		expect(report.skipped).toEqual([
			{ file: "src/workflow/missing.ts", reason: "no mapped test file" },
		]);
		expect(report.mutants.length).toBeGreaterThan(0);
		expect(report.config.maxMutantsPerFile).toBe(25);
		const { total, killed, survived, acceptedEquivalent } = report.summary;
		expect(total).toBe(report.mutants.length);
		expect(killed + survived + acceptedEquivalent).toBe(total);
		expect(killed).toBe(2);
		expect(acceptedEquivalent).toBe(1);
		const acceptedMutant = report.mutants.find((m) => m.status === "accepted-equivalent");
		expect(acceptedMutant?.kind).toBe("early-return");
		expect(acceptedMutant?.reason).toBe("equivalent exit");
		expect(typeof report.generatedAt).toBe("string");
		for (const m of report.mutants) {
			expect(m.testFiles).toEqual([`${dir}/fake-guard.test.ts`]);
			expect(typeof m.durationMs).toBe("number");
		}
		// The runner restores the original file after every mutant.
		expect(await Bun.file(file).text()).toBe(`${source}\n`);
		await Bun.$`rm -rf ${dir}`.nothrow().quiet();
	});
});
