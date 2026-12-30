// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import pkg from "../package.json";

const REPO = join(import.meta.dir, "..");
/** Everything an entry point imports from. A missing directory fails the build check below, naming the import. */
const SHIPPED = [
	"adapters",
	"bin",
	"clients",
	"contracts",
	"core",
	"hooks",
	"hosts",
	"plugins",
	"scripts",
	"services",
	"src",
	"package.json",
];
/** Omp loads its extension with its own packages in place, so those are the host's to resolve. */
const HOST_PROVIDED = ["@oh-my-pi/*"];

const read = (path: string): string => readFileSync(join(REPO, path), "utf8");

/** Every TypeScript file something outside the repository starts: launchers, hooks, extensions, systemd units. */
function entryPoints(): string[] {
	const launched = readdirSync(join(REPO, "bin"))
		.filter((name) => name.startsWith("ultrathink"))
		.flatMap((name) =>
			[...read(`bin/${name}`).matchAll(/"\$root\/([\w./-]+\.ts)"/g)].map((match) => match[1]),
		);
	const units = readdirSync(join(REPO, "deploy"))
		.filter((name) => name.endsWith(".service"))
		.flatMap((name) =>
			[...read(`deploy/${name}`).matchAll(/^ExecStart=.*?\b((?:services|src)\/\S+\.ts)/gm)].map(
				(match) => match[1],
			),
		);
	const hooks = readdirSync(join(REPO, "hooks"))
		.filter((name) => name.endsWith(".ts") && !/\.(test|helpers)\.ts$/.test(name))
		.map((name) => `hooks/${name}`);
	const extensions = pkg.omp.extensions.map((path) => path.replace("./", ""));
	return [...new Set([...launched, ...units, ...hooks, ...extensions] as string[])].sort();
}

/** An empty node_modules is what stops Bun from fetching a missing package itself. */
describe("entry points in a tree without installed packages", () => {
	let root = "";
	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "ultrathink-entry-points-"));
		mkdirSync(join(root, "node_modules"));
		for (const name of SHIPPED) {
			cpSync(join(REPO, name), join(root, name), {
				recursive: true,
				filter: (source) => basename(source) !== "node_modules",
			});
		}
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("finds the launchers, hooks, services and extensions", () => {
		const found = entryPoints();
		for (const path of [
			"hooks/uplift.ts",
			"services/review-app/server.ts",
			"services/ultrathink/server.ts",
			"src/continuum/cli.ts",
			"src/host/omp.ts",
			"src/kb/cli.ts",
			"src/kb/ping-main.ts",
		]) {
			expect(found).toContain(path);
		}
	});

	test.each(entryPoints())("%s resolves every import", async (path) => {
		const built = await Bun.build({
			entrypoints: [join(root, path)],
			target: "bun",
			external: HOST_PROVIDED,
			throw: false,
		});
		expect(built.logs.filter((log) => log.level === "error").map(String)).toEqual([]);
		expect(built.success).toBe(true);
	});

	test.each([
		["ultrathink-kb", "status"],
		["ultrathink-wave", "--help"],
	])("bin/%s %s starts", (name, argument) => {
		const run = Bun.spawnSync([join(root, "bin", name), argument], {
			cwd: root,
			env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: root },
		});
		expect(run.stderr.toString()).not.toMatch(/Cannot find (package|module)/);
		expect(run.stdout.toString().trim()).not.toBe("");
	});
});
