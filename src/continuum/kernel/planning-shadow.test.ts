// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProgressEvent } from "../../host/progress.ts";
import { type ActorSnapshot, planningShadow } from "./planning-shadow.ts";

const ENV = { ULTRATHINK_STATECHART: "shadow" };

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ut-statechart-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const files = (): string[] => readdirSync(join(dir, "statechart"));
const lines = (suffix: string): Record<string, unknown>[] =>
	files()
		.filter((name) => name.endsWith(suffix))
		.flatMap((name) =>
			readFileSync(join(dir, "statechart", name), "utf8")
				.trim()
				.split("\n"),
		)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
function snapshot(): ActorSnapshot {
	const name = files().find((file) => file.endsWith(".json")) ?? "";
	return JSON.parse(readFileSync(join(dir, "statechart", name), "utf8")) as ActorSnapshot;
}
const value = (): unknown => (snapshot().snapshot.snapshot as unknown as { value: unknown }).value;
const context = (): Record<string, unknown> =>
	(snapshot().snapshot.snapshot as unknown as { context: Record<string, unknown> }).context;

const node = (id: string, phase: "start" | "done"): ProgressEvent => ({
	type: "node",
	at: 0,
	phase,
	id,
	title: id,
	kind: "work",
	index: 0,
	total: 2,
});
const graph: ProgressEvent = {
	type: "graph",
	at: 0,
	total: 2,
	nodes: [
		{ id: "a", title: "a", kind: "work" },
		{ id: "b", title: "b", kind: "work", dependsOn: ["a"] },
	],
};
const ended = (outcome: "planned" | "failed"): ProgressEvent => ({ type: "end", at: 0, outcome });

/** A fresh observer per report, as separate processes would be. */
const observer = (now?: () => number) => {
	const shadow = planningShadow({
		env: ENV,
		stateDir: dir,
		actorId: "s1:1",
		...(now ? { now } : {}),
	});
	if (!shadow) throw new Error("the shadow is off");
	return shadow;
};

describe("planning statechart shadow", () => {
	test("is absent unless the flag says shadow", () => {
		for (const env of [{}, { ULTRATHINK_STATECHART: "on" }])
			expect(planningShadow({ env, stateDir: dir, actorId: "s1:1" })).toBeUndefined();
	});

	test("restores between reports and appends one transition per applied event", () => {
		for (const event of [
			graph,
			node("a", "start"),
			node("a", "done"),
			node("b", "start"),
			node("b", "done"),
			ended("planned"),
		])
			observer().progress(event);
		observer().claim("CLAIM");
		observer().claim("CLAIM_DONE");

		expect(value()).toEqual({ lifecycle: "ready", claim: "done", bar: "idle" });
		const transitions = lines(".transitions.jsonl");
		expect(transitions.map((entry) => entry.seq)).toEqual(transitions.map((_, i) => i + 1));
		expect(transitions.at(-1)).toMatchObject({
			actor_id: "s1:1",
			event: "CLAIM_DONE",
			from: { claim: "claimed" },
			to: { claim: "done" },
		});
		expect(files()).not.toContain("divergences.jsonl");
	});

	test("a failed plan stops the started node and orphans the one that never ran", () => {
		observer().progress(graph);
		observer().progress(node("a", "start"));
		observer().progress(ended("failed"));
		expect(context()).toMatchObject({ stopped: ["a"], orphaned: ["b"] });
		expect(value()).toMatchObject({ lifecycle: "failed" });
	});

	test("a step the chart cannot take is recorded and the chart stays put", () => {
		observer().bar("BAR_BEGIN");
		observer().bar("BAR_DELIVERED");
		observer().bar("BAR_SKIPPED");
		expect(value()).toMatchObject({ bar: "delivered" });
		expect(lines("divergences.jsonl")).toEqual([
			expect.objectContaining({ actor_id: "s1:1", event: "BAR_SKIPPED" }),
		]);
	});

	test("a gate that failed a plan the chart finished is a divergence", () => {
		observer().settled(true, "failed_or_cancelled");
		expect(value()).toMatchObject({ lifecycle: "ready" });
		expect(lines("divergences.jsonl")).toEqual([
			expect.objectContaining({ event: "SETTLED", authority: "failed_or_cancelled" }),
		]);
	});

	test("a needs-model reply resumes the stage it left, and 30 idle minutes fail the session", () => {
		let now = 1_000;
		const at = () => now;
		observer(at).client("needs-model");
		expect(value()).toMatchObject({ lifecycle: { planning: { stage: { uplift: "needsModel" } } } });
		observer(at).client("answered");
		expect(value()).toMatchObject({ lifecycle: { planning: { stage: { uplift: "running" } } } });
		now += 30 * 60_000;
		observer(at).bar("BAR_BEGIN");
		expect(value()).toMatchObject({ lifecycle: "failed" });
	});

	test("a corrupt snapshot or an unwritable state directory never reaches the caller", () => {
		observer().bar("BAR_BEGIN");
		const name = files().find((file) => file.endsWith(".json")) ?? "";
		writeFileSync(join(dir, "statechart", name), '{"snapshot":{}}');
		observer().bar("BAR_BEGIN");
		expect(lines("divergences.jsonl")).toEqual([expect.objectContaining({ event: "RESTORE" })]);

		const file = join(dir, "not-a-directory");
		writeFileSync(file, "");
		const blocked = planningShadow({ env: ENV, stateDir: file, actorId: "s2" });
		expect(() => blocked?.progress(ended("planned"))).not.toThrow();
	});
});
