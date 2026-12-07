// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Per-user Muse OAuth store (ADR-0020 decoupled auth, Muse side).
 * Each enrolled user keeps their own Muse subscription OAuth token on the
 * App host only: one file per GitHub login under a host directory (0700, files
 * 0600), outside any repo, never logged, never echoed by errors. The GitHub
 * App identity (installation-token.ts) and the Muse identity (this store)
 * stay decoupled: a PR is reviewed with its author's own subscription when
 * they are enrolled, else with the shared host secret.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Env naming the host directory that holds per-user token files. */
const OAUTH_DIR_ENV = "ULTRATHINK_APP_OAUTH_DIR";
/** The shared fallback token env (the Actions secret name). */
const SHARED_OAUTH_ENV = "MUSE_OAUTH_TOKEN";

/** GitHub logins are alphanumerics and single hyphens; anything else is not a login. */
const LOGIN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;

function tokenFile(dir: string, login: string): string | undefined {
	if (!LOGIN.test(login) || login.includes("..")) return undefined;
	return join(dir, `${login.toLowerCase()}.token`);
}

export interface MuseOAuthStore {
	get(login: string): string | undefined;
	set(login: string, token: string): boolean;
	remove(login: string): boolean;
	has(login: string): boolean;
}

/** A file-backed store rooted at a host directory (created 0700 on demand). */
export function createMuseOAuthStore(dir: string): MuseOAuthStore {
	const ensureDir = () => {
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	};
	return {
		get(login) {
			const file = tokenFile(dir, login);
			if (!file || !existsSync(file)) return undefined;
			const token = readFileSync(file, "utf8").trim();
			return token.length > 0 ? token : undefined;
		},
		set(login, token) {
			const file = tokenFile(dir, login);
			const value = token.trim();
			if (!file || value.length === 0) return false;
			ensureDir();
			writeFileSync(file, `${value}\n`, { mode: 0o600 });
			chmodSync(file, 0o600);
			return true;
		},
		remove(login) {
			const file = tokenFile(dir, login);
			if (!file || !existsSync(file)) return false;
			rmSync(file);
			return true;
		},
		has(login) {
			return this.get(login) !== undefined;
		},
	};
}

export type MuseTokenSource = "user" | "shared";

/**
 * Picks the Muse OAuth token for work done on behalf of `login`: the user's
 * own enrolled token first, then the shared host token. The result names its
 * source so callers can say whose subscription a review ran on, without ever
 * printing the token.
 */
export function resolveMuseOAuthToken(input: {
	login?: string;
	store?: MuseOAuthStore;
	env: Record<string, string | undefined>;
}): { token: string; source: MuseTokenSource } | undefined {
	if (input.login && input.store) {
		const own = input.store.get(input.login);
		if (own) return { token: own, source: "user" };
	}
	const shared = input.env[SHARED_OAUTH_ENV]?.trim();
	if (shared) return { token: shared, source: "shared" };
	return undefined;
}

/**
 * The CI-driver seam: when the process env carries no Muse token but the PR
 * author is enrolled in the host store, adopt the author's token into the env
 * the reviewer reads. Returns the source used, or undefined when no token is
 * available from either place (the caller's fail-closed check then fires).
 */
export function adoptAuthorMuseToken(input: {
	env: Record<string, string | undefined>;
	login?: string;
}): MuseTokenSource | undefined {
	if (input.env[SHARED_OAUTH_ENV]?.trim()) return "shared";
	const dir = input.env[OAUTH_DIR_ENV];
	if (!dir || !input.login) return undefined;
	const resolved = resolveMuseOAuthToken({
		login: input.login,
		store: createMuseOAuthStore(dir),
		env: input.env,
	});
	if (!resolved) return undefined;
	input.env[SHARED_OAUTH_ENV] = resolved.token;
	return resolved.source;
}
