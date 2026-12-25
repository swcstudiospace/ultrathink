// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Phase 191 alert path (DESIGN.md §6 row 5, §5): incident JSON shape (with the
 * reconcile diff via a seeded mirror), the SECOND consecutive failure calling
 * Linear with a stubbed fetch - asserting the search-before-create dedupe, the
 * create payload, and silent degradation when env is unset. The alert path must
 * NEVER throw, whatever Linear answers.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { raiseLinearApplyFailure, recordApplyFailure, writeIncident } from "./ping-alert.ts";
import { enqueuePing, pingQueuePaths, recordLastApplied } from "./ping-queue.ts";
import { defaultGitRunner } from "./ping-consumer.ts";

const MERGE_SHA = "f".repeat(40);
const BASE_SHA = "e".repeat(40);

function freshDir(): string {
	return mkdtempSync(join(tmpdir(), "kb-ping-alert-"));
}

/** Seeded mirror so the incident diff is computed by real git. */
function seededMirror(): { root: string; base: string; head: string } {
	const root = mkdtempSync(join(tmpdir(), "kb-ping-alert-git-"));
	const git = (args: string[]): string => defaultGitRunner.run(root, args).trim();
	git(["init", "-q", "-b", "main"]);
	git(["config", "user.email", "kb@ultrathink.test"]);
	git(["config", "user.name", "KB Fixture"]);
	mkdirSync(join(root, "docs"), { recursive: true });
	writeFileSync(join(root, "docs", "a.md"), "one\n", "utf8");
	writeFileSync(join(root, "docs", "b.md"), "two\n", "utf8");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "base"]);
	const base = git(["rev-parse", "HEAD"]);
	writeFileSync(join(root, "docs", "a.md"), "one updated\n", "utf8");
	rmSync(join(root, "docs", "b.md"));
	mkdirSync(join(root, "docs"), { recursive: true });
	writeFileSync(join(root, "docs", "c.md"), "three\n", "utf8");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "head"]);
	return { root, base, head: git(["rev-parse", "HEAD"]) };
}

interface StubCall {
	query: string;
	variables: Record<string, unknown>;
}

function linearStub(responses: Record<string, unknown>[]): {
	fetch: typeof fetch;
	calls: StubCall[];
} {
	const calls: StubCall[] = [];
	let next = 0;
	const stubFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as StubCall;
		calls.push({ ...body, query: body.query.replace(/\s+/g, " ").trim() });
		const reply = responses[next] ?? { data: {} };
		next += 1;
		return new Response(JSON.stringify(reply), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}) as unknown as typeof fetch;
	return { fetch: stubFetch, calls };
}

describe("incident file (§5)", () => {
	test("incident JSON carries failedAt/stage/error/base/head/changedFiles diff/lastGoodGeneration", () => {
		const dir = freshDir();
		const mirror = seededMirror();
		recordLastApplied(dir, {
			repo: "acme/widget",
			lastAppliedSha: mirror.base,
			generation: 6,
			appliedAt: "2026-12-08T00:00:00.000Z",
			result: "applied",
		});
		enqueuePing(
			dir,
			{
				repo: "acme/widget",
				mergeSha: mirror.head,
				baseSha: mirror.base,
				changedPaths: null,
				pr: null,
				runId: "run-9",
				ts: 1,
				nonce: "n",
			},
			"t0",
		);
		const file = writeIncident(dir, {
			repo: "acme/widget",
			mergeSha: mirror.head,
			baseSha: mirror.base,
			stage: "apply-generation",
			error: "x".repeat(2500),
			git: defaultGitRunner,
			failedAt: "2026-12-08T00:05:00.000Z",
			mirrorRoot: mirror.root,
		});
		expect(existsSync(file)).toBe(true);
		expect(file).toBe(
			join(pingQueuePaths(dir).incidentsDir, `acme__widget-${mirror.head.slice(0, 7)}.json`),
		);
		const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		expect(record.failedAt).toBe("2026-12-08T00:05:00.000Z");
		expect(record.repo).toBe("acme/widget");
		expect(record.stage).toBe("apply-generation");
		expect(String(record.error).length).toBeLessThanOrEqual(2000);
		expect(record.baseSha).toBe(mirror.base);
		expect(record.headSha).toBe(mirror.head);
		expect(record.lastGoodGeneration).toBe(6);
		expect((record.changedFiles as { path: string }[]).map((entry) => entry.path).sort()).toEqual([
			"docs/a.md",
			"docs/b.md",
			"docs/c.md",
		]);
		expect(record.consecutiveFailures).toBe(1);
	});

	test("no mirror available still writes a readable incident with an empty diff", () => {
		const dir = freshDir();
		const file = writeIncident(dir, {
			repo: "acme/widget",
			mergeSha: MERGE_SHA,
			baseSha: BASE_SHA,
			stage: "mirror-clone",
			error: "git clone failed",
			failedAt: "t",
		});
		const record = JSON.parse(readFileSync(file, "utf8")) as {
			changedFiles: unknown[];
			stage: string;
		};
		expect(record.stage).toBe("mirror-clone");
		expect(record.changedFiles).toEqual([]);
	});
});

