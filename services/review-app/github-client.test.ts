// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { GitHubApiError, createGitHubClient } from "./github-client.ts";

function prJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		number: 9,
		node_id: "PR_9",
		state: "open",
		draft: false,
		merged: false,
		mergeable: true,
		mergeable_state: "clean",
		auto_merge: null,
		head: { sha: "abc1234", ref: "feat/test", repo: { full_name: "swcstudiospace/ultrathink" } },
		base: { sha: "def4567", ref: "main", repo: { full_name: "swcstudiospace/ultrathink" } },
		...overrides,
	};
}

function jsonResponse(value: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(value), {
		status: 200,
		headers: { "content-type": "application/json", ...headers },
	});
}

describe("createGitHubClient", () => {
	test("reads a PR and derives fork identity from head/base repos", async () => {
		const client = createGitHubClient({
			fetch: (async () => jsonResponse(prJson())) as unknown as typeof fetch,
		});
		const pr = await client.getPullRequest("swcstudiospace/ultrathink", 9, "token");
		expect(pr).toMatchObject({ number: 9, headSha: "abc1234", baseSha: "def4567", fork: false });

		const forkClient = createGitHubClient({
			fetch: (async () =>
				jsonResponse(
					prJson({ head: { sha: "abc1234", repo: { full_name: "contributor/ultrathink" } } }),
				)) as unknown as typeof fetch,
		});
		expect((await forkClient.getPullRequest("swcstudiospace/ultrathink", 9, "token")).fork).toBe(
			true,
		);
	});

	test("marks installed repositories that hold open work", async () => {
		const repo = (name: string, open_issues_count: number, archived = false) => ({
			id: name.length,
			full_name: `o/${name}`,
			open_issues_count,
			archived,
		});
		const client = createGitHubClient({
			fetch: (async () =>
				jsonResponse({
					repositories: [repo("busy", 2), repo("quiet", 0), repo("archive", 3, true)],
				})) as unknown as typeof fetch,
		});
		const repos = await client.listInstallationRepositories("token");
		expect(repos.map((r) => [r.fullName, r.hasOpenWork])).toEqual([
			["o/busy", true],
			["o/quiet", false],
			["o/archive", false],
		]);
	});

	test("follows in-origin pagination for PR files and stops at a foreign next link", async () => {
		const urls: string[] = [];
		const client = createGitHubClient({
			fetch: (async (input: Parameters<typeof fetch>[0]) => {
				const url = String(input);
				urls.push(url);
				if (url.includes("page=2")) return jsonResponse([{ filename: "b.ts" }]);
				return jsonResponse([{ filename: "a.ts" }], {
					link: '<https://api.github.com/repos/o/r/pulls/9/files?page=2>; rel="next"',
				});
			}) as unknown as typeof fetch,
		});
		expect(await client.listPullRequestFiles("o/r", 9, "token")).toEqual(["a.ts", "b.ts"]);
		expect(urls).toHaveLength(2);

		const foreign = createGitHubClient({
			fetch: (async () =>
				jsonResponse([{ filename: "a.ts" }], {
					link: '<https://evil.example.com/next>; rel="next"',
				})) as unknown as typeof fetch,
		});
		expect(await foreign.listPullRequestFiles("o/r", 9, "token")).toEqual(["a.ts"]);
	});

	test("a rate-limited reply surfaces status and retry hint, never the body", async () => {
		const client = createGitHubClient({
			now: () => 1_700_000_000_000,
			fetch: (async () =>
				new Response("body-canary", {
					status: 403,
					headers: { "x-ratelimit-reset": String(1_700_000_000 + 120) },
				})) as unknown as typeof fetch,
		});
		const failure = await client.getPullRequest("o/r", 9, "token").catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(GitHubApiError);
		expect((failure as GitHubApiError).status).toBe(403);
		expect((failure as GitHubApiError).retryAfterMs).toBe(120_000);
		expect((failure as Error).message).not.toContain("canary");
	});

	test("repo files decode from base64 and a 404 reads as absent", async () => {
		const client = createGitHubClient({
			fetch: (async () =>
				jsonResponse({
					type: "file",
					encoding: "base64",
					content: Buffer.from('{"enabled":true}').toString("base64"),
				})) as unknown as typeof fetch,
		});
		expect(await client.getRepoFileText("o/r", ".ultrathink/review.json", "def4567", "token")).toBe(
			'{"enabled":true}',
		);
		const missing = createGitHubClient({
			fetch: (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch,
		});
		expect(
			await missing.getRepoFileText("o/r", ".ultrathink/review.json", "def4567", "token"),
		).toBeNull();
	});

	test("diff reads as text and check runs create/list through the write surface", async () => {
		const seen: { url: string; method: string; body?: Record<string, unknown> }[] = [];
		const client = createGitHubClient({
			fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const url = String(input);
				seen.push({
					url,
					method: init?.method ?? "GET",
					...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
				});
				if (url.endsWith("/pulls/9"))
					return new Response("diff --git a/a b/a\n+1\n", { status: 200 });
				if (url.includes("/check-runs?")) {
					return jsonResponse({
						total_count: 1,
						check_runs: [
							{
								id: 55,
								name: "Ultrathink / Confidence Score",
								status: "completed",
								conclusion: "neutral",
								head_sha: "abc1234",
								external_id: "job:1",
								app: { id: 12345 },
							},
						],
					});
				}
				return jsonResponse({
					id: 56,
					name: "Ultrathink / Confidence Score",
					status: "in_progress",
					conclusion: null,
					head_sha: "abc1234",
					external_id: "job:1",
					app: { id: 12345 },
				});
			}) as unknown as typeof fetch,
		});
		expect(await client.getPullRequestDiff("o/r", 9, "tok")).toContain("diff --git");
		expect(await client.listCheckRuns("o/r", "abc1234", "tok")).toMatchObject([
			{ id: 55, appId: 12345 },
		]);
		const created = await client.createCheckRun(
			"o/r",
			{
				name: "Ultrathink / Confidence Score",
				headSha: "abc1234",
				status: "in_progress",
				externalId: "job:1",
			},
			"tok",
		);
		expect(created.id).toBe(56);
		expect(seen.at(-1)?.body).toMatchObject({ head_sha: "abc1234", external_id: "job:1" });
	});

	test("review threads page through GraphQL and resolve by mutation", async () => {
		const queries: string[] = [];
		const client = createGitHubClient({
			fetch: (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as {
					query: string;
					variables: Record<string, unknown>;
				};
				queries.push(body.query);
				if (body.query.includes("resolveReviewThread")) {
					return jsonResponse({ data: { resolveReviewThread: { thread: { id: "T1" } } } });
				}
				const cursor = body.variables.cursor;
				return jsonResponse({
					data: {
						repository: {
							pullRequest: {
								reviewThreads: {
									pageInfo: {
										hasNextPage: cursor === null,
										endCursor: cursor === null ? "c2" : null,
									},
									nodes:
										cursor === null
											? [
													{
														id: "T1",
														isResolved: false,
														isOutdated: false,
														comments: {
															nodes: [{ body: "<!-- ultrathink:finding:abc -->\nclaim" }],
														},
													},
												]
											: [
													{
														id: "T2",
														isResolved: true,
														isOutdated: true,
														comments: { nodes: [{ body: "hi" }] },
													},
												],
								},
							},
						},
					},
				});
			}) as unknown as typeof fetch,
		});
		const threads = await client.listReviewThreads("o/r", 9, "tok");
		expect(threads.map((t) => t.id)).toEqual(["T1", "T2"]);
		expect(threads[0]?.firstCommentBody).toContain("ultrathink:finding");
		await client.resolveReviewThread("T1", "tok");
		expect(queries.at(-1)).toContain("resolveReviewThread");
	});

	test("createCommitOnBranch sends the expected head oid and split message", async () => {
		let seenBody: Record<string, unknown> = {};
		const client = createGitHubClient({
			fetch: (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return jsonResponse({ data: { createCommitOnBranch: { commit: { oid: "9999999" } } } });
			}) as unknown as typeof fetch,
		});
		const result = await client.createCommitOnBranch(
			"o/r",
			{
				branch: "feat/test",
				expectedHeadOid: "abc1234",
				message: "fix(ultrathink): round 1 - F1\n\nUltrathink-Round: 1",
				additions: [{ path: "src/x.ts", contentsBase64: "eA==" }],
			},
			"tok",
		);
		expect(result.oid).toBe("9999999");
		const variables = seenBody.variables as { input: Record<string, unknown> };
		expect(variables.input.expectedHeadOid).toBe("abc1234");
		expect(variables.input.message).toEqual({
			headline: "fix(ultrathink): round 1 - F1",
			body: "Ultrathink-Round: 1",
		});
	});

	test("reads merge fields and detects a branch rule pinned to the App integration", async () => {
		const client = createGitHubClient({
			fetch: (async (input: Parameters<typeof fetch>[0]) => {
				const url = String(input);
				if (url.includes("/rules/branches/")) {
					return jsonResponse([
						{
							type: "required_status_checks",
							parameters: {
								required_status_checks: [
									{ context: "Ultrathink / Confidence Score", integration_id: 12345 },
								],
							},
						},
					]);
				}
				return jsonResponse(prJson({ auto_merge: { enabled_by: { login: "app" } } }));
			}) as unknown as typeof fetch,
		});
		const pr = await client.getPullRequest("o/r", 9, "tok");
		expect(pr).toMatchObject({
			nodeId: "PR_9",
			merged: false,
			mergeable: true,
			mergeableState: "clean",
			autoMergeEnabled: true,
			headRef: "feat/test",
		});
		expect(
			await client.branchRequiresCheck(
				"o/r",
				"main",
				"Ultrathink / Confidence Score",
				12345,
				"tok",
			),
		).toBe(true);
		expect(
			await client.branchRequiresCheck("o/r", "main", "Ultrathink / Confidence Score", 999, "tok"),
		).toBe(false);

		const noRules = createGitHubClient({
			fetch: (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch,
		});
		expect(
			await noRules.branchRequiresCheck(
				"o/r",
				"main",
				"Ultrathink / Confidence Score",
				12345,
				"tok",
			),
		).toBe(false);
	});

	test("auto-merge mutations and REST merge send the expected head", async () => {
		const calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
		const client = createGitHubClient({
			fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				calls.push({ url: String(input), method: String(init?.method ?? "GET"), body });
				const query = typeof body.query === "string" ? body.query : "";
				if (query.includes("enablePullRequestAutoMerge")) {
					return jsonResponse({
						data: { enablePullRequestAutoMerge: { pullRequest: { id: "PR_9" } } },
					});
				}
				if (query.includes("disablePullRequestAutoMerge")) {
					return jsonResponse({
						data: { disablePullRequestAutoMerge: { pullRequest: { id: "PR_9" } } },
					});
				}
				return jsonResponse({ merged: true, sha: "merge123", message: "merged" });
			}) as unknown as typeof fetch,
		});
		await client.enableAutoMerge("PR_9", "SQUASH", "tok");
		await client.disableAutoMerge("PR_9", "tok");
		const merged = await client.mergePullRequest(
			"o/r",
			9,
			{ sha: "abc1234", mergeMethod: "SQUASH" },
			"tok",
		);
		expect(merged.sha).toBe("merge123");
		expect(calls[0]?.body.variables).toEqual({ pullRequestId: "PR_9", mergeMethod: "SQUASH" });
		expect(calls[2]).toMatchObject({
			method: "PUT",
			body: { sha: "abc1234", merge_method: "squash" },
		});
		expect(calls[2]?.url).toContain("/pulls/9/merge");
	});
});

describe("check run actions", () => {
	test("actions serialize as a top-level field only when present", async () => {
		const bodies: Record<string, unknown>[] = [];
		const client = createGitHubClient({
			fetch: (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return jsonResponse({
					id: 56,
					name: "Ultrathink / Confidence Score",
					status: "completed",
					conclusion: "failure",
					head_sha: "abc1234",
				});
			}) as unknown as typeof fetch,
		});
		await client.createCheckRun(
			"o/r",
			{
				name: "Ultrathink / Confidence Score",
				headSha: "abc1234",
				status: "completed",
				externalId: "job:1",
				conclusion: "failure",
				actions: [
					{
						label: "Fix with Muse",
						identifier: "fix_with_claude",
						description: "Run one bounded fix round and re-review",
					},
				],
			},
			"tok",
		);
		expect(bodies[0]?.actions).toEqual([
			{
				label: "Fix with Muse",
				description: "Run one bounded fix round and re-review",
				identifier: "fix_with_claude",
			},
		]);
		await client.updateCheckRun("o/r", 56, { status: "completed", conclusion: "failure" }, "tok");
		expect("actions" in (bodies[1] ?? {})).toBe(false);
	});
});
