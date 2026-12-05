// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Pstack admission policy: maps snapshot freshness (fresh / stale / missing / expired) to documented degraded
 * modes, and escalates contradictory `regulated` scopes through HTIL. Pure, deterministic, never throws. The
 * mapping is the whole policy — it never admits, never executes, and never remediates Realm; it only names the
 * degraded mode the pstack loop must run in.
 *
 * Documented degraded modes:
 * - fresh + no contradiction → `full`: admitted under the fresh snapshot's compiled constraints.
 * - fresh + contradictory regulated scopes → `htil-escalated`: never auto-admitted; a human decides.
 * - stale → `degraded`: the vanilla fleet fallback continues; admission evidence is historical only.
 * - missing (absent / switched off) → `degraded`: no Realm constraint claims; the vanilla fleet fallback continues.
 * - expired → `blocked`: fail-closed; expired data never silently counts as fresh, so nothing is admitted.
 */

import {
	type AdmissionFreshness,
	type AdmissionSnapshot,
	freshnessOf,
} from "./admission-snapshot.ts";
import { compilePlanAnnotations, type PlanAnnotation } from "./realm-constraint-compiler.ts";

/** The degraded mode the pstack loop runs in for one snapshot + declared scopes. */
export type PstackAdmissionMode = "full" | "degraded" | "blocked" | "htil-escalated";

/** One pstack admission decision: the degraded mode and the one-line reason that names it. */
export interface PstackAdmissionDecision {
	mode: PstackAdmissionMode;
	reason: string;
}

/**
 * True when the `regulated` claim contradicts the evidence: the compiled annotations give `regulated` both
 * `allowed` and refused (only possible when compilations are merged — the predicate accepts any caller's list),
 * or the snapshot answered nothing (`unknown`) while the plan still claims `regulated` admission. Contradictions
 * escalate through HTIL; they never auto-resolve to admitted.
 */
export function hasContradictoryRegulatedScopes(
	annotations: readonly PlanAnnotation[],
	factsKind: AdmissionSnapshot["facts"]["kind"],
): boolean {
	const regulated = annotations.filter((annotation) => annotation.scope === "regulated");
	if (regulated.length === 0) return false;
	const allowed = regulated.some((annotation) => annotation.effect === "allowed");
	const refused = regulated.some((annotation) => annotation.effect !== "allowed");
	if (allowed && refused) return true;
	return factsKind === "unknown" && regulated.some((annotation) => annotation.effect === "allowed");
}

/** Maps freshness + compiled annotations to the documented degraded mode. Never throws. */
export function pstackAdmissionMode(
	snapshot: AdmissionSnapshot,
	declaredScopes: readonly string[],
	opts: { nowMs: number },
): PstackAdmissionDecision {
	try {
		const freshness: AdmissionFreshness = freshnessOf(snapshot, opts.nowMs);
		if (freshness === "expired") {
			return {
				mode: "blocked",
				reason: "expired admission snapshot: fail-closed; re-probe before dispatching",
			};
		}
		if (freshness === "stale" || freshness === "missing") {
			return {
				mode: "degraded",
				reason: `${freshness} admission snapshot: vanilla fleet fallback, no Realm admission claimed`,
			};
		}
		const annotations = compilePlanAnnotations(snapshot, declaredScopes, opts);
		if (hasContradictoryRegulatedScopes(annotations, snapshot.facts.kind)) {
			return {
				mode: "htil-escalated",
				reason: "contradictory regulated scopes: escalated through HTIL; never auto-admitted",
			};
		}
		const regulatedRefused = annotations.some(
			(annotation) => annotation.scope === "regulated" && annotation.effect !== "allowed",
		);
		if (regulatedRefused) {
			return {
				mode: "htil-escalated",
				reason:
					"regulated scope not provably admitted under this Realm snapshot: escalated through HTIL",
			};
		}
		return {
			mode: "full",
			reason: "fresh admission snapshot: admitted under compiled constraints",
		};
	} catch {
		return {
			mode: "blocked",
			reason: "admission policy failed: fail-closed; re-probe before dispatching",
		};
	}
}
