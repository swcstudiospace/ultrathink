// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSession } from "../../../src/claude/state.ts";
import type { SessionRecord } from "../../../src/claude/state.ts";
import { type JournalMeta, journalDir, writeMeta } from "../../../src/host/grokbot.ts";
import { appendSessionTransition } from "../../../src/host/session-transitions.ts";
import { FALLBACK_GRAPH } from "../../../src/think/types.ts";
import type { ThoughtGraph } from "../../../src/think/types.ts";
import { redactText } from "../../../src/teach/redact.ts";
import {
	GOAL_MAX_CHARS,
	listSessions,
	newestPlannedSessionId,
	sessionVisibleTo,
} from "./sessions.ts";

const dirs: string[] = [];
const tmp = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "ut-sessions-"));
	dirs.push(dir);
	return dir;
};
afterAll(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = 1_800_000_000_000;
const SECRET_PROMPT = "SECRET-PROMPT-BODY please do the thing\nsecond line of the prompt";
const SECRET_ERROR = "SECRET-ERROR-TEXT from the provider";
const SECRET_SPEC = "SECRET-SPEC-XML";

/** Sets both timestamps so the directory scan order matches the timestamps the files carry. */
function touch(path: string, ms: number): void {
	utimesSync(path, ms / 1000, ms / 1000);
}

/** `jobs/<id>.json` exactly as the headless planner persists it. */
function writeJob(
	stateDir: string,
	sessionId: string,
	status: string,
	updatedAt: number,
	error?: string,
): void {
	mkdirSync(join(stateDir, "jobs"), { recursive: true });
	const path = join(stateDir, "jobs", `${sessionId}.json`);
	const body = {
		sessionId,
		runId: randomUUID(),
		status,
		createdAt: updatedAt - 1000,
		updatedAt,
		...(error === undefined ? {} : { error }),
		usage: { calls: 3, inputTokens: 100, outputTokens: 50 },
		promptSha256: "0".repeat(64),
	};
	writeFileSync(path, `${JSON.stringify(body)}\n`);
	touch(path, updatedAt);
}

/** `journal/<id>/meta.json` through the real writer, then pinned to a known timestamp. */
function writeClient(
	stateDir: string,
	sessionId: string,
	status: JournalMeta["status"] | string,
	updatedAt: number,
	original = SECRET_PROMPT,
): void {
	const dir = journalDir(stateDir, sessionId);
	writeMeta(dir, { sessionId, original, cwd: "/work", status: status as JournalMeta["status"] });
	const path = join(dir, "meta.json");
	writeFileSync(
		path,
		`${JSON.stringify({ sessionId, original, cwd: "/work", status, updatedAt }, null, 2)}\n`,
	);
	touch(path, updatedAt);
}

function graph(goal: string, count = 3): ThoughtGraph {
	return {
		goal,
		nodes: Array.from({ length: count }, (_, i) => ({
			id: `n${i + 1}`,
			title: `Node ${i + 1}`,
			kind: "decompose" as const,
			question: `Question ${i + 1}?`,
			dependsOn: [],
		})),
	};
}

/** `sessions/<id>.json` through the real writer, then pinned to a known timestamp. */
function writeRecord(
	stateDir: string,
	sessionId: string,
	at: number,
	options: { graph?: ThoughtGraph; original?: string } = {},
): void {
	const record: SessionRecord = {
		sessionId,
		at,
		result: {
			xml: SECRET_SPEC,
			original: options.original ?? SECRET_PROMPT,
			root: "BUILD_PROMPT",
			source: "llm",
		},
		...(options.graph ? { graph: options.graph } : {}),
	};
	writeSession(stateDir, record);
	touch(join(stateDir, "sessions", `${sessionId}.json`), at);
}

describe("listSessions", () => {
	test("a missing state directory and an empty one list nothing", () => {
		const root = tmp();
		expect(listSessions(join(root, "absent"))).toEqual([]);
		expect(listSessions(root)).toEqual([]);
		expect(newestPlannedSessionId(join(root, "absent"))).toBeUndefined();
	});

	test("merges jobs, client journals and plan records newest first", () => {
		const state = tmp();
		const [server, client, running] = [randomUUID(), randomUUID(), randomUUID()];
		writeJob(state, server, "planned", NOW - 1000);
		writeRecord(state, server, NOW - 1000, { graph: graph("Ship the CSV converter", 5) });
		writeClient(state, client, "planned", NOW - 2000);
		writeRecord(state, client, NOW - 2000, { graph: graph("Refactor the parser", 4) });
		writeJob(state, running, "running", NOW);

		const list = listSessions(state);
		expect(list.map((s) => s.sessionId)).toEqual([running, server, client]);
		expect(list[0]).toEqual({
			sessionId: running,
			status: "running",
			mode: "server",
			updatedAt: NOW,
			goal: "",
			nodeCount: 0,
			hasGraph: false,
		});
		expect(list[1]).toEqual({
			sessionId: server,
			status: "planned",
			mode: "server",
			updatedAt: NOW - 1000,
			goal: "Ship the CSV converter",
			nodeCount: 5,
			hasGraph: true,
		});
		expect(list[2]).toEqual({
			sessionId: client,
			status: "planned",
			mode: "client",
			updatedAt: NOW - 2000,
			goal: "Refactor the parser",
			nodeCount: 4,
			hasGraph: true,
		});
	});

	test("a client session's status and timestamp come from its transition ledger, never its file mtimes (ULTRATHINK-60)", () => {
		const state = tmp();
		const id = randomUUID();
		// The meta still reads needs-model and is pinned OLD; the ledger
		// records the session's real path to planned after it.
		writeClient(state, id, "needs-model", 1_000_000);
		const dir = journalDir(state, id);
		appendSessionTransition(dir, {
			to: "needs-model",
			event: "run-started",
			at: new Date(2_000_000),
		});
		appendSessionTransition(dir, {
			to: "planned",
			event: "plan-checked",
			at: new Date(3_000_000),
			evidence: "plan record",
		});
		// Even with the meta file touched far into the future, neither the
		// status nor its timestamp may be derived from the file's mtime.
		touch(join(dir, "meta.json"), 9_999_999_999);
		const listed = listSessions(state);
		const summary = listed.find((entry) => entry.sessionId === id);
		expect(summary?.status).toBe("planned");
		expect(summary?.mode).toBe("client");
		expect(summary?.updatedAt).toBe(3_000_000);
	});

	test("a plan record with neither a job nor a journal is not listed and is never the newest planned session", () => {
		const state = tmp();
		const [recordOnly, served] = [randomUUID(), randomUUID()];
		writeRecord(state, recordOnly, NOW, { original: "Document the CLI" });
		expect(listSessions(state)).toEqual([]);
		expect(newestPlannedSessionId(state)).toBeUndefined();
		// An older served session is still found behind the newer record-only one.
		writeJob(state, served, "planned", NOW - 1000);
		expect(listSessions(state).map((s) => s.sessionId)).toEqual([served]);
		expect(newestPlannedSessionId(state)).toBe(served);
	});

	test("server job statuses are reported as stored", () => {
		const state = tmp();
		const ids: Record<string, string> = {};
		let offset = 0;
		for (const status of ["running", "planned", "failed", "invalid", "skipped", "held"]) {
			ids[status] = randomUUID();
			writeJob(state, ids[status], status, NOW - offset++);
		}
		const list = listSessions(state, { limit: 20 });
		expect(list.map((s) => s.status)).toEqual([
			"running",
			"planned",
			"failed",
			"invalid",
			"skipped",
			"held",
		]);
		expect(list.every((s) => s.mode === "server")).toBe(true);
	});

	test("client statuses follow the planner's result view: unfinished states report running", () => {
		const state = tmp();
		const statuses = ["needs-model", "planned", "invalid", "skipped", "something-else"];
		const ids = statuses.map(() => randomUUID());
		statuses.forEach((status, i) => {
			const id = ids[i];
			if (id === undefined) throw new Error(`no id for status ${status}`);
			writeClient(state, id, status, NOW - i);
		});
		const list = listSessions(state, { limit: 20 });
		expect(list.map((s) => s.status)).toEqual([
			"running",
			"planned",
			"invalid",
			"skipped",
			"running",
		]);
		expect(list.every((s) => s.mode === "client")).toBe(true);
		// The goal of an unplanned client session is the first line of its request, never the whole prompt.
		expect(list[0]?.goal).toBe("SECRET-PROMPT-BODY please do the thing");
	});

	test("a client session without a stored updatedAt falls back to the file time", () => {
		const state = tmp();
		const id = randomUUID();
		const dir = journalDir(state, id);
		mkdirSync(dir, { recursive: true });
		const path = join(dir, "meta.json");
		writeFileSync(path, JSON.stringify({ sessionId: id, status: "planned" }));
		touch(path, NOW - 5000);
		expect(listSessions(state)[0]?.updatedAt).toBe(NOW - 5000);
	});

	test("one id in several places is listed once and the job wins", () => {
		const state = tmp();
		const id = randomUUID();
		writeJob(state, id, "failed", NOW - 10);
		writeClient(state, id, "planned", NOW - 5);
		writeRecord(state, id, NOW - 1, { graph: graph("Goal from the record", 2) });
		const list = listSessions(state);
		expect(list).toEqual([
			{
				sessionId: id,
				status: "failed",
				mode: "server",
				updatedAt: NOW - 10,
				goal: "Goal from the record",
				nodeCount: 2,
				hasGraph: true,
			},
		]);
	});

	test("a job whose file is not a valid job falls back to the journal", () => {
		const state = tmp();
		const id = randomUUID();
		mkdirSync(join(state, "jobs"), { recursive: true });
		writeFileSync(
			join(state, "jobs", `${id}.json`),
			JSON.stringify({ sessionId: id, status: "exploded", updatedAt: 1 }),
		);
		writeClient(state, id, "planned", NOW);
		expect(listSessions(state)).toMatchObject([
			{ sessionId: id, mode: "client", status: "planned" },
		]);
	});

	test("clamps limit to 1..20 and falls back to 5 for non-numbers", () => {
		const state = tmp();
		for (let i = 0; i < 25; i++) writeJob(state, randomUUID(), "planned", NOW - i * 10);
		expect(listSessions(state, { limit: 0 })).toHaveLength(1);
		expect(listSessions(state, { limit: -4 })).toHaveLength(1);
		expect(listSessions(state, { limit: 99 })).toHaveLength(20);
		expect(listSessions(state, { limit: 3.9 })).toHaveLength(3);
		expect(listSessions(state, { limit: Number.NaN })).toHaveLength(5);
		expect(listSessions(state)).toHaveLength(5);
		expect(listSessions(state, { limit: 20 })[0]?.updatedAt).toBe(NOW);
	});

	test("returns the newest sessions even when many older ones exist", () => {
		const state = tmp();
		const newest = randomUUID();
		for (let i = 1; i <= 30; i++) writeJob(state, randomUUID(), "planned", NOW - i * 1000);
		writeJob(state, newest, "planned", NOW);
		expect(listSessions(state, { limit: 1 }).map((s) => s.sessionId)).toEqual([newest]);
	});

	test("skips malformed, empty and oversized files without failing", () => {
		const state = tmp();
		const good = randomUUID();
		writeJob(state, good, "planned", NOW);
		mkdirSync(join(state, "jobs"), { recursive: true });
		mkdirSync(join(state, "sessions"), { recursive: true });
		writeFileSync(join(state, "jobs", `${randomUUID()}.json`), "{not json");
		writeFileSync(join(state, "jobs", `${randomUUID()}.json`), "");
		writeFileSync(join(state, "jobs", `${randomUUID()}.json`), "null");
		writeFileSync(
			join(state, "sessions", `${randomUUID()}.json`),
			JSON.stringify({ sessionId: "x", result: "not an object" }),
		);
		writeFileSync(join(state, "sessions", `${randomUUID()}.json`), "[1,2,3]");
		const brokenMeta = journalDir(state, randomUUID());
		mkdirSync(brokenMeta, { recursive: true });
		writeFileSync(join(brokenMeta, "meta.json"), "<<<");
		mkdirSync(journalDir(state, randomUUID()), { recursive: true });
		expect(listSessions(state, { limit: 20 }).map((s) => s.sessionId)).toEqual([good]);
	});

	test("a job over 1 MiB is still listed from its status file", () => {
		const state = tmp();
		const [small, huge] = [randomUUID(), randomUUID()];
		writeJob(state, small, "planned", NOW - 1);
		const path = join(state, "jobs", `${huge}.json`);
		const body = {
			sessionId: huge,
			runId: randomUUID(),
			status: "planned",
			createdAt: NOW - 1000,
			updatedAt: NOW,
			padding: "",
		};
		const overhead = JSON.stringify(body).length + 1;
		writeFileSync(
			path,
			`${JSON.stringify({ ...body, padding: "x".repeat(1024 * 1024 + 1 - overhead) })}\n`,
		);
		touch(path, NOW);
		expect(listSessions(state).map((s) => s.sessionId)).toEqual([huge, small]);
		expect(newestPlannedSessionId(state)).toBe(huge);
	});

	test("a session record over 1 MiB is unread, not reported as an empty graph", () => {
		const state = tmp();
		const id = randomUUID();
		writeJob(state, id, "planned", NOW);
		mkdirSync(join(state, "sessions"), { recursive: true });
		writeFileSync(join(state, "sessions", `${id}.json`), "x".repeat(1024 * 1024 + 64));
		expect(listSessions(state)).toEqual([
			{
				sessionId: id,
				status: "planned",
				mode: "server",
				updatedAt: NOW,
				goal: "",
				nodeCount: null,
				hasGraph: null,
			},
		]);
	});

	test("a malformed graph does not hide its session", () => {
		const state = tmp();
		const id = randomUUID();
		writeJob(state, id, "planned", NOW);
		mkdirSync(join(state, "sessions"), { recursive: true });
		const record = {
			sessionId: id,
			at: NOW,
			result: { xml: "", original: "Plan the release", root: "BUILD_PROMPT", source: "llm" },
			graph: { goal: "G", nodes: [null, 3] },
		};
		writeFileSync(join(state, "sessions", `${id}.json`), JSON.stringify(record));
		expect(listSessions(state)).toEqual([
			{
				sessionId: id,
				status: "planned",
				mode: "server",
				updatedAt: NOW,
				goal: "Plan the release",
				nodeCount: 0,
				hasGraph: false,
			},
		]);
	});

	test("ignores names that are not session ids and never reads outside the state directory", () => {
		const root = tmp();
		const state = join(root, "state");
		const outside = join(root, "x");
		mkdirSync(outside, { recursive: true });
		writeFileSync(
			join(outside, "meta.json"),
			JSON.stringify({ sessionId: "x", status: "planned", original: "outside" }),
		);
		writeFileSync(
			join(root, "outside.json"),
			JSON.stringify({
				sessionId: "y",
				status: "planned",
				updatedAt: NOW,
				usage: {},
				createdAt: 1,
				promptSha256: "",
			}),
		);

		mkdirSync(join(state, "journal"), { recursive: true });
		mkdirSync(join(state, "jobs"), { recursive: true });
		mkdirSync(join(state, "sessions"), { recursive: true });
		// The hostile names a listing could meet; each fails isSessionId before any path is built.
		for (const name of [
			"..",
			".",
			"x",
			"..x",
			"%2e%2e%2fx",
			"not-a-session",
			randomUUID().toUpperCase(),
			`${randomUUID()}x`,
		]) {
			mkdirSync(join(state, "journal", name), { recursive: true });
			writeFileSync(
				join(state, "journal", name, "meta.json"),
				JSON.stringify({ sessionId: name, status: "planned", original: "hostile" }),
			);
			writeFileSync(
				join(state, "jobs", `${name}.json`),
				JSON.stringify({
					sessionId: name,
					status: "planned",
					updatedAt: NOW,
					usage: {},
					createdAt: 1,
					promptSha256: "",
				}),
			);
			writeFileSync(
				join(state, "sessions", `${name}.json`),
				JSON.stringify({ sessionId: name, at: NOW, result: { original: "hostile" } }),
			);
		}
		// Symlinks that carry a valid id but point outside the state directory are not followed.
		const linkedDir = randomUUID();
		const linkedFile = randomUUID();
		symlinkSync(outside, join(state, "journal", linkedDir));
		symlinkSync(join(root, "outside.json"), join(state, "jobs", `${linkedFile}.json`));
		expect(listSessions(state, { limit: 20 })).toEqual([]);
		expect(newestPlannedSessionId(state)).toBeUndefined();
	});

	test("goal is one line of at most 120 characters, whatever the request or graph looks like", () => {
		const state = tmp();
		const [fromGraph, fromRequest, control] = [randomUUID(), randomUUID(), randomUUID()];
		const huge = `${"A very long goal ".repeat(2000)}\nsecond line`;
		writeJob(state, fromGraph, "planned", NOW);
		writeRecord(state, fromGraph, NOW, { graph: graph(huge) });
		writeJob(state, fromRequest, "planned", NOW - 1);
		writeRecord(state, fromRequest, NOW - 1, { original: `\n\n   ${"word ".repeat(500)}\nnext` });
		writeJob(state, control, "planned", NOW - 2);
		writeRecord(state, control, NOW - 2, { graph: graph("Tabs\tand\u0007bells\r\nthen more") });

		const [a, b, c] = listSessions(state);
		expect(a?.goal.length).toBeLessThanOrEqual(GOAL_MAX_CHARS);
		expect(a?.goal.startsWith("A very long goal")).toBe(true);
		expect(a?.goal.endsWith("…")).toBe(true);
		expect(b?.goal.length).toBeLessThanOrEqual(GOAL_MAX_CHARS);
		expect(b?.goal.startsWith("word word")).toBe(true);
		expect(c?.goal).toBe("Tabs and bells");
		for (const summary of [a, b, c]) expect(summary?.goal).not.toMatch(/[\r\n\t\u0007]/);
	});

	test("a goal is never cut in the middle of a surrogate pair", () => {
		const state = tmp();
		const id = randomUUID();
		writeJob(state, id, "planned", NOW);
		// 119 ASCII characters then an emoji: the cut falls inside the pair.
		writeRecord(state, id, NOW, { graph: graph(`${"a".repeat(118)}😀😀😀`) });
		const goal = listSessions(state)[0]?.goal ?? "";
		expect(goal.length).toBeLessThanOrEqual(GOAL_MAX_CHARS);
		expect(goal).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
	});

	test("the boilerplate fallback graph is not a graph", () => {
		const state = tmp();
		const id = randomUUID();
		writeJob(state, id, "planned", NOW);
		writeRecord(state, id, NOW, {
			graph: structuredClone(FALLBACK_GRAPH),
			original: "Migrate the billing tables",
		});
		expect(listSessions(state)).toEqual([
			{
				sessionId: id,
				status: "planned",
				mode: "server",
				updatedAt: NOW,
				goal: "Migrate the billing tables",
				nodeCount: 0,
				hasGraph: false,
			},
		]);
	});

	test("never returns a prompt body, specification, answer or error text", () => {
		const state = tmp();
		const [failed, planned, client] = [randomUUID(), randomUUID(), randomUUID()];
		writeJob(state, failed, "failed", NOW, SECRET_ERROR);
		writeJob(state, planned, "planned", NOW - 1);
		writeRecord(state, planned, NOW - 1, { graph: graph("Public goal"), original: SECRET_PROMPT });
		writeClient(state, client, "planned", NOW - 2);
		mkdirSync(join(journalDir(state, client), "answers"), { recursive: true });
		writeFileSync(join(journalDir(state, client), "answers", "k.txt"), "SECRET-ANSWER");
		const text = JSON.stringify(listSessions(state, { limit: 20 }));
		for (const secret of [SECRET_ERROR, SECRET_SPEC, "SECRET-ANSWER", "second line of the prompt"])
			expect(text).not.toContain(secret);
		expect(Object.keys(listSessions(state)[0] ?? {}).sort()).toEqual([
			"goal",
			"hasGraph",
			"mode",
			"nodeCount",
			"sessionId",
			"status",
			"updatedAt",
		]);
	});
});

describe("newestPlannedSessionId", () => {
	test("ignores running and failed sessions and picks the newest planned one", () => {
		const state = tmp();
		const [older, newer, running, failed, invalid] = [
			randomUUID(),
			randomUUID(),
			randomUUID(),
			randomUUID(),
			randomUUID(),
		];
		writeJob(state, older, "planned", NOW - 5000);
		writeClient(state, newer, "planned", NOW - 4000);
		writeJob(state, running, "running", NOW - 1000);
		writeJob(state, failed, "failed", NOW - 500, SECRET_ERROR);
		writeJob(state, invalid, "invalid", NOW);
		expect(newestPlannedSessionId(state)).toBe(newer);
	});

	test("finds a planned session behind many newer unfinished ones", () => {
		const state = tmp();
		const planned = randomUUID();
		writeJob(state, planned, "planned", NOW - 100_000);
		for (let i = 0; i < 30; i++) writeJob(state, randomUUID(), "running", NOW - i);
		expect(newestPlannedSessionId(state)).toBe(planned);
	});

	test("is undefined when nothing is planned", () => {
		const state = tmp();
		writeJob(state, randomUUID(), "running", NOW);
		writeJob(state, randomUUID(), "failed", NOW - 1);
		writeClient(state, randomUUID(), "needs-model", NOW - 2);
		expect(newestPlannedSessionId(state)).toBeUndefined();
	});
});

describe("sessions boundary failures", () => {
	test("an unreadable listing is logged under listNames without the echoed secret", () => {
		const SECRET = "sk-test-FIXTURE0000000000000000";
		const state = tmp();
		writeFileSync(join(state, "jobs"), `token=${SECRET}`);
		const lines: string[] = [];
		const logger = {
			info: () => {
				// reason: info logs are irrelevant to the redaction assertion; only error lines are collected
			},
			warn: () => {
				// reason: warn logs are irrelevant to the redaction assertion; only error lines are collected
			},
			error: (event: string) => {
				lines.push(event);
			},
		};
		expect(listSessions(state, { logger })).toEqual([]);
		expect(lines).toEqual(["listNames: ENOTDIR"]);
		for (const line of lines) {
			expect(line).not.toContain(SECRET);
			expect(redactText(line, { home: "" })).toBe(line);
		}
	});

	test("a missing state directory is listed as empty without a log line", () => {
		const lines: string[] = [];
		const logger = {
			info: () => {
				// reason: info logs are irrelevant to the redaction assertion; only error lines are collected
			},
			warn: () => {
				// reason: warn logs are irrelevant to the redaction assertion; only error lines are collected
			},
			error: (event: string) => {
				lines.push(event);
			},
		};
		expect(listSessions(join(tmp(), "absent"), { logger })).toEqual([]);
		expect(lines).toEqual([]);
	});
});

describe("caller scoping", () => {
	const alice = { principal: "key:alice", owner: false };
	const bob = { principal: "key:bob", owner: false };
	const owner = { principal: "owner", owner: true };

	/** A job file as the planner writes it for an admitted start: it names its principal. */
	function writeJobFor(
		stateDir: string,
		sessionId: string,
		principal: string | undefined,
		updatedAt: number,
	): void {
		writeJob(stateDir, sessionId, "planned", updatedAt);
		if (principal === undefined) return;
		const path = join(stateDir, "jobs", `${sessionId}.json`);
		const body = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		writeFileSync(path, `${JSON.stringify({ ...body, principal })}\n`);
		touch(path, updatedAt);
	}

	test("the newest planned session of a caller is one of its own, never another principal's", () => {
		const state = tmp();
		const [mine, theirs] = [randomUUID(), randomUUID()];
		writeJobFor(state, mine, alice.principal, NOW - 2000);
		writeJobFor(state, theirs, bob.principal, NOW - 1000);
		expect(newestPlannedSessionId(state, undefined, alice)).toBe(mine);
		expect(newestPlannedSessionId(state, undefined, bob)).toBe(theirs);
		expect(newestPlannedSessionId(state, undefined, owner)).toBe(theirs);
		// No caller is the stdio and legacy path: nothing is scoped.
		expect(newestPlannedSessionId(state)).toBe(theirs);
	});

	test("a principal with no session of its own resolves nothing instead of someone else's plan", () => {
		const state = tmp();
		writeJobFor(state, randomUUID(), bob.principal, NOW);
		expect(newestPlannedSessionId(state, undefined, alice)).toBeUndefined();
	});

	test("the listing holds only the caller's sessions; an owner and a caller-less listing see all", () => {
		const state = tmp();
		const [mine, theirs] = [randomUUID(), randomUUID()];
		writeJobFor(state, mine, alice.principal, NOW - 2000);
		writeJobFor(state, theirs, bob.principal, NOW - 1000);
		expect(listSessions(state, { caller: alice }).map((s) => s.sessionId)).toEqual([mine]);
		expect(listSessions(state, { caller: bob }).map((s) => s.sessionId)).toEqual([theirs]);
		expect(listSessions(state, { caller: owner }).map((s) => s.sessionId)).toEqual([theirs, mine]);
		expect(listSessions(state).map((s) => s.sessionId)).toEqual([theirs, mine]);
	});

	/** A client journal whose meta names `principal`, or none. */
	function writeClientFor(
		stateDir: string,
		sessionId: string,
		principal: string | undefined,
		updatedAt: number,
	): void {
		writeClient(stateDir, sessionId, "planned", updatedAt);
		if (principal === undefined) return;
		const path = join(stateDir, "journal", sessionId, "meta.json");
		const body = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		writeFileSync(path, `${JSON.stringify({ ...body, principal })}\n`);
		touch(path, updatedAt);
	}

	test("a legacy job file with no principal is visible to an owner and to a caller-less (stdio) listing, not to a principal", () => {
		const state = tmp();
		const legacy = randomUUID();
		writeJobFor(state, legacy, undefined, NOW - 1000);
		expect(listSessions(state, { caller: alice })).toEqual([]);
		expect(newestPlannedSessionId(state, undefined, alice)).toBeUndefined();
		expect(listSessions(state, { caller: owner }).map((s) => s.sessionId)).toEqual([legacy]);
		expect(newestPlannedSessionId(state, undefined, owner)).toBe(legacy);
		expect(listSessions(state).map((s) => s.sessionId)).toEqual([legacy]);
		expect(newestPlannedSessionId(state)).toBe(legacy);
		expect(sessionVisibleTo(state, legacy, alice)).toBe(false);
		expect(sessionVisibleTo(state, legacy, owner)).toBe(true);
		expect(sessionVisibleTo(state, legacy, undefined)).toBe(true);
	});

	test("a client journal that names a principal is that principal's; one that names none is visible to an owner and to stdio only", () => {
		const state = tmp();
		const [mine, theirs, unnamed] = [randomUUID(), randomUUID(), randomUUID()];
		writeClientFor(state, mine, alice.principal, NOW - 1000);
		writeClientFor(state, theirs, bob.principal, NOW - 2000);
		writeClientFor(state, unnamed, undefined, NOW - 3000);
		expect(listSessions(state, { caller: alice }).map((s) => s.sessionId)).toEqual([mine]);
		expect(newestPlannedSessionId(state, undefined, bob)).toBe(theirs);
		expect(listSessions(state, { caller: owner }).map((s) => s.sessionId)).toEqual([
			mine,
			theirs,
			unnamed,
		]);
		expect(listSessions(state).map((s) => s.sessionId)).toEqual([mine, theirs, unnamed]);
		expect(sessionVisibleTo(state, mine, alice)).toBe(true);
		expect(sessionVisibleTo(state, mine, bob)).toBe(false);
		expect(sessionVisibleTo(state, theirs, alice)).toBe(false);
		expect(sessionVisibleTo(state, unnamed, alice)).toBe(false);
		expect(sessionVisibleTo(state, unnamed, owner)).toBe(true);
		expect(sessionVisibleTo(state, unnamed, undefined)).toBe(true);
	});
	test("a journal meta over 1 MiB still names its principal", () => {
		const state = tmp();
		const mine = randomUUID();
		writeClientFor(state, mine, alice.principal, NOW);
		const path = join(state, "journal", mine, "meta.json");
		const body = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const overhead = JSON.stringify({ ...body, padding: "" }).length + 1;
		writeFileSync(
			path,
			`${JSON.stringify({ ...body, padding: "x".repeat(1024 * 1024 + 1 - overhead) })}\n`,
		);
		touch(path, NOW);
		expect(sessionVisibleTo(state, mine, alice)).toBe(true);
		expect(sessionVisibleTo(state, mine, bob)).toBe(false);
		expect(listSessions(state, { caller: alice }).map((s) => s.sessionId)).toEqual([mine]);
	});

	test("an explicit session id is visible to its principal and to an owner only", () => {
		const state = tmp();
		const mine = randomUUID();
		writeJobFor(state, mine, alice.principal, NOW);
		expect(sessionVisibleTo(state, mine, alice)).toBe(true);
		expect(sessionVisibleTo(state, mine, bob)).toBe(false);
		expect(sessionVisibleTo(state, mine, owner)).toBe(true);
		expect(sessionVisibleTo(state, mine, undefined)).toBe(true);
		// A session with neither a job file nor a journal has nothing to leak: the views report it not found.
		expect(sessionVisibleTo(state, randomUUID(), bob)).toBe(true);
	});

	test("newer sessions of other principals never push a caller's own sessions out of its listing", () => {
		const state = tmp();
		const mine = randomUUID();
		writeJobFor(state, mine, alice.principal, NOW - 100_000);
		for (let i = 0; i < 30; i++) writeJobFor(state, randomUUID(), bob.principal, NOW - i);
		expect(listSessions(state, { caller: alice }).map((s) => s.sessionId)).toEqual([mine]);
		expect(listSessions(state, { caller: owner })).toHaveLength(5);
	});

	test("the caller's newest planned session is found behind more than 200 newer sessions of others", () => {
		const state = tmp();
		const mine = randomUUID();
		writeJobFor(state, mine, alice.principal, NOW - 100_000);
		for (let i = 0; i < 250; i++) writeJobFor(state, randomUUID(), bob.principal, NOW - i);
		expect(newestPlannedSessionId(state, undefined, alice)).toBe(mine);
	});
});
