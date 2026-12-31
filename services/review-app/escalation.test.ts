// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import type { AppBroker } from "./app-auth.ts";
import { createEscalationService, ESCALATION_MARKER, SILENT_AFTER_MS } from "./escalation.ts";
import type {
	CheckRunRecord,
	GitHubClient,
	GitHubPullRequest,
	PullRequestCommitRecord,
} from "./github-client.ts";
import { reviewNodeKey } from "../../src/ship/review-node.ts";
import { openReviewStore } from "./store.ts";
import { createWorkOrderService } from "./work-orders.ts";

const START = 1_765_000_000_000;
const HEAD = "c".repeat(40);
const REPO = "swcstudiospace/ultrathink";
const BOT = "muse-code-review[bot]";

const botPrivateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs8", format: "pem" })
	.toString();

function commit(sha: string, over: Partial<PullRequestCommitRecord> = {}): PullRequestCommitRecord {
	return { sha, message: "feat: x", authorName: "dev", committedAt: START + 1000, ...over };
}

const botFix = (sha: string) =>
	commit(sha, { authorName: BOT, message: "ship: address muse review findings (round 1)" });

function verdict(score: number | null, id = 1): CheckRunRecord {
	return {
		id,
		name: "Ultrathink Muse Review",
		status: "completed",
		conclusion: score === 5 ? "success" : "failure",
		headSha: HEAD,
		appSlug: "muse-code-review",
		title: score === null ? "Muse review failed" : `Muse review ${score}/5`,
	};
}

function harness(
	options: {
		commits?: PullRequestCommitRecord[];
		checks?: Record<string, CheckRunRecord[]>;
		labels?: string[];
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "review-escalation-"));
	const store = openReviewStore(join(dir, "review.sqlite"));
	const pemPath = join(dir, "bot.pem");
	writeFileSync(pemPath, botPrivateKey);
	const clock = { now: START };
	const pr = {
		number: 9,
		state: "open",
		draft: false,
		fork: false,
		headSha: HEAD,
		baseRef: "main",
		labels: options.labels ?? [],
	} as unknown as GitHubPullRequest;
	const comments: { id: number; body: string; authorLogin: string }[] = [];
	const writes = { created: 0, updated: 0 };
	const issues: string[] = [];
	const checks = options.checks ?? {};
	const listed: string[] = [];
	const github = {
		listOpenPullRequests: async (repo: string) => {
			listed.push(repo);
			return [pr];
		},
		listPullRequestCommits: async () => options.commits ?? [commit(HEAD)],
		getRepoFileText: async () => "name: Muse Review",
		listInstallationRepositories: async () => [
			{ id: 42, fullName: REPO, hasOpenWork: true },
			{ id: 43, fullName: "swcstudiospace/idle", hasOpenWork: false },
		],
		listCheckRuns: async (_repo: string, sha: string) => checks[sha] ?? [],
		listIssueComments: async () => comments,
		createIssueComment: async (_repo: string, _pr: number, body: string) => {
			writes.created += 1;
			comments.push({ id: 1, body, authorLogin: BOT });
			return { id: 1, url: "u" };
		},
		updateIssueComment: async (_repo: string, id: number, body: string) => {
			writes.updated += 1;
			const found = comments.find((comment) => comment.id === id);
			if (found) found.body = body;
		},
		searchWorkOrderIssue: async () => null,
		createLabel: async () => undefined,
		createIssue: async (_repo: string, input: { title: string }) => {
			issues.push(input.title);
			return { number: 70 + issues.length, url: "u" };
		},
	} as unknown as GitHubClient;
	// The store holds no installation, as on a host that never received an install webhook.
	const broker = {
		mint: async () => ({ token: "t", expiresAt: START + 600_000 }),
		listInstallations: async () => [7],
	} as unknown as AppBroker;
	const orders = createWorkOrderService({
		config: {
			substrate: { url: "http://substrate.test/mcp" },
			museBot: { appId: 1, privateKeyPath: pemPath },
		},
		store,
		github,
		broker,
		botBroker: broker,
		fetch: (async () => Response.json({ id: 909 })) as unknown as typeof fetch,
		now: () => clock.now,
	});
	const service = createEscalationService({
		store,
		github,
		broker,
		orders,
		now: () => clock.now,
	});
	/** Baselines and first sees the head, then ticks `after` ms later. */
	const tickAfter = async (after: number) => {
		await service.runOnce();
		clock.now = START + after;
		await service.runOnce();
	};
	const order = (kind: string) =>
		store.getWorkOrderEmission(
			kind === "non_converge" ? `${REPO}#9:${kind}` : `${REPO}#9@${HEAD}:${kind}`,
		);
	return { service, tickAfter, clock, comments, writes, issues, listed, order, orders, store, pr };
}

