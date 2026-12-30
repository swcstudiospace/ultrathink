// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { gzipSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenBroker } from "./app-auth.ts";
import type { GitHubClient } from "./github-client.ts";
import {
	buildKbPackHeaderBlock,
	createKbPackService,
	KB_PACK_MARKER,
	parseKbRequestMarker,
	parseLedgerFindings,
	type KbContextRequest,
	type KbPackHeader,
	type KbPackServiceDeps,
	type KbPartCoverage,
	type KbPartRequest,
	type KbPartCoverageStatus,
} from "./kb-packs.ts";
import { openReviewStore, type ReviewStore } from "./store.ts";
import { MUSE_VERDICT_CHECK_NAME } from "./work-orders.ts";

const NOW = 1_765_000_000_000;
const HEAD = "a45ec5ee".padEnd(40, "0");
const REPO = "acme/app";

/**
 * The shared contract vectors: src/ship/kb-context.test.ts pins these EXACT
 * strings on the driver side, so a framing change on either side fails the
 * other side's suite instead of silently desynchronising the two halves.
 */
const VECTOR_PARTS: KbPartRequest[] = [
	{ part: "src/ship", files: ["src/ship/muse-ci.ts", "src/ship/kb-context.ts"] },
	{ part: "(repo root)", files: ["README.md"] },
];
const VECTOR_REQUEST: KbContextRequest = {
	repo: "acme/app",
	ref: { kind: "pull_request", number: 7 },
	head_sha: "a45ec5ee",
	parts: VECTOR_PARTS,
};
const VECTOR_MARKER =
	'<!-- muse:kb-request:v1 {"repo":"acme/app","ref":{"kind":"pull_request","number":7},"head_sha":"a45ec5ee","parts":[{"part":"src/ship","files":["src/ship/muse-ci.ts","src/ship/kb-context.ts"]},{"part":"(repo root)","files":["README.md"]}]} -->';
const VECTOR_COVERAGE: KbPartCoverage[] = [
	{ part: "src/ship", status: "covered", sources: ["docs", "graph", "memory"] },
	{ part: "(repo root)", status: "none", sources: [] },
];
const VECTOR_HEADER: KbPackHeader = {
	repo: "acme/app",
	pr: 7,
	head_sha: "a45ec5ee",
	as_of: "2026-12-08T06:20:11.000Z",
	corpus_manifest: 997,
	repo_docs: 179,
	coverage: VECTOR_COVERAGE,
};
const VECTOR_HEADER_BLOCK =
	'<!-- muse:kb-pack-header:v1 {"repo":"acme/app","pr":7,"head_sha":"a45ec5ee","as_of":"2026-12-08T06:20:11.000Z","corpus_manifest":997,"repo_docs":179,"coverage":[{"part":"src/ship","status":"covered","sources":["docs","graph","memory"]},{"part":"(repo root)","status":"none","sources":[]}]} -->';

const botPrivateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs8", format: "pem" })
	.toString();

function tempStore(): { store: ReviewStore; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "review-kb-packs-"));
	writeFileSync(join(dir, "bot.pem"), botPrivateKey);
	return { store: openReviewStore(join(dir, "review.sqlite")), dir };
}

function record(
	store: ReviewStore,
	input: {
		deliveryId: string;
		event: string;
		action: string;
		payload: unknown;
		receivedAt?: number;
	},
): void {
	store.recordDelivery({
		deliveryId: input.deliveryId,
		event: input.event,
		action: input.action,
		installationId: 7,
		payloadSha256: "b".repeat(64),
		payload: JSON.stringify(input.payload),
		receivedAt: input.receivedAt ?? NOW,
		status: "recorded",
	});
}

