// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renderSubagentRoster, resolveSubagentFleet, type SubagentFleet } from "./subagents.ts";

const SIX = ["how", "architect", "arena", "tdd", "interrogate", "no-comments"];
const PLAYBOOK_TITLES = ["investigation", "multi-phase-plan", "feature", "shipping"];

let homeDir = "";
let fullHomeDir = "";
let partialHomeDir = "";
let emptyVendoredDir = "";
let vendoredDir = "";
let fallbackVendoredDir = "";
const tempDirs: string[] = [];

function track(dir: string): string {
	tempDirs.push(dir);
	return dir;
}

function writeSkill(skillsDir: string, name: string): void {
	mkdirSync(join(skillsDir, name), { recursive: true });
	writeFileSync(join(skillsDir, name, "SKILL.md"), `# ${name}\n`);
}

function writePoteto(skillsDir: string): void {
	const potetoDir = join(skillsDir, "poteto-mode");
	mkdirSync(join(potetoDir, "playbooks"), { recursive: true });
	writeFileSync(join(potetoDir, "SKILL.md"), "# poteto-mode\n");
	writeFileSync(join(potetoDir, "worker.md"), "# worker\n");
	for (const title of PLAYBOOK_TITLES) {
		writeFileSync(join(potetoDir, "playbooks", `${title}.md`), `# ${title}\n`);
	}
}

/** A skills dir holding the given stage skills, the poteto frame, and any named principles. */
function mkSkillsDir(names: readonly string[], principles: readonly string[] = []): string {
	const skillsDir = track(mkdtempSync(join(tmpdir(), "wb-skills-")));
	for (const name of names) writeSkill(skillsDir, name);
	for (const name of principles) writeSkill(skillsDir, `principle-${name}`);
	writePoteto(skillsDir);
	return skillsDir;
}

function mkFleetHome(names: readonly string[], principles: readonly string[] = []): string {
	const home = track(mkdtempSync(join(tmpdir(), "fleet-")));
	const pluginDir = join(
		home,
		".cursor",
		"plugins",
		"cache",
		"cursor-public",
		"pstack",
		"pstack@1.2.0",
	);
	mkdirSync(join(pluginDir, ".cursor-plugin"), { recursive: true });
	writeFileSync(
		join(pluginDir, ".cursor-plugin", "plugin.json"),
		JSON.stringify({ name: "pstack", version: "1.2.0" }),
	);
	writeFileSync(join(pluginDir, ".cache-complete"), "");
	const skillsDir = join(pluginDir, "skills");
	for (const name of names) writeSkill(skillsDir, name);
	for (const name of principles) writeSkill(skillsDir, `principle-${name}`);
	writePoteto(skillsDir);
	return home;
}

function fleetOrThrow(fleet: SubagentFleet): Extract<SubagentFleet, { ok: true }> {
	if (!fleet.ok) throw new Error(fleet.reason);
	return fleet;
}

