// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * GitHub App authentication (Phase 169), hand-rolled on `node:crypto` - the repo carries no runtime
 * dependencies, and HMAC/RS256/REST are all the platform already provides.
 *
 * The broker is the only reader of the App private key. It mints short-lived installation tokens
 * downscoped per role and per repository, caches them in memory only, and refreshes five minutes
 * before expiry. Execution roles stay read-only by construction; the one write role (`publisher`,
 * Phase 171) is minted only by the control plane's publisher and never reaches a worker: it can
 * write checks and reviews but cannot write contents, so publication alone cannot move a branch.
 * Token values are never persisted, logged, or carried in an error message.
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ReviewAppConfig } from "./config.ts";

/** Exact permission sets per role. A role not in this table cannot be minted at all. */
export const TOKEN_ROLES = {
	/** Lists the repositories an installation covers: an installation-wide token that reads only metadata. */
	directory: { metadata: "read" },
	/** Control-plane reads: PR state, files, check suites, repo config. */
	ingestion: { contents: "read", pull_requests: "read", checks: "read" },
	/** Review worker checkout/read seam for Phase 170. Deliberately no `checks` at any level. */
	reviewWorker: { contents: "read", pull_requests: "read" },
	/** Control-plane publication (Phase 171): check runs and PR reviews. No contents write. */
	publisher: { contents: "read", pull_requests: "write", checks: "write" },
	/** Control-plane fix commits (Phase 172): contents write for CAS commits. No checks scope. */
	fixer: { contents: "write", pull_requests: "read" },
	/** Control-plane merge step (Phase 173): branch/PR write to arm or perform a merge. It reads checks
	 *  but cannot write them, so the role that merges still cannot forge the verdict it consumes. */
	merger: { contents: "write", pull_requests: "write", checks: "read" },
	/** Session Lane fallback (DESIGN §7 step 2): work-order issue writes. Minted ONLY by the Muse
	 *  Bot broker (a separate createTokenBroker over the Bot's own credentials in work-orders.ts) -
	 *  the operator App holds no issues permission and must never mint this role. */
	workOrder: { issues: "write", pull_requests: "read" },
	/** KB context packs (Greptile-Parity Phase 3): the pack comment's create/update on PRs and the
	 *  verdict comment read for findings write-back. Its own role so the two session-lane writers
	 *  stay distinguishable in token audits. Minted ONLY by the Muse Bot broker, like `workOrder`.
	 *  pull_requests is write, not read: for an App installation token, commenting on a pull
	 *  request through the issues endpoint rides on the pull-requests permission - proven live on
	 *  PR #467 (2026-12-08), where this role's issues-write token was refused (403) on the pack
	 *  comment while the same broker's issue creation (PR #458) and the CI publisher role's PR
	 *  verdict comments (pull_requests write, no issues scope) both succeed. */
	kbPack: { issues: "write", pull_requests: "write" },
	/** The escalation receipt comment on a PR (same permission needs as `kbPack`). Minted ONLY by the
	 *  Muse Bot broker. */
	escalationReceipt: { issues: "write", pull_requests: "write" },
} as const satisfies Record<string, Record<string, "read" | "write">>;

type TokenRole = keyof typeof TOKEN_ROLES;

/** A minted installation token. The value is a secret: keep it in memory, never in a log or store. */
export interface InstallationToken {
	token: string;
	expiresAt: number;
	permissions: Record<string, string>;
}

export class AppAuthError extends Error {
	readonly status: number;
	constructor(message: string, status = 0) {
		super(message);
		this.name = "AppAuthError";
		this.status = status;
	}
}

function base64Url(data: Buffer | string): string {
	return Buffer.from(data).toString("base64url");
}

/**
 * App JWT: RS256, `iss` = client id, issued 60 s in the past for clock skew, expiring in 9 minutes
 * (GitHub caps App JWTs at 10). Signed with the App private key; nothing else can mint one.
 */
export function createAppJwt(input: {
	clientId: string;
	privateKeyPem: string;
	now: number;
}): string {
	const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const nowSeconds = Math.floor(input.now / 1000);
	const payload = base64Url(
		JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: input.clientId }),
	);
	const signer = createSign("RSA-SHA256");
	signer.update(`${header}.${payload}`);
	signer.end();
	return `${header}.${payload}.${base64Url(signer.sign(input.privateKeyPem))}`;
}

export interface TokenBroker {
	/** Mints (or reuses a cached) installation token for one role, optionally scoped to one repository. */
	mint(input: {
		installationId: number;
		repositoryId?: number;
		role: TokenRole;
	}): Promise<InstallationToken>;
}

/** The broker the process holds: it also lists where the App is installed. */
export interface AppBroker extends TokenBroker {
	/** The ids of the App's installations that are not suspended, read from the App API. */
	listInstallations(): Promise<number[]>;
}

export interface TokenBrokerDeps {
	appId: number;
	/** JWT issuer; defaults to the numeric App id as a string when no client id is known. */
	clientId?: string;
	privateKeyPem: string;
	fetch?: typeof fetch;
	now?: () => number;
	apiBaseUrl?: string;
}

