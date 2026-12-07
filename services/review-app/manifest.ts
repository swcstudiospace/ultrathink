// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * GitHub App registration by manifest (Phase 168). The three steps must complete within one hour:
 * this service renders an auto-posting form to GitHub's App creation page, GitHub redirects back
 * with a temporary code, and the callback exchanges it for the App id, client id, private key and
 * webhook secret. Credentials land in the state dir as 0600 files; a restart loads them. The
 * client secret from the conversion is deliberately not stored - v1 has no user OAuth flow.
 *
 * `state` is 128-bit random, stored hashed, one hour, single use. The setup page renders static
 * instructions only: its `installation_id` query parameter is spoofable and is never trusted -
 * installation truth comes from `installation` webhooks reconciled with the API in later phases.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	APP_CREDENTIALS_FILE,
	APP_PRIVATE_KEY_FILE,
	APP_WEBHOOK_SECRET_FILE,
	MUSE_BOT_APP_CREDENTIALS_FILE,
	MUSE_BOT_APP_PRIVATE_KEY_FILE,
	MUSE_BOT_APP_WEBHOOK_SECRET_FILE,
	type ReviewAppConfig,
} from "./config.ts";
import { htmlResponse, jsonResponse } from "./http.ts";
import type { ReviewStore } from "./store.ts";

const STATE_TTL_MS = 60 * 60 * 1000;
const GITHUB_API_VERSION = "2022-11-28";

/** Reads and parses the versioned manifest file. Throws on a missing or malformed file. */
export function loadManifest(manifestPath: string): Record<string, unknown> {
	const value: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("github app manifest is not a JSON object");
	}
	return value as Record<string, unknown>;
}

