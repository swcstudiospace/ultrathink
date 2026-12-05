// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { evaluatePatch, patchHash, parsePatch } from "./patch-policy.ts";

function diffFor(path: string, added: string[], removed: string[] = [], extra = ""): string {
	return [
		`diff --git a/${path} b/${path}`,
		...extra.split("\n").filter(Boolean),
		`--- a/${path}`,
		`+++ b/${path}`,
		"@@ -1,1 +1,1 @@",
		...removed.map((line) => `-${line}`),
		...added.map((line) => `+${line}`),
		"",
	].join("\n");
}

describe("evaluatePatch", () => {
	test("an in-scope minimal fix passes and is hashed stably", () => {
		const patch = diffFor("src/x.ts", ["sink(validate(req.body));"], ["sink(req.body);"]);
		const result = evaluatePatch({ patch, prFiles: ["src/x.ts"] });
		expect(result.ok).toBe(true);
		expect(result.changedLines).toBe(2);
		expect(result.patchHash).toBe(patchHash(patch));
		expect(parsePatch(patch)[0]?.path).toBe("src/x.ts");
	});

	test("deny paths hold even inside PR scope", () => {
		for (const path of [
			".github/workflows/ci.yml",
			"package.json",
			"bun.lock",
			"db/migrations/001.sql",
			".env.local",
			"CODEOWNERS",
		]) {
			const result = evaluatePatch({ patch: diffFor(path, ["x"]), prFiles: [path] });
			expect(result.ok, path).toBe(false);
		}
	});

	test("out-of-scope files, deletions, renames, and new non-test files are rejected", () => {
		expect(evaluatePatch({ patch: diffFor("src/other.ts", ["x"]), prFiles: ["src/x.ts"] }).ok).toBe(
			false,
		);
		const deleted = diffFor("src/x.ts", [], ["gone"], "deleted file mode 100644");
		expect(evaluatePatch({ patch: deleted, prFiles: ["src/x.ts"] }).reasons.join(" ")).toContain(
			"deletions",
		);
		const created = diffFor("src/new.ts", ["export const x = 1;"], [], "new file mode 100644");
		expect(evaluatePatch({ patch: created, prFiles: ["src/new.ts"] }).reasons.join(" ")).toContain(
			"new non-test files",
		);
		const newTest = diffFor("src/x.test.ts", ["test('x', () => {});"], [], "new file mode 100644");
		expect(evaluatePatch({ patch: newTest, prFiles: ["src/x.ts"] }).ok).toBe(true);
	});

	test("test weakening is rejected in both directions", () => {
		const removed = evaluatePatch({
			patch: diffFor("src/x.test.ts", ["const y = 2;"], ["expect(x).toBe(1);"]),
			prFiles: ["src/x.ts", "src/x.test.ts"],
		});
		expect(removed.reasons.join(" ")).toContain("test weakening");
		const skipped = evaluatePatch({
			patch: diffFor("src/x.test.ts", ["test.skip('later', () => {});"]),
			prFiles: ["src/x.ts", "src/x.test.ts"],
		});
		expect(skipped.ok).toBe(false);
	});

	test("per-round and cumulative caps bind", () => {
		const many = Array.from({ length: 401 }, (_, i) => `line ${i}`);
		expect(evaluatePatch({ patch: diffFor("src/x.ts", many), prFiles: ["src/x.ts"] }).ok).toBe(
			false,
		);
		const small = diffFor("src/x.ts", ["one"]);
		expect(
			evaluatePatch({ patch: small, prFiles: ["src/x.ts"], cumulativeLines: 1000 }).reasons.join(
				" ",
			),
		).toContain("cumulative lines");
	});
});
