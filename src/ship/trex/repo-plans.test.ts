// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEchoSandboxHost } from "./host.ts";
import { fsArtifactChecker, loadRepoRunPlan, resolveTrexHost } from "./repo-plans.ts";

function tmpRepo(): string {
	return mkdtempSync(join(tmpdir(), "trex-plans-"));
}

const PLAN = {
	repo: "acme/app",
	steps: [{ cmd: ["bun", "test"] }],
	timeoutMs: 1000,
	rehearsalRequired: false,
};

describe("loadRepoRunPlan", () => {
	test("absent plan records plan-missing and never throws", () => {
		const loaded = loadRepoRunPlan(tmpRepo());
		expect(loaded.plan).toBeUndefined();
		expect(loaded.reason).toBe("plan-missing");
	});

	test("malformed JSON records plan-malformed", () => {
		const loaded = loadRepoRunPlan("/repo", { readFile: () => "{not json" });
		expect(loaded.plan).toBeUndefined();
		expect(loaded.reason).toContain("plan-malformed");
	});

	test("a plan that fails validation records plan-malformed with the parser detail", () => {
		const loaded = loadRepoRunPlan("/repo", {
			readFile: () => JSON.stringify({ repo: "acme/app", steps: [], timeoutMs: 0 }),
		});
		expect(loaded.plan).toBeUndefined();
		expect(loaded.reason).toContain("plan-malformed");
	});

	test("a valid .muse/repro-plan.json loads through the real filesystem", () => {
		const cwd = tmpRepo();
		mkdirSync(join(cwd, ".muse"), { recursive: true });
		writeFileSync(join(cwd, ".muse", "repro-plan.json"), JSON.stringify(PLAN));
		const loaded = loadRepoRunPlan(cwd);
		expect(loaded.reason).toBe("plan-loaded");
		expect(loaded.plan?.repo).toBe("acme/app");
		expect(loaded.plan?.steps[0]?.cmd).toEqual(["bun", "test"]);
	});
});

describe("fsArtifactChecker", () => {
	test("only artifacts that exist under the workdir count as found", () => {
		const cwd = tmpRepo();
		writeFileSync(join(cwd, "out.txt"), "evidence");
		expect(fsArtifactChecker(cwd, ["out.txt", "missing.txt"])).toEqual(["out.txt"]);
	});
});

