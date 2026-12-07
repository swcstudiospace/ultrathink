// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * GitHub App installation tokens (ADR-0020 decoupled auth, GitHub side).
 * The App's identity is only ever used to act as the App: minting a short-lived
 * installation token for API calls such as workflow dispatches. It is never
 * mixed with a user's Muse subscription OAuth (see oauth-store.ts). The
 * private key comes from the host environment (a PEM string or a file path);
 * key and token values are never logged, and errors carry a status and a
 * redacted one-line summary only.
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { redactSecrets } from "../redact.ts";

/** Env names the App host reads its identity from. Values never enter the repo. */
const APP_ID_ENV = "GITHUB_APP_ID";
const APP_PRIVATE_KEY_ENV = "GITHUB_APP_PRIVATE_KEY";
const APP_PRIVATE_KEY_PATH_ENV = "GITHUB_APP_PRIVATE_KEY_PATH";
const APP_INSTALLATION_ID_ENV = "GITHUB_APP_INSTALLATION_ID";

export interface AppConfig {
	appId: string;
	privateKeyPem: string;
	installationId: string;
}

/**
 * Resolves the App identity from the environment. Returns undefined when any
 * piece is missing: callers fail closed rather than acting unauthenticated.
 */
export function resolveAppConfig(
	env: Record<string, string | undefined>,
	readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): AppConfig | undefined {
	const appId = env[APP_ID_ENV]?.trim();
	const installationId = env[APP_INSTALLATION_ID_ENV]?.trim();
	let privateKeyPem = env[APP_PRIVATE_KEY_ENV];
	if (!privateKeyPem && env[APP_PRIVATE_KEY_PATH_ENV]) {
		try {
			privateKeyPem = readFile(env[APP_PRIVATE_KEY_PATH_ENV]);
		} catch {
			return undefined;
		}
	}
	if (!appId || !installationId || !privateKeyPem?.includes("PRIVATE KEY")) return undefined;
	return { appId, privateKeyPem, installationId };
}

function base64url(text: string): string {
	return Buffer.from(text, "utf8").toString("base64url");
}

/**
 * The App JWT GitHub expects (RS256, iss = App id, at most 10 minutes). Signed
 * locally with the App private key; the key never leaves the process.
 */
export function createAppJwt(input: {
	appId: string;
	privateKeyPem: string;
	now?: () => number;
}): string {
	const nowSeconds = Math.floor((input.now?.() ?? Date.now()) / 1000);
	const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const payload = base64url(
		JSON.stringify({ iss: input.appId, iat: nowSeconds - 60, exp: nowSeconds + 540 }),
	);
	const signed = `${header}.${payload}`;
	const signature = createSign("RSA-SHA256").update(signed).sign(input.privateKeyPem, "base64url");
	return `${signed}.${signature}`;
}

export interface InstallationToken {
	token: string;
	/** Epoch ms at which GitHub expires the token. */
	expiresAt: number;
}

type Fetch = typeof fetch;

/**
 * Exchanges the App JWT for an installation access token. A non-2xx response
 * is an error carrying the HTTP status and a redacted summary, never a token.
 */
export async function requestInstallationToken(input: {
	config: AppConfig;
	fetch?: Fetch;
	now?: () => number;
}): Promise<InstallationToken> {
	const jwt = createAppJwt({
		appId: input.config.appId,
		privateKeyPem: input.config.privateKeyPem,
		now: input.now,
	});
	const doFetch = input.fetch ?? fetch;
	const response = await doFetch(
		`https://api.github.com/app/installations/${input.config.installationId}/access_tokens`,
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${jwt}`,
				accept: "application/vnd.github+json",
				"x-github-api-version": "2022-11-28",
			},
		},
	);
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		const line = redactSecrets(body).replace(/\s+/g, " ").trim().slice(0, 200);
		throw new Error(`installation token request failed (HTTP ${response.status}): ${line}`);
	}
	const parsed = (await response.json()) as { token?: unknown; expires_at?: unknown };
	if (typeof parsed.token !== "string" || typeof parsed.expires_at !== "string") {
		throw new Error("installation token response carried no token");
	}
	return { token: parsed.token, expiresAt: Date.parse(parsed.expires_at) };
}

/**
 * Resolves the App's installation id for one repository
 * (GET /repos/{owner}/{repo}/installation), so callers that know only the
 * App identity and the repo - the CI driver above all - need no pre-shared
 * installation id. Errors carry the HTTP status and a redacted summary.
 */
async function resolveRepoInstallationId(input: {
	appId: string;
	privateKeyPem: string;
	/** owner/repo */
	repo: string;
	fetch?: Fetch;
	now?: () => number;
}): Promise<string> {
	const jwt = createAppJwt({
		appId: input.appId,
		privateKeyPem: input.privateKeyPem,
		now: input.now,
	});
	const doFetch = input.fetch ?? fetch;
	const response = await doFetch(`https://api.github.com/repos/${input.repo}/installation`, {
		headers: {
			authorization: `Bearer ${jwt}`,
			accept: "application/vnd.github+json",
			"x-github-api-version": "2022-11-28",
		},
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		const line = redactSecrets(body).replace(/\s+/g, " ").trim().slice(0, 200);
		throw new Error(`installation lookup failed (HTTP ${response.status}): ${line}`);
	}
	const parsed = (await response.json()) as { id?: unknown };
	if (typeof parsed.id !== "number" && typeof parsed.id !== "string") {
		throw new Error("installation lookup response carried no id");
	}
	return String(parsed.id);
}

/** Mints an installation token for the App's installation on one repository. */
export async function requestRepoInstallationToken(input: {
	appId: string;
	privateKeyPem: string;
	/** owner/repo */
	repo: string;
	fetch?: Fetch;
	now?: () => number;
}): Promise<InstallationToken> {
	const installationId = await resolveRepoInstallationId(input);
	return requestInstallationToken({
		config: { appId: input.appId, privateKeyPem: input.privateKeyPem, installationId },
		fetch: input.fetch,
		now: input.now,
	});
}

/** Caches one installation token and refreshes it a minute before expiry. */
export class InstallationTokenCache {
	#current: InstallationToken | undefined;
	readonly #request: () => Promise<InstallationToken>;
	readonly #now: () => number;

	constructor(request: () => Promise<InstallationToken>, now: () => number = Date.now) {
		this.#request = request;
		this.#now = now;
	}

	async get(): Promise<string> {
		if (!this.#current || this.#current.expiresAt - this.#now() < 60_000) {
			this.#current = await this.#request();
		}
		return this.#current.token;
	}
}
