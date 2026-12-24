// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAnchorKey, sessionsLexical, withOriginSeal } from "../src/claude/origin-seal.ts";
import { readSession, sessionPath, type SessionRecord, writeSession } from "../src/claude/state.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("answering prunes an unverified record to only the live answers", async () => {
	const root = mkdtempSync(join(tmpdir(), "ut-answers-"));
	dirs.push(root);
	const stateDir = join(root, "state");
	const record: SessionRecord = {
		sessionId: "s1",
		at: 1,
		kickedOff: false,
		result: {
			xml: "<BUILD_PROMPT>\n<SCOPE>sealed scope</SCOPE>\n</BUILD_PROMPT>",
			original: "x",
			root: "BUILD_PROMPT",
			source: "llm",
		},
	};
	writeSession(stateDir, record);
	ensureAnchorKey(sessionsLexical(stateDir), false);
	const sealed = withOriginSeal(record, "s1", stateDir);
	// A later writer changes the spec without re-stamping, as `track complete` does.
	writeSession(stateDir, {
		...sealed,
		result: { ...sealed.result, xml: sealed.result.xml.replace("sealed scope", "tracked scope") },
		clarifications: [
			{
				id: "q1",
				question: "Which cache?",
				answer: "none",
				header: "Cache",
				why: "w",
				options: [],
				blocking: false,
			},
		],
	});

	// Forge the stored identity fields the prune rebuild must not trust.
	const tamperedPath = sessionPath(stateDir, "s1");
	const tampered = JSON.parse(readFileSync(tamperedPath, "utf8")) as Record<string, unknown>;
	tampered.sessionId = "forged";
	tampered.at = 42;
	writeFileSync(tamperedPath, JSON.stringify(tampered));
	const before = Date.now();

	const proc = Bun.spawn([process.execPath, join(import.meta.dir, "answers.ts")], {
		cwd: root,
		env: { PATH: process.env.PATH, HOME: root, ULTRATHINK_STATE_DIR: stateDir },
		stdin: new TextEncoder().encode(
			JSON.stringify({
				session_id: "s1",
				tool_name: "AskUserQuestion",
				tool_input: { questions: [{ question: "Which database?", options: [] }] },
				tool_response: { answers: { "Which database?": "Postgres" } },
			}),
		),
		stdout: "ignore",
		stderr: "ignore",
	});
	expect(await proc.exited).toBe(0);

	const xml = readFileSync(sessionPath(stateDir, "s1").replace(/\.json$/, ".xml"), "utf8");
	expect(xml).not.toContain("tracked scope");
	expect(xml).not.toContain("sealed scope");
	expect(xml).toContain("Postgres");
	const saved = readSession(stateDir, "s1");
	expect(saved?.result.xml).not.toContain("tracked scope");
	expect(saved?.clarifications?.map((c) => c.answer)).toEqual(["Postgres"]);
	expect(saved?.originSeal).toBeUndefined();
	// Tampered top-level/result fields do not survive a prune rebuild.
	expect(saved?.sessionId).toBe("s1");
	expect(saved?.at).toBeGreaterThanOrEqual(before);
	expect(saved?.kickedOff).toBeUndefined();
	expect(saved?.result.original).toBe("");
	expect(saved?.result.root).toBe("");
	expect(saved?.result.source).toBe("fallback");
});
