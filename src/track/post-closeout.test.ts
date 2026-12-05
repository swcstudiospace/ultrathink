// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { DriftEventLog } from "./event-mirror.ts";
import {
	freshStore,
	resumePostCloseout,
	runPostCloseout,
	sealDriftDetected,
	type PostCloseoutStore,
} from "./post-closeout.ts";
import { SnapshotBus } from "../workflow/snapshot-bus.ts";
import { ProtectedPaths } from "../workflow/protected-paths.ts";

const NOW = "2026-12-04T00:00:00.000Z";

function testDeps() {
	const bus = new SnapshotBus({ now: () => NOW, gate: new ProtectedPaths({ now: () => NOW }) });
	const mirror = new DriftEventLog();
	const published: string[] = [];
	return {
		bus,
		mirror,
		published,
		deps: {
			mirror,
			publishSnapshot: (graphId: string, payload: string) => {
				published.push(graphId);
				return bus.publishSnapshot(graphId, payload, { writer: "test" });
			},
		},
	};
}

const TRACKING_DRIFT = {
	entries: [
		{ graphId: "g1", drift: "state-mismatch" as const, detail: "issue done, card open" },
		{ graphId: "g2", drift: "issue-without-card" as const, detail: "no card" },
	],
};

describe("runPostCloseout", () => {
	test("seals through all stages and emits exactly one snapshot and one mirror batch", async () => {
		const { deps } = testDeps();
		const { store } = await runPostCloseout(
			freshStore(),
			{ closeoutId: "c1", tracking: TRACKING_DRIFT, state: [] },
			deps,
		);
		expect(store.journal.map((e) => ("step" in e ? e.step : e.kind))).toEqual([
			"freeze",
			"observe",
			"validate",
			"publish",
			"seal",
		]);
		expect(store.journal).toHaveLength(5);
	});

	test("clean report seals with no mirror events", async () => {
		const { bus, mirror, deps } = testDeps();
		const { outcome } = await runPostCloseout(
			freshStore(),
			{ closeoutId: "clean", tracking: { entries: [] }, state: [] },
			deps,
		);
		expect(outcome.record.status).toBe("SEALED");
		expect(outcome.mirroredNow).toBe(false);
		expect(mirror.events).toHaveLength(0);
		expect(bus.history("closeout:clean")).toHaveLength(1);
	});

	test("pre-publication failure is externally invisible", async () => {
		const { bus, mirror, deps } = testDeps();
		await expect(
			runPostCloseout(
				freshStore(),
				{ closeoutId: "c-fail", tracking: TRACKING_DRIFT, state: [] },
				deps,
				undefined,
				{ failAt: "validate" },
			),
		).rejects.toThrow("simulated interruption after validate");
		expect(bus.history("closeout:c-fail")).toHaveLength(0);
		expect(mirror.events).toHaveLength(0);
	});

	test("resume from PUBLISHED_UNSEALED seals without a second snapshot or mirror emission", async () => {
		const { bus, mirror, deps } = testDeps();
		let halted: PostCloseoutStore | undefined;
		await expect(
			runPostCloseout(
				freshStore(),
				{ closeoutId: "c-resume", tracking: TRACKING_DRIFT, state: [] },
				deps,
				undefined,
				{
					failAt: "publish",
					capture: (store) => {
						halted = store;
					},
				},
			),
		).rejects.toThrow("simulated interruption after publish");
		expect(halted).toBeDefined();
		expect(halted?.closeouts.get("c-resume")?.status).toBe("PUBLISHED_UNSEALED");
		expect(bus.history("closeout:c-resume")).toHaveLength(1);
		expect(mirror.events).toHaveLength(2);
		// Resume: seal only, publish skipped.
		const resumed = await resumePostCloseout(halted ?? freshStore(), "c-resume", deps);
		expect(resumed.outcome.record.status).toBe("SEALED");
		expect(resumed.outcome.publishedNow).toBe(false);
		expect(resumed.outcome.mirroredNow).toBe(false);
		expect(bus.history("closeout:c-resume")).toHaveLength(1);
		expect(mirror.events).toHaveLength(2);
		expect(resumed.store.journal).toHaveLength(5);
	});

	test("resume from a pre-publication interruption publishes once and seals", async () => {
		const { bus, mirror, deps } = testDeps();
		let halted: PostCloseoutStore | undefined;
		await expect(
			runPostCloseout(
				freshStore(),
				{ closeoutId: "c-early", tracking: TRACKING_DRIFT, state: [] },
				deps,
				undefined,
				{
					failAt: "freeze",
					capture: (store) => {
						halted = store;
					},
				},
			),
		).rejects.toThrow("simulated interruption after freeze");
		expect(bus.history("closeout:c-early")).toHaveLength(0);
		expect(mirror.events).toHaveLength(0);
		const resumed = await resumePostCloseout(halted ?? freshStore(), "c-early", deps);
		expect(resumed.outcome.record.status).toBe("SEALED");
		expect(bus.history("closeout:c-early")).toHaveLength(1);
		expect(mirror.events).toHaveLength(2);
	});

	test("idempotent re-run on a sealed closeout emits nothing", async () => {
		const { bus, mirror, deps } = testDeps();
		const first = await runPostCloseout(
			freshStore(),
			{ closeoutId: "c1", tracking: TRACKING_DRIFT, state: [] },
			deps,
		);
		const second = await runPostCloseout(
			first.store,
			{ closeoutId: "c1", tracking: TRACKING_DRIFT, state: [] },
			deps,
		);
		expect(second.outcome.record.status).toBe("SEALED");
		expect(second.outcome.publishedNow).toBe(false);
		expect(second.outcome.mirroredNow).toBe(false);
		expect(bus.history("closeout:c1")).toHaveLength(1);
		expect(mirror.events).toHaveLength(2);
		expect(second.store.journal).toHaveLength(5);
	});

	test("second sealed closeout supersedes the first", async () => {
		const { deps } = testDeps();
		const first = await runPostCloseout(
			freshStore(),
			{ closeoutId: "c1", tracking: TRACKING_DRIFT, state: [] },
			deps,
		);
		const second = await runPostCloseout(
			first.store,
			{ closeoutId: "c2", tracking: { entries: [] }, state: [] },
			deps,
		);
		expect(second.outcome.record.supersedes).toBe("c1");
		expect(second.store.sealChain).toEqual(["c1", "c2"]);
		expect(first.outcome.record.supersedes).toBeUndefined();
	});

	test("post-publication drift invalidates the seal", async () => {
		const { bus, mirror, deps } = testDeps();
		const first = await runPostCloseout(
			freshStore(),
			{ closeoutId: "c-drift", tracking: TRACKING_DRIFT, state: [] },
			deps,
			{ tracking: { entries: [] }, state: [] },
		);
		expect(first.outcome.record.status).toBe("INVALIDATED");
		// Publish still happened; invalidation blocks sealing, not the already-visible publish.
		expect(bus.history("closeout:c-drift")).toHaveLength(1);
		expect(mirror.events).toHaveLength(2);
		// Invalidated is terminal: re-run replays nothing and does not seal.
		const again = await runPostCloseout(
			first.store,
			{ closeoutId: "c-drift", tracking: TRACKING_DRIFT, state: [] },
			deps,
		);
		expect(again.outcome.record.status).toBe("INVALIDATED");
		expect(again.outcome.publishedNow).toBe(false);
		expect(bus.history("closeout:c-drift")).toHaveLength(1);
		expect(mirror.events).toHaveLength(2);
	});

	test("sealDriftDetected compares frozen vs live", async () => {
		const { deps } = testDeps();
		const { outcome } = await runPostCloseout(
			freshStore(),
			{ closeoutId: "c1", tracking: TRACKING_DRIFT, state: [] },
			deps,
		);
		expect(sealDriftDetected(outcome.record.report, { tracking: TRACKING_DRIFT, state: [] })).toBe(
			false,
		);
		expect(sealDriftDetected(outcome.record.report, { tracking: { entries: [] }, state: [] })).toBe(
			true,
		);
	});
});

describe("resumePostCloseout", () => {
	test("resume on an unknown closeout refuses", async () => {
		const { deps } = testDeps();
		await expect(resumePostCloseout(freshStore(), "missing", deps)).rejects.toThrow(
			"no journaled closeout to resume",
		);
	});
});
