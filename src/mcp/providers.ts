// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Credential providers. MCP providers are remote MCP servers (relay, check, OAuth login); key providers only hold an
 * API key in the same store for a non-MCP client (OpenRouter's Decisions API, the Hindsight, RAGFlow and Plane HTTP APIs)
 * and are never served or connected.
 */
export type McpProviderId = "notion" | "linear" | "greptile";
type KeyProviderId = "openrouter" | "hindsight" | "ragflow" | "coderabbit" | "plane";
export type ProviderId = McpProviderId | KeyProviderId;

export interface McpProvider {
	kind: "mcp";
	id: McpProviderId;
	label: string;
	url: string;
	resource: string;
	protectedResourceMetadata: string;
	apiKey: boolean;
	oauth: boolean;
	scopes: string[];
}

interface KeyProvider {
	kind: "key";
	id: KeyProviderId;
	label: string;
	apiKey: true;
	oauth: false;
	/** Environment variable that supplies the key when none is stored. */
	envVar: string;
}

export type Provider = McpProvider | KeyProvider;

export const MCP_PROVIDERS: Record<McpProviderId, McpProvider> = {
	notion: {
		kind: "mcp",
		id: "notion",
		label: "Notion",
		url: "https://mcp.notion.com/mcp",
		resource: "https://mcp.notion.com/mcp",
		protectedResourceMetadata: "https://mcp.notion.com/.well-known/oauth-protected-resource/mcp",
		apiKey: false,
		oauth: true,
		scopes: ["default"],
	},
	linear: {
		kind: "mcp",
		id: "linear",
		label: "Linear",
		url: "https://mcp.linear.app/mcp",
		resource: "https://mcp.linear.app/mcp",
		protectedResourceMetadata: "https://mcp.linear.app/.well-known/oauth-protected-resource/mcp",
		apiKey: true,
		oauth: true,
		scopes: ["read", "write"],
	},
	greptile: {
		kind: "mcp",
		id: "greptile",
		label: "Greptile",
		url: "https://api.greptile.com/mcp",
		resource: "https://api.greptile.com/mcp",
		protectedResourceMetadata: "https://api.greptile.com/.well-known/oauth-protected-resource",
		apiKey: true,
		oauth: true,
		scopes: ["read", "write"],
	},
};

const KEY_PROVIDERS: Record<KeyProviderId, KeyProvider> = {
	openrouter: {
		kind: "key",
		id: "openrouter",
		label: "OpenRouter",
		apiKey: true,
		oauth: false,
		envVar: "ULTRATHINK_OPENROUTER_KEY",
	},
	hindsight: {
		kind: "key",
		id: "hindsight",
		label: "Hindsight",
		apiKey: true,
		oauth: false,
		envVar: "HINDSIGHT_API_KEY",
	},
	ragflow: {
		kind: "key",
		id: "ragflow",
		label: "RAGFlow",
		apiKey: true,
		oauth: false,
		envVar: "RAGFLOW_API_KEY",
	},
	coderabbit: {
		kind: "key",
		id: "coderabbit",
		label: "CodeRabbit",
		apiKey: true,
		oauth: false,
		envVar: "CODERABBIT_API_KEY",
	},
	plane: {
		kind: "key",
		id: "plane",
		label: "Plane",
		apiKey: true,
		oauth: false,
		envVar: "PLANE_API_KEY",
	},
};

/** Every provider in table order: the MCP servers first, then the API-key-only providers. */
export const PROVIDERS: Record<ProviderId, Provider> = { ...MCP_PROVIDERS, ...KEY_PROVIDERS };

export const MCP_PROVIDER_IDS: readonly McpProviderId[] = ["notion", "linear", "greptile"];

export function isProviderId(value: string): value is ProviderId {
	return Object.hasOwn(PROVIDERS, value);
}

export function isMcpProviderId(value: string): value is McpProviderId {
	return Object.hasOwn(MCP_PROVIDERS, value);
}

/** Refusal for a key provider asked to act as an MCP server. */
export function notMcpServer(id: string): string {
	return `${id} is an API-key provider, not an MCP server`;
}

export const USER_AGENT = "ultrathink-mcp/0.2.0";

/** Where the `ultrathink-init` MCP surface points: the local relay or a remote URL. */
export type McpEndpoint = { kind: "local" } | { kind: "url"; url: string };

/** Why an MCP URL was refused; surfaced verbatim so the CLI can name the reason. */
type McpUrlReason = "empty" | "invalid-url" | "unsupported-protocol";

export type McpUrlResult = { ok: true; url: string } | { ok: false; reason: McpUrlReason };

/**
 * Validates an MCP server URL (`http(s)://…`). Pure: no I/O, no credentials. Any HTTP response
 * counts as reachable later; only the shape is judged here. The raw value is never echoed back.
 */
export function validateMcpUrl(raw: string): McpUrlResult {
	const url = raw.trim();
	if (!url) return { ok: false, reason: "empty" };
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return { ok: false, reason: "invalid-url" };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, reason: "unsupported-protocol" };
	}
	return { ok: true, url: url.replace(/\/+$/, "") || url };
}

