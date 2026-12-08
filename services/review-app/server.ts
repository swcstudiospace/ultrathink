// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Review control-plane entrypoint: a plaintext loopback listener behind the review nginx vhost.
 * Routes are closed and enumerated - health, metrics, the three GitHub App browser routes, and the
 * webhook. Everything else is a 404. The existing MCP service (`services/ultrathink/server.ts`) is
 * untouched.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eligibility, readLedger } from "../../src/review/calibration.ts";
import {
	computeMetrics,
	formatMetrics,
	parseMetricSamples,
	weeklyMetrics,
} from "../../src/review/routing.ts";
import { loadTokenBroker } from "./app-auth.ts";
import { ReviewConfigError, loadReviewConfig, type ReviewAppConfig } from "./config.ts";
import { createDispatchService } from "./dispatch.ts";
import { jsonResponse } from "./http.ts";
import { createGitHubClient } from "./github-client.ts";
import { createIngestionService } from "./jobs.ts";
import { createPublisher } from "./publish.ts";
import {
	manifestCallbackResponse,
	manifestProfileForAppParam,
	manifestStartResponse,
	setupResponse,
	type ManifestDeps,
} from "./manifest.ts";
import { createKbPackService } from "./kb-packs.ts";
import { createMergeService } from "./merge.ts";
import { openReviewStore, type ReviewStore } from "./store.ts";
import { createWorkOrderService } from "./work-orders.ts";
import { handleWebhook } from "./webhook.ts";

export interface ReviewApp {
	fetch(req: Request): Promise<Response>;
	close(): void;
}

export interface ReviewAppDeps {
	config: ReviewAppConfig;
	store: ReviewStore;
	fetch?: typeof fetch;
	now?: () => number;
	log?: (message: string) => void;
}

/** The route table as a plain fetch handler, testable without opening a socket. */
export function createReviewApp(deps: ReviewAppDeps): ReviewApp {
	const { config, store } = deps;
	const manifestDeps: ManifestDeps = {
		config,
		store,
		...(deps.fetch ? { fetch: deps.fetch } : {}),
		...(deps.now ? { now: deps.now } : {}),
	};
	const readStateFile = (name: string): string => {
		const path = join(config.stateDir, name);
		return existsSync(path) ? readFileSync(path, "utf8") : "";
	};
	const metricsPayload = () => {
		const samples = parseMetricSamples(readStateFile("review-metrics.jsonl"));
		const nowMs = (deps.now ?? Date.now)();
		return {
			quality: computeMetrics(samples),
			weekly: weeklyMetrics(samples, nowMs),
			calibration: eligibility(readLedger(readStateFile("review-calibration.jsonl"))),
		};
	};
	return {
		async fetch(req: Request): Promise<Response> {
			const url = new URL(req.url);
			if (req.method === "GET" && url.pathname === "/healthz") {
				const check = store.quickCheck();
				if (!check.ok || !store.ping()) {
					return jsonResponse({ status: "unhealthy", mode: config.mode }, 503);
				}
				return jsonResponse({
					status: "ok",
					mode: config.mode,
					registered: config.registered,
					...store.counts(),
				});
			}
			if (req.method === "GET" && url.pathname === "/metrics") {
				try {
					return jsonResponse({
						status: "ok",
						mode: config.mode,
						...store.counts(),
						...metricsPayload(),
					});
				} catch {
					return jsonResponse({ status: "error", error: "metrics_unreadable" }, 500);
				}
			}
			if (req.method === "GET" && url.pathname === "/metrics/weekly") {
				try {
					return new Response(`${formatMetrics(metricsPayload().weekly)}\n`, {
						headers: { "content-type": "text/plain; charset=utf-8" },
					});
				} catch {
					return jsonResponse({ status: "error", error: "metrics_unreadable" }, 500);
				}
			}
			if (req.method === "GET" && url.pathname === "/github/manifest/start") {
				const profile = manifestProfileForAppParam(config, url.searchParams.get("app"));
				if (!profile) return jsonResponse({ error: "unknown_app" }, 400);
				return manifestStartResponse(manifestDeps, profile);
			}
			if (req.method === "GET" && url.pathname === "/github/manifest/callback") {
				return manifestCallbackResponse(url, manifestDeps);
			}
			if (req.method === "GET" && url.pathname === "/github/setup") {
				return setupResponse();
			}
			if (req.method === "POST" && url.pathname === "/github/webhook") {
				return handleWebhook(req, {
					config,
					store,
					...(deps.now ? { now: deps.now } : {}),
				});
			}
			return jsonResponse({ error: "not_found" }, 404);
		},
		close(): void {
			store.close();
		},
	};
}

function loadConfigOrExit(): ReviewAppConfig {
	try {
		return loadReviewConfig();
	} catch (error) {
		if (error instanceof ReviewConfigError) {
			process.stderr.write(`${error.message}\n`);
			process.exit(1);
		}
		throw error;
	}
}

