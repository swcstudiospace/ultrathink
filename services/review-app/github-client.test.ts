// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { GitHubApiError, createGitHubClient } from "./github-client.ts";

function prJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		number: 9,
		state: "open",
		draft: false,
		head: { sha: "abc1234", repo: { full_name: "swcstudiospace/ultrathink" } },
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
});
