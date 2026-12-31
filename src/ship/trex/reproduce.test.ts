// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createEchoSandboxHost } from "./host.ts";
import { parseRunPlan } from "./plans.ts";
import {
	type ArtifactChecker,
	EVIDENCE_EXCERPT_CHARS,
	evidenceComments,
	type ReproStep,
	runRepro,
} from "./reproduce.ts";

function plan() {
	return parseRunPlan({
		repo: "o/r",
		steps: [{ cmd: ["bun", "test"], requiredArtifacts: ["junit.xml"] }],
		timeoutMs: 60_000,
		rehearsalRequired: false,
	});
}

describe("runRepro", () => {
	test("reproduces when steps pass with artifacts on record", async () => {
		const host = createEchoSandboxHost({
			onRun: () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
		});
		const checker: ArtifactChecker = () => ["junit.xml"];
		const report = await runRepro(plan(), host, "/w/1", {
			cls: "standard",
			artifactChecker: checker,
			now: 0,
		});
		expect(report.reproduced).toBe(true);
		expect(report.steps).toHaveLength(1);
		expect(host.liveHandles(10)).toBe(0);
	});

	test("disabled trex records a skipped stage run and acquires no handle", async () => {
		let runs = 0;
		const host = createEchoSandboxHost({
			onRun: () => {
				runs += 1;
				return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
			},
		});
		const report = await runRepro(plan(), host, "/w/1", {
			cls: "standard",
			now: 0,
			stages: { trex: false },
			env: { MUSE_TREX: "on" },
		});
		expect(runs).toBe(0);
		expect(report).toEqual({
			repo: "o/r",
			cls: "standard",
			reproduced: false,
			steps: [],
			stageRun: { stage: "trex", status: "skipped", detail: "disabled by ship.stages.trex" },
		});
		expect(host.liveHandles(10)).toBe(0);
	});

	test("fails the reproduction on missing artifacts", async () => {
		const host = createEchoSandboxHost({
			onRun: () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
		});
		const report = await runRepro(plan(), host, "/w/1", { cls: "standard", now: 0 });
		expect(report.reproduced).toBe(false);
		const first: ReproStep | undefined = report.steps[0];
		expect(first?.artifactsMissing).toEqual(["junit.xml"]);
		expect(host.liveHandles(10)).toBe(0);
	});

	test("keeps per-step artifacts when two steps share the same command", async () => {
		const host = createEchoSandboxHost({
			onRun: () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
		});
		const dup = parseRunPlan({
			repo: "o/r",
			steps: [
				{ cmd: ["bun", "test"], requiredArtifacts: ["first.xml"] },
				{ cmd: ["bun", "test"], requiredArtifacts: ["second.xml"] },
			],
			timeoutMs: 60_000,
			rehearsalRequired: false,
		});
		const report = await runRepro(dup, host, "/w/1", {
			cls: "standard",
			artifactChecker: (_workdir, paths) => paths.filter((path) => path === "first.xml"),
			now: 0,
		});
		expect(report.reproduced).toBe(false);
		expect(report.steps[0]?.artifactsFound).toEqual(["first.xml"]);
		expect(report.steps[0]?.artifactsMissing).toEqual([]);
		expect(report.steps[1]?.artifactsFound).toEqual([]);
		expect(report.steps[1]?.artifactsMissing).toEqual(["second.xml"]);
		expect(host.liveHandles(10)).toBe(0);
	});

	test("reports only required artifacts even when the checker returns extras", async () => {
		const host = createEchoSandboxHost({
			onRun: () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
		});
		const report = await runRepro(plan(), host, "/w/1", {
			cls: "standard",
			artifactChecker: () => ["junit.xml", "unrelated.log"],
			now: 0,
		});
		expect(report.steps[0]?.artifactsFound).toEqual(["junit.xml"]);
		expect(report.steps[0]?.artifactsMissing).toEqual([]);
		expect(host.liveHandles(10)).toBe(0);
	});

	test("sizes the handle lease from the plan budget and renews it between steps", async () => {
		// Regression (TREX pilot, substrate PR #731, 2026-12-31): the
		// host default lease is fixture-scale (60_000 on the runner
		// host, 1_000 here). Each step below consumes 30_000 of clock
		// (90_000 total, past any single step's 60_000 timeout), so
		// on the default lease the handle is reaped mid-plan and the
		// second step dies. runRepro must acquire with a lease sized
		// from the plan's total declared budget and heartbeat
		// between steps so the three-step plan survives.
		let t = 0;
		const clock = () => t;
		const host = createEchoSandboxHost({
			limits: { leaseMs: 1_000 },
			onRun: () => {
				t += 30_000;
				return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
			},
		});
		const three = parseRunPlan({
			repo: "o/r",
			steps: [{ cmd: ["a"] }, { cmd: ["b"] }, { cmd: ["c"] }],
			timeoutMs: 60_000,
			rehearsalRequired: false,
		});
		const report = await runRepro(three, host, "/w/1", { cls: "standard", now: clock });
		expect(report.reproduced).toBe(true);
		expect(report.steps).toHaveLength(3);
		expect(host.liveHandles(clock())).toBe(0);
	});

	test("fails the reproduction on nonzero exit and always yields", async () => {
		const host = createEchoSandboxHost({
			onRun: () => ({ exitCode: 1, stdout: "boom", stderr: "", timedOut: false }),
		});
		const report = await runRepro(
			parseRunPlan({
				repo: "o/r",
				steps: [{ cmd: ["bun", "test"] }],
				timeoutMs: 60_000,
				rehearsalRequired: false,
			}),
			host,
			"/w/1",
			{ cls: "light", now: 0 },
		);
		expect(report.reproduced).toBe(false);
		expect(host.liveHandles(10)).toBe(0);
	});
});