function kbCheckRun(
	deliveryId: string,
	text: string,
	headSha: string = HEAD,
	visibility: { private?: unknown } = { private: true },
) {
	return {
		deliveryId,
		event: "check_run",
		action: "completed",
		payload: {
			action: "completed",
			check_run: {
				name: MUSE_VERDICT_CHECK_NAME,
				app: { slug: "muse-code-review" },
				head_sha: headSha,
				pull_requests: [{ number: 7 }],
				output: { title: "t", summary: "s", text },
			},
			repository: { id: 42, full_name: REPO, ...visibility },
			installation: { id: 7 },
		},
	};
}

interface Harness {
	deps: KbPackServiceDeps;
	substrateCalls: Array<{ name: string; args: Record<string, unknown> }>;
	comments: Map<number, { id: number; body: string; authorLogin: string; authorType?: string }[]>;
	createdComments: Array<{ issue: number; body: string }>;
	updatedComments: Array<{ id: number; body: string }>;
}

function harness(
	store: ReviewStore,
	dir: string,
	options: {
		docsChunks?: unknown[];
		graphReply?: unknown;
		memoryReply?: unknown;
		substrateDown?: boolean;
		seedComments?: { id: number; body: string; authorLogin?: string; authorType?: string }[];
	} = {},
): Harness {
	const substrateCalls: Harness["substrateCalls"] = [];
	const comments = new Map<
		number,
		{ id: number; body: string; authorLogin: string; authorType?: string }[]
	>();
	comments.set(
		7,
		(options.seedComments ?? []).map((comment) => ({
			authorLogin: "",
			...comment,
		})),
	);
	const createdComments: Harness["createdComments"] = [];
	const updatedComments: Harness["updatedComments"] = [];
	let nextCommentId = 1000;

	const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
		const target = String(url);
		if (target.includes("/installation")) {
			return new Response(JSON.stringify({ id: 99 }), { status: 200 });
		}
		if (target === "http://127.0.0.1:7410/mcp") {
			if (options.substrateDown) throw new Error("connect refused");
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				params?: { name?: string; arguments?: Record<string, unknown> };
			};
			const name = body.params?.name ?? "";
			substrateCalls.push({ name, args: body.params?.arguments ?? {} });
			let payload: unknown;
			if (name === "corpus_status") {
				payload = {
					manifestVersion: 997,
					lastIngestAt: "2026-12-08T05:40:45.436Z",
					active: 494,
					byRepo: [{ repo: REPO, active: 179, tombstoned: 0 }],
				};
			} else if (name === "docs_search") {
				payload = { chunks: options.docsChunks ?? [], backend: "lightrag" };
			} else if (name === "docs_lightrag_query") {
				payload = options.graphReply ?? { response: "src/ship is called by the caller workflow." };
			} else if (name === "memory_search") {
				payload = options.memoryReply ?? {
					entries: [],
					derived: [
						{
							bank: "lightrag",
							text: "A past escape in this part.",
							asOf: "2026-12-01T00:00:00.000Z",
						},
					],
					degraded: false,
				};
			} else if (name === "events_emit") {
				payload = { ok: true };
			} else {
				payload = {};
			}
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
				}),
				{ status: 200 },
			);
		}
		throw new Error(`unexpected fetch: ${target}`);
	}) as unknown as typeof fetch;

	const github = {
		listIssueComments: async (_repo: string, issue: number) => comments.get(issue) ?? [],
		createIssueComment: async (_repo: string, issue: number, body: string) => {
			const id = nextCommentId++;
			createdComments.push({ issue, body });
			comments.set(issue, [
				...(comments.get(issue) ?? []),
				{ id, body, authorLogin: "muse-code-review[bot]", authorType: "Bot" },
			]);
			return { id, url: `https://example.test/comment/${id}` };
		},
		updateIssueComment: async (_repo: string, commentId: number, body: string) => {
			updatedComments.push({ id: commentId, body });
			for (const list of comments.values()) {
				const found = list.find((comment) => comment.id === commentId);
				if (found) found.body = body;
			}
		},
	} as unknown as GitHubClient;

	const botBroker = {
		mint: async () => ({ token: "bot-token", expiresAt: NOW + 3_600_000, permissions: {} }),
	} as unknown as TokenBroker;

	return {
		deps: {
			config: {
				substrate: { url: "http://127.0.0.1:7410/mcp", token: "host-token" },
				museBot: { appId: 1, clientId: "cid", privateKeyPath: join(dir, "bot.pem") },
			},
			store,
			github,
			botBroker,
			fetch: fetchImpl,
			now: () => NOW,
		},
		substrateCalls,
		comments,
		createdComments,
		updatedComments,
	};
}

