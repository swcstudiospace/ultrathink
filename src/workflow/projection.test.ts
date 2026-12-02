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

describe("correlation id projection (program Phase 4)", () => {
	const CORR = "corr_m3k7qx9a1_2b8f";

	test("absent everywhere renders byte-identical null output", () => {
		const record = baseRecord({ transitionSeq: 4 });
		const result = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		expect(result.stamp.correlationId).toBeNull();
		expect(result.canonicalJson).toContain('"correlationId":null');
		expect(result.stateFragment).toContain("correlationId: null (stub; Phase 4 fills it)");
		expect(result.stateFragment).toContain("correlationId=null");
		expect(verifyProjection(record, result)).toBe(true);
	});

	test("an explicit id flows into canonical bytes, stamp, and fragment text", () => {
		const record = baseRecord({ transitionSeq: 4 });
		const result = projectPhaseLoop(record, { generatedAt: GENERATED_AT, correlationId: CORR });
		expect(result.stamp.correlationId).toBe(CORR);
		expect(result.canonicalJson).toContain(`"correlationId":${JSON.stringify(CORR)}`);
		expect(result.stateFragment).toContain(`- correlationId: ${CORR}`);
		expect(result.stateFragment).toContain(`correlationId=${JSON.stringify(CORR)}`);
		expect(result.stateFragment).not.toContain("stub");
		expect(verifyProjection(record, result)).toBe(true);
	});

	test("the record field flows without an explicit option; the option wins", () => {
		const record = baseRecord({ correlationId: CORR, transitionSeq: 4 });
		const fromRecord = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		expect(fromRecord.stamp.correlationId).toBe(CORR);
		expect(fromRecord.canonicalJson).toContain(`"correlationId":${JSON.stringify(CORR)}`);
		expect(fromRecord.stateFragment).toContain(`- correlationId: ${CORR}`);
		expect(verifyProjection(record, fromRecord)).toBe(true);
		const overridden = projectPhaseLoop(record, {
			correlationId: "corr_other_id_9z",
			generatedAt: GENERATED_AT,
		});
		expect(overridden.stamp.correlationId).toBe("corr_other_id_9z");
		expect(overridden.canonicalJson).toContain('"correlationId":"corr_other_id_9z"');
		expect(verifyProjection(record, overridden)).toBe(true);
	});

	test("projectionCanonicalJson takes an optional id, defaulting to the record field", () => {
		expect(projectionCanonicalJson(baseRecord({ correlationId: CORR }), GENERATED_AT)).toContain(
			`"correlationId":${JSON.stringify(CORR)}`,
		);
		expect(projectionCanonicalJson(baseRecord({}), GENERATED_AT)).toContain('"correlationId":null');
	});

	test("verifyProjection accepts null and real ids but rejects tampering", () => {
		const record = baseRecord({ correlationId: CORR, transitionSeq: 4 });
		const result = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		expect(verifyProjection(record, result)).toBe(true);
		expect(verifyProjection(record, { ...result, checksum: "0".repeat(64) })).toBe(false);
		expect(
			verifyProjection(record, {
				...result,
				canonicalJson: result.canonicalJson.replace(CORR, "corr_tampered"),
			}),
		).toBe(false);
		const nullResult = projectPhaseLoop(baseRecord({ transitionSeq: 4 }), {
			generatedAt: GENERATED_AT,
		});
		expect(verifyProjection(baseRecord({ transitionSeq: 4 }), nullResult)).toBe(true);
	});
});

describe("canonicalize edge values", () => {
	test("scalar encodings follow JSON with non-finite and bigint handling", () => {
		expect(canonicalize(null)).toBe("null");
		expect(canonicalize('a"b')).toBe('"a\\"b"');
		expect(canonicalize(1.5)).toBe("1.5");
		expect(canonicalize(Number.NaN)).toBe("null");
		expect(canonicalize(Number.POSITIVE_INFINITY)).toBe("null");
		expect(canonicalize(true)).toBe("true");
		expect(canonicalize(false)).toBe("false");
		expect(canonicalize(10n)).toBe('"10"');
		expect(canonicalize(undefined)).toBe("null");
		expect(canonicalize(() => 0)).toBe("null");
		expect(canonicalize(Symbol("s"))).toBe("null");
	});

	test("arrays map undefined, functions, and symbols to null and keep nesting order", () => {
		expect(canonicalize([undefined, () => 0, Symbol("s"), 1, [undefined, 2]])).toBe(
			"[null,null,null,1,[null,2]]",
		);
		expect(canonicalize([])).toBe("[]");
	});

	test("objects drop undefined, function, and symbol values and sort nested keys", () => {
		expect(canonicalize({ a: undefined, b: () => 0, c: Symbol("s"), d: { z: 1, a: 2 } })).toBe(
			'{"d":{"a":2,"z":1}}',
		);
		expect(canonicalize({})).toBe("{}");
	});
});

