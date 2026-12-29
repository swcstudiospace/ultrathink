// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type NodeDefinition, type NodeContext, runGraph } from "./graph-run.ts";
import { RUN_ID, reviewGraph, World } from "./graph-run.worker.ts";
import { readRun, RunJournal } from "./run-journal.ts";
import { type Json, readRunLog, RunBusyError, RunLogError, runLogPath } from "./run-log.ts";

const WORKER = join(import.meta.dir, "graph-run.worker.ts");
const ONCE = ["review-1/model", "fix-1/commit", "fix-1/push", "review-2/model", "summary/post"].map(
	(effect) => `${RUN_ID}/${effect}`,
);
let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "graph-run-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const node = (
	id: string,
	run: (context: NodeContext) => Promise<Json> = async () => id,
	rest: Partial<NodeDefinition> = {},
): NodeDefinition => ({ id, title: id, owner: "test", run, ...rest });

const go = (nodes: NodeDefinition[], options: Partial<Parameters<typeof runGraph>[0]> = {}) =>
	runGraph({ dir, runId: RUN_ID, nodes, ...options });

const phases = (runDir = dir) =>
	Object.fromEntries([...readRun(runDir, RUN_ID)].map(([id, { phase }]) => [id, phase]));

/** Runs the worker until it hangs at the given point and kills it there with SIGKILL. */
async function killAt(effect: string, when: "before" | "after", during?: () => Promise<void>) {
	const child = Bun.spawn([process.execPath, WORKER, dir, effect, when], {
		stdout: "pipe",
		stderr: "inherit",
	});
	const { value } = await child.stdout.getReader().read();
	expect(new TextDecoder().decode(value)).toBe("reached\n");
	await during?.();
	child.kill("SIGKILL");
	await child.exited;
	expect(child.signalCode).toBe("SIGKILL");
}

describe("a killed run", () => {
	test.each([
		["fix-1.commit", "before"],
		["fix-1.commit", "after"],
		["fix-1.push", "before"],
		["fix-1.push", "after"],
		["review-2.model", "before"],
		["summary.post", "after"],
	] as const)(
		"killed %s %s it happens, resumes without repeating an effect",
		async (effect, when) => {
			await killAt(effect, when);
			expect(Object.values(phases())).toContain("active");

			const outcome = await go(reviewGraph(new World(dir)));
			expect(outcome.status).toBe("landed");
			expect(new World(dir).done().sort()).toEqual([...ONCE].sort());
		},
	);

	test("survives being killed again and again", async () => {
		await killAt("review-1.model", "before");
		await killAt("fix-1.commit", "after");
		await killAt("fix-1.push", "after");
		await killAt("review-2.model", "before");
		expect((await go(reviewGraph(new World(dir)))).status).toBe("landed");
		expect(new World(dir).done().sort()).toEqual([...ONCE].sort());
	});

	test("refuses a second writer while it lives and lets the next one in once it is dead", async () => {
		await killAt("fix-1.push", "before", async () => {
			await expect(go(reviewGraph(new World(dir)))).rejects.toBeInstanceOf(RunBusyError);
			expect(phases()["fix-1"]).toBe("active");
		});
		expect((await go(reviewGraph(new World(dir)))).status).toBe("landed");
	});

	/**
	 * Every crash point, not a sample: the log of a whole run is cut after each entry in turn. An effect whose intent
	 * is the last thing recorded is tried both ways, happened and not happened.
	 */
	test("resumes from every point its log can end at", async () => {
		await go(reviewGraph(new World(dir)), { concurrency: 1 });
		const lines = readFileSync(runLogPath(dir, RUN_ID), "utf8").split("\n").slice(0, -1);
		const entries = readRunLog<{ kind: string; node: string; effect?: string }>(dir, RUN_ID);
		expect(entries.length).toBeGreaterThan(25);
		for (let kept = 0; kept <= lines.length; kept++) {
			for (const happened of [false, true]) {
				const at = join(dir, `${kept}-${happened}`);
				mkdirSync(at);
				if (kept > 0) writeFileSync(runLogPath(at, RUN_ID), `${lines.slice(0, kept).join("\n")}\n`);
				const world = new World(at);
				const before = entries.slice(0, kept).map((entry) => entry.event);
				for (const { kind, node: id, effect } of before) {
					if (kind === "receipt") world.do(`${RUN_ID}/${id}/${effect}`);
				}
				const last = before.at(-1);
				const pending = last?.kind === "intent" && happened;
				if (pending) world.do(`${RUN_ID}/${last.node}/${last.effect}`);

				const outcome = await runGraph({ dir: at, runId: RUN_ID, nodes: reviewGraph(world) });
				expect(outcome.status).toBe("landed");
				// Only a model call, which is declared repeatable, may be paid for twice, and only when it was cut off.
				const expected = pending && last.effect === "model" ? 6 : 5;
				expect(world.done()).toHaveLength(expected);
				expect([...new Set(world.done())].sort()).toEqual([...ONCE].sort());
			}
		}
	});

	test("lands a node whose result was already recorded without running it again", async () => {
		const journal = new RunJournal(dir, RUN_ID);
		journal.open({ id: "a", title: "a", owner: "test" });
		journal.step("a", { type: "ACTIVATE" });
		journal.result("a", "stored");
		journal.close();
		const outcome = await go([node("a", async () => "run again")]);
		expect(outcome.nodes.get("a")).toMatchObject({ phase: "landed", result: { value: "stored" } });
	});

	test("a finished run does nothing when it is run again", async () => {
		await go(reviewGraph(new World(dir)));
		const before = readFileSync(runLogPath(dir, RUN_ID));
		const outcome = await go(reviewGraph(new World(dir)));
		expect(outcome.nodes.get("review-2")?.result?.value).toEqual({ score: 5 });
		expect(readFileSync(runLogPath(dir, RUN_ID))).toEqual(before);
		expect(new World(dir).done()).toHaveLength(ONCE.length);
	});
});

