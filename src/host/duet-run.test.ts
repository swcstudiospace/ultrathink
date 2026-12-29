// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UPLIFT_SYSTEM_PROMPT } from "../uplift/prompt.ts";
import { ultrathinkCheckout } from "./duet-checkout.ts";
import { main } from "./duet-cli.ts";
import { createWriteThroughJournal, storedAnswers } from "./duet-journal.ts";
import {
	appendEvent,
	claimRun,
	createRun,
	finishRun,
	listRuns,
	readEvents,
	readRun,
	settled,
	updateRun,
} from "./duet-run.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ut-duet-run-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const create = (request = "Plan the storage migration.", path = "/project") =>
	createRun(root, {
		host: "claude-code",
		project: { path },
		ultrathink: { commit: "a".repeat(40) },
		allowOffMain: false,
		request,
	}).run;

describe("duet run records", () => {
	test("a run is keyed by project and request, and two projects never share one", () => {
		const first = create();
		expect(create().runId).toBe(first.runId);
		expect(create(undefined, "/other").runId).not.toBe(first.runId);
		expect(listRuns(root).runs).toHaveLength(2);
	});

	test("a queued run whose worker never comes reads as held, and only after the grace period", () => {
		const run = create();
		const queuedAt = Date.parse(run.updatedAt);
		expect(settled(run, queuedAt + 1_000).status).toBe("queued");
		expect(settled(run, queuedAt + 120_000).status).toBe("held");
	});

	test("one worker at a time, and a run cancelled meanwhile keeps that state when its worker ends", () => {
		const { runId } = create();
		const claimed = claimRun(root, runId, {});
		expect(settled(readRun(root, runId)).status).toBe("running");
		expect(() => claimRun(root, runId, {})).toThrow(/already being worked on/);
		updateRun(root, runId, ({ worker: _worker, ...run }) => ({ ...run, status: "cancelled" }));
		expect(finishRun(root, claimed, { status: "planned" }).status).toBe("cancelled");
		expect(() => claimRun(root, runId, {})).toThrow(/is cancelled/);
	});

	test("an event line cut short by a kill costs only itself", () => {
		const { runId } = create();
		appendFileSync(join(root, runId, "events.jsonl"), '{"at":"2026-01-01T00:00:00Z","ty');
		appendEvent(root, runId, { type: "engine", label: "claude:opus" });
		expect(readEvents(root, runId).map((event) => event.type)).toEqual(["status", "engine"]);
	});

	test("an unreadable run is listed as such instead of vanishing", () => {
		const { runId } = create();
		writeFileSync(join(root, runId, "run.json"), "{");
		expect(listRuns(root)).toEqual({ runs: [], unreadable: [runId] });
	});
});

