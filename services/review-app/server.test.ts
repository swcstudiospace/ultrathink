// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReviewConfig } from "./config.ts";
import { createReviewApp } from "./server.ts";
import { openReviewStore } from "./store.ts";

function app() {
	const dir = mkdtempSync(join(tmpdir(), "review-server-"));
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ name: "Ultrathink by SWC Studio" }));
	const store = openReviewStore(join(dir, "review.sqlite"));
	const config = loadReviewConfig({
		ULTRATHINK_REVIEW_STATE_DIR: dir,
		ULTRATHINK_REVIEW_MANIFEST_PATH: join(dir, "manifest.json"),
	});
	return { app: createReviewApp({ config, store }), store };
}

describe("review app routes", () => {
	test("health reports mode, registration, and counts without a socket", async () => {
		const { app: reviewApp, store } = app();
		try {
			const response = await reviewApp.fetch(new Request("http://127.0.0.1:8796/healthz"));
			expect(response.status).toBe(200);
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			expect(await response.json()).toMatchObject({
				status: "ok",
				mode: "off",
				registered: false,
				deliveries: 0,
			});
		} finally {
			reviewApp.close();
		}
		expect(store.counts).toBeDefined();
	});

	test("only the enumerated routes answer; everything else is 404", async () => {
		const { app: reviewApp } = app();
		try {
			for (const [method, path] of [
				["GET", "/"],
				["GET", "/github/webhook"],
				["POST", "/healthz"],
				["GET", "/github/unknown"],
			] as const) {
				const response = await reviewApp.fetch(
					new Request(`http://127.0.0.1:8796${path}`, { method }),
				);
				expect(response.status, `${method} ${path}`).toBe(404);
			}
			const setup = await reviewApp.fetch(new Request("http://127.0.0.1:8796/github/setup"));
			expect(setup.status).toBe(200);
			const start = await reviewApp.fetch(
				new Request("http://127.0.0.1:8796/github/manifest/start"),
			);
			expect(start.status).toBe(200);
			expect(await start.text()).toContain("settings/apps/new");
		} finally {
			reviewApp.close();
		}
	});
});
