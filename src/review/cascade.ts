// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Quality cascade (Phase 161): deterministic supremacy + skip economics +
 * GSD context injection + HITL surfacing.
 *
 * 1. Skip economics: test-only / very small diffs with all deterministic
 *    gates passing skip the LLM call entirely (0 calls). Large diffs,
 *    risky-path hits, deadcode/coverage anomalies, or borderline
 *    deterministic results always escalate.
 * 2. Deterministic supremacy: if check/lint/deadcode/coverage fails, the
 *    final verdict is fail even if the LLM (Ember) scores 5. The LLM can
 *    only add concern, never clear a failure.
 * 3. GSD context: the review prompt includes the phase goal, PLAN
 *    acceptance, and REQUIREMENTS refs from `.planning/phases/` PLAN files
 *    when present; absence is labeled, never invented.
 * 4. HITL surfacing: blocking questions are emitted as structured
 *    `blockingQuestions[]` (alias `hitlQuestions[]`) so ship can route them
 *    via the existing HITL desk; a review asking questions never silently
 *    passes (verdict is "needs-hitl").
 *
 * Policy is versioned code (./policy.ts); providers/transports are
 * registered via ProviderRegistry without touching consumers here.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_HEADER_CHARS, type Clarification } from "../hitl/types.ts";
import {
	CASCADE_POLICY_VERSION,
	DEFAULT_CASCADE_POLICY,
	type CascadePolicy,
	type DiffSummary,
	type GsdContext,
	type LlmReviewResult,
	type ProviderRegistry,
	type ReviewProvider,
} from "./policy.ts";

export type Gate = "pass" | "fail";
export type Verdict = "pass" | "fail" | "needs-hitl";

export interface DeterministicResults {
	check: Gate;
	lint: Gate;
	deadcode: Gate;
	coverage: Gate;
	/** Coverage delta in percentage points vs baseline; negative = drop. */
	coverageDeltaPoints?: number;
	/** Deadcode anomaly reported by the gate (new unused exports) even when deadcode passes. */
	deadcodeAnomaly?: boolean;
	/** A deterministic result the policy treats as borderline (near-threshold pass). */
	borderline?: boolean;
}

export interface BlockingQuestion {
	id: string;
	question: string;
	why: string;
	options: string[];
}

export interface CascadeResult {
	verdict: Verdict;
	/** True when the economics policy skipped the LLM call entirely. */
	skippedLlm: boolean;
	llmCalls: number;
	providerName: string | undefined;
	policyVersion: string;
	deterministic: DeterministicResults;
	llmScore: number | undefined;
	/** Structured blocking questions for the HITL desk (alias: hitlQuestions). */
	blockingQuestions: BlockingQuestion[];
	hitlQuestions: BlockingQuestion[];
	gsd: GsdContext;
	/** The exact prompt built for the LLM (also the prompt a skipped call never sent). */
	prompt: string;
	reason: string;
	escalationReasons: string[];
}

export interface CascadeInput {
	diff: DiffSummary;
	deterministic: DeterministicResults;
	provider?: ReviewProvider;
	/** Already-loaded GSD context (takes precedence over rootDir scanning). */
	gsd?: GsdContext;
	/** Repo root to scan for phase PLAN files under .planning when gsd is absent. */
	rootDir?: string;
	policy?: CascadePolicy;
}

// ---------------------------------------------------------------- skip economics

function matchesAny(path: string, patterns: readonly string[]): boolean {
	return patterns.some((p) => path.includes(p) || new RegExp(p, "i").test(path));
}

export function isTestOnly(diff: DiffSummary, policy: CascadePolicy): boolean {
	if (diff.files.length === 0) return false;
	return diff.files.every((f) => matchesAny(f.path, policy.testPathPatterns));
}

export function isVerySmall(diff: DiffSummary, policy: CascadePolicy): boolean {
	return diff.lines <= policy.maxSkipDiffLines && diff.files.length <= policy.maxSkipFiles;
}

export function riskyPaths(diff: DiffSummary, policy: CascadePolicy): string[] {
	return diff.files.filter((f) => matchesAny(f.path, policy.riskyPathPatterns)).map((f) => f.path);
}

