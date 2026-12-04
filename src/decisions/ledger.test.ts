// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { breakerStatusLine, openMemoryJevHealth } from "./health.ts";
import {
	append,
	appendDefaulted,
	defaultedCount,
	parseLedger,
	recordReAskOutcome,
	reAskSet,
	serializeLedger,
	type DefaultedDecisionLedger,
} from "./ledger.ts";
import { attachProvenance } from "./provenance.ts";
import type { DecisionRecord } from "./types.ts";

const T0 = Date.UTC(2026, 9, 28, 12, 0, 0);

/** A plan decision settled on its fail-open default while the breaker was open. */
function defaultRecord(_nodeId: string, at: number): DecisionRecord {
	return {
		point: "plan",
		outcome: "error",
		model: "~typesafe/jev-latest",
		probabilities: {},
		threshold: 0.2,
		action: "fail-open",
		latencyMs: 0,
		attempts: 0,
		error: "unavailable",
		at,
		decisionProvenance: "default",
	};
}

/** Opens the breaker with a spent-credit failure, then settles one defaulted decision per row. */
function openSpell(
	rows: {
		nodeId: string;
		impactClass: Parameters<typeof appendDefaulted>[1]["impactClass"];
		at: number;
	}[],
) {
	const health = openMemoryJevHealth({ rng: () => 0.5 });
	health.recordFailure("credits", T0);
	expect(health.shouldCall(T0 + 1)).toMatchObject({ call: false, cause: "credits" });

	let ledger: DefaultedDecisionLedger = [];
	for (const row of rows) {
		expect(health.shouldCall(row.at).call).toBe(false);
		const settled = attachProvenance(defaultRecord(row.nodeId, row.at), "default");
		expect(settled.decisionProvenance).toBe("default");
		ledger = appendDefaulted(ledger, {
			nodeId: row.nodeId,
			question: "plan_worthy",
			defaultTaken: settled.action,
			impactClass: row.impactClass,
			at: row.at,
		});
	}
	return { health, ledger };
}

