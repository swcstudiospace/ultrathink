// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendSessionTransition,
	latestTransitionMs,
	readSessionTransitions,
	replaySessionStatus,
	SESSION_TRANSITIONS_FILE,
} from "./session-transitions.ts";

function freshDir(): string {
	return mkdtempSync(join(tmpdir(), "session-transitions-"));
}

describe("session transition ledger (ULTRATHINK-59)", () => {
	test("a full answer/plan cycle replays to the session's final status", () => {
		const dir = freshDir();
		expect(appendSessionTransition(dir, { to: "needs-model", event: "run-started" })).toBe(true);
		expect(
			appendSessionTransition(dir, {
				to: "needs-model",
				event: "model-requested",
				evidence: "2 pending model request(s)",
				questions: [
					{ key: "a".repeat(32), stage: "uplift" },
					{
						key: "b".repeat(32),
						stage: "graph",
						nodeId: "n1",
						nodeKind: "task",
						nodeTitle: "Build",
					},
				],
			}),
		).toBe(true);
		expect(
			appendSessionTransition(dir, {
				to: "planned",
				event: "plan-checked",
				evidence: "plan record /state/sessions/s.json",
			}),
		).toBe(true);

		const entries = readSessionTransitions(dir);
		expect(entries.map((e) => e.seq)).toEqual([1, 2, 3]);
		expect(entries.map((e) => e.from)).toEqual([null, "needs-model", "needs-model"]);
		expect(entries.map((e) => e.to)).toEqual(["needs-model", "needs-model", "planned"]);
		// The continuum phases: active on start, gated on the model request
		// (its questions ride the entry), landed on the checked plan.
		expect(entries.map((e) => e.phase)).toEqual(["active", "gated", "landed"]);
		expect(entries[1]?.questions?.[1]).toEqual({
			key: "b".repeat(32),
			stage: "graph",
			nodeId: "n1",
			nodeKind: "task",
			nodeTitle: "Build",
		});
		expect(replaySessionStatus(entries)).toBe("planned");
		expect(latestTransitionMs(entries)).toBe(Date.parse(entries[2]?.at ?? ""));
	});

	test("an invalid verdict lands with its check errors as evidence", () => {
		const dir = freshDir();
		appendSessionTransition(dir, { to: "needs-model", event: "run-started" });
		appendSessionTransition(dir, {
			to: "invalid",
			event: "plan-checked",
			evidence: "graph has no root; node n2 unreachable",
		});
		const entries = readSessionTransitions(dir);
		expect(replaySessionStatus(entries)).toBe("invalid");
		expect(entries.at(-1)?.phase).toBe("landed");
		expect(entries.at(-1)?.evidence).toContain("no root");
	});

	test("a skipped plan lands with the skip reason", () => {
		const dir = freshDir();
		appendSessionTransition(dir, { to: "needs-model", event: "run-started" });
		appendSessionTransition(dir, {
			to: "skipped",
			event: "plan-skipped",
			evidence: "thinking off for this workspace",
		});
		expect(replaySessionStatus(readSessionTransitions(dir))).toBe("skipped");
	});

	test("a missing ledger is empty and replays to undefined", () => {
		const dir = freshDir();
		expect(readSessionTransitions(dir)).toEqual([]);
		expect(replaySessionStatus([])).toBeUndefined();
		expect(latestTransitionMs([])).toBeUndefined();
	});

	test("a torn final line is skipped and the intact entries still replay", () => {
		const dir = freshDir();
		appendSessionTransition(dir, { to: "needs-model", event: "run-started" });
		const path = join(dir, SESSION_TRANSITIONS_FILE);
		writeFileSync(path, `${readFileSync(path, "utf8")}{"seq":2,"to":"planned","eve`);
		const entries = readSessionTransitions(dir);
		expect(entries).toHaveLength(1);
		expect(replaySessionStatus(entries)).toBe("needs-model");
	});

	test("appending to an unwritable directory reports false instead of throwing", () => {
		expect(
			appendSessionTransition(join(freshDir(), "does-not-exist", "deeper"), {
				to: "planned",
				event: "plan-checked",
			}),
		).toBe(false);
	});
});