export function deterministicFails(d: DeterministicResults): string[] {
	const failed: string[] = [];
	if (d.check === "fail") failed.push("check");
	if (d.lint === "fail") failed.push("lint");
	if (d.deadcode === "fail") failed.push("deadcode");
	if (d.coverage === "fail") failed.push("coverage");
	return failed;
}

export function escalationReasons(input: {
	diff: DiffSummary;
	deterministic: DeterministicResults;
	policy: CascadePolicy;
}): string[] {
	const { diff, deterministic, policy } = input;
	const reasons: string[] = [];
	if (!isVerySmall(diff, policy))
		reasons.push(`diff is not very small (${diff.lines} lines, ${diff.files.length} files)`);
	const risky = riskyPaths(diff, policy);
	for (const path of risky) reasons.push(`risky path: ${path}`);
	if (deterministic.deadcodeAnomaly) reasons.push("deadcode anomaly");
	if (
		deterministic.coverageDeltaPoints !== undefined &&
		deterministic.coverageDeltaPoints < -policy.maxCoverageDropPoints
	)
		reasons.push(`coverage anomaly: ${deterministic.coverageDeltaPoints} points`);
	if (deterministic.borderline) reasons.push("borderline deterministic result");
	return reasons;
}

/** All deterministic gates pass (no anomalies, no borderline). */
function deterministicClean(d: DeterministicResults, policy: CascadePolicy): boolean {
	return (
		deterministicFails(d).length === 0 &&
		!d.deadcodeAnomaly &&
		!(
			d.coverageDeltaPoints !== undefined && d.coverageDeltaPoints < -policy.maxCoverageDropPoints
		) &&
		!d.borderline
	);
}

export function shouldSkipLlm(input: {
	diff: DiffSummary;
	deterministic: DeterministicResults;
	policy: CascadePolicy;
}): { skip: boolean; reason: string } {
	const { diff, deterministic, policy } = input;
	if (!deterministicClean(deterministic, policy))
		return { skip: false, reason: "deterministic gates not clean; LLM required for a verdict" };
	if (riskyPaths(diff, policy).length > 0)
		return { skip: false, reason: "risky-path hit; LLM required" };
	const small = isTestOnly(diff, policy) || isVerySmall(diff, policy);
	if (small)
		return {
			skip: true,
			reason: "test-only or very small diff with all deterministic gates passing",
		};
	return { skip: false, reason: "diff is not test-only or very small" };
}

// ---------------------------------------------------------------- GSD context

const ABSENT_LABEL = "absent: no GSD phase PLAN.md found under .planning/phases/";

