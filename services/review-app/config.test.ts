// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewConfigError, loadReviewConfig } from "./config.ts";

function stateDir(): string {
	return mkdtempSync(join(tmpdir(), "review-config-"));
}

describe("loadReviewConfig", () => {
	test("defaults to off, loopback 8796, unregistered", () => {
		const config = loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: stateDir() });
		expect(config.mode).toBe("off");
		expect(config.host).toBe("127.0.0.1");
		expect(config.port).toBe(8796);
		expect(config.publicOrigin).toBe("https://review.swcstudio.space");
		expect(config.registered).toBe(false);
		expect(config.webhookSecret).toBeUndefined();
	});

	test("invalid mode, port, origin, and App id are named without echoing a value", () => {
		for (const env of [
			{ ULTRATHINK_REVIEW_MODE: "loud" },
			{ ULTRATHINK_REVIEW_PORT: "80" },
			{ ULTRATHINK_REVIEW_PUBLIC_ORIGIN: "http://example.com" },
			{ ULTRATHINK_REVIEW_PUBLIC_ORIGIN: "https://example.com/path" },
			{ GITHUB_APP_ID: "12x" },
			{ GITHUB_APP_OWNER_KIND: "team" },
		]) {
			expect(() => loadReviewConfig(env)).toThrow(ReviewConfigError);
		}
	});

	test("state-dir credential files register the app on the next load", () => {
		const dir = stateDir();
		writeFileSync(join(dir, "github-app.pem"), "pem-fixture\n");
		writeFileSync(join(dir, "github-app-webhook-secret"), "webhook-secret-fixture\n");
		writeFileSync(
			join(dir, "github-app.json"),
			JSON.stringify({ id: 12345, clientId: "Iv1.fixture", slug: "ultrathink-by-swc-studio" }),
		);
		const config = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: dir,
			ULTRATHINK_REVIEW_MODE: "shadow",
		});
		expect(config.registered).toBe(true);
		expect(config.appId).toBe(12345);
		expect(config.clientId).toBe("Iv1.fixture");
		expect(config.appSlug).toBe("ultrathink-by-swc-studio");
		expect(config.webhookSecret).toBe("webhook-secret-fixture");
		expect(config.dbPath).toBe(join(dir, "review.sqlite"));
	});

	test("an env-named credential path that is missing fails fast", () => {
		expect(() =>
			loadReviewConfig({ GITHUB_APP_WEBHOOK_SECRET_PATH: join(stateDir(), "missing") }),
		).toThrow("GITHUB_APP_WEBHOOK_SECRET_PATH");
	});

	test("env identity wins over the state-dir credentials file", () => {
		const dir = stateDir();
		writeFileSync(join(dir, "github-app.json"), JSON.stringify({ id: 1, clientId: "stored" }));
		const config = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: dir,
			GITHUB_APP_ID: "222",
			GITHUB_APP_CLIENT_ID: "from-env",
		});
		expect(config.appId).toBe(222);
		expect(config.clientId).toBe("from-env");
	});
});
