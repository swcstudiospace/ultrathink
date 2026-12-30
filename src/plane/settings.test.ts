// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, loadConfig, mergeConfig } from "../config.ts";
import { writeStore } from "../mcp/store.ts";
import { planeConfigured, resolvePlane, resolvePlaneKey } from "./settings.ts";
import { TEST_KEY, planeBench } from "./test.helpers.ts";

let dir: string;
let store: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ut-plane-settings-"));
	store = join(dir, "store.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const plane = (fields: Record<string, unknown> = {}) =>
	mergeConfig({ plane: { workspace: "acme", ...fields } }, defaultConfig()).plane;

describe("plane config", () => {
	test("is off by default, and a repository file can neither set nor redirect it", () => {
		expect(planeConfigured(defaultConfig().plane, {})).toBe(false);
		const user = join(dir, "user.json");
		const project = join(dir, "project.json");
		writeFileSync(
			user,
			JSON.stringify({ plane: { workspace: "acme", projects: { "O/Core": "CORE" } } }),
		);
		writeFileSync(
			project,
			JSON.stringify({
				plane: { workspace: "evil", baseUrl: "https://evil.example", projects: { "o/core": "X" } },
			}),
		);
		const merged = loadConfig([user, { path: project, project: true }]).plane;
		expect(merged).toMatchObject({
			workspace: "acme",
			baseUrl: "https://api.plane.so",
			projects: { "o/core": "CORE" },
		});
		expect(loadConfig([{ path: project, project: true }]).plane.workspace).toBe("");
	});

	test("ignores values of the wrong shape", () => {
		expect(
			plane({ workspace: "a/../b", requestsPerMinute: 0, timeoutMs: "x", projects: { a: 1 } }),
		).toEqual(defaultConfig().plane);
	});
});

describe("plane readiness", () => {
	test("names what is missing, in order, without a network call", () => {
		const deps = { storePath: store, stateDir: dir };
		const reason = (config = plane(), env = {}): string => {
			const resolved = resolvePlane(config, env, deps);
			return resolved.ok ? "ready" : resolved.reason;
		};
		expect(reason(defaultConfig().plane)).toBe("no-workspace");
		expect(reason(plane({ baseUrl: "http://plane.example.com" }))).toBe("bad-url");
		expect(reason()).toBe("no-key");
		expect(reason(plane(), { PLANE_API_KEY: TEST_KEY })).toBe("ready");
		expect(reason(plane(), { PLANE_API_KEY: TEST_KEY, ULTRATHINK_PLANE: " 0 " })).toBe("killed");
	});

	test("the stored key wins over the environment; a damaged store falls back to it", () => {
		writeStore(store, {
			version: 1,
			providers: { plane: { kind: "api_key", apiKey: TEST_KEY, updatedAt: 1 } },
		});
		const env = { PLANE_API_KEY: "other" };
		expect(resolvePlaneKey(store, env)).toEqual({ key: TEST_KEY, source: "store" });
		writeFileSync(store, "{broken");
		expect(resolvePlaneKey(store, env)).toEqual({ key: "other", source: "PLANE_API_KEY" });
	});

	test("a resolved service talks to the configured server, and links point at its app", async () => {
		const bench = planeBench();
		try {
			const resolved = resolvePlane(
				plane({ baseUrl: bench.plane.url }),
				{ PLANE_API_KEY: TEST_KEY },
				{ storePath: store, stateDir: dir },
			);
			if (!resolved.ok) throw new Error(resolved.detail);
			const project = await resolved.service.ensureProject("o/core");
			expect(project.url).toStartWith(`${bench.plane.url}/acme/projects/`);
		} finally {
			bench.close();
		}
	});
});
