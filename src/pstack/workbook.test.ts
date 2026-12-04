// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchPhasePlaybook } from "./dispatcher.ts";
import {
	compileWorkbook,
	InMemoryWorkbookRegistry,
	validateWorkbook,
	workbookHandle,
	WORKBOOK_SCHEMA_VERSION,
	type CompileWorkbookInput,
	type Workbook,
	type WorkbookRef,
} from "./workbook.ts";

const PLAYBOOK_DIGEST = createHash("sha256").update("feature@1").digest("hex");

function makeInput(overrides: Partial<CompileWorkbookInput> = {}): CompileWorkbookInput {
	return {
		playbook: { name: "feature", version: "1", digest: PLAYBOOK_DIGEST },
		node: { graphId: "graph-1", nodeId: "node-1", phase: "execute", correlationId: "corr-1" },
		steps: [
			{
				id: "step-1",
				instructionRef: "playbook:feature#step-1",
				requiredTools: ["edit"],
				requiredSkills: ["tdd"],
				check: { kind: "command", command: "bun test" },
				evidenceSlot: { artifact: "test-report", digestField: "sha256" },
				exitCriteria: "bun test passes",
			},
		],
		context: {
			graphPosition: { phase: "execute", nodeId: "node-1", wave: 1, index: 0 },
			dependencies: ["node-0"],
			acceptanceCriteria: ["bun test passes"],
		},
		...overrides,
	};
}

/** Test-side canonical JSON (independent of the module's) to pin the digest spec. */
function canonical(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((entry) => canonical(entry)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entry]) => entry !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
}

describe("workbook schema validation", () => {
	test("a compiled workbook validates, also after a JSON round-trip", () => {
		const workbook = compileWorkbook(makeInput());
		expect(workbook.schemaVersion).toBe(WORKBOOK_SCHEMA_VERSION);
		expect(workbook.id).toBe("graph-1/node-1");
		expect(workbook.digest).toMatch(/^[0-9a-f]{64}$/);
		expect(validateWorkbook(workbook).ok).toBe(true);
		expect(validateWorkbook(JSON.parse(JSON.stringify(workbook))).ok).toBe(true);
	});

	test("a step missing its evidence slot fails validation", () => {
		const workbook = compileWorkbook(makeInput());
		const broken = JSON.parse(JSON.stringify(workbook)) as Record<string, unknown>;
		delete (broken.steps as Record<string, unknown>[])[0]!.evidenceSlot;
		const result = validateWorkbook(broken);
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.errors.some((error) => error.includes("evidenceSlot"))).toBe(true);
		expect(() =>
			compileWorkbook(
				makeInput({ steps: [{ ...makeInput().steps[0]!, evidenceSlot: undefined as never }] }),
			),
		).toThrow(/evidenceSlot/);
	});

	test("an unknown required skill fails validation against an allowlist", () => {
		const workbook = compileWorkbook(makeInput());
		const result = validateWorkbook(workbook, { knownSkills: ["architect"], knownTools: ["edit"] });
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.errors.some((error) => error.includes("unknown skill"))).toBe(true);
		expect(validateWorkbook(workbook, { knownSkills: ["tdd"], knownTools: ["edit"] }).ok).toBe(
			true,
		);
		expect(() => compileWorkbook(makeInput())).not.toThrow();
		expect(() => compileWorkbook({ ...makeInput(), knownSkills: ["architect"] })).toThrow(
			/unknown skill/,
		);
	});

	test("a tampered digest fails validation", () => {
		const workbook = compileWorkbook(makeInput());
		const result = validateWorkbook({ ...workbook, digest: "0".repeat(64) });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.errors.some((error) => error.includes("digest"))).toBe(true);
	});
});

describe("compileWorkbook determinism", () => {
	test("same node + same playbook version + same inputs = same digest", () => {
		const first = compileWorkbook(makeInput());
		const reordered: CompileWorkbookInput = {
			context: makeInput().context,
			steps: makeInput().steps,
			node: makeInput().node,
			playbook: makeInput().playbook,
		};
		const second = compileWorkbook(reordered);
		expect(second.digest).toBe(first.digest);
		const changed = compileWorkbook(
			makeInput({
				steps: [{ ...makeInput().steps[0]!, instructionRef: "playbook:feature#other" }],
			}),
		);
		expect(changed.digest).not.toBe(first.digest);
	});

	test("digest is the sha256 hex over the canonical JSON of {playbook, node, steps, context}", () => {
		const input = makeInput();
		const workbook = compileWorkbook(input);
		const expected = createHash("sha256")
			.update(
				canonical({
					playbook: input.playbook,
					node: input.node,
					steps: input.steps,
					context: input.context,
				}),
			)
			.digest("hex");
		expect(workbook.digest).toBe(expected);
		expect(workbookHandle(workbook.digest)).toBe(`wb:${expected}`);
	});
});

