// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Runs the real `bin/ultrathink-duet` in child processes, with a stub in place of the `claude` CLI. Kills are real
 * SIGKILLs of the worker, so what a resume finds is what a crash leaves behind.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { waitUntil } from "../test.helpers.ts";

const REPO = resolve(import.meta.dir, "../..");
const REQUEST =
	"Build a small TypeScript CLI that converts CSV files to JSON with streaming and tests.";
const TIMEOUT_MS = 120_000;

let box: string;
let home: string;
let project: string;
let model: string;
let bin: string;
let env: Record<string, string>;
/** Workers a failed test may leave stopped or hanging. */
const workers: number[] = [];

function script(path: string, body: string): void {
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
}

beforeEach(() => {
	box = realpathSync(mkdtempSync(join(tmpdir(), "ut-duet-")));
	home = join(box, "home");
	project = join(box, "project");
	model = join(box, "model");
	bin = join(box, "bin");
	const config = join(home, ".config", "ultrathink");
	for (const dir of [config, project, model, bin]) mkdirSync(dir, { recursive: true });
	const claude = join(bin, "stub-claude");
	script(
		claude,
		`exec "${process.execPath}" "${join(import.meta.dir, "duet-model.fixture.ts")}" "${model}" "$@"`,
	);
	writeFileSync(join(config, "config.json"), JSON.stringify({ claude: { bin: claude } }));
	// No user manager: every detached start in these tests takes the plain-process route unless a test plants one.
	script(join(bin, "systemctl"), "exit 1");
	env = {
		HOME: home,
		PATH: `${bin}:${process.env.PATH}`,
		BUN: process.execPath,
		ULTRATHINK_DECISIONS: "0",
		ULTRATHINK_HOST: "claude-code",
	};
});

/** Every stub call so far: the process that made it and what it was asked. */
function calls(): Array<{ pid: number; request: string }> {
	const log = join(model, "calls.log");
	if (!existsSync(log)) return [];
	return readFileSync(log, "utf8")
		.trim()
		.split("\n")
		.map((entry) => {
			const [pid, request] = entry.split(" ");
			return { pid: Number(pid), request: request as string };
		});
}

function kill(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// reason: a stub that has answered is gone already
	}
}

afterEach(() => {
	for (const pid of [...workers.splice(0), ...calls().map((call) => call.pid)]) kill(pid);
	rmSync(box, { recursive: true, force: true });
});

type Line = Record<string, unknown> & { runId: string; status: string };

function cli(args: string[], input = ""): { code: number | null; lines: Line[]; text: string } {
	const result = spawnSync(join(REPO, "bin", "ultrathink-duet"), args, {
		env,
		input,
		encoding: "utf8",
	});
	if (result.stderr) throw new Error(result.stderr);
	const lines = result.stdout
		.split("\n")
		.filter((entry) => entry.startsWith("{"))
		.map((entry) => JSON.parse(entry) as Line);
	return { code: result.status, lines, text: result.stdout };
}

// A pull request's checkout is never on main, so every start here has to say that this is meant.
const START = ["start", "--stdin", "--allow-off-main"];

function start(...extra: string[]): ReturnType<typeof cli> {
	return cli([...START, "--project", project, ...extra], REQUEST);
}

const statusOf = (runId: string): Line => cli(["status", runId]).lines[0] as Line;

/**
 * Starts a run in its own process whose model answers `answered` calls and then hangs. Returns once those are stored and
 * every further call the planner has started is on record with the stub.
 */
async function startAndStall(answered: number) {
	writeFileSync(join(model, "limit"), String(answered));
	const worker = Bun.spawn([join(REPO, "bin", "ultrathink-duet"), ...START, "--project", project], {
		env,
		stdin: new TextEncoder().encode(REQUEST),
		stdout: "pipe",
		stderr: "inherit",
	});
	workers.push(worker.pid);
	const first = await worker.stdout.getReader().read();
	const { runId } = JSON.parse(new TextDecoder().decode(first.value).split("\n")[0] ?? "") as Line;
	const dir = join(home, ".local/state/ultrathink-duet/runs", runId);
	const count = (type: string): number =>
		readFileSync(join(dir, "events.jsonl"), "utf8").split(`"type":"${type}"`).length - 1;
	let settledAt = 0;
	await waitUntil(
		() => {
			const stalled =
				calls().length > answered &&
				count("call-started") === calls().length &&
				count("call-stored") === answered;
			if (!stalled) settledAt = 0;
			else settledAt ||= Date.now();
			return stalled && Date.now() - settledAt > 300;
		},
		{ timeoutMs: 60_000, name: "the run to stall" },
	);
	return { worker, runId };
}

