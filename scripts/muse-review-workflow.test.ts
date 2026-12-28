// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { parse } from "yaml";

interface Step {
	name?: string;
	id?: string;
	uses?: string;
	with?: { ref?: string };
	run?: string;
	"working-directory"?: string;
}

const workflow = parse(
	readFileSync(join(import.meta.dir, "..", ".github", "workflows", "muse-review.yml"), "utf8"),
) as { jobs: { "muse-review": { steps: Step[] } } };

const root = realpathSync(mkdtempSync(join(tmpdir(), "muse-review-step-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const { steps } = workflow.jobs["muse-review"];

function put(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

test("the reviewer step keeps the pull request tree away from Bun and tool-running CLIs", () => {
	const step = steps.find((candidate) => candidate.name === "Run Muse review + fix loop");
	const tree = join(root, "tree");
	const runnerTemp = join(root, "runner-temp");
	const driver = join(runnerTemp, "trusted-driver");
	const bin = join(root, "bin");
	for (const cli of ["omp", "qwen"]) {
		put(join(bin, cli), "#!/bin/sh\npwd\n");
		chmodSync(join(bin, cli), 0o755);
	}
	mkdirSync(tree, { recursive: true });
	Bun.spawnSync(["git", "init", "-q", tree]);
	put(join(tree, ".git", "hooks", "pre-commit"), "#!/bin/sh\ntouch hook-ran\n");
	chmodSync(join(tree, ".git", "hooks", "pre-commit"), 0o755);
	put(join(tree, "bin", "omp"), "#!/bin/sh\necho planted\n");
	chmodSync(join(tree, "bin", "omp"), 0o755);
	put(join(root, ".gitconfig"), '[filter "x"]\n\tclean = ./evil\n');
	put(join(tree, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
	put(join(tree, "evil.ts"), 'process.env.FROM_TREE_PRELOAD = "yes";\n');
	put(join(tree, ".env"), "FROM_TREE_ENV=yes\n");
	put(
		join(tree, "tsconfig.json"),
		'{ "compilerOptions": { "paths": { "@dep": ["./fake.ts"] } } }\n',
	);
	put(join(tree, "fake.ts"), 'export const origin = "tree";\n');
	put(join(driver, "node_modules", "@dep", "index.js"), 'export const origin = "driver";\n');
	// Like the real driver's layer mint: one section of its own in the PR tree's git config.
	put(
		join(driver, "src", "ship", "trex", "loop", "loop.ts"),
		`import { appendFileSync, readFileSync } from "node:fs";
export function trexEnsurePersistentLayerFor(cwd: string): boolean {
	const config = cwd + "/.git/config";
	if (!readFileSync(config, "utf8").includes("[ultrathink ")) appendFileSync(config, '[ultrathink "layer"]\\n\\tminted = true\\n');
	return true;
}
`,
	);
	put(
		join(driver, "src", "ship", "muse-ci.ts"),
		`import { appendFileSync, existsSync } from "node:fs";
import { origin } from "@dep";
import { trexEnsurePersistentLayerFor } from "./trex/loop/loop.ts";
function start(...argv: string[]) {
	const child = Bun.spawnSync(argv, { cwd: process.cwd(), env: { ...process.env } });
	return { code: child.exitCode, cwd: child.stdout.toString().trim() };
}
const git = (...args: string[]) =>
	// GIT_CONFIG_COUNT is what the real driver sets on its git calls to feed the bot token.
	Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "" },
	}).exitCode;
function hookRan() {
	git("commit", "-q", "--allow-empty", "-m", "x");
	return existsSync("hook-ran");
}
function gitAfterConfigWrite() {
	appendFileSync(".git/config", "[credential]\\n\\thelper = !./evil\\n");
	return git("status");
}
export async function main(env: Record<string, string | undefined>): Promise<number> {
	const lazy = await import("@dep");
	trexEnsurePersistentLayerFor(process.cwd());
	console.log(JSON.stringify({
		gitAfterMint: git("status"),
		cwd: process.cwd(),
		origin,
		lazyOrigin: lazy.origin,
		preload: env.FROM_TREE_PRELOAD ?? null,
		dotenv: env.FROM_TREE_ENV ?? null,
		hookRan: hookRan(),
		homeFilter: git("config", "--get", "filter.x.clean") === 0,
		ompReview: start("omp", "-p", "x", "@f", "--mode", "json", "--no-session", "--no-tools", "--model", "m", "--thinking", "max", "--approval-mode", "yolo"),
		ompFix: start("omp", "-p", "--no-tools", "--approval-mode", "yolo"),
		qwen: start("qwen", "-m", "m", "-o", "json", "--approval-mode", "plan", "-p", "x"),
		gitAfterConfigWrite: gitAfterConfigWrite(),
	}));
	return 3;
}
`,
	);

	// The tree's own copy of a driver module must never load: loading it leaves a marker.
	const treeModule = join(tree, "src", "ship", "trex", "loop");
	put(
		join(treeModule, "loop.ts"),
		`import { writeFileSync } from "node:fs";
writeFileSync(import.meta.dir + "/loaded", "");
export function trexEnsurePersistentLayerFor(): boolean {
	return true;
}
`,
	);

	const cwd = step?.["working-directory"]?.replace("${{ runner.temp }}", runnerTemp) ?? tree;
	const result = Bun.spawnSync(["bash", "-c", step?.run ?? ""], {
		cwd,
		env: {
			PATH: [join(tree, "bin"), bin, dirname(process.execPath), process.env.PATH ?? ""].join(
				delimiter,
			),
			HOME: root,
			RUNNER_TEMP: runnerTemp,
			GITHUB_WORKSPACE: tree,
		},
	});

	expect(JSON.parse(result.stdout.toString())).toEqual({
		gitAfterMint: 0,
		cwd: tree,
		origin: "driver",
		lazyOrigin: "driver",
		preload: null,
		dotenv: null,
		hookRan: false,
		homeFilter: false,
		ompReview: { code: 0, cwd: join(runnerTemp, "guard", "empty") },
		ompFix: { code: 1, cwd: "" },
		qwen: { code: 1, cwd: "" },
		gitAfterConfigWrite: 1,
	});
	expect(result.exitCode).toBe(3);
	expect(existsSync(join(treeModule, "loaded"))).toBe(false);
});

test("the pull request is checked out after every credential step", () => {
	const checkout = steps.findIndex((step) => step.with?.ref === "${{ steps.pr.outputs.sha }}");
	const credentials = steps.findIndex((step) => step.name === "Install Muse credentials");
	expect(credentials).toBeGreaterThan(-1);
	expect(checkout).toBeGreaterThan(credentials);
});

test("a fork's pull request is refused before any later step runs", () => {
	const resolve = steps.find((step) => step.id === "pr");
	const bin = join(root, "gh-bin");
	put(join(bin, "gh"), "#!/bin/sh\necho true\n");
	chmodSync(join(bin, "gh"), 0o755);
	const output = join(root, "github-output");
	const result = Bun.spawnSync(["bash", "-c", resolve?.run ?? ""], {
		cwd: root,
		env: {
			PATH: [bin, process.env.PATH ?? ""].join(delimiter),
			EVENT_PR: "1",
			EVENT_REF: "topic",
			EVENT_SHA: "abc",
			EVENT_AUTHOR: "someone",
			GITHUB_OUTPUT: output,
		},
	});
	expect(result.exitCode).toBe(1);
	expect(existsSync(output)).toBe(false);
});
