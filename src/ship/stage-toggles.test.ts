// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mergeShip, tightenShip } from "../config/ship.ts";
import {
	parseShipStageToggles,
	parseStageToggleEnv,
	resolveStageToggle,
	stageRunForResolution,
} from "./stage-toggles.ts";
import { DEFAULT_SHIP_CONFIG } from "./types.ts";

describe("parseStageToggleEnv", () => {
	test("unset, on-values, off-values, and malformed values", () => {
		expect(parseStageToggleEnv(undefined)).toEqual({ state: "unset" });
		expect(parseStageToggleEnv("on")).toEqual({ state: "on" });
		expect(parseStageToggleEnv(" 1 ")).toEqual({ state: "on" });
		expect(parseStageToggleEnv("TRUE")).toEqual({ state: "on" });
		expect(parseStageToggleEnv("yes")).toEqual({ state: "on" });
		expect(parseStageToggleEnv("off")).toEqual({ state: "off" });
		expect(parseStageToggleEnv("0")).toEqual({ state: "off" });
		expect(parseStageToggleEnv(" False ")).toEqual({ state: "off" });
		expect(parseStageToggleEnv("no")).toEqual({ state: "off" });
		expect(parseStageToggleEnv("banana")).toEqual({ state: "malformed", value: "banana" });
		expect(parseStageToggleEnv("")).toEqual({ state: "malformed", value: "" });
	});
});

describe("resolveStageToggle", () => {
	test("default-on when neither config nor env is set", () => {
		expect(resolveStageToggle("sca", { env: {} })).toEqual({
			key: "sca",
			stage: "sca",
			enabled: true,
			source: "default",
		});
	});
	test("env off disables and names the env switch", () => {
		const res = resolveStageToggle("opengrep", {
			env: { MUSE_SECURITY_OPENGREP: "off" },
		});
		expect(res).toEqual({
			key: "opengrep",
			stage: "opengrep",
			enabled: false,
			source: "env",
			switchName: "MUSE_SECURITY_OPENGREP",
		});
		expect(stageRunForResolution(res)).toEqual({
			stage: "opengrep",
			status: "skipped",
			detail: "disabled by MUSE_SECURITY_OPENGREP",
		});
	});
	test("config beats env in both directions", () => {
		expect(
			resolveStageToggle("sca", {
				stages: { sca: false },
				env: { MUSE_SECURITY_SCA: "on" },
			}),
		).toEqual({
			key: "sca",
			stage: "sca",
			enabled: false,
			source: "config",
			switchName: "ship.stages.sca",
		});
		expect(
			resolveStageToggle("sca", {
				stages: { sca: true },
				env: { MUSE_SECURITY_SCA: "off" },
			}).enabled,
		).toBe(true);
	});
	test("config true also beats a malformed env value", () => {
		expect(
			resolveStageToggle("trex", {
				stages: { trex: true },
				env: { MUSE_TREX: "banana" },
			}).enabled,
		).toBe(true);
	});
	test("malformed env fails closed as a failed stage run naming the switch", () => {
		const res = resolveStageToggle("aiSecurity", {
			env: { MUSE_SECURITY_AI: "banana" },
		});
		expect(res.enabled).toBe(false);
		expect(stageRunForResolution(res)).toEqual({
			stage: "ai-security",
			status: "failed",
			detail:
				'malformed value "banana" for MUSE_SECURITY_AI (expected on/off, 1/0, true/false, yes/no)',
		});
	});
	test("malformed config value fails closed", () => {
		const res = resolveStageToggle("panel", {
			stages: { panel: "off" } as unknown as { panel: boolean },
			env: {},
		});
		expect(res.enabled).toBe(false);
		expect(stageRunForResolution(res)).toMatchObject({
			stage: "panel",
			status: "failed",
			detail:
				'malformed value "off" for ship.stages.panel (expected on/off, 1/0, true/false, yes/no)',
		});
	});
	test("enabled resolutions produce no stage run", () => {
		expect(stageRunForResolution(resolveStageToggle("trex", { env: {} }))).toBeUndefined();
	});
});

describe("parseShipStageToggles", () => {
	test("keeps fallback keys and applies boolean overrides", () => {
		expect(parseShipStageToggles({ sca: false }, { opengrep: false })).toEqual({
			sca: false,
			opengrep: false,
		});
		expect(parseShipStageToggles(undefined, { trex: true })).toEqual({ trex: true });
	});
	test("malformed shapes throw instead of silently falling back", () => {
		expect(() => parseShipStageToggles("off")).toThrow("ship.stages must be an object");
		expect(() => parseShipStageToggles({ sca: "off" })).toThrow(
			"ship.stages.sca must be a boolean",
		);
		expect(() => parseShipStageToggles({ bogus: true })).toThrow("ship.stages has unknown stage");
	});
});

describe("ship config stages", () => {
	test("mergeShip reads ship.stages and rejects malformed values", () => {
		const merged = mergeShip(
			{ stages: { sca: false, panel: true } },
			{ ...DEFAULT_SHIP_CONFIG, stages: { opengrep: false } },
		);
		expect(merged.stages).toEqual({ sca: false, panel: true, opengrep: false });
		expect(() => mergeShip({ stages: { sca: "off" } }, DEFAULT_SHIP_CONFIG)).toThrow(
			"ship.stages.sca must be a boolean",
		);
	});
	test("tightenShip lets a project layer disable but never re-enable", () => {
		const base = { ...DEFAULT_SHIP_CONFIG, stages: { sca: false, opengrep: true } };
		const tightened = tightenShip({ stages: { sca: true, opengrep: false } }, base);
		expect(tightened.stages).toEqual({ sca: false, opengrep: false });
		expect(() => tightenShip({ stages: { trex: "off" } }, base)).toThrow(
			"ship.stages.trex must be a boolean",
		);
	});
});
