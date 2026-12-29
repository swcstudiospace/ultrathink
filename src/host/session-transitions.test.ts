// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

	test("a forged line that fails validation is skipped like a torn one (PR #708 F-2/F-7)", () => {
		const dir = freshDir();
		appendSessionTransition(dir, { to: "needs-model", event: "run-started", at: new Date(1000) });
		// A hand-written line claiming an arbitrary status with a far-future
		// timestamp: not a status the enum knows, so it can never steer a replay.
		appendFileSync(
			join(dir, SESSION_TRANSITIONS_FILE),
			`${JSON.stringify({ seq: 999, at: "2999-01-01T00:00:00.000Z", from: null, to: "approved", phase: "landed", event: "plan-checked" })}\n`,
		);
		// A parseable line missing its phase is likewise not an entry.
		appendFileSync(
			join(dir, SESSION_TRANSITIONS_FILE),
			`${JSON.stringify({ seq: 1000, at: "2999-01-01T00:00:00.000Z", from: null, to: "planned", event: "plan-checked" })}\n`,
		);
		const entries = readSessionTransitions(dir);
		expect(entries).toHaveLength(1);
		expect(replaySessionStatus(entries)).toBe("needs-model");
		expect(latestTransitionMs(entries)).toBe(1000);
	});

	test("an append after a torn final line lands intact on its own line (PR #708 F-1)", () => {
		const dir = freshDir();
		appendSessionTransition(dir, { to: "needs-model", event: "run-started", at: new Date(1000) });
		// A crash mid-append leaves a fragment with no terminator.
		appendFileSync(join(dir, SESSION_TRANSITIONS_FILE), '{"seq":2,"to":"planned');
		expect(
			appendSessionTransition(dir, {
				to: "planned",
				event: "plan-checked",
				evidence: "plan record x",
				at: new Date(2000),
			}),
		).toBe(true);
		const entries = readSessionTransitions(dir);
		expect(entries.map((e) => e.seq)).toEqual([1, 2]);
		expect(entries.at(-1)?.from).toBe("needs-model");
		expect(replaySessionStatus(entries)).toBe("planned");
	});

	test("a meta left ahead by a failed append is recovered into the chain (PR #708 F-13)", () => {
		const dir = freshDir();
		appendSessionTransition(dir, { to: "needs-model", event: "run-started", at: new Date(1000) });
		// The plan-checked append failed after its meta write landed:
		// the meta records planned, stamped after the ledger tail.
		writeFileSync(
			join(dir, "meta.json"),
			`${JSON.stringify({ sessionId: "s", status: "planned", updatedAt: 2000 })}\n`,
		);
		// The next run's first append records the recovery before its own
		// entry, so the from-chain never skips the planned transition.
		appendSessionTransition(dir, { to: "needs-model", event: "run-started", at: new Date(3000) });
		const entries = readSessionTransitions(dir);
		expect(entries.map((e) => e.event)).toEqual(["run-started", "meta-recovery", "run-started"]);
		expect(entries.map((e) => e.seq)).toEqual([1, 2, 3]);
		expect(entries[1]?.from).toBe("needs-model");
		expect(entries[1]?.to).toBe("planned");
		expect(entries[1]?.evidence).toContain("recovered");
		expect(entries[2]?.from).toBe("planned");
		// And when the incoming entry itself records the meta's status
		// (the healthy sequence), no recovery entry is written.
		const dir2 = freshDir();
		appendSessionTransition(dir2, { to: "needs-model", event: "run-started", at: new Date(1000) });
		writeFileSync(
			join(dir2, "meta.json"),
			`${JSON.stringify({ sessionId: "s", status: "planned", updatedAt: 2000 })}\n`,
		);
		appendSessionTransition(dir2, {
			to: "planned",
			event: "plan-checked",
			at: new Date(2000),
		});
		expect(readSessionTransitions(dir2).map((e) => e.event)).toEqual([
			"run-started",
			"plan-checked",
		]);
	});

	test("gated questions are projected to their declared fields at write time (PR #708 F-5)", () => {
		const dir = freshDir();
		const wide = {
			key: "k".repeat(32),
			stage: "graph",
			nodeId: "n1",
			prompt: "the full prompt text must not reach the ledger",
			answer: "nor an answer",
		};
		appendSessionTransition(dir, {
			to: "needs-model",
			event: "model-requested",
			questions: [wide as never],
			at: new Date(1000),
		});
		const raw = readFileSync(join(dir, SESSION_TRANSITIONS_FILE), "utf8");
		expect(raw).not.toContain("the full prompt text");
		expect(raw).not.toContain("nor an answer");
		expect(readSessionTransitions(dir)[0]?.questions).toEqual([
			{ key: "k".repeat(32), stage: "graph", nodeId: "n1" },
		]);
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