describe("the defaulted-decision ledger", () => {
	test("a breaker-open spell carries default provenance and lands in the ledger", () => {
		const { ledger } = openSpell([
			{ nodeId: "n1", impactClass: "plan", at: T0 + 10 },
			{ nodeId: "n2", impactClass: "spend", at: T0 + 20 },
			{ nodeId: "n3", impactClass: "data", at: T0 + 30 },
		]);
		expect(ledger).toHaveLength(3);
		expect(ledger.map((entry) => [entry.nodeId, entry.impactClass, entry.defaultTaken])).toEqual([
			["n1", "plan", "fail-open"],
			["n2", "spend", "fail-open"],
			["n3", "data", "fail-open"],
		]);
		expect(ledger.map((entry) => entry.id)).toEqual([
			`default-n1-${T0 + 10}`,
			`default-n2-${T0 + 20}`,
			`default-n3-${T0 + 30}`,
		]);
	});

	test("append is pure: the input array is never mutated and ids stay unique", () => {
		const empty: DefaultedDecisionLedger = [];
		const one = appendDefaulted(empty, {
			nodeId: "n1",
			question: "q",
			defaultTaken: "fail-open",
			impactClass: "other",
			at: 1,
		});
		const two = appendDefaulted(one, {
			nodeId: "n1",
			question: "q",
			defaultTaken: "fail-open",
			impactClass: "other",
			at: 1,
		});
		expect(empty).toEqual([]);
		expect(one).toHaveLength(1);
		expect(two[1]?.id).toBe("default-n1-1-2");
		expect(
			append(
				[],
				two[0] ?? {
					id: "x",
					nodeId: "n1",
					question: "q",
					defaultTaken: "d",
					impactClass: "other",
					at: 1,
				},
			),
		).toHaveLength(1);
	});

	test("the probe close re-asks exactly the high-impact set, not the low-impact ones", () => {
		const { health, ledger } = openSpell([
			{ nodeId: "n-plan", impactClass: "plan", at: T0 + 10 },
			{ nodeId: "n-spend", impactClass: "spend", at: T0 + 20 },
			{ nodeId: "n-teach", impactClass: "teachable", at: T0 + 30 },
			{ nodeId: "n-data", impactClass: "data", at: T0 + 40 },
			{ nodeId: "n-knowledge", impactClass: "knowledge", at: T0 + 50 },
			{ nodeId: "n-ship", impactClass: "ship", at: T0 + 60 },
			{ nodeId: "n-identity", impactClass: "identity", at: T0 + 70 },
			{ nodeId: "n-other", impactClass: "other", at: T0 + 80 },
		]);
		// After the cool-down the next call claims the probe; its success closes the breaker.
		const closedAt = T0 + 300_001;
		const probe = health.shouldCall(closedAt);
		expect(probe).toMatchObject({ call: true, probe: true });
		if (!probe.call) throw new Error("expected the probe to be claimed");
		health.recordSuccess(closedAt, probe);
		expect(health.read().state).toBe("closed");

		expect(reAskSet(ledger, closedAt).map((entry) => entry.nodeId)).toEqual([
			"n-spend",
			"n-data",
			"n-ship",
			"n-identity",
		]);
		// A close before the ship and identity entries were taken re-asks only the earlier high-impact ones.
		expect(reAskSet(ledger, T0 + 50).map((entry) => entry.nodeId)).toEqual(["n-spend", "n-data"]);
		expect(
			reAskSet(ledger, closedAt, [`default-n-spend-${T0 + 20}`]).map((entry) => entry.nodeId),
		).not.toContain("n-spend");
	});

	test("a changed answer after work flowed from the default becomes an HTIL item, never a silent rewrite", () => {
		const entry = {
			id: "default-n1-42",
			nodeId: "n1",
			question: "plan_worthy",
			defaultTaken: "fail-open",
			impactClass: "data" as const,
			at: 42,
		};
		const changed = recordReAskOutcome(entry, "veto", true);
		expect(changed.status).toBe("changed-after-work");
		if (changed.status !== "changed-after-work") throw new Error("expected an HTIL outcome");
		expect(changed.htilItem).toMatchObject({
			id: "htil-default-n1-42",
			nodeId: "n1",
			question: "plan_worthy",
			owner: "operator",
			state: "open",
		});
		expect(changed.htilItem.reason).toContain("not silently rewritten");

		const confirmed = recordReAskOutcome(entry, "fail-open", false);
		expect(confirmed.status).toBe("confirmed-default");
		expect(confirmed).not.toHaveProperty("htilItem");
	});

	test("defaultedCount is the one number the surfaces show", () => {
		expect(defaultedCount([])).toBe(0);
		const { ledger } = openSpell([{ nodeId: "n1", impactClass: "ship", at: T0 + 10 }]);
		expect(defaultedCount(ledger)).toBe(1);
	});

	test("the ledger round-trips through JSON and rejects garbage", () => {
		const { ledger } = openSpell([{ nodeId: "n1", impactClass: "spend", at: T0 + 10 }]);
		expect(parseLedger(serializeLedger(ledger))).toEqual(ledger);
		expect(parseLedger("nope")).toEqual([]);
		expect(parseLedger("{}")).toEqual([]);
		expect(parseLedger(undefined)).toEqual([]);
	});
});

describe("breakerStatusLine", () => {
	test("shows the open spell while the breaker is open and healthy once closed", () => {
		const health = openMemoryJevHealth({ rng: () => 0.5 });
		expect(breakerStatusLine(health, T0)).toBe("Jev decisions: healthy (breaker closed).");

		health.recordFailure("credits", T0);
		const open = breakerStatusLine(health, T0 + 1);
		expect(open).toContain("Jev unavailable");
		expect(open).toContain("insufficient credits");

		const probe = health.shouldCall(T0 + 300_001);
		if (!probe.call) throw new Error("expected the probe to be claimed");
		health.recordSuccess(T0 + 300_001, probe);
		expect(breakerStatusLine(health, T0 + 300_002)).toBe(
			"Jev decisions: healthy (breaker closed).",
		);
	});
});
