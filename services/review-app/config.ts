// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Environment loader for the review control plane. Own loader on purpose: the MCP service config
 * (`services/ultrathink/config/config.ts`) couples unrelated mandatory secrets into any process that
 * imports it, and the webhook process must boot *unregistered* - manifest, setup and health only -
 * before any GitHub App credential exists.
 *
 * Credential discipline: secret *values* come only from files (env-named paths, or the state-dir
 * files the manifest conversion writes). The webhook secret is read once at startup; the private key
 * is never read in this phase (Phase 169 mints tokens). No error, log line, or health reply carries a
 * secret value - names and paths only.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SERVER_BUDGET_DEFAULTS } from "./repo-config.ts";
import { REVIEW_MODES, type ReviewMode } from "./types.ts";

/** Largest webhook body the ingress accepts; anything beyond is a 413 before any storage. */
const MAX_WEBHOOK_BODY_BYTES = 5 * 1024 * 1024;

/** Loopback port behind the review vhost; the MCP service keeps 8795. */
const DEFAULT_PORT = 8796;
const DEFAULT_PUBLIC_ORIGIN = "https://review.swcstudio.space";
const DEFAULT_STATE_DIR = "/var/lib/ultrathink-review";
const DEFAULT_MANIFEST_PATH = "deploy/github-app-manifest.json";
const DEFAULT_MUSE_BOT_MANIFEST_PATH = "deploy/muse-bot-manifest.json";
const DEFAULT_APP_OWNER = "swcstudiospace";

/** File names the manifest conversion writes into the state dir; a restart loads them from here. */
export const APP_CREDENTIALS_FILE = "github-app.json";
export const APP_PRIVATE_KEY_FILE = "github-app.pem";
export const APP_WEBHOOK_SECRET_FILE = "github-app-webhook-secret";

/** File names the Muse Bot manifest conversion writes into the same state dir (never loaded by this service). */
export const MUSE_BOT_APP_CREDENTIALS_FILE = "muse-bot-app.json";
export const MUSE_BOT_APP_PRIVATE_KEY_FILE = "muse-bot-app.pem";
export const MUSE_BOT_APP_WEBHOOK_SECRET_FILE = "muse-bot-app-webhook-secret";

/** State-dir file holding the Substrate bearer token for work-order emission, when enrolled. */
export const SUBSTRATE_TOKEN_FILE = "substrate-token";

/** The Substrate MCP endpoint on this host; the queue lives behind POST /mcp (JSON-RPC). */
const DEFAULT_SUBSTRATE_URL = "http://127.0.0.1:7410/mcp";

export class ReviewConfigError extends Error {
	constructor(message: string) {
		super(`ultrathink-review: ${message}`);
		this.name = "ReviewConfigError";
	}
}

export interface ReviewAppConfig {
	mode: ReviewMode;
	/** Loopback only; the public surface is the nginx vhost in front of it. */
	host: "127.0.0.1";
	port: number;
	publicOrigin: string;
	stateDir: string;
	dbPath: string;
	manifestPath: string;
	/** The second manifest profile: the Muse Bot app, registered through the same flow. */
	museBotManifestPath: string;
	/** Unix socket the review worker serves bundles on (Phase 170 protocol). */
	workerSocketPath: string;
	appOwner: string;
	appOwnerKind: "org" | "user";
	appId?: number;
	clientId?: string;
	appSlug?: string;
	privateKeyPath?: string;
	webhookSecretPath?: string;
	/** The webhook secret value, loaded from its file. Never logged, never serialized into a reply. */
	webhookSecret?: string;
	/** True when App id, webhook secret and a private key file are all present. */
	registered: boolean;
	maxBodyBytes: number;
	/**
	 * Which BYO credential lane the installer selected (ADR-0020): the user's own auth directory
	 * or the user's own API key. Never the owner's login. Ambiguous or absent material boots
	 * unregistered/neutral-skip with a named reason, never a crash and never a silent pass.
	 */
	byo: ByoCredential;
	/**
	 * Session Lane emission (DESIGN §7 step 2): the Substrate queue endpoint the work-order
	 * service opens orders on. The token is read once from its file, like the webhook secret;
	 * absent means the queue path is dark and emission uses the labelled-issue fallback only.
	 * The value is never logged or serialized.
	 */
	substrate: { url: string; token?: string };
	/**
	 * The Muse Bot App identity (its manifest conversion's state-dir files), loaded when
	 * present so the work-order service can mint fallback-issue tokens in the Bot's name.
	 * Absent: the fallback transport is unavailable. The service never loads these files for
	 * any other purpose.
	 */
	museBot?: { appId: number; clientId?: string; privateKeyPath: string };
	/** Server budget ceilings; a repo config may only tighten below these, never loosen above. */
	maxRounds: number;
	maxInvocationsPerPr: number;
	maxInvocationsPerDay: number;
}

