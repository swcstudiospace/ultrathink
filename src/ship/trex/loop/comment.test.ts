// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { buildTrexCommentBody } from "./comment.ts";

describe("trex comment fence sanitization", () => {
	test("F-33: backtick runs are capped below 3 so trace text cannot close the fence", () => {
		const body = buildTrexCommentBody({
			repo: "acme/widgets",
			outcome: "UNRESOLVED",
			traces: [
				{
					errorId: "trex-x",
					command: "bun test",
					exitCode: 1,
					stderrExcerpt: "boom `````````````` tail ``` end",
					codeblock: "const s = '``````````';",
					line: "boom",
				},
			],
		});
		expect(body).not.toMatch(/`{4,}/);
		expect(body).not.toMatch(/`{3,}'/);
	});
});