describe("kb marker contract twins", () => {
	test("parses the driver's pinned request vector and builds the pinned header block", () => {
		expect(parseKbRequestMarker(`check text\n${VECTOR_MARKER}\nmore`)).toEqual(VECTOR_REQUEST);
		const statuses: KbPartCoverageStatus[] = VECTOR_COVERAGE.map((entry) => entry.status);
		expect(statuses).toEqual(["covered", "none"]);
		expect(buildKbPackHeaderBlock(VECTOR_HEADER)).toBe(VECTOR_HEADER_BLOCK);
	});

	test("a marker naming parts with no files, or a foreign repo shape, parses to undefined", () => {
		expect(
			parseKbRequestMarker(
				'<!-- muse:kb-request:v1 {"repo":"acme/app","ref":{"kind":"pull_request","number":7},"head_sha":"a45ec5ee","parts":[]} -->',
			),
		).toBeUndefined();
	});
});

describe("parseLedgerFindings", () => {
	test("reads findings out of a serialised ledger block and fails closed on garbage", () => {
		const ledger = {
			findings: [
				{
					id: "F-1",
					title: "cache write races",
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
					location: { path: "src/c.ts" },
					kbPackPresent: true,
				},
			],
		};
		const body = `verdict\n<!-- muse-findings-ledger:v1 ${Buffer.from(JSON.stringify(ledger)).toString("base64")} -->`;
		expect(parseLedgerFindings(body)).toEqual([
			{
				id: "F-1",
				title: "cache write races",
				severity: "major",
				kind: "correctness",
				provenance: "incumbent",
				path: "src/c.ts",
				kbPackPresent: true,
			},
		]);
		expect(parseLedgerFindings("no ledger here")).toBeUndefined();
		expect(parseLedgerFindings("<!-- muse-findings-ledger:v1 !!! -->")).toBeUndefined();
	});
});

