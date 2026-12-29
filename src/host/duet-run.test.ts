// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processIdentity } from "../swarm/lane.ts";
import { UPLIFT_SYSTEM_PROMPT } from "../uplift/prompt.ts";
import { ultrathinkCheckout } from "./duet-checkout.ts";
import { main } from "./duet-cli.ts";
import { launchWorker } from "./duet-detach.ts";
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
import { processAlive } from "./grokbot.ts";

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

	test("events that several processes append at once are all kept whole", async () => {
		const { runId } = create();
		const writer = join(root, "writer.ts");
		writeFileSync(
			writer,
			`import { appendEvent } from ${JSON.stringify(join(import.meta.dir, "duet-run.ts"))};
			for (let i = 0; i < 300; i++)
				appendEvent(${JSON.stringify(root)}, "${runId}", { type: "engine", label: process.argv[2] + "-" + i });`,
		);
		const writers = ["a", "b", "c", "d"].map((name) =>
			Bun.spawn([process.execPath, writer, name], { stderr: "inherit" }),
		);
		expect(await Promise.all(writers.map((process) => process.exited))).toEqual([0, 0, 0, 0]);
		const labels = readEvents(root, runId).flatMap((event) =>
			event.type === "engine" ? [event.label] : [],
		);
		expect(new Set(labels).size).toBe(1200);
		expect(labels).toHaveLength(1200);
		const lines = readFileSync(join(root, runId, "events.jsonl"), "utf8").split("\n");
		expect(lines.filter(Boolean)).toHaveLength(1201);
	});

	test("a pid that another user's process has taken over is not the worker", () => {
		const taken = spyOn(process, "kill").mockImplementation(() => {
			throw Object.assign(new Error("not permitted"), { code: "EPERM" });
		});
		try {
			const startTime = processIdentity(process.pid) as string;
			expect(processAlive({ pid: process.pid, startTime })).toBe(true);
			expect(processAlive({ pid: process.pid, startTime: "proc:1" })).toBe(false);
		} finally {
			taken.mockRestore();
		}
	});

	test("a repeated cancel still stops a worker that outlived the first one", async () => {
		const { runId } = create();
		const stray = Bun.spawn(["sleep", "60"]);
		const startTime = processIdentity(stray.pid) as string;
		updateRun(root, runId, (run) => ({
			...run,
			status: "cancelled",
			worker: { pid: stray.pid, startTime, run: "r" },
		}));
		const printed: string[] = [];
		const print = async (text: string): Promise<void> => {
			printed.push(text);
		};
		expect(await main(["cancel", runId], { root, env: {}, home: root, print })).toBe(0);
		expect(JSON.parse(printed[0] as string)).toEqual({ runId, status: "cancelled", stopped: true });
		await stray.exited;
		expect(stray.signalCode).toBe("SIGTERM");
	});

	test("a worker that cannot be started is reported, not taken as launched", () => {
		writeFileSync(join(root, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const launch = launchWorker({
			home: join(root, "missing"),
			runId: "duet-mj000000-00000000",
			project: root,
			env: { PATH: root },
		});
		expect(launch).toBeUndefined();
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

	test("equal requests in flight at once keep one stored answer each, and a resume asks for neither", async () => {
		const slow = Promise.withResolvers<string>();
		const replies = [slow.promise, Promise.resolve("quick")];
		let asked = 0;
		const model = () => replies[asked++] as Promise<string>;
		const first = journal(model);
		const both = [first.complete("graph", "same"), first.complete("graph", "same")];
		await both[1];
		slow.resolve("slow");
		expect(await Promise.all(both)).toEqual(["slow", "quick"]);

		const second = journal(model);
		const again = [await second.complete("graph", "same"), await second.complete("graph", "same")];
		expect(again.sort()).toEqual(["quick", "slow"]);
		expect(asked).toBe(2);
	});

	test("a run that was taken away replays nothing more and counts no failed call", async () => {
		await journal(async () => "stored").complete("s", "u");
		const events: string[] = [];
		const taken = createWriteThroughJournal({
			dir: root,
			complete: () => Promise.reject(new Error("asked")),
			beforeCall: () => {
				throw new Error("cancelled");
			},
			onDown: () => undefined,
			onEvent: (event) => events.push(event.type),
		});
		await expect(taken.complete("s", "u")).rejects.toThrow("cancelled");
		await expect(taken.complete("s", "new")).rejects.toThrow("cancelled");
		expect(events).toEqual([]);
		expect(taken.failures()).toEqual([]);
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

	test("a checkout git cannot read is not taken for an installed copy", () => {
		const home = join(root, "broken");
		mkdirSync(home);
		expect(ultrathinkCheckout(home)).toEqual({});
		writeFileSync(join(home, ".git"), "gitdir: /nowhere\n");
		expect(ultrathinkCheckout(home)).toEqual({ onMain: false });
	});

	/** Starts from `home` and returns what a refusal printed. */
	async function refusal(home: string): Promise<string> {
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
		expect(readdirSync(root)).not.toContain("runs");
		return printed.join();
	}

	test("start refuses a checkout that is not on main, and leaves no run", async () => {
		const home = clone();
		git(home, "checkout", "-q", "-b", "w5/other");
		commit(home);
		expect(await refusal(home)).toContain("w5/other, not main");
	});

	test("start refuses main with edits to tracked files; an untracked file is no edit", async () => {
		const home = clone();
		writeFileSync(join(home, "planner.ts"), "reviewed");
		expect(ultrathinkCheckout(home).modified).toBe(false);
		git(home, "add", "planner.ts");
		commit(home);
		writeFileSync(join(home, "planner.ts"), "edited");
		expect(await refusal(home)).toContain("uncommitted changes");
	});
});
