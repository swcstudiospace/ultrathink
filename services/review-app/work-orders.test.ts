// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenBroker } from "./app-auth.ts";
import type { GitHubClient } from "./github-client.ts";
import { openReviewStore, type ReviewStore, type WorkOrderEmission } from "./store.ts";
import {
	createWorkOrderService,
	ENGINE_LABEL,
	fallbackIssueBody,
	MUSE_VERDICT_CHECK_NAME,
	parseWorkOrderMarker,
	WONDER_LABEL,
	WORK_ORDER_LABEL,
	workOrderIdFor,
	type WorkOrder,
	type WorkOrderServiceDeps,
	type WorkOrderTriggerKind,
} from "./work-orders.ts";

const NOW = 1_765_000_000_000;
const HEAD = "a".repeat(40);

/**
 * The shared contract vector: the driver test on the gate branch
 * (src/ship/muse-work-order.test.ts) builds this exact marker, and this
 * suite must parse it back to this exact order. If either side drifts, one
 * of the two suites goes red.
 */
const VECTOR_ORDER: WorkOrder = {
	engine: "wonder",
	repo: "swcstudiospace/ultrathink",
	ref: { kind: "pull_request", number: 451 },
	head_sha: HEAD,
	task: "Fix it.",
	trigger: { kind: "converge_stop", evidence: { rounds: 3, final_score: 3 } },
	requester: "system",
};
const VECTOR_MARKER = `<!-- muse:work-order:v1 ${JSON.stringify(VECTOR_ORDER)} -->`;
const VECTOR_KEY = `swcstudiospace/ultrathink#451@${HEAD}:converge_stop`;

const botPrivateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs8", format: "pem" })
	.toString();

function tempStore(): { store: ReviewStore; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "review-work-orders-"));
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

function markedCheckRun(
	deliveryId: string,
	action: "created" | "completed",
	text = `Verdict text.\n${VECTOR_MARKER}`,
) {
	return {
		deliveryId,
		event: "check_run",
		action,
		payload: {
			action,
			check_run: {
				name: MUSE_VERDICT_CHECK_NAME,
				app: { slug: "muse-code-review" },
				head_sha: HEAD,
				output: { title: "t", summary: "s", text },
			},
			repository: { id: 42, full_name: "swcstudiospace/ultrathink" },
			installation: { id: 7 },
		},
	};
}

interface Harness {
	deps: WorkOrderServiceDeps;
	substrateCalls: Array<{ url: string; body: Record<string, unknown> }>;
	issueCalls: Array<{ repo: string; title: string; labels: string[] }>;
	labelCalls: string[];
	botMintCalls: Array<{ installationId: number; repositoryId?: number; role: string }>;
}

function harness(
	store: ReviewStore,
	options: {
		substrate?: "ok" | "ok-sse" | "refuse-duplicate" | "throw";
		permission?: string | null;
		permissionError?: boolean;
		existingIssue?: { number: number; url: string } | null;
		museBot?: boolean;
		now?: number;
	} = {},
): Harness {
	const substrateCalls: Harness["substrateCalls"] = [];
	const issueCalls: Harness["issueCalls"] = [];
	const labelCalls: string[] = [];
	const mode = options.substrate ?? "ok";
	const fetchImpl = (async (input: unknown, init?: RequestInit) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: (input as { url: string }).url;
		if (url.startsWith("http://substrate.test/")) {
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			substrateCalls.push({ url, body });
			if (mode === "throw") throw new Error("connect ECONNREFUSED");
			const params = body.params as { arguments: { order_id: string } };
			if (mode === "refuse-duplicate") {
				return Response.json({
					jsonrpc: "2.0",
					id: 1,
					result: {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									error: "bad_request",
									message: `order_id ${params.arguments.order_id} already names an order`,
								}),
							},
						],
						isError: true,
					},
				});
			}
			const result = {
				jsonrpc: "2.0",
				id: 1,
				result: {
					content: [
						{
							type: "text",
							text: JSON.stringify({ order_id: params.arguments.order_id, status: "open" }),
						},
					],
				},
			};
			if (mode === "ok-sse") {
				return new Response(`event: message\ndata: ${JSON.stringify(result)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			}
			return Response.json(result);
		}
		if (url.includes("/installation")) return Response.json({ id: 909 });
		throw new Error(`unexpected fetch: ${url}`);
	}) as typeof fetch;
	const broker = {
		mint: async () => ({ token: "operator-token", expiresAt: NOW + 600_000 }),
	} as unknown as TokenBroker;
	const botMintCalls: Harness["botMintCalls"] = [];
	const botBroker = {
		mint: async (input: { installationId: number; repositoryId?: number; role: string }) => {
			botMintCalls.push(input);
			return { token: "bot-token", expiresAt: NOW + 600_000 };
		},
	} as unknown as TokenBroker;
	const github = {
		createIssue: async (repo: string, input: { title: string; body: string; labels: string[] }) => {
			issueCalls.push({ repo, title: input.title, labels: input.labels });
			return { number: 77, url: `https://github.com/${repo}/issues/77` };
		},
		createLabel: async (_repo: string, input: { name: string }) => {
			labelCalls.push(input.name);
		},
		getCollaboratorPermission: async () => {
			if (options.permissionError) throw new Error("github 502");
			return options.permission ?? null;
		},
		searchWorkOrderIssue: async () => options.existingIssue ?? null,
	} as unknown as GitHubClient;
	const dir = mkdtempSync(join(tmpdir(), "review-work-orders-bot-"));
	const pemPath = join(dir, "muse-bot-app.pem");
	writeFileSync(pemPath, botPrivateKey);
	const deps: WorkOrderServiceDeps = {
		config: {
			substrate: { url: "http://substrate.test/mcp", token: "test-token" },
			...(options.museBot === false
				? {}
				: { museBot: { appId: 6102545, clientId: "Iv23.fixture", privateKeyPath: pemPath } }),
		},
		store,
		github,
		broker,
		botBroker,
		fetch: fetchImpl,
		now: () => options.now ?? NOW,
	};
	return { deps, substrateCalls, issueCalls, labelCalls, botMintCalls };
}