describe("workbook supersession + registry", () => {
	test("a changed plan compiles a new workbook; the old one is untouched and the chain shows the predecessor", () => {
		const registry = new InMemoryWorkbookRegistry();
		const before = compileWorkbook(makeInput());
		const handleBefore = registry.put(before).handle;
		expect(handleBefore).toBe(`wb:${before.digest}`);

		const after = compileWorkbook({
			...makeInput({
				steps: [{ ...makeInput().steps[0]!, exitCriteria: "bun test passes twice" }],
			}),
			predecessor: before.digest,
		});
		expect(after.digest).not.toBe(before.digest);
		expect(after.predecessor).toBe(before.digest);
		expect(after.id).toBe(before.id);
		const handleAfter = registry.put(after).handle;
		expect(handleAfter).toBe(`wb:${after.digest}`);

		const old = registry.get(handleBefore);
		expect(old?.digest).toBe(before.digest);
		expect(old?.predecessor).toBeUndefined();
		const current = registry.get(handleAfter);
		expect(current?.predecessor).toBe(before.digest);
		expect(validateWorkbook(current).ok).toBe(true);
		expect(registry.listVersions("feature")).toEqual(["1"]);
	});

	test("registry is append-only: re-put is a no-op and getters return copies", () => {
		const registry = new InMemoryWorkbookRegistry();
		const workbook = compileWorkbook(makeInput());
		expect(registry.put(workbook)).toEqual({ handle: `wb:${workbook.digest}` });
		expect(registry.put(workbook)).toEqual({ handle: `wb:${workbook.digest}` });
		expect(registry.listVersions("feature")).toEqual(["1"]);
		const fetched = registry.get(`wb:${workbook.digest}`) as Workbook;
		fetched.steps[0]!.exitCriteria = "mutated";
		expect(registry.get(`wb:${workbook.digest}`)?.steps[0]?.exitCriteria).not.toBe("mutated");
		expect(registry.get("wb:missing")).toBeUndefined();
	});
});

// Same self-contained fleet fixture shape as dispatcher.test.ts: a completed
// pstack plugin cache resolved from `$homeDir`.
function mkFleetHome(): string {
	const home = mkdtempSync(join(tmpdir(), "fleet-workbook-"));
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
	for (const name of ["how", "architect", "arena", "tdd", "interrogate", "no-comments"]) {
		mkdirSync(join(pluginDir, "skills", name), { recursive: true });
		writeFileSync(join(pluginDir, "skills", name, "SKILL.md"), `# ${name}\n`);
	}
	const potetoDir = join(pluginDir, "skills", "poteto-mode");
	mkdirSync(join(potetoDir, "playbooks"), { recursive: true });
	writeFileSync(join(potetoDir, "SKILL.md"), "# poteto-mode\n");
	writeFileSync(join(potetoDir, "worker.md"), "# worker\n");
	for (const title of ["investigation", "multi-phase-plan", "feature", "shipping"]) {
		writeFileSync(join(potetoDir, "playbooks", `${title}.md`), `# ${title}\n`);
	}
	return home;
}

let fullDir = "";

beforeAll(() => {
	fullDir = mkFleetHome();
});

afterAll(() => {
	if (fullDir) rmSync(fullDir, { recursive: true, force: true });
});

describe("dispatcher integration: the record cites the workbook digest", () => {
	test("after the PLAN gate passes, the record carries workbook handle wb:<digest>, deterministically", () => {
		const input = {
			phaseType: "execute" as const,
			unit: "unit-1",
			planContext: "## PLAN\n- unit-1: ship it",
			enabled: true,
			homeDir: fullDir,
			correlationId: "corr-9",
		};
		const first = dispatchPhasePlaybook(input);
		const second = dispatchPhasePlaybook(input);
		expect(first.state).toBe("ok");
		const citation: WorkbookRef | undefined = first.workbook;
		expect(citation?.digest).toMatch(/^[0-9a-f]{64}$/);
		expect(citation?.handle).toBe(`wb:${citation?.digest}`);
		expect(second.workbook?.digest).toBe(citation?.digest);
		// summaryLine keeps its stable token shape: no workbook token leaks in.
		expect(first.summaryLine).not.toContain("wb:");
		expect(first.summaryLine).toContain("units=1/1");
	});

	test("no workbook is compiled before the PLAN gate passes", () => {
		const record = dispatchPhasePlaybook({
			phaseType: "execute",
			unit: "unit-1",
			planContext: undefined,
			enabled: true,
			homeDir: fullDir,
		});
		expect(record.state).toBe("blocked");
		expect(record.workbook).toBeUndefined();
	});
});
