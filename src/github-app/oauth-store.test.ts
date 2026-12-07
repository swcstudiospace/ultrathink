// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	adoptAuthorMuseToken,
	createMuseOAuthStore,
	resolveMuseOAuthToken,
} from "./oauth-store.ts";

/** Fixture-only token: never a real credential, never leaves the test. */
const TOKEN = "fixture-oauth-token";

function freshStore() {
	const dir = mkdtempSync(join(tmpdir(), "ut-oauth-"));
	return { dir, store: createMuseOAuthStore(dir) };
}

describe("createMuseOAuthStore", () => {
	test("round-trips a token per login, case-insensitively", () => {
		const { store } = freshStore();
		expect(store.get("OctoCat")).toBeUndefined();
		expect(store.set("OctoCat", TOKEN)).toBe(true);
		expect(store.get("octocat")).toBe(TOKEN);
		expect(store.has("OCTOCAT")).toBe(true);
		expect(store.remove("octocat")).toBe(true);
		expect(store.get("octocat")).toBeUndefined();
	});

	test("token files are 0600", () => {
		const { dir, store } = freshStore();
		store.set("octocat", TOKEN);
		expect(statSync(join(dir, "octocat.token")).mode & 0o777).toBe(0o600);
	});

	test("rejects logins that are not GitHub logins and empty tokens", () => {
		const { store } = freshStore();
		expect(store.set("../escape", TOKEN)).toBe(false);
		expect(store.set("a/b", TOKEN)).toBe(false);
		expect(store.set("octocat", "  ")).toBe(false);
		expect(store.get("../escape")).toBeUndefined();
	});
});

describe("resolveMuseOAuthToken", () => {
	test("the user's own token wins over the shared one", () => {
		const { store } = freshStore();
		store.set("octocat", TOKEN);
		expect(
			resolveMuseOAuthToken({ login: "octocat", store, env: { MUSE_OAUTH_TOKEN: "shared" } }),
		).toEqual({ token: TOKEN, source: "user" });
	});

	test("falls back to the shared token, then to nothing", () => {
		const { store } = freshStore();
		expect(
			resolveMuseOAuthToken({ login: "ghost", store, env: { MUSE_OAUTH_TOKEN: "shared" } }),
		).toEqual({ token: "shared", source: "shared" });
		expect(resolveMuseOAuthToken({ login: "ghost", store, env: {} })).toBeUndefined();
	});
});

describe("adoptAuthorMuseToken", () => {
	test("adopts the PR author's enrolled token when the env has none", () => {
		const { dir } = freshStore();
		createMuseOAuthStore(dir).set("octocat", TOKEN);
		const env: Record<string, string | undefined> = { ULTRATHINK_APP_OAUTH_DIR: dir };
		expect(adoptAuthorMuseToken({ env, login: "octocat" })).toBe("user");
		expect(env.MUSE_OAUTH_TOKEN).toBe(TOKEN);
	});

	test("leaves an existing env token alone and reports shared", () => {
		const env: Record<string, string | undefined> = { MUSE_OAUTH_TOKEN: "shared" };
		expect(adoptAuthorMuseToken({ env, login: "octocat" })).toBe("shared");
		expect(env.MUSE_OAUTH_TOKEN).toBe("shared");
	});

	test("no store configured and no env token resolves to undefined", () => {
		expect(adoptAuthorMuseToken({ env: {}, login: "octocat" })).toBeUndefined();
	});
});
