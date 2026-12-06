// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { migrateRecordToV3 } from "./phase-loop-store.ts";
import type { PhaseLoopRecord } from "./phase-loop-store.ts";

/**
 * UT-1: the v2 → v3 migration is lossless on production-shaped v2 records.
 * The fixture below is a full mid-flight loop as v2 writers persisted it:
 * a bounded transition ring with refusal codes, derived counters, HTIL
 * items (open and resolved), a checkpoint, a cited override decision,
 * loop-back history and decision provenance. The only fields the v3 layer
 * may change are named: `schemaVersion` (stamped 3), `preconditionOutcomes`
 * (starts empty — v2 recorded none) and `workbookRef` (derived from the
 * latest loop-back delta's digest). Everything else must survive
 * field-by-field; the loss list is asserted empty, not eyeballed.
 */

const AT = "2026-11-28T09:15:00.000Z";

function productionV2Record(): PhaseLoopRecord {
	return {
		runtimeId: "claude",
		phaseOrder: ["Discuss", "Plan", "Execute", "Verify", "Ship"],
		executeStarts: 3,
		shipStarts: 0,
		operatorConfirmations: 1,
		runtimeSessionId: "sess-4815",
		graphId: "graph-77",
		correlationId: "3b18f741-390c-4422-bdd2-4b18499c4490",
		schemaVersion: 2,
		humanItems: [
			{
				id: "htil-1",
				owner: "ove",
				state: "open",
				severity: "high",
				createdAt: AT,
				dueAt: "2026-11-29T09:15:00.000Z",
				escalationCount: 1,
				escalatedTo: "ove",
			},
			{
				id: "htil-2",
				owner: "ove",
				state: "done",
				evidenceId: "ev-9",
				decisionId: "ov-1",
				resolvedBy: "ove",
				resolvedAt: "2026-11-28T10:00:00.000Z",
			},
		],
		transitions: [
			{
				at: AT,
				from: "ready",
				event: "attempt(Discuss)",
				to: "discussing",
				accepted: true,
				refusals: [],
				seq: 1,
				refusalCodes: [],
			},
			{
				at: "2026-11-28T09:20:00.000Z",
				from: "discussing",
				event: "attempt(Execute)",
				to: "discussing",
				accepted: false,
				refusals: ["Execute is not the next phase"],
				seq: 2,
				refusalCodes: ["PHASE_NOT_NEXT"],
			},
			{
				at: "2026-11-28T09:25:00.000Z",
				from: "discussing",
				event: "attempt(Plan)",
				to: "planning",
				accepted: true,
				refusals: [],
				seq: 3,
				refusalCodes: [],
			},
		],
		transitionSeq: 3,
		transitionStats: { attempts: 3, accepted: 2, refused: 1 },
		checkpoint: { reason: "pause", at: "2026-11-28T09:30:00.000Z" },
		overrides: [
			{
				decisionId: "ov-1",
				owner: "ove",
				decidedAt: "2026-11-28T09:50:00.000Z",
				reason: "operator accepted the plan-gate risk",
				quorumRequired: 1,
				approvals: ["ove"],
			},
		],
		attemptHistory: [
			{
				attempt: 2,
				phase: "Execute",
				workbookDigest: "wb-first",
				failedStepIds: ["s-2"],
				carriedStepIds: ["s-1"],
				carriedEvidenceByStepId: { "s-1": "ev-1" },
				at: "2026-11-28T09:40:00.000Z",
			},
			{
				attempt: 3,
				phase: "Execute",
				workbookDigest: "wb-second",
				failedStepIds: [],
				carriedStepIds: ["s-1", "s-2"],
				carriedEvidenceByStepId: { "s-1": "ev-1", "s-2": "ev-2" },
				at: "2026-11-28T09:45:00.000Z",
			},
		],
		decisionProvenanceByNode: { "node-a": "jev", "node-b": "default" },
	};
}

/** Keys the v3 layer is allowed to stamp or derive; every other key must be identical. */
const STAMPED = "schemaVersion";
const DERIVED = ["preconditionOutcomes", "workbookRef"] as const;

describe("v2 → v3 migration is lossless (UT-1)", () => {
	test("a production-shaped v2 record loses no field", () => {
		const stored = productionV2Record();
		const frozen = JSON.stringify(stored);
		const migrated = migrateRecordToV3(stored);

		expect(migrated.schemaVersion).toBe(3);
		expect(migrated.preconditionOutcomes).toEqual({});
		expect(migrated.workbookRef).toBe("wb-second");

		const losses: string[] = [];
		for (const key of Object.keys(stored)) {
			if (key === STAMPED) continue;
			const before = (stored as unknown as Record<string, unknown>)[key];
			const after = (migrated as unknown as Record<string, unknown>)[key];
			if (JSON.stringify(before) !== JSON.stringify(after)) losses.push(key);
		}
		expect(losses).toEqual([]);

		const added = Object.keys(migrated).filter((key) => !(key in stored));
		expect(added.sort()).toEqual([...DERIVED].sort());

		expect(JSON.stringify(stored)).toBe(frozen);
		expect(migrateRecordToV3(migrated)).toEqual(migrated);
	});

	test("a v2 record with no loop-back history gains no workbookRef", () => {
		const stored = productionV2Record();
		delete stored.attemptHistory;
		const migrated = migrateRecordToV3(stored);
		expect(migrated.schemaVersion).toBe(3);
		expect(migrated.preconditionOutcomes).toEqual({});
		expect("workbookRef" in migrated).toBe(false);
		const { schemaVersion: _sv, preconditionOutcomes: _po, ...rest } = migrated;
		const { schemaVersion: _sv2, ...storedRest } = stored;
		expect(rest).toEqual(storedRest);
	});
});
