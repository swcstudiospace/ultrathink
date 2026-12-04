// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkStateText, checkStateRoot } from "./check-state.ts";

const FRESH = `---
milestone: v1.29
status: completed
---

# Project State
`;

describe("checkStateText", () => {
	test("identical committed and regenerated STATE is fresh", () => {
		expect(checkStateText(FRESH, FRESH)).toEqual({ diff: "", ok: true });
	});

	test("planted staleness fails with the differing lines shown as a diff", () => {
		const stale = FRESH.replace("status: completed", "status: planning");
		const result = checkStateText(stale, FRESH);
		expect(result.ok).toBe(false);
		expect(result.diff).toContain("-status: planning");
		expect(result.diff).toContain("+status: completed");
	});

	test("a missing committed STATE fails and says so in the diff", () => {
		const result = checkStateText(null, FRESH);
		expect(result.ok).toBe(false);
		expect(result.diff).toContain("missing");
	});
});

describe("check-state CLI (checkStateRoot)", () => {
	test("a fresh committed STATE passes; editing it makes the check fail", () => {
		const root = mkdtempSync(join(tmpdir(), "u8-check-"));
		try {
			spawnSync("git", ["init", "-q"], { cwd: root });
			const fsmDir = join(root, ".planning", "fsm");
			mkdirSync(fsmDir, { recursive: true });
			writeFileSync(
				join(fsmDir, "v1.29.json"),
				JSON.stringify({
					lastActivity: "2026-12-02",
					lastUpdated: "2026-12-02T04:00:00.000Z",
					milestone: "v1.29",
					phases: [{ phase: "132-lifecycle", state: "complete" }],
					status: "completed",
				}),
				"utf8",
			);
			writeFileSync(join(root, "a.txt"), "x\n", "utf8");
			spawnSync("git", ["add", "."], { cwd: root });
			spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], {
				cwd: root,
			});
			const generate = spawnSync(
				"bun",
				[join(import.meta.dir, "generate-state.ts"), "--root", root],
				{ encoding: "utf8" },
			);
			expect(generate.status).toBe(0);
			expect(checkStateRoot(root).ok).toBe(true);

			const statePath = join(root, ".planning", "STATE.md");
			writeFileSync(
				statePath,
				readFileSync(statePath, "utf8").replace("status: completed", "status: planning"),
				"utf8",
			);
			const stale = checkStateRoot(root);
			expect(stale.ok).toBe(false);
			expect(stale.diff).toContain("-status: planning");
			expect(stale.diff).toContain("+status: completed");
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});
});