/**
 * Which BYO lane supplies the Muse auth material for this instance. `auth_dir` materializes the
 * installing user's own `muse login` directory for the `muse exec` call; `api_key` uses the
 * installing user's own key. `unregistered` means the lane concludes neutral-skip.
 */
type ByoLane = "auth_dir" | "api_key" | "unregistered";

interface ByoCredential {
	lane: ByoLane;
	/** The installing user's own auth directory. Set only for the `auth_dir` lane; never logged. */
	authDir?: string;
	/** The installing user's own API key. Set only for the `api_key` lane; never logged. */
	apiKey?: string;
	/**
	 * Stable machine-readable reason for the lane decision, always set so a neutral-skip is
	 * never silent (e.g. `no-byo-material`, `both-byo-lanes-set`). Names variables only,
	 * never secret values.
	 */
	reason: string;
}

type Env = Record<string, string | undefined>;

function trimmed(env: Env, name: string): string | undefined {
	const value = env[name]?.trim();
	return value ? value : undefined;
}

function parseMode(raw: string | undefined): ReviewMode {
	if (raw === undefined) return "off";
	const mode = raw.toLowerCase();
	if ((REVIEW_MODES as readonly string[]).includes(mode)) return mode as ReviewMode;
	throw new ReviewConfigError(`ULTRATHINK_REVIEW_MODE must be one of ${REVIEW_MODES.join("|")}`);
}

function parsePort(raw: string | undefined): number {
	if (raw === undefined) return DEFAULT_PORT;
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 1024 || port > 65535) {
		throw new ReviewConfigError("ULTRATHINK_REVIEW_PORT must be an integer from 1024 to 65535");
	}
	return port;
}

function parsePublicOrigin(raw: string | undefined): string {
	if (raw === undefined) return DEFAULT_PUBLIC_ORIGIN;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ReviewConfigError("ULTRATHINK_REVIEW_PUBLIC_ORIGIN must be a bare http(s) origin");
	}
	const loopback =
		url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
		throw new ReviewConfigError(
			"ULTRATHINK_REVIEW_PUBLIC_ORIGIN must be https, or http on loopback",
		);
	}
	if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
		throw new ReviewConfigError(
			"ULTRATHINK_REVIEW_PUBLIC_ORIGIN must be scheme, host and port only",
		);
	}
	return url.origin;
}

function parseSubstrateUrl(raw: string | undefined): string {
	if (raw === undefined) return DEFAULT_SUBSTRATE_URL;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ReviewConfigError("ULTRATHINK_REVIEW_SUBSTRATE_URL must be a valid http(s) URL");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ReviewConfigError("ULTRATHINK_REVIEW_SUBSTRATE_URL must be a valid http(s) URL");
	}
	return url.toString();
}

function parseAppId(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	if (!/^\d+$/.test(raw)) throw new ReviewConfigError("GITHUB_APP_ID must be a decimal integer");
	return Number(raw);
}

/**
 * Parses one server budget key. Absent means the server default; anything else must be a
 * positive decimal integer. Throws naming the variable (never its value), matching the
 * fail-fast discipline of the other numeric env keys.
 */
function parseBudget(raw: string | undefined, name: string, fallback: number): number {
	if (raw === undefined) return fallback;
	if (!/^\d+$/.test(raw)) throw new ReviewConfigError(`${name} must be a positive integer`);
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new ReviewConfigError(`${name} must be a positive integer`);
	}
	return value;
}

/**
 * Selects the BYO credential lane (ADR-0020): exactly one of `ULTRATHINK_MUSE_AUTH_DIR`
 * (the installing user's own `muse login` directory) or `ULTRATHINK_MUSE_API_KEY` (the
 * installing user's own key). Both set is ambiguous and fails closed to neutral-skip with a
 * named reason; neither set, or a named auth dir that is not a usable directory, boots
 * unregistered/neutral-skip. Never throws for BYO states and never carries a secret value
 * into an error or log line - reasons name variables only.
 */
