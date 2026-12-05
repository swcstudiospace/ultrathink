// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The Swarm pre-dispatch admission filter: parks plans that local Realm constraint compilation does not admit
 * as `realm-blocked`, before any spawn. Pure and never throws — it reads only `snapshot`, `nowMs` and the plans'
 * declared scopes; it never touches Realm, never writes, never remediates. A clean retry after a refusal is a
 * fresh snapshot (re-probe, re-compile, re-filter), never a replay of the parked decision.
 */

import { type AdmissionSnapshot, freshnessOf } from "./admission-snapshot.ts";
import { type PlanAnnotation, compilePlanAnnotations } from "./realm-constraint-compiler.ts";

/** The parked status: a plan parked by the admission filter, never spawned. */
export const REALM_BLOCKED = "realm-blocked";

/** One plan parked by the filter: its id, the exact blocked reason, and the `realm-blocked` status. */
export interface RealmBlockedPlan {
	id: string;
	status: typeof REALM_BLOCKED;
	reason: string;
}

export interface DispatchAdmissionFilterResult<T> {
	/** Plans that may be dispatched, in order, unmutated. */
	spawn: T[];
	/** Plans parked as `realm-blocked`, in order. */
	parked: RealmBlockedPlan[];
	/** One-line summary for a progress surface; always present, even when nothing was parked. */
	note: string;
}

/**
 * Partitions `plans` into spawn vs parked. Every plan is judged on its own declared scopes (`scopesOf`), and the
 * whole batch shares the stale/expired gate: stale or expired data parks the WHOLE batch as `realm-blocked`
 * rather than silently counting as fresh. A missing snapshot (Realm absent or switched off) is a known absence,
 * not stale data: plans are judged per scope against the compiled annotations. Plans are never mutated and
 * never throw.
 */
export function filterDispatchable<T extends { readonly id: string }>(
	plans: readonly T[],
	snapshot: AdmissionSnapshot,
	opts: { nowMs: number; scopesOf: (plan: T) => readonly string[] },
): DispatchAdmissionFilterResult<T> {
	try {
		const { nowMs, scopesOf } = opts;
		const freshness = freshnessOf(snapshot, nowMs);
		if (freshness === "stale" || freshness === "expired") {
			const parked: RealmBlockedPlan[] = plans.map((plan) => ({
				id: plan.id,
				status: REALM_BLOCKED,
				reason: `realm-blocked: admission snapshot is ${freshness}; re-probe for a fresh snapshot before retrying`,
			}));
			return {
				spawn: [],
				parked,
				note: `realm-blocked: ${parked.length} plan(s) parked (snapshot ${freshness})`,
			};
		}
		const spawn: T[] = [];
		const parked: RealmBlockedPlan[] = [];
		for (const plan of plans) {
			let annotations: PlanAnnotation[] | undefined;
			try {
				annotations = compilePlanAnnotations(snapshot, scopesOf(plan), { nowMs });
			} catch {
				parked.push({
					id: plan.id,
					status: REALM_BLOCKED,
					reason: "realm-blocked: plan scopes could not be compiled; treated as not admitted",
				});
				continue;
			}
			const refusal = annotations.find((annotation) => annotation.effect !== "allowed");
			if (refusal === undefined) {
				spawn.push(plan);
			} else {
				parked.push({
					id: plan.id,
					status: REALM_BLOCKED,
					reason: `realm-blocked: ${refusal.scope} is ${refusal.effect} — ${refusal.reason}`,
				});
			}
		}
		return {
			spawn,
			parked,
			note:
				parked.length === 0
					? `realm admission: ${spawn.length} plan(s) admitted`
					: `realm-blocked: ${parked.length} plan(s) parked, ${spawn.length} admitted`,
		};
	} catch {
		return {
			spawn: [],
			parked: plans.map((plan) => ({
				id: plan.id,
				status: REALM_BLOCKED,
				reason: "realm-blocked: admission filter failed; treated as not admitted",
			})),
			note: `realm-blocked: ${plans.length} plan(s) parked (filter failure)`,
		};
	}
}