describe("effects", () => {
	/** Leaves `send` with an intent and no receipt, as a crash in the middle of it does. */
	function crashedDuringSend(): void {
		const journal = new RunJournal(dir, RUN_ID);
		journal.open({ id: "mail", title: "mail", owner: "test" });
		journal.step("mail", { type: "ACTIVATE" });
		journal.intent("mail", "send");
		journal.close();
	}
	const mail = (sent: string[], recover?: () => Promise<{ value: string } | undefined>) => [
		node("mail", ({ effect }) =>
			effect(
				"send",
				async (key) => {
					sent.push(key);
					return "sent";
				},
				{ recover },
			),
		),
	];

	test("one that may have happened is held for a person, not repeated, until someone can tell", async () => {
		crashedDuringSend();
		const sent: string[] = [];
		const held = await go(mail(sent));
		expect(held.status).toBe("held");
		expect(held.nodes.get("mail")?.holdReason).toContain("outcome was not recorded");
		// Nobody released it, so the next run leaves it alone as well.
		expect((await go(mail(sent))).status).toBe("held");
		expect(sent).toEqual([]);

		const recovered = await go(
			mail(sent, async () => ({ value: "found in the outbox" })),
			{ release: ["mail"] },
		);
		expect(recovered.nodes.get("mail")?.result?.value).toBe("found in the outbox");
		expect(sent).toEqual([]);
	});

	test("one that recovery finds never happened runs, with the same key", async () => {
		crashedDuringSend();
		const sent: string[] = [];
		expect((await go(mail(sent, async () => undefined))).status).toBe("landed");
		expect(sent).toEqual([`${RUN_ID}/mail/send`]);
	});

	test("the intent is on disk before the effect runs and the receipt before it returns", async () => {
		const kinds = () => readRunLog<{ kind: string }>(dir, RUN_ID).map((entry) => entry.event.kind);
		const seen: string[][] = [];
		await go([
			node("a", async ({ effect }) => {
				await effect("e", async () => seen.push(kinds()));
				seen.push(kinds());
				return null;
			}),
		]);
		expect(seen).toEqual([
			["open", "phase", "intent"],
			["open", "phase", "intent", "receipt"],
		]);
	});
});