const REFRESH_EARLY_MS = 5 * 60 * 1000;
const MAX_TOKEN_RESPONSE_BYTES = 1024 * 1024;

/** Creates the in-memory broker. One instance per process; the cache dies with it, by design. */
export function createTokenBroker(deps: TokenBrokerDeps): AppBroker {
	const fetchImpl = deps.fetch ?? fetch;
	const now = deps.now ?? Date.now;
	const apiBaseUrl = (deps.apiBaseUrl ?? "https://api.github.com").replace(/\/$/, "");
	const issuer = deps.clientId ?? String(deps.appId);
	const cache = new Map<string, InstallationToken>();
	const appHeaders = () => ({
		authorization: `Bearer ${createAppJwt({ clientId: issuer, privateKeyPem: deps.privateKeyPem, now: now() })}`,
		accept: "application/vnd.github+json",
		"x-github-api-version": "2022-11-28",
		"user-agent": "ultrathink-review-app",
	});

	return {
		async listInstallations(): Promise<number[]> {
			const ids: number[] = [];
			for (let page = 1; ; page += 1) {
				let response: Response;
				try {
					response = await fetchImpl(`${apiBaseUrl}/app/installations?per_page=100&page=${page}`, {
						redirect: "error",
						headers: appHeaders(),
					});
				} catch {
					throw new AppAuthError("installation listing transport failed");
				}
				if (!response.ok) {
					throw new AppAuthError(
						`installation listing failed (${response.status})`,
						response.status,
					);
				}
				const items: unknown = await response.json().catch(() => undefined);
				if (!Array.isArray(items)) {
					throw new AppAuthError("installation listing is malformed", response.status);
				}
				for (const item of items as ({ id?: unknown; suspended_at?: unknown } | null)[]) {
					if (typeof item?.id === "number" && !item.suspended_at) ids.push(item.id);
				}
				if (items.length < 100) return ids;
			}
		},
		async mint(input): Promise<InstallationToken> {
			const permissions = TOKEN_ROLES[input.role] as Record<string, "read" | "write">;
			const cacheKey = `${input.installationId}:${input.repositoryId ?? "all"}:${input.role}`;
			const cached = cache.get(cacheKey);
			if (cached && cached.expiresAt - now() > REFRESH_EARLY_MS) return cached;

			let response: Response;
			try {
				response = await fetchImpl(
					`${apiBaseUrl}/app/installations/${input.installationId}/access_tokens`,
					{
						method: "POST",
						redirect: "error",
						headers: { ...appHeaders(), "content-type": "application/json" },
						body: JSON.stringify({
							...(input.repositoryId !== undefined ? { repository_ids: [input.repositoryId] } : {}),
							permissions,
						}),
					},
				);
			} catch {
				throw new AppAuthError("installation token mint transport failed");
			}
			if (!response.ok) {
				throw new AppAuthError(
					`installation token mint failed (${response.status})`,
					response.status,
				);
			}
			const raw = new Uint8Array(await response.arrayBuffer());
			if (raw.byteLength > MAX_TOKEN_RESPONSE_BYTES) {
				throw new AppAuthError("installation token response too large", response.status);
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(new TextDecoder().decode(raw));
			} catch {
				throw new AppAuthError("installation token response is not JSON", response.status);
			}
			const record =
				typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
					? (parsed as Record<string, unknown>)
					: undefined;
			const token =
				typeof record?.token === "string" && record.token.length > 0 ? record.token : undefined;
			const expiresAt =
				typeof record?.expires_at === "string" ? Date.parse(record.expires_at) : Number.NaN;
			if (!record || token === undefined || !Number.isFinite(expiresAt)) {
				throw new AppAuthError("installation token response is malformed", response.status);
			}
			const granted =
				typeof record.permissions === "object" &&
				record.permissions !== null &&
				!Array.isArray(record.permissions)
					? Object.fromEntries(
							Object.entries(record.permissions).filter(
								(entry): entry is [string, string] => typeof entry[1] === "string",
							),
						)
					: { ...permissions };
			const minted: InstallationToken = { token, expiresAt, permissions: granted };
			cache.set(cacheKey, minted);
			return minted;
		},
	};
}

/**
 * Builds the broker from loaded config, or returns undefined when the App is not registered yet
 * (unregistered boot is a first-class state, not an error). Reads the PEM once; never logs it.
 */
export function loadTokenBroker(
	config: ReviewAppConfig,
	deps: { fetch?: typeof fetch; now?: () => number } = {},
): AppBroker | undefined {
	if (!config.registered || config.appId === undefined || config.privateKeyPath === undefined) {
		return undefined;
	}
	const privateKeyPem = readFileSync(config.privateKeyPath, "utf8");
	return createTokenBroker({
		appId: config.appId,
		...(config.clientId !== undefined ? { clientId: config.clientId } : {}),
		privateKeyPem,
		...(deps.fetch ? { fetch: deps.fetch } : {}),
		...(deps.now ? { now: deps.now } : {}),
	});
}