describe("parseWorkOrderMarker (host side of the marker contract)", () => {
	test("parses the shared vector marker back to the shared vector order", () => {
		expect(parseWorkOrderMarker(`Some verdict prose.\n${VECTOR_MARKER}`)).toEqual(VECTOR_ORDER);
	});

	test("malformed, foreign, and partial markers are undefined, never a guess", () => {
		expect(parseWorkOrderMarker("no marker here")).toBeUndefined();
		expect(parseWorkOrderMarker("<!-- muse:work-order:v1 {not json} -->")).toBeUndefined();
		expect(parseWorkOrderMarker(VECTOR_MARKER.replace('"wonder"', '"spark"'))).toBeUndefined();
		expect(
			parseWorkOrderMarker(VECTOR_MARKER.replace('"converge_stop"', '"explode"')),
		).toBeUndefined();
		expect(
			parseWorkOrderMarker(VECTOR_MARKER.replace(`"head_sha":"${HEAD}"`, '"head_sha":"zz"')),
		).toBeUndefined();
	});

	test("workOrderIdFor is a pure function of the dedupe key", () => {
		const id = workOrderIdFor(VECTOR_KEY);
		expect(id).toMatch(/^wo-[0-9a-f]{32}$/);
		expect(workOrderIdFor(VECTOR_KEY)).toBe(id);
		expect(workOrderIdFor(`${VECTOR_KEY}:other`)).not.toBe(id);
	});

	test("the fallback body round-trips through the marker parser's JSON block", () => {
		const body = fallbackIssueBody(VECTOR_ORDER, "wo-test-order-id");
		expect(body).toContain("<!-- muse:work-order-id wo-test-order-id -->");
		const fenced = body.split("```json\n")[1]?.split("\n```")[0] ?? "";
		expect(JSON.parse(fenced)).toEqual(VECTOR_ORDER);
		expect(body).toContain("swcstudiospace/ultrathink PR #451");
	});
});

