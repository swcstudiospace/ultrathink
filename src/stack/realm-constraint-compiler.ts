// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Plan-time constraint compilation: turns an {@link AdmissionSnapshot} plus the scopes a plan declares into
 * allowed / forbidden / conditional annotations. Pure, deterministic, never throws, and it owns no enforcement —
 * it only ADVISES the pre-dispatch filter. An unsafe plan (any forbidden or conditional annotation) never
 * admits: conditional because Realm could not prove admission, never because the compiler guessed.
 */

import {
	type AdmissionSnapshot,
	compileAdmissionSnapshot,
	freshnessOf,
	type AdmissionFreshness,
} from "./admission-snapshot.ts";
import type { RealmProbe } from "./realm.ts";

/** The scopes a plan may declare for Realm constraint compilation. */
export type RealmScope = "writes" | "regulated" | "network" | "process";

/** What the snapshot says about one scope: provably allowed, provably forbidden, or not proven either way. */
export type ConstraintEffect = "allowed" | "forbidden" | "conditional";

/** One compiled constraint: the scope, its effect, and the one-line reason a plan author can act on. */
export interface PlanAnnotation {
	scope: RealmScope;
	effect: ConstraintEffect;
	reason: string;
}

const SCOPES: readonly RealmScope[] = ["writes", "regulated", "network", "process"];

function isRealmScope(value: string): value is RealmScope {
	return (SCOPES as readonly string[]).includes(value);
}

/**
 * Compiles the annotations for `declaredScopes` (order preserved, duplicates dropped, unknown scopes dropped).
 * Stale and expired snapshots compile every scope to conditional: stale data never silently counts as fresh, not
 * even as `allowed`. A missing snapshot (Realm absent, or switched off) is a known absence, not stale data, so
 * it compiles to allowed: no local Realm constraint applies.
 */
export function compilePlanAnnotations(
	snapshot: AdmissionSnapshot,
	declaredScopes: readonly string[],
	opts: { nowMs: number },
): PlanAnnotation[] {
	const scopes = [...new Set(declaredScopes)].filter(isRealmScope);
	const freshness: AdmissionFreshness = freshnessOf(snapshot, opts.nowMs);
	if (freshness === "stale" || freshness === "expired") {
		return scopes.map((scope) => ({
			scope,
			effect: "conditional" as const,
			reason: `admission snapshot is ${freshness}: Realm admission not proven; re-probe for a fresh snapshot`,
		}));
	}
	return scopes.map((scope) => annotate(snapshot, scope));
}

function annotate(snapshot: AdmissionSnapshot, scope: RealmScope): PlanAnnotation {
	const { facts } = snapshot;
	switch (facts.kind) {
		case "absent":
			return {
				scope,
				effect: "allowed",
				reason: "Realm absent: no local Realm constraint applies",
			};
		case "unknown":
			if (facts.why === "disabled") {
				return {
					scope,
					effect: "allowed",
					reason: "Realm probe switched off: no local Realm constraint applies",
				};
			}
			return {
				scope,
				effect: "conditional",
				reason: `Realm probe could not answer (${facts.why ?? "unknown"}): admission not proven`,
			};
		case "daemon-down":
			return {
				scope,
				effect: "conditional",
				reason:
					"Realm daemon is not running: admission not proven; re-probe after the daemon answers",
			};
		case "present":
			break;
	}
	if (facts.state === "active" && facts.mode === "fail-closed") {
		return scope === "regulated"
			? {
					scope,
					effect: "conditional",
					reason:
						"Regulated scope under an enforcing Realm: local compilation cannot prove regulated admission; route through HTIL",
				}
			: { scope, effect: "allowed", reason: "Realm enforcing: write containment is in place" };
	}
	if (facts.state === "active" && facts.mode === "advisory") {
		return scope === "writes" || scope === "regulated"
			? {
					scope,
					effect: "conditional",
					reason:
						"Realm advisory: writes are not contained, so this scope is admitted only conditionally",
				}
			: { scope, effect: "allowed", reason: "Realm advisory: this scope needs no containment" };
	}
	if (facts.state === "degraded") {
		return scope === "writes" || scope === "regulated"
			? {
					scope,
					effect: "forbidden",
					reason: `Realm degraded: ${scope} cannot be admitted locally`,
				}
			: {
					scope,
					effect: "conditional",
					reason: "Realm degraded: this scope is admitted only conditionally",
				};
	}
	return scope === "writes" || scope === "regulated"
		? {
				scope,
				effect: "forbidden",
				reason: `Realm ${facts.state ?? "not running"}: ${scope} cannot be admitted locally`,
			}
		: {
				scope,
				effect: "conditional",
				reason: `Realm ${facts.state ?? "not running"}: admission not proven for this scope`,
			};
}

/**
 * True only when every declared scope compiles to `allowed`. Forbidden and conditional both refuse admission —
 * an unsafe plan never reaches execution, and a clean retry uses a fresh snapshot. Never throws.
 */
export function planAdmits(
	snapshot: AdmissionSnapshot,
	declaredScopes: readonly string[],
	opts: { nowMs: number },
): boolean {
	try {
		return compilePlanAnnotations(snapshot, declaredScopes, opts).every(
			(annotation) => annotation.effect === "allowed",
		);
	} catch {
		return false;
	}
}

/** Convenience: compile a probe straight into plan annotations (probe → snapshot → annotations). Never throws. */
export function planAnnotationsForProbe(
	probe: RealmProbe,
	declaredScopes: readonly string[],
	opts: { nowMs: number; raw?: unknown },
): PlanAnnotation[] {
	try {
		return compilePlanAnnotations(
			compileAdmissionSnapshot(probe, { nowMs: opts.nowMs, raw: opts.raw }),
			declaredScopes,
			{ nowMs: opts.nowMs },
		);
	} catch {
		return [];
	}
}