describe("Linear sub-issue (env-gated, second consecutive failure)", () => {
	const ENV = {
		ULTRATHINK_LINEAR_API_KEY: "lin-test",
		ULTRATHINK_LINEAR_KB_PARENT_ID: "parent-1",
	};

	test("a response without data degrades instead of throwing", async () => {
		for (const body of ["{}", '{"data":null,"errors":[]}']) {
			const transport = { fetch: (async () => new Response(body)) as unknown as typeof fetch };
			const result = await raiseLinearApplyFailure(
				{ repo: "acme/widget", mergeSha: MERGE_SHA, incidentFile: "/tmp/x.json" },
				ENV,
				transport,
			);
			expect(result.degraded).toBe("linear-error");
		}
	});

	test("missing env degrades silently - no fetch, no throw, degraded marker", async () => {
		const calls: unknown[] = [];
		const transport = {
			fetch: (async () => {
				calls.push("called");
				return new Response("{}");
			}) as unknown as typeof fetch,
		};
		const result = await raiseLinearApplyFailure(
			{ repo: "acme/widget", mergeSha: MERGE_SHA, incidentFile: "/tmp/x.json" },
			{},
			transport,
		);
		expect(result).toEqual({
			raised: false,
			degraded: "linear-env-unset",
			issueId: null,
			deduped: false,
		});
		expect(calls.length).toBe(0);
	});

	test("search-before-create: an existing open sub-issue for repo+sha7 dedupes (no mutation sent)", async () => {
		const title = `KB generation apply failed: acme/widget @ ${MERGE_SHA.slice(0, 7)}`;
		const stub = linearStub([
			{ data: { issues: { nodes: [{ id: "OLD-1", title }] } } },
			{ data: { issueCreate: { success: true, issue: { id: "NEW-1" } } } },
		]);
		const result = await raiseLinearApplyFailure(
			{ repo: "acme/widget", mergeSha: MERGE_SHA, incidentFile: "/tmp/inc.json" },
			ENV,
			stub,
		);
		expect(result.raised).toBe(false);
		expect(result.deduped).toBe(true);
		expect(result.issueId).toBe("OLD-1");
		// Only the search query ran - never a create.
		expect(stub.calls.length).toBe(1);
		expect(stub.calls[0]?.query).toContain("KbPingDedupe");
		expect(stub.calls[0]?.variables).toEqual({ parentId: "parent-1", text: MERGE_SHA.slice(0, 7) });
	});

	test("no open match → create payload: parent, title, incident body", async () => {
		const stub = linearStub([
			{ data: { issues: { nodes: [] } } },
			{ data: { issue: { team: { id: "team-1" } } } },
			{ data: { issueCreate: { success: true, issue: { id: "NEW-9" } } } },
		]);
		const result = await raiseLinearApplyFailure(
			{
				repo: "acme/widget",
				mergeSha: MERGE_SHA,
				incidentFile: "/tmp/inc.json",
				error: "stub apply boom",
				failedAt: "2026-12-08T00:09:00.000Z",
			},
			ENV,
			stub,
		);
		expect(result).toEqual({ raised: true, degraded: null, issueId: "NEW-9", deduped: false });
		expect(stub.calls.length).toBe(3);
		const create = stub.calls[2];
		expect(create?.query).toContain("issueCreate");
		const input = create?.variables.input as {
			parentId: string;
			title: string;
			description: string;
		};
		expect(input.parentId).toBe("parent-1");
		expect(input.title).toBe(`KB generation apply failed: acme/widget @ ${MERGE_SHA.slice(0, 7)}`);
		expect(input.description).toContain(MERGE_SHA);
		expect(input.description).toContain("/tmp/inc.json");
		expect(input.description).toContain("stub apply boom");
	});

	test("Linear transport failure degrades - never throws from the alert path", async () => {
		const throwing = {
			fetch: (async () => {
				throw new Error("network down");
			}) as unknown as typeof fetch,
		};
		const result = await raiseLinearApplyFailure(
			{ repo: "acme/widget", mergeSha: MERGE_SHA, incidentFile: "/tmp/x.json" },
			ENV,
			throwing,
		);
		expect(result.raised).toBe(false);
		expect(result.degraded).toBe("linear-error");
		const http500 = {
			fetch: (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch,
		};
		const second = await raiseLinearApplyFailure(
			{ repo: "acme/widget", mergeSha: MERGE_SHA, incidentFile: "/tmp/x.json" },
			ENV,
			http500,
		);
		expect(second.raised).toBe(false);
		expect(second.degraded).toBeTruthy();
	});

	test("recordApplyFailure reads the incident file and passes its summary through", async () => {
		const dir = freshDir();
		const incidentFile = writeIncident(dir, {
			repo: "acme/widget",
			mergeSha: MERGE_SHA,
			baseSha: BASE_SHA,
			stage: "apply-generation",
			error: "sqlite disk full",
			failedAt: "2026-12-08T00:10:00.000Z",
		});
		const stub = linearStub([
			{ data: { issues: { nodes: [] } } },
			{ data: { issue: { team: { id: "team-1" } } } },
			{ data: { issueCreate: { success: true, issue: { id: "NEW-3" } } } },
		]);
		const result = await recordApplyFailure(
			{ repo: "acme/widget", mergeSha: MERGE_SHA, incidentFile },
			ENV,
			stub,
		);
		expect(result.raised).toBe(true);
		const input = stub.calls[2]?.variables.input as { description: string };
		expect(input.description).toContain("sqlite disk full");
		expect(input.description).toContain("2026-12-08T00:10:00.000Z");
	});
});

describe("Linear sub-issue schema", () => {
	test("raises against a transport that rejects what Linear's schema rejects", async () => {
		const schemaStub = (async (_url: string | URL | Request, init?: RequestInit) => {
			const { query, variables } = JSON.parse(String(init?.body)) as StubCall;
			const reject = () => Response.json({ errors: [{ message: "invalid" }] });
			if (query.includes("issueCreate")) {
				const input = variables.input as { teamId?: string };
				if (input.teamId !== "team-7") return reject();
				return Response.json({ data: { issueCreate: { success: true, issue: { id: "NEW-7" } } } });
			}
			if (query.includes("issues(")) {
				// IssueFilter has no parentId, and the state type comparator takes a string.
				if (/parentId:\s*\{/.test(query) || /neq:\s*completed/.test(query)) return reject();
				return Response.json({ data: { issues: { nodes: [] } } });
			}
			return Response.json({ data: { issue: { team: { id: "team-7" } } } });
		}) as unknown as typeof fetch;
		const result = await raiseLinearApplyFailure(
			{ repo: "acme/widget", mergeSha: MERGE_SHA, incidentFile: "/tmp/inc.json" },
			{ ULTRATHINK_LINEAR_API_KEY: "k", ULTRATHINK_LINEAR_KB_PARENT_ID: "parent-1" },
			{ fetch: schemaStub },
		);
		expect(result).toEqual({ raised: true, degraded: null, issueId: "NEW-7", deduped: false });
	});
});
