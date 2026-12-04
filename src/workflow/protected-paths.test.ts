// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ALLOWED_PROTECTED_PATH_WRITERS,
	ProtectedPathError,
	ProtectedPaths,
} from "./protected-paths.ts";

const NOW = "2026-12-04T00:00:00.000Z";

/** The protected paths of the deny-by-default map, repo-relative. */
const PROTECTED: readonly string[] = [
	".planning/STATE.md",
	".planning/ROADMAP.md",
	".planning/phases/146-snapshot-bus/146-PLAN.md",
	".git/config",
	"scripts/security-gate.ts",
];

describe("protected paths", () => {
	test.each(PROTECTED)("refuses a foreign write to %s with typed PROTECTED_PATH", (path) => {
		const gate = new ProtectedPaths({ now: () => NOW });
		const root = mkdtempSync(join(tmpdir(), "protected-paths-"));
		try {
			const target = join(root, path);
			let thrown: unknown;
			try {
				gate.writeProtectedFile(target, "stray\n", "foreign-layer");
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(ProtectedPathError);
			expect((thrown as ProtectedPathError).code).toBe("PROTECTED_PATH");
			expect((thrown as ProtectedPathError).path).toBe(target);
			expect((thrown as ProtectedPathError).writer).toBe("foreign-layer");
			expect(existsSync(target)).toBe(false);
			expect(gate.refusals()).toEqual([{ path: target, writer: "foreign-layer", at: NOW }]);
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});

	test("every protected path stays protected for an unknown writer", () => {
		const gate = new ProtectedPaths({ now: () => NOW });
		for (const path of PROTECTED) {
			expect(() => gate.assertWritable(path, "any-layer")).toThrow(ProtectedPathError);
		}
		expect(gate.refusals()).toHaveLength(PROTECTED.length);
	});

	test("legit writes pass through the allowlisted single sources", () => {
		expect([...ALLOWED_PROTECTED_PATH_WRITERS].sort()).toEqual([
			"closeout",
			"generate-state",
			"snapshot-bus",
		]);
		const gate = new ProtectedPaths({ now: () => NOW });
		const root = mkdtempSync(join(tmpdir(), "protected-paths-"));
		try {
			const closeoutTarget = join(
				root,
				".planning",
				"phases",
				"146-snapshot-bus",
				"146-SUMMARY.md",
			);
			gate.writeProtectedFile(closeoutTarget, "closed\n", "closeout");
			expect(readFileSync(closeoutTarget, "utf8")).toBe("closed\n");
			const stateTarget = join(root, ".planning", "STATE.md");
			gate.writeProtectedFile(stateTarget, "state\n", "generate-state");
			gate.writeProtectedFile(stateTarget, "state via bus\n", "snapshot-bus");
			expect(readFileSync(stateTarget, "utf8")).toBe("state via bus\n");
			expect(gate.refusals()).toEqual([]);
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});

	test("non-protected paths stay writable by any layer", () => {
		const gate = new ProtectedPaths({ now: () => NOW });
		const root = mkdtempSync(join(tmpdir(), "protected-paths-"));
		try {
			const target = join(root, "notes", "scratch.md");
			gate.writeProtectedFile(target, "anyone\n", "foreign-layer");
			expect(readFileSync(target, "utf8")).toBe("anyone\n");
			expect(gate.refusals()).toEqual([]);
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});

	test.each(PROTECTED)("isProtectedPath spots %s", (path) => {
		expect(new ProtectedPaths().isProtectedPath(path)).toBe(true);
	});

	test("isProtectedPath leaves ordinary paths alone", () => {
		const gate = new ProtectedPaths();
		for (const path of ["notes.md", "src/workflow/phase-loop.ts", "scripts/generate-state.ts"]) {
			expect(gate.isProtectedPath(path)).toBe(false);
		}
	});
});
