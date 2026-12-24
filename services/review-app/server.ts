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
import { scheduleTick, type Schedule } from "./scheduler.ts";
import { openReviewStore, type ReviewStore } from "./store.ts";
import { createWorkOrderService } from "./work-orders.ts";
import { handleWebhook } from "./webhook.ts";

/** How long shutdown waits for in-flight ticks; below the unit's `TimeoutStopSec`. */
const DRAIN_TIMEOUT_MS = 20_000;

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
	// Every tick is non-overlapping and drained on shutdown. A job still running when the drain
	// times out keeps its lease, and the same stage reclaims it once that lease expires.
	const schedules: Schedule[] = [];
	let stopping = false;
	const every = (
		intervalMs: number,
		failure: string,
		tick: (signal: AbortSignal) => Promise<unknown>,
	): void => {
		if (stopping) return;
		schedules.push(
			scheduleTick(tick, intervalMs, (error) => {
				process.stderr.write(
					`ultrathink-review ${failure}: ${error instanceof Error ? error.name : "unknown error"}\n`,
				);
			}),
		);
	};
	const broker = config.mode === "off" ? undefined : loadTokenBroker(config);
	if (broker) {
		const github = createGitHubClient();
		const ingestion = createIngestionService({ config, store, broker, github });
		every(5000, "ingestion failed", (signal) => ingestion.runOnce(undefined, signal));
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
		every(5000, "dispatch failed", (signal) => dispatch.runOnce(undefined, signal));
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
					every(15000, "merge failed", (signal) =>
						signal.aborted ? undefined : merge.runOnce(),
					);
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
			every(15000, "work-orders: tick failed", (signal) =>
				signal.aborted ? undefined : workOrders.runOnce(),
			);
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
			every(15000, "kb-packs: tick failed", (signal) =>
				signal.aborted ? undefined : kbPacks.runOnce(),
			);
		}
	}
	const stop = (): void => {
		if (stopping) return;
		stopping = true;
		const drained = Promise.all(schedules.map((schedule) => schedule.stop())).then(() => true);
		const closed = server.stop().then(() => true);
		const all = Promise.all([drained, closed]).then(() => true);
		void (async () => {
			const finished = await Promise.race([
				all,
				Bun.sleep(DRAIN_TIMEOUT_MS).then(() => false),
			]);
			if (!finished) {
				process.stderr.write(
					"ultrathink-review drain timed out; awaiting signal-aborted in-flight ticks before exit\n",
				);
				await all;
			}
			app.close();
			process.exit(0);
		})();
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}
