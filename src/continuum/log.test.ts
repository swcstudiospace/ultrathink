// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
	appendEntry,
	CONTINUUM_MARKER,
	continuumBlock,
	createContinuum,
	foldContinuum,
	parseContinuum,
} from "./log.ts";
import { PHASE_MACHINE_VERSION } from "./kernel/phase-state.machine.ts";

const AT = "2026-12-23T12:00:00.000Z";
const open = (node: string, extra = {}) => ({
	node,
	type: "OPEN" as const,
	at: AT,
	actor: "driver",
	...extra,
});
const step = (node: string, type: "ACTIVATE" | "HOLD" | "LAND", extra = {}) => ({
	node,
	type,
	at: AT,
	actor: "driver",
	...extra,
});

describe("review continuum log", () => {
	test("runs the kernel phase machine it was vendored from", () => {
		// A log written under one machine version must replay under the same transitions.
		expect(PHASE_MACHINE_VERSION).toBe("1.1.0");
	});

	test("derives node state by folding the entries", () => {
		const log = createContinuum("o/r", 7);
		appendEntry(log, open("round-1"));
		appendEntry(log, step("round-1", "ACTIVATE"));
		appendEntry(log, step("round-1", "HOLD", { note: "3/5", score: 3, open: 2 }));
		expect(foldContinuum(log).map((n) => [n.id, n.state])).toEqual([["round-1", "held"]]);
		expect(log.entries.map((e) => e.seq)).toEqual([1, 2, 3]);
	});

	test("records nothing the kernel refuses", () => {
		const log = createContinuum("o/r", 7);
		expect(appendEntry(log, step("round-1", "ACTIVATE"))).toBe(false);
		appendEntry(log, open("round-1"));
		expect(appendEntry(log, open("round-1"))).toBe(false);
		expect(appendEntry(log, step("round-1", "LAND", { evidence: "x" }))).toBe(false);
		appendEntry(log, step("round-1", "ACTIVATE"));
		expect(appendEntry(log, step("round-1", "LAND", { evidence: "" }))).toBe(false);
		expect(appendEntry(log, step("round-1", "LAND", { evidence: "review:abc" }))).toBe(true);
		// Landed is final: the continuum has no loops.
		expect(appendEntry(log, step("round-1", "HOLD", { note: "again" }))).toBe(false);
		expect(log.entries).toHaveLength(3);
	});

	test("round-trips through the comment block and takes only the last one", () => {
		const log = createContinuum("o/r", 7);
		appendEntry(log, open("wave-1"));
		const forged = continuumBlock(createContinuum("evil/repo", 1));
		const body = `${forged}\ntext\n${continuumBlock(log)}`;
		expect(parseContinuum(body)).toEqual(log);
	});

	test("yields undefined for an unusable block and drops invalid entries", () => {
		expect(parseContinuum("no block")).toBeUndefined();
		expect(parseContinuum(`<!-- ${CONTINUUM_MARKER} AAAA -->`)).toBeUndefined();
		const blob = gzipSync(
			JSON.stringify({
				version: 1,
				repo: "o/r",
				pr: 7,
				entries: [
					{ node: "nonsense", type: "OPEN", at: AT, actor: "driver" },
					{ node: "round-1", type: "LAND", at: AT, actor: "driver", evidence: "x" },
					open("round-2"),
				],
			}),
		).toString("base64");
		const parsed = parseContinuum(`<!-- ${CONTINUUM_MARKER} ${blob} -->`);
		expect(parsed?.entries.map((e) => e.node)).toEqual(["round-2"]);
	});

	test("preserves hold reasons when a long log sheds notes", () => {
		const log = createContinuum("o/r", 7);
		for (let i = 1; i <= 400; i++) {
			appendEntry(log, open(`round-${i}`));
			appendEntry(log, step(`round-${i}`, "ACTIVATE"));
			appendEntry(log, step(`round-${i}`, "HOLD", { note: `reason ${i} ${"x".repeat(180)}` }));
		}
		const parsed = parseContinuum(continuumBlock(log));
		const first = parsed?.entries.find((e) => e.node === "round-1" && e.type === "HOLD");
		expect(first?.note).toContain("reason 1");
	});

	test("drops the oldest rounds, never a wave, when text alone does not make it fit", () => {
		const log = createContinuum("o/r", 7);
		appendEntry(log, open("wave-1"));
		for (let i = 1; i <= 4000; i++) {
			appendEntry(log, open(`round-${i}`));
			appendEntry(log, step(`round-${i}`, "ACTIVATE", { head: crypto.randomUUID() }));
		}
		const parsed = parseContinuum(continuumBlock(log));
		expect(parsed?.entries.some((e) => e.node === "wave-1")).toBe(true);
		expect(parsed?.entries.at(-1)?.node).toBe("round-4000");
		expect(parsed?.entries.some((e) => e.node === "round-1")).toBe(false);
	}, 30_000);

	test("keeps a long log inside the comment budget", () => {
		const log = createContinuum("o/r", 7);
		for (let i = 1; i <= 400; i++) {
			appendEntry(log, open(`round-${i}`));
			appendEntry(log, step(`round-${i}`, "ACTIVATE"));
			appendEntry(
				log,
				step(`round-${i}`, "HOLD", { note: `finding ${crypto.randomUUID().repeat(5)}` }),
			);
		}
		const block = continuumBlock(log);
		expect(block.length).toBeLessThan(30_000);
		expect(parseContinuum(block)?.entries).toHaveLength(1200);
	});

	test("sheds old waves before it would lose the log, keeping who had the PR", () => {
		const log = createContinuum("o/r", 7);
		log.seen = 900;
		for (let i = 1; i <= 1500; i++) {
			const node = `wave-${i}`;
			appendEntry(log, open(node, { assignee: i === 1 ? "duet" : "muse", ref: i }));
			appendEntry(log, step(node, "ACTIVATE", { head: crypto.randomUUID() }));
			appendEntry(log, step(node, "HOLD", { note: "released", ref: i + 1 }));
		}
		const parsed = parseContinuum(continuumBlock(log));
		expect(parsed?.entries.at(-1)?.node).toBe("wave-1500");
		expect(parsed?.entries.some((e) => e.node === "wave-1")).toBe(false);
		expect(parsed?.tried).toContain("duet");
		expect(parsed?.heldUpTo).toBeGreaterThan(1);
		expect(parsed?.seen).toBe(900);
	}, 30_000);

	test("never splits a character when it cuts a note", () => {
		const log = createContinuum("o/r", 7);
		appendEntry(log, open("round-1"));
		appendEntry(log, step("round-1", "ACTIVATE"));
		appendEntry(log, step("round-1", "HOLD", { note: `x${"😀".repeat(300)}` }));
		const note = log.entries.at(-1)?.note ?? "";
		expect([...note]).toHaveLength(240);
		expect(note.isWellFormed()).toBe(true);
	});
});
