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

	const eligibleRunnerEnv = {
		GITHUB_ACTIONS: "true",
		RUNNER_ENVIRONMENT: "github-hosted",
		ULTRATHINK_TREX_RUNNER_HOST: "true",
	};

	test("an opted-in GitHub-hosted runner with no socket or seams resolves the runner host", async () => {
		const resolved = await resolveTrexHost({ ...eligibleRunnerEnv });
		expect(resolved.reason).toBe("runner-host");
		const host = resolved.host;
		if (!host) throw new Error("expected a host");
		// The runner host is the one-slot-per-job adapter (SPE-51264).
		expect(host.limits.slots).toBe(1);
		expect(resolved.drain).toBeDefined();
		await resolved.drain?.();
	});

	test("GITHUB_ACTIONS=true alone never resolves the runner host (no auto-select)", async () => {
		for (const env of [
			{ GITHUB_ACTIONS: "true" },
			{ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" },
			{ GITHUB_ACTIONS: "true", ULTRATHINK_TREX_RUNNER_HOST: "true" },
			{ ...eligibleRunnerEnv, RUNNER_ENVIRONMENT: "self-hosted" },
			{ ...eligibleRunnerEnv, GITHUB_ACTIONS: "false" },
		]) {
			const resolved = await resolveTrexHost(env);
			expect(resolved.host).toBeUndefined();
			expect(resolved.reason).toBe("realm-transport-missing");
		}
	});

	test("a fork pull request never resolves the runner host; a same-repo PR may", async () => {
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
		const fork = await resolveTrexHost({
			...eligibleRunnerEnv,
			GITHUB_EVENT_NAME: "pull_request",
			GITHUB_EVENT_PATH: writeEvent("contributor/app"),
		});
		expect(fork.host).toBeUndefined();
		expect(fork.reason).toBe("realm-transport-missing");
		// A PR event with no readable payload fails closed the same way.
		const noPayload = await resolveTrexHost({
			...eligibleRunnerEnv,
			GITHUB_EVENT_NAME: "pull_request",
		});
		expect(noPayload.host).toBeUndefined();
		const sameRepo = await resolveTrexHost({
			...eligibleRunnerEnv,
			GITHUB_EVENT_NAME: "pull_request",
			GITHUB_EVENT_PATH: writeEvent("acme/app"),
		});
		expect(sameRepo.reason).toBe("runner-host");
		await sameRepo.drain?.();
	});

	test("an eligible runner falls through an unusable REALM_SOCKET to the runner host", async () => {
		// No bundled daemon client in this checkout: the socket rung fails,
		// and the runner rung must still resolve instead of skipping TREX.
		const resolved = await resolveTrexHost({
			...eligibleRunnerEnv,
			REALM_SOCKET: "/tmp/realm.sock",
		});
		expect(resolved.reason).toBe("runner-host");
		expect(resolved.host).toBeDefined();
		await resolved.drain?.();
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
