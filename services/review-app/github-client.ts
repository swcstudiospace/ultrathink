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

/** The PR facts ingestion and the merge gate judge. `fork` is derived from head/base identity. */
export interface GitHubPullRequest {
	number: number;
	/** GraphQL node id; empty only for malformed test doubles (GitHub always returns one). */
	nodeId: string;
	state: string;
	draft: boolean;
	merged: boolean;
	/** GitHub's mergeability verdict: `null` while GitHub is still computing it. */
	mergeable: boolean | null;
	mergeableState: string;
	autoMergeEnabled: boolean;
	headSha: string;
	baseSha: string;
	baseRef: string;
	headRef: string;
	headRepoFullName: string | null;
	fork: boolean;
	labels: string[];
	createdAt?: string;
}

/** One commit of a PR, as escalation reads its round history. */
export interface PullRequestCommitRecord {
	sha: string;
	message: string;
	/** The git author name; GitHub may not link a Bot noreply address to an account. */
	authorName: string;
	/** Committer date in epoch ms; 0 when GitHub gives none. */
	committedAt: number;
}

/** One check run as the publisher and merge gate read it. */
export interface CheckRunRecord {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	headSha: string;
	externalId?: string;
	appId?: number;
	appSlug?: string;
	title?: string;
}

export interface CheckAnnotation {
	path: string;
	startLine: number;
	endLine: number;
	level: "notice" | "warning" | "failure";
	message: string;
	title?: string;
}

export interface CheckRunOutput {
	title: string;
	summary: string;
	text?: string;
	annotations?: CheckAnnotation[];
}

/** One clickable action on a check run; a top-level create/update field, never part of `output`. */
export interface CheckRunAction {
	label: string;
	identifier: string;
	description: string;
}

export interface ReviewCommentInput {
	path: string;
	line: number;
	startLine?: number;
	body: string;
}

export interface PullRequestReviewRecord {
	id: number;
	commitId: string;
	body: string;
	userLogin: string;
	userType?: string;
	/** APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, or PENDING. */
	state: string;
}

interface ReviewThreadRecord {
	id: string;
	isResolved: boolean;
	isOutdated: boolean;
	firstCommentBody: string;
}

