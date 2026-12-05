// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Adapter modes and the live gate. Four modes exist:
 *
 * - `sandbox`: a deterministic in-process fake. The offline-safe default; no disk, no network, no credentials.
 * - `recorded`: replay of a recorded transcript supplied by the caller. Offline; proves replay, never live reachability.
 * - `live`: a real fabric adapter. Default-deny: it runs only when BOTH gates pass — the environment gate
 *   (`ULTRATHINK_PREFLIGHT_LIVE` exactly `"1"`) and the allowlist (an explicit list, or the comma-separated
 *   `ULTRATHINK_PREFLIGHT_ALLOWLIST` env var) naming this fabric. Either gate missing means refusal, with the missing
 *   gate named. This module never opens a connection itself; it only decides whether a live adapter may be used.
 * - `null`: no adapter at all. Planning-only; every step that needs an adapter is blocked.
 *
 * An absent requested mode means `sandbox`. Refusals name gates and fabric ids only; they never echo env values.
 */
import { getFabric, type FabricManifest } from "./fabric.ts";

export const ADAPTER_MODES = ["sandbox", "recorded", "live", "null"] as const;
export type AdapterMode = (typeof ADAPTER_MODES)[number];

export const DEFAULT_ADAPTER_MODE: AdapterMode = "sandbox";

export const LIVE_ENV_GATE = "ULTRATHINK_PREFLIGHT_LIVE";
export const ALLOWLIST_ENV = "ULTRATHINK_PREFLIGHT_ALLOWLIST";

export function isAdapterMode(value: string): value is AdapterMode {
	return (ADAPTER_MODES as readonly string[]).includes(value);
}

export type LiveGate = "env" | "allowlist";

export type ModeDecision =
	| { ok: true; mode: AdapterMode; live: boolean }
	| {
			ok: false;
			mode: AdapterMode;
			reason: "unknown_fabric" | "mode_unsupported" | "live_gate_closed";
			missingGate?: LiveGate;
	  };

/** Parses the allowlist env value: comma-separated ids, trimmed, blanks dropped, deduped in order. */
export function parseAllowlist(raw: string | undefined): readonly string[] {
	if (raw === undefined) return [];
	const out: string[] = [];
	for (const part of raw.split(",")) {
		const id = part.trim();
		if (id && !out.includes(id)) out.push(id);
	}
	return out;
}

export interface ModeRequest {
	/** Requested mode; absent means the sandbox default. */
	mode?: AdapterMode;
	/** Explicit allowlist; wins over the env var when present. */
	allowlist?: readonly string[];
	env?: Record<string, string | undefined>;
}

/**
 * Decides whether `fabricId` may run in the requested mode. Live is default-deny: without the env gate and the
 * allowlist entry it is refused. `null` is always allowed (it does nothing); `sandbox` and `recorded` need only the
 * fabric to declare the mode.
 */
export function resolveMode(fabricId: string, request: ModeRequest = {}): ModeDecision {
	const mode = request.mode ?? DEFAULT_ADAPTER_MODE;
	const fabric: FabricManifest | undefined = getFabric(fabricId);
	if (!fabric) return { ok: false, mode, reason: "unknown_fabric" };
	if (!fabric.adapterModes.includes(mode)) return { ok: false, mode, reason: "mode_unsupported" };
	if (mode !== "live") return { ok: true, mode, live: false };

	const env = request.env ?? process.env;
	if (env[LIVE_ENV_GATE] !== "1")
		return { ok: false, mode, reason: "live_gate_closed", missingGate: "env" };
	const allowlist = request.allowlist ?? parseAllowlist(env[ALLOWLIST_ENV]);
	if (!allowlist.includes(fabricId))
		return { ok: false, mode, reason: "live_gate_closed", missingGate: "allowlist" };
	return { ok: true, mode, live: true };
}
