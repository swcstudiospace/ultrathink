// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakePlane, fakeClient } from "../mcp/plane/test-fake.ts";
import { phaseExternalId, reconcilePlane } from "./plane.ts";
import {
	countSeed,
	expectedRecordsForSeed,
	loadPlaneSeed,
	runSeed,
	seedToMilestonePlan,
	type PlaneSeed,
} from "./plane-seed.ts";

function loadSeedFile(name: string): PlaneSeed {
	const raw = JSON.parse(
		readFileSync(join(import.meta.dir, "plane-seeds", name), "utf8"),
	) as unknown;
	return loadPlaneSeed(raw);
}

const SEEDS = [
	{
		file: "v1.15.json",
		milestone: "v1.15",
		identifier: "UL115",
		phases: 9,
		tasks: 39,
		excluded: 1,
	},
	{ file: "v1.30.json", milestone: "v1.30", identifier: "UL130", phases: 1, tasks: 3, excluded: 0 },
	{
		file: "v1.42.json",
		milestone: "v1.42",
		identifier: "UL142",
		phases: 13,
		tasks: 21,
		excluded: 1,
	},
] as const;

describe("the seed loader (validation before any Plane call)", () => {
	test("the three shipped seeds load and validate", () => {
		for (const spec of SEEDS) {
			const seed = loadSeedFile(spec.file);
			expect(seed.milestone).toBe(spec.milestone);
			expect(seed.codebase).toBe("claude-ultrathink");
		}
	});

	test("an unknown forensic class is refused", () => {
		const seed = loadSeedFile("v1.30.json") as unknown as Record<string, unknown>;
		(seed.phases as Record<string, unknown>[])[0]!.forensicClass = "shipped-ish";
		expect(() => loadPlaneSeed(seed)).toThrow(/unknown forensic class/);
	});

	test("a landed-baseline phase in the seeded set is refused — it belongs in excluded", () => {
		const seed = loadSeedFile("v1.30.json") as unknown as Record<string, unknown>;
		(seed.phases as Record<string, unknown>[])[0]!.forensicClass = "landed-baseline";
		expect(() => loadPlaneSeed(seed)).toThrow(/landed-baseline/);
	});

	test("an unmapped status is refused, never defaulted (§3.4)", () => {
		const seed = loadSeedFile("v1.30.json") as unknown as Record<string, unknown>;
		(seed.phases as Record<string, unknown>[])[0]!.status = "kinda done";
		expect(() => loadPlaneSeed(seed)).toThrow(/unmapped status/);
	});

	test("duplicate phase ids and a phase both seeded and excluded are refused", () => {
		const dup = loadSeedFile("v1.42.json") as unknown as Record<string, unknown>;
		(dup.phases as Record<string, unknown>[]).push({
			...(dup.phases as Record<string, unknown>[])[0],
		});
		expect(() => loadPlaneSeed(dup)).toThrow(/duplicate phase id/);
		const both = loadSeedFile("v1.42.json") as unknown as Record<string, unknown>;
		(both.excluded as Record<string, unknown>[])[0]!.id = "188";
		expect(() => loadPlaneSeed(both)).toThrow(/both seeded and excluded/);
	});
});

describe("seed counts (honest, excluded counted apart)", () => {
	test("per-milestone counts match the artefacts", () => {
		for (const spec of SEEDS) {
			const counts = countSeed(loadSeedFile(spec.file));
			expect(counts.phases).toBe(spec.phases);
			expect(counts.tasks).toBe(spec.tasks);
			expect(counts.excluded).toBe(spec.excluded);
		}
	});

	test("the class tallies carry the forensic distinctions", () => {
		const v115 = countSeed(loadSeedFile("v1.15.json"));
		expect(v115.phasesByClass).toEqual({ "human-verification": 9 });
		expect(v115.tasksByClass["human-verification"]).toBe(36);
		expect(v115.tasksByClass["owner-decision"]).toBe(3);
		// Eight phases depend on the excluded phase 67: those links defer (§3.5).
		expect(v115.deferredLinks).toHaveLength(8);
		expect(v115.deferredLinks.every((link) => link.dependsOn === "67")).toBe(true);

		const v142 = countSeed(loadSeedFile("v1.42.json"));
		expect(v142.phasesByClass).toEqual({
			"evidence-write-back": 3,
			"partial-code-present": 4,
			"no-decision-record": 1,
			"planned-not-programmed": 5,
		});
		expect(v142.deferredLinks).toHaveLength(0);

		const v130 = countSeed(loadSeedFile("v1.30.json"));
		expect(v130.phasesByClass).toEqual({ "partial-applied": 1 });
	});

	test("ZT-03 is carried as an owner-decision task, not as work", () => {
		const seed = loadSeedFile("v1.15.json");
		const phase69 = seed.phases.find((phase) => phase.id === "69");
		const zt03 = phase69?.tasks.find((task) => task.id === "ZT-03");
		expect(zt03?.forensicClass).toBe("owner-decision");
		expect(zt03?.title).toContain("documented gap");
	});

	test("seedToMilestonePlan is the adapter's shape verbatim", () => {
		const plan = seedToMilestonePlan(loadSeedFile("v1.30.json"));
		expect(plan.codebase).toBe("claude-ultrathink");
		expect(plan.id).toBe("v1.30");
		expect(plan.phases).toHaveLength(1);
		expect(plan.phases[0]?.tasks).toHaveLength(3);
	});
});