/** Extract the `## Goal` section body (first non-empty line block) and `## Acceptance` body. */
function sectionBody(markdown: string, heading: string): string {
	const lines = markdown.split("\n");
	let inSection = false;
	const body: string[] = [];
	for (const line of lines) {
		const headingMatch = line.match(/^##\s+(.+?)\s*$/);
		if (headingMatch) {
			if (inSection) break;
			inSection = headingMatch[1]?.toLowerCase() === heading;
			continue;
		}
		if (inSection) body.push(line);
	}
	return body.join("\n").trim();
}

function firstParagraph(text: string): string | undefined {
	const paragraph = text
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.find((p) => p.length > 0 && !p.startsWith("#"));
	return paragraph;
}

/** Walk `dir` up to `maxDepth` collecting `*-PLAN.md` paths. Deterministic (sorted). */
function collectPlanFiles(dir: string, maxDepth = 4, depth = 0): string[] {
	if (depth > maxDepth) return [];
	let entries: string[];
	try {
		entries = readdirSync(dir).sort();
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const entry of entries) {
		if (entry.startsWith(".")) continue;
		const full = join(dir, entry);
		let isDir = false;
		try {
			isDir = statSync(full).isDirectory();
		} catch {
			continue;
		}
		if (isDir) out.push(...collectPlanFiles(full, maxDepth, depth + 1));
		else if (entry.endsWith("-PLAN.md") || entry === "PLAN.md") out.push(full);
	}
	return out;
}

/**
 * Load GSD context from the phase PLAN files under `rootDir`.
 * The first phase dir (sorted) containing a PLAN.md wins; its goal,
 * acceptance, and REQUIREMENTS refs are extracted. Absence is labeled,
 * never invented: `present: false` with an explicit absence label.
 */
export function loadGsdContext(rootDir: string): GsdContext {
	const plans = collectPlanFiles(join(rootDir, ".planning", "phases"));
	if (plans.length === 0) return { present: false, label: ABSENT_LABEL };
	const first = plans[0] as string;
	let markdown: string;
	try {
		markdown = readFileSync(first, "utf8");
	} catch {
		return { present: false, label: ABSENT_LABEL };
	}
	const phase = (first.split("/").find((seg) => /^\d+-/.test(seg)) ?? first) as string;
	const goal = firstParagraph(sectionBody(markdown, "goal")) ?? firstParagraph(markdown);
	const acceptance = sectionBody(markdown, "acceptance") || undefined;
	const requirementsRefs = [...markdown.matchAll(/REQUIREMENTS\.md/g)].map((m) => m[0] as string);
	const context: GsdContext = {
		present: true,
		label: `present: ${phase} (${first})`,
		phase,
		sourcePath: first,
	};
	if (goal) context.goal = goal;
	if (acceptance) context.acceptance = acceptance;
	if (requirementsRefs.length > 0) context.requirementsRefs = requirementsRefs;
	return context;
}

export function buildReviewPrompt(gsd: GsdContext, diff: DiffSummary): string {
	const lines = [
		'You are a strict code reviewer. Return ONLY JSON: {"score": number 0..5, "blockingQuestions": string[]}.',
		"A score of 5 requires no blocking questions; ask a question whenever acceptance is ambiguous or a blocker is unresolved.",
		"",
		`GSD context: ${gsd.label}`,
	];
	if (gsd.goal) lines.push(`Phase goal: ${gsd.goal}`);
	if (gsd.acceptance) lines.push(`Plan acceptance: ${gsd.acceptance}`);
	if (gsd.requirementsRefs?.length)
		lines.push(`Requirements refs: ${gsd.requirementsRefs.join(", ")}`);
	lines.push("", `Diff (${diff.lines} lines, ${diff.files.length} file(s)):`);
	for (const file of diff.files) lines.push(`- ${file.path} (+${file.added} -${file.deleted})`);
	return lines.join("\n");
}

// ---------------------------------------------------------------- HITL routing

/** Map cascade blocking questions onto the existing HITL Clarification shape (the HITL desk contract). */
export function toHitlClarifications(questions: readonly BlockingQuestion[]): Clarification[] {
	return questions.map((q) => ({
		id: q.id,
		question: q.question,
		header: "Review".slice(0, MAX_HEADER_CHARS),
		why: q.why || q.question,
		options:
			q.options.length > 0
				? q.options.map((label) => ({ label }))
				: [{ label: "Proceed" }, { label: "Hold" }],
		default: q.options[0],
		blocking: true,
	}));
}

// ---------------------------------------------------------------- cascade

function normalizeQuestions(raw: readonly string[] | undefined): BlockingQuestion[] {
	if (!raw) return [];
	return raw
		.map((text) => text.trim())
		.filter((text) => text.length > 0)
		.map((text, index) => ({
			id: `review-q${index + 1}`,
			question: text,
			why: text,
			options: ["Proceed", "Hold"],
		}));
}

/**
 * Run the cascade. Deterministic supremacy: any gate failure => verdict fail,
 * regardless of the LLM score. A review that asks blocking questions =>
 * "needs-hitl", never a silent pass. Skipped-LLM runs still report the
 * prompt they would have sent, with 0 LLM calls.
 */
export async function runCascade(input: CascadeInput): Promise<CascadeResult> {
	const policy = input.policy ?? DEFAULT_CASCADE_POLICY;
	const gsd =
		input.gsd ??
		(input.rootDir ? loadGsdContext(input.rootDir) : { present: false, label: ABSENT_LABEL });
	const prompt = buildReviewPrompt(gsd, input.diff);
	const failed = deterministicFails(input.deterministic);
	const escalations = escalationReasons({
		diff: input.diff,
		deterministic: input.deterministic,
		policy,
	});
	const { skip, reason } = shouldSkipLlm({
		diff: input.diff,
		deterministic: input.deterministic,
		policy,
	});

	// Deterministic supremacy: a gate failure fails the verdict even before any LLM call is considered.
	if (failed.length > 0) {
		const llmResult: LlmReviewResult | undefined = skip
			? undefined
			: input.provider
				? await input.provider.review({ prompt, summary: input.diff, gsd })
				: undefined;
		const questions = normalizeQuestions(llmResult?.blockingQuestions);
		return {
			verdict: "fail",
			skippedLlm: skip,
			llmCalls: skip || !llmResult ? 0 : 1,
			providerName: input.provider?.name,
			policyVersion: policy.version,
			deterministic: input.deterministic,
			llmScore: llmResult?.score,
			blockingQuestions: questions,
			hitlQuestions: questions,
			gsd,
			prompt,
			reason: `deterministic gate(s) failed: ${failed.join(", ")}; LLM score cannot clear a failure`,
			escalationReasons: escalations,
		};
	}

	if (skip) {
		return {
			verdict: "pass",
			skippedLlm: true,
			llmCalls: 0,
			providerName: input.provider?.name,
			policyVersion: policy.version,
			deterministic: input.deterministic,
			llmScore: undefined,
			blockingQuestions: [],
			hitlQuestions: [],
			gsd,
			prompt,
			reason: `LLM skipped (0 calls): ${reason}`,
			escalationReasons: escalations,
		};
	}

	if (!input.provider) {
		return {
			verdict: "fail",
			skippedLlm: false,
			llmCalls: 0,
			providerName: undefined,
			policyVersion: policy.version,
			deterministic: input.deterministic,
			llmScore: undefined,
			blockingQuestions: [],
			hitlQuestions: [],
			gsd,
			prompt,
			reason:
				"escalated but no review provider registered; failing closed rather than passing unreviewed",
			escalationReasons: escalations,
		};
	}

	const llm = await input.provider.review({ prompt, summary: input.diff, gsd });
	const questions = normalizeQuestions(llm.blockingQuestions);
	if (questions.length > 0) {
		return {
			verdict: "needs-hitl",
			skippedLlm: false,
			llmCalls: 1,
			providerName: input.provider.name,
			policyVersion: policy.version,
			deterministic: input.deterministic,
			llmScore: llm.score,
			blockingQuestions: questions,
			hitlQuestions: questions,
			gsd,
			prompt,
			reason: `review asked ${questions.length} blocking question(s); routed to the HITL desk, not passed silently`,
			escalationReasons: escalations,
		};
	}
	if (llm.score < policy.minPassScore) {
		return {
			verdict: "fail",
			skippedLlm: false,
			llmCalls: 1,
			providerName: input.provider.name,
			policyVersion: policy.version,
			deterministic: input.deterministic,
			llmScore: llm.score,
			blockingQuestions: questions,
			hitlQuestions: questions,
			gsd,
			prompt,
			reason: `LLM score ${llm.score}/${CASCADE_POLICY_VERSION ? 5 : 5} below ${policy.minPassScore}; LLM concern fails the verdict`,
			escalationReasons: escalations,
		};
	}
	return {
		verdict: "pass",
		skippedLlm: false,
		llmCalls: 1,
		providerName: input.provider.name,
		policyVersion: policy.version,
		deterministic: input.deterministic,
		llmScore: llm.score,
		blockingQuestions: questions,
		hitlQuestions: questions,
		gsd,
		prompt,
		reason: `LLM score ${llm.score}/5 with all deterministic gates passing`,
		escalationReasons: escalations,
	};
}

export { CASCADE_POLICY_VERSION };

/** Wrap a provider with a call counter (test/consumer instrumentation; the cascade never reads the counter). */
export function createCountingProvider(inner: ReviewProvider): {
	provider: ReviewProvider;
	calls: () => number;
} {
	let count = 0;
	return {
		provider: {
			name: inner.name,
			review: async (input) => {
				count += 1;
				return inner.review(input);
			},
		},
		calls: () => count,
	};
}

/** Resolve a provider from a registry by name; the cascade consumer never imports a concrete provider. */
export function resolveProvider(
	registry: ProviderRegistry,
	name: string,
): ReviewProvider | undefined {
	return registry.resolve(name);
}