describe("transitionSeqOf ring edge cases", () => {
	test("explicit zero wins over a ring, and non-number seq entries are ignored", () => {
		const explicit = baseRecord({ transitionSeq: 0 });
		(explicit as unknown as { transitions: unknown }).transitions = [{ seq: 9 }];
		expect(transitionSeqOf(explicit)).toBe(0);
		const messy = baseRecord({});
		(messy as unknown as { transitions: unknown }).transitions = [
			null,
			"x",
			{ seq: "9" },
			{ seq: -3 },
			{ seq: 2 },
		];
		expect(transitionSeqOf(messy)).toBe(2);
		const negativeOnly = baseRecord({});
		(negativeOnly as unknown as { transitions: unknown }).transitions = [{ seq: -3 }];
		expect(transitionSeqOf(negativeOnly)).toBe(-3);
		const notRing = baseRecord({});
		(notRing as unknown as { transitions: unknown }).transitions = "nope";
		expect(transitionSeqOf(notRing)).toBe(0);
		const empty = baseRecord({});
		(empty as unknown as { transitions: unknown }).transitions = [];
		expect(transitionSeqOf(empty)).toBe(0);
	});
});

describe("projection fragments and verification branches", () => {
	test("empty record renders the open, graph-less placeholders", () => {
		const result = projectPhaseLoop(baseRecord({}), { generatedAt: GENERATED_AT });
		expect(result.stateFragment).toContain("- phases recorded: (none recorded)");
		expect(result.stateFragment).toContain("- graph: (none)");
		expect(result.stateFragment).toContain("- closed: (open)");
		for (const name of ["Discuss", "Plan", "Execute", "Verify", "Ship"]) {
			expect(result.roadmapFragment).toContain(`- [ ] ${name}`);
		}
	});

	test("closed record renders its close and graph, and canonical counts pin human items", () => {
		const record = baseRecord({
			closedBy: { kind: "audit", recordedAt: GENERATED_AT, recordId: "audit-9" },
			graphId: "g-9",
			humanItems: [{ id: "h-1", owner: "op", state: "open" }],
			phaseOrder: ["Discuss"],
			transitionSeq: 2,
		});
		const result = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		expect(result.stateFragment).toContain("- closed: audit:audit-9");
		expect(result.stateFragment).toContain("- graph: g-9");
		expect(projectionCanonicalJson(record, GENERATED_AT)).toBe(
			'{"closedBy":{"kind":"audit","recordId":"audit-9","recordedAt":"2026-11-29T00:00:00.000Z"},"correlationId":null,"counts":{"executeStarts":0,"humanItems":1,"operatorConfirmations":0,"shipStarts":0},"generatedAt":"2026-11-29T00:00:00.000Z","graphId":"g-9","phases":["Discuss"],"runtimeId":"rt-test-001","transitionSeq":2}',
		);
	});

	test("default generatedAt is stamped and still verifies", () => {
		const record = baseRecord({ transitionSeq: 1 });
		const result = projectPhaseLoop(record);
		expect(result.stamp.generatedAt).not.toBe("");
		expect(result.stateFragment).toContain(`- generated at: ${result.stamp.generatedAt}`);
		expect(verifyProjection(record, result)).toBe(true);
	});

	test("verifyProjection rejects stamp checksum, runtime, and sequence mismatches", () => {
		const record = baseRecord({ transitionSeq: 4 });
		const result = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
		expect(
			verifyProjection(record, {
				...result,
				stamp: { ...result.stamp, checksum: "0".repeat(64) },
			}),
		).toBe(false);
		expect(
			verifyProjection(record, { ...result, stamp: { ...result.stamp, runtimeId: "rt-other" } }),
		).toBe(false);
		expect(
			verifyProjection(record, { ...result, stamp: { ...result.stamp, transitionSeq: 99 } }),
		).toBe(false);
	});
});
