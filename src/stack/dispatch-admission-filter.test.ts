// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	ADMISSION_SNAPSHOT_STALE_GRACE_MS,
	compileAdmissionSnapshot,
} from "./admission-snapshot.ts";
import { CANARY, probeFixtures, T0 } from "./admission-fixtures.ts";
import { filterDispatchable, REALM_BLOCKED } from "./dispatch-admission-filter.ts";

interface Plan {
	id: string;
	scopes: string[];
}

const scopesOf = (plan: Plan) => plan.scopes;

function snapshotOf(name: string) {
	return compileAdmissionSnapshot(probeFixtures[name]!, { nowMs: T0 });
}

describe("filterDispatchable", () => {
	test("admitted plans spawn in order; refused plans park as realm-blocked", () => {
		const plans: Plan[] = [
			{ id: "writes-ok", scopes: ["writes"] },
			{ id: "regulated-parked", scopes: ["regulated"] },
		];
		const result = filterDispatchable(plans, snapshotOf("present-enforcing"), {
			nowMs: T0,
			scopesOf,
		});
		expect(result.spawn.map((plan) => plan.id)).toEqual(["writes-ok"]);
		expect(result.parked).toHaveLength(1);
		expect(result.parked[0]?.id).toBe("regulated-parked");
		expect(result.parked[0]?.status).toBe(REALM_BLOCKED);
		expect(result.parked[0]?.reason).toContain("realm-blocked:");
		expect(result.note).toContain("1 plan(s) parked");
	});

	test("an unsafe plan never reaches the spawn list", () => {
		const plans: Plan[] = [{ id: "write", scopes: ["writes"] }];
		const result = filterDispatchable(plans, snapshotOf("present-degraded"), {
			nowMs: T0,
			scopesOf,
		});
		expect(result.spawn).toEqual([]);
		expect(result.parked).toMatchObject([{ id: "write", status: "realm-blocked" }]);
		expect(result.parked[0]?.reason).toContain("forbidden");
	});

	test("a stale snapshot parks the whole batch; reasons never carry a canary", () => {
		const snapshot = snapshotOf("present-enforcing");
		const plans: Plan[] = [
			{ id: "a", scopes: ["writes"] },
			{ id: "b", scopes: ["network"] },
		];
		const result = filterDispatchable(plans, snapshot, {
			nowMs: snapshot.expiresAt + 1,
			scopesOf,
		});
		expect(result.spawn).toEqual([]);
		expect(result.parked.map((entry) => entry.id)).toEqual(["a", "b"]);
		expect(result.parked[0]?.reason).toContain("stale");
		expect(JSON.stringify(result)).not.toContain(CANARY);
	});

	test("an expired snapshot parks the whole batch as blocked, never fresh", () => {
		const snapshot = snapshotOf("present-enforcing");
		const result = filterDispatchable([{ id: "a", scopes: ["writes"] }], snapshot, {
			nowMs: snapshot.expiresAt + ADMISSION_SNAPSHOT_STALE_GRACE_MS + 1,
			scopesOf,
		});
		expect(result.spawn).toEqual([]);
		expect(result.parked[0]?.reason).toContain("expired");
	});

	test("clean retry: a parked plan spawns once retried against a fresh snapshot", () => {
		const plan: Plan = { id: "retry", scopes: ["writes"] };
		const staleResult = filterDispatchable([plan], snapshotOf("daemon-down"), {
			nowMs: T0,
			scopesOf,
		});
		expect(staleResult.spawn).toEqual([]);
		expect(staleResult.parked[0]?.status).toBe("realm-blocked");
		// The retry re-probes (fresh snapshot), never replays the parked decision.
		const retryResult = filterDispatchable([plan], snapshotOf("present-enforcing"), {
			nowMs: T0,
			scopesOf,
		});
		expect(retryResult.spawn.map((entry) => entry.id)).toEqual(["retry"]);
		expect(retryResult.parked).toEqual([]);
	});

	test("input plans are never mutated", () => {
		const plans: Plan[] = [{ id: "frozen", scopes: ["writes"] }];
		for (const plan of plans) {
			Object.freeze(plan.scopes);
			Object.freeze(plan);
		}
		const result = filterDispatchable(plans, snapshotOf("present-enforcing"), {
			nowMs: T0,
			scopesOf,
		});
		expect(result.spawn).toHaveLength(1);
		expect(plans).toEqual([{ id: "frozen", scopes: ["writes"] }]);
	});

	test("missing snapshot (Realm absent) admits: no local constraint, Swarm keeps working", () => {
		const result = filterDispatchable([{ id: "ok", scopes: ["writes"] }], snapshotOf("absent"), {
			nowMs: T0,
			scopesOf,
		});
		expect(result.spawn.map((plan) => plan.id)).toEqual(["ok"]);
		expect(result.parked).toEqual([]);
	});

	test("an answer-less snapshot parks: admission not proven is realm-blocked", () => {
		const result = filterDispatchable([{ id: "ok", scopes: ["writes"] }], snapshotOf("timeout"), {
			nowMs: T0,
			scopesOf,
		});
		expect(result.spawn).toEqual([]);
		expect(result.parked[0]?.status).toBe("realm-blocked");
		expect(result.parked[0]?.reason).toContain("conditional");
	});
});
