// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	externalId,
	itemContent,
	projectIdentifier,
	projectName,
	revisionOf,
	textToHtml,
} from "./content.ts";
import { type PlaneSyncItem, createPlaneService } from "./service.ts";
import { type PlaneBench, TEST_KEY, planeBench } from "./test.helpers.ts";

let bench: PlaneBench;
beforeEach(() => {
	bench = planeBench();
});
afterEach(() => bench.close());

const PLAN: PlaneSyncItem[] = ["n1", "n2", "n3"].map((node) => ({
	key: externalId("ut-1", node),
	title: `[${node}] Node ${node}`,
	description: `Conclusion of ${node}`,
	subIssues: [1, 2].map((step) => ({
		key: externalId("ut-1", node, String(step)),
		title: `[${node}] Step ${step}`,
		description: `Do ${step}`,
	})),
}));

describe("projects", () => {
	test("one project per repository, whoever asks and however often", async () => {
		const { plane, service } = bench;
		const first = await service.ensureProject("swcstudiospace/agent-substrate");
		const again = await bench.another().service.ensureProject("SWCstudiospace/Agent-Substrate.git");
		expect(again).toEqual(first);
		expect(plane.projects).toHaveLength(1);
		expect(first).toMatchObject({ name: "agent substrate", identifier: "AGENTSUBST" });
		expect(first.url).toBe(`https://app.plane.so/acme/projects/${first.id}/issues/`);
		expect(plane.projects[0]).toMatchObject({
			external_source: "ultrathink",
			external_id: "repo:swcstudiospace/agent-substrate",
		});
	});

	test("two processes that ask at once create one project", async () => {
		const [a, b] = await Promise.all([
			bench.service.ensureProject("o/core"),
			bench.another().service.ensureProject("o/core"),
		]);
		expect(a.id).toBe(b.id);
		expect(bench.plane.projects).toHaveLength(1);
	});

	test("finds its project by the description when the server hides external ids", async () => {
		const { plane, service } = bench;
		const first = await service.ensureProject("o/core");
		plane.hideProjectExternalIds = true;
		expect((await bench.another().service.ensureProject("o/core")).id).toBe(first.id);
	});

	test("without a repository everything goes to one inbox project", async () => {
		const inbox = await bench.service.ensureProject(undefined);
		expect(inbox.name).toBe("ultrathink inbox");
		expect((await bench.service.ensureProject("not a slug")).id).toBe(inbox.id);
	});

	test("never takes over a project somebody else made: a taken name or identifier gets the next one", async () => {
		const { plane, service } = bench;
		plane.addProject({ name: "core", identifier: "CORE" });
		expect(await service.ensureProject("o/core")).toMatchObject({
			name: "o core",
			identifier: "CORE2",
		});
	});

	test("steps past a name held by a project this key cannot list", async () => {
		const { plane, service } = bench;
		let refused = 0;
		plane.fault = (request) =>
			request.method === "POST" && request.body.name === "core"
				? (refused++, Response.json({ name: "The project name is already taken" }, { status: 409 }))
				: undefined;
		expect((await service.ensureProject("o/core")).name).toBe("o core");
		expect(refused).toBe(1);
	});

	test("a create whose reply was lost is adopted, not repeated under another name", async () => {
		const { plane, service } = bench;
		let lost = false;
		plane.fault = (request) =>
			request.method === "POST" && !lost ? ((lost = true), "lose-reply") : undefined;
		expect((await service.ensureProject("o/core")).name).toBe("core");
		expect(plane.projects).toHaveLength(1);
	});

	test("the project map names a project by identifier or id, or aliases a renamed repository", async () => {
		const { plane, service } = bench;
		const shared = plane.addProject({ name: "Shared", identifier: "SHARED" });
		const main = await service.ensureProject("o/new-name");
		const mapped = bench.another({
			projects: {
				"o/tool": "shared",
				"o/other": shared.id,
				"o/old-name": "o/new-name",
				"o/x": "GONE",
			},
		}).service;
		expect((await mapped.ensureProject("o/tool")).id).toBe(shared.id);
		expect((await mapped.ensureProject("o/other")).id).toBe(shared.id);
		expect((await mapped.ensureProject("o/old-name")).id).toBe(main.id);
		await expect(mapped.ensureProject("o/x")).rejects.toThrow('maps o/x to "GONE"');
		expect(plane.projects).toHaveLength(2);
	});

	test("a repository renamed twice still finds its project, and a map that loops ends", async () => {
		const main = await bench.service.ensureProject("o/newest");
		const mapped = bench.another({
			projects: { "o/oldest": "o/older", "o/older": "o/newest", "o/a": "o/b", "o/b": "o/a" },
		}).service;
		expect((await mapped.ensureProject("o/oldest")).id).toBe(main.id);
		expect((await mapped.ensureProject("o/a")).id).not.toBe(main.id);
	});

	test("an archived project is reported, never replaced", async () => {
		const { plane, service } = bench;
		await service.ensureProject("o/core");
		(plane.projects[0] as Record<string, unknown>).archived_at = "2026-12-01";
		await expect(service.ensureProject("o/core")).rejects.toThrow("is archived");
		expect(plane.projects).toHaveLength(1);
	});
});