beforeAll(() => {
	homeDir = track(mkdtempSync(join(tmpdir(), "fleet-empty-")));
	fullHomeDir = mkFleetHome(SIX, ["fix-root-causes"]);
	partialHomeDir = mkFleetHome(["tdd"]);
	emptyVendoredDir = track(mkdtempSync(join(tmpdir(), "wb-vendored-empty-")));
	vendoredDir = mkSkillsDir(SIX, ["fix-root-causes"]);
	fallbackVendoredDir = mkSkillsDir(["how"]);
});

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("resolveSubagentFleet", () => {
	test("forced off wins over enabled", () => {
		expect(resolveSubagentFleet({ enabled: true, homeDir: fullHomeDir, forcedOff: true })).toEqual({
			ok: false,
			reason: "pstack bridge forced off (ULTRATHINK_PSTACK=0)",
		});
	});

	test("disabled when not enabled", () => {
		expect(resolveSubagentFleet({ enabled: false, homeDir: fullHomeDir })).toEqual({
			ok: false,
			reason: "pstack bridge disabled",
		});
	});

	test("missing cache and empty vendored refuse naming the missing frame workbook", () => {
		const fleet = resolveSubagentFleet({
			enabled: true,
			homeDir,
			vendoredSkillsDir: emptyVendoredDir,
		});
		expect(fleet.ok).toBe(false);
		if (!fleet.ok) {
			expect(fleet.reason).toContain("missing required workbook");
			expect(fleet.reason).toContain(join(emptyVendoredDir, "poteto-mode", "SKILL.md"));
		}
	});

	test("fixture cache resolves six skills and the roster names every workbook (root plus relative path) plus stage routing", () => {
		const fleet = fleetOrThrow(
			resolveSubagentFleet({
				enabled: true,
				homeDir: fullHomeDir,
				vendoredSkillsDir: emptyVendoredDir,
			}),
		);
		expect(fleet.version).toBe("1.2.0");
		expect(fleet.skills).toHaveLength(6);
		expect(fleet.playbooks).toHaveLength(4);
		expect(fleet.playbooks.map((p) => p.title)).toEqual(PLAYBOOK_TITLES);
		expect(fleet.frame).toHaveLength(2);
		expect(fleet.workbooks.map((w) => w.stage)).toEqual(["discuss", "plan", "execute", "review"]);
		expect(fleet.workbooks[2]!.skills.map((s) => s.name)).toEqual(["tdd"]);
		expect(fleet.workbooks[2]!.playbook!.title).toBe("feature");
		const roster = renderSubagentRoster(fleet);
		if (roster === null) throw new Error("roster null");
		expect(roster).toContain("## PSTACK subagent fleet");
		for (const { name, path } of fleet.skills) {
			expect(path.startsWith("/")).toBe(true);
			expect(roster).toContain(dirname(dirname(path)));
			expect(roster).toContain(join(name, "SKILL.md"));
			expect(roster).toContain(name);
		}
		expect(roster).toContain("- [execute] tdd");
		expect(roster).toContain("- [discuss] how");
		expect(roster).toContain("- poteto-mode");
		expect(roster).toContain("[playbook:execute] playbooks/feature.md");
		expect(roster).toContain(
			"The GSD phase loop still sequences the waves (TodoWrite, .planning artifacts, verify gate); the fleet only changes how each unit runs. Absent this section, spawn generic Task subagents.",
		);
	});

	test("partial cache refuses naming the first missing stage-skill workbook (no partial roster)", () => {
		const fleet = resolveSubagentFleet({
			enabled: true,
			homeDir: partialHomeDir,
			vendoredSkillsDir: emptyVendoredDir,
		});
		expect(fleet.ok).toBe(false);
		if (!fleet.ok) expect(fleet.reason).toContain(join(emptyVendoredDir, "how", "SKILL.md"));
	});

	test("vendored-first precedence: vendored paths and sources win over the cache", () => {
		const fleet = fleetOrThrow(
			resolveSubagentFleet({
				enabled: true,
				homeDir: fullHomeDir,
				vendoredSkillsDir: vendoredDir,
				principles: ["fix-root-causes"],
			}),
		);
		for (const skill of fleet.skills) {
			expect(skill.workbook.source).toBe("vendored");
			expect(skill.workbook.path).toBe(join(vendoredDir, skill.name, "SKILL.md"));
			expect(skill.path).toBe(skill.workbook.path);
		}
		for (const file of fleet.frame) expect(file.source).toBe("vendored");
		expect(fleet.frame.map((f) => f.path)).toEqual([
			join(vendoredDir, "poteto-mode", "SKILL.md"),
			join(vendoredDir, "poteto-mode", "worker.md"),
		]);
		for (const route of fleet.playbooks) {
			expect(route.workbook.source).toBe("vendored");
			expect(route.path).toBe(route.workbook.path);
		}
		expect(fleet.principles[0]!.workbook).toEqual({
			source: "vendored",
			path: join(vendoredDir, "principle-fix-root-causes", "SKILL.md"),
		});
	});

	test("cache fallback serves files the vendored tree lacks", () => {
		const fleet = fleetOrThrow(
			resolveSubagentFleet({
				enabled: true,
				homeDir: fullHomeDir,
				vendoredSkillsDir: fallbackVendoredDir,
			}),
		);
		const byName = new Map(fleet.skills.map((s) => [s.name, s]));
		expect(byName.get("how")!.workbook.source).toBe("vendored");
		expect(byName.get("tdd")!.workbook.source).toBe("cache");
		expect(byName.get("tdd")!.path).toContain(join(".cursor", "plugins", "cache"));
	});

	test("missing principle refuses naming the missing principle workbook path", () => {
		const fleet = resolveSubagentFleet({
			enabled: true,
			homeDir: fullHomeDir,
			vendoredSkillsDir: emptyVendoredDir,
			principles: ["no-such-principle"],
		});
		expect(fleet.ok).toBe(false);
		if (!fleet.ok) {
			expect(fleet.reason).toContain(
				join(emptyVendoredDir, "principle-no-such-principle", "SKILL.md"),
			);
		}
	});

	test("non-kebab principle names refuse before any path is trusted", () => {
		for (const principles of [["../escape"], ["Fix_Root"], ["fix--root"], [""]]) {
			const fleet = resolveSubagentFleet({
				enabled: true,
				homeDir: fullHomeDir,
				vendoredSkillsDir: emptyVendoredDir,
				principles,
			});
			expect(fleet.ok).toBe(false);
			if (!fleet.ok) expect(fleet.reason).toContain("invalid principle name");
		}
	});

	test("named principles resolve from the cache and land in every stage workbook", () => {
		const fleet = fleetOrThrow(
			resolveSubagentFleet({
				enabled: true,
				homeDir: fullHomeDir,
				vendoredSkillsDir: emptyVendoredDir,
				principles: ["fix-root-causes"],
			}),
		);
		expect(fleet.principles).toHaveLength(1);
		expect(fleet.principles[0]!.skillName).toBe("principle-fix-root-causes");
		expect(fleet.principles[0]!.workbook.source).toBe("cache");
		for (const workbook of fleet.workbooks) {
			expect(workbook.principles.map((p) => p.name)).toEqual(["fix-root-causes"]);
			expect(workbook.frame).toHaveLength(2);
		}
	});
});

