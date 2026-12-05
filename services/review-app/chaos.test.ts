// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Chaos cases at the App seams (Phase 175): the token broker down, GitHub answering 5xx, and the
 * sandbox killing a witness (OOM) or refusing to spawn. Every case must fail closed - the job is
 * requeued for a bounded retry or the witness is unproven - and never produce a score, an
 * artifact, or a pass out of an infrastructure failure.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProver } from "../../src/review/prover.ts";
import type { TokenBroker } from "./app-auth.ts";
import { createDispatchService } from "./dispatch.ts";
import { GitHubApiError, type GitHubClient } from "./github-client.ts";
import type { Publisher } from "./publish.ts";
import { openReviewStore } from "./store.ts";

function dispatchFixture(deps: { broker: TokenBroker; github: GitHubClient }) {
	const dir = mkdtempSync(join(tmpdir(), "review-chaos-"));
	const store = openReviewStore(join(dir, "review.sqlite"));
	store.upsertInstallation({
		id: 7,
		accountLogin: "swcstudiospace",
		accountType: "Organization",
		status: "active",
		permissions: {},
		now: 1,
	});
	const { jobId } = store.enqueueJob(
		{
			installationId: 7,
			repoId: 42,
			repoFullName: "swcstudiospace/ultrathink",
			prNumber: 9,
			headSha: "abc1234",
			baseSha: "def4567",
		},
		900,
		"test",
	);
	store.transitionJob(jobId, "reviewing", {
		now: 950,
		eventKind: "ingestion.verified",
		eventDetail: "test",
	});
	const published: string[] = [];
	const publisher: Publisher = {
		async startCheck() {
			published.push("start");
			return 55;
		},
		async failCheck() {
			published.push("fail");
			return 55;
		},
		async publishScored() {
			published.push("scored");
			return { checkRunId: 55 };
		},
	};
	const service = createDispatchService({
		config: { mode: "check", stateDir: dir, workerSocketPath: join(dir, "w.sock") },
		store,
		broker: deps.broker,
		github: deps.github,
		publisher,
		now: () => 1000,
		prepareCheckout: async () => {
			throw new Error("checkout must not be reached when an upstream seam is down");
		},
	});
	return { dir, store, service, jobId, published };
}

const okBroker: TokenBroker = {
	async mint() {
		return { token: "tok", expiresAt: Date.now() + 3_600_000, permissions: {} };
	},
};

describe("chaos at the App seams", () => {
	test("broker down: the job requeues retryable and no score or artifact appears", async () => {
		const broker: TokenBroker = {
			async mint() {
				throw new Error("installation token mint failed (401)");
			},
		};
		const github = {} as GitHubClient;
		const { dir, store, service, jobId, published } = dispatchFixture({ broker, github });
		try {
			expect(await service.runOnce()).toMatchObject({ claimed: 1, published: 0, requeued: 1 });
			expect(store.getJob(jobId)).toMatchObject({ state: "reviewing", score: null });
			expect(published).toEqual(["start"]);
			expect(existsSync(join(dir, "reviews", "abc1234.json"))).toBe(false);
			expect(store.listJobEvents(jobId).map((event) => event.kind)).toContain("dispatch.retryable");
		} finally {
			store.close();
		}
	});

	test("GitHub 5xx: the job requeues retryable and the failure stays named, never scored", async () => {
		const github = {
			async getPullRequest() {
				throw new GitHubApiError("github api request failed (503)", 503, 60_000);
			},
		} as unknown as GitHubClient;
		const { dir, store, service, jobId, published } = dispatchFixture({ broker: okBroker, github });
		try {
			expect(await service.runOnce()).toMatchObject({ claimed: 1, published: 0, requeued: 1 });
			expect(store.getJob(jobId)).toMatchObject({ state: "reviewing", score: null });
			expect(published).toEqual(["start"]);
			expect(existsSync(join(dir, "reviews", "abc1234.json"))).toBe(false);
			const retry = store.listJobEvents(jobId).find((event) => event.kind === "dispatch.retryable");
			expect(retry?.detail).toContain("503");
		} finally {
			store.close();
		}
	});

	test("sandbox OOM (exit 137): the witness is unproven, never proven", async () => {
		const result = await runProver(
			{ kind: "test", file: "src/x.test.ts" },
			{
				cwd: "/tmp",
				runner: async () => ({ exitCode: 137, stdout: "", stderr: "Killed" }),
			},
		);
		expect(result.proven).toBe(false);
		expect(result.reason).toContain("137");
		expect(result.transcript.exitCode).toBe(137);
	});

	test("sandbox refuses to spawn: the witness could not run and stays unproven", async () => {
		const result = await runProver(
			{ kind: "test", file: "src/x.test.ts" },
			{
				cwd: "/tmp",
				runner: async () => {
					throw new Error("bwrap: setting up uid map: Permission denied");
				},
			},
		);
		expect(result.proven).toBe(false);
		expect(result.transcript.exitCode).toBeNull();
		expect(result.reason).toContain("witness could not run");
	});
});
