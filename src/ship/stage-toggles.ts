// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Per-stage toggles (SPE-46314).
 * Resolution: per-repo config beats env switch beats default-on.
 * Malformed values fail closed: env records a failed StageRun,
 * config parsing throws at load time.
 */
import type { StageRun } from "./findings.ts";
import type { ShipStageToggles } from "./types.ts";

export type ShipStageKey = "sca" | "opengrep" | "aiSecurity" | "trex" | "panel";

export const SHIP_STAGE_KEYS: readonly ShipStageKey[] = [
	"sca",
	"opengrep",
	"aiSecurity",
	"trex",
	"panel",
];

const STAGE_TOGGLE_ENV_VARS = {
	sca: "MUSE_SECURITY_SCA",
	opengrep: "MUSE_SECURITY_OPENGREP",
	aiSecurity: "MUSE_SECURITY_AI",
	trex: "MUSE_TREX",
	panel: "MUSE_PANEL",
} as const;

const STAGE_TOGGLE_STAGE_NAMES = {
	sca: "sca",
	opengrep: "opengrep",
	aiSecurity: "ai-security",
	trex: "trex",
	panel: "panel",
} as const;

const ON_VALUES: { [value: string]: boolean } = { on: true, "1": true, true: true, yes: true };
const OFF_VALUES: { [value: string]: boolean } = { off: true, "0": true, false: true, no: true };

export type StageToggleEnvParse =
	| { state: "unset" }
	| { state: "on" }
	| { state: "off" }
	| { state: "malformed"; value: string };

export function parseStageToggleEnv(value: string | undefined): StageToggleEnvParse {
	if (value === undefined) return { state: "unset" };
	const normalized = value.trim().toLowerCase();
	if (ON_VALUES[normalized] === true) return { state: "on" };
	if (OFF_VALUES[normalized] === true) return { state: "off" };
	return { state: "malformed", value };
}

export type StageToggleResolution =
	| { key: ShipStageKey; stage: string; enabled: true; source: "config" | "env" | "default" }
	| {
			key: ShipStageKey;
			stage: string;
			enabled: false;
			source: "config" | "env";
			switchName: string;
	  }
	| {
			key: ShipStageKey;
			stage: string;
			enabled: false;
			source: "malformed-env" | "malformed-config";
			switchName: string;
			value: string;
	  };

export type StageToggleEnv = { [name: string]: string | undefined };

export function resolveStageToggle(
	key: ShipStageKey,
	input: { stages?: ShipStageToggles; env?: StageToggleEnv },
): StageToggleResolution {
	const stage = STAGE_TOGGLE_STAGE_NAMES[key];
	const envVar = STAGE_TOGGLE_ENV_VARS[key];
	const configSwitch = `ship.stages.${key}`;
	const configured: unknown = input.stages ? input.stages[key] : undefined;
	if (configured !== undefined) {
		if (typeof configured === "boolean") {
			return configured
				? { key, stage, enabled: true, source: "config" }
				: { key, stage, enabled: false, source: "config", switchName: configSwitch };
		}
		return {
			key,
			stage,
			enabled: false,
			source: "malformed-config",
			switchName: configSwitch,
			value:
				typeof configured === "string"
					? configured
					: (JSON.stringify(configured) ?? String(configured)),
		};
	}
	const env = input.env ?? process.env;
	const parsed = parseStageToggleEnv(env[envVar]);
	if (parsed.state === "on") return { key, stage, enabled: true, source: "env" };
	if (parsed.state === "off")
		return { key, stage, enabled: false, source: "env", switchName: envVar };
	if (parsed.state === "malformed")
		return {
			key,
			stage,
			enabled: false,
			source: "malformed-env",
			switchName: envVar,
			value: parsed.value,
		};
	return { key, stage, enabled: true, source: "default" };
}

export function stageRunForResolution(resolution: StageToggleResolution): StageRun | undefined {
	if (resolution.enabled) return undefined;
	if (resolution.source === "malformed-env" || resolution.source === "malformed-config") {
		return {
			stage: resolution.stage,
			status: "failed",
			detail: `malformed value ${JSON.stringify(resolution.value)} for ${resolution.switchName} (expected on/off, 1/0, true/false, yes/no)`,
		};
	}
	return {
		stage: resolution.stage,
		status: "skipped",
		detail: `disabled by ${resolution.switchName}`,
	};
}

export function parseShipStageToggles(
	value: unknown,
	fallback?: ShipStageToggles,
): ShipStageToggles {
	if (value === undefined) return { ...(fallback ?? {}) };
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(
			`ship.stages must be an object with boolean values, got ${JSON.stringify(value)}`,
		);
	}
	const record = value as { [name: string]: unknown };
	const parsed: ShipStageToggles = { ...(fallback ?? {}) };
	for (const key of Object.keys(record)) {
		if (!(SHIP_STAGE_KEYS as readonly string[]).includes(key)) {
			throw new Error(
				`ship.stages has unknown stage ${JSON.stringify(key)} (expected one of ${SHIP_STAGE_KEYS.join(", ")})`,
			);
		}
		const stageValue = record[key];
		if (typeof stageValue !== "boolean") {
			throw new Error(`ship.stages.${key} must be a boolean, got ${JSON.stringify(stageValue)}`);
		}
		parsed[key as ShipStageKey] = stageValue;
	}
	return parsed;
}
