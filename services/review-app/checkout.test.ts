// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitRunner, gitAuthEnv, prepareCheckout, type GitRunner } from "./checkout.ts";

describe("prepareCheckout", () => {
	test("the token rides the child env, never argv, and HEAD is verified", async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "review-checkout-"));
		const seen: { argv: readonly string[]; env: Record<string, string | undefined> }[] = [];
		const runGit: GitRunner = async (argv, opts) => {
			seen.push({ argv, env: opts.env });
			if (argv[0] === "clone" && argv[1] === "--shared") {
				mkdirSync(argv.at(-1) as string, { recursive: true });
			}
			if (argv.includes("rev-parse")) return { exitCode: 0, stdout: "abc1234\n", stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const prepared = await prepareCheckout(
			{
				repoId: 42,
				repoFullName: "swcstudiospace/ultrathink",
				headSha: "abc1234",
				jobId: "job-1",
				token: "secret-token-canary",
			},
			{ stateDir, runGit },
		);
		expect(prepared.dir).toBe(join(stateDir, "jobs", "job-1", "checkout"));
		const allArgv = seen.flatMap((call) => [...call.argv]).join(" ");
		expect(allArgv).not.toContain("secret-token-canary");
		const cloneCall = seen.find((call) => call.argv[0] === "clone" && call.argv[1] === "--mirror");
		expect(cloneCall?.env.GIT_CONFIG_KEY_0).toContain("extraheader");
		expect(cloneCall?.env.GIT_CONFIG_VALUE_0).toContain("AUTHORIZATION: basic");
		prepared.cleanup();
		expect(existsSync(prepared.dir)).toBe(false);
	});

	test("a HEAD mismatch fails closed and removes the job dir", async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "review-checkout-"));
		const runGit: GitRunner = async (argv) => {
			if (argv[0] === "clone" && argv[1] === "--shared") {
				mkdirSync(argv.at(-1) as string, { recursive: true });
			}
			if (argv.includes("rev-parse")) return { exitCode: 0, stdout: "9999999\n", stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		await expect(
			prepareCheckout(
				{
					repoId: 42,
					repoFullName: "swcstudiospace/ultrathink",
					headSha: "abc1234",
					jobId: "job-2",
					token: "tok",
				},
				{ stateDir, runGit },
			),
		).rejects.toThrow("is not the reviewed head");
		expect(existsSync(join(stateDir, "jobs", "job-2"))).toBe(false);
	});

	test("a hung git command is stopped together with its child processes", async () => {
		// The grandchild ignores SIGTERM and holds no pipe, so only a group SIGKILL reaches it.
		const alias = `alias.hang=!(trap "" TERM; exec sleep 30) >/dev/null 2>&1 & echo $!; wait`;
		const result = await createGitRunner(1000)(["-c", alias, "hang"], {
			env: { ...process.env },
		});
		expect(result.exitCode).toBeNull();
		expect(result.stderr).toContain("timed out");
		const pid = Number(result.stdout.trim());
		expect(pid).toBeGreaterThan(0);
		const alive = (): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		// The killed orphan stays signalable until init reaps it; only the real clock sees that.
		for (let i = 0; i < 100 && alive(); i += 1) await Bun.sleep(10);
		expect(alive()).toBe(false);
	});

	test("a helper left behind by a successful git command is killed", async () => {
		const result = await createGitRunner()(
			["-c", "alias.leave=!sleep 30 >/dev/null 2>&1 & echo $!", "leave"],
			{ env: { ...process.env } },
		);
		expect(result.exitCode).toBe(0);
		const pid = Number(result.stdout.trim());
		expect(pid).toBeGreaterThan(0);
		const alive = (): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		// The killed orphan stays signalable until init reaps it; only the real clock sees that.
		for (let i = 0; i < 100 && alive(); i += 1) await Bun.sleep(10);
		expect(alive()).toBe(false);
	});

	test("one deadline covers the whole checkout", async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "review-checkout-"));
		const runGit: GitRunner = async (_argv, { signal }) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => resolve(), { once: true });
			// AbortSignal.timeout does not hold the process open on its own.
			const keepAlive = setInterval(() => undefined, 5);
			await promise;
			clearInterval(keepAlive);
			return { exitCode: null, stdout: "", stderr: "aborted" };
		};
		await expect(
			prepareCheckout(
				{
					repoId: 42,
					repoFullName: "swcstudiospace/ultrathink",
					headSha: "abc1234",
					jobId: "job-3",
					token: "tok",
				},
				{ stateDir, runGit, timeoutMs: 20 },
			),
		).rejects.toThrow("aborted");
	});

	test("an abort stops a running git command", async () => {
		const controller = new AbortController();
		const running = createGitRunner()(["-c", "alias.hang=!exec sleep 30", "hang"], {
			env: { ...process.env },
			signal: controller.signal,
		});
		controller.abort();
		expect(await running).toMatchObject({
			exitCode: null,
			stderr: expect.stringContaining("aborted"),
		});
	});

	test("gitAuthEnv carries the credential as a basic extraheader only", () => {
		const env = gitAuthEnv("tok123");
		expect(env.GIT_CONFIG_COUNT).toBe("1");
		expect(env.GIT_CONFIG_VALUE_0).toBe(
			`AUTHORIZATION: basic ${Buffer.from("x-access-token:tok123").toString("base64")}`,
		);
	});
});