describe("duet write-through journal", () => {
	function journal(complete: () => Promise<string>, onDown: () => void = () => undefined) {
		return createWriteThroughJournal({ dir: root, complete, onDown });
	}

	test("replays repeated requests in the order they were answered, then asks again", async () => {
		const replies = ["unusable", "usable", "third"];
		let asked = 0;
		const model = async () => replies[asked++] as string;
		const first = journal(model);
		expect(await first.complete("graph", "same")).toBe("unusable");
		expect(await first.complete("graph", "same")).toBe("usable");

		const second = journal(model);
		expect(await second.complete("graph", "same")).toBe("unusable");
		expect(await second.complete("graph", "same")).toBe("usable");
		expect(asked).toBe(2);
		expect(await second.complete("graph", "same")).toBe("third");
		expect(storedAnswers(root)).toBe(3);
	});

	test("an answer is on disk before the planner gets it, with key shapes masked", async () => {
		const token = ["sk", "ant", "b".repeat(24)].join("-");
		const answer = await journal(async () => `<P>${token}</P>`).complete("s", "u");
		expect(answer).toBe("<P>[redacted]</P>");
		expect(await journal(() => Promise.reject(new Error("asked"))).complete("s", "u")).toBe(answer);
	});

	test("one lost call is the planner's to handle; three in a row end the plan once the others are in", async () => {
		const pending = Promise.withResolvers<string>();
		let ended = 0;
		const answers: Array<() => Promise<string>> = [
			() => Promise.reject(new Error("down")),
			() => Promise.resolve("fine"),
			() => pending.promise,
			() => Promise.reject(new Error("down")),
			() => Promise.reject(new Error("down")),
			() => Promise.reject(new Error("down")),
		];
		let asked = 0;
		const { complete } = journal(
			() => (answers[asked++] as () => Promise<string>)(),
			() => ended++,
		);
		await expect(complete("s", "1")).rejects.toThrow("down");
		await complete("s", "2");
		const slow = complete("s", "3");
		await expect(complete("s", "4")).rejects.toThrow("down");
		await expect(complete("s", "5")).rejects.toThrow("down");
		const last = complete("s", "6").catch((error: Error) => error.name);
		await Bun.sleep(0);
		const later = complete("s", "7").catch((error: Error) => error.name);
		await Bun.sleep(0);
		expect(ended).toBe(0);
		pending.resolve("late but paid for");
		expect(await slow).toBe("late but paid for");
		expect(await Promise.all([last, later])).toEqual(["AbortError", "AbortError"]);
		expect({ ended, asked, stored: storedAnswers(root) }).toEqual({
			ended: 1,
			asked: 6,
			stored: 2,
		});
	});

	test("a failed uplift ends the plan at once", async () => {
		let ended = 0;
		const { complete } = journal(
			() => Promise.reject(new Error("no login")),
			() => ended++,
		);
		await expect(complete(UPLIFT_SYSTEM_PROMPT, "u")).rejects.toThrow("stopped answering");
		expect(ended).toBe(1);
	});
});

describe("the ultrathink checkout a run uses", () => {
	const git = (cwd: string, ...args: string[]): void => {
		const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
		const result = spawnSync("git", ["-C", cwd, ...identity, ...args], { encoding: "utf8" });
		if (result.status !== 0) throw new Error(result.stderr);
	};
	const commit = (cwd: string): void => git(cwd, "commit", "-q", "--allow-empty", "-m", "c");

	function clone(): string {
		const origin = join(root, "origin");
		const home = join(root, "clone");
		mkdirSync(origin);
		git(origin, "init", "-q", "-b", "main");
		commit(origin);
		git(root, "clone", "-q", origin, home);
		return home;
	}

	test("main and any commit already on origin/main count as main, a branch with its own work does not", () => {
		const home = clone();
		expect(ultrathinkCheckout(home)).toMatchObject({ branch: "main", onMain: true });
		git(home, "checkout", "-q", "--detach");
		expect(ultrathinkCheckout(home).onMain).toBe(true);
		git(home, "checkout", "-q", "-b", "w5/other");
		commit(home);
		expect(ultrathinkCheckout(home)).toMatchObject({
			branch: "w5/other",
			onMain: false,
			modified: false,
		});
	});

	test("a folder inside another repository is not judged by it", () => {
		const inner = join(clone(), "vendor");
		mkdirSync(inner);
		expect(ultrathinkCheckout(inner)).toEqual({});
	});

	test("start refuses a checkout that is not on main unless told otherwise, and leaves no run", async () => {
		const home = clone();
		git(home, "checkout", "-q", "-b", "w5/other");
		commit(home);
		const request = join(root, "request.txt");
		writeFileSync(request, "Plan the storage migration.");
		const runs = join(root, "runs");
		const printed: string[] = [];
		const code = await main(["start", "--project", root, "--request-file", request], {
			root: runs,
			env: { ULTRATHINK_HOST: "claude-code" },
			home,
			print: async (text) => {
				printed.push(text);
			},
		});
		expect(code).toBe(1);
		expect(printed.join()).toContain("w5/other, not main");
		expect(readdirSync(root)).not.toContain("runs");
	});
});
