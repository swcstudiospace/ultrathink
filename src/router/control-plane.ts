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

/** Validate a policy document; returns every defect found (empty = valid). */
export function validatePolicy(doc: PolicyDocument): string[] {
	const errors: string[] = [];
	const checkTierPolicy = (policy: TierPolicy, where: string): void => {
		for (const tier of TIERS) {
			const config = policy.tiers?.[tier];
			if (!config || config.label.length === 0 || config.model.length === 0) {
				errors.push(`${where}: tier "${tier}" needs a non-empty label and model`);
			}
		}
		if (!(policy.adverseConfidenceAt < policy.favourableConfidenceAbove)) {
			errors.push(`${where}: adverseConfidenceAt must sit below favourableConfidenceAbove`);
		}
		for (const field of [
			"phaseBias",
			"adverseConfidenceAt",
			"favourableConfidenceAbove",
		] as const) {
			const bound = doc.bounds[field];
			const value = policy[field];
			if (value < bound.min || value > bound.max) {
				errors.push(
					`${where}: ${field}=${value} is outside the owner-set bounds [${bound.min}, ${bound.max}]`,
				);
			}
		}
	};
	checkTierPolicy(doc.base, "base");
	for (const [repo, patch] of Object.entries(doc.repos ?? {})) {
		checkTierPolicy(
			{ ...doc.base, ...patch, tiers: { ...doc.base.tiers, ...(patch.tiers ?? {}) } },
			`repos.${repo}`,
		);
	}
	if (doc.canary) {
		if (doc.canary.percent < 0 || doc.canary.percent > 100) {
			errors.push(`canary: percent ${doc.canary.percent} is outside [0, 100]`);
		}
		checkTierPolicy(
			{
				...doc.base,
				...doc.canary.patch,
				tiers: { ...doc.base.tiers, ...(doc.canary.patch.tiers ?? {}) },
			},
			"canary.patch",
		);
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
		policy = { ...policy, ...override, tiers: { ...policy.tiers, ...(override.tiers ?? {}) } };
		source = "repo-override";
	}
	let canaryApplied = false;
	if (doc.canary && (doc.canary.repos === undefined || doc.canary.repos.includes(repo))) {
		if (stableBucket(subject) < doc.canary.percent) {
			policy = {
				...policy,
				...doc.canary.patch,
				tiers: { ...policy.tiers, ...(doc.canary.patch.tiers ?? {}) },
			};
			canaryApplied = true;
			source = source === "repo-override" ? "repo-override+canary" : "canary";
		}
	}
	return { policy, source, canaryApplied };
}