describe("the dry-run seed proof (in-memory fake, full call log)", () => {
	test("each milestone seeds complete with read-back-verified refs", async () => {
		for (const spec of SEEDS) {
			const fake = new FakePlane();
			const { client } = fakeClient(fake);
			const run = await runSeed(client, loadSeedFile(spec.file));
			expect(run.projectIdentifier).toBe(spec.identifier);
			expect(run.outcome.status).toBe("complete");
			expect(run.outcome.plane.errors).toEqual([]);
			expect(run.outcome.plane.project?.identifier).toBe(spec.identifier);
			expect(Object.keys(run.outcome.plane.nodes)).toHaveLength(spec.phases);
			expect(Object.keys(run.outcome.plane.steps)).toHaveLength(spec.tasks);
			expect(fake.projects).toHaveLength(1);
			expect(fake.items).toHaveLength(spec.phases + spec.tasks);
		}
	});

	test("pendingLinks deferral is exercised: v1.15's links onto excluded phase 67 defer with zero dependency POSTs for them", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const run = await runSeed(client, loadSeedFile("v1.15.json"));
		const pending = run.outcome.plane.pendingLinks ?? [];
		expect(pending).toHaveLength(8);
		expect(pending.every((link) => link.dependsOnNodeId === "67")).toBe(true);
		// The one link between two seeded phases (76 -> 75) is posted, exactly once.
		expect(fake.postCalls("/dependencies/")).toHaveLength(1);
	});

	test("v1.42's landing-order links post per pair (189->188, 190->189, 191->190)", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const run = await runSeed(client, loadSeedFile("v1.42.json"));
		expect(run.outcome.plane.pendingLinks ?? []).toHaveLength(0);
		expect(fake.postCalls("/dependencies/")).toHaveLength(3);
	});

	test("a re-run creates no duplicates (idempotent by external pair)", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const seed = loadSeedFile("v1.42.json");
		const first = await runSeed(client, seed);
		const itemsAfterFirst = fake.items.length;
		const projectsAfterFirst = fake.projects.length;
		const second = await runSeed(client, seed);
		expect(second.outcome.status).toBe("complete");
		expect(fake.items).toHaveLength(itemsAfterFirst);
		expect(fake.projects).toHaveLength(projectsAfterFirst);
		expect(Object.keys(second.outcome.plane.nodes)).toHaveLength(
			Object.keys(first.outcome.plane.nodes).length,
		);
		// No second dependency POSTs: existing links are read, not re-posted.
		expect(fake.postCalls("/dependencies/")).toHaveLength(3);
	});

	test("excluded landed-baseline phases never reach Plane", async () => {
		const fake115 = new FakePlane();
		await runSeed(fakeClient(fake115).client, loadSeedFile("v1.15.json"));
		expect(
			fake115.items.some(
				(item) => item.external_id === phaseExternalId("claude-ultrathink", "v1.15", "67"),
			),
		).toBe(false);
		const fake142 = new FakePlane();
		await runSeed(fakeClient(fake142).client, loadSeedFile("v1.42.json"));
		expect(
			fake142.items.some(
				(item) => item.external_id === phaseExternalId("claude-ultrathink", "v1.42", "187"),
			),
		).toBe(false);
	});

	test("phase 195 seeds as Held in the started group with the hitl label — undecided, not planned", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		await runSeed(client, loadSeedFile("v1.42.json"));
		const item = fake.items.find(
			(candidate) => candidate.external_id === phaseExternalId("claude-ultrathink", "v1.42", "195"),
		);
		expect(item).toBeDefined();
		const states = fake.states.get(item!.projectId) ?? [];
		const state = states.find((candidate) => candidate.id === item!.state_id);
		expect(state?.name).toBe("Held");
		expect(state?.group).toBe("started");
		const labels = fake.labels.get(item!.projectId) ?? [];
		const hitl = labels.find((label) => label.name === "hitl");
		expect(hitl).toBeDefined();
		expect(item!.label_ids).toContain(hitl!.id);
	});

	test("v1.15 phases seed Held with the hitl label (human verification, owner-held open)", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		await runSeed(client, loadSeedFile("v1.15.json"));
		const phase68 = fake.items.find(
			(candidate) => candidate.external_id === phaseExternalId("claude-ultrathink", "v1.15", "68"),
		);
		const states = fake.states.get(phase68!.projectId) ?? [];
		const state = states.find((candidate) => candidate.id === phase68!.state_id);
		expect(state?.name).toBe("Held");
		const labels = fake.labels.get(phase68!.projectId) ?? [];
		const hitl = labels.find((label) => label.name === "hitl");
		expect(phase68!.label_ids).toContain(hitl!.id);
	});

	test("after a seed run the reconciler sees no drift against the seed's expected records", async () => {
		for (const spec of SEEDS) {
			const fake = new FakePlane();
			const { client } = fakeClient(fake);
			const seed = loadSeedFile(spec.file);
			const run = await runSeed(client, seed);
			const projectId = run.outcome.plane.project?.id;
			expect(projectId).toBeDefined();
			const { drift } = await reconcilePlane(
				client,
				projectId as string,
				expectedRecordsForSeed(seed),
			);
			expect(drift).toEqual([]);
		}
	});
});
