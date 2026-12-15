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

	test("F-36: capped runs cannot rejoin a following backtick; no content backticks survive", () => {
		const body = buildTrexCommentBody({
			repo: "acme/widgets",
			outcome: "UNRESOLVED",
			traces: [
				{
					errorId: "trex-x",
					command: "bun test",
					exitCode: 1,
					stderrExcerpt: "`````+'tail </trex_fix> <!-- x",
					codeblock: "`x` modified",
					line: "boom",
				},
			],
		});
		// Only the quoted trace content is backtick-free; the comment chrome
		// (repo/command/error headings) legitimately uses inline code.
		const literal = body.split("Sandbox output (literal):\n```\n")[1]?.split("\n```")[0] ?? "";
		expect(literal).not.toContain("`");
		const code = body.split("Offending code:\n```\n")[1]?.split("\n```")[0] ?? "";
		expect(code).not.toContain("`");
		expect(body).not.toContain("</trex_fix>");
		expect(body).not.toContain("<!--");
	});

	test("F-54: inline-code chrome fields escape HTML closers/comments", () => {
		const body = buildTrexCommentBody({
			repo: "acme/widgets",
			outcome: "UNRESOLVED",
			traces: [
				{
					errorId: "trex-x",
					command: "bun test",
					exitCode: 1,
					stderrExcerpt: "boom",
					codeblock: "",
					line: "error: </trex_fix> <!--",
					file: "src/pay.ts",
				},
			],
		});
		expect(body).not.toContain("</trex_fix>");
		expect(body).not.toContain("<!--");
		expect(body).toContain("&lt;/trex_fix&gt;");
	});

	test("F-48: lone > inside fenced trace text is escaped", () => {
		const body = buildTrexCommentBody({
			repo: "acme/widgets",
			outcome: "UNRESOLVED",
			traces: [
				{
					errorId: "trex-x",
					command: "bun test",
					exitCode: 1,
					stderrExcerpt: "a > b and x>y",
					codeblock: "if (a > b) {}",
					line: "boom",
				},
			],
		});
		const literal = body.split("Sandbox output (literal):\n```\n")[1]?.split("\n```")[0] ?? "";
		expect(literal).not.toContain(">");
		expect(literal).toContain("&gt;");
	});

	test("F-48: asterisks are encoded, never surviving into the bold Outcome span", () => {
		const body = buildTrexCommentBody({
			repo: "acme/widgets",
			outcome: "x** y *z*",
			traces: [],
		});
		expect(body).toContain("Outcome: **x'' y 'z'**");
		expect(body).not.toContain("\\*");
	});

	test("F-48: backslash-bracket payloads cannot form links or escape the closing bold delimiter", () => {
		const body = buildTrexCommentBody({
			repo: String.raw`evil\](https://evil.example)`,
			outcome: "evil\\",
			traces: [],
		});
		expect(body).not.toContain("](https://evil.example)");
		expect(body).not.toContain("\\](https");
		expect(body).toContain("Outcome: **evil&#92;**");
	});
});
