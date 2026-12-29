// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDataplaneCommand } from "./dataplane-cli.ts";
import { DATAPLANE_ENV, fakeSubstrate } from "./dataplane.test-support.ts";
import { factDigest, splitDigest } from "./dataplane.ts";

const dir = mkdtempSync(join(tmpdir(), "ut-dataplane-cli-"));
const planFile = join(dir, "plan.md");
writeFileSync(planFile, "a plan");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CASES: readonly [string, readonly string[], string, Record<string, unknown>][] = [
	["delegate", ["--to", "omp"], "ultrathink.plan.delegate", { to: "omp" }],
	["amend-ack", ["--amendment", "g1|a"], "ultrathink.plan.amend.ack", { amendment: "g1|a" }],
	[
		"wave-ack",
		["--gate", "g1|2|1", "--instruction", "stop"],
		"ultrathink.wave.ack",
		{ gate: "g1|2|1", instructionDigest: factDigest("stop") },
	],
	["node-failed", ["--node", "n1"], "ultrathink.node.failed", {}],
	[
		"side-effect",
		["--node", "n1", "--effect", "deploy:1", "--irreversible"],
		"ultrathink.node.side_effect",
		{ effectId: "deploy:1", reversible: false },
	],
	[
		"compensation-step",
		["--compensation", "g1|1|1", "--effect", "e"],
		"ultrathink.compensation.step",
		{ effectId: "e", ok: true },
	],
	[
		"stage-usage",
		["--request", "g1|think|0", "--tokens", "10"],
		"ultrathink.stage.usage",
		{ request: "g1|think|0", tokens: 10 },
	],
	[
		"overlap-accept",
		["--overlap", "k", "--first", "g1"],
		"ultrathink.overlap.accept",
		{ overlap: "k", first: "g1" },
	],
	[
		"overlap-accept",
		["--overlap", "k", "--owner", "a.ts=g1", "--owner", "b.ts=g2"],
		"ultrathink.overlap.accept",
		{ split: splitDigest({ "a.ts": "g1", "b.ts": "g2" }) },
	],
	[
		"contest-candidate",
		["--contest", "g1|1", "--engine", "claude", "--plan", planFile],
		"ultrathink.contest.candidate",
		{ engine: "claude", planDigest: factDigest("a plan") },
	],
	[
		"drift-verdict",
		["--drift", "d", "--head", "abc1234", "--interfaces", "unchanged"],
		"ultrathink.drift.verdict",
		{ drift: "d", headCommit: "abc1234", interfacesChanged: false },
	],
	[
		"tracker-closed",
		["--saga", "g1|linear|n1", "--external-id", "L1"],
		"ultrathink.tracker.closed",
		{ saga: "g1|linear|n1", externalId: "L1" },
	],
	[
		"erasure-confirmed",
		["--erasure", "e1", "--surface", "local"],
		"ultrathink.erasure.surface_confirmed",
		{ erasure: "e1", surface: "local" },
	],
	[
		"erasure-unreachable",
		["--erasure", "e1", "--surface", "tracker"],
		"ultrathink.erasure.surface_unreachable",
		{ erasure: "e1", surface: "tracker" },
	],
	[
		"constraint-verdict",
		["--node", "n1", "--constraint", "c", "--held", "no"],
		"ultrathink.constraint.verdict",
		{ constraint: "c", held: false },
	],
];

const run = (
	args: string[],
	server = fakeSubstrate(),
	env: Record<string, string> = DATAPLANE_ENV,
) => runDataplaneCommand(args, { env, fetch: server.fetch, stateDir: dir, cwd: dir, url: "" });

describe("ultrathink dataplane", () => {
	test.each(CASES)("%s reports its fact", async (verb, flags, action, payload) => {
		const server = fakeSubstrate();
		expect((await run([verb, "--graph", "g1", ...flags], server)).code).toBe(0);
		expect(server.reported(action)[0]).toMatchObject({ graph_id: "g1", payload });
	});

	test("erasure-approve starts the erasure as the caller and reports a refusal", async () => {
		const server = fakeSubstrate();
		expect(
			(await run(["erasure-approve", "--graph", "g1", "--erasure", "g1|x"], server)).code,
		).toBe(0);
		expect(server.acts).toEqual([{ feature: "CF-ULTRATHINK-16", action: "start", key: "g1|x" }]);
		const refused = await run(
			["erasure-approve", "--graph", "g1", "--erasure", "g1|x"],
			fakeSubstrate({ "CF-ULTRATHINK-16 start": false }),
		);
		expect(refused).toMatchObject({
			code: 1,
			text: expect.stringContaining("dataplane.forbidden"),
		});
	});

	test("close exits 1 while a binding constraint is open", async () => {
		const server = fakeSubstrate({
			"CF-ULTRATHINK-14 closure": { closable: false, open: [{ key: "k", state: "attached" }] },
		});
		const result = await run(["close", "--graph", "g1", "--node", "n1"], server);
		expect(result.code).toBe(1);
		expect(result.text).toContain("HOLD n1");
	});

	test("a missing flag is a usage error and nothing is sent; off says nothing was sent", async () => {
		const server = fakeSubstrate();
		expect((await run(["delegate", "--graph", "g1"], server)).code).toBe(2);
		const misspelt = ["side-effect", "--graph", "g1", "--node", "n1", "--effect", "e"];
		expect((await run([...misspelt, "--irreversable"], server)).code).toBe(2);
		expect(
			(await run(["delegate", "--graph", "g1", "--to", "omp"], server, { SUBSTRATE_TOKEN: "t" }))
				.code,
		).toBe(1);
		expect(server.events).toEqual([]);
	});
});
