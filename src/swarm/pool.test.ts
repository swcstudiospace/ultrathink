// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_POOL_SIZE,
	MAX_TASK_ATTEMPTS,
	POOL_MAX_SIZE,
	POOL_MIN_SIZE,
	buildPoolTaskPrompt,
	createAdapterPoolRun,
	createPool,
	drainPool,
	drainPoolAsync,
	hasWorkbookFrame,
	listAvailableSkills,
	resolveVendoredSkillsDir,
	selectSkillForStage,
	workbookFramePaths,
} from "./pool.ts";
import type { PoolAdapterAttempt } from "./pool.ts";
import { createOmpAdapter } from "./omp-adapter.ts";
import type { OmpAdapterRunner } from "./omp-adapter.ts";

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

	test("no exact match resolves to null: the caller marks verification-failed", () => {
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

	test("drain marks tasks with no exact stage skill verification-failed without running", () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 1, stages: ["execute"], skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			let calls = 0;
			const results = drainPool(
				result.pool,
				[
					{ id: "runnable", stage: "execute" },
					{ id: "unroutable", stage: "review" },
				],
				() => {
					calls += 1;
					return true;
				},
			);
			expect(results[0]).toMatchObject({ taskId: "runnable", status: "running", attempts: 1 });
			expect(results[1]).toMatchObject({
				taskId: "unroutable",
				status: "verification-failed",
				workerId: -1,
				attempts: 0,
			});
			expect(calls).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("queue drain retries bounded then degrades", () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 2, stages: ["execute"], skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const calls: number[] = [];
			const results = drainPool(
				result.pool,
				[
					{ id: "ok", stage: "execute" },
					{ id: "flaky", stage: "execute" },
					{ id: "dead", stage: "execute" },
				],
				(_worker, task, attempt) => {
					calls.push(attempt);
					if (task.id === "ok") return true;
					if (task.id === "flaky") return attempt >= 2;
					return false;
				},
			);
			expect(results[0]).toMatchObject({ taskId: "ok", status: "running", attempts: 1 });
			expect(results[1]).toMatchObject({ taskId: "flaky", status: "running", attempts: 2 });
			expect(results[2]).toMatchObject({
				taskId: "dead",
				status: "degraded",
				attempts: MAX_TASK_ATTEMPTS,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("adapter-backed pool drain", () => {
	const noSleep = async (): Promise<void> => undefined;

	function adapterFor(
		dir: string,
		run: OmpAdapterRunner,
		opts: { timeoutMs?: number; onAttempt?: (attempt: PoolAdapterAttempt) => void } = {},
	) {
		const adapter = createOmpAdapter({ skillsDir: dir, run, sleep: noSleep });
		return createAdapterPoolRun({ adapter, timeoutMs: opts.timeoutMs, onAttempt: opts.onAttempt });
	}

	test("pool tasks execute through the adapter with a kickoff-first prompt", async () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 1, stages: ["execute"], skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const seen: Array<{ skillPath: string; prompt: string }> = [];
			const run: OmpAdapterRunner = async (input) => {
				seen.push(input);
				return "tdd worker contract verified";
			};
			const results = await drainPoolAsync(
				result.pool,
				[{ id: "probe", stage: "execute" }],
				adapterFor(dir, run),
			);
			expect(results).toMatchObject([{ taskId: "probe", status: "running", attempts: 1 }]);
			expect(seen).toHaveLength(1);
			expect(seen[0]?.skillPath.endsWith("SKILL.md")).toBe(true);
			// Kickoff first-line rule the adapter validates: worker.md before anything else.
			expect(seen[0]?.prompt.split("\n")[0]).toMatch(
				/^Read .*\/worker\.md before anything else\.\s*$/,
			);
			expect(seen[0]?.prompt).toContain("probe");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("no exact stage skill is verification-failed with zero invocations", async () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 1, stages: ["execute"], skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			let calls = 0;
			const run: OmpAdapterRunner = async () => {
				calls += 1;
				return "never";
			};
			const results = await drainPoolAsync(
				result.pool,
				[
					{ id: "runnable", stage: "execute" },
					{ id: "unroutable", stage: "review" },
				],
				adapterFor(dir, run),
			);
			expect(results[0]).toMatchObject({ taskId: "runnable", status: "running", attempts: 1 });
			expect(results[1]).toMatchObject({
				taskId: "unroutable",
				status: "verification-failed",
				workerId: -1,
				attempts: 0,
			});
			expect(calls).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("async drain retries bounded then degrades", async () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 2, stages: ["execute"], skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const calls: number[] = [];
			const results = await drainPoolAsync(
				result.pool,
				[
					{ id: "ok", stage: "execute" },
					{ id: "flaky", stage: "execute" },
					{ id: "dead", stage: "execute" },
				],
				async (_worker, task, attempt) => {
					calls.push(attempt);
					if (task.id === "ok") return true;
					if (task.id === "flaky") return attempt >= 2;
					return false;
				},
			);
			expect(results[0]).toMatchObject({ taskId: "ok", status: "running", attempts: 1 });
			expect(results[1]).toMatchObject({ taskId: "flaky", status: "running", attempts: 2 });
			expect(results[2]).toMatchObject({
				taskId: "dead",
				status: "degraded",
				attempts: MAX_TASK_ATTEMPTS,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("adapter retries transient failures bounded, then the pool degrades", async () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 1, stages: ["execute"], skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			let calls = 0;
			const run: OmpAdapterRunner = async () => {
				calls += 1;
				throw new Error("boom");
			};
			const reasons: Array<string | undefined> = [];
			const results = await drainPoolAsync(
				result.pool,
				[{ id: "dead", stage: "execute" }],
				adapterFor(dir, run, { onAttempt: (attempt) => reasons.push(attempt.reason) }),
			);
			// Pool bound (maxAttempts) × adapter bound (3): bounded on both layers, never infinite.
			expect(calls).toBe(MAX_TASK_ATTEMPTS * 3);
			expect(results).toMatchObject([
				{ taskId: "dead", status: "degraded", attempts: MAX_TASK_ATTEMPTS },
			]);
			expect(reasons).toHaveLength(MAX_TASK_ATTEMPTS);
			for (const reason of reasons) expect(reason).toContain("boom");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("adapter timeout fails the attempt with a timeout reason", async () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 1, stages: ["execute"], skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			// biome-ignore lint/suspicious/noEmptyBlockStatements: intentionally never settles so the adapter timeout wins the race.
			const run: OmpAdapterRunner = () => new Promise<string>(() => {});
			const reasons: Array<string | undefined> = [];
			const results = await drainPoolAsync(
				result.pool,
				[{ id: "slow", stage: "execute" }],
				adapterFor(dir, run, {
					timeoutMs: 20,
					onAttempt: (attempt) => reasons.push(attempt.reason),
				}),
			);
			expect(results).toMatchObject([
				{ taskId: "slow", status: "degraded", attempts: MAX_TASK_ATTEMPTS },
			]);
			expect(reasons).toHaveLength(MAX_TASK_ATTEMPTS);
			for (const reason of reasons) expect(reason).toMatch(/timeout after \d+ ms/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("adapter failure text is redacted and capped", async () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 1, stages: ["execute"], skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const secret = `Bearer abcdefghijklmnop12345${"x".repeat(500)}`;
			const run: OmpAdapterRunner = async () => {
				throw new Error(`upstream failure: ${secret}`);
			};
			const reasons: Array<string | undefined> = [];
			const results = await drainPoolAsync(
				result.pool,
				[{ id: "leaky", stage: "execute" }],
				adapterFor(dir, run, { onAttempt: (attempt) => reasons.push(attempt.reason) }),
			);
			expect(results).toMatchObject([{ taskId: "leaky", status: "degraded" }]);
			expect(reasons).toHaveLength(MAX_TASK_ATTEMPTS);
			for (const reason of reasons) {
				expect(reason).toBeDefined();
				expect(reason).not.toContain("abcdefghijklmnop");
				expect(reason).toContain("[redacted]");
				expect(reason!.length).toBeLessThanOrEqual(300);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("default prompt carries the kickoff first line and task identity", () => {
		const dir = skillTree("tdd");
		try {
			const result = createPool({ size: 1, stages: ["execute"], skillsDir: dir });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const prompt = buildPoolTaskPrompt(
				result.pool.workers[0]!,
				{ id: "t1", stage: "execute" },
				2,
			);
			mkdirSync(join(dir, "poteto-mode"), { recursive: true });
			writeFileSync(join(dir, "poteto-mode", "worker.md"), "# worker\n");
			expect(prompt.split("\n")[0]).toBe(
				`Read ${join(dir, "poteto-mode", "worker.md")} before anything else.`,
			);
			expect(existsSync(join(dir, "poteto-mode", "worker.md"))).toBe(true);
			expect(prompt).toContain("t1");
			expect(prompt).toContain("execute");
			expect(prompt).toContain("tdd");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("vendored skills under a path with spaces", () => {
	test("resolves the tree from the module's own directory", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "swarm pool é ")));
		try {
			const moduleDir = join(root, "src", "swarm");
			const skills = join(root, "adapters", "pstack", "skills");
			mkdirSync(moduleDir, { recursive: true });
			mkdirSync(skills, { recursive: true });
			copyFileSync(join(import.meta.dir, "pool.ts"), join(moduleDir, "pool.ts"));
			const copy: typeof import("./pool.ts") = await import(join(moduleDir, "pool.ts"));
			expect(copy.resolveVendoredSkillsDir()).toBe(skills);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