export interface GitHubClient {
	getPullRequest(ownerRepo: string, prNumber: number, token: string): Promise<GitHubPullRequest>;
	listOpenPullRequests(ownerRepo: string, token: string): Promise<GitHubPullRequest[]>;
	listPullRequestFiles(ownerRepo: string, prNumber: number, token: string): Promise<string[]>;
	getPullRequestDiff(ownerRepo: string, prNumber: number, token: string): Promise<string>;
	/** `hasOpenWork`: not archived, and with open issues or pull requests (GitHub counts both together). */
	listInstallationRepositories(
		token: string,
	): Promise<{ id: number; fullName: string; hasOpenWork: boolean }[]>;
	/** File text at a ref, or null when GitHub reports no such file. */
	getRepoFileText(
		ownerRepo: string,
		path: string,
		ref: string,
		token: string,
	): Promise<string | null>;
	/** With `checkName`, every run of that name on the ref, not only the latest per suite. */
	listCheckRuns(
		ownerRepo: string,
		ref: string,
		token: string,
		checkName?: string,
	): Promise<CheckRunRecord[]>;
	/** The PR's commits, oldest first. */
	listPullRequestCommits(
		ownerRepo: string,
		prNumber: number,
		token: string,
	): Promise<PullRequestCommitRecord[]>;
	createCheckRun(
		ownerRepo: string,
		input: {
			name: string;
			headSha: string;
			status: "queued" | "in_progress" | "completed";
			externalId: string;
			conclusion?: string;
			output?: CheckRunOutput;
			actions?: CheckRunAction[];
		},
		token: string,
	): Promise<CheckRunRecord>;
	updateCheckRun(
		ownerRepo: string,
		checkRunId: number,
		input: {
			status: "queued" | "in_progress" | "completed";
			conclusion?: string;
			output?: CheckRunOutput;
			actions?: CheckRunAction[];
		},
		token: string,
	): Promise<CheckRunRecord>;
	listPullRequestReviews(
		ownerRepo: string,
		prNumber: number,
		token: string,
	): Promise<PullRequestReviewRecord[]>;
	createPullRequestReview(
		ownerRepo: string,
		prNumber: number,
		input: { commitId: string; body: string; comments: ReviewCommentInput[] },
		token: string,
	): Promise<PullRequestReviewRecord>;
	listReviewThreads(
		ownerRepo: string,
		prNumber: number,
		token: string,
	): Promise<ReviewThreadRecord[]>;
	resolveReviewThread(threadId: string, token: string): Promise<void>;
	replyToReviewThread(threadId: string, body: string, token: string): Promise<void>;
	/**
	 * One atomic commit on a branch: GitHub refuses unless the branch head still equals
	 * `expectedHeadOid`, so a human push mid-round aborts the commit instead of racing it.
	 */
	createCommitOnBranch(
		ownerRepo: string,
		input: {
			branch: string;
			expectedHeadOid: string;
			message: string;
			additions: { path: string; contentsBase64: string }[];
			deletions?: string[];
		},
		token: string,
	): Promise<{ oid: string }>;
	/**
	 * True when a branch rule requires `checkName` (pinned to `integrationId` when given). Reads the
	 * effective branch rules; a 404 means no rules apply and is therefore false, never a pass.
	 */
	branchRequiresCheck(
		ownerRepo: string,
		branch: string,
		checkName: string,
		integrationId: number | undefined,
		token: string,
	): Promise<boolean>;
	/** Arms GitHub auto-merge; GitHub re-evaluates every required check at merge time. */
	enableAutoMerge(
		prNodeId: string,
		mergeMethod: "MERGE" | "SQUASH" | "REBASE",
		token: string,
	): Promise<void>;
	/** Disarms GitHub auto-merge (used before any further work once a head moves). */
	disableAutoMerge(prNodeId: string, token: string): Promise<void>;
	/** Direct merge fallback; GitHub refuses when the PR head is no longer `sha`. */
	mergePullRequest(
		ownerRepo: string,
		prNumber: number,
		input: { sha: string; mergeMethod: "MERGE" | "SQUASH" | "REBASE" },
		token: string,
	): Promise<{ sha: string }>;
	/** Creates an issue (the Session Lane's fallback transport writes work orders through this). */
	createIssue(
		ownerRepo: string,
		input: { title: string; body: string; labels: string[] },
		token: string,
	): Promise<{ number: number; url: string }>;
	/** Creates one repo label; a 422 (the label already exists) is the caller's to absorb. */
	createLabel(
		ownerRepo: string,
		input: { name: string; color: string; description?: string },
		token: string,
	): Promise<void>;
	/**
	 * Finds the fallback issue already carrying one work-order id (its body
	 * marker), or null. The fallback's idempotency: a crashed emitter that
	 * created the issue but died before recording it adopts the issue on
	 * retry instead of opening a second one.
	 */
	searchWorkOrderIssue(
		ownerRepo: string,
		orderId: string,
		token: string,
	): Promise<{ number: number; url: string } | null>;
	/** A user's effective collaborator permission on a repo (admin | write | read | none), or null when not a collaborator. */
	getCollaboratorPermission(
		ownerRepo: string,
		username: string,
		token: string,
	): Promise<string | null>;
	/** Issue/PR comments on one issue or PR, oldest first (KB packs live in these). */
	listIssueComments(
		ownerRepo: string,
		issueNumber: number,
		token: string,
	): Promise<{ id: number; body: string; authorLogin: string; authorType?: string }[]>;
	/** Creates one issue/PR comment; returns its id (the KB pack's living comment is born here). */
	createIssueComment(
		ownerRepo: string,
		issueNumber: number,
		body: string,
		token: string,
	): Promise<{ id: number; url: string }>;
	/** Updates one issue/PR comment in place (the KB pack is one living comment per PR). */
	updateIssueComment(
		ownerRepo: string,
		commentId: number,
		body: string,
		token: string,
	): Promise<void>;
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
	const labels = Array.isArray(pr.labels)
		? pr.labels.flatMap((label) => {
				const record = asRecord(label);
				return typeof record?.name === "string" ? [record.name] : [];
			})
		: [];
	return {
		number,
		nodeId: typeof pr.node_id === "string" ? pr.node_id : "",
		state: typeof pr.state === "string" ? pr.state : "",
		draft: pr.draft === true,
		merged: pr.merged === true || typeof pr.merged_at === "string",
		mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
		mergeableState: typeof pr.mergeable_state === "string" ? pr.mergeable_state : "",
		autoMergeEnabled: asRecord(pr.auto_merge) !== undefined,
		headSha,
		baseSha,
		baseRef: typeof base?.ref === "string" ? base.ref : "",
		headRef: typeof head?.ref === "string" ? head.ref : "",
		headRepoFullName,
		fork: headRepoFullName === null || headRepoFullName !== baseRepoFullName,
		labels,
		...(typeof pr.created_at === "string" ? { createdAt: pr.created_at } : {}),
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

	async function request(
		url: string,
		token: string,
		opts: { method?: string; body?: unknown; accept?: string; responseType?: "json" | "text" } = {},
	): Promise<{ value: unknown; text: string; link: string | null }> {
		let response: Response;
		try {
			response = await fetchImpl(url, {
				method: opts.method ?? "GET",
				redirect: "error",
				headers: {
					authorization: `Bearer ${token}`,
					accept: opts.accept ?? "application/vnd.github+json",
					"x-github-api-version": API_VERSION,
					"user-agent": "ultrathink-review-app",
					...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
				},
				...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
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
		const text = new TextDecoder().decode(raw);
		if (opts.responseType === "text") {
			return { value: undefined, text, link: response.headers.get("link") };
		}
		try {
			return { value: JSON.parse(text), text, link: response.headers.get("link") };
		} catch {
			throw new GitHubApiError("github api response is not JSON", response.status);
		}
	}

	async function requestRaw(
		url: string,
		token: string,
	): Promise<{ value: unknown; link: string | null }> {
		const { value, link } = await request(url, token);
		return { value, link };
	}

	async function graphql(
		query: string,
		variables: Record<string, unknown>,
		token: string,
	): Promise<Record<string, unknown>> {
		const { value } = await request(`${apiBaseUrl}/graphql`, token, {
			method: "POST",
			body: { query, variables },
		});
		const record = asRecord(value);
		if (!record || (Array.isArray(record.errors) && record.errors.length > 0)) {
			throw new GitHubApiError("github graphql request failed", 422);
		}
		const data = asRecord(record.data);
		if (!data) throw new GitHubApiError("github graphql response has no data", 422);
		return data;
	}

	function repoPath(ownerRepo: string): string {
		const [owner, repo] = splitOwnerRepo(ownerRepo);
		return `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
	}

	function toCheckRun(value: unknown): CheckRunRecord {
		const run = asRecord(value);
		const app = run ? asRecord(run.app) : undefined;
		const output = run ? asRecord(run.output) : undefined;
		if (!run || typeof run.id !== "number" || typeof run.name !== "string") {
			throw new GitHubApiError("check run response is malformed", 0);
		}
		return {
			id: run.id,
			name: run.name,
			status: typeof run.status === "string" ? run.status : "",
			conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
			headSha: typeof run.head_sha === "string" ? run.head_sha : "",
			...(typeof run.external_id === "string" ? { externalId: run.external_id } : {}),
			...(typeof app?.id === "number" ? { appId: app.id } : {}),
			...(typeof app?.slug === "string" ? { appSlug: app.slug } : {}),
			...(typeof output?.title === "string" ? { title: output.title } : {}),
		};
	}

	function checkRunBody(input: {
		status: string;
		conclusion?: string;
		output?: CheckRunOutput;
		actions?: CheckRunAction[];
	}): Record<string, unknown> {
		return {
			status: input.status,
			...(input.conclusion !== undefined ? { conclusion: input.conclusion } : {}),
			...(input.output
				? {
						output: {
							title: input.output.title,
							summary: input.output.summary,
							...(input.output.text !== undefined ? { text: input.output.text } : {}),
							...(input.output.annotations
								? {
										annotations: input.output.annotations.map((annotation) => ({
											path: annotation.path,
											start_line: annotation.startLine,
											end_line: annotation.endLine,
											annotation_level: annotation.level,
											message: annotation.message,
											...(annotation.title !== undefined ? { title: annotation.title } : {}),
										})),
									}
								: {}),
						},
					}
				: {}),
			...(input.actions
				? {
						actions: input.actions.map((action) => ({
							label: action.label,
							description: action.description,
							identifier: action.identifier,
						})),
					}
				: {}),
		};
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
				else if (record && Array.isArray(record.check_runs)) items.push(...record.check_runs);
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
					? [
							{
								id: repo.id,
								fullName: repo.full_name,
								hasOpenWork: repo.archived !== true && repo.open_issues_count !== 0,
							},
						]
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
		async getPullRequestDiff(ownerRepo, prNumber, token) {
			const { text } = await request(`${repoPath(ownerRepo)}/pulls/${prNumber}`, token, {
				accept: "application/vnd.github.diff",
				responseType: "text",
			});
			return text;
		},
		async listCheckRuns(ownerRepo, ref, token, checkName) {
			const filter =
				checkName === undefined ? "" : `&filter=all&check_name=${encodeURIComponent(checkName)}`;
			const items = await requestPages(
				`${repoPath(ownerRepo)}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100${filter}`,
				token,
			);
			return items.map(toCheckRun);
		},
		async listPullRequestCommits(ownerRepo, prNumber, token) {
			const items = await requestPages(
				`${repoPath(ownerRepo)}/pulls/${prNumber}/commits?per_page=100`,
				token,
			);
			return items.flatMap((item) => {
				const record = asRecord(item);
				const commit = asRecord(record?.commit);
				const author = asRecord(commit?.author);
				const date = asRecord(commit?.committer)?.date;
				return typeof record?.sha === "string"
					? [
							{
								sha: record.sha,
								message: typeof commit?.message === "string" ? commit.message : "",
								authorName: typeof author?.name === "string" ? author.name : "",
								committedAt: typeof date === "string" ? Date.parse(date) || 0 : 0,
							},
						]
					: [];
			});
		},
		async createCheckRun(ownerRepo, input, token) {
			const { value } = await request(`${repoPath(ownerRepo)}/check-runs`, token, {
				method: "POST",
				body: {
					name: input.name,
					head_sha: input.headSha,
					external_id: input.externalId,
					...checkRunBody(input),
				},
			});
			return toCheckRun(value);
		},
		async updateCheckRun(ownerRepo, checkRunId, input, token) {
			const { value } = await request(`${repoPath(ownerRepo)}/check-runs/${checkRunId}`, token, {
				method: "PATCH",
				body: checkRunBody(input),
			});
			return toCheckRun(value);
		},
		async listPullRequestReviews(ownerRepo, prNumber, token) {
			const items = await requestPages(
				`${repoPath(ownerRepo)}/pulls/${prNumber}/reviews?per_page=100`,
				token,
			);
			return items.flatMap((item) => {
				const review = asRecord(item);
				const user = review ? asRecord(review.user) : undefined;
				return review && typeof review.id === "number"
					? [
							{
								id: review.id,
								commitId: typeof review.commit_id === "string" ? review.commit_id : "",
								body: typeof review.body === "string" ? review.body : "",
								userLogin: typeof user?.login === "string" ? user.login : "",
								...(typeof user?.type === "string" ? { userType: user.type } : {}),
								state: typeof review.state === "string" ? review.state : "",
							},
						]
					: [];
			});
		},
		async createPullRequestReview(ownerRepo, prNumber, input, token) {
			const { value } = await request(`${repoPath(ownerRepo)}/pulls/${prNumber}/reviews`, token, {
				method: "POST",
				body: {
					commit_id: input.commitId,
					body: input.body,
					event: "COMMENT",
					comments: input.comments.map((comment) => ({
						path: comment.path,
						line: comment.line,
						...(comment.startLine !== undefined ? { start_line: comment.startLine } : {}),
						side: "RIGHT",
						body: comment.body,
					})),
				},
			});
			const review = asRecord(value);
			const user = review ? asRecord(review.user) : undefined;
			if (!review || typeof review.id !== "number") {
				throw new GitHubApiError("pull request review response is malformed", 0);
			}
			return {
				id: review.id,
				commitId: typeof review.commit_id === "string" ? review.commit_id : input.commitId,
				body: typeof review.body === "string" ? review.body : input.body,
				userLogin: typeof user?.login === "string" ? user.login : "",
				...(typeof user?.type === "string" ? { userType: user.type } : {}),
				state: typeof review.state === "string" ? review.state : "COMMENTED",
			};
		},
		async listReviewThreads(ownerRepo, prNumber, token) {
			const [owner, repo] = splitOwnerRepo(ownerRepo);
			const threads: ReviewThreadRecord[] = [];
			let cursor: string | undefined;
			for (let page = 0; page < MAX_PAGES; page += 1) {
				const data: Record<string, unknown> = await graphql(
					`query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
						repository(owner: $owner, name: $repo) {
							pullRequest(number: $number) {
								reviewThreads(first: 100, after: $cursor) {
									pageInfo { hasNextPage endCursor }
									nodes {
										id
										isResolved
										isOutdated
										comments(first: 1) { nodes { body } }
									}
								}
							}
						}
					}`,
					{ owner, repo, number: prNumber, cursor: cursor ?? null },
					token,
				);
				const repository = asRecord(data.repository);
				const pullRequest = repository ? asRecord(repository.pullRequest) : undefined;
				const connection = pullRequest ? asRecord(pullRequest.reviewThreads) : undefined;
				const nodes = Array.isArray(connection?.nodes) ? connection.nodes : [];
				for (const node of nodes) {
					const thread = asRecord(node);
					if (!thread || typeof thread.id !== "string") continue;
					const comments = asRecord(thread.comments);
					const first = Array.isArray(comments?.nodes) ? asRecord(comments.nodes[0]) : undefined;
					threads.push({
						id: thread.id,
						isResolved: thread.isResolved === true,
						isOutdated: thread.isOutdated === true,
						firstCommentBody: typeof first?.body === "string" ? first.body : "",
					});
				}
				const pageInfo = connection ? asRecord(connection.pageInfo) : undefined;
				if (pageInfo?.hasNextPage !== true || typeof pageInfo.endCursor !== "string") break;
				cursor = pageInfo.endCursor;
			}
			return threads;
		},
		async resolveReviewThread(threadId, token) {
			await graphql(
				`mutation($threadId: ID!) {
					resolveReviewThread(input: { threadId: $threadId }) { thread { id } }
				}`,
				{ threadId },
				token,
			);
		},
		async replyToReviewThread(threadId, body, token) {
			await graphql(
				`mutation($threadId: ID!, $body: String!) {
					addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
						comment { id }
					}
				}`,
				{ threadId, body },
				token,
			);
		},
		async createCommitOnBranch(ownerRepo, input, token) {
			const data = await graphql(
				`mutation($input: CreateCommitOnBranchInput!) {
					createCommitOnBranch(input: $input) { commit { oid } }
				}`,
				{
					input: {
						branch: { repositoryNameWithOwner: ownerRepo, branchName: input.branch },
						expectedHeadOid: input.expectedHeadOid,
						message: {
							headline: input.message.split("\n\n")[0] as string,
							...(input.message.includes("\n\n")
								? { body: input.message.slice(input.message.indexOf("\n\n") + 2) }
								: {}),
						},
						fileChanges: {
							additions: input.additions.map((addition) => ({
								path: addition.path,
								contents: addition.contentsBase64,
							})),
							deletions: (input.deletions ?? []).map((path) => ({ path })),
						},
					},
				},
				token,
			);
			const created = asRecord(data.createCommitOnBranch);
			const commit = created ? asRecord(created.commit) : undefined;
			if (typeof commit?.oid !== "string") {
				throw new GitHubApiError("createCommitOnBranch response has no commit oid", 422);
			}
			return { oid: commit.oid };
		},
		async branchRequiresCheck(ownerRepo, branch, checkName, integrationId, token) {
			let value: unknown;
			try {
				value = (
					await requestRaw(
						`${repoPath(ownerRepo)}/rules/branches/${encodeURIComponent(branch)}`,
						token,
					)
				).value;
			} catch (error) {
				if (error instanceof GitHubApiError && error.status === 404) return false;
				throw error;
			}
			if (!Array.isArray(value)) {
				throw new GitHubApiError("branch rules response is malformed", 0);
			}
			for (const item of value) {
				const rule = asRecord(item);
				if (rule?.type !== "required_status_checks") continue;
				const parameters = asRecord(rule.parameters);
				const checks = Array.isArray(parameters?.required_status_checks)
					? parameters.required_status_checks
					: [];
				for (const candidate of checks) {
					const check = asRecord(candidate);
					if (check?.context !== checkName) continue;
					if (integrationId === undefined || check.integration_id === integrationId) return true;
				}
			}
			return false;
		},
		async enableAutoMerge(prNodeId, mergeMethod, token) {
			const data = await graphql(
				`mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) {
					enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) {
						pullRequest { id }
					}
				}`,
				{ pullRequestId: prNodeId, mergeMethod },
				token,
			);
			const enabled = asRecord(data.enablePullRequestAutoMerge);
			const pullRequest = enabled ? asRecord(enabled.pullRequest) : undefined;
			if (typeof pullRequest?.id !== "string") {
				throw new GitHubApiError("enablePullRequestAutoMerge response has no pull request", 422);
			}
		},
		async disableAutoMerge(prNodeId, token) {
			const data = await graphql(
				`mutation($pullRequestId: ID!) {
					disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
						pullRequest { id }
					}
				}`,
				{ pullRequestId: prNodeId },
				token,
			);
			const disabled = asRecord(data.disablePullRequestAutoMerge);
			const pullRequest = disabled ? asRecord(disabled.pullRequest) : undefined;
			if (typeof pullRequest?.id !== "string") {
				throw new GitHubApiError("disablePullRequestAutoMerge response has no pull request", 422);
			}
		},
		async mergePullRequest(ownerRepo, prNumber, input, token) {
			const { value } = await request(`${repoPath(ownerRepo)}/pulls/${prNumber}/merge`, token, {
				method: "PUT",
				body: { sha: input.sha, merge_method: input.mergeMethod.toLowerCase() },
			});
			const merged = asRecord(value);
			if (merged?.merged !== true || typeof merged.sha !== "string") {
				throw new GitHubApiError("merge pull request was not merged", 422);
			}
			return { sha: merged.sha };
		},
		async createIssue(ownerRepo, input, token) {
			const { value } = await request(`${repoPath(ownerRepo)}/issues`, token, {
				method: "POST",
				body: { title: input.title, body: input.body, labels: input.labels },
			});
			const issue = asRecord(value);
			if (!issue || typeof issue.number !== "number" || typeof issue.html_url !== "string") {
				throw new GitHubApiError("github issue response is malformed", 0);
			}
			return { number: issue.number, url: issue.html_url };
		},
		async createLabel(ownerRepo, input, token) {
			await request(`${repoPath(ownerRepo)}/labels`, token, {
				method: "POST",
				body: {
					name: input.name,
					color: input.color,
					...(input.description !== undefined ? { description: input.description } : {}),
				},
			});
		},
		async searchWorkOrderIssue(ownerRepo, orderId, token) {
			const query = `repo:${ownerRepo} "${orderId}"`;
			const { value } = await request(
				`${apiBaseUrl}/search/issues?q=${encodeURIComponent(query)}`,
				token,
			);
			const record = asRecord(value);
			const items = record && Array.isArray(record.items) ? record.items : [];
			for (const item of items) {
				const issue = asRecord(item);
				if (
					issue &&
					typeof issue.number === "number" &&
					typeof issue.html_url === "string" &&
					typeof issue.body === "string" &&
					issue.body.includes(orderId)
				) {
					return { number: issue.number, url: issue.html_url };
				}
			}
			return null;
		},
		async listIssueComments(ownerRepo, issueNumber, token) {
			const [owner, repo] = splitOwnerRepo(ownerRepo);
			const items = await requestPages(
				`${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments?per_page=100`,
				token,
			);
			return items.flatMap((item) => {
				const comment = asRecord(item);
				const user = comment ? asRecord(comment.user) : undefined;
				return comment && typeof comment.id === "number" && typeof comment.body === "string"
					? [
							{
								id: comment.id,
								body: comment.body,
								authorLogin: typeof user?.login === "string" ? user.login : "",
								...(typeof user?.type === "string" ? { authorType: user.type } : {}),
							},
						]
					: [];
			});
		},
		async createIssueComment(ownerRepo, issueNumber, body, token) {
			const { value } = await request(
				`${repoPath(ownerRepo)}/issues/${issueNumber}/comments`,
				token,
				{
					method: "POST",
					body: { body },
				},
			);
			const comment = asRecord(value);
			if (!comment || typeof comment.id !== "number" || typeof comment.html_url !== "string") {
				throw new GitHubApiError("github comment response is malformed", 0);
			}
			return { id: comment.id, url: comment.html_url };
		},
		async updateIssueComment(ownerRepo, commentId, body, token) {
			await request(`${repoPath(ownerRepo)}/issues/comments/${commentId}`, token, {
				method: "PATCH",
				body: { body },
			});
		},
		async getCollaboratorPermission(ownerRepo, username, token) {
			const [owner, repo] = splitOwnerRepo(ownerRepo);
			let value: unknown;
			try {
				value = (
					await requestRaw(
						`${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(username)}/permission`,
						token,
					)
				).value;
			} catch (error) {
				if (error instanceof GitHubApiError && error.status === 404) return null;
				throw error;
			}
			const record = asRecord(value);
			return record && typeof record.permission === "string" ? record.permission : null;
		},
	};
}
