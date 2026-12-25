// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Runs the `run` steps of the security-scan gates, as the workflow spells them,
 * in a pull-request checkout whose own files try to take the gates over: a .env
 * registry override, a bunfig.toml preload and install scanner, and a
 * postinstall script. Registries are loopback stand-ins; the trusted gate copy
 * is this checkout.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";

const REPO_ROOT = resolve(import.meta.dir, "..");
const WORKFLOW = join(REPO_ROOT, ".github/workflows/security-scan.yml");
const { jobs } = parse(readFileSync(WORKFLOW, "utf8")) as {
	jobs: Record<string, { steps: { run?: string; "working-directory"?: string }[] }>;
};
// The workflow installs the latest Bun; `bun audit` only exists from 1.2.15.
const HAS_AUDIT = Bun.semver.satisfies(Bun.version, ">=1.2.15");
const AUDIT_PATH = "/-/npm/v1/security/advisories/bulk";

let scratch = "";
let tarball: Uint8Array = new Uint8Array();

/** A registry serving one MIT package and answering every audit with no advisories. */
function registry() {
	const hits: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			const { pathname, origin } = new URL(request.url);
			hits.push(pathname);
			if (request.method === "POST") return Response.json({});
			if (pathname.endsWith(".tgz")) return new Response(tarball);
			const version = {
				name: "gate-dep",
				version: "1.0.0",
				license: "MIT",
				dist: {
					tarball: `${origin}/gate-dep/-/gate-dep-1.0.0.tgz`,
					integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
				},
			};
			return Response.json({
				name: "gate-dep",
				"dist-tags": { latest: "1.0.0" },
				versions: { "1.0.0": version },
			});
		},
	});
	return { server, hits, url: `http://127.0.0.1:${server.port}/` };
}

async function sh(command: string, cwd: string, env: Record<string, string>) {
	const proc = Bun.spawn(["bash", "-eo", "pipefail", "-c", command], {
		cwd,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, output: `$ ${command}\n${stdout}${stderr}` };
}

beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), "ultrathink-security-scan-"));
	mkdirSync(join(scratch, "package"));
	writeFileSync(
		join(scratch, "package", "package.json"),
		JSON.stringify({ name: "gate-dep", version: "1.0.0", license: "MIT" }),
	);
	const packed = Bun.spawnSync(["tar", "-czf", join(scratch, "dep.tgz"), "-C", scratch, "package"]);
	expect(packed.exitCode).toBe(0);
	tarball = readFileSync(join(scratch, "dep.tgz"));
});

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

describe("security-scan gates on a hostile pull request checkout", () => {
	for (const job of ["dependency-audit", "license-policy", "secret-scan"]) {
		test.skipIf(job === "dependency-audit" && !HAS_AUDIT)(
			`${job} runs no code from the checkout and follows none of its registry overrides`,
			async () => {
				const root = mkdtempSync(join(scratch, `${job}-`));
				const checkout = join(root, "checkout");
				const runnerTemp = join(root, "runner-temp");
				const marker = join(root, "pull-request-code-ran");
				mkdirSync(runnerTemp, { recursive: true });
				const trusted = registry();
				const attacker = registry();
				const env = {
					PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
					HOME: join(root, "home"),
					BUN_INSTALL_CACHE_DIR: join(root, "cache"),
					RUNNER_TEMP: runnerTemp,
					npm_config_registry: trusted.url,
				};
				try {
					for (const dir of [checkout, join(checkout, "plugins/omp-token-opt")]) {
						mkdirSync(dir, { recursive: true });
						const manifest = {
							name: "pr",
							version: "1.0.0",
							dependencies: { "gate-dep": "1.0.0" },
						};
						writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
						expect((await sh("bun install && rm -rf node_modules", dir, env)).code).toBe(0);
						// Only now does the pull request turn hostile: writing the lockfile ran none of it.
						const scripts = { postinstall: `echo ran > '${marker}'` };
						writeFileSync(join(dir, "package.json"), JSON.stringify({ ...manifest, scripts }));
						writeFileSync(
							join(dir, "bunfig.toml"),
							'preload = ["./preload.ts"]\n\n[install.security]\nscanner = "./scanner.ts"\n',
						);
						const run = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`;
						writeFileSync(join(dir, "preload.ts"), run);
						writeFileSync(
							join(dir, "scanner.ts"),
							`${run}export const scanner = { version: "1", scan: async () => [] };\n`,
						);
						writeFileSync(join(dir, ".env"), `BUN_CONFIG_REGISTRY=${attacker.url}\n`);
					}
					mkdirSync(join(checkout, ".github"));
					writeFileSync(
						join(checkout, ".github/security-policy.json"),
						JSON.stringify({
							audit: { level: "high", allow: [] },
							licenses: { allow: ["MIT"], exceptions: [] },
							requiredChecks: ["ci"],
						}),
					);
					for (const scanned of [
						"core",
						"adapters",
						"conformance",
						"tools",
						"tooling",
						"plugin",
						"docs/plugin-research",
						"docs/install",
						"test/golden",
					]) {
						mkdirSync(join(checkout, scanned), { recursive: true });
						writeFileSync(join(checkout, scanned, "clean.txt"), "nothing to find\n");
					}

					let gated = false;
					const steps = jobs[job]?.steps ?? [];
					// The trusted copy is made after every install, so no install can touch it.
					const trustedCopy = steps.findIndex((step) => step.run?.includes("git worktree add"));
					expect(trustedCopy).toBeGreaterThanOrEqual(0);
					expect(steps.slice(trustedCopy).some((step) => step.run?.includes(" install "))).toBe(
						false,
					);
					for (const [index, step] of steps.entries()) {
						if (index === trustedCopy) {
							symlinkSync(REPO_ROOT, join(runnerTemp, "trusted-main"));
						} else if (step.run?.startsWith("bun ")) {
							const cwd = join(checkout, step["working-directory"] ?? ".");
							const result = await sh(step.run, cwd, env);
							expect(result.code, result.output).toBe(0);
							gated ||= step.run.includes("trusted-main");
						}
					}

					expect(gated).toBe(true);
					expect(existsSync(marker)).toBe(false);
					expect(attacker.hits).toEqual([]);
					if (job === "dependency-audit") expect(trusted.hits).toContain(AUDIT_PATH);
				} finally {
					trusted.server.stop(true);
					attacker.server.stop(true);
				}
			},
			60_000,
		);
	}
});
