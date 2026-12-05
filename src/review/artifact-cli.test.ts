// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewsDir, writeArtifact, type ReviewArtifact } from "./artifact-store.ts";
import { runReviewCommand } from "./artifact-cli.ts";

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

function cwdWith(artifact?: ReviewArtifact): string {
	const cwd = mkdtempSync(join(tmpdir(), "review-cli-"));
	if (artifact) writeArtifact(reviewsDir(cwd), artifact);
	return cwd;
}

describe("review show", () => {
	test("prints the stored artifact as JSON", async () => {
		const cwd = cwdWith(ARTIFACT);
		const { code, text } = await runReviewCommand(["show", ARTIFACT.headSha], { cwd });
		expect(code).toBe(0);
		expect(JSON.parse(text)).toEqual(ARTIFACT);
	});

	test("unknown head SHA exits 1; bad usage exits 2", async () => {
		const cwd = cwdWith(ARTIFACT);
		const missing = await runReviewCommand(["show", "dddddddddddddddddddddddddddddddddddddddd"], {
			cwd,
		});
		expect(missing.code).toBe(1);
		expect(missing.text).toContain("no review artifact");

		expect((await runReviewCommand(["show"], { cwd })).code).toBe(2);
		expect((await runReviewCommand(["show", "not a sha"], { cwd })).code).toBe(2);
		expect((await runReviewCommand(["bogus"], { cwd })).code).toBe(2);
	});

	test("a tampered artifact on disk fails show instead of printing", async () => {
		const cwd = cwdWith(ARTIFACT);
		const path = join(reviewsDir(cwd), `${ARTIFACT.headSha}.json`);
		const original = readFileSync(path, "utf8");
		writeFileSync(path, original.replace('"score":92', '"score":1'));
		const { code, text } = await runReviewCommand(["show", ARTIFACT.headSha], { cwd });
		expect(code).toBe(1);
		expect(text).toContain("hash");
	});
});

describe("review list", () => {
	test("lists recent reviews with score, confidence and verdict", async () => {
		const cwd = cwdWith(ARTIFACT);
		const { code, text } = await runReviewCommand(["list"], { cwd });
		expect(code).toBe(0);
		expect(text).toContain("aaaaaaaa");
		expect(text).toContain("score 92");
		expect(text).toContain("confidence 0.87");
		expect(text).toContain("pass");
	});

	test("empty store and --json shape", async () => {
		const cwd = cwdWith();
		expect((await runReviewCommand(["list"], { cwd })).text).toBe("no review artifacts");
		expect((await runReviewCommand(["list", "--json"], { cwd })).text).toBe("[]");
		const json = await runReviewCommand(["list", "--json"], { cwd: cwdWith(ARTIFACT) });
		expect(JSON.parse(json.text)).toHaveLength(1);
		expect((await runReviewCommand(["list", "--bogus"], { cwd })).code).toBe(2);
	});
});
