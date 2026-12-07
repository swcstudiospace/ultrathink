// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReviewConfig } from "./config.ts";
import {
	loadManifest,
	manifestCallbackResponse,
	manifestProfileForAppParam,
	manifestStartResponse,
	museBotManifestProfile,
	operatorManifestProfile,
	setupResponse,
} from "./manifest.ts";
import { openReviewStore } from "./store.ts";

const MANIFEST = {
	name: "Ultrathink by SWC Studio",
	hook_attributes: { url: "https://review.swcstudio.space/github/webhook", active: true },
	redirect_url: "https://review.swcstudio.space/github/manifest/callback",
	setup_url: "https://review.swcstudio.space/github/setup",
	public: false,
	default_permissions: {
		contents: "write",
		pull_requests: "write",
		checks: "write",
		metadata: "read",
	},
	default_events: [
		"pull_request",
		"check_suite",
		"check_run",
		"installation",
		"installation_repositories",
	],
};

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "review-manifest-"));
	const manifestPath = join(dir, "manifest.json");
	writeFileSync(manifestPath, JSON.stringify(MANIFEST));
	const store = openReviewStore(join(dir, "review.sqlite"));
	const config = loadReviewConfig({
		ULTRATHINK_REVIEW_STATE_DIR: dir,
		ULTRATHINK_REVIEW_MANIFEST_PATH: manifestPath,
	});
	return { dir, manifestPath, store, config };
}

describe("manifest flow", () => {
	test("the committed manifest carries the minimum permissions and events", () => {
		const manifest = loadManifest(
			join(import.meta.dir, "..", "..", "deploy", "github-app-manifest.json"),
		);
		expect(manifest.name).toBe("Ultrathink by SWC Studio");
		expect(manifest.public).toBe(false);
		expect(manifest.default_permissions).toEqual({
			contents: "write",
			pull_requests: "write",
			checks: "write",
			metadata: "read",
		});
		// GitHub rejects `installation` / `installation_repositories` as defaults
		// ("Default events unsupported"): every app receives them mandatorily.
		expect(manifest.default_events).toEqual(["pull_request", "check_suite", "check_run"]);
	});

	test("the committed manifest uses only GitHub-accepted manifest keys", () => {
		const manifest = loadManifest(
			join(import.meta.dir, "..", "..", "deploy", "github-app-manifest.json"),
		) as Record<string, unknown>;
		// GitHub rejects the manifest when an unknown key is present
		// ("redirect_on_update is not a permitted key"); the update redirect
		// is `setup_on_update`.
		expect(manifest).not.toHaveProperty("redirect_on_update");
		expect(manifest.setup_on_update).toBe(true);
	});

	test("start renders the org creation form and stores only the hashed state", async () => {
		const { store, config } = fixture();
		try {
			const response = manifestStartResponse({
				config,
				store,
				now: () => 1000,
				randomState: () => "state-fixture",
			});
			expect(response.status).toBe(200);
			const html = await response.text();
			expect(html).toContain("https://github.com/organizations/swcstudiospace/settings/apps/new");
			expect(html).toContain('name="state" value="state-fixture"');
			expect(html).toContain("Ultrathink by SWC Studio");
			// The stored value is the hash: consuming with the hash itself must fail, the state must work once.
			expect(store.consumeManifestState("state-fixture", 1001)).toBe(false);
		} finally {
			store.close();
		}
	});

	test("callback exchanges the code once and writes 0600 credential files without the client secret", async () => {
		const { dir, store, config } = fixture();
		try {
			manifestStartResponse({ config, store, now: () => 1000, randomState: () => "state-fixture" });
			const calls: string[] = [];
			const fakeFetch = (async (input: Parameters<typeof fetch>[0]) => {
				calls.push(String(input));
				return new Response(
					JSON.stringify({
						id: 12345,
						client_id: "Iv1.fixture",
						client_secret: "client-secret-must-not-be-stored",
						pem: "-----BEGIN RSA PRIVATE KEY-----\nfixture\n-----END RSA PRIVATE KEY-----",
						webhook_secret: "webhook-secret-fixture",
						slug: "ultrathink-by-swc-studio",
						html_url: "https://github.com/apps/ultrathink-by-swc-studio",
					}),
					{ status: 201, headers: { "content-type": "application/json" } },
				);
			}) as unknown as typeof fetch;
			const url = new URL(
				"http://127.0.0.1:8796/github/manifest/callback?code=code-fixture&state=state-fixture",
			);
			const response = await manifestCallbackResponse(url, {
				config,
				store,
				fetch: fakeFetch,
				now: () => 2000,
			});
			expect(response.status).toBe(200);
			expect(calls).toEqual(["https://api.github.com/app-manifests/code-fixture/conversions"]);
			expect(readFileSync(join(dir, "github-app-webhook-secret"), "utf8")).toBe(
				"webhook-secret-fixture\n",
			);
			expect(readFileSync(join(dir, "github-app.pem"), "utf8")).toContain("RSA PRIVATE KEY");
			const identity = readFileSync(join(dir, "github-app.json"), "utf8");
			expect(identity).toContain("12345");
			expect(identity).not.toContain("client-secret-must-not-be-stored");
			expect(statSync(join(dir, "github-app.pem")).mode & 0o777).toBe(0o600);
			// State is single-use: the same callback again is refused before any second exchange.
			const replay = await manifestCallbackResponse(url, {
				config,
				store,
				fetch: fakeFetch,
				now: () => 2001,
			});
			expect(replay.status).toBe(400);
			expect(calls).toHaveLength(1);
			// And the stored files register the app on the next config load.
			expect(loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: dir }).registered).toBe(true);
		} finally {
			store.close();
		}
	});

	test("a bad state is refused before any conversion call", async () => {
		const { store, config } = fixture();
		try {
			let called = false;
			const response = await manifestCallbackResponse(
				new URL("http://127.0.0.1:8796/github/manifest/callback?code=x&state=nope"),
				{
					config,
					store,
					fetch: (async () => {
						called = true;
						return new Response("{}", { status: 201 });
					}) as unknown as typeof fetch,
				},
			);
			expect(response.status).toBe(400);
			expect(called).toBe(false);
		} finally {
			store.close();
		}
	});

	test("setup renders static instructions and trusts no query parameter", async () => {
		const response = setupResponse();
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("installation webhook");
	});
});

