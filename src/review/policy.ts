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
	riskyPathPatterns: ["auth", "secret", ".github/workflows/", ".github/", "/ci/", "docs/truth"],
	testPathPatterns: ["\\.test\\.", "\\.spec\\.", "/tests?/", "_test\\.", "test\\.helpers"],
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

interface DiffFile {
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

// ---------------------------------------------------------------- risk routing (Phase 166)

/** Risk tiers, cheapest to most expensive. T3 is always the adversarial path. */
export type RiskTier = "T0" | "T1" | "T2" | "T3";

/** Numeric rank of a tier, for max-over-changed-files. */
export const TIER_RANK: Record<RiskTier, number> = { T0: 0, T1: 1, T2: 2, T3: 3 };

/** Per-tier compute budget caps: wall time, tokens, and LLM calls. */
export interface TierBudget {
	timeMs: number;
	tokens: number;
	llmCalls: number;
}

/** Reviewer lanes a tier runs. The blocker adversary is never degradable. */
export type ReviewLane = "blocker-adversary" | "minor-prover" | "advisory" | "speculative";

/** Budget exhaustion drops lanes in this order; "blocker-adversary" is never listed. */
export const DEGRADATION_ORDER: readonly ReviewLane[] = ["speculative", "advisory", "minor-prover"];

/** Version of the routing policy encoded in this module. */
export const ROUTING_POLICY_VERSION = "1.0.0";

export interface RoutingPolicy {
	/** Policy version; MUST equal ROUTING_POLICY_VERSION for the default policy. */
	version: string;
	/** Per-tier budget caps keyed by tier. */
	budgets: Record<RiskTier, TierBudget>;
	/** Path substrings/regexes marking a file T3 (auth/secrets/CI) regardless of diff size. */
	t3PathPatterns: readonly string[];
	/** Path regexes marking a file T2 (regular source). */
	t2PathPatterns: readonly string[];
	/** Path regexes marking a file T1 (tests/fixtures/config). */
	t1PathPatterns: readonly string[];
	/** Active lanes per tier, in run order; the blocker adversary is first on T2/T3. */
	lanesByTier: Record<RiskTier, readonly ReviewLane[]>;
}

export const DEFAULT_ROUTING_POLICY: RoutingPolicy = {
	version: ROUTING_POLICY_VERSION,
	budgets: {
		T0: { timeMs: 5_000, tokens: 2_000, llmCalls: 1 },
		T1: { timeMs: 15_000, tokens: 8_000, llmCalls: 3 },
		T2: { timeMs: 30_000, tokens: 20_000, llmCalls: 6 },
		T3: { timeMs: 120_000, tokens: 60_000, llmCalls: 12 },
	},
	t3PathPatterns: [
		"auth",
		"secret",
		"credential",
		"session",
		"password",
		".github/workflows/",
		".github/",
		"ci/",
		"/ci/",
		"secrets",
	],
	t2PathPatterns: [
		"\\.tsx?$",
		"\\.py$",
		"\\.go$",
		"\\.rs$",
		"\\.java$",
		"\\.rb$",
		"/src/",
		"/lib/",
		"/services/",
		"/api/",
	],
	t1PathPatterns: [
		"\\.test\\.",
		"\\.spec\\.",
		"/tests?/",
		"_test\\.",
		"/fixtures?/",
		"\\.json$",
		"\\.ya?ml$",
		"\\.toml$",
		"/config/",
	],
	lanesByTier: {
		T0: ["speculative"],
		T1: ["speculative", "advisory"],
		T2: ["blocker-adversary", "minor-prover", "advisory", "speculative"],
		T3: ["blocker-adversary", "minor-prover", "advisory", "speculative"],
	},
};