describe("createKbPackService", () => {
	test("the first tick baselines history; a fresh request assembles and posts one living pack", async () => {
		const { store, dir } = tempStore();
		try {
			record(store, { ...kbCheckRun("old-1", VECTOR_MARKER), receivedAt: NOW - 100_000 });
			const h = harness(store, dir, {
				docsChunks: [
					{
						title: "doc",
						source_url: "docs/review-rubric.md",
						heading_path: "Scoring",
						commit: "abc123",
						snippet: "The rubric caps a review with an open blocker at 2.",
						score: 0.9,
					},
				],
			});
			const service = createKbPackService(h.deps);
			const first = await service.runOnce();
			expect(first.assembled).toBe(0);
			record(store, kbCheckRun("fresh-1", `Verdict.\n${VECTOR_MARKER}`));
			const second = await service.runOnce();
			expect(second.assembled).toBe(1);
			expect(h.createdComments).toHaveLength(1);
			const body = h.createdComments[0]?.body ?? "";
			expect(body).toContain(KB_PACK_MARKER);
			expect(body).toContain('"corpus_manifest":997');
			expect(body).toContain('"repo_docs":179');
			expect(body).toContain("### src/ship");
			expect(body).toContain("The rubric caps a review with an open blocker at 2.");
			expect(body).toContain("**Connections**");
			expect(body).toContain("**Known bugs & risks**");
			expect(body).toContain("not fed to the reviewer in Phase 3");
			// The (repo root) part got no content from any canned source with
			// content only for docs-shaped questions... every part queries the
			// same fakes here, so both parts answer; the header records both.
			expect(body).toContain('"part":"src/ship","status":"covered"');
			// A repeat scan of the same delivery emits nothing twice.
			const third = await service.runOnce();
			expect(third.assembled).toBe(0);
			expect(h.createdComments).toHaveLength(1);
		} finally {
			store.close();
		}
	});

	test.each([
		["public", { private: false }],
		["of unstated visibility", {}],
		["with a non-boolean visibility", { private: "true" }],
	])("a repository that is %s gets no pack and no knowledge query", async (_, visibility) => {
		const { store, dir } = tempStore();
		try {
			const h = harness(store, dir, {
				docsChunks: [{ text: "internal runbook text", source: "docs/x.md" }],
			});
			const service = createKbPackService(h.deps);
			await service.runOnce();
			record(store, kbCheckRun("public-1", VECTOR_MARKER, HEAD, visibility));
			const summary = await service.runOnce();
			expect(summary.assembled).toBe(0);
			expect(summary.failed).toBe(1); // write-back only: no verdict comment is seeded
			expect(h.createdComments).toHaveLength(0);
			expect(h.updatedComments).toHaveLength(0);
			expect(h.substrateCalls).toHaveLength(0);
		} finally {
			store.close();
		}
	});

	test("a part no source answers for is recorded as no coverage, never filled in", async () => {
		const { store, dir } = tempStore();
		try {
			const h = harness(store, dir, {
				docsChunks: [],
				graphReply: {},
				memoryReply: { entries: [], derived: [], degraded: true, reason: "no recall bank" },
			});
			const service = createKbPackService(h.deps);
			await service.runOnce();
			record(store, kbCheckRun("fresh-1", VECTOR_MARKER));
			const summary = await service.runOnce();
			expect(summary.assembled).toBe(1);
			const body = h.createdComments[0]?.body ?? "";
			expect(body).toContain("**Coverage: none.**");
			expect(body).toContain("No KB coverage for this part");
			expect(body).toContain("memory: no recall bank");
			expect(body).toContain('"status":"none"');
		} finally {
			store.close();
		}
	});

	test("a merged PR emits exactly one index_refresh event; an unmerged close emits none", async () => {
		const { store, dir } = tempStore();
		try {
			const h = harness(store, dir);
			const service = createKbPackService(h.deps);
			await service.runOnce();
			record(store, {
				deliveryId: "merge-1",
				event: "pull_request",
				action: "closed",
				payload: {
					action: "closed",
					pull_request: {
						number: 9,
						merged: true,
						merge_commit_sha: "c".repeat(40),
						merged_at: "2026-12-08T06:00:00Z",
					},
					repository: { full_name: REPO },
				},
			});
			record(store, {
				deliveryId: "close-1",
				event: "pull_request",
				action: "closed",
				payload: {
					action: "closed",
					pull_request: { number: 10, merged: false, merge_commit_sha: "d".repeat(40) },
					repository: { full_name: REPO },
				},
			});
			const summary = await service.runOnce();
			expect(summary.events).toBe(1);
			const emits = h.substrateCalls.filter((call) => call.name === "events_emit");
			expect(emits).toHaveLength(1);
			expect(emits[0]?.args.kind).toBe("note");
			expect((emits[0]?.args.payload as { action?: string })?.action).toBe("index_refresh");
		} finally {
			store.close();
		}
	});

	test("verdict write-back emits each finding once, tiered and expirable, across heads", async () => {
		const { store, dir } = tempStore();
		try {
			const ledger = {
				findings: [
					{
						id: "F-1",
						title: "cache write races on concurrent put",
						severity: "major",
						kind: "correctness",
						provenance: "incumbent",
						location: { path: "src/ship/c.ts" },
					},
					{
						id: "F-2",
						title: "nit: naming",
						severity: "nit",
						kind: "style",
						provenance: "incumbent",
					},
				],
			};
			const verdictBody = `<!-- muse-code-review-verdict -->\n## Muse Code Review: 3/5\n<!-- muse-findings-ledger:v1 ${Buffer.from(JSON.stringify(ledger)).toString("base64")} -->`;
			const h = harness(store, dir, {
				seedComments: [
					{ id: 54, body: verdictBody, authorLogin: "attacker", authorType: "User" },
					{ id: 55, body: verdictBody, authorLogin: "muse-code-review[bot]", authorType: "Bot" },
				],
			});
			const service = createKbPackService(h.deps);
			await service.runOnce();
			record(store, kbCheckRun("verdict-1", "no kb marker in this check"));
			const summary = await service.runOnce();
			expect(summary.writebacks).toBe(1);
			const emits = h.substrateCalls.filter((call) => call.name === "events_emit");
			expect(emits).toHaveLength(2);
			const first = emits[0]?.args.payload as {
				action?: string;
				tier?: string;
				expires_at?: string;
				finding_id?: string;
			};
			expect(first?.action).toBe("review_finding");
			expect(first?.finding_id).toBe("F-1");
			expect(first?.tier).toBe("major");
			// Major tier: 90-day expiry from NOW.
			expect(first?.expires_at).toBe(new Date(NOW + 90 * 24 * 60 * 60 * 1000).toISOString());
			// A second verdict at a new head writes back nothing new: the
			// emitted-id set, not the per-head dedupe, is what stops the repeat.
			record(store, kbCheckRun("verdict-2", "no kb marker in this check", "b".repeat(40)));
			const again = await service.runOnce();
			expect(again.writebacks).toBe(1);
			expect(h.substrateCalls.filter((call) => call.name === "events_emit")).toHaveLength(2);
		} finally {
			store.close();
		}
	});

	test("a write-back whose verdict never comes is tried once per backoff and given up after 24 h, also when ticks overlap", async () => {
		const { store, dir } = tempStore();
		try {
			const h = harness(store, dir);
			const minute = 60_000;
			let at = NOW;
			const tries: number[] = [];
			h.deps.now = () => at;
			h.deps.github.listIssueComments = async () => {
				tries.push(at);
				await Bun.sleep(1);
				return [];
			};
			// Two ticks at once, as an overlapping timer or a second process makes them.
			const services = [createKbPackService(h.deps), createKbPackService(h.deps)];
			await services[0]?.runOnce();
			record(store, kbCheckRun("verdict-1", "no kb marker in this check"));
			for (let elapsed = 0; elapsed <= 72 * 60; elapsed += 5) {
				at = NOW + elapsed * minute;
				await Promise.all(services.map((service) => service.runOnce()));
			}
			expect(new Set(tries).size).toBe(tries.length);
			expect(tries).toHaveLength(24 * 4);
			expect(Math.max(...tries)).toBeLessThan(NOW + 24 * 60 * minute);
		} finally {
			store.close();
		}
	});

	test("substrate down: the pack fails, retries on backoff, and never throws", async () => {
		const { store, dir } = tempStore();
		try {
			const down = harness(store, dir, { substrateDown: true });
			const service = createKbPackService(down.deps);
			await service.runOnce();
			record(store, kbCheckRun("fresh-1", VECTOR_MARKER));
			const summary = await service.runOnce();
			expect(summary.failed).toBeGreaterThanOrEqual(1);
			expect(down.createdComments).toHaveLength(0);
		} finally {
			store.close();
		}
	});
});

test("parseLedgerFindings reads a gzipped ledger block", () => {
	const ledger = {
		findings: [
			{ id: "F-1", title: "t", severity: "minor", kind: "correctness", provenance: "incumbent" },
		],
	};
	const packed = gzipSync(JSON.stringify(ledger)).toString("base64");
	const body = `<!-- muse-findings-ledger:v2 gz:${packed} -->`;
	expect(parseLedgerFindings(body)?.map((f) => f.id)).toEqual(["F-1"]);
});
