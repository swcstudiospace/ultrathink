// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewWithClaude } from "./claude-review.ts";
import { SAFE_DIFF_FLAGS, withSafeDiffFlags } from "./git-safe-diff.ts";
import type { Github } from "./github.ts";
import { runMuseCiReview } from "./muse-ci.ts";
import { reviewWithMuse } from "./muse-review.ts";
import { defaultRun } from "./run.ts";
import { gatherDiff } from "./signals.ts";
import { trexGitConfigOverrideArgs } from "./trex/loop/loop.ts";
import { DEFAULT_SHIP_CONFIG, type Run } from "./types.ts";

describe("withSafeDiffFlags", () => {
	test("inserts the flags after a patch subcommand, past git globals and their values", () => {
		expect(withSafeDiffFlags(["git", "diff", "a..b"])).toEqual([
			"git",
			"diff",
			...SAFE_DIFF_FLAGS,
			"a..b",
		]);
		expect(withSafeDiffFlags(["git", "-c", "x.y=diff", "-C", "show", "log", "-1"])).toEqual([
			"git",
			"-c",
			"x.y=diff",
			"-C",
			"show",
			"log",
			...SAFE_DIFF_FLAGS,
			"-1",
		]);
	});

	test("a caller cannot turn the programs back on, and pathspecs are left alone", () => {
		expect(
			withSafeDiffFlags(["git", "diff", "--ext-diff", "--textconv", "a", "--", "--textconv"]),
		).toEqual(["git", "diff", ...SAFE_DIFF_FLAGS, "a", "--", "--textconv"]);
	});

	test("is idempotent and leaves every other argv unchanged", () => {
		const once = withSafeDiffFlags(["git", "show", "HEAD"]);
		expect(withSafeDiffFlags(once)).toEqual(once);
		for (const argv of [["git", "push", "origin", "diff"], ["git"], ["gh", "pr", "diff"]])
			expect(withSafeDiffFlags(argv)).toEqual(argv);
	});
});

/** Every way a repo's config can name a program that git runs while it renders a patch. */
const HOSTILE_KEYS = ["diff.external", "diff.evil.command", "diff.evil.textconv"] as const;