describe("work-order service", () => {
	test("a marked check run opens the order in substrate with the shipped shape", async () => {
		const { store } = tempStore();
		try {
			record(store, markedCheckRun("d1", "created"));
			const h = harness(store);
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ scanned: 1, candidates: 1, emitted: 1, failed: 0 });
			expect(h.substrateCalls).toHaveLength(1);
			const call = h.substrateCalls[0];
			const params = call?.body.params as { name: string; arguments: Record<string, unknown> };
			expect(params.name).toBe("actions_work_order_open");
			expect(params.arguments).toMatchObject({
				order_id: workOrderIdFor(VECTOR_KEY),
				engine: "wonder",
				repo: "swcstudiospace/ultrathink",
				ref: { kind: "pull_request", number: 451 },
				head_sha: HEAD,
				task: "Fix it.",
			});
			const trigger = params.arguments.trigger as {
				kind: string;
				evidence: Record<string, unknown>;
			};
			expect(trigger.kind).toBe("converge_stop");
			expect(trigger.evidence).toMatchObject({ rounds: 3, emitter: "ultrathink-review" });
			const emission: WorkOrderEmission | null = store.getWorkOrderEmission(VECTOR_KEY);
			expect(emission?.transport).toBe("substrate");
			expect(emission?.orderRef).toBe(workOrderIdFor(VECTOR_KEY));
		} finally {
			store.close();
		}
	});

	test("the first tick baselines pre-enablement deliveries and emits only fresh ones", async () => {
		const { store } = tempStore();
		try {
			record(store, { ...markedCheckRun("old-1", "created"), receivedAt: NOW - 100_000 });
			const h = harness(store);
			const service = createWorkOrderService(h.deps);
			const first = await service.runOnce();
			expect(first).toMatchObject({ candidates: 0, emitted: 0 });
			expect(h.substrateCalls).toHaveLength(0);
			expect(store.listUnscannedDeliveries(10)).toHaveLength(0);
			record(store, markedCheckRun("fresh-1", "created"));
			const second = await service.runOnce();
			expect(second).toMatchObject({ candidates: 1, emitted: 1 });
			expect(h.substrateCalls).toHaveLength(1);
		} finally {
			store.close();
		}
	});

	test("created and completed deliveries for one check run emit exactly once", async () => {
		const { store } = tempStore();
		try {
			record(store, markedCheckRun("d1", "created"));
			record(store, { ...markedCheckRun("d2", "completed"), receivedAt: NOW + 1 });
			const h = harness(store);
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ candidates: 2, emitted: 1, duplicates: 1 });
			expect(h.substrateCalls).toHaveLength(1);
			expect(store.listUnscannedDeliveries(10)).toHaveLength(0);
		} finally {
			store.close();
		}
	});

	test("a queue refusal naming an existing order resolves as already-open, not a fallback", async () => {
		const { store } = tempStore();
		try {
			record(store, markedCheckRun("d1", "created"));
			const h = harness(store, { substrate: "refuse-duplicate" });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ emitted: 1, failed: 0 });
			expect(h.issueCalls).toHaveLength(0);
			expect(store.getWorkOrderEmission(VECTOR_KEY)?.transport).toBe("substrate");
		} finally {
			store.close();
		}
	});

	test("substrate unreachable falls back to one labelled issue as the bot (SSE-shaped success unused)", async () => {
		const { store } = tempStore();
		try {
			record(store, markedCheckRun("d1", "created"));
			const h = harness(store, { substrate: "throw" });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ emitted: 1, failed: 0 });
			expect(h.labelCalls).toEqual([WORK_ORDER_LABEL, ENGINE_LABEL]);
			expect(h.issueCalls).toHaveLength(1);
			expect(h.issueCalls[0]?.labels).toEqual([WORK_ORDER_LABEL, ENGINE_LABEL]);
			expect(h.issueCalls[0]?.title).toContain("converge_stop");
			const emission = store.getWorkOrderEmission(VECTOR_KEY);
			expect(emission?.transport).toBe("issue");
			expect(emission?.orderRef).toBe("swcstudiospace/ultrathink#77");
			expect(emission?.detail).toContain("substrate:");
			expect(h.botMintCalls).toEqual([
				{ installationId: 909, repositoryId: 42, role: "workOrder" },
			]);
		} finally {
			store.close();
		}
	});

	test("the fallback adopts an existing issue for the same order instead of duplicating it", async () => {
		const { store } = tempStore();
		try {
			record(store, markedCheckRun("d1", "created"));
			const h = harness(store, {
				substrate: "throw",
				existingIssue: {
					number: 55,
					url: "https://github.com/swcstudiospace/ultrathink/issues/55",
				},
			});
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ emitted: 1, failed: 0 });
			expect(h.issueCalls).toHaveLength(0);
			expect(store.getWorkOrderEmission(VECTOR_KEY)?.orderRef).toBe("swcstudiospace/ultrathink#55");
		} finally {
			store.close();
		}
	});

	test("a crashed emitter's pending claim is recovered by the retry pass", async () => {
		const { store } = tempStore();
		try {
			record(store, markedCheckRun("d1", "created"));
			// Simulate the crash: claimed, never resolved, delivery scanned.
			const claimed = store.claimWorkOrderEmission({
				dedupeKey: VECTOR_KEY,
				deliveryId: "d1",
				now: NOW,
				pendingReclaimMs: 600_000,
				failedRetryMs: 900_000,
				failedGiveUpMs: 86_400_000,
			});
			expect(claimed).toBe(true);
			store.recordWorkOrderScan("d1", NOW);
			const h = harness(store, { now: NOW + 11 * 60_000 });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ candidates: 1, emitted: 1 });
			expect(store.getWorkOrderEmission(VECTOR_KEY)?.transport).toBe("substrate");
		} finally {
			store.close();
		}
	});

	test("both transports down records a failed emission and never throws", async () => {
		const { store } = tempStore();
		try {
			record(store, markedCheckRun("d1", "created"));
			const h = harness(store, { substrate: "throw", museBot: false });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ emitted: 0, failed: 1 });
			const emission = store.getWorkOrderEmission(VECTOR_KEY);
			expect(emission?.transport).toBe("failed");
			expect(emission?.detail).toContain("issue:");
		} finally {
			store.close();
		}
	});

	test("a failed emission retries on its backoff and lands when substrate recovers", async () => {
		const { store } = tempStore();
		try {
			record(store, markedCheckRun("d1", "created"));
			const down = harness(store, { substrate: "throw", museBot: false });
			const first = await createWorkOrderService(down.deps).runOnce();
			expect(first).toMatchObject({ emitted: 0, failed: 1 });
			const tooSoon = harness(store, { substrate: "ok", now: NOW + 60_000 });
			const second = await createWorkOrderService(tooSoon.deps).runOnce();
			expect(second).toMatchObject({ emitted: 0 });
			expect(store.getWorkOrderEmission(VECTOR_KEY)?.transport).toBe("failed");
			const recovered = harness(store, { substrate: "ok", now: NOW + 16 * 60_000 });
			const third = await createWorkOrderService(recovered.deps).runOnce();
			expect(third).toMatchObject({ candidates: 1, emitted: 1 });
			expect(store.getWorkOrderEmission(VECTOR_KEY)?.transport).toBe("substrate");
		} finally {
			store.close();
		}
	});

	test("a marked check run from a different app is not a driver mark", async () => {
		const { store } = tempStore();
		try {
			const forged = markedCheckRun("d1", "created");
			(forged.payload.check_run as { app: { slug: string } }).app = { slug: "some-other-app" };
			record(store, forged);
			const h = harness(store);
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ candidates: 0, emitted: 0 });
			expect(h.substrateCalls).toHaveLength(0);
		} finally {
			store.close();
		}
	});

	test("foreign checks, markerless checks, and repo-mismatched markers are scanned and skipped", async () => {
		const { store } = tempStore();
		try {
			record(store, {
				deliveryId: "d1",
				event: "check_run",
				action: "completed",
				payload: {
					action: "completed",
					check_run: { name: "build", head_sha: HEAD, output: { text: VECTOR_MARKER } },
					repository: { id: 42, full_name: "swcstudiospace/ultrathink" },
					installation: { id: 7 },
				},
			});
			record(store, markedCheckRun("d2", "completed", "a verdict with no marker"));
			record(store, {
				deliveryId: "d3",
				event: "check_run",
				action: "created",
				payload: {
					action: "created",
					check_run: {
						name: MUSE_VERDICT_CHECK_NAME,
						app: { slug: "muse-code-review" },
						head_sha: HEAD,
						output: { text: VECTOR_MARKER },
					},
					repository: { id: 43, full_name: "swcstudiospace/other" },
					installation: { id: 7 },
				},
			});
			const h = harness(store);
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ scanned: 3, candidates: 0, emitted: 0 });
			expect(h.substrateCalls).toHaveLength(0);
			expect(store.listUnscannedDeliveries(10)).toHaveLength(0);
		} finally {
			store.close();
		}
	});
});

