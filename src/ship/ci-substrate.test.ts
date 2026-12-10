// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	ciSessionId,
	closeCiSession,
	registerCiSession,
	type CiSubstrateFetchFn,
	type CiSubstrateFetchInit,
} from "./ci-substrate.ts";

const TOKEN = "substrate-token-canary-9876";
const NOW = new Date("2026-12-10T12:00:00.000Z");

interface RecordedCall {
	url: string;
	init: CiSubstrateFetchInit;
}

function recordingFetch(status = 202): { calls: RecordedCall[]; fetchFn: CiSubstrateFetchFn } {
	const calls: RecordedCall[] = [];
	const fetchFn: CiSubstrateFetchFn = async (url, init) => {
		calls.push({ url, init });
		return { ok: status >= 200 && status < 300, status, body: null };
	};
	return { calls, fetchFn };
}

const BASE = {
	repo: "acme/widgets",
	prNumber: 42,
	headSha: "0123456789abcdef0123456789abcdef01234567",
	runId: "run-123",
	now: NOW,
};

describe("registerCiSession", () => {
	test("posts the real /events session.start shape to the substrate base", async () => {
		const { calls, fetchFn } = recordingFetch();
		const result = await registerCiSession({
			...BASE,
			url: "https://substrate.test/",
			fetchFn,
			env: {},
		});
		expect(result).toEqual({ registered: true });
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(call.url).toBe("https://substrate.test/events");
		expect(call.init.method).toBe("POST");
		expect(call.init.headers["content-type"]).toBe("application/json");
		expect(call.init.headers.authorization).toBeUndefined();
		expect(call.init.signal).toBeInstanceOf(AbortSignal);
		const body = JSON.parse(call.init.body) as Record<string, unknown>;
		expect(body.kind).toBe("session.start");
		expect(body.session_id).toBe("ci:run-123");
		expect(body.repo).toBe("acme/widgets");
		expect(String(body.summary)).toContain("acme/widgets#42");
		expect(body.payload).toMatchObject({
			ultrathink_ci: true,
			host: "ultrathink-ci",
			pr_number: 42,
			head_sha: BASE.headSha,
			run_id: "run-123",
			registered_at: NOW.toISOString(),
		});
	});

	test("reads SUBSTRATE_URL from env when no url is passed, and sends the bearer only as a header", async () => {
		const { calls, fetchFn } = recordingFetch();
		const result = await registerCiSession({
			...BASE,
			fetchFn,
			env: { SUBSTRATE_URL: "https://env.test", SUBSTRATE_TOKEN: TOKEN },
		});
		expect(result.registered).toBe(true);
		expect(calls[0]?.url).toBe("https://env.test/events");
		expect(calls[0]?.init.headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect(calls[0]?.init.body).not.toContain(TOKEN);
	});

	test("fails open with a typed reason and no request when the URL is missing", async () => {
		const fetchFn: CiSubstrateFetchFn = async () => {
			throw new Error("must not be called");
		};
		await expect(registerCiSession({ ...BASE, fetchFn, env: {} })).resolves.toEqual({
			registered: false,
			reason: "no-substrate-url",
		});
	});

	test("fails open on a 500 with the status in the reason", async () => {
		const { fetchFn } = recordingFetch(500);
		await expect(
			registerCiSession({ ...BASE, url: "https://substrate.test", fetchFn, env: {} }),
		).resolves.toEqual({
			registered: false,
			reason: "substrate-http-500",
		});
	});

	test("fails open on timeout with a typed reason", async () => {
		const fetchFn: CiSubstrateFetchFn = async () => {
			throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
		};
		await expect(
			registerCiSession({ ...BASE, url: "https://substrate.test", fetchFn, env: {} }),
		).resolves.toEqual({
			registered: false,
			reason: "substrate-timeout",
		});
	});

	test("fails open on a network throw and redacts the token from the reason", async () => {
		const fetchFn: CiSubstrateFetchFn = async () => {
			throw new Error(`connect failed using Bearer ${TOKEN} at dawn`);
		};
		const result = await registerCiSession({
			...BASE,
			url: "https://substrate.test",
			fetchFn,
			env: { SUBSTRATE_TOKEN: TOKEN },
		});
		expect(result.registered).toBe(false);
		expect(result.reason).toContain("substrate-request-failed");
		expect(result.reason).not.toContain(TOKEN);
	});

	test("fails open on a non-string throw and on an unusable URL", async () => {
		const throwing: CiSubstrateFetchFn = async () => {
			// eslint-disable-next-line no-throw-literal
			throw "boom";
		};
		const failed = await registerCiSession({
			...BASE,
			url: "https://substrate.test",
			fetchFn: throwing,
			env: {},
		});
		expect(failed.registered).toBe(false);
		await expect(
			registerCiSession({ ...BASE, url: "ftp://substrate.test", fetchFn: throwing, env: {} }),
		).resolves.toEqual({ registered: false, reason: "invalid-substrate-url" });
		await expect(
			registerCiSession({
				...BASE,
				url: "https://user:pw@substrate.test",
				fetchFn: throwing,
				env: {},
			}),
		).resolves.toEqual({ registered: false, reason: "invalid-substrate-url" });
	});
});

describe("closeCiSession", () => {
	test("posts session.end under the same ci:<runId> session id", async () => {
		const { calls, fetchFn } = recordingFetch();
		const result = await closeCiSession({
			...BASE,
			url: "https://substrate.test",
			fetchFn,
			env: {},
		});
		expect(result).toEqual({ closed: true });
		const body = JSON.parse(calls[0]?.init.body ?? "{}") as Record<string, unknown>;
		expect(body.kind).toBe("session.end");
		expect(body.session_id).toBe(ciSessionId(BASE.runId));
		expect(body.payload).toMatchObject({ ended_at: NOW.toISOString() });
	});

	test("is best-effort: failures resolve closed:false instead of throwing", async () => {
		const { fetchFn } = recordingFetch(503);
		await expect(
			closeCiSession({ ...BASE, url: "https://substrate.test", fetchFn, env: {} }),
		).resolves.toEqual({
			closed: false,
			reason: "substrate-http-503",
		});
		await expect(closeCiSession({ ...BASE, env: {} })).resolves.toEqual({
			closed: false,
			reason: "no-substrate-url",
		});
	});
});

describe("ciSessionId", () => {
	test("is the deterministic ci:<runId>", () => {
		expect(ciSessionId("run-123")).toBe("ci:run-123");
	});
});
