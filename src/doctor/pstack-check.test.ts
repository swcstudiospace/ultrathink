// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPstack } from "./pstack-check.ts";
import { buildReport, formatReport, reportJson } from "./report.ts";
import type { DoctorDeps, Finding } from "./types.ts";

const SKILLS = ["how", "architect", "arena", "tdd", "interrogate", "no-comments"];

function deps(dir: string, env: DoctorDeps["env"] = {}): DoctorDeps {
	return {
		env: { HOME: join(dir, "home"), ...env },
		cwd: join(dir, "project"),
		now: () => 0,
		which: () => undefined,
		bunVersion: "1.2.0",
		runVersion: () => undefined,
	};
}

function byId(findings: readonly Finding[], id: string): Finding {
	const found = findings.find((finding) => finding.id === id);
	if (!found) throw new Error(`missing finding ${id}`);
	return found;
}

function plantPlugin(cursorDir: string, missing: string[] = []): string {
	const root = join(cursorDir, "plugins", "cache", "cursor-public", "pstack", "synth");
	mkdirSync(join(root, ".cursor-plugin"), { recursive: true });
	writeFileSync(
		join(root, ".cursor-plugin", "plugin.json"),
		JSON.stringify({ name: "pstack", version: "1.2.3" }),
	);
	writeFileSync(join(root, ".cache-complete"), "");
	for (const name of SKILLS) {
		if (missing.includes(name)) continue;
		mkdirSync(join(root, "skills", name), { recursive: true });
		writeFileSync(join(root, "skills", name, "SKILL.md"), `# ${name}\n`);
	}
	return root;
}

function plantHook(cursorDir: string): void {
	const hooks = join(cursorDir, "hooks");
	mkdirSync(hooks, { recursive: true });
	writeFileSync(join(hooks, "ultrathink-cursor-pstack.js"), "// staged\n");
	writeFileSync(
		join(cursorDir, "hooks.json"),
		JSON.stringify({
			hooks: {
				beforeSubmitPrompt: [
					{ type: "command", command: "node gsd.js", "gsd-managed": true },
					{
						type: "command",
						command: `node ${join(hooks, "ultrathink-cursor-pstack.js")}`,
						"ultrathink-managed": true,
					},
				],
			},
		}),
	);
}