describe("multi-installer onboarding", () => {
	const hash = (state: string): string => createHash("sha256").update(state).digest("hex");

	function registeredFixture() {
		const { dir, manifestPath, store } = fixture();
		writeFileSync(join(dir, "github-app.pem"), "pem-fixture\n");
		writeFileSync(join(dir, "github-app-webhook-secret"), "webhook-secret-fixture\n");
		writeFileSync(join(dir, "github-app.json"), JSON.stringify({ id: 1, clientId: "Iv1.first" }));
		const config = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: dir,
			ULTRATHINK_REVIEW_MANIFEST_PATH: manifestPath,
		});
		expect(config.registered).toBe(true);
		return { dir, store, config };
	}

	test("a second onboarding proceeds without 409-against-first when already registered", async () => {
		const { store, config } = registeredFixture();
		try {
			const first = manifestStartResponse({
				config,
				store,
				now: () => 1000,
				randomState: () => "state-one",
			});
			expect(first.status).toBe(200);
			const second = manifestStartResponse({
				config,
				store,
				now: () => 1001,
				randomState: () => "state-two",
			});
			expect(second.status).toBe(200);
			// Each minted state is an independent single-use token: no singleton gate.
			expect(store.consumeManifestState(hash("state-one"), 1002)).toBe(true);
			expect(store.consumeManifestState(hash("state-one"), 1003)).toBe(false);
			expect(store.consumeManifestState(hash("state-two"), 1004)).toBe(true);
		} finally {
			store.close();
		}
	});

	test("callback on a registered instance rotates credentials instead of refusing with 409", async () => {
		const { dir, store, config } = registeredFixture();
		try {
			manifestStartResponse({
				config,
				store,
				now: () => 1000,
				randomState: () => "state-rotation",
			});
			const fakeFetch = (async () =>
				new Response(
					JSON.stringify({
						id: 2,
						client_id: "Iv1.second",
						pem: "-----BEGIN RSA PRIVATE KEY-----\nrotated\n-----END RSA PRIVATE KEY-----",
						webhook_secret: "webhook-secret-rotated",
						slug: "ultrathink-by-swc-studio",
					}),
					{ status: 201, headers: { "content-type": "application/json" } },
				)) as unknown as typeof fetch;
			const response = await manifestCallbackResponse(
				new URL("http://127.0.0.1:8796/github/manifest/callback?code=c&state=state-rotation"),
				{ config, store, fetch: fakeFetch, now: () => 2000 },
			);
			expect(response.status).toBe(200);
			expect(readFileSync(join(dir, "github-app.json"), "utf8")).toContain("2");
			expect(readFileSync(join(dir, "github-app-webhook-secret"), "utf8")).toBe(
				"webhook-secret-rotated\n",
			);
		} finally {
			store.close();
		}
	});

	test("setup documents per-installation state and BYO registration for other orgs", async () => {
		const html = await setupResponse().text();
		expect(html).toContain("installation webhook");
		expect(html).toContain("installation id");
		expect(html).toContain("BYO");
		expect(html).toContain("ULTRATHINK_MUSE_AUTH_DIR");
		expect(html).toContain("ULTRATHINK_MUSE_API_KEY");
	});
});

