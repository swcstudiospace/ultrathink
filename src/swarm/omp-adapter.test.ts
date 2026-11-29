// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ADAPTER_DEFAULT_TIMEOUT_MS,
	ADAPTER_HARD_CEILING_MS,
	createOmpAdapter,
	resolveTimeoutMs,
} from "./omp-adapter.ts";
import type { OmpAdapterCall, OmpAdapterRunner } from "./omp-adapter.ts";

const noSleep = async (): Promise<void> => {
	return undefined;
};
const noJitter = (): number => 0;
const frozenNow = (): number => 0;

function skillTree(): { dir: string; skillDir: string; skillPath: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "swarm-omp-adapter-"));
	const skillDir = join(dir, "tdd");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(join(skillDir, "SKILL.md"), "# tdd\n");
	return {
		dir,
		skillDir,
		skillPath: join(skillDir, "SKILL.md"),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

function kickoffPrompt(skillDir: string, body = "do the thing"): string {
	return `Read ${skillDir}/worker.md before anything else.\nSkill: ${skillDir}/SKILL.md\n\n${body}`;
}

function validCall(skillPath: string, skillDir: string): OmpAdapterCall {
	return { skillPath, prompt: kickoffPrompt(skillDir), timeoutMs: 1000 };
}

function abortError(): Error {
	return Object.assign(new Error("aborted"), { name: "AbortError" });
}

describe("omp sidecar adapter", () => {
	test("success returns the runner text", async () => {
		const tree = skillTree();
		try {
			const adapter = createOmpAdapter({
				skillsDir: tree.dir,
				run: async () => "tdd skill echo",
				sleep: noSleep,
				random: noJitter,
				now: frozenNow,
			});
			const result = await adapter.invoke(
				validCall(tree.skillPath, tree.skillDir),
				new AbortController().signal,
			);
			expect(result).toEqual({ ok: true, text: "tdd skill echo" });
		} finally {
			tree.cleanup();
		}
	});

	test("validate rejects before any native call", async () => {
		const tree = skillTree();
		try {
			let calls = 0;
			const run: OmpAdapterRunner = async () => {
				calls += 1;
				return "never";
			};
			const adapter = createOmpAdapter({ skillsDir: tree.dir, run, sleep: noSleep });
			const signal = new AbortController().signal;
			const good = validCall(tree.skillPath, tree.skillDir);

			const cases: OmpAdapterCall[] = [
				{ ...good, skillPath: "tdd/SKILL.md" },
				{ ...good, skillPath: join(tmpdir(), "elsewhere", "SKILL.md") },
				{ ...good, skillPath: join(tree.dir, "missing", "SKILL.md") },
				{ ...good, prompt: "   " },
				{ ...good, prompt: "no kickoff first line here" },
			];
			for (const call of cases) {
				const result = await adapter.invoke(call, signal);
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.reason.length).toBeGreaterThan(0);
			}
			expect(calls).toBe(0);
		} finally {
			tree.cleanup();
		}
	});

	test("aborted caller signal never invokes", async () => {
		const tree = skillTree();
		try {
			let calls = 0;
			const adapter = createOmpAdapter({
				skillsDir: tree.dir,
				run: async () => {
					calls += 1;
					return "never";
				},
				sleep: noSleep,
			});
			const ctrl = new AbortController();
			ctrl.abort();
			const result = await adapter.invoke(validCall(tree.skillPath, tree.skillDir), ctrl.signal);
			expect(result).toEqual({ ok: false, reason: "aborted" });
			expect(calls).toBe(0);
		} finally {
			tree.cleanup();
		}
	});

	test("timeout aborts the run and reports timeout", async () => {
		const tree = skillTree();
		try {
			let observed: AbortSignal | undefined;
			const adapter = createOmpAdapter({
				skillsDir: tree.dir,
				run: (_input, signal) => {
					observed = signal;
					return new Promise<string>((_resolve, reject) => {
						signal.addEventListener("abort", () => reject(abortError()), { once: true });
					});
				},
				sleep: noSleep,
				random: noJitter,
				now: frozenNow,
			});
			const result = await adapter.invoke(
				{ skillPath: tree.skillPath, prompt: kickoffPrompt(tree.skillDir), timeoutMs: 20 },
				new AbortController().signal,
			);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toContain("timeout");
			expect(observed?.aborted).toBe(true);
		} finally {
			tree.cleanup();
		}
	});

	test("transient failures retry to exhaustion, then report the last reason", async () => {
		const tree = skillTree();
		try {
			let calls = 0;
			const adapter = createOmpAdapter({
				skillsDir: tree.dir,
				run: async () => {
					calls += 1;
					throw new Error("boom");
				},
				sleep: noSleep,
				random: noJitter,
				now: frozenNow,
			});
			const result = await adapter.invoke(
				validCall(tree.skillPath, tree.skillDir),
				new AbortController().signal,
			);
			expect(calls).toBe(3);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toContain("boom");
		} finally {
			tree.cleanup();
		}
	});

	test("non-retryable verdicts fail fast without a second attempt", async () => {
		const tree = skillTree();
		try {
			let calls = 0;
			const adapter = createOmpAdapter({
				skillsDir: tree.dir,
				run: async () => {
					calls += 1;
					throw new Error("unauthorized: invalid api key");
				},
				sleep: noSleep,
				random: noJitter,
				now: frozenNow,
			});
			const result = await adapter.invoke(
				validCall(tree.skillPath, tree.skillDir),
				new AbortController().signal,
			);
			expect(calls).toBe(1);
			expect(result.ok).toBe(false);
		} finally {
			tree.cleanup();
		}
	});

	test("server Retry-After raises the backoff floor", async () => {
		const tree = skillTree();
		try {
			const delays: number[] = [];
			let calls = 0;
			const adapter = createOmpAdapter({
				skillsDir: tree.dir,
				run: async () => {
					calls += 1;
					throw Object.assign(new Error("busy"), { retryAfterMs: 50 });
				},
				sleep: async (ms: number) => {
					delays.push(ms);
				},
				random: noJitter,
				now: frozenNow,
			});
			await adapter.invoke(validCall(tree.skillPath, tree.skillDir), new AbortController().signal);
			expect(calls).toBe(3);
			expect(delays).toHaveLength(2);
			for (const delay of delays) expect(delay).toBeGreaterThanOrEqual(50);
		} finally {
			tree.cleanup();
		}
	});

	test("failure text is redacted and capped at 300 chars", async () => {
		const tree = skillTree();
		try {
			const secret = "sk-ant-abcdefgh12345678";
			const adapter = createOmpAdapter({
				skillsDir: tree.dir,
				run: async () => {
					throw new Error(`provider says no ${secret} ${"x".repeat(1000)}`);
				},
				sleep: noSleep,
				random: noJitter,
				now: frozenNow,
			});
			const result = await adapter.invoke(
				validCall(tree.skillPath, tree.skillDir),
				new AbortController().signal,
			);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.reason.length).toBeLessThanOrEqual(300);
				expect(result.reason).not.toContain(secret);
			}
		} finally {
			tree.cleanup();
		}
	});

	test("unbound adapter fails closed without a runner", async () => {
		const tree = skillTree();
		try {
			const adapter = createOmpAdapter({ skillsDir: tree.dir, sleep: noSleep });
			const result = await adapter.invoke(
				validCall(tree.skillPath, tree.skillDir),
				new AbortController().signal,
			);
			expect(result.ok).toBe(false);
		} finally {
			tree.cleanup();
		}
	});

	test("deadline clamps to the hard ceiling and honors the swarm run cap", () => {
		expect(resolveTimeoutMs(Number.MAX_SAFE_INTEGER)).toBe(ADAPTER_HARD_CEILING_MS);
		expect(resolveTimeoutMs(60_000)).toBe(60_000);
		const prev = process.env.SWARM_AUTONOMOUS_RUN_CAP_S;
		try {
			process.env.SWARM_AUTONOMOUS_RUN_CAP_S = "45";
			expect(resolveTimeoutMs(undefined)).toBe(45_000);
			process.env.SWARM_AUTONOMOUS_RUN_CAP_S = "not-a-number";
			expect(resolveTimeoutMs(undefined)).toBe(ADAPTER_DEFAULT_TIMEOUT_MS);
		} finally {
			if (prev === undefined) delete process.env.SWARM_AUTONOMOUS_RUN_CAP_S;
			else process.env.SWARM_AUTONOMOUS_RUN_CAP_S = prev;
		}
	});
});