describe("ultrathink-duet: a worker that is killed", () => {
	test(
		"is held, and resume asks the model only for what was never answered",
		async () => {
			// One uplift, one graph, then the first node's branches: from the third on they hang.
			const { worker, runId } = await startAndStall(4);
			const asked = calls();
			worker.kill("SIGKILL");
			await worker.exited;

			const held = statusOf(runId);
			expect(held.status).toBe("held");
			expect(held.reason).toContain("interrupted");
			expect(held.modelCalls).toEqual({ answered: 4, interrupted: asked.length - 4 });
			expect(cli(["result", runId]).code).toBe(3);

			rmSync(join(model, "limit"));
			const resumed = cli(["resume", runId]);
			expect(resumed.code).toBe(0);
			expect(resumed.lines.map((entry) => entry.status)).toEqual(["running", "planned"]);

			const answered = new Set(asked.slice(0, 4).map((call) => call.request));
			const later = calls()
				.slice(asked.length)
				.map((call) => call.request);
			expect(answered.size).toBe(4);
			expect(later.filter((request) => answered.has(request))).toEqual([]);
			// Nothing is paid for twice in the second run either, and it did ask for the interrupted calls.
			expect(new Set(later).size).toBe(later.length);
			for (const call of asked.slice(4)) expect(later).toContain(call.request);

			const plan = cli(["result", runId]);
			expect(plan.code).toBe(0);
			expect(plan.text).toContain("Ship a streaming CSV to JSON CLI");
		},
		TIMEOUT_MS,
	);

	test(
		"leaves its run open: the same request joins it, another request does not",
		async () => {
			const { worker, runId } = await startAndStall(0);
			const joined = start();
			expect(joined.code).toBe(0);
			expect(joined.lines).toHaveLength(1);
			expect(joined.lines[0]).toMatchObject({ existing: true, runId, status: "running" });
			expect(calls()).toHaveLength(1);

			worker.kill("SIGKILL");
			await worker.exited;
			expect(start().lines[0]).toMatchObject({ existing: true, runId, status: "held" });

			rmSync(join(model, "limit"));
			const other = cli(
				[...START, "--project", project],
				"Write a migration guide for the storage layer.",
			);
			expect(other.lines.at(-1)?.status).toBe("planned");
			expect(other.lines[0]?.runId).not.toBe(runId);
			const listed = cli(["list", "--open", "--project", project]).lines;
			expect(listed.map((entry) => entry.runId)).toEqual([runId]);
			expect(cli(["list"]).lines).toHaveLength(2);
		},
		TIMEOUT_MS,
	);
});

describe("ultrathink-duet: an uplift reply the planner cannot use", () => {
	test(
		"is asked for once more and the run plans",
		() => {
			writeFileSync(join(model, "bad-uplift"), "1");
			const run = start();
			expect(run.lines.at(-1)?.status).toBe("planned");
			const [first, second] = calls();
			expect(second?.request).toBe(first?.request);
		},
		TIMEOUT_MS,
	);

	test(
		"holds the run when the second is no better, stores neither, and resume asks afresh",
		() => {
			writeFileSync(join(model, "bad-uplift"), "2");
			const run = start();
			const runId = run.lines[0]?.runId as string;
			const held = statusOf(runId);
			expect(held.status).toBe("held");
			expect(held.reason).toContain("the uplift reply was rejected twice");
			expect(held.modelCalls).toMatchObject({ answered: 0 });
			// Nothing was planned on top of a spec that was never accepted.
			expect(calls()).toHaveLength(2);

			const resumed = cli(["resume", runId]);
			expect(resumed.lines.at(-1)?.status).toBe("planned");
		},
		TIMEOUT_MS,
	);
});