if (import.meta.main) {
	if (process.argv.includes("--check-config")) {
		loadConfigOrExit();
		process.stdout.write("config ok\n");
		process.exit(0);
	}
	const config = loadConfigOrExit();
	const store = openReviewStore(config.dbPath);
	const app = createReviewApp({ config, store });
	const server = Bun.serve({
		hostname: config.host,
		port: config.port,
		maxRequestBodySize: config.maxBodyBytes,
		fetch: (req) => app.fetch(req),
	});
	process.stderr.write(
		`ultrathink-review listening on ${config.host}:${config.port} mode=${config.mode} registered=${config.registered}\n`,
	);
	// Ingestion and dispatch run only with credentials in a live mode; unregistered/off boots stay HTTP-only.
	let ingestTimer: ReturnType<typeof setInterval> | undefined;
	let dispatchTimer: ReturnType<typeof setInterval> | undefined;
	let mergeTimer: ReturnType<typeof setInterval> | undefined;
	let workOrderTimer: ReturnType<typeof setInterval> | undefined;
	let kbPackTimer: ReturnType<typeof setInterval> | undefined;
	const broker = config.mode === "off" ? undefined : loadTokenBroker(config);
	if (broker) {
		const github = createGitHubClient();
		const ingestion = createIngestionService({ config, store, broker, github });
		ingestTimer = setInterval(() => {
			void ingestion.runOnce().catch((error: unknown) => {
				process.stderr.write(
					`ultrathink-review ingestion failed: ${error instanceof Error ? error.name : "unknown error"}\n`,
				);
			});
		}, 5000);
		ingestTimer.unref();
		const dispatch = createDispatchService({
			config,
			store,
			broker,
			github,
			publisher: createPublisher({
				broker,
				github,
				advisory: false,
				mode: config.mode,
				...(config.appId !== undefined ? { appId: config.appId } : {}),
			}),
		});
		dispatchTimer = setInterval(() => {
			void dispatch.runOnce().catch((error: unknown) => {
				process.stderr.write(
					`ultrathink-review dispatch failed: ${error instanceof Error ? error.name : "unknown error"}\n`,
				);
			});
		}, 5000);
		dispatchTimer.unref();
		if (config.mode === "merge") {
			const merge = createMergeService({ config, store, broker, github });
			void merge
				.verifyMergeMode()
				.then((selfCheck) => {
					if (!selfCheck.ok) {
						process.stderr.write(
							`ultrathink-review merge mode refused: ${selfCheck.failures.join("; ")}\n`,
						);
						return;
					}
					mergeTimer = setInterval(() => {
						void merge.runOnce().catch((error: unknown) => {
							process.stderr.write(
								`ultrathink-review merge failed: ${error instanceof Error ? error.name : "unknown error"}\n`,
							);
						});
					}, 15000);
					mergeTimer.unref();
				})
				.catch((error: unknown) => {
					process.stderr.write(
						`ultrathink-review merge self-check failed: ${error instanceof Error ? error.name : "unknown error"}\n`,
					);
				});
		}
		if (config.mode === "fix" || config.mode === "merge") {
			// Session Lane emission (DESIGN §7 step 2): the work-order service
			// scans stored deliveries on its own tick and opens orders
			// server-side. It fails open by construction - a tick failure is a
			// log line, never a control-plane fault.
			const workOrders = createWorkOrderService({
				config,
				store,
				broker,
				github,
				log: (message) => {
					process.stderr.write(`${message}\n`);
				},
			});
			workOrderTimer = setInterval(() => {
				void workOrders.runOnce().catch((error: unknown) => {
					process.stderr.write(
						`ultrathink-review work-orders: tick failed: ${error instanceof Error ? error.name : "unknown error"}\n`,
					);
				});
			}, 15000);
			workOrderTimer.unref();
			// KB context packs (Greptile-Parity Phase 3): the pack service
			// scans the same stored deliveries on its own tick and watermark,
			// assembles Substrate packs onto PRs, emits merge index-refresh
			// events, and writes findings back. Fails open like work orders.
			const kbPacks = createKbPackService({
				config,
				store,
				github,
				log: (message) => {
					process.stderr.write(`${message}\n`);
				},
			});
			kbPackTimer = setInterval(() => {
				void kbPacks.runOnce().catch((error: unknown) => {
					process.stderr.write(
						`ultrathink-review kb-packs: tick failed: ${error instanceof Error ? error.name : "unknown error"}\n`,
					);
				});
			}, 15000);
			kbPackTimer.unref();
		}
	}
	let stopping = false;
	const stop = (): void => {
		if (stopping) return;
		stopping = true;
		clearInterval(ingestTimer);
		clearInterval(dispatchTimer);
		clearInterval(mergeTimer);
		clearInterval(workOrderTimer);
		clearInterval(kbPackTimer);
		void server.stop().finally(() => {
			app.close();
			process.exit(0);
		});
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}
