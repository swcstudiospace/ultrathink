// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The JetStream transition sink (ULTRATHINK-163): subject + payload
 * shape, the kill switch, and the fail-closed no-endpoint posture —
 * all through a fake publisher; no test touches the live plane.
 */
import { describe, expect, test } from "bun:test";
import type { ContinuumTransitionRecord } from "./actor-system.ts";
import {
	continuumTransitionPayload,
	continuumTransitionSubject,
	createJetStreamTransitionSink,
	type JetStreamPublish,
} from "./jetstream-sink.ts";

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

const ENDPOINT = { host: "127.0.0.1", port: 4222, secure: false } as const;

function capture() {
	const calls: { subject: string; payload: string }[] = [];
	const publishFn: JetStreamPublish = async (subject, payload) => {
		calls.push({ subject, payload });
		return { stream: "KANBANOS_BRIDGE", seq: 1 };
	};
	return { calls, publishFn };
}

describe("continuumTransitionSubject", () => {
	test("one subject per machine, unsafe chars folded", () => {
		expect(continuumTransitionSubject("review-continuum")).toBe(
			"continuum.transition.review-continuum",
		);
		expect(continuumTransitionSubject("phase.state")).toBe("continuum.transition.phase-state");
		expect(continuumTransitionSubject("")).toBe("continuum.transition.unknown");
	});
});

describe("createJetStreamTransitionSink", () => {
	test("publishes the record on the machine's subject with the family payload", async () => {
		const { calls, publishFn } = capture();
		const sink = createJetStreamTransitionSink({ env: {}, publishFn, endpoint: ENDPOINT });
		await sink.recordTransition(RECORD);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.subject).toBe("continuum.transition.review-continuum");
		const payload = JSON.parse(calls[0]?.payload ?? "{}") as Record<string, unknown>;
		expect(payload).toMatchObject({
			type: "continuum.transition",
			surface: "ultrathink-continuum",
			machine: "review-continuum",
			from: "reviewing",
			to: "escalated",
			eventType: "ROUND_COMPLETED",
			eventId: "round-5",
		});
		expect(JSON.parse(continuumTransitionPayload(RECORD))).toEqual(payload);
	});

	test("ULTRATHINK_CONTINUUM_EVENTS=0 disables publication entirely", async () => {
		const { calls, publishFn } = capture();
		const sink = createJetStreamTransitionSink({
			env: { ULTRATHINK_CONTINUUM_EVENTS: "0" },
			publishFn,
			endpoint: ENDPOINT,
		});
		await sink.recordTransition(RECORD);
		expect(calls).toHaveLength(0);
	});

	test("no resolvable endpoint publishes nothing (fail closed, never throws)", async () => {
		const { calls, publishFn } = capture();
		const sink = createJetStreamTransitionSink({ env: {}, publishFn, endpoint: null });
		await sink.recordTransition(RECORD);
		expect(calls).toHaveLength(0);
	});

	test("a failing publisher is swallowed", async () => {
		const publishFn: JetStreamPublish = async () => {
			throw new Error("plane down");
		};
		const sink = createJetStreamTransitionSink({ env: {}, publishFn, endpoint: ENDPOINT });
		await expect(sink.recordTransition(RECORD)).resolves.toBeUndefined();
	});
});
