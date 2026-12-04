// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { formatReconciliationLine, reconcileResume } from "./reconcile-resume.ts";

const GRAPH = "ut-mv10s1se-50878383";

describe("reconcileResume", () => {
	test("agree: equal seqs and no drift proceed with no event", () => {
		const result = reconcileResume({ seq: 5 }, { seq: 5, drift: false });
		expect(result).toEqual({
			verdict: "agree",
			localSeq: 5,
			fabricSeq: 5,
			teeEvent: false,
			htilRepeat: false,
			driftCount: 0,
		});
	});

	test("drift: a seq mismatch tees the drift as an event", () => {
		const result = reconcileResume({ seq: 5 }, { seq: 3, drift: false });
		expect(result.verdict).toBe("drift");
		expect(result.teeEvent).toBe(true);
		expect(result.htilRepeat).toBe(false);
		expect(result.driftCount).toBe(1);
	});

	test("drift: the fabric's own drift flag also counts, even at equal seqs", () => {
		const result = reconcileResume({ seq: 5 }, { seq: 5, drift: true });
		expect(result.verdict).toBe("drift");
		expect(result.teeEvent).toBe(true);
	});

	test("fabric-absent: today's behavior, no event, local seq only", () => {
		const result = reconcileResume({ seq: 5 }, "absent");
		expect(result).toEqual({
			verdict: "fabric-absent",
			localSeq: 5,
			teeEvent: false,
			htilRepeat: false,
			driftCount: 0,
		});
	});

	test("repeated drift at or above two raises the HTIL item", () => {
		const once = reconcileResume({ seq: 5 }, { seq: 3, drift: false }, 1);
		expect(once.htilRepeat).toBe(false);
		const twice = reconcileResume({ seq: 5 }, { seq: 3, drift: false }, 2);
		expect(twice.htilRepeat).toBe(true);
		expect(twice.driftCount).toBe(3);
	});
});

describe("formatReconciliationLine", () => {
	test("one fixture run shows the reconciliation line with both seqs", () => {
		const drift = reconcileResume({ seq: 5 }, { seq: 3, drift: false }, 2);
		const line = formatReconciliationLine(drift, GRAPH);
		expect(line).toContain(`Resume reconciliation for graph ${GRAPH}: DRIFT`);
		expect(line).toContain("local seq 5 vs fabric seq 3");
		expect(line).toContain("Local record governs; drift teed as an event");
		expect(line).toContain("HTIL item raised");

		const agree = formatReconciliationLine(
			reconcileResume({ seq: 5 }, { seq: 5, drift: false }),
			GRAPH,
		);
		expect(agree).toContain("agree (local seq 5 = fabric seq 5)");

		const absent = formatReconciliationLine(reconcileResume({ seq: 5 }, "absent"), GRAPH);
		expect(absent).toContain("fabric absent/unreachable");
		expect(absent).toContain("as before");
	});
});
