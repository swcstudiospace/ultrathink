// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, expect, test } from "bun:test";
import {
	chmodSync,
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
	run?: string;
	"working-directory"?: string;
}

const workflow = parse(
	readFileSync(join(import.meta.dir, "..", ".github", "workflows", "muse-review.yml"), "utf8"),
) as { jobs: { "muse-review": { steps: Step[] } } };

const root = realpathSync(mkdtempSync(join(tmpdir(), "muse-review-step-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

test("the reviewer step keeps the pull request tree away from Bun and tool-running CLIs", () => {
	const step = workflow.jobs["muse-review"].steps.find(
		(candidate) => candidate.name === "Run Muse review + fix loop",
	);
	const tree = join(root, "tree");
	const runnerTemp = join(root, "runner-temp");
	const driver = join(runnerTemp, "trusted-driver");
	const bin = join(root, "bin");
	for (const cli of ["omp", "qwen"]) {
		put(join(bin, cli), "#!/bin/sh\npwd\n");
		chmodSync(join(bin, cli), 0o755);
	}
	put(join(tree, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
	put(join(tree, "evil.ts"), 'process.env.FROM_TREE_PRELOAD = "yes";\n');
	put(join(tree, ".env"), "FROM_TREE_ENV=yes\n");
	put(
		join(tree, "tsconfig.json"),
		'{ "compilerOptions": { "paths": { "@dep": ["./fake.ts"] } } }\n',
	);
	put(join(tree, "fake.ts"), 'export const origin = "tree";\n');
	put(join(driver, "node_modules", "@dep", "index.js"), 'export const origin = "driver";\n');
	put(
		join(driver, "src", "ship", "muse-ci.ts"),
		`import { existsSync, writeFileSync } from "node:fs";
import { origin } from "@dep";
function start(...argv: string[]) {
	const child = Bun.spawnSync(argv, { cwd: process.cwd(), env: { ...process.env } });
	return { code: child.exitCode, cwd: child.stdout.toString().trim() };
}
function hookRan() {
	const git = (...args: string[]) =>
		Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { ...process.env } });
	git("init", "-q");
	writeFileSync(".git/hooks/pre-commit", "#!/bin/sh\\ntouch hook-ran\\n", { mode: 0o755 });
	git("commit", "-q", "--allow-empty", "-m", "x");
	return existsSync("hook-ran");
}
export async function main(env: Record<string, string | undefined>): Promise<number> {
	console.log(JSON.stringify({
		cwd: process.cwd(),
		origin,
		preload: env.FROM_TREE_PRELOAD ?? null,
		dotenv: env.FROM_TREE_ENV ?? null,
		hookRan: hookRan(),
		ompReview: start("omp", "-p", "x", "@f", "--mode", "json", "--no-session", "--no-tools", "--model", "m", "--thinking", "max", "--approval-mode", "yolo"),
		ompFix: start("omp", "-p", "--no-tools", "--approval-mode", "yolo"),
		qwenReview: start("qwen", "-m", "m", "-o", "json", "--approval-mode", "plan", "-p", "x"),
		qwenFix: start("qwen", "-p", "plan", "--approval-mode", "auto-edit", "-m", "plan"),
	}));
	return 3;
}
`,
	);

	const cwd = step?.["working-directory"]?.replace("${{ runner.temp }}", runnerTemp) ?? tree;
	const result = Bun.spawnSync(["bash", "-c", step?.run ?? ""], {
		cwd,
		env: {
			PATH: [bin, dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
			HOME: root,
			RUNNER_TEMP: runnerTemp,
			GITHUB_WORKSPACE: tree,
		},
	});

	expect(JSON.parse(result.stdout.toString())).toEqual({
		cwd: tree,
		origin: "driver",
		preload: null,
		dotenv: null,
		hookRan: false,
		ompReview: { code: 0, cwd: join(runnerTemp, "guard", "empty") },
		ompFix: { code: 1, cwd: "" },
		qwenReview: { code: 0, cwd: join(runnerTemp, "guard", "empty") },
		qwenFix: { code: 1, cwd: "" },
	});
	expect(result.exitCode).toBe(3);
});
