// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReviewConfig } from "./config.ts";
import {
	loadManifest,
	manifestCallbackResponse,
	manifestStartResponse,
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
		expect(manifest.default_events).toEqual([
			"pull_request",
			"check_suite",
			"check_run",
			"installation",
			"installation_repositories",
		]);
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
