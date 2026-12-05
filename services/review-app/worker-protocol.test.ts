// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewPipelineInput } from "./review-pipeline.ts";
import {
	WORKER_PROTOCOL_VERSION,
	createWorkerServer,
	dispatchReviewJob,
	parseWorkerRequest,
	type WorkerReviewRequest,
} from "./worker-protocol.ts";

const INPUT: ReviewPipelineInput = {
	diff: "diff --git a/src/x.ts b/src/x.ts\n+const x = 1;\n",
	headSha: "abc1234",
	baseSha: "def4567",
	files: ["src/x.ts"],
	fileTexts: { "src/x.ts": "const x = 1;\n" },
	checkoutDir: "/tmp/checkout-fixture",
	deterministicGates: [{ name: "check", ran: true, passed: true }],
};

function requestFixture(): WorkerReviewRequest {
	return {
		version: WORKER_PROTOCOL_VERSION,
		id: "req-1",
		type: "review",
		jobId: "job-1",
		input: INPUT,
	};
}

describe("worker protocol", () => {
	test("parseWorkerRequest rejects wrong versions and missing ids", () => {
		expect(parseWorkerRequest(JSON.stringify(requestFixture())).jobId).toBe("job-1");
		expect(() => parseWorkerRequest(JSON.stringify({ version: 2, type: "review" }))).toThrow(
			"unsupported",
		);
		expect(() =>
			parseWorkerRequest(JSON.stringify({ version: 1, type: "review", id: "x", input: {} })),
		).toThrow("jobId");
	});

	test("a dispatch round-trips one bundle over the socket", async () => {
		const dir = mkdtempSync(join(tmpdir(), "review-worker-"));
		const socketPath = join(dir, "w.sock");
		const server = createWorkerServer({
			socketPath,
			runReview: async (input) => ({
				status: "failed",
				failureClass: "empty_diff",
				error: `no diff for ${input.headSha}`,
			}),
		});
		await server.listen();
		try {
			const outcome = await dispatchReviewJob({
				socketPath,
				request: requestFixture(),
				timeoutMs: 5000,
			});
			expect(outcome).toEqual({
				status: "failed",
				failureClass: "empty_diff",
				error: "no diff for abc1234",
			});
		} finally {
			await server.close();
		}
	});

	test("a throwing worker surfaces as a protocol error, not a hang", async () => {
		const dir = mkdtempSync(join(tmpdir(), "review-worker-"));
		const socketPath = join(dir, "w.sock");
		const server = createWorkerServer({
			socketPath,
			runReview: async () => {
				throw new Error("boom with /private/path");
			},
		});
		await server.listen();
		try {
			await expect(
				dispatchReviewJob({ socketPath, request: requestFixture(), timeoutMs: 5000 }),
			).rejects.toThrow("worker failed: worker_failed");
		} finally {
			await server.close();
		}
	});
});
