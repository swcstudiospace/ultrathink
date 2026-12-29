// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportSuccessAttempts, runWithAttemptReporting } from "../completion-report.ts";
import { openRunLog, RunBusyError, RunLogError } from "../continuum/run-log.ts";
import { defaultConfig } from "../config.ts";
import { planningRunsDir, runResumablePlanning } from "./resumable-planning.ts";
import {
	Bill,
	fakeModel,
	type Host,
	planOnce,
	PROMPT,
	stateDirOf,
	STEERING,
} from "./resumable-planning.worker.ts";

const WORKER = join(import.meta.dir, "resumable-planning.worker.ts");
const HOSTS = ["hook", "omp"] as const;

let root: string;
let bill: Bill;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "resumable-"));
	bill = new Bill(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const runs = (): string[] => {
	const dir = planningRunsDir(stateDirOf(root));
	return existsSync(dir) ? readdirSync(dir) : [];
};
const onlyRun = (): string => {
	const logs = runs().filter((name) => name.endsWith(".log"));
	expect(logs).toHaveLength(1);
	return join(planningRunsDir(stateDirOf(root)), logs[0] ?? "");
};

/** What a plan that nothing interrupted asks and says. The model answers by position, so any other order shows. */
async function uninterrupted(host: Host) {
	const elsewhere = mkdtempSync(join(tmpdir(), "resumable-whole-"));
	try {
		const paid = new Bill(elsewhere);
		const record = await planOnce(elsewhere, host, fakeModel(paid));
		return { asked: paid.paid(), xml: record?.result.xml, accounting: record?.promptAccounting };
	} finally {
		rmSync(elsewhere, { recursive: true, force: true });
	}
}

/** Plans in a child process and kills it with SIGKILL while it waits for the answer to its `call`th question. */
async function killAt(host: Host, call: number): Promise<void> {
	const child = Bun.spawn([process.execPath, WORKER, root, host, String(call)], {
		stdout: "pipe",
		stderr: "inherit",
	});
	const { value } = await child.stdout.getReader().read();
	expect(new TextDecoder().decode(value)).toBe("reached\n");
	child.kill("SIGKILL");
	await child.exited;
	expect(child.signalCode).toBe("SIGKILL");
}

/** Leaves the run as a crash would: the plan is cancelled at the `call`th question. */
async function stopAt(call: number, host: Host = "hook"): Promise<void> {
	const flight = new AbortController();
	const model = fakeModel(bill, async (position) => {
		if (position === call) {
			flight.abort();
			throw Object.assign(new Error("stopped"), { name: "AbortError" });
		}
	});
	await planOnce(root, host, model, { deps: { signal: flight.signal } }).catch(() => undefined);
	expect(bill.paid()).toHaveLength(call - 1);
}

describe.each(HOSTS)("a killed plan in the %s", (host) => {
	test.each([
		["graph", 2],
		["fill n1.4", 6],
		["select n1", 8],
		["fill n4.2", 0],
		["clarify", 0],
	] as const)("killed at %s, it resumes there and pays for nothing twice", async (stage, at) => {
		const whole = await uninterrupted(host);
		const call = at || whole.asked.indexOf(stage) + 1;
		expect(call).toBeGreaterThan(1);
		await killAt(host, call);
		expect(bill.paid()).toEqual(whole.asked.slice(0, call - 1));

		const record = await planOnce(root, host, fakeModel(bill));
		expect(bill.paid()).toEqual(whole.asked);
		expect(record?.result.xml).toBe(whole.xml ?? "");
		expect(record?.promptAccounting).toBe(whole.accounting);
		expect(record?.graph?.nodes.every((node) => node.thinking?.includes(STEERING))).toBe(true);
		expect(runs()).toEqual([]);
	});

	test("survives being killed again and again", async () => {
		const whole = await uninterrupted(host);
		for (const more of [3, 9, 20]) {
			// A resumed worker counts only the calls it makes itself.
			await killAt(host, more - bill.paid().length);
		}
		const record = await planOnce(root, host, fakeModel(bill));
		expect(bill.paid()).toEqual(whole.asked);
		expect(record?.result.xml).toBe(whole.xml ?? "");
	});
});

describe("which answers are reused", () => {
	const replan = async (
		overrides: Parameters<typeof planOnce>[3],
		stopped = 10,
	): Promise<string[]> => {
		await stopAt(stopped);
		await planOnce(root, "hook", fakeModel(bill), overrides);
		return bill.paid().slice(stopped - 1);
	};
	const config = defaultConfig();
	config.grok.baseUrl = "http://127.0.0.1:1/other";

	test("a cancelled plan of the same prompt continues", async () => {
		const whole = await uninterrupted("hook");
		expect(await replan({})).toEqual(whole.asked.slice(9));
	});

	test.each([
		["prompt", { input: { prompt: `${PROMPT} for admins` } }],
		["directory", { input: { cwd: "/" } }],
		["model", { deps: { engine: "claude:other" } }],
		["configuration", { deps: { config } }],
		["conversation", { deps: { conversation: () => "User: use Redis\n\nAssistant: done" } }],
	] as const)("another %s starts from nothing", async (_what, overrides) => {
		expect((await replan(overrides))[0]).toBe("uplift");
	});

	test("the prompt itself in the transcript is not another conversation", async () => {
		const before = "User: use Redis\n\nAssistant: noted";
		const flight = new AbortController();
		const model = fakeModel(bill, async (position) => {
			if (position === 5) {
				flight.abort();
				throw Object.assign(new Error("stopped"), { name: "AbortError" });
			}
		});
		const deps = { signal: flight.signal, conversation: () => before };
		await planOnce(root, "hook", model, { deps }).catch(() => undefined);
		const after = `${before}\n\nUser: ${PROMPT}\n\nUser: [Request interrupted by user]`;
		await planOnce(root, "hook", fakeModel(bill), { deps: { conversation: () => after } });
		expect(bill.paid().filter((question) => question === "uplift")).toHaveLength(1);
		expect(new Set(bill.paid()).size).toBe(bill.paid().length);
	});

	test("another session continues a first prompt, but not one that followed a conversation", async () => {
		const input = { session_id: "s2" };
		expect((await replan({ input }))[0]).not.toBe("uplift");

		const deps = { conversation: () => "User: use Redis\n\nAssistant: noted" };
		const already = bill.paid().length;
		const flight = new AbortController();
		const model = fakeModel(bill, async (position) => {
			if (position === 5) {
				flight.abort();
				throw Object.assign(new Error("stopped"), { name: "AbortError" });
			}
		});
		await planOnce(root, "hook", model, { deps: { ...deps, signal: flight.signal } }).catch(
			() => undefined,
		);
		await planOnce(root, "hook", fakeModel(bill), { input, deps });
		expect(bill.paid().slice(already)[4]).toBe("uplift");
	});

	test("answers older than a day are removed unused", async () => {
		await stopAt(10);
		const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
		const run = onlyRun();
		utimesSync(run, old, old);
		for (let i = 0; i < 250; i++) {
			const other = join(planningRunsDir(stateDirOf(root)), `other-${i}.log`);
			writeFileSync(other, "");
			utimesSync(other, old, old);
		}
		await planOnce(root, "hook", fakeModel(bill));
		expect(bill.paid()[9]).toBe("uplift");
		expect(runs()).toEqual([]);
	});

	test("an old run that is still at work, or an entry that cannot go, is left and the plan is still saved", async () => {
		const dir = planningRunsDir(stateDirOf(root));
		const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
		mkdirSync(join(dir, "not-a-run"), { recursive: true });
		const other = openRunLog(dir, "slow plan");
		try {
			for (const name of readdirSync(dir)) utimesSync(join(dir, name), old, old);
			await stopAt(10);
			expect(() => openRunLog(dir, "slow plan")).toThrow(RunBusyError);
			const logs = readdirSync(dir).filter((name) => name.endsWith(".log"));
			expect(logs).toHaveLength(2);
			other.append("still", "at work");
		} finally {
			other.close();
		}
	});

	test("the log is readable by its owner only", async () => {
		await stopAt(3);
		expect(statSync(onlyRun()).mode & 0o777).toBe(0o600);
	});
});

describe("a log that does not work never stops a plan", () => {
	const plansWhole = async (): Promise<void> => {
		const whole = await uninterrupted("hook");
		const already = bill.paid().length;
		const record = await planOnce(root, "hook", fakeModel(bill));
		expect(bill.paid().slice(already)).toEqual(whole.asked);
		expect(record?.graph?.nodes).toHaveLength(6);
		expect(record?.degraded).toBeUndefined();
	};

	test("its directory cannot be created", async () => {
		mkdirSync(stateDirOf(root));
		writeFileSync(planningRunsDir(stateDirOf(root)), "in the way");
		await plansWhole();
	});

	test("it is damaged: it is dropped, and the next crash is covered again", async () => {
		await stopAt(10);
		const path = onlyRun();
		writeFileSync(path, readFileSync(path, "utf8").replace("Step 1", "Step 0"));
		await plansWhole();
		expect(runs()).toEqual([]);
	});

	test("another process has it", async () => {
		await stopAt(10);
		const runId = Buffer.from(
			(onlyRun().split("/").at(-1) ?? "").replace(".log", ""),
			"hex",
		).toString();
		const other = openRunLog(planningRunsDir(stateDirOf(root)), runId);
		try {
			await plansWhole();
		} finally {
			other.close();
		}
	});

	test("it stops taking writes while the plan runs", async () => {
		const whole = await uninterrupted("hook");
		const model = fakeModel(bill, async (position) => {
			if (position === 7) appendFileSync(onlyRun(), "someone else\n");
		});
		const record = await planOnce(root, "hook", model);
		expect(bill.paid()).toEqual(whole.asked);
		expect(record?.result.xml).toBe(whole.xml ?? "");
		expect(runs()).toEqual([]);
	});
});

describe("runResumablePlanning", () => {
	type Plan = (complete: (system: string, user: string) => Promise<string>) => Promise<string>;
	let asked: string[];
	beforeEach(() => {
		asked = [];
	});
	const go = (plan: Plan, complete?: (system: string, user: string) => Promise<string>) =>
		runResumablePlanning({
			stateDir: root,
			sessionId: "s1",
			prompt: "p",
			history: "",
			context: "",
			scope: [],
			complete:
				complete ??
				(async (system, user) => {
					asked.push(`${system}/${user}`);
					return `answer ${asked.length}`;
				}),
			signal: new AbortController().signal,
			log: () => undefined,
			plan,
			finished: () => true,
		});
	const crash = () => Promise.reject(new Error("crashed"));

	test("a system prompt that a release changed is asked again", async () => {
		await go((ask) => ask("v1", "q").then(crash)).catch(() => undefined);
		expect(await go((ask) => ask("v2", "q"))).toBe("answer 2");
		expect(asked).toEqual(["v1/q", "v2/q"]);
	});

	test("a question asked twice keeps both answers apart, and a failed call is no answer", async () => {
		let calls = 0;
		const flaky = async () => {
			calls++;
			if (calls === 1) throw new Error("overloaded");
			return `answer ${calls}`;
		};
		const twice: Plan = async (ask) => {
			await ask("s", "q").catch(() => undefined);
			return `${await ask("s", "q")}, ${await ask("s", "q")}`;
		};
		await go(async (ask) => twice(ask).then(crash), flaky).catch(() => undefined);
		expect(calls).toBe(3);
		const again: Plan = async (ask) => `${await ask("s", "q")}, ${await ask("s", "q")}`;
		expect(await go(again, flaky)).toBe("answer 2, answer 3");
		expect(calls).toBe(3);
	});

	test("a failed call and the plan's own error reach the caller unchanged", async () => {
		const refused = new Error("refused");
		const failing = () => Promise.reject(refused);
		expect(await go((ask) => ask("s", "q"), failing).catch((error: unknown) => error)).toBe(
			refused,
		);
	});

	test("stored answers that only lead to the same crash are dropped", async () => {
		const poisoned: Plan = async (ask) => {
			const answer = await ask("s", "q");
			if (answer === "answer 1") throw new Error("crashed on it");
			return answer;
		};
		for (let i = 0; i < 3; i++) await expect(go(poisoned)).rejects.toThrow("crashed on it");
		expect(asked).toHaveLength(1);
		expect(await go(poisoned)).toBe("answer 2");
	});

	test("the billed attempts of a stored answer are still counted", async () => {
		const retried = async () => {
			reportSuccessAttempts(3);
			return "answer";
		};
		await go((ask) => runWithAttemptReporting(() => ask("s", "q")).then(crash), retried).catch(
			() => undefined,
		);
		let counted: number | undefined;
		await go(async (ask) => {
			const call = runWithAttemptReporting(() => ask("s", "q"));
			const answer = await call;
			counted = call.reportedAttempts;
			return answer;
		}, crash);
		expect(counted).toBe(3);
	});

	test("RunLogError never surfaces", async () => {
		mkdirSync(planningRunsDir(root), { recursive: true });
		const outcome = await go(async () => {
			rmSync(planningRunsDir(root), { recursive: true, force: true });
			return "planned";
		}).catch((error: unknown) => error);
		expect(outcome).not.toBeInstanceOf(RunLogError);
		expect(outcome).toBe("planned");
	});
});
