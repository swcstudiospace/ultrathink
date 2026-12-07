// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewConfigError, SUBSTRATE_TOKEN_FILE, loadReviewConfig } from "./config.ts";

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

describe("BYO credential lanes", () => {
	test("no BYO material boots unregistered with a named reason", () => {
		const config = loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: stateDir() });
		expect(config.byo.lane).toBe("unregistered");
		expect(config.byo.reason).toContain("no-byo-material");
		expect(config.byo.authDir).toBeUndefined();
		expect(config.byo.apiKey).toBeUndefined();
	});

	test("both BYO lanes set fails closed to neutral-skip with a named reason and no secret stored", () => {
		const config = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: stateDir(),
			ULTRATHINK_MUSE_AUTH_DIR: "auth-dir-canary-value",
			ULTRATHINK_MUSE_API_KEY: "api-key-canary-value",
		});
		expect(config.byo.lane).toBe("unregistered");
		expect(config.byo.reason).toContain("both-byo-lanes-set");
		expect(config.byo.reason).toContain("ULTRATHINK_MUSE_AUTH_DIR");
		expect(config.byo.reason).toContain("ULTRATHINK_MUSE_API_KEY");
		expect(config.byo.reason).not.toContain("auth-dir-canary-value");
		expect(config.byo.reason).not.toContain("api-key-canary-value");
		expect(config.byo.authDir).toBeUndefined();
		expect(config.byo.apiKey).toBeUndefined();
	});

	test("auth-dir lane loads the installing user's directory; a missing dir neutral-skips without throwing", () => {
		const dir = stateDir();
		const config = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: stateDir(),
			ULTRATHINK_MUSE_AUTH_DIR: dir,
		});
		expect(config.byo.lane).toBe("auth_dir");
		expect(config.byo.authDir).toBe(dir);
		expect(config.byo.reason).toContain("auth-dir-lane");
		const missing = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: stateDir(),
			ULTRATHINK_MUSE_AUTH_DIR: join(dir, "no-such-dir"),
		});
		expect(missing.byo.lane).toBe("unregistered");
		expect(missing.byo.reason).toContain("auth-dir-unavailable");
		expect(missing.byo.reason).toContain("ULTRATHINK_MUSE_AUTH_DIR");
		expect(missing.byo.authDir).toBeUndefined();
	});

	test("api-key lane loads and no failure echoes the key", () => {
		const canary = "byo-api-key-canary-9f8e7d";
		const config = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: stateDir(),
			ULTRATHINK_MUSE_API_KEY: canary,
		});
		expect(config.byo.lane).toBe("api_key");
		expect(config.byo.reason).toContain("api-key-lane");
		try {
			loadReviewConfig({
				ULTRATHINK_REVIEW_STATE_DIR: stateDir(),
				ULTRATHINK_MUSE_API_KEY: canary,
				ULTRATHINK_REVIEW_MAX_ROUNDS: "bogus",
			});
			expect.unreachable("a malformed budget key must throw");
		} catch (error) {
			expect(error).toBeInstanceOf(ReviewConfigError);
			expect((error as Error).message).toContain("ULTRATHINK_REVIEW_MAX_ROUNDS");
			expect((error as Error).message).not.toContain(canary);
			expect(String(error)).not.toContain(canary);
		}
	});
});

describe("server budget keys", () => {
	test("budgets default to 10/100/500 and accept operator values", () => {
		const defaults = loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: stateDir() });
		expect(defaults.maxRounds).toBe(10);
		expect(defaults.maxInvocationsPerPr).toBe(100);
		expect(defaults.maxInvocationsPerDay).toBe(500);
		const custom = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: stateDir(),
			ULTRATHINK_REVIEW_MAX_ROUNDS: "5",
			ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR: "20",
			ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_DAY: "50",
		});
		expect(custom.maxRounds).toBe(5);
		expect(custom.maxInvocationsPerPr).toBe(20);
		expect(custom.maxInvocationsPerDay).toBe(50);
	});

	test("malformed budgets fail fast naming the variable", () => {
		const cases: [Record<string, string>, string][] = [
			[{ ULTRATHINK_REVIEW_MAX_ROUNDS: "bogus" }, "ULTRATHINK_REVIEW_MAX_ROUNDS"],
			[{ ULTRATHINK_REVIEW_MAX_ROUNDS: "0" }, "ULTRATHINK_REVIEW_MAX_ROUNDS"],
			[
				{ ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR: "-3" },
				"ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR",
			],
			[
				{ ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_DAY: "12x" },
				"ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_DAY",
			],
		];
		for (const [env, name] of cases) {
			try {
				loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: stateDir(), ...env });
				expect.unreachable(`budget ${name} must throw`);
			} catch (error) {
				expect(error).toBeInstanceOf(ReviewConfigError);
				expect((error as Error).message).toContain(name);
			}
		}
	});
});

describe("work-order emission config (DESIGN §7 step 2)", () => {
	test("substrate defaults to the loopback MCP endpoint with no token and no bot identity", () => {
		const config = loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: stateDir() });
		expect(config.substrate.url).toBe("http://127.0.0.1:7410/mcp");
		expect(config.substrate.token).toBeUndefined();
		expect(config.museBot).toBeUndefined();
	});

	test("the substrate token file presents the first element of a rotation pair", () => {
		const dir = stateDir();
		writeFileSync(join(dir, SUBSTRATE_TOKEN_FILE), "first-token,second-token\n");
		const config = loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: dir });
		expect(config.substrate.token).toBe("first-token");
	});

	test("a non-http substrate URL fails fast", () => {
		expect(() =>
			loadReviewConfig({
				ULTRATHINK_REVIEW_STATE_DIR: stateDir(),
				ULTRATHINK_REVIEW_SUBSTRATE_URL: "ftp://example.invalid/mcp",
			}),
		).toThrow(ReviewConfigError);
	});

	test("the Muse Bot identity loads from its state-dir files when both are present", () => {
		const dir = stateDir();
		writeFileSync(
			join(dir, "muse-bot-app.json"),
			JSON.stringify({ id: 6102545, clientId: "Iv23.fixture" }),
		);
		writeFileSync(join(dir, "muse-bot-app.pem"), "pem-fixture");
		const config = loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: dir });
		expect(config.museBot).toEqual({
			appId: 6102545,
			clientId: "Iv23.fixture",
			privateKeyPath: join(dir, "muse-bot-app.pem"),
		});
	});

	test("a malformed Muse Bot credentials file degrades to no fallback, never a boot failure", () => {
		const dir = stateDir();
		writeFileSync(join(dir, "muse-bot-app.json"), "{not json");
		writeFileSync(join(dir, "muse-bot-app.pem"), "pem-fixture");
		const config = loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: dir });
		expect(config.museBot).toBeUndefined();
	});

	test("a Muse Bot identity without its key file stays unloaded", () => {
		const dir = stateDir();
		writeFileSync(join(dir, "muse-bot-app.json"), JSON.stringify({ id: 6102545 }));
		const config = loadReviewConfig({ ULTRATHINK_REVIEW_STATE_DIR: dir });
		expect(config.museBot).toBeUndefined();
	});
});
