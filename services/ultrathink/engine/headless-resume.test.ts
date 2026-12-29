// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeCompleter } from "../../../src/claude/complete.ts";
import {
	Bill,
	fakeModel,
	PROMPT,
	STEERING,
} from "../../../src/claude/resumable-planning.worker.ts";
import { readSession } from "../../../src/claude/state.ts";
import { runWithRequestContext } from "../obs/context.ts";
import type { Admission } from "../obs/fair-share.ts";
import type { Store } from "../store/store.ts";
import { type HeadlessOptions, type HeadlessPlanner, jobAnswersDir } from "./headless.ts";
import { openService } from "./headless-resume.worker.ts";
import { listSessions } from "./sessions.ts";

const WORKER = join(import.meta.dir, "headless-resume.worker.ts");

let root: string;
let bill: Bill;
let sessionId: string;
const stores: Store[] = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ut-headless-resume-"));
	bill = new Bill(root);
	sessionId = randomUUID();
});
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	rmSync(root, { recursive: true, force: true });
});

function open(
	completer: ClaudeCompleter = fakeModel(bill),
	options: Partial<HeadlessOptions> = {},
	env: Record<string, string> = {},
) {
	const service = openService(root, completer, options, env);
	stores.push(service.store);
	return service;
}

const jobsDir = (): string => join(root, "state", "jobs");
const job = (id = sessionId): Record<string, unknown> =>
	JSON.parse(readFileSync(join(jobsDir(), `${id}.json`), "utf8")) as Record<string, unknown>;
const answersKept = (id = sessionId): boolean => existsSync(jobAnswersDir(jobsDir(), id));

/** The stored answers of the session's unfinished plan. */
const storedAnswers = (): string => {
	const dir = jobAnswersDir(jobsDir(), sessionId);
	return readdirSync(dir)
		.map((name) => readFileSync(join(dir, name), "utf8"))
		.join("\n");
};

/** Runs the service in a child process and kills it with SIGKILL while it waits for the answer to its `call`th question. */
async function killServiceAt(call: number): Promise<void> {
	const child = Bun.spawn([process.execPath, WORKER, root, sessionId, String(call)], {
		stdout: "pipe",
		stderr: "inherit",
	});
	const { value } = await child.stdout.getReader().read();
	expect(new TextDecoder().decode(value)).toBe("reached\n");
	child.kill("SIGKILL");
	await child.exited;
	expect(child.signalCode).toBe("SIGKILL");
}

/** A model that answers `calls` questions and leaves the next ones open until the plan is aborted. */
function stallsAfter(calls: number, model: ClaudeCompleter = fakeModel(bill)) {
	const stalled = Promise.withResolvers<void>();
	let asked = 0;
	const complete: ClaudeCompleter = (system, user, signal) => {
		if (++asked <= calls) return model(system, user, signal);
		stalled.resolve();
		const { promise, reject } = Promise.withResolvers<never>();
		const stop = (): void => reject(new DOMException("aborted", "AbortError"));
		if (signal?.aborted) stop();
		signal?.addEventListener("abort", stop, { once: true });
		return promise;
	};
	return { complete, stalled: stalled.promise };
}

/** Starts the plan and stops the service in order once `calls` questions are answered. */
async function stopServiceAfter(
	calls: number,
	model?: ClaudeCompleter,
	start = (planner: HeadlessPlanner) => planner.start({ prompt: PROMPT, sessionId }),
) {
	const { complete, stalled } = stallsAfter(calls, model);
	const { planner, store } = open(complete);
	const started = start(planner);
	await stalled;
	// The calls beside the stalled one have been answered; let the plan take those answers in before it is stopped.
	await Bun.sleep(50);
	await planner.shutdown();
	return { started: await started, store };
}

async function finish(planner: HeadlessPlanner) {
	const started = await planner.start({ prompt: PROMPT, sessionId });
	expect(started).toMatchObject({ ok: true, data: { sessionId } });
	return planner.result({ sessionId });
}

/** What a plan that nothing interrupted asks, sorted because the branches of a node are asked side by side. */
async function wholePlan(): Promise<string[]> {
	const elsewhere = mkdtempSync(join(tmpdir(), "ut-headless-whole-"));
	const paid = new Bill(elsewhere);
	const { planner, store } = openService(elsewhere, fakeModel(paid));
	try {
		await planner.start({ prompt: PROMPT, sessionId });
		expect(await planner.result({ sessionId })).toMatchObject({ data: { status: "planned" } });
		return paid.paid().sort();
	} finally {
		store.close();
		rmSync(elsewhere, { recursive: true, force: true });
	}
}