describe("the graph", () => {
	test("starts a node after its needs and hands it their results", async () => {
		const order: string[] = [];
		const track = (id: string, needs: string[] = []) =>
			node(
				id,
				async ({ inputs }) => {
					order.push(id);
					return `${id}(${Object.values(inputs).join("")})`;
				},
				{ needs },
			);
		const outcome = await go([
			track("d", ["b", "c"]),
			track("b", ["a"]),
			track("c", ["a"]),
			track("a"),
		]);
		expect(order).toEqual(["a", "b", "c", "d"]);
		expect(outcome.nodes.get("d")?.result?.value).toBe("d(b(a())c(a()))");
	});

	test("works on as many nodes at once as it is allowed", async () => {
		let working = 0;
		let most = 0;
		const busy = Array.from({ length: 7 }, (_, index) =>
			node(`n${index}`, async () => {
				most = Math.max(most, ++working);
				await Bun.sleep(5);
				working--;
				return null;
			}),
		);
		expect((await go(busy, { concurrency: 3 })).status).toBe("landed");
		expect(most).toBe(3);
		await expect(go(busy, { concurrency: 0 })).rejects.toBeInstanceOf(RangeError);
	});

	test("holds a node whose work failed, finishes what does not need it, and retries only on release", async () => {
		let broken = true;
		const nodes = [
			node("bad", async () => {
				if (broken) throw new Error("no quota");
				return "ok";
			}),
			node("after", undefined, { needs: ["bad"] }),
			node("other"),
		];
		const first = await go(nodes);
		expect(first.status).toBe("held");
		expect(first.nodes.get("bad")?.holdReason).toBe("failed: no quota");
		expect(phases()).toEqual({ bad: "held", after: "proposed", other: "landed" });
		broken = false;
		expect((await go(nodes)).status).toBe("held");
		expect((await go(nodes, { release: ["bad"] })).status).toBe("landed");
	});

	test("a stopped run holds its nodes as interrupted, keeps a late receipt, and resumes", async () => {
		const stop = new AbortController();
		let calls = 0;
		const nodes = [
			node("a", async ({ effect, signal }) => {
				await effect("call", async () => {
					calls++;
					stop.abort();
					await Bun.sleep(5);
					return "paid for";
				});
				signal.throwIfAborted();
				return "done";
			}),
			node("b", undefined, { needs: ["a"] }),
		];
		const stopped = await go(nodes, { signal: stop.signal });
		expect(stopped.status).toBe("held");
		expect(stopped.nodes.get("a")?.holdReason).toBe("interrupted");
		expect((await go(nodes, { signal: AbortSignal.abort() })).status).toBe("held");
		expect((await go(nodes)).status).toBe("landed");
		expect(calls).toBe(1);
	});

	test("refuses a graph that is not the one its log was written for", async () => {
		await go([node("a"), node("b")]);
		await expect(go([node("a")])).rejects.toBeInstanceOf(RunLogError);
		await expect(go([node("a"), node("b", undefined, { needs: ["a"] })])).rejects.toBeInstanceOf(
			RunLogError,
		);
		await expect(go([node("a"), node("b")], { release: ["c"] })).rejects.toBeInstanceOf(
			RunLogError,
		);
	});

	test.each([
		["a circle", [node("a", undefined, { needs: ["b"] }), node("b", undefined, { needs: ["a"] })]],
		["an unknown need", [node("a", undefined, { needs: ["z"] })]],
		["a repeated id", [node("a"), node("a")]],
	])("refuses %s before anything is recorded", async (_, nodes) => {
		await expect(go(nodes)).rejects.toThrow();
		expect(readRunLog(dir, RUN_ID)).toEqual([]);
	});

	test("holds a node whose result leads to an impossible graph", async () => {
		const outcome = await go([node("a", undefined, { next: () => [node("a")] })]);
		expect(outcome.nodes.get("a")).toMatchObject({
			phase: "held",
			holdReason: "failed: node a is defined twice",
		});
	});

	test("stops with the log's error, before any work, when a step cannot be recorded", async () => {
		const ran: string[] = [];
		const nodes = [
			node("a", async () => {
				appendFileSync(runLogPath(dir, RUN_ID), "written by someone else");
				return "a";
			}),
			node("b", async () => ran.push("b"), { needs: ["a"] }),
		];
		await expect(go(nodes)).rejects.toBeInstanceOf(RunLogError);
		expect(ran).toEqual([]);
		expect(phases()).toEqual({ a: "active", b: "proposed" });
	});
});

describe("the journal", () => {
	test("refuses what the kernel refuses and records none of it", () => {
		const journal = new RunJournal(dir, RUN_ID);
		journal.open({ id: "a", title: "a", owner: "test" });
		expect(() => journal.step("a", { type: "LAND", evidenceRef: "x" })).toThrow("refuses LAND");
		journal.step("a", { type: "ACTIVATE" });
		expect(() => journal.step("a", { type: "ACTIVATE" })).toThrow("refuses ACTIVATE");
		expect(() => journal.step("a", { type: "LAND", evidenceRef: "made up" })).toThrow("to land on");
		expect(() => journal.receipt("a", "e", 1)).toThrow("no intent");
		expect(() => journal.step("b", { type: "ACTIVATE" })).toThrow("not open");
		journal.intent("a", "e");
		expect(journal.receipt("a", "e", 1)).toBe(1);
		expect(journal.receipt("a", "e", 2)).toBe(1);
		expect(() => journal.intent("a", "e")).toThrow("already has a receipt");
		expect(journal.result("a", "first")).toBe("first");
		expect(journal.result("a", "second")).toBe("first");
		journal.land("a");
		journal.close();
		expect(readRunLog(dir, RUN_ID)).toHaveLength(6);
		expect(phases()).toEqual({ a: "landed" });
	});

	test("does not move when the event cannot be written", () => {
		const journal = new RunJournal(dir, RUN_ID);
		journal.open({ id: "a", title: "a", owner: "test" });
		appendFileSync(runLogPath(dir, RUN_ID), "written by someone else");
		expect(() => journal.step("a", { type: "ACTIVATE" })).toThrow(RunLogError);
		expect(journal.view("a").phase).toBe("proposed");
		journal.close();
	});
});
