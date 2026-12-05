// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { reviewEdges, verifyEdges } from "./edge-review.ts";
import type { TypedEdge } from "./edge-types.ts";

const edge = (type: TypedEdge["type"], from: string, to: string): TypedEdge => ({ type, from, to });

describe("reviewEdges cycle-freedom per type", () => {
	test("reports a depends-on cycle with its nodes", () => {
		const findings = reviewEdges([
			edge("depends-on", "a", "b"),
			edge("depends-on", "b", "c"),
			edge("depends-on", "c", "a"),
		]);
		expect(findings).toHaveLength(1);
		expect(findings[0]!.kind).toBe("cycle");
		expect(findings[0]!.nodes).toEqual(["a", "b", "c"]);
		expect(findings[0]!.detail).toContain("depends-on");
	});

	test("reports a self-loop as a cycle and leaves acyclic types clean", () => {
		const findings = reviewEdges([
			edge("blocks", "a", "a"),
			edge("validates", "a", "b"),
			edge("cites", "a", "b"),
		]);
		expect(findings).toHaveLength(1);
		expect(findings[0]!.kind).toBe("cycle");
		expect(findings[0]!.nodes).toEqual(["a"]);
	});

	test("does not report cycles pooled across types", () => {
		const findings = reviewEdges([edge("depends-on", "a", "b"), edge("blocks", "b", "a")]);
		expect(findings).toEqual([]);
	});
});

describe("reviewEdges blocks-chain consistency", () => {
	test("reports a blocks edge whose endpoints share a wave", () => {
		const findings = reviewEdges([edge("blocks", "a", "b")], { waves: [["a", "b"]] });
		expect(findings).toHaveLength(1);
		expect(findings[0]!.kind).toBe("wave-conflict");
		expect(findings[0]!.edge).toEqual(edge("blocks", "a", "b"));
		expect(findings[0]!.detail).toContain("wave 1");
	});

	test("accepts a blocks edge across strictly increasing waves", () => {
		const findings = reviewEdges([edge("blocks", "a", "b")], { waves: [["a"], ["b"]] });
		expect(findings).toEqual([]);
	});

	test("reports a blocks edge running against wave order", () => {
		const findings = reviewEdges([edge("blocks", "b", "a")], { waves: [["a"], ["b"]] });
		expect(findings).toHaveLength(1);
		expect(findings[0]!.kind).toBe("wave-conflict");
	});
});

describe("reviewEdges cite integrity", () => {
	test("reports a dangling cite to an unknown node", () => {
		const findings = reviewEdges([edge("cites", "a", "ghost")], { nodeIds: ["a", "b"] });
		expect(findings).toHaveLength(1);
		expect(findings[0]!.kind).toBe("dangling-cite");
		expect(findings[0]!.detail).toContain("ghost");
	});

	test("accepts a cite resolving to a real node", () => {
		const findings = reviewEdges([edge("cites", "a", "b")], { nodeIds: ["a", "b"] });
		expect(findings).toEqual([]);
	});
});

describe("verifyEdges verification flag", () => {
	test("marks clean edges verified and implicated edges unverified", () => {
		const out = verifyEdges(
			[edge("depends-on", "a", "b"), edge("cites", "a", "ghost"), edge("cites", "a", "b")],
			{ nodeIds: ["a", "b"] },
		);
		expect(out).toEqual([
			{ ...edge("depends-on", "a", "b"), verified: true },
			{ ...edge("cites", "a", "ghost"), verified: false },
			{ ...edge("cites", "a", "b"), verified: true },
		]);
	});

	test("marks every edge of a cycle unverified and never mutates the input", () => {
		const input = [edge("depends-on", "a", "b"), edge("depends-on", "b", "a")];
		const out = verifyEdges(input);
		expect(out.map((e) => e.verified)).toEqual([false, false]);
		expect(input[0]).toEqual(edge("depends-on", "a", "b"));
	});
});
