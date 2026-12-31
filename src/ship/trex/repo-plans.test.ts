// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEchoSandboxHost } from "./host.ts";
import { useReadOnlyInterpreter } from "./interpreter.test.helpers.ts";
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

	// Amendment 2 (2026-12-18 owner ruling; design §C-1/§5/§6): the
	// runner rung fires only when the in-source enablement is on, the
	// runner context signals hold (scoping only), AND provenance
	// verification passes. There is no env opt-in: the 2026-12-17
	// three-signal shape, including ULTRATHINK_TREX_RUNNER_HOST, is
	// superseded and the variable is never consulted.
	const runnerEnv = {
		GITHUB_ACTIONS: "true",
		RUNNER_ENVIRONMENT: "github-hosted",
	};
	const provenanceOk = {
		verifyRunnerProvenance: async () => ({
			ok: true as const,
			recheckTree: async () => undefined,
		}),
	};

	test("runner context with verified provenance resolves the runner host", async () => {
		const interpreter = useReadOnlyInterpreter();
		try {
			const resolved = await resolveTrexHost({ ...runnerEnv }, { ...provenanceOk });
			expect(resolved.reason).toBe("runner-host");
			const host = resolved.host;
			if (!host) throw new Error("expected a host");
			// The runner host is the one-slot-per-job adapter (SPE-51264).
			expect(host.limits.slots).toBe(1);
			expect(resolved.drain).toBeDefined();
			expect(resolved.postRunCheck).toBeDefined();
			expect(await resolved.postRunCheck?.()).toBeUndefined();
			await resolved.drain?.();
		} finally {
			interpreter.restore();
		}
	});

	test("provenance failure keeps the rung closed, with the reason recorded", async () => {
		const resolved = await resolveTrexHost(
			{ ...runnerEnv },
			{
				verifyRunnerProvenance: async () => ({
					ok: false as const,
					reason: "the executing driver tree is not pristine: ?? planted.ts",
				}),
			},
		);
		expect(resolved.host).toBeUndefined();
		expect(resolved.reason).toContain("runner-host provenance unverified");
		expect(resolved.reason).toContain("not pristine");
	});

	test("without an injected verifier the production default fails closed on missing coordinates", async () => {
		// The hand-built env carries no REPO/PR_NUMBER/GH_TOKEN, so the
		// real verifier cannot verify anything: the rung must not fire
		// on context signals alone (F-12: env is not a trust boundary).
		const resolved = await resolveTrexHost({ ...runnerEnv });
		expect(resolved.host).toBeUndefined();
		expect(resolved.reason).toContain("runner-host provenance unverified");
	});

	test("the rung disabled in source stays closed even with context and provenance", async () => {
		const resolved = await resolveTrexHost(
			{ ...runnerEnv },
			{ ...provenanceOk, runnerRungEnabled: false },
		);
		expect(resolved.host).toBeUndefined();
		expect(resolved.reason).toBe("realm-transport-missing");
	});

	test("postRunCheck surfaces a driver tree dirtied during the stage", async () => {
		const interpreter = useReadOnlyInterpreter();
		try {
			const resolved = await resolveTrexHost(
				{ ...runnerEnv },
				{
					verifyRunnerProvenance: async () => ({
						ok: true as const,
						recheckTree: async () => "the executing driver tree is not pristine: ?? survivor.ts",
					}),
				},
			);
			expect(resolved.reason).toBe("runner-host");
			expect(await resolved.postRunCheck?.()).toContain("not pristine");
			await resolved.drain?.();
		} finally {
			interpreter.restore();
		}
	});

	test("a hanging provenance verification is bounded by the deadline", async () => {
		const resolved = await resolveTrexHost(
			{ ...runnerEnv },
			{
				verifyRunnerProvenance: () => new Promise<never>(() => {}),
				provenanceDeadlineMs: 25,
			},
		);
		expect(resolved.host).toBeUndefined();
		expect(resolved.reason).toContain("runner-host provenance unverified");
		expect(resolved.reason).toContain("timed out");
	});

	test("each context signal missing or different in turn falls through to realm-transport-missing", async () => {
		for (const env of [
			{ GITHUB_ACTIONS: "true" },
			{ RUNNER_ENVIRONMENT: "github-hosted" },
			{ ...runnerEnv, RUNNER_ENVIRONMENT: "self-hosted" },
			{ ...runnerEnv, GITHUB_ACTIONS: "false" },
			{ ...runnerEnv, GITHUB_ACTIONS: " TRUE " },
			{ ...runnerEnv, RUNNER_ENVIRONMENT: " GitHub-Hosted " },
			// The superseded opt-in variable, alone or set, changes nothing:
			{ ULTRATHINK_TREX_RUNNER_HOST: "true", RUNNER_ENVIRONMENT: "github-hosted" },
			{ ULTRATHINK_TREX_RUNNER_HOST: "true" },
		]) {
			const resolved = await resolveTrexHost(env, { ...provenanceOk });
			expect(resolved.host).toBeUndefined();
			expect(resolved.reason).toBe("realm-transport-missing");
		}
	});

	test("the superseded opt-in variable is not consulted either way", async () => {
		const interpreter = useReadOnlyInterpreter();
		try {
			// Set + provenance ok -> fires (the variable is not the gate).
			const withVar = await resolveTrexHost(
				{ ...runnerEnv, ULTRATHINK_TREX_RUNNER_HOST: "true" },
				{ ...provenanceOk },
			);
			expect(withVar.reason).toBe("runner-host");
			await withVar.drain?.();
			// "false" + provenance ok -> still fires (the variable is not read).
			const varFalse = await resolveTrexHost(
				{ ...runnerEnv, ULTRATHINK_TREX_RUNNER_HOST: "false" },
				{ ...provenanceOk },
			);
			expect(varFalse.reason).toBe("runner-host");
			await varFalse.drain?.();
		} finally {
			interpreter.restore();
		}
	});

	test("an unusable REALM_SOCKET fails closed even on a provenance-eligible runner", async () => {
		// No bundled daemon client: socket cause is reported, never
		// silently discarded in favour of the runner rung.
		const noClient = await resolveTrexHost({
			...runnerEnv,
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

	test("runner context with REALM_SOCKET and a daemon client still resolves realm-socket", async () => {
		const resolved = await resolveTrexHost(
			{ ...runnerEnv, REALM_SOCKET: "/tmp/realm.sock" },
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
		const env = { ...runnerEnv, REALM_SOCKET: "/tmp/realm.sock" };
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
