// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { attachProvenance } from "./provenance.ts";
import { chooseSaferDefault, LOCAL_RUBRIC_MOVES, type LocalRubricMove } from "./local-rubric.ts";
import type { DecisionQuestion } from "./types.ts";

const NOUL: DecisionQuestion = {
	type: "noul",
	instructions: "Is the plan worth a fuller planning pass?",
	criteria: {
		true: "Shallower planning reaches an acceptable spec.",
		false: "More planning avoids rework.",
	},
};
const CHOICE: DecisionQuestion = {
	type: "choice",
	instructions: "Which approach should the planner take?",
	criteria: { small: "The smaller change, done now.", big: "The broader redesign." },
};
const SCORE: DecisionQuestion = {
	type: "score",
	instructions: "Score the batch.",
	criteria: ["coverage", "clarity"],
};

const BENIGN = [
	NOUL,
	CHOICE,
	SCORE,
	"Is this summary clear enough to show?",
	"Should the planner prefer the shorter spec outline?",
	"",
	"align",
];

const CONSEQUENTIAL = [
	"How much budget should we spend on the model?",
	"Is it okay to delete the old experiment data?",
	"May we drop the database table and lose the rows?",
	"Should we ship this to production on Friday?",
	"Is it safe to rotate the credential now?",
	{ type: "noul", instructions: "Should we pay the vendor invoice?" } as DecisionQuestion,
	{
		type: "choice",
		instructions: "Publish the docs publicly?",
		criteria: { yes: "Publish.", no: "Hold." },
	} as DecisionQuestion,
	{
		type: "score",
		instructions: "Score the deploy cost risk.",
		criteria: ["cost of the deploy"],
	} as DecisionQuestion,
];

describe("chooseSaferDefault", () => {
	test("benign, reversible questions take the safer default", () => {
		for (const question of BENIGN) expect(chooseSaferDefault(question)).toBe("safer-default");
	});

	test("budget, data-loss and identity questions defer to a human", () => {
		for (const question of CONSEQUENTIAL)
			expect(chooseSaferDefault(question)).toBe("defer-to-htil");
	});

	test("the rubric never invents a preference: only its two moves exist", () => {
		expect([...LOCAL_RUBRIC_MOVES]).toEqual(["safer-default", "defer-to-htil"]);
		const everyQuestion: (DecisionQuestion | string)[] = [...BENIGN, ...CONSEQUENTIAL];
		const seen = new Set<LocalRubricMove>();
		for (const question of everyQuestion) {
			const move = chooseSaferDefault(question);
			expect(LOCAL_RUBRIC_MOVES).toContain(move);
			seen.add(move);
		}
		expect([...seen]).toEqual(expect.arrayContaining(["safer-default", "defer-to-htil"]));
	});

	test("is deterministic: the same question, the same move", () => {
		for (const question of [...BENIGN, ...CONSEQUENTIAL]) {
			expect(chooseSaferDefault(question)).toBe(chooseSaferDefault(question));
		}
	});

	test("its outputs land labelled as local-rubric", () => {
		const labelled = attachProvenance(
			{ move: chooseSaferDefault(BENIGN[0] as string) },
			"local-rubric",
		);
		expect(labelled.move).toBe("safer-default");
		expect(labelled.decisionProvenance).toBe("local-rubric");
	});
});