const LATE = SILENT_AFTER_MS + 1000;

describe("review escalation tick", () => {
	test("a head with no verdict after the limit opens one order and one receipt", async () => {
		const h = harness();
		await h.tickAfter(LATE);
		expect(h.order("silent_round")?.transport).toBe("issue");
		expect(h.order("non_converge")).toBeNull();
		expect(h.comments[0]?.body).toContain(ESCALATION_MARKER);
		expect(h.comments[0]?.body).toContain("silent_round");
		expect(h.comments[0]?.body).toContain(`${REPO}#71`);
		// Only the repository with open work is listed; polling every installed one would spend the rate limit.
		expect([...new Set(h.listed)]).toEqual([REPO]);

		h.clock.now += LATE;
		await h.service.runOnce();
		expect(h.issues).toHaveLength(1);
		expect(h.writes).toEqual({ created: 1, updated: 0 });
	});

	test("a silent PR's node ends held with the work order as evidence, exactly one order (ULTRATHINK-62)", async () => {
		const h = harness();
		await h.tickAfter(LATE);
		const key = reviewNodeKey(REPO, 9, HEAD);
		const node = h.store.getReviewNode(key);
		expect(node?.phase).toBe("held");
		const hold = node?.transitions.find((t) => t.event === "HOLD");
		expect(hold?.actor).toBe("watchdog");
		expect(hold?.evidence).toContain("silent_round");
		expect(h.order("silent_round")?.transport).toBe("issue");
		// A later tick neither re-holds the node nor opens a second order.
		const transitions = node?.transitions.length;
		h.clock.now += LATE;
		await h.service.runOnce();
		expect(h.store.getReviewNode(key)?.transitions).toHaveLength(transitions ?? 0);
		expect(h.issues).toHaveLength(1);
	});

	test("a non-converging PR's node ends held with evidence and one order (ULTRATHINK-62)", async () => {
		const h = harness({
			commits: [botFix("a".repeat(40)), botFix(HEAD)],
			checks: { [HEAD]: [verdict(3)] },
		});
		await h.service.runOnce();
		expect(h.order("non_converge")).not.toBeNull();
		const node = h.store.getReviewNode(reviewNodeKey(REPO, 9, HEAD));
		expect(node?.phase).toBe("held");
		const hold = node?.transitions.find((t) => t.event === "HOLD");
		expect(hold?.actor).toBe("watchdog");
		expect(hold?.evidence).toContain("converge_stop");
		expect(h.issues).toHaveLength(1);
	});

	test("a failed installation listing is logged, not thrown", async () => {
		const h = harness();
		const logs: string[] = [];
		const service = createEscalationService({
			store: h.store,
			github: {} as GitHubClient,
			broker: {
				listInstallations: async () => {
					throw new Error("installation listing failed (401)");
				},
			} as unknown as AppBroker,
			orders: h.orders,
			log: (message) => logs.push(message),
		});
		expect(await service.runOnce()).toEqual({ checked: 0, escalated: 0, held: 0 });
		expect(logs).toEqual(["ultrathink-review escalation: installation listing failed (401)"]);
	});

	test("a young head is left alone", async () => {
		const h = harness();
		await h.tickAfter(SILENT_AFTER_MS - 1000);
		expect(h.issues).toEqual([]);
		expect(h.comments).toEqual([]);
	});

	test("a failed-review check counts as silent", async () => {
		const h = harness({ checks: { [HEAD]: [verdict(null)] } });
		await h.tickAfter(LATE);
		expect(h.order("silent_round")).not.toBeNull();
	});

	test("a PR older than the first run is never escalated", async () => {
		const h = harness({ commits: [commit(HEAD, { committedAt: START - 1000 })] });
		await h.tickAfter(LATE);
		expect(h.issues).toEqual([]);
	});

	test("two fix-loop commits without a 5/5 are non-convergence", async () => {
		const h = harness({
			commits: [botFix("a".repeat(40)), botFix(HEAD)],
			checks: { [HEAD]: [verdict(3)] },
		});
		await h.service.runOnce();
		expect(h.order("non_converge")).not.toBeNull();
		expect(h.order("silent_round")).toBeNull();
	});

	test("two scored sub-5 verdicts across heads are non-convergence, one receipt updated", async () => {
		const older = "a".repeat(40);
		const checks: Record<string, CheckRunRecord[]> = { [older]: [verdict(3)] };
		const h = harness({ commits: [commit(older), commit(HEAD)], checks });
		await h.tickAfter(LATE);
		expect(h.order("silent_round")).not.toBeNull();
		expect(h.order("non_converge")).toBeNull();
		checks[HEAD] = [verdict(4)];
		await h.service.runOnce();
		expect(h.order("non_converge")).not.toBeNull();
		expect(h.writes).toEqual({ created: 1, updated: 1 });
		expect(h.comments[0]?.body).toContain("3/5");
		expect(h.comments[0]?.body).toContain("4/5");
	});

	test("a later push still below 5/5 updates the receipt without a second order", async () => {
		const next = "d".repeat(40);
		const commits = [botFix("a".repeat(40)), botFix(HEAD)];
		const checks: Record<string, CheckRunRecord[]> = { [HEAD]: [verdict(3)] };
		const h = harness({ commits, checks });
		await h.service.runOnce();
		commits.push(commit(next));
		checks[next] = [verdict(4)];
		h.pr.headSha = next;
		await h.service.runOnce();
		expect(h.issues).toHaveLength(1);
		expect(h.writes).toEqual({ created: 1, updated: 1 });
		expect(h.comments[0]?.body).toContain("4/5");
	});

	test("the fix loop's own order for a head is the non-convergence escalation", async () => {
		const h = harness({
			commits: [botFix("a".repeat(40)), botFix(HEAD)],
			checks: { [HEAD]: [verdict(3)] },
		});
		await h.orders.escalate({
			order: {
				engine: "wonder",
				repo: REPO,
				ref: { kind: "pull_request", number: 9 },
				head_sha: HEAD,
				task: "fix loop stopped",
				trigger: { kind: "converge_stop" },
				requester: "system",
			},
			dedupeKey: `${REPO}#9@${HEAD}:converge_stop`,
			repoId: 42,
		});
		await h.service.runOnce();
		expect(h.issues).toHaveLength(1);
		expect(h.order("non_converge")).toBeNull();
		expect(h.comments[0]?.body).toContain(`${REPO}#71`);
	});

	test("muse:no-fix suppresses non-convergence but not silence", async () => {
		const h = harness({
			commits: [botFix("a".repeat(40)), botFix(HEAD)],
			labels: ["muse:no-fix"],
		});
		await h.tickAfter(LATE);
		expect(h.order("non_converge")).toBeNull();
		expect(h.order("silent_round")).not.toBeNull();
	});

	test("an order the driver already opened is not reopened but still gets its receipt", async () => {
		const h = harness();
		await h.orders.escalate({
			order: {
				engine: "wonder",
				repo: REPO,
				ref: { kind: "pull_request", number: 9 },
				head_sha: HEAD,
				task: "driver mark",
				trigger: { kind: "silent_round" },
				requester: "system",
			},
			dedupeKey: `${REPO}#9@${HEAD}:silent_round`,
			repoId: 42,
		});
		await h.tickAfter(LATE);
		expect(h.issues).toHaveLength(1);
		expect(h.comments[0]?.body).toContain(`${REPO}#71`);
	});
});
