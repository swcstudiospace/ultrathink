// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The six fabric manifests: one per first-class host (claude-code, grok-build, hermes, muse, omp, prime-agent), the
 * same six the conformance suite subjects cover. A manifest is a local, versioned declaration — which manifest versions
 * it speaks, which adapter modes it supports, which capabilities it reports, which environment variable names carry a
 * credential for it, and which commands the conformance suite may invoke. It carries no endpoint, no URL, no credential
 * value and no live-probe result: a manifest being present never proves the fabric is reachable, and nothing here is
 * live proof.
 *
 * Manifests are validated when this module loads; an invalid manifest fails the import rather than reaching the planner.
 */
import type { AdapterMode } from "./modes.ts";

export const FABRIC_MANIFEST_VERSION = 1;

export interface FabricManifest {
	readonly id: string;
	/** Manifest protocol versions this fabric speaks, ascending. Version negotiation picks the highest common one. */
	readonly supportedVersions: readonly number[];
	readonly capabilities: readonly string[];
	readonly adapterModes: readonly AdapterMode[];
	/** Environment variable NAMES that may carry a credential for this fabric. Names only — values never appear here. */
	readonly credentialEnvNames: readonly string[];
	/** Commands the offline conformance suite may invoke against a fake/recorded adapter for this fabric. */
	readonly conformanceCommands: readonly string[];
	readonly description: string;
}

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const FABRIC_ID = /^[a-z][a-z0-9-]*$/;

function manifest(
	id: string,
	supportedVersions: readonly number[],
	capabilities: readonly string[],
	adapterModes: readonly AdapterMode[],
	credentialEnvNames: readonly string[],
	conformanceCommands: readonly string[],
	description: string,
): FabricManifest {
	return {
		id,
		supportedVersions,
		capabilities,
		adapterModes,
		credentialEnvNames,
		conformanceCommands,
		description,
	};
}

/** All four modes are declared per fabric; the mode gate (modes.ts) decides per request whether live is allowed. */
const ALL_MODES: readonly AdapterMode[] = ["sandbox", "recorded", "live", "null"];

export const FABRICS: readonly FabricManifest[] = [
	manifest(
		"claude-code",
		[1],
		["plan", "invoke", "auth-status"],
		ALL_MODES,
		["ANTHROPIC_API_KEY"],
		["plan", "invoke", "auth-status"],
		"Claude Code host fabric. Authenticates via its own CLI login; ANTHROPIC_API_KEY, when set, outranks the login.",
	),
	manifest(
		"grok-build",
		[1],
		["plan", "invoke", "auth-status"],
		ALL_MODES,
		[],
		["plan", "invoke", "auth-status"],
		"Grok Build host fabric. Authenticates via its own CLI login; no credential env name is declared.",
	),
	manifest(
		"hermes",
		[1],
		["plan", "invoke"],
		ALL_MODES,
		[],
		["plan", "invoke"],
		"Hermes Agent host fabric. Runs over its local bridge; no credential env name is declared.",
	),
	manifest(
		"muse",
		[1],
		["plan", "invoke"],
		ALL_MODES,
		[],
		["plan", "invoke"],
		"Muse host fabric. CLI-driven like claude-code; no credential env name is declared.",
	),
	manifest(
		"omp",
		[1],
		["plan", "invoke", "register-command"],
		ALL_MODES,
		[],
		["plan", "invoke", "register-command"],
		"Omp host fabric. Commands arrive through the ExtensionAPI registration surface.",
	),
	manifest(
		"prime-agent",
		[1],
		["plan", "invoke"],
		ALL_MODES,
		[],
		["plan", "invoke"],
		"Prime Agent host fabric. Runs over its local bridge; no credential env name is declared.",
	),
];

/** Throws on any manifest that is malformed, duplicated, or carries something a manifest must never carry. */
export function validateFabricManifests(manifests: readonly FabricManifest[]): void {
	const ids = new Set<string>();
	for (const m of manifests) {
		if (!FABRIC_ID.test(m.id)) throw new Error(`fabric manifest: bad id ${JSON.stringify(m.id)}`);
		if (ids.has(m.id)) throw new Error(`fabric manifest: duplicate id ${m.id}`);
		ids.add(m.id);
		if (m.supportedVersions.length === 0)
			throw new Error(`fabric manifest ${m.id}: no supported versions`);
		for (const v of m.supportedVersions) {
			if (!Number.isInteger(v) || v < 1)
				throw new Error(`fabric manifest ${m.id}: bad version ${v}`);
		}
		if (m.adapterModes.length === 0) throw new Error(`fabric manifest ${m.id}: no adapter modes`);
		for (const name of m.credentialEnvNames) {
			if (!ENV_NAME.test(name)) {
				throw new Error(
					`fabric manifest ${m.id}: credential entry is not an env name: ${JSON.stringify(name)}`,
				);
			}
		}
		for (const c of m.conformanceCommands) {
			if (c.length === 0) throw new Error(`fabric manifest ${m.id}: empty conformance command`);
		}
	}
}

validateFabricManifests(FABRICS);

export const FABRICS_BY_ID: ReadonlyMap<string, FabricManifest> = new Map(
	FABRICS.map((m) => [m.id, m]),
);

/** Every fabric, sorted by id so callers iterate deterministically. */
export function listFabrics(): readonly FabricManifest[] {
	return [...FABRICS].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function getFabric(id: string): FabricManifest | undefined {
	return FABRICS_BY_ID.get(id);
}