describe("reading a diff with real git", () => {
	let dir = "";
	let marker = "";
	let program = "";
	let headSha = "";

	const git = (...args: string[]): string => {
		const out = defaultRun(["git", ...args], { cwd: dir });
		if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
		return out.stdout.trim();
	};

	/** Runs `fn` while the repo config names `program` under `key`; tells whether the program ran. */
	const withHostileConfig = async (key: string, fn: () => unknown): Promise<boolean> => {
		rmSync(marker, { force: true });
		git("config", key, program);
		try {
			await fn();
			return existsSync(marker);
		} finally {
			git("config", "--unset", key);
		}
	};

	beforeAll(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "git-safe-diff-")));
		marker = join(dir, "..", `${dir.split("/").at(-1)}.ran`);
		program = join(dir, "..", `${dir.split("/").at(-1)}.sh`);
		writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\ncat "$1"\n`);
		chmodSync(program, 0o755);
		git("init", "--quiet", "--initial-branch=main");
		git("config", "user.email", "diff@test.invalid");
		git("config", "user.name", "diff-test");
		writeFileSync(join(dir, ".gitattributes"), "*.txt diff=evil\n");
		writeFileSync(join(dir, "a.txt"), "before\n");
		git("add", "-A");
		git("commit", "--quiet", "-m", "base");
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		// The reviewer fetches its base first: the repo is its own origin.
		git("remote", "add", "origin", dir);
		git("checkout", "--quiet", "-b", "feature");
		writeFileSync(join(dir, "a.txt"), "after\n");
		git("commit", "--quiet", "-am", "change");
		headSha = git("rev-parse", "HEAD");
	});

	afterAll(() => {
		for (const path of [dir, marker, program]) rmSync(path, { recursive: true, force: true });
	});

	test("the safe config overrides alone do not break a plain git diff", () => {
		const out = defaultRun(
			["git", ...trexGitConfigOverrideArgs(dir), "diff", "origin/main...HEAD"],
			{ cwd: dir },
		);
		expect(out.stderr).toBe("");
		expect(out.exitCode).toBe(0);
		expect(out.stdout).toContain("+after");
	});

	test("the fixture is hostile: an unprotected git diff runs each configured program", async () => {
		for (const key of HOSTILE_KEYS)
			expect(await withHostileConfig(key, () => git("diff", "origin/main...HEAD"))).toBe(true);
	});

	test("no patch command runs a configured program, and each still renders the real patch", async () => {
		const commands = [
			["diff", "origin/main...HEAD"],
			["diff", "--ext-diff", "--textconv", "origin/main...HEAD"],
			["show", "HEAD"],
			["log", "-p", "-1"],
			["format-patch", "-1", "--stdout"],
		];
		for (const key of HOSTILE_KEYS) {
			for (const command of commands) {
				const ran = await withHostileConfig(key, () => {
					const argv = ["git", ...trexGitConfigOverrideArgs(dir), ...command];
					const out = defaultRun(withSafeDiffFlags(argv), { cwd: dir });
					expect(out.exitCode).toBe(0);
					expect(out.stdout).toContain("-before\n+after");
				});
				expect({ key, command, ran }).toEqual({ key, command, ran: false });
			}
		}
	});

	test("GIT_EXTERNAL_DIFF in the environment is ignored too", () => {
		rmSync(marker, { force: true });
		const out = defaultRun(withSafeDiffFlags(["git", "diff", "origin/main...HEAD"]), {
			cwd: dir,
			env: { GIT_EXTERNAL_DIFF: program },
		});
		expect(out.stdout).toContain("+after");
		expect(existsSync(marker)).toBe(false);
	});

	/** Real git; `gh` answers the base branch; the model CLIs record the prompt they were given. */
	const reviewRun = (prompts: string[]): Run => {
		return (argv, opts) => {
			if (argv[0] === "git") return defaultRun(argv, opts);
			if (argv[0] === "gh")
				return { exitCode: 0, stdout: '{"baseRefName":"main"}', stderr: "" };
			const file = argv[argv.indexOf("--prompt-file") + 1];
			prompts.push(
				argv.includes("--prompt-file") && file ? readFileSync(file, "utf8") : (opts?.stdin ?? ""),
			);
			return { exitCode: 1, stdout: "", stderr: "stop after the prompt" };
		};
	};

	test("the reviewers and the ship signals read the diff without running a configured program", async () => {
		for (const key of HOSTILE_KEYS) {
			const prompts: string[] = [];
			const input = {
				run: reviewRun(prompts),
				cwd: dir,
				repo: "acme/app",
				prNumber: 7,
				headSha,
				timeoutMs: 30_000,
				now: () => 1,
			};
			const ran = await withHostileConfig(key, async () => {
				await reviewWithMuse({ ...input, env: { MUSE_OAUTH_TOKEN: "muse-token-test" } });
				await reviewWithClaude(input);
				expect(gatherDiff({ cwd: dir, base: "main" }).patch).toContain("+after");
			});
			expect({ key, ran }).toEqual({ key, ran: false });
			expect(prompts).toHaveLength(2);
			for (const prompt of prompts) expect(prompt).toContain("+after");
		}
	});

	test("the review driver reads the diff through its own git overrides", async () => {
		const prompts: string[] = [];
		const saved = {
			hierarchy: process.env.ULTRATHINK_REVIEW_HIERARCHY,
			token: process.env.MUSE_OAUTH_TOKEN,
		};
		process.env.ULTRATHINK_REVIEW_HIERARCHY = "off";
		process.env.MUSE_OAUTH_TOKEN = "muse-token-test";
		try {
			const ran = await withHostileConfig("diff.external", () =>
				runMuseCiReview({
					cwd: dir,
					repo: "acme/app",
					prNumber: 7,
					headRef: "feature",
					config: DEFAULT_SHIP_CONFIG,
					run: reviewRun(prompts),
					github: {
						prStatus: () => ({
							state: "OPEN",
							headSha,
							mergeable: "MERGEABLE",
							checks: "passing",
							url: "u",
						}),
					} as unknown as Github,
					securityStages: () => ({ stageRuns: [], raws: [], waivers: [] }),
					postCheck: () => ({ ok: true }),
					postVerdict: () => ({ ok: true, action: "created", id: 1 }),
					sleepMs: () => Promise.resolve(),
					failedChecks: () => [],
					readVerdict: () => undefined,
					readKbPack: () => undefined,
				}),
			);
			expect(ran).toBe(false);
			expect(prompts.some((prompt) => prompt.includes("+after"))).toBe(true);
		} finally {
			for (const [key, value] of [
				["ULTRATHINK_REVIEW_HIERARCHY", saved.hierarchy],
				["MUSE_OAUTH_TOKEN", saved.token],
			] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});