describe("issues and sub-issues", () => {
	test("a create answered with another project's work item is refused, never recorded", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		plane.fault = (request) =>
			request.method === "POST" && request.path.includes("work-items")
				? Response.json(
						{
							id: "00000000-0000-4000-8000-000000000001",
							sequence_id: 1,
							name: "x",
							project: "00000000-0000-4000-8000-000000000002",
						},
						{ status: 201 },
					)
				: undefined;
		await expect(
			service.upsert(project, { key: "k1", title: "x", description: "" }),
		).rejects.toThrow("another project");
	});

	test("leaving a priority out keeps edits made in Plane; a new priority is written", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		const row = { key: "k1", title: "x", description: "d" };
		await service.upsert(project, { ...row, priority: "high" });
		(plane.items[0] as Record<string, unknown>).name = "renamed by hand";
		expect((await service.upsert(project, row)).action).toBe("unchanged");
		expect((await service.upsert(project, { ...row, priority: "high" })).action).toBe("unchanged");
		expect(plane.items[0]?.name).toBe("renamed by hand");
		expect((await service.upsert(project, { ...row, priority: "low" })).action).toBe("updated");
		expect(plane.items[0]?.priority).toBe("low");
	});

	test("another integration's project is never taken for ours by its description", async () => {
		const { plane, service } = bench;
		const theirs = plane.addProject({ name: "Theirs", identifier: "THEIRS" });
		Object.assign(plane.projects[0] as Record<string, unknown>, {
			external_source: "someone-else",
			description: "ultrathink project repo:o/core",
		});
		expect((await service.ensureProject("o/core")).id).not.toBe(theirs.id);
	});

	test("a synced plan lands on the board: To do column, sub-issues under their parents", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		const result = await service.sync(project, PLAN);
		expect(result).toMatchObject({
			status: "complete",
			missing: 0,
			errors: [],
			counts: { created: 9, updated: 0, unchanged: 0 },
		});
		expect(plane.titlesIn("unstarted")).toHaveLength(9);
		const node = result.items["ut-1/n2"];
		expect(node).toMatchObject({ identifier: "CORE-2", column: "unstarted" });
		expect(node?.url).toBe("https://app.plane.so/acme/browse/CORE-2/");
		expect(
			plane.items.filter((item) => item.parent === node?.id).map((item) => item.external_id),
		).toEqual(["ut-1/n2/1", "ut-1/n2/2"]);
	});

	test("a second run, from another process, writes nothing at all", async () => {
		const { plane, service } = bench;
		await service.sync(await service.ensureProject("o/core"), PLAN);
		plane.requests.length = 0;
		const other = bench.another().service;
		const result = await other.sync(await other.ensureProject("o/core"), PLAN);
		expect(result.counts).toEqual({ created: 0, updated: 0, unchanged: 9 });
		expect(plane.requests.every((request) => request.method === "GET")).toBe(true);
		expect(plane.items).toHaveLength(9);
	});

	test("only a changed row is written, and edits people made to the others stay", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		await service.sync(project, PLAN);
		const edited = plane.items.find((item) => item.external_id === "ut-1/n1") as Record<
			string,
			unknown
		>;
		edited.name = "Renamed by a person";
		const changed = PLAN.map((item, index) =>
			index === 1 ? { ...item, description: "A new conclusion" } : item,
		);
		const result = await service.sync(project, changed);
		expect(result.counts).toEqual({ created: 0, updated: 1, unchanged: 8 });
		expect(edited.name).toBe("Renamed by a person");
		expect(plane.count("PATCH", "/")).toBe(1);
	});

	test("a failed row is reported, the rest are made, and the next run makes only the missing ones", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		plane.fault = (request) =>
			request.method === "POST" && request.body.external_id === "ut-1/n2"
				? Response.json({ error: "no" }, { status: 400 })
				: undefined;
		const first = await service.sync(project, PLAN);
		expect(first.status).toBe("partial");
		expect(first.missing).toBe(3);
		// The issue's own failure, then each of its sub-issues named as left out.
		const leftOut = expect.stringContaining("not written, because its issue was not");
		expect(first.errors).toEqual([expect.stringContaining("plane ut-1/n2: "), leftOut, leftOut]);
		plane.fault = undefined;
		const second = await service.sync(project, PLAN);
		expect(second).toMatchObject({ status: "complete", counts: { created: 3, unchanged: 6 } });
		expect(plane.items).toHaveLength(9);
	});

	test("a caller with its own references spends requests on new rows only", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		const first = await service.sync(project, PLAN.slice(0, 2), { skipLookup: true });
		plane.requests.length = 0;
		const second = await service.sync(project, PLAN, { skipLookup: true, have: first.items });
		expect(second).toMatchObject({ status: "complete", counts: { created: 3, unchanged: 6 } });
		expect(plane.requests.map((request) => request.method)).toEqual(["POST", "POST", "POST"]);
		// Without the references the rows are still adopted, not repeated.
		expect((await service.sync(project, PLAN, { skipLookup: true })).counts.created).toBe(0);
		expect(plane.items).toHaveLength(9);
	});

	test("creates whose replies are lost leave one row each", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		const lost = new Set<unknown>();
		plane.fault = (request) => {
			const id = request.body.external_id;
			if (request.method !== "POST" || lost.has(id)) return undefined;
			lost.add(id);
			return "lose-reply";
		};
		expect((await service.sync(project, PLAN)).status).toBe("complete");
		expect(plane.items).toHaveLength(9);
	});

	test("two processes syncing the same plan at once make each row once", async () => {
		const { plane, service } = bench;
		const other = bench.another().service;
		const project = await service.ensureProject("o/core");
		const results = await Promise.all([service.sync(project, PLAN), other.sync(project, PLAN)]);
		expect(results.map((result) => result.status)).toEqual(["complete", "complete"]);
		expect(new Set(plane.items.map((item) => item.external_id)).size).toBe(9);
		expect(plane.items).toHaveLength(9);
	});

	test("stays under the service limit and still finishes a plan larger than one minute allows", async () => {
		const { plane } = bench;
		plane.limit = 20;
		const { service } = bench.another({ perMinute: 18 });
		const project = await service.ensureProject("o/core");
		const large = Array.from({ length: 10 }, (_, n) => ({
			...(PLAN[0] as PlaneSyncItem),
			key: `big/${n}`,
			subIssues: [1, 2, 3].map((k) => ({ key: `big/${n}/${k}`, title: "s", description: "" })),
		}));
		expect((await service.sync(project, large)).status).toBe("complete");
		expect(plane.items).toHaveLength(40);
		expect(plane.throttled).toBe(0);
	});

	test("a revoked key stops the run after one refusal", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		plane.fault = (request) =>
			request.method === "POST" ? Response.json({ detail: "expired" }, { status: 401 }) : undefined;
		const result = await service.sync(project, PLAN);
		expect(result).toMatchObject({ status: "failed", missing: 9 });
		expect(result.errors).toHaveLength(1);
		expect(plane.count("POST", "work-items/")).toBe(1);
	});

	test("an exhausted time budget returns what was made and says so", async () => {
		const { service } = bench;
		const project = await service.ensureProject("o/core");
		const stop = new AbortController();
		const result = await service.sync(project, PLAN, {
			signal: stop.signal,
			onItem: (key) => key === "ut-1/n2" && stop.abort(),
		});
		expect(result.status).toBe("partial");
		expect(result.errors).toEqual(["plane: time budget exhausted"]);
		expect((await service.sync(project, PLAN)).status).toBe("complete");
		expect(bench.plane.items).toHaveLength(9);
	});

	test("an archived item keeps its key: reported, never duplicated", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		await service.sync(project, PLAN);
		(plane.items[0] as Record<string, unknown>).archived_at = "2026-12-01";
		const result = await service.sync(project, PLAN);
		expect(result.errors[0]).toContain("is archived or in intake");
		expect(plane.items).toHaveLength(9);
	});
});

