// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Readiness of the Plane integration: kill switch, workspace, URL policy and key lookup resolved in one place, so the
 * MCP server, the CLI and the tracker cannot disagree about whether Plane is configured. Synchronous, no network.
 */
import { readStore, storePath as defaultStorePath } from "../mcp/store.ts";
import { checkServiceUrl } from "../net/safe-url.ts";
import type { abortableSleep } from "../resilience/sleep.ts";
import { createPlaneClient } from "./client.ts";
import { createRateLimiter, planeStateDir, rateWindowFile } from "./limiter.ts";
import { createPlaneService, type PlaneService } from "./service.ts";
import { PLANE_CLOUD_API, PLANE_CLOUD_APP, PLANE_KEY_ENV, PLANE_KILL_ENV } from "./types.ts";
import type { PlaneConfig } from "./types.ts";

type PlaneKeySource = "store" | typeof PLANE_KEY_ENV;
type Env = Record<string, string | undefined>;

export type PlaneResolution =
	| { ok: true; service: PlaneService; keySource: PlaneKeySource }
	| {
			ok: false;
			reason: "killed" | "no-workspace" | "bad-url" | "no-key";
			/** What to do about it, in one line without any secret. */
			detail: string;
	  };

export interface PlaneDeps {
	storePath?: string;
	/** Directory of the shared rate window and create locks (default: `planeStateDir(env)`). */
	stateDir?: string;
	fetch?: typeof fetch;
	sleep?: typeof abortableSleep;
	random?: () => number;
	now?: () => number;
	log?: (message: string) => void;
}

/** True when this process may write to Plane: a workspace is set and the kill switch is not. Reads no credential. */
export function planeConfigured(config: PlaneConfig, env: Env = process.env): boolean {
	return config.workspace.trim() !== "" && env[PLANE_KILL_ENV]?.trim() !== "0";
}

/** The stored `plane` key wins; else a non-empty PLANE_API_KEY. An unreadable store reads as empty. Never throws. */
export function resolvePlaneKey(
	storePath: string | undefined,
	env: Env,
): { key: string; source: PlaneKeySource } | undefined {
	const credential = readStore(storePath ?? defaultStorePath(env)).providers.plane;
	const stored = credential?.kind === "api_key" ? credential.apiKey.trim() : "";
	if (stored) return { key: stored, source: "store" };
	const fromEnv = env[PLANE_KEY_ENV]?.trim();
	return fromEnv ? { key: fromEnv, source: PLANE_KEY_ENV } : undefined;
}

/** Where links point: the configured app origin, Plane Cloud's app for the cloud API, else the API's own origin. */
function appOrigin(config: PlaneConfig, baseUrl: string): string {
	const configured = checkServiceUrl(config.appUrl);
	if (configured.ok) return configured.url;
	return baseUrl === PLANE_CLOUD_API ? PLANE_CLOUD_APP : new URL(baseUrl).origin;
}

export function resolvePlane(
	config: PlaneConfig,
	env: Env = process.env,
	deps: PlaneDeps = {},
): PlaneResolution {
	if (env[PLANE_KILL_ENV]?.trim() === "0")
		return { ok: false, reason: "killed", detail: `Plane is off (${PLANE_KILL_ENV}=0)` };
	const workspace = config.workspace.trim();
	if (workspace === "")
		return {
			ok: false,
			reason: "no-workspace",
			detail: "set plane.workspace to your Plane workspace slug in your user config.json",
		};
	const url = checkServiceUrl(config.baseUrl);
	if (!url.ok) return { ok: false, reason: "bad-url", detail: `plane.baseUrl: ${url.reason}` };
	const key = resolvePlaneKey(deps.storePath, env);
	if (!key)
		return {
			ok: false,
			reason: "no-key",
			detail: `no Plane API key: run bin/ultrathink-mcp auth set-key plane --stdin, or set ${PLANE_KEY_ENV}`,
		};
	const stateDir = deps.stateDir ?? planeStateDir(env);
	const limiter = createRateLimiter({
		path: rateWindowFile(stateDir, url.url, key.key),
		perMinute: config.requestsPerMinute,
		now: deps.now,
		sleep: deps.sleep,
	});
	const client = createPlaneClient({
		baseUrl: url.url,
		workspace,
		apiKey: key.key,
		timeoutMs: config.timeoutMs,
		limiter,
		fetch: deps.fetch,
		sleep: deps.sleep,
		random: deps.random,
		now: deps.now,
		log: deps.log,
	});
	const service = createPlaneService({
		client,
		workspace,
		appUrl: appOrigin(config, url.url),
		projects: config.projects,
		inboxProject: config.inboxProject,
		lockDir: stateDir,
	});
	return { ok: true, service, keySource: key.source };
}
