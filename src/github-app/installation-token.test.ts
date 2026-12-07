// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
	createAppJwt,
	InstallationTokenCache,
	requestInstallationToken,
	requestRepoInstallationToken,
	resolveAppConfig,
} from "./installation-token.ts";

/** A throwaway RSA key generated in-test: fixture only, never a real credential. */
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const CONFIG = { appId: "123456", privateKeyPem: PRIVATE_PEM, installationId: "777" };

describe("resolveAppConfig", () => {
	test("reads the identity from env, PEM inline or by path", () => {
		expect(
			resolveAppConfig({
				GITHUB_APP_ID: "1",
				GITHUB_APP_INSTALLATION_ID: "2",
				GITHUB_APP_PRIVATE_KEY: PRIVATE_PEM,
			})?.appId,
		).toBe("1");
		expect(
			resolveAppConfig(
				{
					GITHUB_APP_ID: "1",
					GITHUB_APP_INSTALLATION_ID: "2",
					GITHUB_APP_PRIVATE_KEY_PATH: "/host/key.pem",
				},
				() => PRIVATE_PEM,
			)?.installationId,
		).toBe("2");
	});

	test("fails closed on any missing piece", () => {
		expect(resolveAppConfig({})).toBeUndefined();
		expect(
			resolveAppConfig({ GITHUB_APP_ID: "1", GITHUB_APP_INSTALLATION_ID: "2" }),
		).toBeUndefined();
		expect(
			resolveAppConfig({
				GITHUB_APP_ID: "1",
				GITHUB_APP_INSTALLATION_ID: "2",
				GITHUB_APP_PRIVATE_KEY: "not a pem",
			}),
		).toBeUndefined();
	});
});

describe("createAppJwt", () => {
	test("is an RS256 JWT with iss = App id and a <=10 minute window", () => {
		const jwt = createAppJwt({
			appId: "123456",
			privateKeyPem: PRIVATE_PEM,
			now: () => 1_700_000_000_000,
		});
		const [header = "", payload = "", signature = ""] = jwt.split(".");
		expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
			alg: "RS256",
			typ: "JWT",
		});
		const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
			iss: string;
			iat: number;
			exp: number;
		};
		expect(claims.iss).toBe("123456");
		expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
		expect(signature.length).toBeGreaterThan(100);
	});
});

describe("requestInstallationToken", () => {
	const fakeFetch = (status: number, body: unknown): typeof fetch =>
		(async () =>
			new Response(typeof body === "string" ? body : JSON.stringify(body), {
				status,
			})) as unknown as typeof fetch;

	test("exchanges the JWT for a token and parses expiry", async () => {
		const result = await requestInstallationToken({
			config: CONFIG,
			fetch: fakeFetch(201, { token: "fixture-token", expires_at: "2030-01-01T00:00:00Z" }),
		});
		expect(result.token).toBe("fixture-token");
		expect(result.expiresAt).toBe(Date.parse("2030-01-01T00:00:00Z"));
	});

	test("a non-2xx answer errors with the status and no token material", async () => {
		await expect(
			requestInstallationToken({ config: CONFIG, fetch: fakeFetch(404, "not found here") }),
		).rejects.toThrow("HTTP 404");
	});

	test("a 2xx answer without a token errors rather than inventing one", async () => {
		await expect(
			requestInstallationToken({ config: CONFIG, fetch: fakeFetch(201, { nope: true }) }),
		).rejects.toThrow("no token");
	});
});

describe("InstallationTokenCache", () => {
	test("reuses the token until a minute before expiry, then refreshes", async () => {
		let now = 0;
		let minted = 0;
		const cache = new InstallationTokenCache(
			async () => ({ token: `tok-${++minted}`, expiresAt: 600_000 }),
			() => now,
		);
		expect(await cache.get()).toBe("tok-1");
		now = 500_000;
		expect(await cache.get()).toBe("tok-1");
		now = 550_000;
		expect(await cache.get()).toBe("tok-2");
	});
});

describe("requestRepoInstallationToken", () => {
	test("resolves the repo installation, then mints against its id", async () => {
		const urls: string[] = [];
		const fetchMock = (async (url: string | URL) => {
			urls.push(String(url));
			if (String(url).endsWith("/installation")) {
				return new Response(JSON.stringify({ id: 4242 }), { status: 200 });
			}
			return new Response(
				JSON.stringify({ token: "fixture-token", expires_at: "2030-01-01T00:00:00Z" }),
				{ status: 201 },
			);
		}) as unknown as typeof fetch;
		const minted = await requestRepoInstallationToken({
			appId: "123456",
			privateKeyPem: PRIVATE_PEM,
			repo: "acme/app",
			fetch: fetchMock,
		});
		expect(minted.token).toBe("fixture-token");
		expect(urls).toEqual([
			"https://api.github.com/repos/acme/app/installation",
			"https://api.github.com/app/installations/4242/access_tokens",
		]);
	});

	test("a missing installation fails with the HTTP status, never a token", async () => {
		const fetchMock = (async () =>
			new Response("no installation here", { status: 404 })) as unknown as typeof fetch;
		await expect(
			requestRepoInstallationToken({
				appId: "123456",
				privateKeyPem: PRIVATE_PEM,
				repo: "acme/app",
				fetch: fetchMock,
			}),
		).rejects.toThrow("installation lookup failed (HTTP 404)");
	});
});
