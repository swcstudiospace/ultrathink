// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The control plane's GitHub REST client (Phase 169): pinned to `api.github.com`, redirects refused,
 * response bodies bounded, pagination followed only inside the API origin. Errors carry a status
 * and a retry hint, never a response body - bodies can echo request data and must not reach logs.
 */
const API_VERSION = "2022-11-28";
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_PAGES = 20;

export class GitHubApiError extends Error {
	readonly status: number;
	readonly retryAfterMs?: number;
	constructor(message: string, status: number, retryAfterMs?: number) {
		super(message);
		this.name = "GitHubApiError";
		this.status = status;
		if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
	}
}

/** The PR facts ingestion judges. `fork` is derived from head/base repository identity. */
export interface GitHubPullRequest {
	number: number;
	state: string;
	draft: boolean;
	headSha: string;
	baseSha: string;
	baseRef: string;
	headRepoFullName: string | null;
	fork: boolean;
}

export interface GitHubClient {
	getPullRequest(ownerRepo: string, prNumber: number, token: string): Promise<GitHubPullRequest>;
	listOpenPullRequests(ownerRepo: string, token: string): Promise<GitHubPullRequest[]>;
	listPullRequestFiles(ownerRepo: string, prNumber: number, token: string): Promise<string[]>;
	listInstallationRepositories(token: string): Promise<{ id: number; fullName: string }[]>;
	/** File text at a ref, or null when GitHub reports no such file. */
	getRepoFileText(
		ownerRepo: string,
		path: string,
		ref: string,
		token: string,
	): Promise<string | null>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function splitOwnerRepo(ownerRepo: string): [string, string] {
	const parts = ownerRepo.split("/");
	if (parts.length !== 2 || !parts[0] || !parts[1] || /\s/.test(ownerRepo)) {
		throw new GitHubApiError("invalid repository name", 0);
	}
	return [parts[0], parts[1]];
}

function toPullRequest(value: unknown): GitHubPullRequest {
	const pr = asRecord(value);
	const head = pr ? asRecord(pr.head) : undefined;
	const base = pr ? asRecord(pr.base) : undefined;
	const headRepo = head ? asRecord(head.repo) : undefined;
	const baseRepo = base ? asRecord(base.repo) : undefined;
	const number = typeof pr?.number === "number" ? pr.number : undefined;
	const headSha = typeof head?.sha === "string" ? head.sha : undefined;
	const baseSha = typeof base?.sha === "string" ? base.sha : undefined;
	if (!pr || number === undefined || headSha === undefined || baseSha === undefined) {
		throw new GitHubApiError("pull request response is malformed", 0);
	}
	const headRepoFullName = typeof headRepo?.full_name === "string" ? headRepo.full_name : null;
	const baseRepoFullName = typeof baseRepo?.full_name === "string" ? baseRepo.full_name : null;
	return {
		number,
		state: typeof pr.state === "string" ? pr.state : "",
		draft: pr.draft === true,
		headSha,
		baseSha,
		baseRef: typeof base?.ref === "string" ? base.ref : "",
		headRepoFullName,
		fork: headRepoFullName === null || headRepoFullName !== baseRepoFullName,
	};
}

function nextLink(linkHeader: string | null, apiBaseUrl: string): string | undefined {
	if (!linkHeader) return undefined;
	for (const part of linkHeader.split(",")) {
		const match = /<([^>]+)>;\s*rel="next"/.exec(part);
		const url = match?.[1];
		if (url && url.startsWith(`${apiBaseUrl}/`)) return url;
	}
	return undefined;
}

export function createGitHubClient(
	deps: { fetch?: typeof fetch; apiBaseUrl?: string; now?: () => number } = {},
): GitHubClient {
	const fetchImpl = deps.fetch ?? fetch;
	const apiBaseUrl = (deps.apiBaseUrl ?? "https://api.github.com").replace(/\/$/, "");
	const now = deps.now ?? Date.now;

	async function requestRaw(
		url: string,
		token: string,
	): Promise<{ value: unknown; link: string | null }> {
		let response: Response;
		try {
			response = await fetchImpl(url, {
				method: "GET",
				redirect: "error",
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/vnd.github+json",
					"x-github-api-version": API_VERSION,
					"user-agent": "ultrathink-review-app",
				},
			});
		} catch {
			throw new GitHubApiError("github api transport failed", 0);
		}
		if (!response.ok) {
			const retryAfter = response.headers.get("retry-after");
			const retryAfterSeconds = retryAfter ? Number(retryAfter) : Number.NaN;
			let retryAfterMs: number | undefined =
				Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
					? retryAfterSeconds * 1000
					: undefined;
			if (retryAfterMs === undefined && (response.status === 403 || response.status === 429)) {
				const reset = Number(response.headers.get("x-ratelimit-reset"));
				if (Number.isFinite(reset) && reset > 0) {
					retryAfterMs = Math.max(0, reset * 1000 - now());
				}
			}
			throw new GitHubApiError(
				`github api request failed (${response.status})`,
				response.status,
				retryAfterMs,
			);
		}
		const raw = new Uint8Array(await response.arrayBuffer());
		if (raw.byteLength > MAX_RESPONSE_BYTES) {
			throw new GitHubApiError("github api response too large", response.status);
		}
		try {
			return {
				value: JSON.parse(new TextDecoder().decode(raw)),
				link: response.headers.get("link"),
			};
		} catch {
			throw new GitHubApiError("github api response is not JSON", response.status);
		}
	}

