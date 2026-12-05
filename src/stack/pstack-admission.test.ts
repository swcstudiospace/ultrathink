// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	ADMISSION_SNAPSHOT_STALE_GRACE_MS,
	compileAdmissionSnapshot,
} from "./admission-snapshot.ts";
import { probeFixtures, T0 } from "./admission-fixtures.ts";
import type { PlanAnnotation } from "./realm-constraint-compiler.ts";
import { hasContradictoryRegulatedScopes, pstackAdmissionMode } from "./pstack-admission.ts";

function snapshotOf(name: string) {
	return compileAdmissionSnapshot(probeFixtures[name]!, { nowMs: T0 });
}

describe("pstackAdmissionMode", () => {
	test("fresh + clean constraints → full", () => {
		expect(
			pstackAdmissionMode(snapshotOf("present-enforcing"), ["writes", "network"], { nowMs: T0 }),
		).toMatchObject({ mode: "full" });
	});

	test("fresh + contradictory regulated scopes → htil-escalated, never auto-admitted", () => {
		const decision = pstackAdmissionMode(snapshotOf("timeout"), ["regulated"], { nowMs: T0 });
		expect(decision.mode).toBe("htil-escalated");
		expect(decision.reason).toContain("HTIL");
	});

	test("fresh + regulated the snapshot cannot prove → htil-escalated", () => {
		const decision = pstackAdmissionMode(snapshotOf("present-enforcing"), ["regulated"], {
			nowMs: T0,
		});
		expect(decision.mode).toBe("htil-escalated");
	});

	test("stale snapshot → degraded (vanilla fallback), never full", () => {
		const snapshot = snapshotOf("present-enforcing");
		const decision = pstackAdmissionMode(snapshot, ["writes"], {
			nowMs: snapshot.expiresAt + 1,
		});
		expect(decision.mode).toBe("degraded");
		expect(decision.reason).toContain("stale");
	});

	test("missing snapshot (absent) → degraded", () => {
		const decision = pstackAdmissionMode(snapshotOf("absent"), ["writes"], { nowMs: T0 });
		expect(decision.mode).toBe("degraded");
		expect(decision.reason).toContain("missing");
	});

	test("expired snapshot → blocked (fail-closed)", () => {
		const snapshot = snapshotOf("present-enforcing");
		const decision = pstackAdmissionMode(snapshot, ["writes"], {
			nowMs: snapshot.expiresAt + ADMISSION_SNAPSHOT_STALE_GRACE_MS + 1,
		});
		expect(decision.mode).toBe("blocked");
		expect(decision.reason).toContain("expired");
	});
});

describe("hasContradictoryRegulatedScopes", () => {
	const regulated = (effect: PlanAnnotation["effect"]): PlanAnnotation => ({
		scope: "regulated",
		effect,
		reason: "test",
	});

	test("a merged list giving regulated both allowed and refused contradicts", () => {
		expect(
			hasContradictoryRegulatedScopes([regulated("allowed"), regulated("forbidden")], "present"),
		).toBe(true);
	});

	test("allowed regulated against an answer-less snapshot contradicts", () => {
		expect(hasContradictoryRegulatedScopes([regulated("allowed")], "unknown")).toBe(true);
		expect(hasContradictoryRegulatedScopes([regulated("allowed")], "present")).toBe(false);
	});

	test("no regulated claim never contradicts", () => {
		expect(hasContradictoryRegulatedScopes([], "unknown")).toBe(false);
		expect(
			hasContradictoryRegulatedScopes(
				[{ scope: "writes", effect: "allowed", reason: "t" }],
				"unknown",
			),
		).toBe(false);
	});
});