describe("a server plan whose service was killed", () => {
	test.each([
		["before the graph", 2],
		["in a node", 9],
		["near the end", 20],
	])(
		"%s: it is held, and the same session and request finish it without paying twice",
		async (_name, call) => {
			const whole = await wholePlan();
			await killServiceAt(call);
			expect(job()).toMatchObject({ status: "running" });
			const paid = bill.paid();
			expect(paid.length).toBeGreaterThanOrEqual(call - 1);
			expect(paid.length).toBeLessThan(whole.length);

			const { planner, store, stateDir } = open();
			expect(job()).toMatchObject({ status: "held", error: "interrupted" });
			expect(await planner.result({ sessionId, waitSeconds: 0 })).toMatchObject({
				ok: true,
				data: { status: "held", text: expect.stringContaining("same sessionId") },
			});
			expect(listSessions(stateDir)).toMatchObject([{ sessionId, status: "held" }]);

			expect(await finish(planner)).toMatchObject({ ok: true, data: { status: "planned" } });
			expect(bill.paid().slice(0, paid.length)).toEqual(paid);
			expect(bill.paid().sort()).toEqual(whole);
			const nodes = readSession(stateDir, sessionId)?.graph?.nodes ?? [];
			expect(nodes).toHaveLength(6);
			expect(nodes.every((node) => node.thinking?.includes(STEERING))).toBe(true);
			expect(job()).toMatchObject({ status: "planned", attempts: 2 });
			expect(answersKept()).toBe(false);
			expect(store.listRunsForOwner("ultrathink-server-planner", 10)).toMatchObject([
				{ id: job().runId, status: "complete" },
			]);
		},
		30_000,
	);
});

describe("a server plan whose service was stopped", () => {
	test("is held, not failed, and its run row waits with it", async () => {
		const { started, store } = await stopServiceAfter(3);
		expect(started).toEqual({
			ok: true,
			data: { sessionId, status: "held", error: "interrupted" },
		});
		expect(store.listRunsForOwner("ultrathink-server-planner", 10)).toMatchObject([
			{ status: "paused-for-blocker", reason: "interrupted" },
		]);
		expect(answersKept()).toBe(true);
	});

	test("resumes as often as it is interrupted", async () => {
		const whole = await wholePlan();
		await stopServiceAfter(4);
		await stopServiceAfter(5);
		expect(job()).toMatchObject({ status: "held", attempts: 2 });
		expect(await finish(open().planner)).toMatchObject({ data: { status: "planned" } });
		expect(job()).toMatchObject({ attempts: 3 });
		expect(bill.paid().sort()).toEqual(whole);
	});

	test("reports the calls of every attempt as its usage, and a finished plan ends as one outcome", async () => {
		const outcomes: string[] = [];
		await stopServiceAfter(4);
		const { planner } = open(fakeModel(bill), {
			onOutcome: ({ status }) => outcomes.push(status),
		});
		await finish(planner);
		expect(job()).toMatchObject({ usage: { calls: bill.paid().length } });
		expect(outcomes).toEqual(["planned"]);
	});

	test("counts what it spent before the interruption against the run ceiling", async () => {
		const { store } = await stopServiceAfter(4);
		const { total } = store.db
			.query<{ total: number }, []>("SELECT SUM(reserved_tokens) AS total FROM token_ledger")
			.get() ?? { total: 0 };
		const { planner } = open(
			fakeModel(bill),
			{},
			{ ULTRATHINK_RUN_TOKEN_CEILING: String(total + 100) },
		);
		await planner.start({ prompt: PROMPT, sessionId });
		expect(await planner.result({ sessionId })).toMatchObject({
			data: { status: "failed", error: "budget_exceeded" },
		});
		expect(bill.paid()).toHaveLength(4);
	});

	test("starts a new run row when a restored database no longer has the old one", async () => {
		const { store } = await stopServiceAfter(2);
		store.db.exec("DELETE FROM token_ledger; DELETE FROM runs;");
		const before = job().runId;
		expect(await finish(open().planner)).toMatchObject({ data: { status: "planned" } });
		expect(job().runId).not.toBe(before);
	});

	test("refuses another request under the same session and stays held", async () => {
		await stopServiceAfter(2);
		const { planner } = open();
		expect(await planner.start({ prompt: `${PROMPT} today`, sessionId })).toMatchObject({
			ok: false,
			code: "session_conflict",
		});
		expect(job()).toMatchObject({ status: "held" });
	});

	test("two resumes at once share one job", async () => {
		const whole = await wholePlan();
		await stopServiceAfter(4);
		const { planner } = open();
		const both = await Promise.all([finish(planner), finish(planner)]);
		expect(both[0]).toEqual(both[1]);
		expect(job()).toMatchObject({ status: "planned", attempts: 2 });
		expect(bill.paid().sort()).toEqual(whole);
	});

	test("can be cancelled, which drops its answers", async () => {
		const { store } = await stopServiceAfter(3);
		const { planner } = open();
		expect(planner.cancel?.({ sessionId })).toEqual({
			ok: true,
			data: { sessionId, status: "failed", error: "aborted" },
		});
		expect(job()).toMatchObject({ status: "failed", error: "aborted" });
		expect(answersKept()).toBe(false);
		expect(store.listRunsForOwner("ultrathink-server-planner", 10)).toMatchObject([
			{ status: "failed", reason: "aborted" },
		]);
		expect(planner.cancel?.({ sessionId })).toEqual({ ok: false, code: "not_found" });
	});

	test("a cancel ends a resume that still waits for a slot, and the plan does not start", async () => {
		await stopServiceAfter(3);
		const { complete, stalled } = stallsAfter(0);
		const { planner } = open(complete, {}, { ULTRATHINK_MAX_CONCURRENT_PLANS: "1" });
		const running = randomUUID();
		const first = planner.start({ prompt: PROMPT, sessionId: running });
		await stalled;
		const resume = planner.start({ prompt: PROMPT, sessionId });
		await Bun.sleep(10);
		expect(planner.cancel?.({ sessionId })).toMatchObject({ ok: true });
		planner.cancel?.({ sessionId: running });
		await first;
		expect(await resume).toEqual({
			ok: true,
			data: { sessionId, status: "failed", error: "aborted" },
		});
		expect(job()).toMatchObject({ status: "failed", error: "aborted" });
		expect(bill.paid()).toHaveLength(3);
	});
});

