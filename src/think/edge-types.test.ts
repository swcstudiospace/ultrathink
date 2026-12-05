// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { isEdgeType, validateEdge, validateEdges } from "./edge-types.ts";

describe("validateEdge typed parsing", () => {
	test("parses all four edge types", () => {
		for (const type of ["depends-on", "validates", "blocks", "cites"] as const) {
			expect(isEdgeType(type)).toBe(true);
			const result = validateEdge({ type, from: "a", to: "b", reason: "why" });
			expect(result).toEqual({ ok: true, edge: { type, from: "a", to: "b", reason: "why" } });
		}
	});

	test("parses an edge without a reason", () => {
		expect(validateEdge({ type: "depends-on", from: "a", to: "b" })).toEqual({
			ok: true,
			edge: { type: "depends-on", from: "a", to: "b" },
		});
	});

	test("refuses an unknown edge type with a typed INVALID_EDGE refusal", () => {
		const result = validateEdge({ type: "flows-into", from: "a", to: "b" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe("INVALID_EDGE");
			expect(result.reason).toContain("flows-into");
		}
	});

	test("refuses a missing from endpoint", () => {
		const result = validateEdge({ type: "blocks", to: "b" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe("INVALID_EDGE");
			expect(result.reason).toContain("from");
		}
	});

	test("refuses a missing to endpoint", () => {
		const result = validateEdge({ type: "cites", from: "a", to: "" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe("INVALID_EDGE");
			expect(result.reason).toContain("to");
		}
	});

	test("refuses a non-object edge and collects refusals across a list", () => {
		expect(validateEdge(null).ok).toBe(false);
		const results = validateEdges([
			{ type: "validates", from: "a", to: "b" },
			{ type: "nope", from: "a", to: "b" },
		]);
		expect(results[0]!.ok).toBe(true);
		expect(results[1]!.ok).toBe(false);
	});
});
