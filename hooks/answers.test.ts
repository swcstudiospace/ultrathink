// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAnchorKey, sessionsLexical, withOriginSeal } from "../src/claude/origin-seal.ts";
import { sessionPath, type SessionRecord, writeSession } from "../src/claude/state.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("answering leaves a record whose seal no longer verifies untouched and says why", async () => {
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

	const statePath = sessionPath(stateDir, "s1");
	const before = readFileSync(statePath, "utf8");
	const xmlPath = statePath.replace(/\.json$/, ".xml");
	writeFileSync(xmlPath, "<KEPT/>\n");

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
		stdout: "pipe",
		stderr: "ignore",
	});
	const printed = await new Response(proc.stdout).text();
	expect(await proc.exited).toBe(0);

	expect(printed).toContain("answers not recorded");
	expect(readFileSync(statePath, "utf8")).toBe(before);
	expect(readFileSync(xmlPath, "utf8")).toBe("<KEPT/>\n");
});
