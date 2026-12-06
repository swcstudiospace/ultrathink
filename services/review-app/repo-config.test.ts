import { describe, expect, test } from "bun:test";
import {
	DEFAULT_REPO_CONFIG,
	REPO_CONFIG_PATH,
	RepoConfigError,
	SERVER_BUDGET_DEFAULTS,
	assertRepoBudgetsTighten,
	effectiveMode,
	loadRepoConfigFromBase,
	parseRepoConfig,
	type ServerBudgets,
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
				maxInvocationsPerPr: 20,
				maxInvocationsPerDay: 50,
				sensitiveGlobs: ["src/auth/**"],
				modeCeiling: "check",
				requiredChecks: ["Ultrathink / Confidence Score"],
			}),
		);
		expect(config).toEqual({
			enabled: true,
			maxRounds: 1,
			maxInvocationsPerPr: 20,
			maxInvocationsPerDay: 50,
			sensitiveGlobs: ["src/auth/**"],
			modeCeiling: "check",
			requiredChecks: ["Ultrathink / Confidence Score"],
		});
		// 9 rounds fits the default server ceiling of 10 but not a tighter operator ceiling of 3.
		expect(parseRepoConfig(JSON.stringify({ maxRounds: 9 })).maxRounds).toBe(9);
		const tight: ServerBudgets = { ...SERVER_BUDGET_DEFAULTS, maxRounds: 3 };
		expect(() => parseRepoConfig(JSON.stringify({ maxRounds: 9 }), tight)).toThrow(RepoConfigError);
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

describe("tighten-only budgets", () => {
	test("a repo bound above the server ceiling throws naming the key", () => {
		const ceilings: ServerBudgets = {
			maxRounds: 5,
			maxInvocationsPerPr: 20,
			maxInvocationsPerDay: 50,
		};
		expect(() => parseRepoConfig(JSON.stringify({ maxInvocationsPerPr: 21 }), ceilings)).toThrow(
			"maxInvocationsPerPr",
		);
		expect(() =>
			parseRepoConfig(
				JSON.stringify({ maxInvocationsPerPr: 10, maxInvocationsPerDay: 51 }),
				ceilings,
			),
		).toThrow("maxInvocationsPerDay");
		expect(() => parseRepoConfig(JSON.stringify({ maxRounds: 6 }), ceilings)).toThrow("maxRounds");
		// At-or-below the ceiling is a legal tightening.
		expect(
			parseRepoConfig(
				JSON.stringify({ maxRounds: 5, maxInvocationsPerPr: 20, maxInvocationsPerDay: 50 }),
				ceilings,
			),
		).toMatchObject({ maxRounds: 5, maxInvocationsPerPr: 20, maxInvocationsPerDay: 50 });
	});

	test("assertRepoBudgetsTighten checks live server budgets by direction", () => {
		const ceilings: ServerBudgets = {
			maxRounds: 5,
			maxInvocationsPerPr: 20,
			maxInvocationsPerDay: 50,
		};
		expect(() =>
			assertRepoBudgetsTighten({ ...DEFAULT_REPO_CONFIG, maxRounds: 6 }, ceilings),
		).toThrow("maxRounds");
		expect(() =>
			assertRepoBudgetsTighten(
				{ ...DEFAULT_REPO_CONFIG, maxRounds: 5, maxInvocationsPerPr: 20, maxInvocationsPerDay: 51 },
				ceilings,
			),
		).toThrow("maxInvocationsPerDay");
		expect(() =>
			assertRepoBudgetsTighten(
				{ ...DEFAULT_REPO_CONFIG, maxRounds: 5, maxInvocationsPerPr: 20, maxInvocationsPerDay: 50 },
				ceilings,
			),
		).not.toThrow();
	});

	test("requiredChecks is a bounded list of non-empty names", () => {
		expect(parseRepoConfig(JSON.stringify({ requiredChecks: ["a", "b"] })).requiredChecks).toEqual([
			"a",
			"b",
		]);
		expect(parseRepoConfig(JSON.stringify({})).requiredChecks).toEqual([]);
		expect(() => parseRepoConfig(JSON.stringify({ requiredChecks: [""] }))).toThrow(
			RepoConfigError,
		);
		expect(() => parseRepoConfig(JSON.stringify({ requiredChecks: "a" }))).toThrow(RepoConfigError);
	});
});

describe("loadRepoConfigFromBase", () => {
	test("the loader reads the base ref only, never the head", async () => {
		const calls: [string, string][] = [];
		const config = await loadRepoConfigFromBase(
			{
				readRepoFile: (path: string, ref: string) => {
					calls.push([path, ref]);
					return Promise.resolve(JSON.stringify({ maxRounds: 2 }));
				},
			},
			"base-sha-fixture",
		);
		expect(calls).toEqual([[REPO_CONFIG_PATH, "base-sha-fixture"]]);
		expect(config.maxRounds).toBe(2);
	});

	test("an empty base ref throws instead of guessing", async () => {
		const reader = {
			readRepoFile: (_path: string, _ref: string) => Promise.resolve(null),
		};
		await expect(loadRepoConfigFromBase(reader, "  ")).rejects.toThrow(RepoConfigError);
		await expect(loadRepoConfigFromBase(reader, "base-sha-fixture")).resolves.toEqual(
			DEFAULT_REPO_CONFIG,
		);
	});
});
