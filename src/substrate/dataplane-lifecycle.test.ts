// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../ship/types.ts";
import type { RecalledLesson } from "../teach/types.ts";
import type { TrackPlan, TrackingRefs } from "../track/types.ts";
import {
	changedLines,
	lifecycleContext,
	publishPlan,
	readPlanState,
	reportShellEffects,
	reportSpec,
	reportTrackerLookup,
	reportTrackerResults,
	startNode,
	trackTodos,
	writePlanState,
} from "./dataplane-lifecycle.ts";
import { DATAPLANE_ENV, fakeSubstrate, type FakeSubstrate } from "./dataplane.test-support.ts";
import { factDigest } from "./dataplane.ts";

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HEAD = "a".repeat(40);
const PATCH = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -10,2 +10,3 @@ fn\n-x\n+y\n";

function fakeGit(head = HEAD): Run {
	return (argv) => ({
		exitCode: 0,
		stderr: "",
		stdout: argv.includes("rev-parse")
			? `${head}\n`
			: argv.includes("diff")
				? "R100\tsrc/old.ts\tsrc/new.ts\nM\tsrc/a.ts\n"
				: PATCH,
	});
}

function setup(server: FakeSubstrate, run: Run = fakeGit()) {
	const stateDir = mkdtempSync(join(tmpdir(), "ut-dataplane-"));
	dirs.push(stateDir);
	const context = lifecycleContext({
		env: DATAPLANE_ENV,
		fetch: server.fetch,
		stateDir,
		cwd: stateDir,
		run,
	});
	if (!context) throw new Error("data plane off");
	return { context, stateDir };
}

const PLAN = {
	graphId: "g1",
	task: {},
	linearIssues: [
		{
			nodeId: "n1",
			title: "Parser",
			description: "Change src/a.ts and see https://example.com/x/y.html",
		},
	],
	linearSubIssues: [{ nodeId: "n1", step: 1, title: "Step", description: "Update `lib/util.py`." }],
} as unknown as TrackPlan;

const refs = (errors: string[] = []): TrackingRefs => ({
	graphId: "g1",
	status: "partial",
	linear: { nodes: { n1: { id: "L1", identifier: "X-1", url: "u", title: "t" } }, steps: {} },
	notion: { nodes: {}, steps: {} },
	errors,
	updatedAt: 0,
});