function loadByoCredential(env: Env): ByoCredential {
	const authDir = trimmed(env, "ULTRATHINK_MUSE_AUTH_DIR");
	const apiKey = trimmed(env, "ULTRATHINK_MUSE_API_KEY");
	if (authDir !== undefined && apiKey !== undefined) {
		return {
			lane: "unregistered",
			reason:
				"both-byo-lanes-set: ULTRATHINK_MUSE_AUTH_DIR and ULTRATHINK_MUSE_API_KEY are both set; refusing to choose between them - neutral-skip",
		};
	}
	if (authDir !== undefined) {
		let usable = false;
		try {
			usable = statSync(authDir).isDirectory();
		} catch {
			usable = false;
		}
		if (!usable) {
			return {
				lane: "unregistered",
				reason:
					"auth-dir-unavailable: ULTRATHINK_MUSE_AUTH_DIR names no usable directory - neutral-skip",
			};
		}
		return { lane: "auth_dir", authDir, reason: "auth-dir-lane: ULTRATHINK_MUSE_AUTH_DIR" };
	}
	if (apiKey !== undefined) {
		return { lane: "api_key", apiKey, reason: "api-key-lane: ULTRATHINK_MUSE_API_KEY" };
	}
	return {
		lane: "unregistered",
		reason:
			"no-byo-material: neither ULTRATHINK_MUSE_AUTH_DIR nor ULTRATHINK_MUSE_API_KEY is set - neutral-skip",
	};
}

interface StoredAppIdentity {
	id?: number;
	clientId?: string;
	slug?: string;
}

/** The identity half of a manifest conversion, as written to its credentials file. Unreadable means absent. */
function readStoredIdentity(
	stateDir: string,
	fileName: string = APP_CREDENTIALS_FILE,
): StoredAppIdentity {
	const path = join(stateDir, fileName);
	if (!existsSync(path)) return {};
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		return {
			...(typeof value.id === "number" && Number.isInteger(value.id) && value.id > 0
				? { id: value.id }
				: {}),
			...(typeof value.clientId === "string" && value.clientId.trim()
				? { clientId: value.clientId.trim() }
				: {}),
			...(typeof value.slug === "string" && value.slug.trim() ? { slug: value.slug.trim() } : {}),
		};
	} catch {
		throw new ReviewConfigError(`${fileName} in the state dir is not valid JSON`);
	}
}

/** An env-named path wins; else the state-dir file counts when it exists. */
function resolveCredentialPath(
	envPath: string | undefined,
	envName: string,
	stateDir: string,
	fileName: string,
): string | undefined {
	if (envPath !== undefined) {
		if (!existsSync(envPath))
			throw new ReviewConfigError(`${envName} points to a missing file: ${envPath}`);
		return envPath;
	}
	const fallback = join(stateDir, fileName);
	return existsSync(fallback) ? fallback : undefined;
}

/**
 * Loads the review config from `env`. Throws `ReviewConfigError` naming the variable (never a value)
 * on the first problem. Missing GitHub App credentials are not an error: the service boots
 * unregistered and only the manifest, setup and health routes answer.
 */
