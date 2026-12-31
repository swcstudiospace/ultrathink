// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The prompt store (ULTRATHINK-163): URL resolution order, the kill
 * switch, row building from a session record, and the never-throws
 * recording discipline, all against a fake database seam; no live
 * database in tests.
 */
import { describe, expect, test } from "bun:test";
import type { SessionRecord } from "../../../src/claude/state.ts";
import {
	createPromptStore,
	type PromptRecordRow,
	type PromptStoreDb,
	promptDbEnabled,
	promptRecordFromSession,
	recordJournalSessionPrompt,
	resolvePromptDbUrl,
} from "./prompt-store.ts";

function fakeDb(fail = false) {
	const rows: PromptRecordRow[] = [];
	const db: PromptStoreDb = {
		async insertPromptRecord(row) {
			if (fail) throw new Error("db down");
			rows.push(row);
		},
		close() {
			return undefined;
		},
	};
	return { db, rows };
}

const RECORD = {
	sessionId: "11111111-2222-3333-4444-555555555555",
	at: Date.parse("2026-12-29T00:00:00.000Z"),
	engine: "claude:claude-sonnet-5-5",
	host: "grokbot",
	result: {
		xml: "<ULTRATHINK_SPEC/>",
		original: "make it so",
		root: "ULTRATHINK_SPEC",
		source: "llm",
	},
	graph: { nodes: [{ id: "n1" }] },
} as unknown as SessionRecord;

describe("resolvePromptDbUrl", () => {
	test("dedicated override wins, then env, then the substrate env file", () => {
		const readFile = () => "SUBSTRATE_PG_URL=postgres://file/db\n";
		expect(
			resolvePromptDbUrl(
				{
					ULTRATHINK_PROMPT_PG_URL: "postgres://dedicated/db",
					SUBSTRATE_PG_URL: "postgres://env/db",
				},
				readFile,
			),
		).toBe("postgres://dedicated/db");
		expect(resolvePromptDbUrl({ SUBSTRATE_PG_URL: "postgres://env/db" }, readFile)).toBe(
			"postgres://env/db",
		);
		expect(resolvePromptDbUrl({}, readFile)).toBe("postgres://file/db");
	});

	test("an unreadable substrate env file resolves to undefined, silently", () => {
		expect(
			resolvePromptDbUrl({}, () => {
				throw new Error("EACCES");
			}),
		).toBeUndefined();
	});

	test("quoted values in the substrate env file are unquoted", () => {
		expect(resolvePromptDbUrl({}, () => 'export SUBSTRATE_PG_URL="postgres://q/db"\n')).toBe(
			"postgres://q/db",
		);
	});
});

describe("promptDbEnabled / createPromptStore", () => {
	test('the kill switch is exact "0"; anything else stays on', () => {
		expect(promptDbEnabled({ ULTRATHINK_PROMPT_DB: "0" })).toBe(false);
		expect(promptDbEnabled({ ULTRATHINK_PROMPT_DB: "1" })).toBe(true);
		expect(promptDbEnabled({})).toBe(true);
	});

	test("disabled or unresolvable means no store", () => {
		const { db } = fakeDb();
		expect(createPromptStore({ ULTRATHINK_PROMPT_DB: "0" }, db)).toBeUndefined();
		expect(createPromptStore({}, undefined)).toBeUndefined();
	});
});

describe("promptRecordFromSession", () => {
	test("builds the full row from meta + record", () => {
		const row = promptRecordFromSession({
			sessionId: RECORD.sessionId,
			verdict: "planned",
			original: "make it so",
			record: RECORD,
			source: "engine",
		});
		expect(row).toMatchObject({
			sessionId: RECORD.sessionId,
			createdAt: "2026-12-29T00:00:00.000Z",
			originalPrompt: "make it so",
			upliftedSpec: "<ULTRATHINK_SPEC/>",
			verdict: "planned",
			host: "grokbot",
			engine: "claude:claude-sonnet-5-5",
			source: "engine",
		});
		expect(row?.graphPayload).toEqual({ nodes: [{ id: "n1" }] });
	});

	test("falls back to the record's own original; no original anywhere is no row", () => {
		expect(
			promptRecordFromSession({
				sessionId: "s",
				verdict: "invalid",
				record: RECORD,
				source: "backfill",
			})?.originalPrompt,
		).toBe("make it so");
		expect(
			promptRecordFromSession({ sessionId: "s", verdict: "invalid", source: "engine" }),
		).toBeUndefined();
	});
});

describe("promptRecordFromSession timestamps", () => {
	test("no trustworthy record timestamp is no row (an invented now would defeat dedupe)", () => {
		expect(
			promptRecordFromSession({
				sessionId: "s",
				verdict: "planned",
				original: "x",
				source: "engine",
			}),
		).toBeUndefined();
		expect(
			promptRecordFromSession({
				sessionId: "s",
				verdict: "planned",
				original: "x",
				record: { ...RECORD, at: Number.NaN },
				source: "engine",
			}),
		).toBeUndefined();
	});
});

describe("recordJournalSessionPrompt", () => {
	test("a malformed connection string resolves false, never throws (F-30)", async () => {
		await expect(
			recordJournalSessionPrompt({
				stateDir: "/nonexistent",
				sessionId: "s",
				verdict: "planned",
				env: { ULTRATHINK_PROMPT_PG_URL: "://not a url" },
			}),
		).resolves.toBe(false);
	});
});

describe("store.record", () => {
	test("a landed insert resolves true; a database failure resolves false and never throws", async () => {
		const good = fakeDb();
		const store = createPromptStore({}, good.db);
		const row = promptRecordFromSession({
			sessionId: "s",
			verdict: "planned",
			original: "x",
			record: RECORD,
			source: "engine",
		}) as PromptRecordRow;
		expect(await store?.record(row)).toBe(true);
		expect(good.rows).toHaveLength(1);
		const bad = fakeDb(true);
		const badStore = createPromptStore({}, bad.db);
		expect(await badStore?.record(row)).toBe(false);
	});
});
