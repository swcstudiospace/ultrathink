// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { TOKEN_ROLES, createAppJwt, createTokenBroker } from "./app-auth.ts";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const NOW = 1_700_000_000_000;

function decodePart(part: string): Record<string, unknown> {
	return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("createAppJwt", () => {
	test("signs RS256 claims with a 60 s backdated iat and a 9 minute expiry", () => {
		const jwt = createAppJwt({ clientId: "Iv1.fixture", privateKeyPem, now: NOW });
		const [header, payload, signature] = jwt.split(".") as [string, string, string];
		expect(decodePart(header)).toEqual({ alg: "RS256", typ: "JWT" });
		const claims = decodePart(payload);
		expect(claims.iss).toBe("Iv1.fixture");
		expect(claims.iat).toBe(Math.floor(NOW / 1000) - 60);
		expect(claims.exp).toBe(Math.floor(NOW / 1000) + 540);
		const verifier = createVerify("RSA-SHA256");
		verifier.update(`${header}.${payload}`);
		verifier.end();
		expect(verifier.verify(publicKey, Buffer.from(signature, "base64url"))).toBe(true);
	});
});

describe("createTokenBroker", () => {
	test("mints a downscoped token, caches it, and refreshes inside the early window", async () => {
		let calls = 0;
		let seenBody: Record<string, unknown> = {};
		let seenAuth = "";
		const fakeFetch = (async (_url: string, init?: RequestInit) => {
			calls += 1;
			seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			seenAuth = new Headers(init?.headers).get("authorization") ?? "";
			return new Response(
				JSON.stringify({
					token: `token-${calls}`,
					expires_at: new Date(NOW + 60 * 60 * 1000).toISOString(),
					permissions: { contents: "read", pull_requests: "read", checks: "read" },
				}),
				{ status: 201, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		let clock = NOW;
		const broker = createTokenBroker({
			appId: 12345,
			clientId: "Iv1.fixture",
			privateKeyPem,
			fetch: fakeFetch,
			now: () => clock,
		});
		const first = await broker.mint({ installationId: 7, repositoryId: 42, role: "ingestion" });
		const second = await broker.mint({ installationId: 7, repositoryId: 42, role: "ingestion" });
		expect(first.token).toBe("token-1");
		expect(second.token).toBe("token-1");
		expect(calls).toBe(1);
		expect(seenAuth.startsWith("Bearer ")).toBe(true);
		expect(seenBody).toEqual({
			repository_ids: [42],
			permissions: { contents: "read", pull_requests: "read", checks: "read" },
		});
		// Inside the 5-minute early-refresh window, the next mint refetches.
		clock = NOW + 56 * 60 * 1000;
		const third = await broker.mint({ installationId: 7, repositoryId: 42, role: "ingestion" });
		expect(third.token).toBe("token-2");
		expect(calls).toBe(2);
	});

	test("execution roles stay read-only; write roles are separated by surface", () => {
		for (const permissions of [TOKEN_ROLES.ingestion, TOKEN_ROLES.reviewWorker]) {
			expect(Object.values(permissions)).not.toContain("write");
		}
		expect(TOKEN_ROLES.reviewWorker).not.toHaveProperty("checks");
		expect(TOKEN_ROLES.publisher).toEqual({
			contents: "read",
			pull_requests: "write",
			checks: "write",
		});
		expect(TOKEN_ROLES.fixer).toEqual({ contents: "write", pull_requests: "read" });
		expect(TOKEN_ROLES.merger).toEqual({
			contents: "write",
			pull_requests: "write",
			checks: "read",
		});
		// The Bot-broker session-lane writers: work orders create plain issues
		// (issues write suffices); KB packs comment on pull requests, which for
		// an App token rides on pull_requests write (PR #467's 403, app-auth.ts).
		expect(TOKEN_ROLES.workOrder).toEqual({ issues: "write", pull_requests: "read" });
		expect(TOKEN_ROLES.kbPack).toEqual({ issues: "write", pull_requests: "write" });
		// No single role can both move a branch and judge it.
		for (const permissions of Object.values(TOKEN_ROLES)) {
			expect(permissions).not.toMatchObject({ contents: "write", checks: "write" });
		}
	});

	test("lists every page of installations and leaves out suspended ones", async () => {
		const pages = [
			Array.from({ length: 100 }, (_, index) => ({ id: index + 1, suspended_at: null })),
			[
				{ id: 500, suspended_at: "2026-01-01T00:00:00Z" },
				{ id: 501, suspended_at: null },
			],
		];
		const seen: string[] = [];
		const broker = createTokenBroker({
			appId: 12345,
			privateKeyPem,
			fetch: (async (url: string, init?: RequestInit) => {
				seen.push(new URL(url).searchParams.get("page") ?? "");
				expect(new Headers(init?.headers).get("authorization")).toStartWith("Bearer ");
				return Response.json(pages[seen.length - 1]);
			}) as unknown as typeof fetch,
			now: () => NOW,
		});
		const ids = await broker.listInstallations();
		expect(ids).toHaveLength(101);
		expect(ids.at(-1)).toBe(501);
		expect(seen).toEqual(["1", "2"]);
	});

	test("a failed mint names only the status, never the response body", async () => {
		const broker = createTokenBroker({
			appId: 12345,
			privateKeyPem,
			fetch: (async () =>
				new Response("secret-body-canary", { status: 401 })) as unknown as typeof fetch,
			now: () => NOW,
		});
		await expect(
			broker.mint({ installationId: 7, repositoryId: 42, role: "ingestion" }),
		).rejects.toThrow("installation token mint failed (401)");
		await expect(
			broker.mint({ installationId: 7, repositoryId: 42, role: "ingestion" }),
		).rejects.not.toThrow("canary");
	});
});