export function loadReviewConfig(env: Env = process.env): ReviewAppConfig {
	const mode = parseMode(trimmed(env, "ULTRATHINK_REVIEW_MODE"));
	const port = parsePort(trimmed(env, "ULTRATHINK_REVIEW_PORT"));
	const publicOrigin = parsePublicOrigin(trimmed(env, "ULTRATHINK_REVIEW_PUBLIC_ORIGIN"));
	const stateDir = trimmed(env, "ULTRATHINK_REVIEW_STATE_DIR") ?? DEFAULT_STATE_DIR;
	const dbPath = trimmed(env, "ULTRATHINK_REVIEW_DB_PATH") ?? join(stateDir, "review.sqlite");
	const manifestPath = trimmed(env, "ULTRATHINK_REVIEW_MANIFEST_PATH") ?? DEFAULT_MANIFEST_PATH;
	const museBotManifestPath =
		trimmed(env, "ULTRATHINK_REVIEW_MUSE_BOT_MANIFEST_PATH") ?? DEFAULT_MUSE_BOT_MANIFEST_PATH;
	const appOwner = trimmed(env, "GITHUB_APP_OWNER") ?? DEFAULT_APP_OWNER;
	const ownerKindRaw = trimmed(env, "GITHUB_APP_OWNER_KIND")?.toLowerCase();
	if (ownerKindRaw !== undefined && ownerKindRaw !== "org" && ownerKindRaw !== "user") {
		throw new ReviewConfigError("GITHUB_APP_OWNER_KIND must be one of org|user");
	}
	const stored = readStoredIdentity(stateDir);
	const appId = parseAppId(trimmed(env, "GITHUB_APP_ID")) ?? stored.id;
	const clientId = trimmed(env, "GITHUB_APP_CLIENT_ID") ?? stored.clientId;
	const appSlug = trimmed(env, "GITHUB_APP_SLUG") ?? stored.slug;
	const privateKeyPath = resolveCredentialPath(
		trimmed(env, "GITHUB_APP_PRIVATE_KEY_PATH"),
		"GITHUB_APP_PRIVATE_KEY_PATH",
		stateDir,
		APP_PRIVATE_KEY_FILE,
	);
	const webhookSecretPath = resolveCredentialPath(
		trimmed(env, "GITHUB_APP_WEBHOOK_SECRET_PATH"),
		"GITHUB_APP_WEBHOOK_SECRET_PATH",
		stateDir,
		APP_WEBHOOK_SECRET_FILE,
	);
	const webhookSecret =
		webhookSecretPath !== undefined ? readFileSync(webhookSecretPath, "utf8").trim() : undefined;
	const substrateUrl = parseSubstrateUrl(trimmed(env, "ULTRATHINK_REVIEW_SUBSTRATE_URL"));
	const substrateTokenPath = resolveCredentialPath(
		trimmed(env, "ULTRATHINK_REVIEW_SUBSTRATE_TOKEN_FILE"),
		"ULTRATHINK_REVIEW_SUBSTRATE_TOKEN_FILE",
		stateDir,
		SUBSTRATE_TOKEN_FILE,
	);
	// The substrate env carries comma-separated rotation pairs; either element authenticates,
	// so the first is the one presented (the connector's discipline, mirrored).
	const substrateTokenRaw =
		substrateTokenPath !== undefined ? readFileSync(substrateTokenPath, "utf8").trim() : undefined;
	const substrateToken = substrateTokenRaw
		? substrateTokenRaw.split(",")[0]?.trim() || undefined
		: undefined;
	// The Bot profile is optional equipment (the work-order fallback): a
	// malformed Bot credentials file degrades to "no fallback", never a
	// boot failure for the whole review service.
	let botStored: StoredAppIdentity;
	try {
		botStored = readStoredIdentity(stateDir, MUSE_BOT_APP_CREDENTIALS_FILE);
	} catch {
		botStored = {};
	}
	const botPrivateKeyPath = join(stateDir, MUSE_BOT_APP_PRIVATE_KEY_FILE);
	const museBot =
		botStored.id !== undefined && existsSync(botPrivateKeyPath)
			? {
					appId: botStored.id,
					...(botStored.clientId !== undefined ? { clientId: botStored.clientId } : {}),
					privateKeyPath: botPrivateKeyPath,
				}
			: undefined;
	if (webhookSecretPath !== undefined && !webhookSecret) {
		throw new ReviewConfigError("the webhook secret file is empty");
	}
	return {
		mode,
		host: "127.0.0.1",
		port,
		publicOrigin,
		stateDir,
		dbPath,
		manifestPath,
		museBotManifestPath,
		workerSocketPath:
			trimmed(env, "ULTRATHINK_REVIEW_WORKER_SOCKET") ?? "/run/ultrathink-review/worker.sock",
		appOwner,
		appOwnerKind: ownerKindRaw === "user" ? "user" : "org",
		...(appId !== undefined ? { appId } : {}),
		...(clientId !== undefined ? { clientId } : {}),
		...(appSlug !== undefined ? { appSlug } : {}),
		...(privateKeyPath !== undefined ? { privateKeyPath } : {}),
		...(webhookSecretPath !== undefined ? { webhookSecretPath } : {}),
		...(webhookSecret !== undefined ? { webhookSecret } : {}),
		registered: appId !== undefined && webhookSecret !== undefined && privateKeyPath !== undefined,
		substrate: {
			url: substrateUrl,
			...(substrateToken !== undefined ? { token: substrateToken } : {}),
		},
		...(museBot !== undefined ? { museBot } : {}),
		maxBodyBytes: MAX_WEBHOOK_BODY_BYTES,
		byo: loadByoCredential(env),
		maxRounds: parseBudget(
			trimmed(env, "ULTRATHINK_REVIEW_MAX_ROUNDS"),
			"ULTRATHINK_REVIEW_MAX_ROUNDS",
			SERVER_BUDGET_DEFAULTS.maxRounds,
		),
		maxInvocationsPerPr: parseBudget(
			trimmed(env, "ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR"),
			"ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR",
			SERVER_BUDGET_DEFAULTS.maxInvocationsPerPr,
		),
		maxInvocationsPerDay: parseBudget(
			trimmed(env, "ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_DAY"),
			"ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_DAY",
			SERVER_BUDGET_DEFAULTS.maxInvocationsPerDay,
		),
	};
}