describe("ultrathink-duet: cancel", () => {
	test(
		"stops the worker and its model calls, and the run cannot be resumed",
		async () => {
			const { worker, runId } = await startAndStall(0);
			const cancelled = cli(["cancel", runId]);
			expect(cancelled.lines[0]).toEqual({ runId, status: "cancelled", stopped: true });
			await worker.exited;
			const [call] = calls();
			await waitUntil(() => spawnSync("kill", ["-0", String(call?.pid)]).status !== 0, {
				name: "the model call to end",
			});

			expect(cli(["resume", runId])).toMatchObject({ code: 1, lines: [{ status: "cancelled" }] });
			expect(calls()).toHaveLength(1);
			// The request is free again: starting it makes a new run.
			rmSync(join(model, "limit"));
			expect(start().lines[0]?.runId).not.toBe(runId);
		},
		TIMEOUT_MS,
	);
});

describe("ultrathink-duet: cancel of a worker that ignores SIGTERM", () => {
	test(
		"kills it together with its model calls",
		async () => {
			const { worker, runId } = await startAndStall(0);
			// A stopped process keeps SIGTERM pending, as one that is stuck in a blocking call does.
			worker.kill("SIGSTOP");
			expect(cli(["cancel", runId]).lines[0]).toEqual({
				runId,
				status: "cancelled",
				stopped: true,
			});
			await worker.exited;
			expect(worker.signalCode).toBe("SIGKILL");
			const [call] = calls();
			await waitUntil(() => spawnSync("kill", ["-0", String(call?.pid)]).status !== 0, {
				name: "the model call to end",
			});
			expect(statusOf(runId).modelCalls).toEqual({ answered: 0, interrupted: 1 });
		},
		TIMEOUT_MS,
	);
});

describe("ultrathink-duet: a model that stops answering", () => {
	test(
		"holds the run with the cause, and resume finishes it from the stored answers",
		() => {
			writeFileSync(join(model, "limit"), "2 fail");
			const broken = start();
			const { runId } = broken.lines[0] as Line;
			expect(broken.code).toBe(3);
			expect(broken.lines[1]?.status).toBe("held");
			expect(broken.lines[1]?.reason).toContain("invalid request");
			const before = calls();

			rmSync(join(model, "limit"));
			expect(cli(["resume", runId]).lines.at(-1)?.status).toBe("planned");
			const answered = before.slice(0, 2).map((call) => call.request);
			const later = calls().slice(before.length);
			expect(later.filter((call) => answered.includes(call.request))).toEqual([]);
		},
		TIMEOUT_MS,
	);
});

describe("ultrathink-duet: a finished run", () => {
	test(
		"takes answers, puts them in the plan, and keeps secrets out of its files",
		() => {
			const token = ["ghp", "A".repeat(36)].join("_");
			const run = cli([...START, "--project", project], `${REQUEST} Use ${token} to publish.`);
			const { runId } = run.lines[0] as Line;
			const done = run.lines[1] as Line & { questions: Array<{ id: string }> };
			expect(done.status).toBe("planned");
			expect(done.note).toContain("masked");
			expect(done.questions.map((question) => question.id)).toEqual(["q1"]);

			expect(cli(["answers", runId, "--stdin"], '{"answers":{"q9":"x"}}').code).toBe(1);
			expect(cli(["answers", runId, "--stdin"], "not json").code).toBe(2);
			const reply = JSON.stringify({ answers: { q1: `JSON lines, see ${token}` } });
			const recorded = cli(["answers", runId, "--stdin"], reply);
			expect(recorded.lines[0]).toEqual({ runId, recorded: 1, questions: [] } as never);
			const plan = cli(["result", runId]).text;
			expect(plan).toContain("Answer: JSON lines, see [redacted]");

			const dir = join(home, ".local/state/ultrathink-duet/runs", runId);
			const files = readdirSync(dir, { recursive: true, encoding: "utf8" })
				.map((name) => join(dir, name))
				.filter((path) => statSync(path).isFile());
			expect(files.length).toBeGreaterThan(20);
			expect(files.filter((path) => readFileSync(path, "utf8").includes(token))).toEqual([]);
			expect(files.filter((path) => (statSync(path).mode & 0o077) !== 0)).toEqual([]);
		},
		TIMEOUT_MS,
	);

	test(
		"is not joined: the same request plans again",
		() => {
			const [first] = start().lines;
			const again = start().lines;
			expect(again.map((entry) => entry.status)).toEqual(["running", "planned"]);
			expect(again[0]?.runId).not.toBe(first?.runId);
		},
		TIMEOUT_MS,
	);
});

