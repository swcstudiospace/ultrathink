// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_POOL_SIZE,
	POOL_MAX_SIZE,
	POOL_MIN_SIZE,
	createPool,
	hasWorkbookFrame,
	listAvailableSkills,
	resolveVendoredSkillsDir,
	selectSkillForStage,
	workbookFramePaths,
} from "./pool.ts";

function skillTree(...names: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "swarm-pool-"));
	for (const name of names) {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(join(dir, name, "SKILL.md"), `# ${name}\n`);
	}
	return dir;
}
describe("swarm worker pool", () => {
	test("pool size clamps into bounds", () => {
		// Full stage coverage: fail-closed pools need every rotated stage's skill on disk.
		const dir = skillTree("how", "architect", "arena", "tdd", "interrogate", "no-comments");
		try {
			const tiny = createPool({ size: 0, skillsDir: dir });
			expect(tiny.ok).toBe(true);
			if (tiny.ok) expect(tiny.pool.size).toBe(POOL_MIN_SIZE);

			const huge = createPool({ size: 10_000, skillsDir: dir });
			expect(huge.ok).toBe(true);
			if (huge.ok) expect(huge.pool.size).toBe(POOL_MAX_SIZE);

			const def = createPool({ skillsDir: dir });
			expect(def.ok).toBe(true);
			if (def.ok) expect(def.pool.size).toBe(DEFAULT_POOL_SIZE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("each worker picks exactly one skill with a path under skillsDir", () => {
		const dir = skillTree("how", "architect", "arena", "tdd", "interrogate", "no-comments");
		try {
			const result = createPool({ size: 4, skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.pool.workers).toHaveLength(4);
			const seen = new Set<string>();
			for (const worker of result.pool.workers) {
				expect(worker.skill).toBeTruthy();
				expect(worker.skillPath.startsWith(dir)).toBe(true);
				expect(worker.skillPath.endsWith("SKILL.md")).toBe(true);
				seen.add(worker.skill);
			}
			// One skill per stage: discuss→how, plan→architect, execute→tdd, review→interrogate.
			expect([...seen]).toEqual(["how", "architect", "tdd", "interrogate"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("missing skill tree blocks without home-dir fallback", () => {
		const result = createPool({ skillsDir: join(tmpdir(), "swarm-pool-absent") });
		expect(result).toMatchObject({ ok: false, status: "blocked" });
		expect(resolveVendoredSkillsDir("/")).toBeUndefined();
		expect(selectSkillForStage("execute", [])).toBeNull();
		expect(listAvailableSkills(join(tmpdir(), "swarm-pool-absent"))).toEqual([]);
	});

	test("exact-match-first wins over alphabetical order", () => {
		// Stage priority beats disk order: plan prefers architect over arena,
		// review prefers interrogate over no-comments.
		expect(selectSkillForStage("plan", ["arena", "architect", "tdd"])).toBe("architect");
		expect(selectSkillForStage("review", ["no-comments", "interrogate"])).toBe("interrogate");
		expect(selectSkillForStage("discuss", ["tdd", "how"])).toBe("how");
		expect(selectSkillForStage("execute", ["how", "tdd"])).toBe("tdd");
	});

	test("no exact match resolves to null: no fallback skill", () => {
		// No silent fallback to the first available skill.
		expect(selectSkillForStage("execute", ["how", "architect"])).toBeNull();
		expect(selectSkillForStage("discuss", ["tdd"])).toBeNull();
	});

	test("selectSkillForStage fails closed when the workbook frame is missing from the skills dir", () => {
		const dir = skillTree("tdd");
		try {
			expect(hasWorkbookFrame(dir)).toBe(false);
			expect(workbookFramePaths(dir)).toEqual([
				join(dir, "poteto-mode", "SKILL.md"),
				join(dir, "poteto-mode", "worker.md"),
			]);
			// Even an exact stage match selects nothing without the frame.
			expect(selectSkillForStage("execute", ["tdd"], dir)).toBeNull();
			mkdirSync(join(dir, "poteto-mode"), { recursive: true });
			writeFileSync(join(dir, "poteto-mode", "SKILL.md"), "# poteto-mode\n");
			expect(selectSkillForStage("execute", ["tdd"], dir)).toBeNull();
			writeFileSync(join(dir, "poteto-mode", "worker.md"), "# worker\n");
			expect(hasWorkbookFrame(dir)).toBe(true);
			expect(selectSkillForStage("execute", ["tdd"], dir)).toBe("tdd");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("empty skill tree blocks the pool", () => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-pool-empty-"));
		try {
			const result = createPool({ skillsDir: dir });
			expect(result).toMatchObject({ ok: false, status: "blocked" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("partial skill tree blocks the pool with the missing stage", () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 4, skillsDir: dir });
			expect(result).toMatchObject({
				ok: false,
				status: "blocked",
				reason: "no pstack skill for stage discuss",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