describe("renderSubagentRoster", () => {
	test("null for failure fleets", () => {
		expect(renderSubagentRoster({ ok: false, reason: "x" })).toBeNull();
	});

	test("cap too small fails open with null", () => {
		const fleet = fleetOrThrow(
			resolveSubagentFleet({
				enabled: true,
				homeDir: fullHomeDir,
				vendoredSkillsDir: emptyVendoredDir,
			}),
		);
		expect(renderSubagentRoster(fleet, 10)).toBeNull();
	});

	test("names the parallel-dispatch rule", () => {
		const fleet = fleetOrThrow(
			resolveSubagentFleet({
				enabled: true,
				homeDir: fullHomeDir,
				vendoredSkillsDir: emptyVendoredDir,
			}),
		);
		const roster = renderSubagentRoster(fleet);
		expect(roster).toContain("Spawn one subagent per unit in ONE message");
		expect(roster).toContain(
			"units of the same wave run concurrently (no shared files within a wave), matching the GSDExecutor flow",
		);
	});

	test("Required workbooks block lists frame, stage skills, playbooks and principles read-first with sources", () => {
		const fleet = fleetOrThrow(
			resolveSubagentFleet({
				enabled: true,
				homeDir: fullHomeDir,
				vendoredSkillsDir: emptyVendoredDir,
				principles: ["fix-root-causes"],
			}),
		);
		const roster = renderSubagentRoster(fleet);
		if (roster === null) throw new Error("roster null");
		expect(roster).toContain("## Required workbooks");
		expect(roster).toContain("Read first:");
		expect(roster).toContain("Workbook roots:");
		for (const [index, file] of fleet.frame.entries()) {
			const relative = [join("poteto-mode", "SKILL.md"), join("poteto-mode", "worker.md")][index];
			expect(roster).toContain(`- [frame] ${relative} (source: cache)`);
			expect(file.source).toBe("cache");
		}
		expect(roster).toContain(join("poteto-mode", "worker.md"));
		for (const skill of fleet.skills) {
			expect(roster).toContain(`read ${join(skill.name, "SKILL.md")} (source: cache)`);
		}
		for (const route of fleet.playbooks) {
			expect(roster).toContain(
				`read ${join("poteto-mode", "playbooks", `${route.title}.md`)} (source: cache)`,
			);
		}
		expect(roster).toContain(
			`- [principle] principle-fix-root-causes - read ${join("principle-fix-root-causes", "SKILL.md")} (source: cache)`,
		);
		// The compact roster fits the 2000-char hook cap even with a principle listed.
		expect(renderSubagentRoster(fleet, 2000)).not.toBeNull();
	});
});
