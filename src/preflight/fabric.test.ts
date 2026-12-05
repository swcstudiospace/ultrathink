// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	FABRICS,
	FABRIC_MANIFEST_VERSION,
	getFabric,
	listFabrics,
	validateFabricManifests,
	type FabricManifest,
} from "./fabric.ts";

describe("fabric manifests", () => {
	test("exactly six fabrics, the six first-class hosts", () => {
		expect(FABRICS).toHaveLength(6);
		expect(listFabrics().map((f) => f.id)).toEqual([
			"claude-code",
			"grok-build",
			"hermes",
			"muse",
			"omp",
			"prime-agent",
		]);
	});

	test("every manifest is versioned and declares its modes and commands", () => {
		for (const f of FABRICS) {
			expect(FABRIC_MANIFEST_VERSION).toBe(1);
			expect(f.supportedVersions).toContain(1);
			expect(f.adapterModes).toContain("sandbox");
			expect(f.adapterModes).toContain("live");
			expect(f.conformanceCommands.length).toBeGreaterThan(0);
		}
	});

	test("credential entries are env names, never values", () => {
		for (const f of FABRICS) {
			for (const name of f.credentialEnvNames) {
				expect(name).toMatch(/^[A-Z][A-Z0-9_]*$/);
			}
		}
		// claude-code is the one fabric with a declared credential env name in this repo.
		expect(getFabric("claude-code")?.credentialEnvNames).toEqual(["ANTHROPIC_API_KEY"]);
		expect(getFabric("omp")?.credentialEnvNames).toEqual([]);
	});

	test("getFabric finds and misses", () => {
		expect(getFabric("hermes")?.id).toBe("hermes");
		expect(getFabric("nope")).toBeUndefined();
	});

	test("validateFabricManifests rejects duplicates, bad versions and credential values", () => {
		const good = FABRICS[0] as FabricManifest;
		expect(() => validateFabricManifests([good, good])).toThrow("duplicate id");
		expect(() => validateFabricManifests([{ ...good, id: "BAD ID" }])).toThrow("bad id");
		expect(() => validateFabricManifests([{ ...good, supportedVersions: [] }])).toThrow(
			"no supported versions",
		);
		expect(() => validateFabricManifests([{ ...good, supportedVersions: [0] }])).toThrow(
			"bad version",
		);
		expect(() =>
			validateFabricManifests([{ ...good, credentialEnvNames: ["sk-live-secret-value"] }]),
		).toThrow("not an env name");
		expect(() => validateFabricManifests(FABRICS)).not.toThrow();
	});
});
