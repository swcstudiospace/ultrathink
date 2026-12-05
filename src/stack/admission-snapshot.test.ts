// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	ADMISSION_SNAPSHOT_STALE_GRACE_MS,
	ADMISSION_SNAPSHOT_TTL_MS,
	ADMISSION_SNAPSHOT_VERSION,
	compileAdmissionSnapshot,
	freshnessOf,
	isFresh,
	verifyAdmissionSnapshot,
} from "./admission-snapshot.ts";
import {
	CANARY,
	CANARY_URL,
	extraFieldDrift,
	probeFixtures,
	schemaDrift,
	T0,
} from "./admission-fixtures.ts";

describe("compileAdmissionSnapshot", () => {
	test("every probe fixture compiles to a versioned snapshot with a verifiable content hash", () => {
		for (const [name, probe] of Object.entries(probeFixtures)) {
			const snapshot = compileAdmissionSnapshot(probe, { nowMs: T0 });
			expect(snapshot.version).toBe(ADMISSION_SNAPSHOT_VERSION);
			expect(snapshot.facts.kind).toBe(probe.kind);
			expect(verifyAdmissionSnapshot(snapshot)).toBe(true);
			if (name.startsWith("present-")) {
				expect(snapshot.capturedAt).toBe(T0);
				expect(snapshot.expiresAt).toBe(T0 + ADMISSION_SNAPSHOT_TTL_MS);
			}
		}
	});

	test("compiling the same probe twice is byte-identical (deterministic content hash)", () => {
		const probe = probeFixtures["present-enforcing"]!;
		const first = compileAdmissionSnapshot(probe, { nowMs: T0 });
		const second = compileAdmissionSnapshot(probe, { nowMs: T0 });
		expect(first).toEqual(second);
		expect(first.contentHash).toBe(second.contentHash);
	});

	test("present fields normalize to the fixed vocabulary; nothing else survives", () => {
		const snapshot = compileAdmissionSnapshot(probeFixtures["present-advisory"]!, { nowMs: T0 });
		expect(snapshot.facts).toEqual({
			kind: "present",
			state: "active",
			mode: "advisory",
			via: "socket",
		});
	});

	test("malformed schema drift quarantines unknown fields by name and drops their values", () => {
		const snapshot = compileAdmissionSnapshot(schemaDrift.probe, {
			nowMs: T0,
			raw: schemaDrift.raw,
		});
		expect(snapshot.quarantine.fields).toEqual(schemaDrift.canaryFields);
		expect(snapshot.quarantine.reason).toContain("schema-drift");
		const text = JSON.stringify(snapshot);
		expect(text).not.toContain(CANARY);
		expect(text).not.toContain(CANARY_URL);
		expect(text).not.toContain("DRIFT-VALUE-CANARY");
	});

	test("extra unknown fields on a clean probe are quarantined, never copied", () => {
		const snapshot = compileAdmissionSnapshot(extraFieldDrift.probe, {
			nowMs: T0,
			raw: extraFieldDrift.raw,
		});
		expect(snapshot.quarantine.fields).toEqual(extraFieldDrift.canaryFields);
		expect(JSON.stringify(snapshot)).not.toContain(CANARY);
	});

	test("a probe with no unknown fields has an empty quarantine", () => {
		const snapshot = compileAdmissionSnapshot(probeFixtures["present-enforcing"]!, {
			nowMs: T0,
		});
		expect(snapshot.quarantine).toEqual({ fields: [], reason: null });
	});

	test("junk input never throws and degrades to a quarantined unknown snapshot", () => {
		const snapshot = compileAdmissionSnapshot(undefined as never, { nowMs: T0 });
		expect(snapshot.facts.kind).toBe("unknown");
		expect(snapshot.quarantine.reason).toContain("compile-failed");
		expect(verifyAdmissionSnapshot(snapshot)).toBe(true);
	});

	test("a tampered snapshot fails content-hash verification", () => {
		const snapshot = compileAdmissionSnapshot(probeFixtures["present-enforcing"]!, { nowMs: T0 });
		expect(verifyAdmissionSnapshot({ ...snapshot, facts: { kind: "absent" } })).toBe(false);
		expect(verifyAdmissionSnapshot({ ...snapshot, contentHash: "deadbeef" })).toBe(false);
	});
});

describe("freshnessOf / isFresh", () => {
	const snapshot = compileAdmissionSnapshot(probeFixtures["present-enforcing"]!, { nowMs: T0 });

	test("fresh inside the TTL window", () => {
		expect(freshnessOf(snapshot, T0)).toBe("fresh");
		expect(freshnessOf(snapshot, snapshot.expiresAt)).toBe("fresh");
		expect(isFresh(snapshot, snapshot.expiresAt)).toBe(true);
	});

	test("stale past the TTL, expired past the grace; stale and expired are never fresh", () => {
		const staleAt = snapshot.expiresAt + 1;
		expect(freshnessOf(snapshot, staleAt)).toBe("stale");
		expect(isFresh(snapshot, staleAt)).toBe(false);
		const expiredAt = snapshot.expiresAt + ADMISSION_SNAPSHOT_STALE_GRACE_MS + 1;
		expect(freshnessOf(snapshot, expiredAt)).toBe("expired");
		expect(isFresh(snapshot, expiredAt)).toBe(false);
	});

	test("absent and switched-off probes are missing, never fresh", () => {
		for (const name of ["absent", "disabled"]) {
			const missing = compileAdmissionSnapshot(probeFixtures[name]!, { nowMs: T0 });
			expect(freshnessOf(missing, T0)).toBe("missing");
			expect(isFresh(missing, T0)).toBe(false);
		}
	});
});
