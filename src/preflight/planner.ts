// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The deterministic preflight dry-run planner. Given a request (which fabrics, which mode, which versions the caller
 * offers), it walks the fixed step pipeline per fabric — manifest → negotiate → mode-gate → conform → leak-scan —
 * and returns the steps that WOULD run, each marked planned or blocked with a reason code. It executes nothing: no
 * adapter is invoked, no file is read or written, no clock is read, no randomness is used. The same request always
 * produces the same plan and the same `planHash`, so a plan can be diffed, stored and re-checked byte for byte.
 *
 * A fabric is `admissible` only when every step is planned. Any blocked step (unknown fabric, no common version,
 * closed live gate, unsupported mode) makes the fabric inadmissible and names the step and reason that blocked it.
 */
import { createHash } from "node:crypto";
import { getFabric, listFabrics } from "./fabric.ts";
import { negotiateVersion } from "./negotiate.ts";
import { resolveMode, type AdapterMode } from "./modes.ts";

export const PREFLIGHT_STEPS = [
	"manifest",
	"negotiate",
	"mode-gate",
	"conform",
	"leak-scan",
] as const;
export type PreflightStep = (typeof PREFLIGHT_STEPS)[number];

export interface PreflightStepPlan {
	readonly step: PreflightStep;
	/** `planned`: the step would run. `blocked`: the step cannot run; `reason` says why. */
	readonly status: "planned" | "blocked";
	readonly reason?: string;
}

export interface FabricPlan {
	readonly fabric: string;
	readonly version?: number;
	readonly mode: AdapterMode;
	readonly live: boolean;
	readonly steps: readonly PreflightStepPlan[];
	readonly admissible: boolean;
}

export interface PreflightRequest {
	/** Fabric ids, or `"all"`. Duplicates are dropped; iteration is sorted by id. */
	fabrics: readonly string[] | "all";
	/** Requested adapter mode; absent means the sandbox default. */
	mode?: AdapterMode;
	/** Manifest versions the caller can speak. */
	offeredVersions?: readonly number[];
	/** Explicit live allowlist; wins over the env var. */
	allowlist?: readonly string[];
	env?: Record<string, string | undefined>;
}

export interface PreflightPlan {
	readonly fabrics: readonly FabricPlan[];
	readonly admissible: boolean;
	/** sha256 of the canonical plan JSON. Stable for an identical request. */
	readonly planHash: string;
}

function planned(step: PreflightStep): PreflightStepPlan {
	return { step, status: "planned" };
}

function blocked(step: PreflightStep, reason: string): PreflightStepPlan {
	return { step, status: "blocked", reason };
}

function requestedFabrics(request: PreflightRequest): readonly string[] {
	if (request.fabrics === "all") return listFabrics().map((f) => f.id);
	return [...new Set(request.fabrics)].sort();
}

function planFabric(fabricId: string, request: PreflightRequest): FabricPlan {
	const mode = request.mode ?? "sandbox";
	const offered = request.offeredVersions ?? [1];
	const steps: PreflightStepPlan[] = [];

	const fabric = getFabric(fabricId);
	if (!fabric) {
		steps.push(blocked("manifest", "unknown_fabric"));
		for (const step of PREFLIGHT_STEPS.slice(1)) steps.push(blocked(step, "unknown_fabric"));
		return { fabric: fabricId, mode, live: false, steps, admissible: false };
	}
	steps.push(planned("manifest"));

	const negotiation = negotiateVersion(fabricId, offered);
	let version: number | undefined;
	if (negotiation.ok) {
		version = negotiation.version;
		steps.push(planned("negotiate"));
	} else {
		steps.push(blocked("negotiate", negotiation.reason));
	}

	const decision = resolveMode(fabricId, { mode, allowlist: request.allowlist, env: request.env });
	let live = false;
	if (decision.ok) {
		live = decision.live;
		steps.push(planned("mode-gate"));
	} else {
		steps.push(
			blocked(
				"mode-gate",
				decision.reason === "live_gate_closed"
					? `live_gate_closed:${decision.missingGate}`
					: decision.reason,
			),
		);
	}

	const priorBlocked = steps.some((s) => s.status === "blocked");
	// Conform and leak-scan only make sense against an adapter the gate allowed; when the mode is `null` there is
	// no adapter to conform, so those steps are blocked as no_adapter rather than planned.
	if (decision.ok && mode !== "null") {
		steps.push(planned("conform"));
		steps.push(planned("leak-scan"));
	} else {
		steps.push(blocked("conform", priorBlocked ? "prior_step_blocked" : "no_adapter"));
		steps.push(blocked("leak-scan", priorBlocked ? "prior_step_blocked" : "no_adapter"));
	}

	return {
		fabric: fabricId,
		...(version === undefined ? {} : { version }),
		mode,
		live,
		steps,
		admissible: steps.every((s) => s.status === "planned"),
	};
}

function canonicalPlan(plan: Omit<PreflightPlan, "planHash">): string {
	return JSON.stringify({
		admissible: plan.admissible,
		fabrics: plan.fabrics.map((f) => ({
			admissible: f.admissible,
			fabric: f.fabric,
			live: f.live,
			mode: f.mode,
			steps: f.steps.map((s) =>
				s.reason ? `${s.step}:${s.status}:${s.reason}` : `${s.step}:${s.status}`,
			),
			...(f.version === undefined ? {} : { version: f.version }),
		})),
	});
}

/** Plans a preflight dry run. Pure: identical requests yield identical plans and hashes. */
export function planPreflight(request: PreflightRequest): PreflightPlan {
	const fabrics = requestedFabrics(request).map((id) => planFabric(id, request));
	const admissible = fabrics.length > 0 && fabrics.every((f) => f.admissible);
	const base = { fabrics, admissible };
	return { ...base, planHash: createHash("sha256").update(canonicalPlan(base)).digest("hex") };
}
