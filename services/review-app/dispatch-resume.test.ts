// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, openDispatch, type Step } from "./dispatch-resume.worker.ts";
import type { ReviewStore } from "./store.ts";

const WORKER = join(import.meta.dir, "dispatch-resume.worker.ts");
/** Past the dispatch lease of 20 minutes and the longest retry hold. */
const LATER = 10 * 60 * 60 * 1000;

let dir: string;
const stores: ReviewStore[] = [];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dispatch-resume-"));
});
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	rmSync(dir, { recursive: true, force: true });
});

type Scenario = Parameters<typeof openDispatch>[1];

async function attempt(scenario: Scenario) {
	const run = openDispatch(dir, scenario);
	stores.push(run.store);
	const summary = await run.service.runOnce();
	const events = run.store.listJobEvents(run.jobId);
	return {
		summary,
		job: run.store.getJob(run.jobId),
		steps: run.ledger.steps(),
		calls: events.filter(({ kind }) => kind === "model.invocation").length,
		handoffs: events.filter(({ kind }) => kind === "fix.handoff").map(({ detail }) => detail),
	};
}

/** The first attempt, whose `failing` step throws as a failed GitHub call does, so the job is queued again. */
async function failAt(failing: Step, scenario: Partial<Scenario> = {}): Promise<void> {
	const { summary } = await attempt({
		now: 1000,
		...scenario,
		before: (step) => {
			if (step === failing) throw new Error("GitHub answered 502");
		},
	});
	expect(summary).toMatchObject({ claimed: 1, requeued: 1 });
}

describe("a review job whose service was killed", () => {
	test.each([
		["publish", ["review"]],
		["fix", ["review", "publish"]],
		["push", ["review", "publish", "fix"]],
	] as const)(
		"before %s: the job is claimed again and no finished model call is repeated",
		async (at, before) => {
			const child = Bun.spawn([process.execPath, WORKER, dir, at], {
				stdout: "pipe",
				stderr: "inherit",
			});
			const { value } = await child.stdout.getReader().read();
			expect(new TextDecoder().decode(value)).toBe("reached\n");
			child.kill("SIGKILL");
			await child.exited;
			expect(new Ledger(dir).steps()).toEqual([...before]);

			const { summary, job, steps, calls } = await attempt({ now: LATER });
			expect(summary).toMatchObject({ claimed: 1, published: 1 });
			expect(job).toMatchObject({ state: "superseded", attempts: 2 });
			expect(steps.filter((step) => step === "review")).toHaveLength(1);
			expect(steps.filter((step) => step === "fix")).toHaveLength(1);
			expect(steps.filter((step) => step === "push")).toHaveLength(1);
			expect(calls).toBe(2);
		},
	);
});

describe("a review job that is tried again", () => {
	test("publishes the review it has when GitHub refused it the first time", async () => {
		await failAt("publish");
		const { steps, calls } = await attempt({ now: LATER });
		expect(steps).toEqual(["review", "publish", "fix", "push"]);
		expect(calls).toBe(2);
	});

	test("asks again when what the review was based on has changed", async () => {
		await failAt("publish", { gate: "failure" });
		const { steps } = await attempt({ now: LATER, gate: "success" });
		expect(steps.filter((step) => step === "review")).toHaveLength(2);
	});

	test("asks for the review again when the first one failed and that could not be reported", async () => {
		await failAt("report", {
			reviewFailure: { status: "failed", failureClass: "transport_error", error: "429" },
		});
		const { summary, steps, calls } = await attempt({ now: LATER });
		expect(summary).toMatchObject({ published: 1 });
		expect(steps).toEqual(["review", "review", "publish", "fix", "push"]);
		expect(calls).toBe(3);
	});

	test("asks for a fix again after one that failed", async () => {
		const failed = await attempt({
			now: 1000,
			fixOutcome: { status: "failed", error: "model unavailable" },
		});
		expect(failed.summary).toMatchObject({ requeued: 1 });
		const { steps, calls } = await attempt({ now: LATER });
		expect(steps).toEqual(["review", "publish", "fix", "publish", "fix", "push"]);
		expect(calls).toBe(3);
	});

	test.each([
		["pull request", { maxInvocationsPerPr: 3 }],
		["day", { maxInvocationsPerDay: 3 }],
	])(
		"pushes the fix it paid for when its two calls leave one in the budget of the %s",
		async (_name, limits) => {
			await failAt("push", { limits });
			const { summary, steps, handoffs } = await attempt({ now: LATER, limits });
			expect(handoffs).toEqual([]);
			expect(summary).toMatchObject({ published: 1 });
			expect(steps).toEqual(["review", "publish", "fix", "publish", "push"]);
		},
	);

	test("hands off without a push when the review and the fix used up the budget", async () => {
		const limits = { maxInvocationsPerPr: 2 };
		const { handoffs, steps } = await attempt({ now: 1000, limits });
		expect(handoffs).toEqual(["HANDOFF_BUDGET"]);
		expect(steps).toEqual(["review", "publish", "fix", "report"]);
	});
});
