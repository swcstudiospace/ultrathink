// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { REQUIRED_DOCS, checkStandards, type StandardsFile } from "./check-standards.ts";

/** A fixture satisfying every required document and section. */
function fullFixture(): StandardsFile[] {
	return REQUIRED_DOCS.map((doc) => ({
		path: doc.path,
		content: doc.sections
			.map((s) => `## ${s.n}. ${s.want} (fixture heading)\n\nBody.\n`)
			.join("\n"),
	}));
}

describe("checkStandards", () => {
	test("a complete fixture passes", () => {
		expect(checkStandards(fullFixture())).toEqual({ ok: true });
	});

	test("files outside the required set are ignored", () => {
		const files = [...fullFixture(), { path: "docs/notes.md", content: "whatever\n" }];
		expect(checkStandards(files)).toEqual({ ok: true });
	});

	test("a missing file is rejected with file:line", () => {
		const dropped = REQUIRED_DOCS[0]?.path ?? "";
		const result = checkStandards(fullFixture().filter((f) => f.path !== dropped));
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toContain(`${dropped}:1`);
			expect(result.reason).toMatch(/:\d+:/);
		}
	});

	test("an empty file counts as missing", () => {
		const files = fullFixture().map((f) =>
			f.path === (REQUIRED_DOCS[1]?.path ?? "") ? { ...f, content: "\n" } : f,
		);
		const result = checkStandards(files);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain(`${REQUIRED_DOCS[1]?.path ?? ""}:1`);
	});

	test("a missing section is rejected with file:line naming the section", () => {
		const target = REQUIRED_DOCS[0];
		if (target === undefined) throw new Error("fixture doc 0 missing");
		const missing = target.sections[2];
		if (missing === undefined) throw new Error("fixture section 2 missing");
		const files = fullFixture().map((f) =>
			f.path === target.path
				? {
						...f,
						content: target.sections
							.filter((s) => s.n !== missing.n)
							.map((s) => `## ${s.n}. ${s.want} (fixture heading)\n\nBody.\n`)
							.join("\n"),
					}
				: f,
		);
		const result = checkStandards(files);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toContain(target.path);
			expect(result.reason).toMatch(/:\d+:/);
			expect(result.reason).toContain(`## ${missing.n}.`);
			expect(result.reason).toContain(missing.want);
		}
	});

	test("a renamed heading that drops the keyword is rejected", () => {
		const target = REQUIRED_DOCS[2];
		if (target === undefined) throw new Error("fixture doc 2 missing");
		const files = fullFixture().map((f) =>
			f.path === target.path
				? { ...f, content: f.content.replace(target.sections[0]?.want ?? "", "unrelated words") }
				: f,
		);
		const result = checkStandards(files);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain(target.path);
	});
});
