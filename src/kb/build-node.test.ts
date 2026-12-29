// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildFreshness,
	buildNodePhase,
	noteBuildFailure,
	noteBuildParked,
	noteBuildRunStart,
	noteBuildSkippedLocked,
	noteBuildSuccess,
	noteBuildUnparked,
	readBuildNode,
} from "./build-node.ts";

const T0 = "2026-12-29T00:00:00.000Z";
const T1 = "2026-12-29T00:15:00.000Z";
const T2 = "2026-12-29T00:30:00.000Z";
const T3 = "2026-12-29T00:45:00.000Z";
const SHA = "b".repeat(40);

function kbDir(): string {
	return mkdtempSync(join(tmpdir(), "kb-build-node-"));
}

describe("per-repo build node (ULTRATHINK-64/65/66)", () => {
	test("a full cycle: start, land, re-propose, fail, park, unpark, land - phases survive a fresh read", () => {
		const dir = kbDir();
		noteBuildRunStart(dir, T0);
		expect(buildNodePhase(readBuildNode(dir)!)).toBe("active");
		noteBuildSuccess(dir, T0, SHA);
		// The record on disk alone folds to landed; nothing else was consulted.
		expect(buildNodePhase(readBuildNode(dir)!)).toBe("landed");
		let fresh = buildFreshness(dir);
		expect(fresh.phase).toBe("landed");
		expect(fresh.lastLanded).toEqual({ buildSha: SHA, at: T0 });

		// The next cycle re-proposes the same node in the same record.
		noteBuildRunStart(dir, T1);
		expect(buildNodePhase(readBuildNode(dir)!)).toBe("active");
		noteBuildFailure(dir, T1, { error: "endpoint down", consecutiveFailures: 1 });
		noteBuildFailure(dir, T2, { error: "endpoint down", consecutiveFailures: 2 });
		fresh = buildFreshness(dir);
		expect(fresh.phase).toBe("active");
		expect(fresh.consecutiveFailures).toBe(2);
		expect(fresh.lastError).toContain("endpoint down");
		// The last landed run is still named, from the records alone.
		expect(fresh.lastLanded).toEqual({ buildSha: SHA, at: T0 });

		noteBuildParked(dir, T2, "parked after 5 consecutive failures: endpoint down");
		fresh = buildFreshness(dir);
		expect(fresh.phase).toBe("held");
		expect(fresh.parkReason).toContain("parked after 5 consecutive failures");

		noteBuildUnparked(dir, T3);
		expect(buildNodePhase(readBuildNode(dir)!)).toBe("active");
		noteBuildSuccess(dir, T3, SHA);
		fresh = buildFreshness(dir);
		expect(fresh.phase).toBe("landed");
		expect(fresh.consecutiveFailures).toBe(0);
		expect(fresh.lastLanded).toEqual({ buildSha: SHA, at: T3 });
		expect(fresh.updatedAt).toBe(T3);
	});

	test("freshness with no record answers nulls, and a corrupt record is no record", () => {
		const dir = kbDir();
		expect(buildFreshness(dir)).toEqual({
			phase: null,
			lastLanded: null,
			consecutiveFailures: 0,
			lastError: null,
			parkReason: null,
			updatedAt: null,
		});
		writeFileSync(join(dir, "build-node.json"), "{not json");
		expect(readBuildNode(dir)).toBeNull();
		expect(buildFreshness(dir).phase).toBeNull();
		// Recording recovers by starting a fresh record.
		noteBuildRunStart(dir, T0);
		expect(buildNodePhase(readBuildNode(dir)!)).toBe("active");
	});

	test("a lock-skipped run is a domain event: the phase does not move", () => {
		const dir = kbDir();
		noteBuildRunStart(dir, T0);
		noteBuildSkippedLocked(dir, T1, "pid 42");
		const record = readBuildNode(dir)!;
		expect(buildNodePhase(record)).toBe("active");
		const skip = record.transitions.find((t) => t.event === "run-skipped-locked");
		expect(skip?.evidence).toContain("pid 42");
		expect(skip?.from).toBe("active");
		expect(skip?.to).toBe("active");
	});

	test("a park or a success against a not-yet-active node is still recorded (PR #710 F-1/F-6)", () => {
		const dir = kbDir();
		// Park with no prior run start: the recorder brings the node to
		// active first, so the HOLD lands instead of being silently refused.
		noteBuildParked(dir, T0, "parked after 5 consecutive failures: endpoint down");
		expect(buildNodePhase(readBuildNode(dir)!)).toBe("held");
		// A success against the held node resumes it, then lands.
		noteBuildSuccess(dir, T1, SHA);
		const record = readBuildNode(dir)!;
		expect(buildNodePhase(record)).toBe("landed");
		expect(record.transitions.map((t) => t.event)).toContain("RESUME");
	});

	test("freshness takes the failure count from the recorded evidence (PR #710 F-3)", () => {
		const dir = kbDir();
		noteBuildRunStart(dir, T0);
		// The daemon's counter can restart (its state file reset) while
		// the node record persists: the latest recorded count wins.
		noteBuildFailure(dir, T1, { error: "endpoint down", consecutiveFailures: 4 });
		noteBuildFailure(dir, T2, { error: "endpoint down", consecutiveFailures: 1 });
		expect(buildFreshness(dir).consecutiveFailures).toBe(1);
	});

	test("a second success after a landed cycle opens the next cycle and lands it", () => {
		const dir = kbDir();
		// Success with no run start still lands (the recorder opens the
		// node first); a landed node is terminal in its cycle, so the
		// next success re-proposes the node and lands the new cycle -
		// the daemon's own shape across two builds.
		noteBuildSuccess(dir, T0, SHA);
		const before = readBuildNode(dir)!.transitions.length;
		noteBuildSuccess(dir, T1, SHA);
		const record = readBuildNode(dir)!;
		expect(record.transitions.length).toBe(before + 3);
		expect(record.transitions.slice(before).map((t) => t.event)).toEqual([
			"proposed",
			"ACTIVATE",
			"LAND",
		]);
		expect(buildNodePhase(record)).toBe("landed");
		expect(buildFreshness(dir).lastLanded).toEqual({ buildSha: SHA, at: T1 });
	});
});
