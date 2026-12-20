// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { balancedObjectEnd, lastScoredJsonObject } from "./json-object.ts";

describe("balancedObjectEnd", () => {
	test("closes on the matching brace, ignoring braces and escaped quotes inside strings", () => {
		const text = 'x {"a":"} { \\" }","b":{"c":1}} tail';
		const start = text.indexOf("{");
		expect(text.slice(start, balancedObjectEnd(text, start) + 1)).toBe(
			'{"a":"} { \\" }","b":{"c":1}}',
		);
	});

	test("returns -1 when the object never closes", () => {
		expect(balancedObjectEnd('{"a":{"b":1}', 0)).toBe(-1);
	});
});

describe("lastScoredJsonObject", () => {
	const answer = '{"score":4,"comments":[{"body":"x","severity":"minor"}]}';

	test("a bare answer is found", () => {
		expect(lastScoredJsonObject(answer)).toBe(answer);
	});

	test("the answer wins over a schema placeholder the model restated first", () => {
		const reply = `I must answer {"score": <int>, "comments": [...]} now. Final: ${answer}`;
		expect(lastScoredJsonObject(reply)).toBe(answer);
	});

	test("an unbalanced brace earlier in the prose does not hide the answer", () => {
		expect(lastScoredJsonObject(`Plan: { step one. Final answer: ${answer}`)).toBe(answer);
	});

	test("the last scored object wins over an earlier example that also carries a score", () => {
		expect(lastScoredJsonObject(`e.g. {"score":1,"comments":[]} then ${answer}`)).toBe(answer);
	});

	test("braces inside the answer's strings stay inside it", () => {
		const tricky = '{"score":3,"comments":[{"body":"a } brace and a { brace"}]}';
		expect(lastScoredJsonObject(`prose ${tricky} more`)).toBe(tricky);
	});

	test("no scored object yields undefined: a truncated answer, a non-numeric score, or plain prose", () => {
		expect(lastScoredJsonObject('{"score":4,"comments":[{"body":"cut off')).toBeUndefined();
		expect(lastScoredJsonObject('{"score":"5","comments":[]}')).toBeUndefined();
		expect(lastScoredJsonObject('{"verdict":"fine"} overall')).toBeUndefined();
		expect(lastScoredJsonObject("Looks good to me")).toBeUndefined();
	});

	test("a truncated answer whose inner comment objects closed is still not an answer", () => {
		expect(lastScoredJsonObject('{"score":4,"comments":[{"body":"a"},{"body":"b')).toBeUndefined();
	});
});