	async function requestPages(firstUrl: string, token: string): Promise<unknown[]> {
		const items: unknown[] = [];
		let url: string | undefined = firstUrl;
		for (let page = 0; url !== undefined && page < MAX_PAGES; page += 1) {
			const { value, link } = await requestRaw(url, token);
			if (Array.isArray(value)) items.push(...value);
			else {
				const record = asRecord(value);
				if (record && Array.isArray(record.repositories)) items.push(...record.repositories);
				else throw new GitHubApiError("github api page is not a list", 0);
			}
			url = nextLink(link, apiBaseUrl);
		}
		return items;
	}

	return {
		async getPullRequest(ownerRepo, prNumber, token) {
			const [owner, repo] = splitOwnerRepo(ownerRepo);
			const { value } = await requestRaw(
				`${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
				token,
			);
			return toPullRequest(value);
		},
		async listOpenPullRequests(ownerRepo, token) {
			const [owner, repo] = splitOwnerRepo(ownerRepo);
			const items = await requestPages(
				`${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=100`,
				token,
			);
			return items.map(toPullRequest);
		},
		async listPullRequestFiles(ownerRepo, prNumber, token) {
			const [owner, repo] = splitOwnerRepo(ownerRepo);
			const items = await requestPages(
				`${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/files?per_page=100`,
				token,
			);
			return items.flatMap((item) => {
				const file = asRecord(item);
				return file && typeof file.filename === "string" ? [file.filename] : [];
			});
		},
		async listInstallationRepositories(token) {
			const items = await requestPages(
				`${apiBaseUrl}/installation/repositories?per_page=100`,
				token,
			);
			return items.flatMap((item) => {
				const repo = asRecord(item);
				return repo && typeof repo.id === "number" && typeof repo.full_name === "string"
					? [{ id: repo.id, fullName: repo.full_name }]
					: [];
			});
		},
		async getRepoFileText(ownerRepo, path, ref, token) {
			const [owner, repo] = splitOwnerRepo(ownerRepo);
			const encodedPath = path.split("/").map(encodeURIComponent).join("/");
			let value: unknown;
			try {
				value = (
					await requestRaw(
						`${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
						token,
					)
				).value;
			} catch (error) {
				if (error instanceof GitHubApiError && error.status === 404) return null;
				throw error;
			}
			const file = asRecord(value);
			if (!file || file.type !== "file" || typeof file.content !== "string") return null;
			if (file.encoding !== "base64") {
				throw new GitHubApiError("repo file encoding is not base64", 0);
			}
			return Buffer.from(file.content.replace(/\s/g, ""), "base64").toString("utf8");
		},
	};
}
