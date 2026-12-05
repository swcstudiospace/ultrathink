// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	serializeStored,
	wrapArtifact,
	type ReviewArtifact,
} from "../src/review/artifact-store.ts";
import { validateReviews, validateStoredFile } from "./validate-reviews.ts";

const ARTIFACT: ReviewArtifact = {
	headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	diffHash: "e".repeat(64),
	score: 92,
	confidence: 0.87,
	model: "muse-ember-1.0",
	policyVersion: "policy-v3",
	promptHash: "f".repeat(64),
	findings: [],
	hitlQuestions: [],
	verdict: "pass",
	at: "2026-12-01T10:00:00.000Z",
};

describe("validateReviews", () => {
	test("valid artifacts pass; non-json entries are ignored", () => {
		const result = validateReviews(
			new Map([
				[`${ARTIFACT.headSha}.json`, serializeStored(wrapArtifact(ARTIFACT))],
				["README.md", "not an artifact"],
			]),
		);
		expect(result).toEqual({ ok: true, checked: 1 });
	});

	test("tampering with an artifact fails naming the file and the field", () => {
		const tampered = serializeStored(wrapArtifact(ARTIFACT)).replace('"score":92', '"score":1');
		const result = validateReviews([[`${ARTIFACT.headSha}.json`, tampered]]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.failures).toHaveLength(1);
			expect(result.failures[0]).toContain(`${ARTIFACT.headSha}.json`);
			expect(result.failures[0]).toContain("hash");
		}
	});

	test("schema violations and garbage fail naming the file", () => {
		expect(validateStoredFile("x.json", "not json")).toEqual(["x.json: file: not valid JSON"]);
		const result = validateReviews([["x.json", "{}"]]);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.failures.join("\n")).toContain("version");
	});
});
