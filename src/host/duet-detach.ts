// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Starts a run's worker outside the caller's process tree. A connector that restarts kills everything in its own
 * service, so the worker goes to the user's systemd manager as a transient unit, `ut-<runId>`. Without a user manager it
 * is a plain detached process, which outlives the shell but not a service that kills its whole control group. No route
 * needs root.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ENV_REGISTRY } from "../env-registry.ts";
import { hasSecretShape } from "../redact.ts";
import type { LaunchMode } from "./duet-run.ts";

export interface Launch {
	mode: Exclude<LaunchMode, "foreground">;
	unit?: string;
	/** Secret variables of the caller that the worker does not get; the names only. */
	withheld: string[];
}

const SYSTEMD_TIMEOUT_MS = 10_000;

/** What a worker needs from the caller besides the registered ultrathink settings. */
const BASE_ENV = [
	"PATH",
	"HOME",
	"LANG",
	"LC_ALL",
	"TZ",
	"TMPDIR",
	"XDG_CONFIG_HOME",
	"XDG_STATE_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"BUN",
	"BUN_INSTALL",
	"CLAUDE_CONFIG_DIR",
	"GROK_HOME",
];

export function unitName(runId: string): string {
	return `ut-${runId}`;
}

/**
 * The settings handed to a unit. A unit's environment can be read back with `systemctl show`, so a secret never goes in:
 * the worker uses the logins the model CLIs keep on disk.
 */
function unitEnv(env: Record<string, string | undefined>): {
	pass: Array<[string, string]>;
	withheld: string[];
} {
	const pass: Array<[string, string]> = [];
	const withheld: string[] = [];
	const secretNames = new Set(ENV_REGISTRY.filter((row) => row.secret).map((row) => row.name));
	for (const name of new Set([...BASE_ENV, ...ENV_REGISTRY.map((row) => row.name)])) {
		const value = env[name];
		if (!value) continue;
		if (secretNames.has(name) || hasSecretShape(`${name}=${value}`) || /[\r\n]/.test(value))
			withheld.push(name);
		else pass.push([name, value]);
	}
	return { pass, withheld };
}

/** A login shell exports XDG_RUNTIME_DIR; a service often does not, although the user's manager is running. */
function managerEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	const uid = process.getuid?.();
	if (env.XDG_RUNTIME_DIR || uid === undefined) return env;
	const dir = `/run/user/${uid}`;
	return existsSync(dir) ? { ...env, XDG_RUNTIME_DIR: dir } : env;
}

function succeeds(cmd: string, args: string[], env: Record<string, string | undefined>): boolean {
	const result = spawnSync(cmd, args, { env, stdio: "ignore", timeout: SYSTEMD_TIMEOUT_MS });
	return result.status === 0;
}

export function launchWorker(input: {
	/** Root of the ultrathink checkout. */
	home: string;
	runId: string;
	project: string;
	env?: Record<string, string | undefined>;
}): Launch {
	const env = managerEnv(input.env ?? process.env);
	const command = [join(input.home, "bin", "ultrathink-duet"), "resume", input.runId];
	if (succeeds("systemctl", ["--user", "show-environment"], env)) {
		const unit = unitName(input.runId);
		const { pass, withheld } = unitEnv(env);
		const args = [
			"--user",
			"--collect",
			"--quiet",
			`--unit=${unit}`,
			`--working-directory=${input.project}`,
			"--property=UMask=0077",
			...pass.map(([name, value]) => `--setenv=${name}=${value}`),
			"--",
			...command,
		];
		if (succeeds("systemd-run", args, env)) return { mode: "systemd", unit, withheld };
	}
	const [file, ...args] = command as [string, ...string[]];
	spawn(file, args, { cwd: input.project, env, detached: true, stdio: "ignore" }).unref();
	return { mode: "process", withheld: [] };
}