describe("muse-bot manifest profile", () => {
	const MUSE_MANIFEST = {
		name: "Muse",
		hook_attributes: { url: "https://review.swcstudio.space/github/webhook", active: true },
		redirect_url: "https://review.swcstudio.space/github/manifest/callback",
		setup_url: "https://review.swcstudio.space/github/setup",
		public: true,
		default_permissions: {
			actions: "write",
			checks: "write",
			contents: "write",
			issues: "write",
			metadata: "read",
			pull_requests: "write",
		},
		default_events: [
			"pull_request",
			"pull_request_review",
			"check_suite",
			"check_run",
			"issue_comment",
		],
	};

	function museFixture() {
		const dir = mkdtempSync(join(tmpdir(), "review-manifest-muse-"));
		const manifestPath = join(dir, "manifest.json");
		writeFileSync(manifestPath, JSON.stringify(MANIFEST));
		const museManifestPath = join(dir, "muse-bot-manifest.json");
		writeFileSync(museManifestPath, JSON.stringify(MUSE_MANIFEST));
		const store = openReviewStore(join(dir, "review.sqlite"));
		const config = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: dir,
			ULTRATHINK_REVIEW_MANIFEST_PATH: manifestPath,
			ULTRATHINK_REVIEW_MUSE_BOT_MANIFEST_PATH: museManifestPath,
		});
		return { dir, store, config };
	}

	function conversionFetch(id: number, slug: string) {
		const calls: string[] = [];
		const fakeFetch = (async (input: Parameters<typeof fetch>[0]) => {
			calls.push(String(input));
			return new Response(
				JSON.stringify({
					id,
					client_id: "Iv1.fixture",
					pem: "-----BEGIN RSA PRIVATE KEY-----\nfixture\n-----END RSA PRIVATE KEY-----",
					webhook_secret: "webhook-secret-fixture",
					slug,
					html_url: `https://github.com/apps/${slug}`,
				}),
				{ status: 201, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		return { calls, fakeFetch };
	}

	test("the committed muse-bot manifest carries the Muse identity, permissions and events", () => {
		const manifest = loadManifest(
			join(import.meta.dir, "..", "..", "deploy", "muse-bot-manifest.json"),
		);
		expect(manifest.name).toBe("Muse");
		expect(manifest.public).toBe(true);
		expect(manifest.default_permissions).toEqual({
			actions: "write",
			checks: "write",
			contents: "write",
			issues: "write",
			metadata: "read",
			pull_requests: "write",
		});
		expect(manifest.default_events).toEqual([
			"pull_request",
			"pull_request_review",
			"check_suite",
			"check_run",
			"issue_comment",
		]);
		expect(manifest.redirect_url).toBe("https://review.swcstudio.space/github/manifest/callback");
		expect(manifest).not.toHaveProperty("redirect_on_update");
	});

	test("the operator profile keeps the original manifest, file names and unprefixed state domain", () => {
		const { config } = museFixture();
		const profile = operatorManifestProfile(config);
		expect(profile.id).toBe("operator");
		expect(profile.stateDomain).toBe("");
		expect(profile.manifestPath).toBe(config.manifestPath);
		expect(profile.credentialsFile).toBe("github-app.json");
		expect(profile.privateKeyFile).toBe("github-app.pem");
		expect(profile.webhookSecretFile).toBe("github-app-webhook-secret");
		const muse = museBotManifestProfile(config);
		expect(muse.stateDomain).toBe("muse-bot");
		expect(muse.credentialsFile).toBe("muse-bot-app.json");
		expect(muse.privateKeyFile).toBe("muse-bot-app.pem");
		expect(muse.webhookSecretFile).toBe("muse-bot-app-webhook-secret");
	});

	test("profile selection: absent app is the operator, muse-bot is the bot, anything else refused", () => {
		const { config } = museFixture();
		expect(manifestProfileForAppParam(config, null)?.id).toBe("operator");
		expect(manifestProfileForAppParam(config, "muse-bot")?.id).toBe("muse-bot");
		expect(manifestProfileForAppParam(config, "other")).toBeUndefined();
	});

	test("muse start renders the Muse form and binds the state to the muse domain", async () => {
		const { store, config } = museFixture();
		try {
			const response = manifestStartResponse(
				{ config, store, now: () => 1000, randomState: () => "state-muse" },
				museBotManifestProfile(config),
			);
			expect(response.status).toBe(200);
			const html = await response.text();
			expect(html).toContain("Register Muse");
			expect(html).toContain("Muse");
			// The operator-domain hash must not consume a muse state.
			const operatorHash = createHash("sha256").update("state-muse").digest("hex");
			expect(store.consumeManifestState(operatorHash, 1001)).toBe(false);
		} finally {
			store.close();
		}
	});

	test("muse callback writes muse-bot-app.* at 0600 and never the operator files", async () => {
		const { dir, store, config } = museFixture();
		try {
			manifestStartResponse(
				{ config, store, now: () => 1000, randomState: () => "state-muse" },
				museBotManifestProfile(config),
			);
			const { calls, fakeFetch } = conversionFetch(67890, "muse");
			const url = new URL(
				"http://127.0.0.1:8796/github/manifest/callback?code=code-muse&state=state-muse",
			);
			const response = await manifestCallbackResponse(url, {
				config,
				store,
				fetch: fakeFetch,
				now: () => 2000,
			});
			expect(response.status).toBe(200);
			expect(await response.text()).toContain("Muse app registered");
			expect(calls).toEqual(["https://api.github.com/app-manifests/code-muse/conversions"]);
			expect(readFileSync(join(dir, "muse-bot-app-webhook-secret"), "utf8")).toBe(
				"webhook-secret-fixture\n",
			);
			expect(readFileSync(join(dir, "muse-bot-app.pem"), "utf8")).toContain("RSA PRIVATE KEY");
			expect(readFileSync(join(dir, "muse-bot-app.json"), "utf8")).toContain("67890");
			expect(statSync(join(dir, "muse-bot-app.pem")).mode & 0o777).toBe(0o600);
			expect(existsSync(join(dir, "github-app.pem"))).toBe(false);
			expect(existsSync(join(dir, "github-app.json"))).toBe(false);
			// The Bot's files are captured for the cutover; this service does not load them.
			expect(loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: dir }).appId).toBeUndefined();
			// Single-use across the shared callback: a replay is refused before any exchange.
			const replay = await manifestCallbackResponse(url, {
				config,
				store,
				fetch: fakeFetch,
				now: () => 2001,
			});
			expect(replay.status).toBe(400);
			expect(calls).toHaveLength(1);
		} finally {
			store.close();
		}
	});

	test("operator and muse flows coexist in one store without cross-consumption", async () => {
		const { dir, store, config } = museFixture();
		try {
			manifestStartResponse({ config, store, now: () => 1000, randomState: () => "state-op" });
			manifestStartResponse(
				{ config, store, now: () => 1000, randomState: () => "state-muse" },
				museBotManifestProfile(config),
			);
			const muse = conversionFetch(67890, "muse");
			const museResponse = await manifestCallbackResponse(
				new URL("http://127.0.0.1:8796/github/manifest/callback?code=code-muse&state=state-muse"),
				{ config, store, fetch: muse.fakeFetch, now: () => 2000 },
			);
			expect(museResponse.status).toBe(200);
			expect(existsSync(join(dir, "muse-bot-app.pem"))).toBe(true);
			expect(existsSync(join(dir, "github-app.pem"))).toBe(false);
			const op = conversionFetch(12345, "ultrathink-by-swc-studio");
			const opResponse = await manifestCallbackResponse(
				new URL("http://127.0.0.1:8796/github/manifest/callback?code=code-op&state=state-op"),
				{ config, store, fetch: op.fakeFetch, now: () => 2001 },
			);
			expect(opResponse.status).toBe(200);
			expect(readFileSync(join(dir, "github-app.json"), "utf8")).toContain("12345");
			expect(readFileSync(join(dir, "muse-bot-app.json"), "utf8")).toContain("67890");
		} finally {
			store.close();
		}
	});
});
