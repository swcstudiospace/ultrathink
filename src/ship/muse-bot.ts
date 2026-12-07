// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The Muse Code Review App identity for the CI driver (identity cutover,
 * 2026-12-08). When the org secrets MUSE_BOT_APP_ID + MUSE_BOT_PRIVATE_KEY
 * are present in the driver env, the driver mints a short-lived installation
 * token for the PR's repository and presents it only to `gh` and `git` (see
 * botRun): the verdict check run, the PR comments and the fix pushes are then
 * authored by muse-code-review[bot] instead of github-actions[bot]. When the
 * secrets are absent the driver keeps the workflow-token identity exactly as
 * before, so a caller adopts the Bot by gaining the two env values and no
 * caller breaks before its turn (staged cutover). The muse CLI's own login
 * (MUSE_AUTH_JSON / MUSE_OAUTH_TOKEN) is a different layer and is never
 * touched here. Key and token values are never logged.
 */
import { readFileSync } from "node:fs";
import {
	requestRepoInstallationToken,
	type InstallationToken,
} from "../github-app/installation-token.ts";
import type { MuseFixAuthor } from "./muse-fix-loop.ts";
import type { Run } from "./types.ts";

/** Org secret carrying the Muse Code Review App's id. */
const MUSE_BOT_APP_ID_ENV = "MUSE_BOT_APP_ID";
/** Org secret carrying the Muse Code Review App's private key (PEM). */
const MUSE_BOT_PRIVATE_KEY_ENV = "MUSE_BOT_PRIVATE_KEY";
/** Host-side alternative to the PEM env: a path the key is read from. */
const MUSE_BOT_PRIVATE_KEY_PATH_ENV = "MUSE_BOT_PRIVATE_KEY_PATH";
/** The App's slug, verified against GET /app at enrolment (id 6102545). */
export const MUSE_BOT_SLUG = "muse-code-review";

/** Env name the git credential helper reads the installation token from. */
const BOT_TOKEN_ENV = "MUSE_BOT_TOKEN";
/**
 * Git credential helper that answers from the env, so the token itself never
 * appears in argv, a config file, or a remote URL.
 */
const BOT_CREDENTIAL_HELPER =
	'!f() { echo username=x-access-token; echo "password=$MUSE_BOT_TOKEN"; }; f';

export interface MuseBotConfig {
	appId: string;
	privateKeyPem: string;
}

/**
 * Resolves the Bot identity from the environment. Returns undefined when any
 * piece is missing: the driver then keeps the workflow-token identity (the
 * staged-cutover default), never a half-configured Bot.
 */
export function resolveMuseBotConfig(
	env: Record<string, string | undefined>,
	readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): MuseBotConfig | undefined {
	const appId = env[MUSE_BOT_APP_ID_ENV]?.trim();
	let privateKeyPem = env[MUSE_BOT_PRIVATE_KEY_ENV];
	if (!privateKeyPem && env[MUSE_BOT_PRIVATE_KEY_PATH_ENV]) {
		try {
			privateKeyPem = readFile(env[MUSE_BOT_PRIVATE_KEY_PATH_ENV]);
		} catch {
			return undefined;
		}
	}
	if (!appId || !privateKeyPem?.includes("PRIVATE KEY")) return undefined;
	return { appId, privateKeyPem };
}

/** Commit identity for fix rounds pushed as the Bot. */
export function museBotAuthor(appId: string): MuseFixAuthor {
	return {
		name: `${MUSE_BOT_SLUG}[bot]`,
		email: `${appId}+${MUSE_BOT_SLUG}[bot]@users.noreply.github.com`,
	};
}

/** Mints a short-lived installation token for the Bot on one repository. */
export async function mintMuseBotToken(input: {
	config: MuseBotConfig;
	/** owner/repo */
	repo: string;
	fetch?: typeof fetch;
	now?: () => number;
}): Promise<InstallationToken> {
	return requestRepoInstallationToken({
		appId: input.config.appId,
		privateKeyPem: input.config.privateKeyPem,
		repo: input.repo,
		fetch: input.fetch,
		now: input.now,
	});
}

/**
 * Wraps a Run so `gh` and `git` children carry the Bot installation token:
 * GH_TOKEN for gh, an env-fed credential helper for git. Every other child -
 * the reviewer and fixer `muse exec` above all - runs untouched: the token
 * must never reach a process whose output is model-generated and posted
 * publicly. The checkout's persisted workflow-token header is removed by the
 * caller before the first push (see muse-ci.ts), so git falls back to this
 * helper.
 */
export function botRun(base: Run, token: string): Run {
	return (argv, opts = {}) => {
		if (argv[0] === "gh") {
			return base(argv, { ...opts, env: { ...(opts.env ?? {}), GH_TOKEN: token } });
		}
		if (argv[0] === "git") {
			return base(argv, {
				...opts,
				env: {
					...(opts.env ?? {}),
					[BOT_TOKEN_ENV]: token,
					GIT_CONFIG_COUNT: "1",
					GIT_CONFIG_KEY_0: "credential.helper",
					GIT_CONFIG_VALUE_0: BOT_CREDENTIAL_HELPER,
				},
			});
		}
		return base(argv, opts);
	};
}
