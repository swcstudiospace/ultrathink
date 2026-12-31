// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sessionRecordPath, type SessionRecord } from "../../../src/claude/state.ts";
import { journalDir, readMeta, writeMeta } from "../../../src/host/grokbot.ts";
import type { PlanResponse } from "../../../src/host/plan.ts";
import {
	type JournalOptions,
	abandonSession,
	resumeDegradedSession,
	sessionStatus,
} from "./journal.ts";

const PROMPT =
	"Build a small TypeScript CLI that converts CSV files to JSON with streaming support, tests and a README.";
const dirs: string[] = [];
const tmp = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "ut-journal-abandon-"));
	dirs.push(dir);
	return dir;
};
afterAll(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const opts = (stateDir: string): JournalOptions => ({
	stateDir,
	maxPromptChars: 4000,
	maxAnswerChars: 200_000,
});

const STEPS = "1. one\n2. two\n3. three\n4. four\n5. five";
function record(sessionId: string, degraded: string[]): SessionRecord {
	const nodes = Array.from({ length: 6 }, (_, i) => {
		const id = `n${i + 1}`;
		const isDegraded = degraded.includes(`fill:${id}`);
		return {
			id,
			title: `Node ${i + 1}`,
			kind: i === 0 ? "understand" : i === 5 ? "synthesize" : "generate",
			question: `Question ${i + 1}?`,
			dependsOn: i === 0 ? [] : [`n${i}`],
			...(isDegraded ? { degraded: true } : { thinking: STEPS, conclusion: `conclusion ${id}` }),
		};
	});
	return {
		sessionId,
		at: Date.now(),
		result: { source: "llm", root: "BUILD", original: PROMPT, xml: "<x/>", attempts: 1 },
		degraded,
		graph: { goal: "Ship it", nodes },
	} as unknown as SessionRecord;
}

function seed(stateDir: string, sessionId: string, degraded: string[]): void {
	writeMeta(journalDir(stateDir, sessionId), {
		sessionId,
		original: PROMPT,
		status: "needs-model",
	});
	const path = sessionRecordPath(stateDir, sessionId);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(record(sessionId, degraded), null, 2)}\n`);
}

describe("ultrathink_abandon (client-session abandon verb)", () => {
	test("marks a needs-model session abandoned and status reads report it", () => {
		const stateDir = join(tmp(), "state");
		const sessionId = randomUUID();
		seed(stateDir, sessionId, ["fill:n2", "think"]);
		const abandoned = abandonSession(opts(stateDir), { sessionId });
		expect(abandoned).toMatchObject({ ok: true, data: { sessionId, status: "abandoned" } });
		expect(readMeta(journalDir(stateDir, sessionId))?.status).toBe("abandoned");
		expect(sessionStatus(opts(stateDir), { sessionId })).toMatchObject({
			ok: true,
			data: { status: "abandoned" },
		});
		// Idempotent: a second abandon answers the same view.
		expect(abandonSession(opts(stateDir), { sessionId })).toMatchObject({
			ok: true,
			data: { status: "abandoned" },
		});
	});

	test("a finished session keeps its verdict; an unknown session is not_found", () => {
		const stateDir = join(tmp(), "state");
		const sessionId = randomUUID();
		seed(stateDir, sessionId, []);
		writeMeta(journalDir(stateDir, sessionId), {
			sessionId,
			original: PROMPT,
			status: "planned",
		});
		expect(abandonSession(opts(stateDir), { sessionId })).toMatchObject({
			ok: true,
			data: { status: "planned" },
		});
		expect(abandonSession(opts(stateDir), { sessionId: randomUUID() })).toMatchObject({
			ok: false,
			code: "not_found",
		});
	});
});

describe("resumeDegradedSession (ULTRATHINK-75)", () => {
	test("a complete record is not re-run", async () => {
		const stateDir = join(tmp(), "state");
		const sessionId = randomUUID();
		seed(stateDir, sessionId, []);
		const result = await resumeDegradedSession(opts(stateDir), { sessionId });
		expect(result).toMatchObject({
			ok: true,
			data: { sessionId, degraded: [], resumed: false },
		});
	});

	test("a degraded record re-runs fill-only against its skeleton and the completed record supersedes it", async () => {
		const stateDir = join(tmp(), "state");
		const sessionId = randomUUID();
		seed(stateDir, sessionId, ["fill:n2", "fill:n3", "think"]);
		const completingPlan = async (
			_request: { session_id?: string },
			_env: Record<string, string | undefined>,
			options: { stateDir?: string },
		): Promise<PlanResponse> => {
			// The fill-only re-run: the same record with every degraded fill landed.
			const path = sessionRecordPath(options.stateDir ?? stateDir, sessionId);
			writeFileSync(path, `${JSON.stringify(record(sessionId, []), null, 2)}\n`);
			return { context: "plan", statePath: path };
		};
		const result = await resumeDegradedSession(
			{ ...opts(stateDir), plan: completingPlan as never },
			{ sessionId },
		);
		expect(result).toMatchObject({
			ok: true,
			data: {
				sessionId,
				degraded: ["fill:n2", "fill:n3", "think"],
				resumed: true,
				status: "planned",
			},
		});
		expect(readMeta(journalDir(stateDir, sessionId))?.status).toBe("planned");
	});
});
