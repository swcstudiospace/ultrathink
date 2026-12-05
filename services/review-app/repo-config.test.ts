// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	DEFAULT_REPO_CONFIG,
	RepoConfigError,
	effectiveMode,
	parseRepoConfig,
} from "./repo-config.ts";

describe("parseRepoConfig", () => {
	test("no file at the base ref is the default config", () => {
		expect(parseRepoConfig(null)).toEqual(DEFAULT_REPO_CONFIG);
	});

	test("a strict file parses and may only lower bounds", () => {
		const config = parseRepoConfig(
			JSON.stringify({
				enabled: true,
				maxRounds: 1,
				sensitiveGlobs: ["src/auth/**"],
				modeCeiling: "check",
			}),
		);
		expect(config).toEqual({
			enabled: true,
			maxRounds: 1,
			sensitiveGlobs: ["src/auth/**"],
			modeCeiling: "check",
		});
		expect(() => parseRepoConfig(JSON.stringify({ maxRounds: 9 }))).toThrow(RepoConfigError);
		expect(() => parseRepoConfig(JSON.stringify({ surprise: true }))).toThrow("unknown key");
		expect(() => parseRepoConfig("not json")).toThrow(RepoConfigError);
	});

	test("testCommand is a bounded argv from the base config", () => {
		expect(parseRepoConfig(JSON.stringify({ testCommand: ["bun", "test"] })).testCommand).toEqual([
			"bun",
			"test",
		]);
		expect(() => parseRepoConfig(JSON.stringify({ testCommand: "bun test" }))).toThrow(
			RepoConfigError,
		);
		expect(() => parseRepoConfig(JSON.stringify({ testCommand: [] }))).toThrow(RepoConfigError);
	});

	test("the effective mode is the lower of server mode and repo ceiling, off when disabled", () => {
		expect(effectiveMode("merge", { ...DEFAULT_REPO_CONFIG, modeCeiling: "check" })).toBe("check");
		expect(effectiveMode("shadow", { ...DEFAULT_REPO_CONFIG, modeCeiling: "merge" })).toBe(
			"shadow",
		);
		expect(effectiveMode("merge", { ...DEFAULT_REPO_CONFIG, enabled: false })).toBe("off");
		expect(effectiveMode("fix", DEFAULT_REPO_CONFIG)).toBe("fix");
	});
});
