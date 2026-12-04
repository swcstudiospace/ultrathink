// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { footer } from "./create.ts";
import { hasJoinKey, isJoinKeyStamped, joinKeyFooter, parseJoinKey } from "./join-key.ts";

describe("join key", () => {
	test("the footer carries the graph id and parses back", () => {
		expect(joinKeyFooter("ut-1", "n2", 3)).toBe("ultrathink graph ut-1 · node n2 · step 3");
		expect(footer("ut-1", "n2", 3)).toBe("ultrathink graph ut-1 · node n2 · step 3");
		expect(parseJoinKey("body\n\nultrathink graph ut-1 · node n2 · step 3")).toEqual({
			graphId: "ut-1",
			nodeId: "n2",
			step: 3,
		});
		expect(hasJoinKey("ultrathink graph ut-1 · node n2", "ut-1")).toBe(true);
		expect(hasJoinKey("ultrathink graph ut-1 · node n2", "ut-2")).toBe(false);
		expect(parseJoinKey("no marker here")).toBeUndefined();
	});

	test("isJoinKeyStamped accepts the Linear footer and the Notion property", () => {
		expect(isJoinKeyStamped({ description: footer("ut-1", "n2") }, "ut-1")).toBe(true);
		expect(isJoinKeyStamped({ properties: { "Graph ID": "ut-1" } }, "ut-1")).toBe(true);
		expect(isJoinKeyStamped({ description: footer("ut-1", "n2") }, "ut-2")).toBe(false);
		expect(isJoinKeyStamped({ description: "plain text" }, "ut-1")).toBe(false);
	});
});
