// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The W5 seeding driver (design: wave2-design.md §3; runbook:
 * wave5-live-seed-runbook.md in the programme folder).
 *
 * Default mode is the DRY RUN: the three milestone seeds run over Flow B
 * against the in-memory Plane fake, and the full proof is printed — per-milestone
 * outcome, verified-ref counts, pendingLinks, the fake's call-log summary, and a
 * re-run pass proving idempotency. Nothing leaves the process.
 *
 * `--live` resolves a real client via `resolvePlaneClient` (env
 * PLANE_WORKSPACE_SLUG + the stored/env key) and runs the same seeds against the
 * owner's workspace. It refuses — with the resolver's named reason and a non-zero
 * exit — when the slug or key is not configured. The live leg is run ONLY via the
 * W5 runbook, after the U1 settling probes; this file was never executed with
 * `--live` during the W5 build (no workspace slug exists yet).
 *
 * Usage: bun run src/track/plane-seed-dry-run.ts [--live] [--seed v1.42]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePlaneClient } from "../mcp/plane/client.ts";
import { FakePlane, fakeClient } from "../mcp/plane/test-fake.ts";
import { loadPlaneSeed, runSeed, type PlaneSeed } from "./plane-seed.ts";

const SEED_FILES = ["v1.15.json", "v1.30.json", "v1.42.json"] as const;

function loadSeeds(only?: string): PlaneSeed[] {
	return SEED_FILES.filter((file) => only === undefined || file === `${only}.json`).map((file) =>
		loadPlaneSeed(
			JSON.parse(readFileSync(join(import.meta.dir, "plane-seeds", file), "utf8")) as unknown,
		),
	);
}

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const live = args.includes("--live");
	const seedFlag = args.indexOf("--seed");
	const only = seedFlag >= 0 ? args[seedFlag + 1] : undefined;
	const seeds = loadSeeds(only);
	if (seeds.length === 0) {
		console.error(`plane-seed: no seed matches ${JSON.stringify(only)}`);
		return 2;
	}

	if (live) {
		const resolution = resolvePlaneClient({});
		if (!resolution.ok) {
			console.error(`plane-seed --live refused: ${resolution.reason}`);
			console.error(
				"plane-seed: the live leg runs only via wave5-live-seed-runbook.md, after the U1 probes.",
			);
			return 2;
		}
		for (const seed of seeds) {
			const run = await runSeed(resolution.client, seed);
			console.log(
				`LIVE ${seed.milestone} (${run.projectIdentifier}): status=${run.outcome.status} ` +
					`phases=${Object.keys(run.outcome.plane.nodes).length}/${run.counts.phases} ` +
					`tasks=${Object.keys(run.outcome.plane.steps).length}/${run.counts.tasks} ` +
					`pendingLinks=${(run.outcome.plane.pendingLinks ?? []).length} ` +
					`errors=${run.outcome.plane.errors.length}`,
			);
			for (const error of run.outcome.plane.errors) console.log(`  error: ${error}`);
		}
		return 0;
	}

	const fake = new FakePlane();
	const { client } = fakeClient(fake);
	for (const seed of seeds) {
		const run = await runSeed(client, seed);
		console.log(
			`DRY-RUN ${seed.milestone} (${run.projectIdentifier}, ${run.projectExternalId}): status=${run.outcome.status} ` +
				`phases=${Object.keys(run.outcome.plane.nodes).length}/${run.counts.phases} ` +
				`tasks=${Object.keys(run.outcome.plane.steps).length}/${run.counts.tasks} ` +
				`excluded=${run.counts.excluded} pendingLinks=${(run.outcome.plane.pendingLinks ?? []).length} ` +
				`errors=${run.outcome.plane.errors.length}`,
		);
		for (const link of run.outcome.plane.pendingLinks ?? []) {
			console.log(
				`  pendingLink: ${link.nodeId} blocked_by ${link.dependsOnNodeId} — ${link.reason}`,
			);
		}
	}
	const itemsBefore = fake.items.length;
	const projectsBefore = fake.projects.length;
	for (const seed of seeds) await runSeed(client, seed);
	console.log(
		`DRY-RUN re-run: projects ${projectsBefore} -> ${fake.projects.length}, ` +
			`items ${itemsBefore} -> ${fake.items.length} (idempotent iff unchanged)`,
	);
	const posts = fake.calls.filter((call) => call.method === "POST").length;
	console.log(
		`DRY-RUN call log: ${fake.calls.length} calls total, ${posts} POST, ` +
			`${fake.calls.length - posts} GET/other; projects=${fake.projects.length}, items=${fake.items.length}`,
	);
	return fake.items.length === itemsBefore && fake.projects.length === projectsBefore ? 0 : 1;
}

const code = await main();
process.exit(code);
