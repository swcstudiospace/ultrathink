// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseMcpEndpoint,
	readInitReviewerFile,
	readMcpEndpointFile,
	shipReviewerForInit,
	validateInitReviewer,
	validateMcpUrl,
	waitForMcpEndpoint,
	writeInitReviewerFile,
	writeMcpEndpointFile,
} from "./providers.ts";

describe("validateMcpUrl", () => {
	test("accepts http(s) urls and trims a trailing slash", () => {
		expect(validateMcpUrl("https://example.com/mcp")).toEqual({
			ok: true,
			url: "https://example.com/mcp",
		});
		expect(validateMcpUrl("http://localhost:3000/mcp/")).toEqual({
			ok: true,
			url: "http://localhost:3000/mcp",
		});
	});

	test("refuses with named reasons", () => {
		expect(validateMcpUrl("")).toEqual({ ok: false, reason: "empty" });
		expect(validateMcpUrl("not a url")).toEqual({ ok: false, reason: "invalid-url" });
		expect(validateMcpUrl("ftp://example.com/x")).toEqual({
			ok: false,
			reason: "unsupported-protocol",
		});
	});
});

describe("parseMcpEndpoint", () => {
	test("local selects the relay, any case", () => {
		expect(parseMcpEndpoint("local")).toEqual({ ok: true, endpoint: { kind: "local" } });
		expect(parseMcpEndpoint(" LOCAL ")).toEqual({ ok: true, endpoint: { kind: "local" } });
	});

	test("a url selects the remote endpoint", () => {
		expect(parseMcpEndpoint("https://example.com/mcp")).toEqual({
			ok: true,
			endpoint: { kind: "url", url: "https://example.com/mcp" },
		});
	});

	test("anything else is refused with a named reason", () => {
		expect(parseMcpEndpoint("bogus")).toEqual({ ok: false, reason: "invalid-url" });
		expect(parseMcpEndpoint("ftp://example.com/x")).toEqual({
			ok: false,
			reason: "unsupported-protocol",
		});
	});
});

describe("validateInitReviewer", () => {
	test("accepts the four init choices, case-insensitive", () => {
		expect(validateInitReviewer("greptile")).toEqual({ ok: true, reviewer: "greptile" });
		expect(validateInitReviewer("MUSE")).toEqual({ ok: true, reviewer: "muse" });
		expect(validateInitReviewer("skip")).toEqual({ ok: true, reviewer: "skip" });
	});

	test("refuses with named reasons", () => {
		expect(validateInitReviewer("")).toEqual({ ok: false, reason: "empty" });
		expect(validateInitReviewer("jit")).toEqual({ ok: false, reason: "unknown-reviewer" });
	});

	test("skip persists as none", () => {
		expect(shipReviewerForInit("skip")).toBe("none");
		expect(shipReviewerForInit("muse")).toBe("muse");
	});
});

describe("waitForMcpEndpoint", () => {
	const immediate = async (): Promise<void> => undefined;

	test("succeeds after transient failures and counts attempts", async () => {
		let calls = 0;
		const flaky = (async () => {
			calls += 1;
			if (calls < 3) throw new Error("connect ECONNREFUSED");
			return { ok: true, status: 200 };
		}) as unknown as typeof fetch;
		const result = await waitForMcpEndpoint("https://example.com/mcp", {
			fetch: flaky,
			sleep: immediate,
			attempts: 5,
			delayMs: 0,
		});
		expect(result).toEqual({ ok: true, attempts: 3 });
	});

	test("a non-ok HTTP status still counts as reachable", async () => {
		const answered = (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
		const result = await waitForMcpEndpoint("https://example.com/mcp", {
			fetch: answered,
			sleep: immediate,
			attempts: 2,
			delayMs: 0,
		});
		expect(result).toEqual({ ok: true, attempts: 1 });
	});

	test("confirm-timeout path: a hanging endpoint times out with a bounded attempt count", async () => {
		const hanging = ((_url: string, init?: { signal?: AbortSignal }) =>
			new Promise((_, reject) => {
				init?.signal?.addEventListener("abort", () => {
					const error = new Error("aborted");
					error.name = "AbortError";
					reject(error);
				});
			})) as unknown as typeof fetch;
		const result = await waitForMcpEndpoint("https://example.com/mcp", {
			fetch: hanging,
			sleep: immediate,
			attempts: 2,
			delayMs: 0,
			timeoutMs: 10,
		});
		expect(result).toEqual({ ok: false, reason: "timeout", attempts: 2 });
	});

	test("transport failures give up as unreachable", async () => {
		const refused = (async () => {
			throw new Error("connect ECONNREFUSED");
		}) as unknown as typeof fetch;
		const result = await waitForMcpEndpoint("https://example.com/mcp", {
			fetch: refused,
			sleep: immediate,
			attempts: 2,
			delayMs: 0,
			timeoutMs: 10,
		});
		expect(result).toEqual({ ok: false, reason: "unreachable", attempts: 2 });
	});
});

describe("init config files", () => {
	let dir: string;
	let path: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ut-providers-init-"));
		path = join(dir, "config.json");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("endpoint round-trips and re-runs write nothing", () => {
		expect(writeMcpEndpointFile(path, { kind: "url", url: "https://example.com/mcp/" })).toEqual({
			path,
			unchanged: false,
		});
		expect(readMcpEndpointFile(path)).toEqual({ kind: "url", url: "https://example.com/mcp" });
		const before = readFileSync(path, "utf8");
		expect(writeMcpEndpointFile(path, { kind: "url", url: "https://example.com/mcp" })).toEqual({
			path,
			unchanged: true,
		});
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	test("reviewer skip persists as none and re-runs write nothing", () => {
		expect(writeInitReviewerFile(path, "skip")).toEqual({ path, unchanged: false });
		expect(readInitReviewerFile(path)).toBe("none");
		const before = readFileSync(path, "utf8");
		expect(writeInitReviewerFile(path, "skip")).toEqual({ path, unchanged: true });
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	test("invalid stored shapes read as absent", () => {
		writeFileSync(path, `${JSON.stringify({ mcp: { endpoint: { kind: "url" } }, ship: {} })}\n`);
		expect(readMcpEndpointFile(path)).toBeUndefined();
		expect(readInitReviewerFile(path)).toBeUndefined();
	});

	test("written files carry only the intended keys, no secret-shaped bytes", () => {
		writeMcpEndpointFile(path, { kind: "url", url: "https://example.com/mcp" });
		writeInitReviewerFile(path, "muse");
		const text = readFileSync(path, "utf8");
		expect(text).not.toContain("sk-ant-");
		expect(text).not.toContain("lin_api_");
		expect(JSON.parse(text)).toEqual({
			mcp: { endpoint: { kind: "url", url: "https://example.com/mcp" } },
			ship: { reviewer: "muse" },
		});
	});
});
