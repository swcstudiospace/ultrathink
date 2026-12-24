// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectHost } from "../host/detect.ts";
import { stateDirForHost } from "../host/paths.ts";
import { codexHookCommand, CODEX_HOOK_TIMEOUT_SECONDS } from "./codex.ts";
import {
	installRuntime,
	uninstallRuntime,
	type EngineOptions,
	type InstallOptions,
} from "./engine.ts";
import { RUNTIMES, findRuntime } from "./runtimes.ts";
import { put, scratchTree } from "./test.fixtures.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

let scratch: string;
let home: string;
let clone: string;
let cwd: string;

beforeEach(() => {
	({ scratch, home, clone, cwd } = scratchTree());
});

afterEach(() => {
	rmSync(scratch, { recursive: true, force: true });
});

function options(overrides: Partial<InstallOptions> = {}): InstallOptions {
	return {
		runtimes: RUNTIMES,
		cloneRoot: clone,
		home,
		cwd,
		env: {},
		scope: "global",
		runtime: "codex",
		dryRun: false,
		...overrides,
	};
}

async function install(overrides: Partial<InstallOptions> = {}) {
	const outcome = await installRuntime(options(overrides));
	if (outcome.kind !== "done") throw new Error(outcome.message);
	return outcome.items;
}

async function uninstall(overrides: Partial<EngineOptions> = {}) {
	const outcome = await uninstallRuntime(options(overrides));
	if (outcome.kind !== "done") throw new Error(outcome.message);
	return outcome.items;
}

const root = () => join(home, ".codex");
const hooksFile = () => join(root(), "hooks.json");
const command = () => codexHookCommand(clone);

function readHooks(): {
	hooks: Record<string, { hooks: { type: string; command: string; timeout?: number }[] }[]>;
} {
	return JSON.parse(readFileSync(hooksFile(), "utf8"));
}

function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

describe("codex descriptor", () => {
	test("registers json hooks while gating stays unverified", () => {
		const codex = findRuntime("codex");
		expect(codex?.hooks).toBe("json");
		expect(codex?.gating).toBe("unverified");
		expect(codex?.configRoot.defaults[0]).toBe("~/.codex");
	});
});

describe("codex hook registration", () => {
	test("creates hooks.json with the UserPromptSubmit command hook when none exists", async () => {
		const [item] = await install();
		expect(item?.status).toBe("installed");
		expect(readHooks()).toEqual({
			hooks: {
				UserPromptSubmit: [
					{
						hooks: [
							{
								type: "command",
								command: command(),
								timeout: CODEX_HOOK_TIMEOUT_SECONDS,
							},
						],
					},
				],
			},
		});
		expect(command()).toBe(`'${join(clone, "hooks", "codex-prompt")}'`);
		const manifest = JSON.parse(
			readFileSync(join(root(), "ultrathink-runtime", "manifest.json"), "utf8"),
		) as { edits: { kind: string; file: string }[] };
		expect(manifest.edits).toEqual([expect.objectContaining({ kind: "hook", file: "hooks.json" })]);
	});

	test("preserves existing hooks.json entries and uninstall restores the file exactly", async () => {
		const userHooks = `${JSON.stringify(
			{
				hooks: {
					UserPromptSubmit: [
						{ hooks: [{ type: "command", command: "/user/own-prompt", timeout: 30 }] },
					],
					Stop: [{ hooks: [{ type: "command", command: "/user/stop" }] }],
				},
				other: true,
			},
			null,
			2,
		)}\n`;
		put(hooksFile(), userHooks);

		const [item] = await install();
		expect(item?.status).toBe("installed");
		const parsed = readHooks() as unknown as {
			hooks: Record<string, { hooks: { type: string; command: string }[] }[]>;
			other: boolean;
		};
		expect(parsed.other).toBe(true);
		expect(parsed.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "/user/stop" }] }]);
		expect(parsed.hooks.UserPromptSubmit?.map((group) => group.hooks[0]?.command)).toEqual([
			"/user/own-prompt",
			command(),
		]);

		const [removed] = await uninstall();
		expect(removed?.status).toBe("removed");
		expect(readFileSync(hooksFile(), "utf8")).toBe(userHooks);
	});

	test("is idempotent: a rerun appends the command only once and reports unchanged", async () => {
		await install();
		const [again] = await install();
		expect(again?.status).toBe("unchanged");
		expect(occurrences(readFileSync(hooksFile(), "utf8"), command())).toBe(1);
	});

	test("does not duplicate a command the user already registered in another group", async () => {
		put(
			hooksFile(),
			`${JSON.stringify({
				hooks: {
					UserPromptSubmit: [
						{ matcher: "", hooks: [{ type: "command", command: command(), timeout: 600 }] },
					],
				},
			})}\n`,
		);
		await install();
		expect(occurrences(readFileSync(hooksFile(), "utf8"), command())).toBe(1);
		const [removed] = await uninstall();
		expect(removed?.status).toBe("removed");
		// The user's own registration is theirs: uninstall leaves it in place.
		expect(occurrences(readFileSync(hooksFile(), "utf8"), command())).toBe(1);
	});

	test("uninstall removes a hooks.json the install created", async () => {
		await install();
		expect(existsSync(hooksFile())).toBe(true);
		const [removed] = await uninstall();
		expect(removed?.status).toBe("removed");
		expect(existsSync(hooksFile())).toBe(false);
	});
});

describe("hooks/codex-prompt wrapper", () => {
	test("the registered command runs through a shell from a clone path with a space and a quote", async () => {
		const spaced = join(scratch, "Jane O'Doe", "clone");
		cpSync(clone, spaced, { recursive: true });
		put(join(spaced, "hooks", "codex-prompt"), "#!/bin/sh\nprintf ran\n");
		chmodSync(join(spaced, "hooks", "codex-prompt"), 0o755);
		await install({ cloneRoot: spaced });
		const registered = readHooks().hooks.UserPromptSubmit?.[0]?.hooks[0]?.command ?? "";

		const run = spawnSync("sh", ["-c", registered], { encoding: "utf8", input: "{}" });
		expect(run.status).toBe(0);
		expect(run.stdout).toBe("ran");
	});
	test("codex is an accepted host with its own state dir", () => {
		expect(detectHost({ ULTRATHINK_HOST: "codex" })).toBe("codex");
		expect(stateDirForHost("codex", { CODEX_HOME: "/codex-home" })).toBe(
			join("/codex-home", "ultrathink"),
		);
	});

	test("forces ULTRATHINK_HOST=codex and execs hooks/uplift.ts", () => {
		const fixture = join(scratch, "wrapper-fixture");
		const wrapper = join(fixture, "hooks", "codex-prompt");
		mkdirSync(join(fixture, "bin"), { recursive: true });
		mkdirSync(dirname(wrapper), { recursive: true });
		copyFileSync(join(REPO_ROOT, "hooks", "codex-prompt"), wrapper);
		chmodSync(wrapper, 0o755);
		expect(statSync(join(REPO_ROOT, "hooks", "codex-prompt")).mode & 0o111).not.toBe(0);
		// Stub the bun launcher the wrapper execs: it reports the env it inherited.
		put(join(fixture, "bin", "run-bun"), '#!/bin/sh\nprintf "%s %s\\n" "$ULTRATHINK_HOST" "$1"\n');
		chmodSync(join(fixture, "bin", "run-bun"), 0o755);

		const run = spawnSync("sh", [wrapper], { encoding: "utf8", input: "{}" });
		expect(run.status).toBe(0);
		expect(run.stdout).toBe(`codex ${join(fixture, "hooks", "uplift.ts")}\n`);
	});
});
