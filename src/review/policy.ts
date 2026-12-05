// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Versioned cascade policy (Phase 161). Policy is code, not config drift:
 * a policy change is a release change, the version is echoed on every result.
 *
 * Consumers depend on the ReviewProvider *interface*, never on a concrete
 * provider/transport. A different provider or transport is registered in a
 * ProviderRegistry and works without touching cascade consumers.
 */

/** Version of the cascade policy encoded in this module. */
export const CASCADE_POLICY_VERSION = "1.0.0";

export interface CascadePolicy {
	/** Policy version; MUST equal CASCADE_POLICY_VERSION for the default policy. */
	version: string;
	/** A diff at or below this many changed lines is "very small". */
	maxSkipDiffLines: number;
	/** A diff touching at most this many files is "very small". */
	maxSkipFiles: number;
	/** Coverage may drop by at most this many points before it is an anomaly that escalates. */
	maxCoverageDropPoints: number;
	/** Minimum LLM (Ember) score that can pass when deterministic gates pass. LLM can only add concern below this. */
	minPassScore: number;
	/** Path substrings/regexes marking a diff as risky: always escalates to the LLM. */
	riskyPathPatterns: readonly string[];
	/** Path regexes marking a file as test-only. */
	testPathPatterns: readonly string[];
}

export const DEFAULT_CASCADE_POLICY: CascadePolicy = {
	version: CASCADE_POLICY_VERSION,
	maxSkipDiffLines: 40,
	maxSkipFiles: 3,
	maxCoverageDropPoints: 2,
	minPassScore: 4,
	riskyPathPatterns: [
		"auth",
		"secret",
		".github/workflows/",
		".github/",
		"/ci/",
		"docs/truth",
	],
	testPathPatterns: [
		"\\.test\\.",
		"\\.spec\\.",
		"/tests?/",
		"_test\\.",
		"test\\.helpers",
	],
};

/**
 * One LLM signal provider (Ember, Claude, CodeRabbit adaptor, ...).
 * The cascade only knows this interface; registering a new implementation
 * (different model, different transport) never touches cascade consumers.
 */
export interface ReviewProvider {
	/** Provider name, e.g. "ember". */
	name: string;
	review: (input: {
		prompt: string;
		summary: DiffSummary;
		gsd: GsdContext;
	}) => Promise<LlmReviewResult>;
}

export interface DiffFile {
	path: string;
	added: number;
	deleted: number;
}

export interface DiffSummary {
	files: DiffFile[];
	/** Total changed lines (added + deleted across files). */
	lines: number;
}

export interface LlmReviewResult {
	/** Ember-style score 0..5. */
	score: number;
	/** Blocking questions the reviewer asks; a review asking questions never silently passes. */
	blockingQuestions?: readonly string[];
}

export interface GsdContext {
	present: boolean;
	/** Human/LLM-facing label: present => phase name; absent => explicit absence label, never invented. */
	label: string;
	phase?: string;
	goal?: string;
	acceptance?: string;
	requirementsRefs?: string[];
	sourcePath?: string;
}

/** Registry of ReviewProviders keyed by name. Consumers resolve by name, never import the concrete provider. */
export interface ProviderRegistry {
	register: (provider: ReviewProvider) => void;
	resolve: (name: string) => ReviewProvider | undefined;
	names: () => string[];
}

export function createProviderRegistry(initial?: readonly ReviewProvider[]): ProviderRegistry {
	const map = new Map<string, ReviewProvider>();
	for (const provider of initial ?? []) map.set(provider.name, provider);
	return {
		register: (provider) => {
			map.set(provider.name, provider);
		},
		resolve: (name) => map.get(name),
		names: () => [...map.keys()],
	};
}
