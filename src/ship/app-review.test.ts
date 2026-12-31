// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeArtifact, type ReviewArtifact } from "../review/artifact-store.ts";
import { computeConfidenceScore, type ConfidenceScoreResult } from "../review/confidence-score.ts";
import { APP_REVIEW_SIGNAL, reviewWithApp, usesAppReviewer } from "./app-review.ts";
import { reviewPasses } from "./merge.ts";
import { DEFAULT_SHIP_CONFIG, type ShipConfig } from "./types.ts";

const HEAD = "abc1234";
const config: ShipConfig = { ...DEFAULT_SHIP_CONFIG, enabled: true, reviewer: "app" };

function fiveResult(): ConfidenceScoreResult {
	return computeConfidenceScore({
		identity: {
			headSha: HEAD,
			baseSha: "def4567",
			diffHash: "a".repeat(64),
			currentHeadSha: HEAD,
			computedDiffHash: "a".repeat(64),
		},
		claimedScore: 5,
		modelConfidence: 0.9,
		model: "muse-spark-1.3-contributor",
		findings: [],
		coverage: {
			filesInDiff: 1,
			filesReviewed: 1,
			diffBytes: 100,
			llmSkipped: false,
			gauntletDegraded: false,
		},
		deterministicGates: [{ name: "Check and test (Bun latest)", ran: true, passed: true }],
		ledger: [],
	});
}

function artifact(result: ConfidenceScoreResult): ReviewArtifact {
	return {
		headSha: HEAD,
		baseSha: "def4567",
		diffHash: "a".repeat(64),
		score: result.score,
		confidence: result.modelConfidence,
		model: result.model,
		policyVersion: "confidence_score.v1",
		promptHash: "b".repeat(64),
		findings: [],
		hitlQuestions: [],
		verdict: result.isFive ? "pass" : "fail",
		at: new Date(1000).toISOString(),
		shame: result.shame,
		confidenceScore: result,
	};
}

describe("reviewWithApp", () => {
	test("a missing artifact is pending, never a fabricated score", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ship-app-review-"));
		const result = await reviewWithApp({
			cwd: dir,
			headSha: HEAD,
			artifactDir: dir,
			now: () => 42,
		});
		expect(result).toMatchObject({
			status: "pending",
			score: null,
			comments: [],
			headSha: HEAD,
			at: 42,
		});
		expect(reviewPasses(config, result, undefined, {})).toBe(false);
	});

	test("a canonical 5/5 artifact completes with its own score and no comments", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ship-app-review-"));
		writeArtifact(dir, artifact(fiveResult()));
		const result = await reviewWithApp({
			cwd: dir,
			headSha: HEAD,
			artifactDir: dir,
			now: () => 42,
		});
		expect(result).toMatchObject({
			status: "completed",
			score: 5,
			confidence: 0.9,
			signalSource: APP_REVIEW_SIGNAL,
			comments: [],
		});
		expect(reviewPasses(config, result, undefined, {})).toBe(true);
	});

	test("deducting findings become comments and cannot pass", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ship-app-review-"));
		const five = fiveResult();
		writeArtifact(
			dir,
			artifact({
				...five,
				score: 4.1,
				isFive: false,
				deducting: [
					{
						id: "F1",
						stableKey: "a".repeat(64),
						file: "src/x.ts",
						lines: [2, 2],
						severity: "major",
						proof: "supported",
						deduction: 0.9,
						claim: "unchecked input reaches the sink",
					},
				],
			}),
		);
		const result = await reviewWithApp({ cwd: dir, headSha: HEAD, artifactDir: dir });
		expect(result.status).toBe("completed");
		expect(result.score).toBe(4.1);
		expect(result.comments).toEqual([
			{
				path: "src/x.ts",
				line: 2,
				body: "major/supported: unchecked input reaches the sink",
				severity: "major",
			},
		]);
		expect(reviewPasses(config, result, undefined, {})).toBe(false);
	});

	test("a tampered artifact fails instead of being trusted", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ship-app-review-"));
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${HEAD}.json`), "not json\n");
		const result = await reviewWithApp({ cwd: dir, headSha: HEAD, artifactDir: dir });
		expect(result).toMatchObject({ status: "failed", score: null });
	});

	test("only reviewer: app selects the App reviewer", () => {
		expect(usesAppReviewer({ reviewer: "app" })).toBe(true);
		expect(usesAppReviewer({ reviewer: "greptile" })).toBe(false);
		expect(usesAppReviewer({ reviewer: "muse" })).toBe(false);
	});
});