describe("ultrathink-duet: --detach", () => {
	test(
		"without a user manager the worker is a detached process that finishes the plan",
		async () => {
			const started = start("--detach").lines[0] as Line;
			expect(started).toMatchObject({ status: "queued", launch: { mode: "process" } });
			await waitUntil(() => statusOf(started.runId).status === "planned", {
				timeoutMs: 90_000,
				intervalMs: 200,
				name: "the detached plan",
			});
			expect(cli(["result", started.runId]).code).toBe(0);
		},
		TIMEOUT_MS,
	);

	test(
		"with one, the worker is the unit ut-<run id>, without sudo and without the caller's secrets",
		() => {
			const argv = join(box, "systemd-run.argv");
			script(join(bin, "systemctl"), "exit 0");
			script(join(bin, "systemd-run"), `printf '%s\\n' "$@" > "${argv}"`);
			env.SUBSTRATE_TOKEN = "caller-only";
			const started = start("--detach").lines[0] as Line;
			const unit = `ut-${started.runId}`;
			expect(started.launch).toEqual({ mode: "systemd", unit });
			expect(String(started.warnings)).toContain("SUBSTRATE_TOKEN");
			const args = readFileSync(argv, "utf8").trim().split("\n");
			expect(args.slice(0, 4)).toEqual(["--user", "--collect", "--quiet", `--unit=${unit}`]);
			expect(args.slice(-3)).toEqual([
				join(REPO, "bin", "ultrathink-duet"),
				"resume",
				started.runId,
			]);
			expect(args).toContain(`--setenv=HOME=${home}`);
			expect(args.join()).not.toContain("caller-only");
			expect(statusOf(started.runId).launch).toEqual({ mode: "systemd", unit });

			// Its worker is on the way: a second launch would only collide with the unit.
			rmSync(argv);
			expect(cli(["resume", started.runId, "--detach"])).toMatchObject({
				code: 3,
				lines: [{ status: "queued", launch: { mode: "systemd", unit } }],
			});
			expect(existsSync(argv)).toBe(false);
		},
		TIMEOUT_MS,
	);

	test("a background worker that has to refuse leaves the cause in the run", () => {
		script(join(bin, "systemctl"), "exit 0");
		script(join(bin, "systemd-run"), "exit 0");
		const { runId } = start("--detach").lines[0] as Line;
		rmSync(project, { recursive: true });
		expect(cli(["resume", runId]).code).toBe(1);
		const held = statusOf(runId);
		expect(held.status).toBe("held");
		expect(held.reason).toContain("project folder is gone");
	});
});

describe("ultrathink-duet: refusals", () => {
	test("a request the planner turns away ends as skipped, not held, and asks no model", () => {
		for (const request of ["raw: just answer this", "yes"]) {
			const run = cli([...START, "--project", project], request);
			expect(run).toMatchObject({ code: 0, lines: [{ status: "running" }, { status: "skipped" }] });
		}
		expect(calls()).toEqual([]);
	});

	test("a run plans with planning switched off for the host, and says so", () => {
		const off = spawnSync(join(REPO, "bin", "ultrathink"), ["off"], { env, encoding: "utf8" });
		expect(off.status).toBe(0);
		const run = cli([...START, "--project", project], "yes");
		expect(String(run.lines[0]?.warnings)).toContain("switched off for claude-code");
	});

	test("wrong usage exits 2, an unknown or malformed run id exits 1, and neither starts anything", () => {
		expect(cli(["plan"]).code).toBe(2);
		expect(cli(["start", "--project", project, "--sdtin"], REQUEST).code).toBe(2);
		expect(cli([...START, "--project", join(box, "missing")], REQUEST).code).toBe(2);
		expect(cli([...START, "--project", project, "--host", "omp"], REQUEST).code).toBe(2);
		expect(cli([...START, "--project", project], "  \n").code).toBe(2);
		expect(cli(["status", "duet-mj000000-00000000"]).code).toBe(1);
		expect(cli(["status", "../../etc"]).code).toBe(1);
		expect(calls()).toEqual([]);
		expect(cli(["list"]).lines).toEqual([]);
	});
});