describe("what a held plan keeps to itself", () => {
	const as =
		(principal: string, admissionClass: Admission["class"] = "connector") =>
		<T>(call: () => T): T =>
			runWithRequestContext(
				{
					reqId: randomUUID(),
					traceId: "0".repeat(32),
					spanId: "0".repeat(16),
					admission: { principal, class: admissionClass },
				},
				call,
			);

	test("only the principal that began it, or an owner, resumes or cancels it, and it stays that principal's", async () => {
		await stopServiceAfter(3, undefined, (planner) =>
			as("key-a")(() => planner.start({ prompt: PROMPT, sessionId })),
		);
		const { planner } = open();
		expect(await as("key-b")(() => planner.start({ prompt: PROMPT, sessionId }))).toEqual({
			ok: false,
			code: "not_found",
		});
		expect(as("key-b")(() => planner.cancel?.({ sessionId }))).toEqual({
			ok: false,
			code: "not_found",
		});
		expect(job()).toMatchObject({ status: "held", principal: "key-a" });
		await as("owner", "owner")(() => planner.start({ prompt: PROMPT, sessionId }));
		await planner.result({ sessionId });
		expect(job()).toMatchObject({ status: "planned", principal: "key-a" });
	});

	test("the same request in another session gets none of its answers", async () => {
		const whole = await wholePlan();
		await stopServiceAfter(5);
		const other = randomUUID();
		const { planner } = open();
		await planner.start({ prompt: PROMPT, sessionId: other });
		await planner.result({ sessionId: other });
		expect(bill.paid()).toHaveLength(5 + whole.length);
		expect(job()).toMatchObject({ status: "held" });
		expect(answersKept()).toBe(true);
	});

	test("an answer that quotes a secret is not written down, and is asked for again", async () => {
		const secret = `sk-ant-${"a1".repeat(16)}`;
		const base = fakeModel(bill);
		const leaky: ClaudeCompleter = async (system, user) =>
			(await base(system, user)).replace("Retry budget", `Retry budget ${secret}`);
		await stopServiceAfter(3, leaky);
		expect(bill.paid().slice(0, 2)).toEqual(["uplift", "graph"]);
		expect(storedAnswers()).toContain("retry budget");
		expect(storedAnswers()).not.toContain(secret);
		expect(await finish(open(leaky).planner)).toMatchObject({ data: { status: "planned" } });
		expect(bill.paid().filter((question) => question === "uplift").length).toBeGreaterThan(1);
	});
});