/** Why an endpoint selection was refused. */
type McpEndpointReason = McpUrlReason | "unknown-selection";

export type McpEndpointResult =
	| { ok: true; endpoint: McpEndpoint }
	| { ok: false; reason: McpEndpointReason };

/**
 * Parses an MCP endpoint selection: `local` (any case) for the local relay, else an `http(s)` URL.
 * Pure: no I/O. Empty and anything else are refused with a named reason.
 */
export function parseMcpEndpoint(raw: string): McpEndpointResult {
	const selection = raw.trim();
	if (!selection) return { ok: false, reason: "empty" };
	if (selection.toLowerCase() === "local") return { ok: true, endpoint: { kind: "local" } };
	const validated = validateMcpUrl(selection);
	if (!validated.ok) {
		return validated.reason === "empty"
			? { ok: false, reason: "unknown-selection" }
			: { ok: false, reason: validated.reason };
	}
	return { ok: true, endpoint: { kind: "url", url: validated.url } };
}

/** Why a reachability wait gave up; `http-error` is never used: any HTTP answer counts as reachable. */
type EndpointReachabilityReason = "timeout" | "unreachable";

export type EndpointReachability =
	| { ok: true; attempts: number }
	| { ok: false; reason: EndpointReachabilityReason; attempts: number };

/** Seams for {@link waitForMcpEndpoint}; the default fetch is the global one. */
export interface EndpointWaitDeps {
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	/** Total attempts, bounded; defaults to 5. */
	attempts?: number;
	/** Delay between attempts; defaults to 1000 ms. */
	delayMs?: number;
	/** Per-attempt timeout; defaults to 5000 ms. */
	timeoutMs?: number;
}

function isTimeoutFailure(error: unknown): boolean {
	if (error instanceof DOMException)
		return error.name === "TimeoutError" || error.name === "AbortError";
	return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/**
 * Waits for an MCP URL to answer, with bounded retries. Any HTTP response (even an error status)
 * proves reachability; only transport failures and per-attempt timeouts retry. Gives up with a named
 * reason (`timeout` when every attempt timed out, else `unreachable`) after `attempts` tries.
 */
export async function waitForMcpEndpoint(
	url: string,
	deps: EndpointWaitDeps = {},
): Promise<EndpointReachability> {
	const attempts = Math.max(1, Math.floor(deps.attempts ?? 5));
	const delayMs = Math.max(0, deps.delayMs ?? 1000);
	const timeoutMs = Math.max(1, deps.timeoutMs ?? 5000);
	const runFetch = deps.fetch ?? fetch;
	const sleep =
		deps.sleep ??
		((ms: number) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, ms);
			return promise;
		});
	let timedOut = false;
	let failed = 0;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			await runFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
			return { ok: true, attempts: attempt };
		} catch (error) {
			failed += 1;
			if (isTimeoutFailure(error)) timedOut = true;
		}
		if (attempt < attempts && delayMs > 0) await sleep(delayMs);
	}
	return {
		ok: false,
		reason: timedOut && failed === attempts ? "timeout" : "unreachable",
		attempts,
	};
}

/** Reviewer choices `ultrathink-init` offers; `skip` persists as `none` (no review runs). */
export type InitReviewer = "greptile" | "coderabbit" | "muse" | "skip";

/** Why a reviewer choice was refused. */
type InitReviewerReason = "empty" | "unknown-reviewer";

export type InitReviewerResult =
	| { ok: true; reviewer: InitReviewer }
	| { ok: false; reason: InitReviewerReason };

const INIT_REVIEWERS: readonly InitReviewer[] = ["greptile", "coderabbit", "muse", "skip"];

/**
 * Validates an init reviewer choice (case-insensitive). Pure: no I/O.
 */