describe("evidenceComments", () => {
	test("posts one comment per step with command, exit, and output", async () => {
		const host = createEchoSandboxHost({
			onRun: () => ({ exitCode: 0, stdout: "1 pass", stderr: "", timedOut: false }),
		});
		const report = await runRepro(plan(), host, "/w/1", {
			cls: "standard",
			artifactChecker: () => ["junit.xml"],
			now: 0,
		});
		const comments = evidenceComments(report, "F-1");
		expect(comments).toHaveLength(1);
		expect(comments[0]?.body).toContain("bun test");
		expect(comments[0]?.body).toContain("exit 0");
		expect(comments[0]?.body).toContain("1 pass");
		expect(comments[0]?.findingId).toBe("F-1");
	});

	test("unreproduced runs post exactly one summary and no findings", async () => {
		const host = createEchoSandboxHost({
			onRun: () => ({ exitCode: 1, stdout: "", stderr: "nope", timedOut: false }),
		});
		const report = await runRepro(plan(), host, "/w/1", { cls: "light", now: 0 });
		const comments = evidenceComments(report, "F-9");
		expect(comments).toHaveLength(1);
		expect(comments[0]?.body).toContain("could not reproduce");
		expect(comments[0]?.findingId).toBeUndefined();
	});

	test("bounds output excerpts to the excerpt budget", async () => {
		expect(EVIDENCE_EXCERPT_CHARS).toBeGreaterThan(0);
		const host = createEchoSandboxHost({
			onRun: () => ({
				exitCode: 0,
				stdout: "x".repeat(EVIDENCE_EXCERPT_CHARS + 100),
				stderr: "",
				timedOut: false,
			}),
		});
		const report = await runRepro(plan(), host, "/w/1", {
			cls: "standard",
			artifactChecker: () => ["junit.xml"],
			now: 0,
		});
		expect(report.steps[0]?.output).toHaveLength(EVIDENCE_EXCERPT_CHARS);
	});

	test("honors per-step timeouts over the plan default", async () => {
		const timeouts: (number | undefined)[] = [];
		const host = createEchoSandboxHost({
			onRun: () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
		});
		const withTimeout = parseRunPlan({
			repo: "o/r",
			steps: [{ cmd: ["bun", "test"], timeoutMs: 5 }],
			timeoutMs: 60_000,
			rehearsalRequired: false,
		});
		const proxied = {
			acquire: host.acquire.bind(host),
			yield: host.yield.bind(host),
			kill: host.kill.bind(host),
			killAll: host.killAll.bind(host),
			liveHandles: host.liveHandles.bind(host),
			limits: host.limits,
			async run(handle: never, cmd: readonly string[], options: { timeoutMs?: number }) {
				timeouts.push(options.timeoutMs);
				return host.run(handle, cmd, { timeoutMs: 1_000, now: 0 });
			},
		};
		await runRepro(withTimeout, proxied as never, "/w/1", { cls: "light", now: 0 });
		expect(timeouts).toEqual([5]);
	});
});

test("escapes artifact names in the unreproduced summary", async () => {
	const host = createEchoSandboxHost({
		onRun: () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
	});
	const evil = parseRunPlan({
		repo: "o/r",
		steps: [{ cmd: ["x"], requiredArtifacts: ["a`b\nc```d"] }],
		timeoutMs: 60_000,
		rehearsalRequired: false,
	});
	const report = await runRepro(evil, host, "/w/1", { cls: "light", now: 0 });
	const [comment] = evidenceComments(report);
	expect(report.reproduced).toBe(false);
	expect(comment?.body).not.toContain("```");
	expect(comment?.body).toContain("a'b");
});

test("flattens newlines and escapes repo in summaries", async () => {
	const hostile = {
		repo: "o/r`\nINJECTED",
		cls: "light",
		reproduced: false,
		steps: [
			{
				cmd: ["x\ny"],
				exitCode: 1,
				timedOut: false,
				output: "",
				artifactsFound: [],
				artifactsMissing: [],
			},
		],
	};
	const [comment] = evidenceComments(hostile as never);
	expect(comment?.body).not.toContain("```");
	expect(comment?.body).not.toContain("INJECTED\n");
	expect(comment?.body).toContain("o/r'");
});
