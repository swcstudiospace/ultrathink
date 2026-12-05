// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * App review for ship's review step (`ship.reviewer: "app"`, Phase 173): local ship reads the
 * hash-validated review artifact the GitHub App produced for this exact head and reports its
 * canonical `confidence_score.v1` result as a ReviewResult. Ship never scores anything itself
 * here - a missing artifact is `pending` (the App has not produced one yet), a tampered or
 * pre-canonical artifact is `failed`, and only the artifact's own derived score is reported.
 */
import {
	readArtifact,
	reviewsDir as defaultReviewsDir,
	type ReviewArtifact,
} from "../review/artifact-store.ts";
import { redactSecrets } from "../redact.ts";
import type { ReviewResult, ShipConfig } from "./types.ts";

export const APP_REVIEW_SIGNAL = "github-app-confidence-score";

/** One failure line, secrets redacted, at most 200 chars. */
function shortLine(text: string): string {
	const line = redactSecrets(text).replace(/\s+/g, " ").trim();
	return line.slice(0, 200) || "unknown error";
}

export async function reviewWithApp(input: {
	cwd: string;
	headSha: string;
	now?: () => number;
	/** Artifact store directory; defaults to `<cwd>/.ultrathink/reviews`. */
	artifactDir?: string;
}): Promise<ReviewResult> {
	const at = (input.now ?? Date.now)();
	const failed = (error: string): ReviewResult => ({
		source: "cli",
		status: "failed",
		score: null,
		comments: [],
		headSha: input.headSha,
		error: shortLine(error),
		at,
	});
	let artifact: ReviewArtifact;
	try {
		artifact = readArtifact(input.artifactDir ?? defaultReviewsDir(input.cwd), input.headSha);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.startsWith("no review artifact for ")) {
			return {
				source: "cli",
				status: "pending",
				score: null,
				comments: [],
				headSha: input.headSha,
				error: shortLine(`waiting for the App review artifact: ${message}`),
				at,
			};
		}
		return failed(message);
	}
	if (artifact.headSha !== input.headSha) {
		return failed(`artifact head ${artifact.headSha} is not PR head ${input.headSha}`);
	}
	const result = artifact.confidenceScore;
	if (result === undefined) return failed("artifact has no confidence_score.v1 result");
	if (result.headSha !== input.headSha) {
		return failed(`confidence result head ${result.headSha} is not PR head ${input.headSha}`);
	}
	return {
		source: "cli",
		status: "completed",
		score: result.score,
		confidence: result.modelConfidence,
		model: result.model,
		signalSource: APP_REVIEW_SIGNAL,
		comments: result.deducting.map((finding) => ({
			path: finding.file,
			line: finding.lines[1],
			body: `${finding.severity}/${finding.proof}: ${finding.claim}`,
			severity: finding.severity,
		})),
		headSha: input.headSha,
		at,
	};
}

/** The config's `reviewer` key alone decides the review step: only "app" uses reviewWithApp. */
export function usesAppReviewer(config: Pick<ShipConfig, "reviewer">): boolean {
	return config.reviewer === "app";
}