describe("columns", () => {
	test("moves by state group: the first started column, forward only when asked", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		await service.sync(project, PLAN);
		const { ref } = await service.setColumn(project, "ut-1/n1", "started");
		const progress = plane.states.find((state) => state.name === "In Progress");
		expect(plane.items.find((item) => item.id === ref.id)?.state).toBe(progress?.id);
		await service.setColumn(project, "CORE-1", "completed");
		const back = await service.setColumn(project, ref.id, "started", { forwardOnly: true });
		expect(back).toMatchObject({ moved: false, ref: { column: "completed" } });
		// A plain sync never drags a row back either.
		await service.sync(
			project,
			PLAN.map((item) => ({ ...item, column: "unstarted" as const })),
		);
		expect(plane.titlesIn("completed")).toEqual(["[n1] Node n1"]);
		expect((await service.setColumn(project, "CORE-1", "unstarted")).moved).toBe(true);
	});

	test("a renamed column still works; a missing group is named in the error", async () => {
		const { plane, service } = bench;
		const project = await service.ensureProject("o/core");
		for (const state of plane.states) state.name = `Renamed ${state.name}`;
		await service.sync(project, PLAN);
		await service.setColumn(project, "ut-1/n1", "completed");
		const kept = plane.states.filter((state) => state.group !== "started");
		plane.states.splice(0, plane.states.length, ...kept);
		await expect(bench.another().service.setColumn(project, "ut-1/n2", "started")).rejects.toThrow(
			'no column in the "started" group',
		);
	});

	test("the board shows columns in order with sub-issue progress", async () => {
		const { service } = bench;
		const project = await service.ensureProject("o/core");
		await service.sync(project, PLAN);
		await service.setColumn(project, "ut-1/n1", "started");
		await service.setColumn(project, "ut-1/n1/1", "completed");
		const board = await service.board(project);
		expect(board.map((column) => [column.name, column.total])).toEqual([
			["Backlog", 0],
			["Todo", 2],
			["In Progress", 1],
			["In Review", 0],
			["Done", 0],
			["Cancelled", 0],
		]);
		expect(board[2]?.items[0]).toMatchObject({
			identifier: "CORE-1",
			subIssues: { done: 1, total: 2 },
		});
		await service.setColumn(project, "ut-1/n1/2", "cancelled");
		const later = await service.board(project);
		expect(later[2]?.items[0]).toMatchObject({ subIssues: { done: 1, total: 2 } });
		const all = await service.board(project, { includeSubIssues: true, limitPerColumn: 2 });
		expect(all[1]).toMatchObject({ total: 6 });
		expect(all[1]?.items).toHaveLength(2);
	});
});