function summonsDelivery(senderLogin: string, senderType = "User") {
	return {
		deliveryId: `summons-${senderLogin}`,
		event: "pull_request",
		action: "labeled",
		payload: {
			action: "labeled",
			label: { name: WONDER_LABEL },
			sender: { login: senderLogin, type: senderType },
			repository: {
				id: 42,
				full_name: "swcstudiospace/ultrathink",
				owner: { login: "swcstudiospace" },
			},
			pull_request: { number: 451, title: "Fix the thing", head: { sha: "b".repeat(40) } },
			installation: { id: 7 },
		},
	};
}

describe("summons feed", () => {
	test("a collaborator with write opens a summons order (SSE reply parsed)", async () => {
		const { store } = tempStore();
		try {
			store.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "active",
				permissions: { checks: "write" },
				now: NOW,
			});
			record(store, summonsDelivery("teammate"));
			const h = harness(store, { substrate: "ok-sse", permission: "write" });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ candidates: 1, emitted: 1, refused: 0 });
			const params = h.substrateCalls[0]?.body.params as {
				arguments: { trigger: { kind: string }; requester?: string; task: string };
			};
			const summonsKind: WorkOrderTriggerKind = "summons";
			expect(params.arguments.trigger.kind).toBe(summonsKind);
			expect(params.arguments.task).toContain("Fix the thing");
		} finally {
			store.close();
		}
	});

	test("a collaborator with maintain is authorised; plain read is not a relationship", async () => {
		const { store } = tempStore();
		try {
			store.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "active",
				permissions: {},
				now: NOW,
			});
			record(store, summonsDelivery("maintainer"));
			const h = harness(store, { permission: "maintain" });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ emitted: 1, refused: 0 });
		} finally {
			store.close();
		}
		const second = tempStore();
		try {
			second.store.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "active",
				permissions: {},
				now: NOW,
			});
			record(second.store, summonsDelivery("passerby"));
			const h = harness(second.store, { permission: "read" });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ emitted: 0, refused: 1 });
			expect(h.substrateCalls).toHaveLength(0);
		} finally {
			second.store.close();
		}
	});

	test("an unverifiable summons is refused: scanned, no emission, no substrate call", async () => {
		const { store } = tempStore();
		try {
			store.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "active",
				permissions: {},
				now: NOW,
			});
			record(store, summonsDelivery("outsider"));
			const h = harness(store, { permission: null });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ candidates: 1, emitted: 0, refused: 1 });
			expect(h.substrateCalls).toHaveLength(0);
			expect(store.listUnscannedDeliveries(10)).toHaveLength(0);
		} finally {
			store.close();
		}
	});

	test("two authorised summoners of the same PR head open exactly one order", async () => {
		const { store } = tempStore();
		try {
			store.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "active",
				permissions: {},
				now: NOW,
			});
			record(store, summonsDelivery("first"));
			record(store, { ...summonsDelivery("second"), receivedAt: NOW + 1 });
			const h = harness(store, { permission: "write" });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ candidates: 2, emitted: 1, duplicates: 1 });
			expect(h.substrateCalls).toHaveLength(1);
		} finally {
			store.close();
		}
	});

	test("the repo owner is refused while the installation is suspended", async () => {
		const { store } = tempStore();
		try {
			store.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "suspended",
				permissions: {},
				now: NOW,
			});
			record(store, summonsDelivery("swcstudiospace"));
			const h = harness(store, { permission: "admin" });
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ emitted: 0, refused: 1 });
			expect(h.substrateCalls).toHaveLength(0);
		} finally {
			store.close();
		}
	});

	test("an unverifiable summons is parked as failed and retried, not refused", async () => {
		const { store } = tempStore();
		try {
			store.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "active",
				permissions: {},
				now: NOW,
			});
			record(store, summonsDelivery("teammate"));
			const flaky = harness(store, { permissionError: true });
			const first = await createWorkOrderService(flaky.deps).runOnce();
			expect(first).toMatchObject({ emitted: 0, refused: 0, failed: 1 });
			expect(flaky.substrateCalls).toHaveLength(0);
			const recovered = harness(store, { permission: "write", now: NOW + 16 * 60_000 });
			const second = await createWorkOrderService(recovered.deps).runOnce();
			expect(second).toMatchObject({ emitted: 1, refused: 0 });
			expect(recovered.substrateCalls).toHaveLength(1);
		} finally {
			store.close();
		}
	});

	test("a summons refused on retry closes the emission as refused, terminally", async () => {
		const { store } = tempStore();
		try {
			store.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "active",
				permissions: {},
				now: NOW,
			});
			record(store, summonsDelivery("teammate"));
			const flaky = harness(store, { permissionError: true });
			await createWorkOrderService(flaky.deps).runOnce();
			const refused = harness(store, { permission: null, now: NOW + 16 * 60_000 });
			const second = await createWorkOrderService(refused.deps).runOnce();
			expect(second).toMatchObject({ emitted: 0, refused: 1 });
			const key = "swcstudiospace/ultrathink#451@" + "b".repeat(40) + ":summons:label";
			expect(store.getWorkOrderEmission(key)?.transport).toBe("refused");
			const third = await createWorkOrderService(
				harness(store, { permission: "write", now: NOW + 32 * 60_000 }).deps,
			).runOnce();
			expect(third).toMatchObject({ emitted: 0, candidates: 0 });
		} finally {
			store.close();
		}
	});

	test("a bot applying the label never summons", async () => {
		const { store } = tempStore();
		try {
			record(store, summonsDelivery("dependabot[bot]", "Bot"));
			const h = harness(store);
			const summary = await createWorkOrderService(h.deps).runOnce();
			expect(summary).toMatchObject({ candidates: 0, emitted: 0 });
		} finally {
			store.close();
		}
	});
});