function escapeAttribute(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

/** The GitHub App creation URL for the configured owner. Organization is the default. */
function appCreationUrl(config: Pick<ReviewAppConfig, "appOwner" | "appOwnerKind">): string {
	return config.appOwnerKind === "user"
		? "https://github.com/settings/apps/new"
		: `https://github.com/organizations/${encodeURIComponent(config.appOwner)}/settings/apps/new`;
}

export interface ManifestDeps {
	config: ReviewAppConfig;
	store: ReviewStore;
	fetch?: typeof fetch;
	now?: () => number;
	randomState?: () => string;
}

/**
 * One registrable app identity for the manifest flow. The operator profile is the original
 * Phase 168 flow, byte for byte: same manifest path, same credential file names, and the same
 * unprefixed state hash, so an in-flight operator registration is never disturbed. The Muse
 * Bot profile serves a second versioned manifest and writes its conversion to
 * `muse-bot-app.*` files in the same state dir: completing it can never overwrite the
 * operator app's credentials, and this service never loads the Bot's files - they wait in
 * the state dir for the Muse Bot cutover. The profile is bound into the stored state hash,
 * so a state minted for one profile cannot be consumed as the other even though both
 * profiles share the callback route (and therefore the manifest redirect URL).
 */
export interface ManifestProfile {
	id: string;
	manifestPath: string;
	/** Domain separator for the stored state hash; empty for the operator profile (legacy hashes). */
	stateDomain: string;
	credentialsFile: string;
	privateKeyFile: string;
	webhookSecretFile: string;
	startTitle: string;
	startBlurb: string;
	doneTitle: string;
	doneBlurb: string;
}

export function operatorManifestProfile(config: ReviewAppConfig): ManifestProfile {
	return {
		id: "operator",
		manifestPath: config.manifestPath,
		stateDomain: "",
		credentialsFile: APP_CREDENTIALS_FILE,
		privateKeyFile: APP_PRIVATE_KEY_FILE,
		webhookSecretFile: APP_WEBHOOK_SECRET_FILE,
		startTitle: "Register Ultrathink by SWC Studio",
		startBlurb:
			"Continue to GitHub to create the Ultrathink by SWC Studio app from the versioned manifest.",
		doneTitle: "Ultrathink app registered",
		doneBlurb:
			"GitHub App credentials are stored. Restart the ultrathink-review service to load them, then install the app on the selected repositories.",
	};
}

export function museBotManifestProfile(config: ReviewAppConfig): ManifestProfile {
	return {
		id: "muse-bot",
		manifestPath: config.museBotManifestPath,
		stateDomain: "muse-bot",
		credentialsFile: MUSE_BOT_APP_CREDENTIALS_FILE,
		privateKeyFile: MUSE_BOT_APP_PRIVATE_KEY_FILE,
		webhookSecretFile: MUSE_BOT_APP_WEBHOOK_SECRET_FILE,
		startTitle: "Register Muse",
		startBlurb: "Continue to GitHub to create the Muse app from the versioned manifest.",
		doneTitle: "Muse app registered",
		doneBlurb:
			"Muse Bot credentials are stored on this host for the Muse Bot cutover; the running review service is unchanged. Install the app on the selected repositories to finish.",
	};
}

/** The profile a `/github/manifest/start` call selects: no `app` parameter is the operator. */
export function manifestProfileForAppParam(
	config: ReviewAppConfig,
	app: string | null,
): ManifestProfile | undefined {
	if (app === null) return operatorManifestProfile(config);
	if (app === "muse-bot") return museBotManifestProfile(config);
	return undefined;
}

function manifestStateHash(profile: ManifestProfile, state: string): string {
	const material = profile.stateDomain ? `${profile.stateDomain}:${state}` : state;
	return createHash("sha256").update(material).digest("hex");
}

/**
 * `GET /github/manifest/start`: stores the hashed state and renders the auto-posting form.
 * Every call mints a fresh single-use state, so a second installation or registration onboards
 * without a 409 against the first: the operator flow stays untouched, and another org's BYO
 * registration runs the same manifest flow on its own instance. Installations themselves are
 * recorded per installation id from the installation webhook, not from this flow.
 */
export function manifestStartResponse(
	deps: ManifestDeps,
	profile: ManifestProfile = operatorManifestProfile(deps.config),
): Response {
	const { config, store } = deps;
	let manifest: Record<string, unknown>;
	try {
		manifest = loadManifest(profile.manifestPath);
	} catch {
		return jsonResponse({ error: "manifest_unavailable" }, 503);
	}
	const state = deps.randomState?.() ?? randomBytes(16).toString("hex");
	const now = (deps.now ?? Date.now)();
	store.createManifestState(manifestStateHash(profile, state), now + STATE_TTL_MS);
	const action = escapeAttribute(appCreationUrl(config));
	const body = [
		"<!doctype html>",
		`<html lang="en"><head><meta charset="utf-8"><title>${profile.startTitle}</title></head>`,
		"<body>",
		`<p>${profile.startBlurb}</p>`,
		`<form method="post" action="${action}">`,
		`<input type="hidden" name="manifest" value="${escapeAttribute(JSON.stringify(manifest))}">`,
		`<input type="hidden" name="state" value="${escapeAttribute(state)}">`,
		'<button type="submit">Create GitHub App</button>',
		"</form>",
		"</body></html>",
	].join("\n");
	return htmlResponse(
		body,
		200,
		"default-src 'none'; form-action https://github.com; base-uri 'none'; frame-ancestors 'none'",
	);
}

function textField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * `GET /github/manifest/callback?code&state`: consumes the state, exchanges the code, and writes
 * the credential files. The reply names no secret value and tells the operator to restart, which is
 * what loads the new files. Any failure is a generic status with no GitHub body echoed back.
 * No 409 against an existing registration: completing the flow replaces the operator credentials
 * on restart (rotation or a second registration), while recorded installations stay keyed per
 * installation id from the installation webhook and are unaffected. Which profile a
 * callback completes is decided by the state hash domain (see ManifestProfile): the Muse
 * Bot profile writes `muse-bot-app.*` files and leaves the operator credentials untouched.
 */
export async function manifestCallbackResponse(url: URL, deps: ManifestDeps): Promise<Response> {
	const { config, store } = deps;
	const code = url.searchParams.get("code");
	const state = url.searchParams.get("state");
	if (!code || !state) return jsonResponse({ error: "bad_request" }, 400);
	const now = (deps.now ?? Date.now)();
	const profile = [operatorManifestProfile(config), museBotManifestProfile(config)].find(
		(candidate) => store.consumeManifestState(manifestStateHash(candidate, state), now),
	);
	if (!profile) {
		return jsonResponse({ error: "invalid_state" }, 400);
	}
	let conversion: Record<string, unknown>;
	try {
		const response = await (deps.fetch ?? fetch)(
			`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
			{
				method: "POST",
				redirect: "error",
				headers: {
					accept: "application/vnd.github+json",
					"x-github-api-version": GITHUB_API_VERSION,
					"user-agent": "ultrathink-review-app",
				},
			},
		);
		if (!response.ok) return jsonResponse({ error: "conversion_failed" }, 502);
		const parsed: unknown = await response.json();
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return jsonResponse({ error: "conversion_failed" }, 502);
		}
		conversion = parsed as Record<string, unknown>;
	} catch {
		return jsonResponse({ error: "conversion_failed" }, 502);
	}
	const id = conversion.id;
	const pem = textField(conversion, "pem");
	const webhookSecret = textField(conversion, "webhook_secret");
	if (typeof id !== "number" || !Number.isInteger(id) || id <= 0 || !pem || !webhookSecret) {
		return jsonResponse({ error: "conversion_failed" }, 502);
	}
	mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
	const writeSecret = (fileName: string, contents: string): void => {
		writeFileSync(join(config.stateDir, fileName), contents, { mode: 0o600 });
	};
	writeSecret(profile.privateKeyFile, pem.endsWith("\n") ? pem : `${pem}\n`);
	writeSecret(profile.webhookSecretFile, `${webhookSecret}\n`);
	writeSecret(
		profile.credentialsFile,
		`${JSON.stringify(
			{
				id,
				...(textField(conversion, "client_id")
					? { clientId: textField(conversion, "client_id") }
					: {}),
				...(textField(conversion, "slug") ? { slug: textField(conversion, "slug") } : {}),
				...(textField(conversion, "html_url")
					? { htmlUrl: textField(conversion, "html_url") }
					: {}),
			},
			null,
			2,
		)}\n`,
	);
	return htmlResponse(
		[
			"<!doctype html>",
			`<html lang="en"><head><meta charset="utf-8"><title>${profile.doneTitle}</title></head>`,
			`<body><p>${profile.doneBlurb}</p></body></html>`,
		].join("\n"),
	);
}

/** `GET /github/setup`: static instructions only. Query parameters are never read as truth. */
export function setupResponse(): Response {
	return htmlResponse(
		[
			"<!doctype html>",
			'<html lang="en"><head><meta charset="utf-8"><title>Ultrathink by SWC Studio setup</title></head>',
			"<body>",
			"<h1>Ultrathink by SWC Studio</h1>",
			"<p>Installation is recorded from GitHub's installation webhook, not from this page. If webhooks do not arrive, check the app's Recent Deliveries in GitHub and the review service journal on the host.</p>",
			"<h2>Installations</h2>",
			"<p>Each installation is tracked separately under its GitHub installation id: installing the app on another repository or organization adds state for that installation without affecting the ones already recorded.</p>",
			"<h2>Bring your own credentials (other orgs)</h2>",
			"<p>Another organization runs the reviewer on its own instance with its own credentials (BYO): register a separate app copy through the same manifest flow (<a href='/github/manifest/start'>register</a>), install it, and supply only that org's own installing-user material - either ULTRATHINK_MUSE_AUTH_DIR or ULTRATHINK_MUSE_API_KEY, never both. The owner's subscription never serves second parties. Keep secret values in your own secrets store; logs and replies never carry them.</p>",
			"</body></html>",
		].join("\n"),
	);
}
