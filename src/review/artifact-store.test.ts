// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	artifactHashFor,
	canonicalJson,
	diffHashFor,
	listArtifacts,
	parseStoredText,
	promptHashFor,
	readArtifact,
	serializeStored,
	validateArtifact,
	validateStoredText,
	wrapArtifact,
	writeArtifact,
	type ReviewArtifact,
} from "./artifact-store.ts";

const DIFF = "diff --git a/a.ts b/a.ts\n+const x = 1;\n";
const ARTIFACT: ReviewArtifact = {
	headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	diffHash: diffHashFor(DIFF),
	score: 92,
	confidence: 0.87,
	model: "muse-ember-1.0",
	policyVersion: "policy-v3",
	promptHash: promptHashFor("review this diff"),
	findings: [{ message: "nit: naming", path: "src/a.ts", line: 3, severity: "warn" }],
	hitlQuestions: ["ship this?"],
	verdict: "pass",
	at: "2026-12-01T10:00:00.000Z",
};

function storeDir(): string {
	return mkdtempSync(join(tmpdir(), "reviews-"));
}

describe("content addressing", () => {
	test("same diff yields the same diffHash; different diff yields a different one", () => {
		expect(diffHashFor(DIFF)).toBe(diffHashFor(DIFF));
		expect(diffHashFor(DIFF)).toMatch(/^[0-9a-f]{64}$/);
		expect(diffHashFor(`${DIFF} `)).not.toBe(diffHashFor(DIFF));
	});

	test("canonicalJson is key-order independent and array-order sensitive", () => {
		expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
			canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
		);
		expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
	});

	test("an artifact's hash is stable across construction order", () => {
		const { at, verdict, ...rest } = ARTIFACT;
		const reordered: ReviewArtifact = { at, verdict, ...rest };
		expect(artifactHashFor(reordered)).toBe(artifactHashFor(ARTIFACT));
		expect(artifactHashFor(ARTIFACT)).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("validation", () => {
	test("a well-formed artifact passes schema and wrapper validation", () => {
		expect(validateArtifact(ARTIFACT)).toEqual([]);
		expect(validateStoredText(serializeStored(wrapArtifact(ARTIFACT)))).toEqual([]);
	});

	test("tampering with a stored artifact fails validation", () => {
		const stored = serializeStored(wrapArtifact(ARTIFACT));
		const tampered = stored.replace('"score":92', '"score":1');
		expect(tampered).not.toBe(stored);
		expect(validateStoredText(tampered)).toContain(
			"hash: content address mismatch (artifact tampered?)",
		);
	});

	test("schema violations are named by field", () => {
		const failures = validateArtifact({
			...ARTIFACT,
			headSha: "nope",
			score: 101,
			confidence: 2,
			verdict: "maybe",
			diffHash: "zz",
			findings: [{ message: "" }],
		});
		for (const field of ["headSha", "score", "confidence", "verdict", "diffHash"]) {
			expect(failures.some((f) => f.startsWith(field))).toBe(true);
		}
	});

	test("a malformed confidenceScore is named by field", () => {
		const failures = validateArtifact({
			...ARTIFACT,
			confidenceScore: { version: "nope", score: 6, isFive: "yes" },
		});
		for (const field of [
			"confidenceScore.version",
			"confidenceScore.score",
			"confidenceScore.isFive",
		]) {
			expect(failures.some((f) => f.startsWith(field))).toBe(true);
		}
	});

	test("garbage file text fails validation instead of throwing", () => {
		expect(validateStoredText("not json")).toEqual(["file: not valid JSON"]);
		expect(validateStoredText("[]")).toEqual(["file: not an object"]);
	});
});

describe("store round-trip", () => {
	test("every written artifact is retrievable by head SHA and listed", () => {
		const dir = storeDir();
		const second: ReviewArtifact = {
			...ARTIFACT,
			headSha: "cccccccccccccccccccccccccccccccccccccccc",
			score: 40,
			verdict: "fail",
			at: "2026-12-02T10:00:00.000Z",
		};
		expect(writeArtifact(dir, ARTIFACT).written).toBe(true);
		expect(writeArtifact(dir, second).written).toBe(true);

		expect(readArtifact(dir, ARTIFACT.headSha)).toEqual(ARTIFACT);
		expect(readArtifact(dir, second.headSha)).toEqual(second);
		expect(parseStoredText(serializeStored(wrapArtifact(second)))).toEqual(second);

		const listed = listArtifacts(dir);
		expect(listed.map((r) => r.headSha)).toEqual([second.headSha, ARTIFACT.headSha]);
		expect(listed[0]).toMatchObject({ score: 40, verdict: "fail" });
	});

	test("written once per head SHA: a second write never overwrites the first", () => {
		const dir = storeDir();
		const first = writeArtifact(dir, ARTIFACT);
		const second = writeArtifact(dir, { ...ARTIFACT, score: 1, at: "2026-12-03T10:00:00.000Z" });
		expect(second.written).toBe(false);
		expect(readArtifact(dir, ARTIFACT.headSha)).toEqual(ARTIFACT);
		expect(first.hash).toBe(artifactHashFor(ARTIFACT));
	});

	test("missing head SHA and invalid artifacts throw named errors", () => {
		const dir = storeDir();
		expect(() => readArtifact(dir, "dddddddddddddddddddddddddddddddddddddddd")).toThrow(
			/no review artifact for dddddddddddddddddddddddddddddddddddddddd/,
		);
		expect(() => writeArtifact(dir, { ...ARTIFACT, score: 101 })).toThrow(/score/);
		expect(listArtifacts(join(dir, "missing"))).toEqual([]);
	});
});
