// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

test("the reviewer step takes no Bun config from the pull request tree it reviews", () => {
	const step = workflow.jobs["muse-review"].steps.find(
		(candidate) => candidate.name === "Run Muse review + fix loop",
	);
	const tree = join(root, "tree");
	const driver = join(root, "trusted-driver");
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
		`import { origin } from "@dep";
export async function main(env: Record<string, string | undefined>): Promise<number> {
	console.log(JSON.stringify({
		cwd: process.cwd(),
		origin,
		preload: env.FROM_TREE_PRELOAD ?? null,
		dotenv: env.FROM_TREE_ENV ?? null,
	}));
	return 3;
}
`,
	);

	const cwd = step?.["working-directory"]?.replace("${{ runner.temp }}", root) ?? tree;
	const result = Bun.spawnSync(["bash", "-c", step?.run ?? ""], {
		cwd,
		env: {
			PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
			HOME: root,
			RUNNER_TEMP: root,
			GITHUB_WORKSPACE: tree,
		},
	});

	expect(result.stderr.toString()).toBe("");
	expect(JSON.parse(result.stdout.toString())).toEqual({
		cwd: tree,
		origin: "driver",
		preload: null,
		dotenv: null,
	});
	expect(result.exitCode).toBe(3);
});