export function validateInitReviewer(raw: string): InitReviewerResult {
	const choice = raw.trim().toLowerCase();
	if (!choice) return { ok: false, reason: "empty" };
	if ((INIT_REVIEWERS as readonly string[]).includes(choice)) {
		return { ok: true, reviewer: choice as InitReviewer };
	}
	return { ok: false, reason: "unknown-reviewer" };
}

/** Maps an init reviewer choice to the `ship.reviewer` value persisted for it. */
export function shipReviewerForInit(
	reviewer: InitReviewer,
): "greptile" | "coderabbit" | "muse" | "none" {
	return reviewer === "skip" ? "none" : reviewer;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFile(path: string): Record<string, unknown> | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	return isObjectRecord(parsed) ? parsed : undefined;
}

function writeJsonFile(path: string, config: Record<string, unknown>): void {
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
	else writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Persists the MCP endpoint as `mcp.endpoint` (`{kind}` or `{kind: "url", url}`) in the JSON config
 * at `path`, keeping every other key. Idempotent on the semantic shape: the url is stored in its
 * canonical form (see {@link validateMcpUrl}), so a re-run with a spelling variant such as a
 * trailing slash reports `unchanged` and leaves the file untouched. Writes only kind and url:
 * credentials never pass through here.
 */
export function writeMcpEndpointFile(
	path: string,
	endpoint: McpEndpoint,
): { path: string; unchanged: boolean } {
	const config = readJsonFile(path);
	if (config === undefined) throw new Error(`cannot update ${path} (reason: invalid-json)`);
	const validated = endpoint.kind === "url" ? validateMcpUrl(endpoint.url) : undefined;
	const canonical: McpEndpoint =
		validated !== undefined && validated.ok ? { kind: "url", url: validated.url } : endpoint;
	const mcp = config.mcp;
	const record: Record<string, unknown> = isObjectRecord(mcp) ? { ...mcp } : {};
	const stored = record.endpoint;
	const same =
		isObjectRecord(stored) &&
		stored.kind === canonical.kind &&
		(canonical.kind === "local" || stored.url === canonical.url);
	if (same) return { path, unchanged: true };
	record.endpoint =
		canonical.kind === "local" ? { kind: "local" } : { kind: "url", url: canonical.url };
	writeJsonFile(path, { ...config, mcp: record });
	return { path, unchanged: false };
}

/**
 * Lenient read of `mcp.endpoint` from the JSON config at `path`. Undefined when the file is missing,
 * unparsable, or holds no valid endpoint. Never throws; never touches the credential store.
 */
export function readMcpEndpointFile(path: string): McpEndpoint | undefined {
	const config = readJsonFile(path);
	if (config === undefined) return undefined;
	const mcp = config.mcp;
	if (!isObjectRecord(mcp) || !isObjectRecord(mcp.endpoint)) return undefined;
	if (mcp.endpoint.kind === "local") return { kind: "local" };
	if (mcp.endpoint.kind === "url" && typeof mcp.endpoint.url === "string") {
		const validated = validateMcpUrl(mcp.endpoint.url);
		if (validated.ok) return { kind: "url", url: validated.url };
	}
	return undefined;
}

/**
 * Persists the init reviewer choice as `ship.reviewer` (`skip` maps to `none`) in the JSON config at
 * `path`, keeping every other key. Idempotent: an identical stored reviewer is not rewritten.
 */
export function writeInitReviewerFile(
	path: string,
	reviewer: InitReviewer,
): { path: string; unchanged: boolean } {
	const config = readJsonFile(path);
	if (config === undefined) throw new Error(`cannot update ${path} (reason: invalid-json)`);
	const ship = config.ship;
	const record: Record<string, unknown> = isObjectRecord(ship) ? { ...ship } : {};
	const persisted = shipReviewerForInit(reviewer);
	if (record.reviewer === persisted) return { path, unchanged: true };
	record.reviewer = persisted;
	writeJsonFile(path, { ...config, ship: record });
	return { path, unchanged: false };
}

/**
 * Lenient read of `ship.reviewer` from the JSON config at `path`. Never throws.
 */
export function readInitReviewerFile(path: string): string | undefined {
	const config = readJsonFile(path);
	if (config === undefined) return undefined;
	const ship = config.ship;
	if (!isObjectRecord(ship) || typeof ship.reviewer !== "string" || !ship.reviewer.trim()) {
		return undefined;
	}
	return ship.reviewer.trim();
}
