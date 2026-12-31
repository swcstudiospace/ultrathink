// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The ledger writer for continuum transitions (ULTRATHINK-163): one
 * append-only fact per transition through the #703 Dataplane
 * interface, against a fake Dataplane, no live plane in tests.
 */
import { describe, expect, test } from "bun:test";
import type { ContinuumTransitionRecord } from "../continuum/actor-system.ts";
import type { Dataplane, Fact } from "./dataplane.ts";
import { createDataplaneTransitionSink, recordContinuumTransition } from "./dataplane-continuum.ts";

const RECORD: ContinuumTransitionRecord = {
	eventId: "round-5",
	machine: "review-continuum",
	machineVersion: "1.0.0",
	instanceId: "swcstudiospace/ultrathink:704",
	from: "reviewing",
	to: "escalated",
	eventType: "ROUND_COMPLETED",
	at: "2026-12-29T00:00:00.000Z",
	contextRefs: { repo: "swcstudiospace/ultrathink", pr: 704, headSha: "a".repeat(40) },
};

function fakeDataplane(reportResult = true) {
	const facts: Fact[] = [];
	const dataplane = {
		surface: "test",
		async report(fact: Fact) {
			facts.push(fact);
			return reportResult;
		},
	} as unknown as Dataplane;
	return { dataplane, facts };
}

describe("recordContinuumTransition", () => {
	test("reports the transition fact under the instance's session, head ref included", async () => {
		const { dataplane, facts } = fakeDataplane();
		expect(await recordContinuumTransition(dataplane, RECORD)).toBe(true);
		expect(facts).toHaveLength(1);
		expect(facts[0]).toMatchObject({
			action: "ultrathink.continuum.transition",
			graphId: "swcstudiospace/ultrathink:704",
			payload: {
				machine: "review-continuum",
				machineVersion: "1.0.0",
				from: "reviewing",
				to: "escalated",
				eventType: "ROUND_COMPLETED",
				eventId: "round-5",
				head: "a".repeat(40),
			},
		});
	});

	test("an instance id outside the token shape is sent as its digest", async () => {
		const { dataplane, facts } = fakeDataplane();
		await recordContinuumTransition(dataplane, {
			...RECORD,
			instanceId: "weird id with spaces ###",
		});
		const graphId = facts[0]?.graphId ?? "";
		expect(graphId).toMatch(/^dg-[0-9a-f]{29}$/);
	});

	test("a refused report resolves false, and the sink form swallows it", async () => {
		const { dataplane } = fakeDataplane(false);
		expect(await recordContinuumTransition(dataplane, RECORD)).toBe(false);
		const sink = createDataplaneTransitionSink(dataplane);
		await expect(sink.recordTransition(RECORD)).resolves.toBeUndefined();
	});
});
