// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { compileAdmissionSnapshot } from "./admission-snapshot.ts";
import { probeFixtures, T0 } from "./admission-fixtures.ts";
import {
	compilePlanAnnotations,
	planAdmits,
	planAnnotationsForProbe,
} from "./realm-constraint-compiler.ts";

function snapshotOf(name: string) {
	return compileAdmissionSnapshot(probeFixtures[name]!, { nowMs: T0 });
}

describe("compilePlanAnnotations", () => {
	test("enforcing Realm allows every non-regulated scope", () => {
		const annotations = compilePlanAnnotations(snapshotOf("present-enforcing"), [
			"writes",
			"network",
			"process",
		], { nowMs: T0 });
		expect(annotations.map((annotation) => annotation.effect)).toEqual([
			"allowed",
			"allowed",
			"allowed",
		]);
	});

	test("regulated scope under an enforcing Realm is conditional, never auto-allowed", () => {
		const [annotation] = compilePlanAnnotations(snapshotOf("present-enforcing"), ["regulated"], {
			nowMs: T0,
		});
		expect(annotation?.effect).toBe("conditional");
		expect(annotation?.reason).toContain("HTIL");
	});

	test("advisory Realm makes writes conditional and leaves network allowed", () => {
		const annotations = compilePlanAnnotations(snapshotOf("present-advisory"), [
			"writes",
			"network",
		], { nowMs: T0 });
		expect(annotations).toMatchObject([
			{ scope: "writes", effect: "conditional" },
			{ scope: "network", effect: "allowed" },
		]);
	});

	test("degraded and error Realms forbid writes and regulated, conditional on the rest", () => {
		for (const name of ["present-degraded", "present-error"]) {
			const annotations = compilePlanAnnotations(snapshotOf(name), [
				"writes",
				"regulated",
				"network",
			], { nowMs: T0 });
			expect(annotations).toMatchObject([
				{ scope: "writes", effect: "forbidden" },
				{ scope: "regulated", effect: "forbidden" },
				{ scope: "network", effect: "conditional" },
			]);
		}
	});

	test("absent Realm imposes no local constraint; daemon-down proves nothing", () => {
		const [absent] = compilePlanAnnotations(snapshotOf("absent"), ["writes"], { nowMs: T0 });
		expect(absent?.effect).toBe("allowed");
		expect(absent?.reason).toContain("Realm absent");
		const [down] = compilePlanAnnotations(snapshotOf("daemon-down"), ["writes"], { nowMs: T0 });
		expect(down?.effect).toBe("conditional");
	});

	test("unknown scopes and duplicates are dropped; order is preserved", () => {
		const annotations = compilePlanAnnotations(snapshotOf("present-enforcing"), [
			"network",
			"not-a-scope",
			"writes",
			"network",
		], { nowMs: T0 });
		expect(annotations.map((annotation) => annotation.scope)).toEqual(["network", "writes"]);
	});

	test("a stale snapshot compiles every scope to conditional: never silently fresh", () => {
		const snapshot = snapshotOf("present-enforcing");
		const annotations = compilePlanAnnotations(snapshot, ["writes"], {
			nowMs: snapshot.expiresAt + 1,
		});
		expect(annotations[0]?.effect).toBe("conditional");
		expect(annotations[0]?.reason).toContain("stale");
	});
});

describe("planAdmits", () => {
	test("only all-allowed plans admit; forbidden and conditional both refuse", () => {
		expect(planAdmits(snapshotOf("present-enforcing"), ["writes", "network"], { nowMs: T0 })).toBe(
			true,
		);
		expect(planAdmits(snapshotOf("present-enforcing"), ["regulated"], { nowMs: T0 })).toBe(false);
		expect(planAdmits(snapshotOf("present-advisory"), ["writes"], { nowMs: T0 })).toBe(false);
		expect(planAdmits(snapshotOf("present-degraded"), ["writes"], { nowMs: T0 })).toBe(false);
		expect(planAdmits(snapshotOf("absent"), ["writes"], { nowMs: T0 })).toBe(true);
	});

	test("an empty plan admits vacuously", () => {
		expect(planAdmits(snapshotOf("present-degraded"), [], { nowMs: T0 })).toBe(true);
	});

	test("probe-to-annotations convenience matches the two-step path", () => {
		const direct = planAnnotationsForProbe(probeFixtures["present-advisory"]!, ["writes"], {
			nowMs: T0,
		});
		const twoStep = compilePlanAnnotations(snapshotOf("present-advisory"), ["writes"], {
			nowMs: T0,
		});
		expect(direct).toEqual(twoStep);
	});
});