describe("resolveTrexHost", () => {
	test("no transport configured resolves realm-transport-missing", async () => {
		const resolved = await resolveTrexHost({});
		expect(resolved.host).toBeUndefined();
		expect(resolved.reason).toBe("realm-transport-missing");
	});

	test("REALM_SOCKET without a bundled daemon client still resolves transport-missing (never echo)", async () => {
		const resolved = await resolveTrexHost({ REALM_SOCKET: "/tmp/realm.sock" });
		expect(resolved.host).toBeUndefined();
		expect(resolved.reason).toContain("realm-transport-missing");
	});

	test("an injected Realm transport builds a live host that executes through it", async () => {
		const calls: string[][] = [];
		const resolved = await resolveTrexHost(
			{},
			{
				realmTransport: {
					up: async () => undefined,
					exec: async (_workdir, argv) => {
						calls.push([...argv]);
						return { outcome: "done", exitCode: 0, stdout: "ok", stderr: "" };
					},
				},
			},
		);
		expect(resolved.reason).toBe("injected-transport");
		const host = resolved.host;
		if (!host) throw new Error("expected a host");
		const handle = host.acquire("/repo");
		const result = await host.run(handle, ["bun", "test"], { timeoutMs: 1000 });
		expect(result.exitCode).toBe(0);
		expect(calls).toEqual([["bun", "test"]]);
		host.yield(handle);
		await resolved.drain?.();
	});

	test("an injected sandbox host is labelled injected-host, never a live claim", async () => {
		const resolved = await resolveTrexHost({}, { sandboxHost: createEchoSandboxHost() });
		expect(resolved.reason).toBe("injected-host");
		expect(resolved.host).toBeDefined();
	});

	// Plain env vars any parent process/step can set: none of this
	// proves a github-hosted/ephemeral VM or fork exclusion (F-5/F-6).
	const spoofableRunnerEnv = {
		GITHUB_ACTIONS: "true",
		RUNNER_ENVIRONMENT: "github-hosted",
		ULTRATHINK_TREX_RUNNER_HOST: "true",
	};

	test("spoofed runner env vars never resolve an unconfined host (fail closed)", async () => {
		for (const env of [
			{ GITHUB_ACTIONS: "true" },
			{ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" },
			{ GITHUB_ACTIONS: "true", ULTRATHINK_TREX_RUNNER_HOST: "true" },
			{ ...spoofableRunnerEnv },
			{ ...spoofableRunnerEnv, RUNNER_ENVIRONMENT: "self-hosted" },
			{ ...spoofableRunnerEnv, GITHUB_ACTIONS: "false" },
			{ ...spoofableRunnerEnv, GITHUB_ACTIONS: " TRUE " },
			{ ...spoofableRunnerEnv, RUNNER_ENVIRONMENT: " GitHub-Hosted " },
		]) {
			const resolved = await resolveTrexHost(env);
			expect(resolved.host).toBeUndefined();
			expect(resolved.reason).toBe("realm-transport-missing");
		}
	});

	test("no event type resolves a host from env, even with same-repo payloads (F-6/F-8)", async () => {
		const writeEvent = (headRepo: string): string => {
			const path = join(tmpRepo(), "event.json");
			writeFileSync(
				path,
				JSON.stringify({
					pull_request: {
						head: { repo: { full_name: headRepo } },
						base: { repo: { full_name: "acme/app" } },
					},
				}),
			);
			return path;
		};
		const sameRepoPayload = writeEvent("acme/app");
		const forkPayload = writeEvent("contributor/app");
		const eventNames = [
			"pull_request",
			"pull_request_target",
			"pull_request_review",
			"pull_request_review_comment",
			"workflow_run",
			"push",
			"schedule",
			"workflow_dispatch",
			"repository_dispatch",
			" Pull_Request ",
			"PULL_REQUEST_TARGET",
			"Workflow_Run",
		];
		for (const name of eventNames) {
			for (const path of [sameRepoPayload, forkPayload, undefined]) {
				const resolved = await resolveTrexHost({
					...spoofableRunnerEnv,
					GITHUB_EVENT_NAME: name,
					...(path ? { GITHUB_EVENT_PATH: path } : {}),
				});
				expect(resolved.host).toBeUndefined();
				expect(resolved.reason).toBe("realm-transport-missing");
			}
		}
		// Attacker-controlled GITHUB_EVENT_PATH (same-repo payload on disk)
		// and missing payload path also fail closed.
		for (const path of [sameRepoPayload, join(tmpRepo(), "missing.json")]) {
			const resolved = await resolveTrexHost({
				...spoofableRunnerEnv,
				GITHUB_EVENT_NAME: "pull_request_target",
				GITHUB_EVENT_PATH: path,
			});
			expect(resolved.host).toBeUndefined();
		}
	});

	test("an unusable REALM_SOCKET fails closed even on a spoofed-eligible runner (F-7)", async () => {
		// No bundled daemon client: socket cause is reported, never
		// silently discarded for an unconfined fallback.
		const noClient = await resolveTrexHost({
			...spoofableRunnerEnv,
			REALM_SOCKET: "/tmp/realm.sock",
		});
		expect(noClient.host).toBeUndefined();
		expect(noClient.reason).toContain("REALM_SOCKET is set but no Realm daemon client");
		expect(noClient.reason).not.toBe("runner-host");
	});

	test("an unusable REALM_SOCKET on a non-eligible runner still reports the socket failure", async () => {
		const resolved = await resolveTrexHost({
			GITHUB_ACTIONS: "true",
			REALM_SOCKET: "/tmp/realm.sock",
		});
		expect(resolved.host).toBeUndefined();
		expect(resolved.reason).toContain("REALM_SOCKET is set but no Realm daemon client");
	});

	test("GITHUB_ACTIONS=true with REALM_SOCKET and a daemon client still resolves realm-socket", async () => {
		const resolved = await resolveTrexHost(
			{ GITHUB_ACTIONS: "true", REALM_SOCKET: "/tmp/realm.sock" },
			{
				realmClientForWorkdir: () => ({
					up: async () => undefined,
					call: async () => ({}),
				}),
			},
		);
		expect(resolved.reason).toBe("realm-socket");
		expect(resolved.host).toBeDefined();
		await resolved.drain?.();
	});

	test("injected seams win over both env rungs", async () => {
		const env = { GITHUB_ACTIONS: "true", REALM_SOCKET: "/tmp/realm.sock" };
		const byHost = await resolveTrexHost(env, { sandboxHost: createEchoSandboxHost() });
		expect(byHost.reason).toBe("injected-host");
		const byTransport = await resolveTrexHost(env, {
			realmTransport: {
				up: async () => undefined,
				exec: async () => ({ outcome: "done", exitCode: 0, stdout: "", stderr: "" }),
			},
		});
		expect(byTransport.reason).toBe("injected-transport");
		await byTransport.drain?.();
	});

	test("a non-true GITHUB_ACTIONS value with no socket still resolves realm-transport-missing", async () => {
		const resolved = await resolveTrexHost({ GITHUB_ACTIONS: "false" });
		expect(resolved.host).toBeUndefined();
		expect(resolved.reason).toBe("realm-transport-missing");
	});
});
