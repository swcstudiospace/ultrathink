// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
		const dir = mkdtempSync(join(tmpdir(), "review-checkout-hang-"));
		const pidFile = join(dir, "child.pid");
		try {
			const result = await createGitRunner(200)(
				["-c", `alias.hang=!sh -c 'echo $$ > ${pidFile}; exec sleep 30'`, "hang"],
				{ env: { ...process.env } },
			);
			expect(result.exitCode).toBeNull();
			expect(result.stderr).toContain("timed out");
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			expect(Number.isInteger(pid)).toBe(true);
			let alive = true;
			for (let i = 0; i < 60 && alive; i += 1) {
				try {
					process.kill(pid, 0);
				} catch {
					alive = false;
				}
				if (alive) await Bun.sleep(50);
			}
			if (alive) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
			expect(alive).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("gitAuthEnv carries the credential as a basic extraheader only", () => {
		const env = gitAuthEnv("tok123");
		expect(env.GIT_CONFIG_COUNT).toBe("1");
		expect(env.GIT_CONFIG_VALUE_0).toBe(
			`AUTHORIZATION: basic ${Buffer.from("x-access-token:tok123").toString("base64")}`,
		);
	});
});