describe("checkPstack", () => {
	test("a machine that never opted in is info only, with the default as the deciding source", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-off-"));
		try {
			const findings = checkPstack(deps(dir));
			expect(findings.every((finding) => finding.section === "pstack")).toBe(true);
			expect(
				findings.some((finding) => finding.level === "warn" || finding.level === "error"),
			).toBe(false);
			expect(byId(findings, "pstack.enabled")).toMatchObject({
				level: "info",
				title: "pstack bridge disabled",
				detail: expect.stringContaining("Deciding source: default"),
			});
			expect(byId(findings, "pstack.plugin").level).toBe("info");
			expect(byId(findings, "pstack.skills").detail).toContain("plan: architect, arena");
			expect(byId(findings, "pstack.hook").level).toBe("info");
			expect(byId(findings, "pstack.fleet")).toMatchObject({
				level: "info",
				title: "pstack subagent fleet disabled",
				detail: "pstack subagent fleet disabled (pstack.enabled)",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an enabled user file, a resolved plugin and an installed hook are ok, in text and JSON", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-on-"));
		try {
			const cursorDir = join(dir, "cursor");
			const root = plantPlugin(cursorDir);
			plantHook(cursorDir);
			const configDir = join(dir, "xdg", "ultrathink");
			mkdirSync(configDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), JSON.stringify({ pstack: { enabled: true } }));
			const env = {
				HOME: join(dir, "home"),
				XDG_CONFIG_HOME: join(dir, "xdg"),
				ULTRATHINK_PSTACK_CURSOR_DIR: cursorDir,
			};
			const findings = checkPstack(deps(dir, env));
			expect(byId(findings, "pstack.enabled")).toMatchObject({
				level: "ok",
				detail: `Deciding source: ${join(configDir, "config.json")}`,
			});
			expect(byId(findings, "pstack.plugin")).toMatchObject({
				level: "ok",
				title: "pstack 1.2.3",
				detail: root,
			});
			expect(byId(findings, "pstack.skills")).toMatchObject({ level: "ok" });
			expect(byId(findings, "pstack.skills").detail).toContain(
				join(root, "skills", "architect", "SKILL.md"),
			);
			expect(byId(findings, "pstack.hook").level).toBe("ok");
			expect(byId(findings, "pstack.fleet")).toMatchObject({
				level: "ok",
				title: "pstack subagent fleet",
				detail: `fleet: ${root} (pstack 1.2.3) — discuss 1, plan 2, execute 1, review 2 skill(s)`,
			});

			// The pstack findings only: the full doctor also runs every other section, and a cold run of those is what made this test load-fragile.
			const report = buildReport(findings);
			expect(report.ok).toBe(true);
			const text = formatReport(report);
			expect(text).toContain("pstack\n");
			expect(text).toContain("  ✓ pstack bridge enabled");
			expect(text).toContain("  ✓ pstack 1.2.3");
			const parsed = JSON.parse(reportJson(report)) as { ok: boolean; findings: Finding[] };
			expect(parsed.ok).toBe(true);
			expect(
				parsed.findings.some((finding) => finding.id === "pstack.hook" && finding.level === "ok"),
			).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("a project file cannot enable the bridge, and the first user file wins over a later one", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-project-"));
		try {
			const home = join(dir, "home");
			mkdirSync(join(home, ".config", "ultrathink"), { recursive: true });
			writeFileSync(
				join(home, ".config", "ultrathink", "config.json"),
				JSON.stringify({ ship: { enabled: false } }),
			);
			mkdirSync(join(home, ".claude"), { recursive: true });
			writeFileSync(
				join(home, ".claude", "ultrathink.json"),
				JSON.stringify({ pstack: { enabled: true } }),
			);
			const project = join(dir, "project", ".claude");
			mkdirSync(project, { recursive: true });
			writeFileSync(
				join(project, "ultrathink.json"),
				JSON.stringify({ pstack: { enabled: true } }),
			);
			const findings = checkPstack(deps(dir));
			expect(byId(findings, "pstack.enabled")).toMatchObject({
				level: "info",
				detail: expect.stringContaining(join(home, ".config", "ultrathink", "config.json")),
			});
			expect(byId(findings, "pstack.project-ignored").level).toBe("info");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an unknown mapped skill is a warning, not an error", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-unknown-"));
		try {
			const cursorDir = join(dir, "cursor");
			plantPlugin(cursorDir);
			const home = join(dir, "home");
			mkdirSync(join(home, ".config", "ultrathink"), { recursive: true });
			writeFileSync(
				join(home, ".config", "ultrathink", "config.json"),
				JSON.stringify({
					pstack: { enabled: true, mapping: { plan: ["architect", "not-a-skill"] } },
				}),
			);
			const findings = checkPstack(deps(dir, { ULTRATHINK_PSTACK_CURSOR_DIR: cursorDir }));
			const skills = byId(findings, "pstack.skills");
			expect(skills.level).toBe("warn");
			expect(skills.title).toContain("plan/not-a-skill");
			expect(findings.some((finding) => finding.level === "error")).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("ULTRATHINK_PSTACK=0 disables the bridge even when the user config enables it", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-off-switch-"));
		try {
			const home = join(dir, "home");
			mkdirSync(join(home, ".config", "ultrathink"), { recursive: true });
			writeFileSync(
				join(home, ".config", "ultrathink", "config.json"),
				JSON.stringify({ pstack: { enabled: true } }),
			);
			const findings = checkPstack(deps(dir, { ULTRATHINK_PSTACK: "0" }));
			expect(byId(findings, "pstack.enabled")).toMatchObject({
				level: "info",
				title: "pstack bridge disabled",
				detail: expect.stringContaining("ULTRATHINK_PSTACK=0"),
			});
			expect(
				findings.some((finding) => finding.level === "warn" || finding.level === "error"),
			).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a parsed non-object stops the search before a later enabling file", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-null-"));
		try {
			const home = join(dir, "home");
			mkdirSync(join(home, ".config", "ultrathink"), { recursive: true });
			writeFileSync(join(home, ".config", "ultrathink", "config.json"), "null");
			mkdirSync(join(home, ".claude"), { recursive: true });
			writeFileSync(
				join(home, ".claude", "ultrathink.json"),
				JSON.stringify({ pstack: { enabled: true } }),
			);
			const findings = checkPstack(deps(dir));
			const enabled = byId(findings, "pstack.enabled");
			expect(enabled.level).toBe("info");
			expect(enabled.detail).toContain(join(home, ".config", "ultrathink", "config.json"));
			expect(enabled.detail).not.toContain("ultrathink.json");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("invalid JSON is skipped so a later enabling file still wins", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-bad-json-"));
		try {
			const home = join(dir, "home");
			mkdirSync(join(home, ".config", "ultrathink"), { recursive: true });
			writeFileSync(join(home, ".config", "ultrathink", "config.json"), "{");
			mkdirSync(join(home, ".claude"), { recursive: true });
			const claude = join(home, ".claude", "ultrathink.json");
			writeFileSync(claude, JSON.stringify({ pstack: { enabled: true } }));
			const findings = checkPstack(deps(dir));
			expect(byId(findings, "pstack.enabled")).toMatchObject({
				level: "ok",
				detail: expect.stringContaining(claude),
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("missing skills are info while the bridge is disabled", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-missing-off-"));
		try {
			const cursorDir = join(dir, "cursor");
			plantPlugin(cursorDir, ["architect"]);
			const findings = checkPstack(deps(dir, { ULTRATHINK_PSTACK_CURSOR_DIR: cursorDir }));
			const skills = byId(findings, "pstack.skills");
			expect(skills.level).toBe("info");
			expect(skills.title).toContain("architect");
			expect(skills.fix).toBeUndefined();
			expect(
				findings.some((finding) => finding.level === "warn" || finding.level === "error"),
			).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an invalid ULTRATHINK_CONFIG_DIR file is reported, not skipped silently", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-override-bad-"));
		try {
			const configDir = join(dir, "config");
			mkdirSync(configDir, { recursive: true });
			const file = join(configDir, "config.json");
			writeFileSync(file, "{");
			const findings = checkPstack(deps(dir, { ULTRATHINK_CONFIG_DIR: configDir }));
			expect(byId(findings, "pstack.config-invalid")).toMatchObject({
				level: "info",
				detail: `File: ${file}`,
			});
			expect(byId(findings, "pstack.enabled").detail).toContain("Deciding source: default");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an invalid standard config file is left to config-check", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-standard-bad-"));
		try {
			const home = join(dir, "home");
			mkdirSync(join(home, ".config", "ultrathink"), { recursive: true });
			writeFileSync(join(home, ".config", "ultrathink", "config.json"), "{");
			const findings = checkPstack(deps(dir));
			expect(findings.some((finding) => finding.id === "pstack.config-invalid")).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the workbook section reports each resolved skill path with its digest", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-workbooks-"));
		try {
			const cursorDir = join(dir, "cursor");
			const root = plantPlugin(cursorDir);
			const configDir = join(dir, "xdg", "ultrathink");
			mkdirSync(configDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), JSON.stringify({ pstack: { enabled: true } }));
			const findings = checkPstack(
				deps(dir, {
					HOME: join(dir, "home"),
					XDG_CONFIG_HOME: join(dir, "xdg"),
					ULTRATHINK_PSTACK_CURSOR_DIR: cursorDir,
				}),
			);
			const workbooks = byId(findings, "pstack.workbooks");
			expect(workbooks).toMatchObject({
				level: "ok",
				title: "required workbooks present and readable",
			});
			const architectPath = join(root, "skills", "architect", "SKILL.md");
			const digest = createHash("sha256").update(readFileSync(architectPath)).digest("hex");
			expect(workbooks.detail).toContain(`plan/architect: ${architectPath} sha256=${digest}`);
			expect(workbooks.detail).toContain(join(root, "skills", "how", "SKILL.md"));
			expect(byId(findings, "pstack.fleet").level).toBe("ok");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the workbook section is info when the plugin does not resolve", () => {
		const dir = mkdtempSync(join(tmpdir(), "pstack-doctor-workbooks-off-"));
		try {
			const findings = checkPstack(deps(dir));
			expect(byId(findings, "pstack.workbooks")).toMatchObject({
				level: "info",
				title: "required workbooks not verified",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
