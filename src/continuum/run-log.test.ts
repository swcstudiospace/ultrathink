// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunLog, readRunLog, RunBusyError, RunLogError, runLogPath } from "./run-log.ts";

const RUN = "owner/repo#7";
const AT = "2026-12-30T00:00:00.000Z";
let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "run-log-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const open = (runId = RUN) => openRunLog<string>(dir, runId, { now: () => AT });

/** Writes a run with the given events and returns its file. */
function written(...events: string[]): string {
	const log = open();
	for (const event of events) log.append(`id-${event}`, event);
	log.close();
	return runLogPath(dir, RUN);
}

function failure(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("expected a failure");
}

describe("run log", () => {
	test("keeps entries in order across openings, owner-only", () => {
		const path = written("a", "b");
		const log = open();
		log.append("id-c", "c");
		log.close();
		expect(
			readRunLog<string>(dir, RUN).map(({ seq, id, at, event }) => [seq, id, at, event]),
		).toEqual([
			[1, "id-a", AT, "a"],
			[2, "id-b", AT, "b"],
			[3, "id-c", AT, "c"],
		]);
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	test("a run that never started has no entries and no file", () => {
		expect(readRunLog(dir, RUN)).toEqual([]);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("an id that is already present is not written again, in this process or the next", () => {
		const path = written("a");
		const before = readFileSync(path);
		const log = open();
		expect(log.append("id-a", "another value").event).toBe("a");
		expect(log.append("id-a", "another value").seq).toBe(1);
		log.close();
		expect(readFileSync(path)).toEqual(before);
	});

	test("returns what the file holds, not the object it was given", () => {
		const log = openRunLog<{ list: number[] }>(dir, RUN);
		const event = { list: [1] };
		const entry = log.append("id", event);
		event.list.push(2);
		expect(entry.event.list).toEqual([1]);
		log.close();
	});

	test("ids of any length and script get their own file", () => {
		const ids = ["x".repeat(4000), `${"x".repeat(4000)}y`, "../../etc/passwd", "über"];
		for (const id of ids) {
			const log = open(id);
			log.append("id", id);
			log.close();
		}
		expect(ids.map((id) => readRunLog<string>(dir, id)[0]?.event)).toEqual(ids);
		expect(readdirSync(dir).filter((name) => name.endsWith(".log"))).toHaveLength(ids.length);
	});
});

describe("a cut-off last line", () => {
	test.each([1, 40, 90])("losing %d bytes sets the line aside and the log goes on", (lost) => {
		const path = written("a", "b");
		const whole = readFileSync(path);
		const lastLine = whole.lastIndexOf("\n", whole.length - 2) + 1;
		truncateSync(path, whole.length - lost);

		expect(readRunLog<string>(dir, RUN).map((entry) => entry.event)).toEqual(["a"]);
		const log = open();
		expect(log.entries.map((entry) => entry.event)).toEqual(["a"]);
		expect(readFileSync(log.torn as string)).toEqual(whole.subarray(lastLine, whole.length - lost));
		log.append("id-b", "b again");
		log.close();
		expect(readRunLog<string>(dir, RUN).map((entry) => entry.event)).toEqual(["a", "b again"]);
	});

	test("a first line cut off leaves an empty run", () => {
		writeFileSync(runLogPath(dir, RUN), "0123");
		const log = open();
		expect(log.entries).toEqual([]);
		expect(readFileSync(log.torn as string, "utf8")).toBe("0123");
		log.close();
	});
});

describe("damage", () => {
	const lines = (path: string) => readFileSync(path, "utf8").split("\n").slice(0, -1);
	const cases: [string, (path: string) => string[]][] = [
		["an edited entry", (path) => lines(path).map((line) => line.replace('"b"', '"B"'))],
		["an edited last entry", (path) => lines(path).map((line) => line.replace('"c"', '"C"'))],
		["a dropped entry", (path) => lines(path).filter((_, index) => index !== 1)],
		["swapped entries", (path) => [0, 2, 1].map((index) => lines(path)[index] as string)],
		["a repeated entry", (path) => [...lines(path), lines(path)[2] as string]],
		["a line of noise", (path) => [...lines(path), "\u0000\u0000"]],
	];

	test.each(cases)("%s sets the whole log aside and keeps the run closed", (_, damage) => {
		const path = written("a", "b", "c");
		const damaged = `${damage(path).join("\n")}\n`;
		writeFileSync(path, damaged);

		// A reader reports it and leaves the file for the writer to deal with.
		expect(failure(() => readRunLog(dir, RUN))).toBeInstanceOf(RunLogError);
		expect(readFileSync(path, "utf8")).toBe(damaged);

		const first = failure(() => open()) as RunLogError;
		expect(first).toBeInstanceOf(RunLogError);
		expect(readFileSync(first.setAside as string, "utf8")).toBe(damaged);
		expect(existsSync(path)).toBe(false);

		const second = failure(() => open()) as RunLogError;
		expect(second.setAside).toBe(first.setAside as string);
		expect(failure(() => readRunLog(dir, RUN))).toBeInstanceOf(RunLogError);

		rmSync(first.setAside as string);
		open().close();
	});

	test("another run's log is not replayed", () => {
		copyFileSync(written("a"), runLogPath(dir, "other"));
		expect(failure(() => open("other"))).toBeInstanceOf(RunLogError);
	});

	test("an entry from a newer version is refused and left in place", () => {
		const json = JSON.stringify({ v: 2, seq: 1, id: "id", at: AT, event: "new" });
		const sha = (text: string) => createHash("sha256").update(text).digest("hex");
		const path = runLogPath(dir, RUN);
		writeFileSync(path, `${sha(`${sha(RUN)}\n${json}`)} ${json}\n`);
		const error = failure(() => open()) as RunLogError;
		expect(error.message).toContain("version 2");
		expect(error.setAside).toBeUndefined();
		expect(existsSync(path)).toBe(true);
	});
});

describe("one writer", () => {
	test("a second writer is refused until the first closes", () => {
		const first = open();
		expect(failure(() => open())).toBeInstanceOf(RunBusyError);
		first.close();
		first.close();
		open().close();
		expect(failure(() => first.append("late", "late"))).toBeInstanceOf(RunLogError);
	});

	test("a writer whose lock was taken from it cannot write over its successor", () => {
		const first = open();
		first.append("id-a", "a");
		rmSync(`${runLogPath(dir, RUN)}.lock`);
		const second = open();
		second.append("id-b", "b");
		expect(failure(() => first.append("id-c", "c"))).toBeInstanceOf(RunLogError);
		expect(second.append("id-d", "d").seq).toBe(3);
		second.close();
		expect(readRunLog<string>(dir, RUN).map((entry) => entry.event)).toEqual(["a", "b", "d"]);
	});

	test("after one failed append the writer writes nothing more", () => {
		const log = open();
		appendFileSync(runLogPath(dir, RUN), "x");
		expect(failure(() => log.append("id-a", "a"))).toBeInstanceOf(RunLogError);
		truncateSync(runLogPath(dir, RUN), 0);
		expect(failure(() => log.append("id-a", "a"))).toBeInstanceOf(RunLogError);
		log.close();
	});
});
