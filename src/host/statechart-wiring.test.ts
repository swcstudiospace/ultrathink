// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup } from "./omp-test.helpers.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ut-statechart-omp-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("Omp statechart shadow", () => {
	test("an inline delivery drives the lifecycle, the plan claim and the bar", async () => {
		const host = setup(
			async (_request, _signal, onEvent) => {
				onEvent?.({ type: "end", at: 0, outcome: "planned" });
				return "the plan";
			},
			1_000,
			{
				stateDir: dir,
				gate: { enabled: false },
				env: { read: () => ({ ULTRATHINK_STATECHART: "shadow" }) },
			},
		);
		await host.run();
		await Bun.sleep(0);

		const root = join(dir, "statechart");
		const actor = readdirSync(root).find(
			(name) => name.endsWith(".json") && !name.startsWith("divergences"),
		);
		const stored = JSON.parse(readFileSync(join(root, actor ?? ""), "utf8"));
		expect(stored.snapshot.snapshot.value).toEqual({
			lifecycle: "ready",
			claim: "done",
			bar: "delivered",
		});
		expect(readdirSync(root)).not.toContain("divergences.jsonl");
	});
});