describe("data plane lifecycle", () => {
	test("publishing a plan reports its revision, cited paths, spec acknowledgement and stage boundary", async () => {
		const server = fakeSubstrate();
		const { context, stateDir } = setup(server);
		await publishPlan(context, {
			plan: PLAN,
			spec: "<spec/>",
			repo: "o/r",
			recallFailure: "timeout",
		});
		expect(server.reported("ultrathink.plan.revision")[0]).toMatchObject({
			graph_id: "g1",
			payload: { revision: 1 },
		});
		expect(server.reported("ultrathink.plan.paths")[0]).toMatchObject({
			node_id: "n1",
			repo: "o/r",
			payload: { paths: ["lib/util.py", "src/a.ts"] },
		});
		expect(server.reported("ultrathink.spec.ack")[0]).toMatchObject({
			payload: { specDigest: factDigest("<spec/>") },
		});
		expect(server.reported("ultrathink.stage.boundary")).toHaveLength(1);
		expect(server.reported("ultrathink.constraint.recall_failed")[0]).toMatchObject({
			payload: { why: "timeout" },
		});
		expect(readPlanState(stateDir, "g1")).toMatchObject({ baseCommit: HEAD, repo: "o/r" });
		await reportSpec(context, "g1");
		expect(server.reported("ultrathink.spec.report")[0]).toMatchObject({
			payload: { specDigest: factDigest("<spec/>") },
		});
	});

	test("republishing a plan with a changed spec reports the next revision", async () => {
		const server = fakeSubstrate();
		const { context } = setup(server);
		for (const spec of ["<spec/>", "<spec/>", "<spec>2</spec>"])
			await publishPlan(context, { plan: PLAN, spec });
		expect(server.reported("ultrathink.plan.revision").map((event) => event.payload)).toMatchObject(
			[{ revision: 1 }, { revision: 1 }, { revision: 2 }],
		);
	});

	test("starting a node asks the fence, the wave gate and drift, reporting the diff since the plan first", async () => {
		const server = fakeSubstrate();
		const { context, stateDir } = setup(server);
		writePlanState(stateDir, "g1", {
			baseCommit: "b".repeat(40),
			cited: ["src/old.ts", "src/a.ts"],
		});
		expect(await startNode(context, "g1", "n1")).toEqual([]);
		expect(server.queries).toEqual([
			"CF-ULTRATHINK-12 fence",
			"CF-ULTRATHINK-02 dispatch",
			"CF-ULTRATHINK-10 node",
			"CF-ULTRATHINK-06 for-plan",
		]);
		expect(server.reported("ultrathink.repo.diff")[0]).toMatchObject({
			payload: {
				baseCommit: "b".repeat(40),
				headCommit: HEAD,
				paths: ["src/new.ts", "src/a.ts"],
				renamedFrom: ["src/old.ts"],
			},
		});
		expect(server.acts).toEqual([
			{
				feature: "CF-ULTRATHINK-10",
				action: "create",
				input: { planSessionId: "g1", baseCommit: "b".repeat(40), headCommit: HEAD },
			},
		]);
	});

	test("a held wave, a drifted node and a transferred plan each mark the node HOLD", async () => {
		const server = fakeSubstrate({
			"CF-ULTRATHINK-12 fence": { allowed: false, fence: 2 },
			"CF-ULTRATHINK-02 dispatch": { allowed: false, wave: 2, basis: "gate" },
			"CF-ULTRATHINK-10 node": { blocked: true, status: "drifted", drift: "d1" },
		});
		const lines = await startNode(setup(server).context, "g1", "n1");
		expect(lines.filter((line) => line.startsWith("HOLD n1"))).toHaveLength(3);
	});

	test("publishing creates the spec revision, the closing node's constraints and criteria, and the assumed answers", async () => {
		const server = fakeSubstrate();
		const { context } = setup(server);
		await publishPlan(context, {
			plan: PLAN,
			spec: "<ACCEPTANCE_CRITERIA>\n- parses empty input\n</ACCEPTANCE_CRITERIA>",
			lessons: [
				{
					id: "l1",
					name: "utf8",
					description: "Do not split bytes",
					kind: "pitfall",
				} as RecalledLesson,
			],
			clarifications: [
				{
					id: "q1",
					question: "Which format?",
					header: "Format",
					why: "w",
					options: [],
					blocking: false,
					default: "json",
				},
				{
					id: "q2",
					question: "Which name?",
					header: "Name",
					why: "w",
					options: [],
					blocking: false,
					default: "a",
					answer: "b",
					source: "user",
				},
			],
		});
		expect(server.acts).toMatchObject([
			{ feature: "CF-ULTRATHINK-08", input: { planSessionId: "g1", executors: ["claude-code"] } },
			{ feature: "CF-ULTRATHINK-14", input: { nodeId: "n1", sourceMemory: "l1", binding: true } },
			{ feature: "CF-ULTRATHINK-15", input: { nodeId: "n1", criterion: "parses empty input" } },
			{ feature: "CF-ULTRATHINK-03", input: { defaultAnswer: "json", dependents: ["n1"] } },
		]);
		expect(server.acts).toHaveLength(4);
	});

	test("a follow-up that produced another plan is classified as replacing the earlier one", async () => {
		const server = fakeSubstrate();
		await publishPlan(setup(server).context, {
			plan: PLAN,
			spec: "<spec/>",
			followUp: { key: "g0|m", priorGraphId: "g0", hostSessionId: "s" },
		});
		expect(server.acts.filter((act) => act.feature === "CF-ULTRATHINK-18")).toEqual([
			{
				feature: "CF-ULTRATHINK-18",
				action: "classify",
				key: "g0|m",
				input: { effect: "replace", hostSessionId: "s" },
			},
			{ feature: "CF-ULTRATHINK-18", action: "restart", key: "g0|m", input: { newSession: "g1" } },
		]);
	});

	test("a commit command before any commit reports nothing as the node's work", async () => {
		const server = fakeSubstrate();
		const { context, stateDir } = setup(server);
		writePlanState(stateDir, "g1", { repo: "o/r", node: "n1", baseCommit: HEAD });
		await reportShellEffects(context, "g1", "git log --grep commit");
		await reportShellEffects(context, "g1", "git stash push");
		// Nor once HEAD has moved: neither command makes a commit.
		writePlanState(stateDir, "g1", { baseCommit: "b".repeat(40) });
		await reportShellEffects(context, "g1", "git log --grep commit");
		await reportShellEffects(context, "g1", "git commit --dry-run");
		expect(server.events).toEqual([]);
	});

	test("a head nothing has compared with the plan is reported as unknown drift", async () => {
		const server = fakeSubstrate({
			"CF-ULTRATHINK-10 node": { blocked: false, status: "unknown" },
		});
		const { context, stateDir } = setup(server);
		writePlanState(stateDir, "g1", { baseCommit: "b".repeat(40) });
		expect(await startNode(context, "g1", "n1")).toEqual([
			`n1: drift unknown (nothing has compared the plan with ${HEAD})`,
		]);
		writePlanState(stateDir, "g1", { baseCommit: HEAD });
		expect(await startNode(context, "g1", "n1")).toEqual([]);
	});

	test("a finished node is closed only when constraints and criteria are clear, and stays held until then", async () => {
		const open = fakeSubstrate({
			"CF-ULTRATHINK-15 closure": { closable: false, open: [{ key: "k", state: "claimed" }] },
		});
		const { context, stateDir } = setup(open);
		const named = (content: string) => (content.startsWith("n1.1") ? ["n1"] : []);
		const first = await trackTodos(
			context,
			"g1",
			[{ content: "n1.1 parser", status: "completed" }],
			named,
		);
		expect([...first.held]).toEqual(["n1"]);
		expect(open.reported("ultrathink.node.report")[0]).toMatchObject({ node_id: "n1" });
		expect(open.queries).toContain("CF-ULTRATHINK-14 closure");
		const clear = fakeSubstrate();
		const again = lifecycleContext({
			env: DATAPLANE_ENV,
			fetch: clear.fetch,
			stateDir,
			cwd: stateDir,
			run: fakeGit(),
		});
		if (!again) throw new Error("data plane off");
		expect([
			...(await trackTodos(again, "g1", [{ content: "n1.1 parser", status: "completed" }], named))
				.held,
		]).toEqual([]);
	});

	test("unreadable closure keeps the node open", async () => {
		const server = fakeSubstrate({ "CF-ULTRATHINK-14 closure": null });
		const result = await trackTodos(
			setup(server).context,
			"g1",
			[{ content: "Wave 1: n1, n2 (parallel)", status: "completed" }],
			() => [],
		);
		expect([...result.held]).toEqual(["n1", "n2"]);
	});

	test("a commit reports the lines it changed once, and commits, pushes and PRs as the node's side effects", async () => {
		const server = fakeSubstrate();
		const { context, stateDir } = setup(server);
		writePlanState(stateDir, "g1", { repo: "o/r", node: "n1" });
		await reportShellEffects(context, "g1", "git commit -m x && git push");
		await reportShellEffects(context, "g1", "git commit -m x");
		await reportShellEffects(context, "g1", "gh pr create --fill");
		expect(server.reported("ultrathink.commit.lines")).toMatchObject([
			{ repo: "o/r", payload: { commit: HEAD, path: "src/a.ts", startLine: 10, endLine: 11 } },
		]);
		expect(
			server
				.reported("ultrathink.node.side_effect")
				.map((event) => (event.payload as { effectId: string }).effectId),
		).toEqual([`commit:${HEAD}`, `push:${HEAD}`, `pr:${HEAD}`]);
	});

	test("an added file has no earlier lines to report", () => {
		expect(changedLines("--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,3 @@\n+a\n")).toEqual([]);
	});

	test("tracker rows are looked up by stable key and reported, with the failure for a node left without", async () => {
		const server = fakeSubstrate();
		const { context } = setup(server);
		await reportTrackerLookup(context.dataplane, PLAN, refs());
		expect(server.reported("ultrathink.tracker.lookup")).toMatchObject([
			{ payload: { saga: "g1|linear|n1", found: true, externalId: "L1" } },
			{ payload: { saga: "g1|notion|n1", found: false } },
		]);
		await reportTrackerResults(context.dataplane, PLAN, refs(["notion: login required"]));
		expect(server.reported("ultrathink.tracker.result")).toMatchObject([
			{ payload: { saga: "g1|linear|n1", externalId: "L1" } },
			{ payload: { saga: "g1|notion|n1", error: "notion: login required" } },
		]);
		// Each row's saga is opened and claimed, so the result reported for it has a record to move.
		expect(server.acts).toMatchObject([
			{
				feature: "CF-ULTRATHINK-09",
				action: "create",
				input: { system: "linear", nodeKey: "n1", title: "Parser" },
			},
			{ feature: "CF-ULTRATHINK-09", action: "claim" },
			{ feature: "CF-ULTRATHINK-09", action: "create", input: { system: "notion", nodeKey: "n1" } },
			{ feature: "CF-ULTRATHINK-09", action: "claim" },
		]);
	});
});
