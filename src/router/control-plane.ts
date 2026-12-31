// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Router control plane (Ultrathink 40 feature 13). Pure: no I/O,
 * deterministic.
 *
 * The router's tier policy stops being a frozen constant in code
 * and becomes a POLICY DOCUMENT: validated data, with per-repo
 * overrides and a canary rollout (a patch applied to a stable
 * percentage of subjects, bucketed by hash so the same subject
 * always lands in the same bucket). Owner-set BOUNDS travel with
 * the document: a policy whose thresholds sit outside them is
 * invalid on its face, whoever wrote it.
 *
 * AUTHORITY IS NOT THIS MODULE EITHER. The bounds travel inside
 * the document, so this validator can only enforce INTERNAL
 * consistency — it cannot tell an owner's bounds from an author's
 * widened ones. Who may write policy is enforced where the
 * document is stored and loaded (the store's write authority),
 * never by a pure validator pretending to authenticate its input.
 *
 * ACTIVATION IS NOT THIS MODULE. The original commission reserved
 * live activation of the router as an owner decision, and that
 * reservation stands: this plane validates and resolves policy;
 * the router's live path keeps reading its settled configuration
 * until the owner activates the plane. Shipping the plane without
 * the activation is the commissioned shape, not a half-measure.
 */
import type { RouterTier, TierModelConfig } from "./types.ts";

/** The policy-tunable fields of the router configuration. */
export interface TierPolicy {
	tiers: Record<RouterTier, TierModelConfig>;
	/** Upstream phase-bias (0-1). */
	phaseBias: number;
	/** A confidence score at or below this line is adverse (an escalation signal). */
	adverseConfidenceAt: number;
	/** A score strictly above this line is favourable. */
	favourableConfidenceAbove: number;
}

export interface PolicyBounds {
	phaseBias: { min: number; max: number };
	adverseConfidenceAt: { min: number; max: number };
	favourableConfidenceAbove: { min: number; max: number };
}

export interface PolicyDocument {
	version: number;
	base: TierPolicy;
	bounds: PolicyBounds;
	/** Per-repo patches over the base, keyed by repo slug. */
	repos?: Record<string, Partial<TierPolicy>>;
	canary?: {
		/** Percentage of subjects the patch applies to (0-100), bucketed by stable hash. */
		percent: number;
		patch: Partial<TierPolicy>;
		/** Repos the canary runs in; absent = every repo. */
		repos?: string[];
	};
}

const TIERS: readonly RouterTier[] = ["low", "medium", "high"];

function mergePolicy(base: TierPolicy, patch: Partial<TierPolicy>): TierPolicy {
	return { ...base, ...patch, tiers: { ...base.tiers, ...(patch.tiers ?? {}) } };
}

/**
 * Validate a policy document; returns every defect found (empty =
 * valid). The document arrives AS DATA (that is the point of the
 * plane), so validation never assumes the types the TypeScript
 * shape promises: a null label is a validation error, not a crash,
 * and NaN — which defeats every range comparison — is rejected
 * explicitly wherever a number is expected. The combinations
 * resolvePolicy can produce (repo override, canary, and the two
 * composed) are validated too: two patches that are each in bounds
 * can compose into a policy that is not.
 */
export function validatePolicy(doc: PolicyDocument): string[] {
	const errors: string[] = [];
	if (!doc || typeof doc !== "object") {
		return ["the policy document itself is missing or not an object"];
	}
	if (!doc.base || typeof doc.base !== "object") {
		errors.push("base: the base tier policy is missing");
	}
	if (!doc.bounds || typeof doc.bounds !== "object") {
		errors.push("bounds: the owner-set bounds are missing");
	}
	for (const field of ["phaseBias", "adverseConfidenceAt", "favourableConfidenceAbove"] as const) {
		const bound = doc.bounds?.[field];
		if (
			!bound ||
			!Number.isFinite(bound.min) ||
			!Number.isFinite(bound.max) ||
			bound.min > bound.max
		) {
			errors.push(`bounds.${field}: the owner-set bounds themselves must be finite and ordered`);
		}
	}
	if (!doc.base || typeof doc.base !== "object") {
		return errors;
	}
	const checkTierPolicy = (policy: TierPolicy, where: string): void => {
		for (const tier of TIERS) {
			const config = policy.tiers?.[tier];
			if (
				!config ||
				typeof config.label !== "string" ||
				config.label.length === 0 ||
				typeof config.model !== "string" ||
				config.model.length === 0
			) {
				errors.push(`${where}: tier "${tier}" needs a non-empty label and model`);
			}
		}
		for (const field of [
			"phaseBias",
			"adverseConfidenceAt",
			"favourableConfidenceAbove",
		] as const) {
			const value = policy[field];
			if (typeof value !== "number" || !Number.isFinite(value)) {
				errors.push(`${where}: ${field} must be a finite number, got ${String(value)}`);
				continue;
			}
			const bound = doc.bounds?.[field];
			if (
				bound &&
				Number.isFinite(bound.min) &&
				Number.isFinite(bound.max) &&
				(value < bound.min || value > bound.max)
			) {
				errors.push(
					`${where}: ${field}=${value} is outside the owner-set bounds [${bound.min}, ${bound.max}]`,
				);
			}
		}
		if (
			Number.isFinite(policy.adverseConfidenceAt) &&
			Number.isFinite(policy.favourableConfidenceAbove) &&
			!(policy.adverseConfidenceAt < policy.favourableConfidenceAbove)
		) {
			errors.push(`${where}: adverseConfidenceAt must sit below favourableConfidenceAbove`);
		}
	};
	checkTierPolicy(doc.base, "base");
	for (const [repo, patch] of Object.entries(doc.repos ?? {})) {
		checkTierPolicy(mergePolicy(doc.base, patch), `repos.${repo}`);
	}
	if (doc.canary) {
		if (
			!Number.isFinite(doc.canary.percent) ||
			doc.canary.percent < 0 ||
			doc.canary.percent > 100
		) {
			errors.push(`canary: percent ${String(doc.canary.percent)} is outside [0, 100]`);
		}
		checkTierPolicy(mergePolicy(doc.base, doc.canary.patch), "canary.patch");
		const canaryRepos = doc.canary.repos;
		for (const [repo, patch] of Object.entries(doc.repos ?? {})) {
			if (canaryRepos === undefined || canaryRepos.includes(repo)) {
				checkTierPolicy(
					mergePolicy(mergePolicy(doc.base, patch), doc.canary.patch),
					`repos.${repo}+canary`,
				);
			}
		}
	}
	return errors;
}

/** FNV-1a — a small stable hash for canary bucketing (same subject, same bucket, every run). */
export function stableBucket(subject: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < subject.length; i++) {
		hash ^= subject.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash % 100;
}

export interface ResolvedPolicy {
	policy: TierPolicy;
	source: "base" | "repo-override" | "canary" | "repo-override+canary";
	canaryApplied: boolean;
}

/**
 * Resolve the effective policy for one repo + subject: base, then
 * the repo override, then the canary patch when the subject
 * buckets into the canary and the repo is in canary scope.
 */
export function resolvePolicy(doc: PolicyDocument, repo: string, subject: string): ResolvedPolicy {
	let policy: TierPolicy = doc.base;
	let source: ResolvedPolicy["source"] = "base";
	const override = doc.repos?.[repo];
	if (override) {
		policy = mergePolicy(policy, override);
		source = "repo-override";
	}
	let canaryApplied = false;
	if (doc.canary && (doc.canary.repos === undefined || doc.canary.repos.includes(repo))) {
		if (stableBucket(subject) < doc.canary.percent) {
			policy = mergePolicy(policy, doc.canary.patch);
			canaryApplied = true;
			source = source === "repo-override" ? "repo-override+canary" : "canary";
		}
	}
	return { policy, source, canaryApplied };
}