describe("text rules", () => {
	test("external ids are unambiguous and fit Plane's 255 characters", () => {
		expect(externalId("a/b", "c")).not.toBe(externalId("a", "b/c"));
		const long = externalId("p", "x".repeat(400));
		expect(long.length).toBeLessThanOrEqual(255);
		expect(long).not.toBe(externalId("p", `${"x".repeat(399)}y`));
	});

	test("names and identifiers avoid what Plane refuses", () => {
		expect(projectName("claude-ultrathink.v2")).toBe("claude ultrathink v2");
		expect(projectIdentifier("ultrathink")).toBe("ULTRATHINK");
		expect(projectIdentifier("the-great-big-repository")).toBe("TGBR");
		expect(projectIdentifier("3d-tools")).toBe("P3DTOOLS");
		expect(projectIdentifier("日本語")).toMatch(/^UT[0-9A-F]{4}$/);
	});

	test("model text cannot inject markup, and secrets are masked before they reach a board", () => {
		const html = textToHtml("<script>x</script> **b** `c`\n\n- one\n- two\n\n```\na < b\n```");
		expect(html).toBe(
			"<p>&lt;script&gt;x&lt;/script&gt; <strong>b</strong> <code>c</code></p><ul><li><p>one</p></li><li><p>two</p></li></ul><pre><code>a &lt; b</code></pre>",
		);
		const content = itemContent({ title: `run with ${TEST_KEY}`, description: `key=${TEST_KEY}` });
		expect(content.name + content.html).not.toContain(TEST_KEY);
		expect(revisionOf(`<div>${content.html}</div>`)?.revision).toBe(content.revision);
		// Text above the footer that quotes another row's mark does not stand for this row's.
		expect(revisionOf(`<p>ultrathink rev 000000000000</p>${content.html}`)?.revision).toBe(
			content.revision,
		);
	});

	test("a secret in the footer is masked too", () => {
		const content = itemContent({ title: "t", description: "d", footer: `join ${TEST_KEY}` });
		expect(content.html).not.toContain(TEST_KEY);
	});

	test("works without a lock directory", async () => {
		const plain = createPlaneService({
			client: bench.client,
			workspace: "acme",
			appUrl: "https://app.plane.so",
			projects: {},
			inboxProject: "ultrathink inbox",
		});
		expect((await plain.ensureProject("o/core")).identifier).toBe("CORE");
	});
});
