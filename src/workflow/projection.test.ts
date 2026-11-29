// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import type { PhaseLoopState } from "./phase-loop.ts";
import {
	canonicalize,
	checksumOfCanonical,
	projectPhaseLoop,
	projectionCanonicalJson,
	transitionSeqOf,
	verifyProjection,
} from "./projection.ts";

const GENERATED_AT = "2026-11-29T00:00:00.000Z";

function baseRecord(overrides: Partial<PhaseLoopState> = {}): PhaseLoopState {
	return {
		executeStarts: 0,
		humanItems: [],
		operatorConfirmations: 0,
		phaseOrder: [],
		runtimeId: "rt-test-001",
		shipStarts: 0,
		...overrides,
	};
}

/** Every legal lifecycle prefix: phaseOrder is only ever a prefix of Discuss→Ship. */
const LEGAL_PREFIXES: PhaseLoopState["phaseOrder"][] = [
	[],
	["Discuss"],
	["Discuss", "Plan"],
	["Discuss", "Plan", "Execute"],
	["Discuss", "Plan", "Execute", "Verify"],
	["Discuss", "Plan", "Execute", "Verify", "Ship"],
];

describe("projection determinism", () => {
	test("same record renders byte-identical output twice", () => {
		const record = baseRecord({
			graphId: "ut-7f3a9c1d-4b2e8f6a",
			phaseOrder: ["Discuss", "Plan", "Execute"],
			transitionSeq: 7,
		});
		const first = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		const second = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		expect(second.stateFragment).toBe(first.stateFragment);
		expect(second.roadmapFragment).toBe(first.roadmapFragment);
		expect(second.canonicalJson).toBe(first.canonicalJson);
		expect(second.checksum).toBe(first.checksum);
		expect(second).toEqual(first);
	});

	test("round-trip: render then re-render from the same record is stable and verifies", () => {
		const record = baseRecord({
			closedBy: { kind: "audit", recordedAt: GENERATED_AT, recordId: "audit-1" },
			graphId: "g-1",
			phaseOrder: ["Discuss", "Plan", "Execute", "Verify", "Ship"],
			transitionSeq: 12,
		});
		const rendered = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		const rerendered = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		expect(rerendered.stateFragment).toBe(rendered.stateFragment);
		expect(rerendered.roadmapFragment).toBe(rendered.roadmapFragment);
		expect(verifyProjection(record, rendered)).toBe(true);
		expect(verifyProjection(record, rerendered)).toBe(true);
	});

	test("correlationId null stub is part of the canonical bytes", () => {
		const record = baseRecord({ transitionSeq: 3 });
		const canonical = projectionCanonicalJson(record, GENERATED_AT);
		expect(canonical).toContain('"correlationId":null');
		const result = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		expect(result.stamp.correlationId).toBeNull();
		expect(result.stateFragment).toContain("correlationId=null");
		expect(result.checksum).toBe(checksumOfCanonical(canonical));
	});

	test("canonicalize uses stable key order regardless of insertion order", () => {
		const a = canonicalize({ z: 1, a: { d: 4, b: 2 }, m: [3, 1] });
		const b = canonicalize({ m: [3, 1], a: { b: 2, d: 4 }, z: 1 });
		expect(a).toBe(b);
		expect(a).toBe('{"a":{"b":2,"d":4},"m":[3,1],"z":1}');
	});

	test("transitionSeq falls back to the ring max, else 0", () => {
		expect(transitionSeqOf(baseRecord({ transitionSeq: 5 }))).toBe(5);
		const withRing = baseRecord({});
		(withRing as unknown as { transitions: Array<{ seq?: number }> }).transitions = [
			{ seq: 2 },
			{ seq: 9 },
			{},
		];
		expect(transitionSeqOf(withRing)).toBe(9);
		expect(transitionSeqOf(baseRecord({}))).toBe(0);
	});
});

describe("projection over legal transition sequences", () => {
	test("every legal prefix checksums against its final record and verifies", () => {
		LEGAL_PREFIXES.forEach((phaseOrder, index) => {
			const closed = phaseOrder[phaseOrder.length - 1] === "Ship";
			const record = baseRecord({
				...(closed
					? { closedBy: { kind: "audit", recordedAt: GENERATED_AT, recordId: `audit-${index}` } }
					: {}),
				...(index % 2 === 0 ? { graphId: `graph-${index}` } : {}),
				executeStarts: phaseOrder.includes("Execute") ? 1 : 0,
				operatorConfirmations: closed ? 1 : 0,
				phaseOrder: [...phaseOrder],
				shipStarts: closed ? 1 : 0,
				transitionSeq: index,
			});
			const result = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
			// Checksum always matches the final record's canonical bytes.
			expect(result.checksum).toBe(
				checksumOfCanonical(projectionCanonicalJson(record, GENERATED_AT)),
			);
			expect(result.canonicalJson).toContain('"correlationId":null');
			expect(verifyProjection(record, result)).toBe(true);
			// Fragments carry the stamp.
			expect(result.stateFragment).toContain(`transition #${index}`);
			expect(result.stateFragment).toContain(result.checksum);
			// Roadmap marks exactly the recorded phases done.
			for (const name of ["Discuss", "Plan", "Execute", "Verify", "Ship"]) {
				const mark = phaseOrder.includes(name as (typeof phaseOrder)[number]) ? "x" : " ";
				expect(result.roadmapFragment).toContain(`- [${mark}] ${name}`);
			}
			// Byte-identical on re-render.
			const again = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
			expect(again.stateFragment).toBe(result.stateFragment);
			expect(again.roadmapFragment).toBe(result.roadmapFragment);
		});
	});

	test("tampered record fails verification", () => {
		const record = baseRecord({ phaseOrder: ["Discuss"], transitionSeq: 1 });
		const result = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		const tampered = baseRecord({ phaseOrder: ["Discuss", "Plan"], transitionSeq: 1 });
		expect(verifyProjection(tampered, result)).toBe(false);
	});
});
