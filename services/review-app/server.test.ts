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
	return { app: createReviewApp({ config, store }), store, dir };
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

	test("metrics surface quality, weekly window, and calibration from state files", async () => {
		const { app: reviewApp, dir } = app();
		try {
			const recent = {
				headSha: "a".repeat(40),
				at: new Date().toISOString(),
				category: "auth",
				outcome: "accepted",
				shame: 80,
			};
			const old = { ...recent, headSha: "b".repeat(40), at: "2020-01-01T00:00:00.000Z" };
			writeFileSync(
				join(dir, "review-metrics.jsonl"),
				`${JSON.stringify(recent)}\n${JSON.stringify(old)}\n`,
			);
			writeFileSync(
				join(dir, "review-calibration.jsonl"),
				`${JSON.stringify({
					headSha: "abc1234",
					predictedConfidence: 0.9,
					outcome: "accepted",
					source: "muse",
					model: "muse",
				})}\n`,
			);
			const response = await reviewApp.fetch(new Request("http://127.0.0.1:8796/metrics"));
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				status: "ok",
				quality: { sampleCount: 2 },
				weekly: { sampleCount: 1 },
				calibration: { labelledSamples: 1, eligible: false },
			});
			const weekly = await reviewApp.fetch(new Request("http://127.0.0.1:8796/metrics/weekly"));
			expect(weekly.status).toBe(200);
			expect(weekly.headers.get("content-type")).toContain("text/plain");
			expect(await weekly.text()).toContain("review metrics (1 harvested sample(s))");
		} finally {
			reviewApp.close();
		}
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

describe("manifest app selection", () => {
	function appWithMuse() {
		const dir = mkdtempSync(join(tmpdir(), "review-server-muse-"));
		writeFileSync(join(dir, "manifest.json"), JSON.stringify({ name: "Ultrathink by SWC Studio" }));
		writeFileSync(join(dir, "muse-bot-manifest.json"), JSON.stringify({ name: "Muse" }));
		const store = openReviewStore(join(dir, "review.sqlite"));
		const config = loadReviewConfig({
			ULTRATHINK_REVIEW_STATE_DIR: dir,
			ULTRATHINK_REVIEW_MANIFEST_PATH: join(dir, "manifest.json"),
			ULTRATHINK_REVIEW_MUSE_BOT_MANIFEST_PATH: join(dir, "muse-bot-manifest.json"),
		});
		return { app: createReviewApp({ config, store }), store };
	}

	test("start without a parameter serves the operator manifest", async () => {
		const { app: reviewApp } = appWithMuse();
		try {
			const response = await reviewApp.fetch(
				new Request("http://127.0.0.1:8796/github/manifest/start"),
			);
			expect(response.status).toBe(200);
			expect(await response.text()).toContain("Ultrathink by SWC Studio");
		} finally {
			reviewApp.close();
		}
	});

	test("start?app=muse-bot serves the Muse manifest", async () => {
		const { app: reviewApp } = appWithMuse();
		try {
			const response = await reviewApp.fetch(
				new Request("http://127.0.0.1:8796/github/manifest/start?app=muse-bot"),
			);
			expect(response.status).toBe(200);
			const html = await response.text();
			expect(html).toContain("Register Muse");
			expect(html).toContain("Muse");
		} finally {
			reviewApp.close();
		}
	});

	test("start?app=<unknown> is refused", async () => {
		const { app: reviewApp } = appWithMuse();
		try {
			const response = await reviewApp.fetch(
				new Request("http://127.0.0.1:8796/github/manifest/start?app=nope"),
			);
			expect(response.status).toBe(400);
		} finally {
			reviewApp.close();
		}
	});
});
