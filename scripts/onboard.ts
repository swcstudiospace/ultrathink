#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * scripts/onboard.ts - one chained onboarding run for a fresh checkout.
 *
 * Chain: install check → setup apply → feature selection (persisted to the
 * user config) → MCP probe (spawned local probe or remote fetch probe;
 * degraded, never fatal) → credential login prompts (Greptile, Linear, Notion
 * - each optional, skipping degrades to untracked providers and is reported,
 * never fatal) → Notion one-click tracker init → per-agent runtime install →
 * verify step that reports green or the missing pieces. `--check` runs only
 * verify. `--repair` runs setup + verify, then prompts for a remedy for each
 * missing piece that has one (MCP choice, credential logins) and verifies
 * again; non-interactive repair reports the missing pieces.
 *
 * Every credential step is optional by design: the chain runs end to end with
 * zero, some, or all credentials present. Missing pieces are reported by the
 * verify step; only a failed install check or setup apply fails the run.
 * Tracking off by selection (`--skip-tracking`) skips Notion/Linear auth and
 * notion-init and counts as satisfied, as does reviewer `none` for Greptile.
 *
 * Usage:
 *   bun scripts/onboard.ts [--yes] [--check] [--repair] [--notion-parent <url-or-id>] [--notion-title <t>]
 *     [--skip-setup] [--skip-auth] [--skip-notion-init] [--skip-verify]
 *     [--skip-tracking|--no-tracking] [--reviewer <greptile|coderabbit|claude|none>]
 *     [--mcp-mode <remote|local>] [--mcp-url <url>] [--agents <comma list|all|none>] [--probe-timeout <ms>] [--json]
 * `--yes` (or a non-TTY stdin) never prompts: uncredentialed providers are
 * recorded as skipped. Without it, each missing credential offers an
 * interactive login before degrading to skipped, and (unless `--mcp-mode`
 * or `--mcp-url` was passed) the MCP target is always asked for and must be
 * explicitly confirmed; an empty/abort answer leaves MCP unconfigured.
 */
import {
	existsSync,
	lstatSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { devNull, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../src/claude/atomic.ts";
import { loadConfig, userConfigPath } from "../src/config.ts";
import { checkOne } from "../src/mcp/cli.ts";
import { loginHint } from "../src/mcp/client.ts";
import { status as authStatusList } from "../src/mcp/oauth.ts";
import type { McpProviderId } from "../src/mcp/providers.ts";
import { MCP_PROVIDER_IDS, MCP_PROVIDERS, PROVIDERS } from "../src/mcp/providers.ts";
import { storePath } from "../src/mcp/store.ts";
import { installRuntime, listRuntimes } from "../src/runtime-install/engine.ts";
import { RUNTIMES } from "../src/runtime-install/runtimes.ts";
import { apply, applyReport, status as setupStatus, type Run } from "./setup.ts";
import {
	DEFAULT_REMOTE_URL,
	validateRemoteUrl,
} from "../plugins/ultrathink-opencode/src/mcp-target.ts";

export const ONBOARD_PROVIDERS: readonly McpProviderId[] = MCP_PROVIDER_IDS;

export const REVIEWERS = ["greptile", "coderabbit", "claude", "none"] as const;
export type Reviewer = (typeof REVIEWERS)[number];
export const MCP_MODES = ["remote", "local"] as const;
export type McpMode = (typeof MCP_MODES)[number];
/** Agent ids `--agents` accepts: the runtime-install registry. */
export const ONBOARD_AGENT_IDS: readonly string[] = RUNTIMES.map((runtime) => runtime.id);
/** `--agents` selection: `all` = every detected agent, a list = that subset, `[]` = none. */
export type AgentsSelection = readonly string[] | "all";

export interface StepReport {
	step: string;
	ok: boolean;
	skipped: boolean;
	detail: string;
}

export interface OnboardOptions {
	nonInteractive: boolean;
	skipSetup: boolean;
	skipAuth: boolean;
	skipNotionInit: boolean;
	skipVerify: boolean;
	/** `--check`: verify only - no mutating step runs (setup, features, auth, notion-init, agents, probe). */
	checkOnly: boolean;
	/** `--repair`: setup + verify, then prompt for a remedy for each missing piece that has one, then verify again. Incompatible with `--check`. */
	repairMode: boolean;
	notionParent: string | undefined;
	notionTitle: string | undefined;
	skipTracking: boolean;
	reviewer: Reviewer;
	mcpMode: McpMode;
	/** Custom/hosted MCP URL for remote mode; undefined means the hosted default. */
	mcpUrl: string | undefined;
	/** True when `--mcp-mode` or `--mcp-url` was passed, so the interactive MCP choice is not asked. */
	mcpModeProvided: boolean;
	agents: AgentsSelection;
	/** `--probe-timeout`: bound for the default MCP probes, in ms; undefined uses the probe default. */
	probeTimeoutMs: number | undefined;
}

/** The MCP target the probe step checks, as resolved by the features step. */
export interface McpProbeTarget {
	mode: McpMode;
	url: string | undefined;
}

/** A probe outcome: `ok` means the target answered initialize + tools/list. Failure is detail, never a throw contract. */
export interface McpProbeResult {
	ok: boolean;
	detail: string;
}

/** The feature choices the features step persists into the user config. */
export interface FeatureSelection {
	trackEnabled: boolean;
	reviewer: Reviewer;
	mcpMode: McpMode;
	/** Remote MCP URL persisted alongside `mcpMode`; undefined for local mode or an unconfirmed choice. */
	mcpUrl: string | undefined;
	agents: readonly string[];
}

/** One agent the runtime installer can target, with its detected config root. */
export interface AgentInfo {
	id: string;
	configRoot: string | undefined;
	detected: boolean;
}

/** The config fields verify and the auth gating read back. */
export interface ConfigSnapshot {
	linearTeam: string;
	notionDataSource: string;
	trackEnabled: boolean;
	shipReviewer: string;
	mcpMode: string;
	mcpUrl: string;
	agents: readonly string[];
}

/** A spawned local MCP child, as the local probe drives it: one initialize line in, response lines out. */
export interface LocalMcpChild {
	stdin: { write(text: string): void };
	stdout: AsyncIterable<string>;
	/** Terminates the child and reaps it; called on every probe exit path. */
	close(): Promise<void> | void;
}

/** Spawns the local MCP entry for the probe; undefined spawns the real entry. */
export type SpawnLocalMcp = (cmd: string[]) => LocalMcpChild | Promise<LocalMcpChild>;

export interface OnboardDeps {
	repoRoot: string;
	env: Record<string, string | undefined>;
	/** The `claude` runner for setup apply/status; undefined runs the real CLI. */
	run: Run | undefined;
	authStatus: () => { provider: string; kind: string; ready: boolean; detail: string }[];
	checkProvider: (id: McpProviderId) => Promise<number>;
	readConfig: () => ConfigSnapshot;
	runMcp: (args: string[]) => Promise<number>;
	ask: ((question: string) => Promise<string | undefined>) | undefined;
	/** Persists feature choices into the user config; undefined writes the real user config file. */
	writeFeatures: ((selection: FeatureSelection) => void | Promise<void>) | undefined;
	/** Detected agents and their config roots; undefined queries the runtime-install registry. */
	listAgents: (() => Promise<readonly AgentInfo[]>) | undefined;
	/** Runs runtime-install for one agent, returning an exit code; undefined runs the real installer. */
	runAgentInstall: ((id: string) => Promise<number>) | undefined;
	/** Probes a chosen remote MCP target; undefined runs the real bounded fetch probe. Local targets never reach it. */
	probeMcp: ((target: McpProbeTarget) => Promise<McpProbeResult>) | undefined;
	/** Bound for the default probes, in milliseconds; ignored when `probeMcp` is injected. */
	probeTimeoutMs: number | undefined;
	/** Spawns the local MCP entry for the local probe; undefined spawns the real entry. */
	spawnLocalMcp: SpawnLocalMcp | undefined;
}

export function defaultOptions(argv: readonly string[]): OnboardOptions | string {
	const options: OnboardOptions = {
		nonInteractive: false,
		skipSetup: false,
		skipAuth: false,
		skipNotionInit: false,
		skipVerify: false,
		checkOnly: false,
		repairMode: false,
		notionParent: undefined,
		notionTitle: undefined,
		skipTracking: false,
		reviewer: "greptile",
		mcpMode: "remote",
		mcpUrl: undefined,
		mcpModeProvided: false,
		agents: "all",
		probeTimeoutMs: undefined,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--yes" || arg === "-y" || arg === "--non-interactive") {
			options.nonInteractive = true;
		} else if (arg === "--skip-setup") {
			options.skipSetup = true;
		} else if (arg === "--skip-auth") {
			options.skipAuth = true;
		} else if (arg === "--skip-notion-init") {
			options.skipNotionInit = true;
		} else if (arg === "--skip-verify") {
			options.skipVerify = true;
		} else if (arg === "--check") {
			options.checkOnly = true;
		} else if (arg === "--repair") {
			options.repairMode = true;
		} else if (arg === "--skip-tracking" || arg === "--no-tracking") {
			options.skipTracking = true;
		} else if (arg === "--notion-parent") {
			const value = argv[++i];
			if (!value) return "--notion-parent needs a value";
			options.notionParent = value;
		} else if (arg === "--notion-title") {
			const value = argv[++i];
			if (!value) return "--notion-title needs a value";
			options.notionTitle = value;
		} else if (arg === "--reviewer") {
			const value = argv[++i];
			if (!value) return "--reviewer needs a value";
			if (!(REVIEWERS as readonly string[]).includes(value))
				return `--reviewer must be one of ${REVIEWERS.join("|")}, got ${value}`;
			options.reviewer = value as Reviewer;
		} else if (arg === "--mcp-mode") {
			const value = argv[++i];
			if (!value) return "--mcp-mode needs a value";
			if (!(MCP_MODES as readonly string[]).includes(value))
				return `--mcp-mode must be one of ${MCP_MODES.join("|")}, got ${value}`;
			options.mcpMode = value as McpMode;
			options.mcpModeProvided = true;
		} else if (arg === "--mcp-url") {
			const value = argv[++i];
			if (!value) return "--mcp-url needs a value";
			try {
				options.mcpUrl = validateRemoteUrl(value);
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
			options.mcpMode = "remote";
			options.mcpModeProvided = true;
		} else if (arg === "--probe-timeout") {
			const value = argv[++i];
			if (!value) return "--probe-timeout needs a value";
			if (!/^\d+$/.test(value) || Number(value) <= 0)
				return `--probe-timeout must be a positive integer (ms), got ${value}`;
			if (Number(value) > 60000) return `--probe-timeout must be at most 60000 (ms), got ${value}`;
			options.probeTimeoutMs = Number(value);
		} else if (arg === "--agents") {
			const value = argv[++i];
			if (!value) return "--agents needs a value";
			if (value === "all") {
				options.agents = "all";
			} else if (value === "none") {
				options.agents = [];
			} else {
				const ids = value.split(",").map((id) => id.trim());
				if (ids.some((id) => id === "")) return "--agents needs a comma list, all, or none";
				const unknown = ids.find((id) => !ONBOARD_AGENT_IDS.includes(id));
				if (unknown)
					return `--agents: unknown agent: ${unknown} (known: ${ONBOARD_AGENT_IDS.join(", ")})`;
				options.agents = [...new Set(ids)];
			}
		} else if (arg === "--help" || arg === "-h") {
			return "usage: bun scripts/onboard.ts [--yes] [--check] [--repair] [--notion-parent <url-or-id>] [--notion-title <t>] [--skip-setup] [--skip-auth] [--skip-notion-init] [--skip-verify] [--skip-tracking|--no-tracking] [--reviewer <greptile|coderabbit|claude|none>] [--mcp-mode <remote|local>] [--mcp-url <url>] [--agents <comma list|all|none>] [--probe-timeout <ms>]";
		} else {
			return `unknown argument: ${arg}`;
		}
	}
	if (options.repairMode && options.checkOnly) return "--repair is incompatible with --check";
	return options;
}

/** Bun >= 1.2 (package.json engines) plus the checkout files setup apply needs. */
export function checkInstall(repoRoot: string): StepReport {
	const problems: string[] = [];
	const version = typeof Bun !== "undefined" ? Bun.version : undefined;
	if (version === undefined) {
		problems.push("bun version unreadable");
	} else {
		const major = Number(version.split(".")[0]);
		if (!Number.isInteger(major) || major < 1)
			problems.push(`bun ${version} is older than the required >=1.2`);
	}
	for (const file of ["bin/run-bun", "bin/ultrathink-mcp", "scripts/setup.ts", "src/mcp/cli.ts"]) {
		if (!existsSync(join(repoRoot, file))) problems.push(`missing ${file}`);
	}
	if (problems.length > 0)
		return { step: "install", ok: false, skipped: false, detail: problems.join("; ") };
	return { step: "install", ok: true, skipped: false, detail: `bun ${version}; checkout complete` };
}

/** Runs `claude` for setup apply/status. A missing binary reports 127, like a shell. */
function defaultRun(cmd: string[]): { stdout: string; stderr: string; code: number } {
	try {
		const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
		return {
			stdout: proc.stdout?.toString() ?? "",
			stderr: proc.stderr?.toString() ?? "",
			code: proc.exitCode ?? 1,
		};
	} catch {
		return { stdout: "", stderr: `${cmd[0]}: not found`, code: 127 };
	}
}

function applySetup(deps: OnboardDeps): StepReport {
	try {
		const result = apply(deps.repoRoot, deps.run ?? defaultRun, deps.env);
		const report = applyReport(deps.repoRoot, result, deps.env);
		return { step: "setup", ok: true, skipped: false, detail: report.join(" | ") };
	} catch (error) {
		return {
			step: "setup",
			ok: false,
			skipped: false,
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/**
 * Read-modify-write of the user config for one feature selection: every other
 * key is preserved, the write is atomic, and the file lands mode 0600 (it can
 * hold tokens). Throws, leaving the file untouched, when it is not a JSON object.
 */
export function writeFeatureSelection(path: string, selection: FeatureSelection): void {
	const text = existsSync(path) ? readFileSync(path, "utf8") : "";
	let config: unknown = {};
	if (text.trim()) {
		try {
			config = JSON.parse(text);
		} catch {
			config = undefined;
		}
	}
	if (typeof config !== "object" || config === null || Array.isArray(config)) {
		throw new Error(`cannot update ${path}: it is not a JSON object`);
	}
	const current = config as Record<string, unknown>;
	const mcp: Record<string, unknown> = { ...asRecord(current.mcp), mode: selection.mcpMode };
	if (selection.mcpUrl) mcp.url = selection.mcpUrl;
	else delete mcp.url;
	const next = {
		...current,
		track: { ...asRecord(current.track), enabled: selection.trackEnabled },
		ship: { ...asRecord(current.ship), reviewer: selection.reviewer },
		mcp,
		agents: [...selection.agents],
	};
	// Write through a symlinked config (dotfile managers); the atomic rename would otherwise replace the link.
	let target = existsSync(path) ? realpathSync(path) : path;
	// A dangling link has no real path yet: follow the chain to the file it names.
	for (let hops = 0; lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink(); hops++) {
		if (hops === 40) throw new Error(`cannot update ${path}: too many symbolic links`);
		target = resolve(realpathSync(dirname(target)), readlinkSync(target));
	}
	writeFileAtomic(target, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}

/** Agents visible to the installer, via the injected dep or the real registry listing. */
async function listAgents(deps: OnboardDeps): Promise<readonly AgentInfo[]> {
	if (deps.listAgents) return deps.listAgents();
	const outcome = await listRuntimes({
		runtimes: RUNTIMES,
		cloneRoot: deps.repoRoot,
		home: homedir(),
		cwd: deps.repoRoot,
		env: deps.env,
		scope: "global",
		runtime: "all",
	});
	if (outcome.kind === "unknown-runtime") return [];
	return outcome.items.map((item) => ({
		id: item.runtime,
		configRoot: item.configRoot,
		detected: item.detected,
	}));
}

/** The resolved agent ids: `all` expands to every detected agent. */
function selectedAgents(options: OnboardOptions, infos: readonly AgentInfo[]): string[] {
	if (options.agents === "all") return infos.filter((info) => info.detected).map((info) => info.id);
	return [...options.agents];
}

/**
 * The always-ask MCP choice (interactive runs only, and only when neither
 * `--mcp-mode` nor `--mcp-url` was passed): remote hosted, local stdio, or a
 * custom URL. The resolved target is echoed in the confirmation question and
 * must be explicitly confirmed; `no` re-asks, an invalid custom URL is
 * refused and re-asked, and an empty/abort answer leaves MCP unconfigured
 * (the current default mode is kept, but never presented as chosen).
 */
async function resolveMcpChoice(
	options: OnboardOptions,
	deps: OnboardDeps,
): Promise<{ options: OnboardOptions; unconfigured: boolean }> {
	const ask = deps.ask;
	if (options.nonInteractive || ask === undefined || options.mcpModeProvided)
		return { options, unconfigured: false };
	for (;;) {
		const choiceRaw = await ask(
			`MCP target: remote (hosted ${DEFAULT_REMOTE_URL}), local (stdio), or custom (your own URL)? [remote/local/custom] `,
		);
		if (choiceRaw === undefined || choiceRaw.trim() === "") return { options, unconfigured: true };
		const choice = choiceRaw.trim().toLowerCase();
		let mode: McpMode;
		let url: string | undefined;
		if (choice === "remote" || choice === "r") {
			mode = "remote";
			url = options.mcpUrl ?? DEFAULT_REMOTE_URL;
		} else if (choice === "local" || choice === "l") {
			mode = "local";
			url = undefined;
		} else if (choice === "custom" || choice === "c") {
			mode = "remote";
			let prompt = "MCP URL: ";
			for (;;) {
				const urlRaw = await ask(prompt);
				if (urlRaw === undefined || urlRaw.trim() === "") return { options, unconfigured: true };
				try {
					url = validateRemoteUrl(urlRaw);
					break;
				} catch (error) {
					prompt = `${error instanceof Error ? error.message : String(error)} - try again, MCP URL: `;
				}
			}
		} else {
			continue;
		}
		const target = mode === "local" ? "local (stdio)" : `remote (${url ?? DEFAULT_REMOTE_URL})`;
		const confirmRaw = await ask(`Use MCP ${target}? [y/N] `);
		if (confirmRaw === undefined || confirmRaw.trim() === "")
			return { options, unconfigured: true };
		const confirm = confirmRaw.trim().toLowerCase();
		if (confirm === "y" || confirm === "yes")
			return {
				options: { ...options, mcpMode: mode, mcpUrl: url, mcpModeProvided: true },
				unconfigured: false,
			};
		// "no" (and any other non-empty answer) re-asks the choice.
	}
}

/**
 * The features step: persists the selected tracking/reviewer/mcp/agents
 * choices into the user config before any credential work reads them back.
 */
async function applyFeatures(
	deps: OnboardDeps,
	options: OnboardOptions,
	agents: readonly string[],
	mcpUnconfigured = false,
): Promise<StepReport> {
	const selection: FeatureSelection = {
		trackEnabled: !options.skipTracking,
		reviewer: options.reviewer,
		mcpMode: options.mcpMode,
		mcpUrl: mcpUnconfigured
			? undefined
			: options.mcpMode === "remote"
				? (options.mcpUrl ?? DEFAULT_REMOTE_URL)
				: undefined,
		agents,
	};
	try {
		if (deps.writeFeatures) await deps.writeFeatures(selection);
		else writeFeatureSelection(userConfigPath(deps.env), selection);
	} catch (error) {
		return {
			step: "features",
			ok: false,
			skipped: false,
			detail: `could not record feature choices: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const mcpDetail = mcpUnconfigured
		? `mcp unconfigured - no MCP choice confirmed (default mode ${selection.mcpMode} kept, not chosen)`
		: selection.mcpMode === "local"
			? "mcp mode local (stdio)"
			: `mcp mode remote (${selection.mcpUrl ?? DEFAULT_REMOTE_URL})`;
	return {
		step: "features",
		ok: true,
		skipped: false,
		detail: `tracking ${selection.trackEnabled ? "on" : "off"}; reviewer ${selection.reviewer}; ${mcpDetail}; agents ${agents.length > 0 ? agents.join(", ") : "none"} - recorded in user config`,
	};
}

/** One JSON-RPC reply from a remote MCP endpoint, whether it arrived as plain JSON or an SSE `data:` frame. */
function parseRpcPayload(text: string): Record<string, unknown> | undefined {
	const candidates = text.includes("data:")
		? text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice("data:".length).trim())
		: [text.trim()];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			const parsed: unknown = JSON.parse(candidate);
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
				return parsed as Record<string, unknown>;
		} catch {
			// Try the next SSE frame.
		}
	}
	return undefined;
}

/** Bound for the default remote MCP probe, in milliseconds. */
export const MCP_PROBE_TIMEOUT_MS = 10_000;

/**
 * The default remote MCP probe: a bounded `initialize` + `tools/list`
 * JSON-RPC exchange against the chosen URL. The provider MCP client in
 * src/mcp/client.ts is bound to fixed provider URLs and stored credentials,
 * so it cannot probe an arbitrary hosted/custom target; this fetch speaks
 * the same wire protocol directly. Never throws: every failure (HTTP,
 * RPC error, malformed reply, timeout) is an `ok: false` result.
 */
export async function probeRemoteMcp(
	url: string,
	input: { timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<McpProbeResult> {
	const timeoutMs = input.timeoutMs ?? MCP_PROBE_TIMEOUT_MS;
	const fetchFn = input.fetchFn ?? fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const post = async (
		body: Record<string, unknown>,
		sessionId: string | undefined,
	): Promise<{
		status: number;
		sessionId: string | undefined;
		payload: Record<string, unknown> | undefined;
	}> => {
		const response = await fetchFn(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...(sessionId ? { "mcp-session-id": sessionId } : {}),
			},
			body: JSON.stringify(body),
			signal: controller.signal,
		});
		const text = await response.text();
		return {
			status: response.status,
			sessionId: response.headers.get("mcp-session-id") ?? sessionId,
			payload: text ? parseRpcPayload(text) : undefined,
		};
	};
	try {
		const init = await post(
			{
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "ultrathink-onboard", version: "0.2.0" },
				},
			},
			undefined,
		);
		if (init.status < 200 || init.status >= 300)
			return {
				ok: false,
				detail: `remote MCP at ${url} returned HTTP ${init.status} on initialize`,
			};
		if (!init.payload || "error" in init.payload)
			return { ok: false, detail: `remote MCP at ${url} did not answer initialize` };
		// The initialized notification has no reply; a failure here does not block tools/list.
		await post({ jsonrpc: "2.0", method: "notifications/initialized" }, init.sessionId).catch(
			() => undefined,
		);
		const listed = await post(
			{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
			init.sessionId,
		);
		if (listed.status < 200 || listed.status >= 300)
			return {
				ok: false,
				detail: `remote MCP at ${url} returned HTTP ${listed.status} on tools/list`,
			};
		const result = listed.payload?.result as { tools?: unknown } | undefined;
		if (!listed.payload || "error" in listed.payload || !Array.isArray(result?.tools))
			return { ok: false, detail: `remote MCP at ${url} did not answer tools/list` };
		return {
			ok: true,
			detail: `remote MCP at ${url} ready - initialize + tools/list returned ${result.tools.length} tools`,
		};
	} catch (error) {
		if (controller.signal.aborted)
			return { ok: false, detail: `remote MCP at ${url} timed out after ${timeoutMs}ms` };
		return {
			ok: false,
			detail: `remote MCP at ${url} unreachable: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The local stdio MCP entry for a checkout, mirroring the OpenCode plugin's
 * `defaultLocalCommand` rule (mcp-target.ts): POSIX spawns
 * `bin/ultrathink-connector` directly (an executable shebang script), while
 * Windows has no shebang support and runs the connector's stdio main under
 * bun instead, keeping the working directory's .env and bunfig.toml out.
 */
function localMcpCommand(repoRoot: string): string[] {
	if (process.platform === "win32") {
		const main = join(repoRoot, "services/ultrathink/stdio/main.ts");
		return [
			process.execPath,
			"--no-env-file",
			`--env-file=${devNull}`,
			`--config=${devNull}`,
			main,
		];
	}
	return [join(repoRoot, "bin/ultrathink-connector")];
}

/** The default spawner: `Bun.spawn` with piped stdio, adapted to the `LocalMcpChild` contract. */
function defaultSpawnLocalMcp(cmd: string[]): LocalMcpChild {
	const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
	const stream = proc.stdout as ReadableStream<Uint8Array>;
	const stdout: AsyncIterable<string> = (async function* () {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) yield decoder.decode(value, { stream: true });
			}
		} finally {
			reader.releaseLock();
		}
	})();
	return {
		stdin: {
			write: (text) => {
				proc.stdin.write(text);
			},
		},
		stdout,
		close: async () => {
			try {
				proc.kill();
			} catch {
				// Already exited: reaping below still settles.
			}
			try {
				await proc.exited;
			} catch {
				// A close failure must never mask the probe outcome.
			}
		},
	};
}

/**
 * Reads stdout lines until the initialize reply (id 1, result, no error)
 * arrives or the overall deadline passes. `undefined` means the deadline won;
 * a child that exits without answering throws.
 */
async function readInitializeReply(
	stdout: AsyncIterable<string>,
	timeoutMs: number,
): Promise<Record<string, unknown> | undefined> {
	const iterator = stdout[Symbol.asyncIterator]();
	let buffer = "";
	const { promise: deadline, resolve: fireDeadline } = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => fireDeadline(undefined), timeoutMs);
	try {
		for (;;) {
			// Wrapped so an abandoned next() can never reject unhandled after a timeout.
			const next = iterator
				.next()
				.then((step): { kind: "step"; step: IteratorResult<string> } => ({ kind: "step", step }))
				.catch((error: unknown): { kind: "error"; error: unknown } => ({ kind: "error", error }));
			const raced = await Promise.race([next, deadline]);
			if (raced === undefined) return undefined;
			if (raced.kind === "error") throw raced.error;
			const step = raced.step;
			if (!step || step.done) throw new Error("exited without answering initialize");
			buffer += step.value;
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				const payload = parseRpcPayload(line);
				if (payload && payload.id === 1 && "result" in payload && !("error" in payload))
					return payload;
			}
		}
	} finally {
		clearTimeout(timer);
		try {
			void iterator.return?.().catch(() => undefined);
		} catch {
			// The child is closed by the caller on every path.
		}
	}
}

/**
 * The default local MCP probe: spawns the local entry, writes one initialize
 * JSON-RPC line, and awaits its reply within the probe timeout. The child is
 * terminated and reaped on every path. Never throws: every failure (spawn,
 * RPC error, malformed reply, timeout) is an `ok: false` result.
 */
export async function probeLocalMcp(
	cmd: string[],
	input: { timeoutMs?: number; spawn?: SpawnLocalMcp } = {},
): Promise<McpProbeResult> {
	const timeoutMs = input.timeoutMs ?? MCP_PROBE_TIMEOUT_MS;
	const spawn = input.spawn ?? defaultSpawnLocalMcp;
	const label = `local (stdio) MCP at ${cmd.join(" ")}`;
	let child: LocalMcpChild;
	try {
		child = await spawn(cmd);
	} catch (error) {
		return {
			ok: false,
			detail: `${label} could not start: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	try {
		child.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "ultrathink-onboard", version: "0.2.0" },
				},
			})}\n`,
		);
		const reply = await readInitializeReply(child.stdout, timeoutMs);
		if (reply === undefined)
			return {
				ok: false,
				detail: `${label} timed out after ${timeoutMs}ms waiting for initialize`,
			};
		const serverInfo = (reply.result as { serverInfo?: { name?: string } } | undefined)?.serverInfo;
		return {
			ok: true,
			detail: serverInfo?.name
				? `${label} ready - initialize returned ${serverInfo.name}`
				: `${label} ready - initialize answered`,
		};
	} catch (error) {
		return {
			ok: false,
			detail: `${label} did not answer initialize: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		try {
			await child.close();
		} catch {
			// A close failure must never mask the probe outcome.
		}
	}
}

/**
 * The mcp-probe step, after features: checks the chosen MCP target is
 * actually answering. Remote targets go through `deps.probeMcp` (or the
 * default fetch probe); local targets spawn the local entry through
 * `deps.spawnLocalMcp` (or the default spawner) for one initialize line.
 * An unconfigured MCP (no target confirmed) skips. Every non-ready outcome
 * is `ok: true, skipped: true`: the probe never fails the install or blocks green.
 */
async function probeMcpStep(
	deps: OnboardDeps,
	options: OnboardOptions,
	mcpUnconfigured: boolean,
): Promise<StepReport> {
	// The injected `deps.probeTimeoutMs` wins; else the `--probe-timeout` option
	// (both default probes accept it). The `deps.probeMcp` seam stub's signature
	// has no timeout parameter, so that path keeps ignoring it.
	const probeTimeoutMs = deps.probeTimeoutMs ?? options.probeTimeoutMs;
	if (mcpUnconfigured)
		return {
			step: "mcp-probe",
			ok: true,
			skipped: true,
			detail: "MCP unconfigured - probe skipped (no target chosen)",
		};
	if (options.mcpMode === "local") {
		try {
			const result = await probeLocalMcp(localMcpCommand(deps.repoRoot), {
				timeoutMs: probeTimeoutMs,
				spawn: deps.spawnLocalMcp,
			});
			return result.ok
				? { step: "mcp-probe", ok: true, skipped: false, detail: result.detail }
				: {
						step: "mcp-probe",
						ok: true,
						skipped: true,
						detail: `MCP probe degraded: ${result.detail} - install continues`,
					};
		} catch (error) {
			return {
				step: "mcp-probe",
				ok: true,
				skipped: true,
				detail: `MCP probe degraded: ${error instanceof Error ? error.message : String(error)} - install continues`,
			};
		}
	}
	const url = options.mcpUrl ?? DEFAULT_REMOTE_URL;
	try {
		const result = deps.probeMcp
			? await deps.probeMcp({ mode: "remote", url })
			: await probeRemoteMcp(url, { timeoutMs: probeTimeoutMs });
		return result.ok
			? { step: "mcp-probe", ok: true, skipped: false, detail: result.detail }
			: {
					step: "mcp-probe",
					ok: true,
					skipped: true,
					detail: `MCP probe degraded: ${result.detail} - install continues`,
				};
	} catch (error) {
		return {
			step: "mcp-probe",
			ok: true,
			skipped: true,
			detail: `MCP probe degraded: ${error instanceof Error ? error.message : String(error)} - install continues`,
		};
	}
}

/**
 * The agents step: runs runtime-install for each selected agent whose config
 * root exists. Undetected agents degrade to skipped, never a failure.
 */
async function applyAgents(
	deps: OnboardDeps,
	agents: readonly string[],
	infos: readonly AgentInfo[],
): Promise<StepReport[]> {
	if (agents.length === 0)
		return [
			{
				step: "agents",
				ok: true,
				skipped: true,
				detail: "no agents selected - skipped by selection",
			},
		];
	const reports: StepReport[] = [];
	for (const id of agents) {
		const info = infos.find((candidate) => candidate.id === id);
		if (!info?.detected || !info.configRoot) {
			reports.push({
				step: `agents:${id}`,
				ok: true,
				skipped: true,
				detail: `${id}: config root not detected - skipped`,
			});
			continue;
		}
		let code: number;
		if (deps.runAgentInstall) {
			code = await deps.runAgentInstall(id);
		} else {
			const outcome = await installRuntime({
				runtimes: RUNTIMES,
				cloneRoot: deps.repoRoot,
				home: homedir(),
				cwd: deps.repoRoot,
				env: deps.env,
				scope: "global",
				runtime: id,
			});
			code =
				outcome.kind === "unknown-runtime"
					? 2
					: outcome.items.some((item) => item.status === "failed")
						? 1
						: 0;
		}
		reports.push(
			code === 0
				? {
						step: `agents:${id}`,
						ok: true,
						skipped: false,
						detail: `${id}: runtime installed (${info.configRoot})`,
					}
				: {
						step: `agents:${id}`,
						ok: true,
						skipped: true,
						detail: `${id}: runtime-install exited ${code} - skipped`,
					},
		);
	}
	return reports;
}

/**
 * One provider's credential step. A stored credential (API key or OAuth) passes
 * untouched. Otherwise an interactive run offers the login; anything else -
 * non-interactive, a declined prompt, a failed login - degrades to skipped
 * with the manual command, never a failure.
 */
async function authProvider(
	deps: OnboardDeps,
	options: OnboardOptions,
	id: McpProviderId,
): Promise<StepReport> {
	const label = MCP_PROVIDERS[id].label;
	const ready = deps.authStatus().some((entry) => entry.provider === id && entry.ready);
	if (ready)
		return { step: `auth:${id}`, ok: true, skipped: false, detail: `${label} credential ready` };
	const manual =
		id === "notion"
			? "bun src/mcp/cli.ts auth login notion"
			: `bun src/mcp/cli.ts auth login ${id} (or: bun src/mcp/cli.ts auth set-key ${id} --stdin)`;
	if (options.nonInteractive || deps.ask === undefined) {
		return {
			step: `auth:${id}`,
			ok: true,
			skipped: true,
			detail: `${label} not configured - skipped (run: ${manual}); see ${loginHint(id)}`,
		};
	}
	const answer = (await deps.ask(`Log in to ${label} now? [y/N] `))?.trim().toLowerCase();
	if (answer !== "y" && answer !== "yes") {
		return {
			step: `auth:${id}`,
			ok: true,
			skipped: true,
			detail: `${label} not configured - skipped by answer (run later: ${manual})`,
		};
	}
	const code = await deps.runMcp(["auth", "login", id]);
	if (code === 0 && deps.authStatus().some((entry) => entry.provider === id && entry.ready)) {
		return { step: `auth:${id}`, ok: true, skipped: false, detail: `${label} logged in` };
	}
	return {
		step: `auth:${id}`,
		ok: true,
		skipped: true,
		detail: `${label} login did not complete - skipped (run later: ${manual})`,
	};
}

/**
 * The CodeRabbit credential step, offered instead of Greptile when it is the
 * selected reviewer. CodeRabbit is an API-key provider, not an MCP server: a
 * stored key passes untouched, otherwise an interactive run offers to paste a
 * key via the auth CLI's set-key (which reads it from stdin and prints only
 * its length). Anything else degrades to skipped, never a failure.
 */
async function authCodeRabbit(deps: OnboardDeps, options: OnboardOptions): Promise<StepReport> {
	const label = PROVIDERS.coderabbit.label;
	const manual = "bun src/mcp/cli.ts auth set-key coderabbit --stdin";
	if (deps.authStatus().some((entry) => entry.provider === "coderabbit" && entry.ready))
		return {
			step: "auth:coderabbit",
			ok: true,
			skipped: false,
			detail: `${label} credential ready`,
		};
	if (options.nonInteractive || deps.ask === undefined) {
		return {
			step: "auth:coderabbit",
			ok: true,
			skipped: true,
			detail: `${label} not configured - skipped (run: ${manual}); see ${loginHint("coderabbit")}`,
		};
	}
	const answer = (await deps.ask(`Log in to ${label} with an API key now? [y/N] `))
		?.trim()
		.toLowerCase();
	if (answer !== "y" && answer !== "yes") {
		return {
			step: "auth:coderabbit",
			ok: true,
			skipped: true,
			detail: `${label} not configured - skipped by answer (run later: ${manual})`,
		};
	}
	const code = await deps.runMcp(["auth", "set-key", "coderabbit", "--stdin"]);
	if (
		code === 0 &&
		deps.authStatus().some((entry) => entry.provider === "coderabbit" && entry.ready)
	) {
		return { step: "auth:coderabbit", ok: true, skipped: false, detail: `${label} key stored` };
	}
	return {
		step: "auth:coderabbit",
		ok: true,
		skipped: true,
		detail: `${label} key was not stored - skipped (run later: ${manual})`,
	};
}

/**
 * One-click tracker init: creates the Agent Task Graph database under
 * `--notion-parent` and writes its data source to the user config. Needs a
 * Notion credential and a parent page; without either it degrades to skipped
 * with the manual command.
 */
async function notionInit(deps: OnboardDeps, options: OnboardOptions): Promise<StepReport> {
	if (!deps.authStatus().some((entry) => entry.provider === "notion" && entry.ready)) {
		return {
			step: "notion-init",
			ok: true,
			skipped: true,
			detail:
				"Notion not credentialed - skipped (log in, then run: bun src/mcp/cli.ts notion init --parent <page> --write-config)",
		};
	}
	let parent = options.notionParent ?? deps.env.NOTION_PARENT_PAGE?.trim() ?? undefined;
	if (!parent && !options.nonInteractive && deps.ask !== undefined) {
		const answer = (
			await deps.ask("Notion parent page URL or id for the tracker database (empty to skip): ")
		)?.trim();
		parent = answer ? answer : undefined;
	}
	if (!parent) {
		return {
			step: "notion-init",
			ok: true,
			skipped: true,
			detail: "no parent page - skipped (re-run with --notion-parent <page> or NOTION_PARENT_PAGE)",
		};
	}
	const args = ["notion", "init", "--parent", parent, "--write-config"];
	if (options.notionTitle) args.push("--title", options.notionTitle);
	const code = await deps.runMcp(args);
	if (code === 0)
		return {
			step: "notion-init",
			ok: true,
			skipped: false,
			detail: "Agent Task Graph database created",
		};
	return {
		step: "notion-init",
		ok: true,
		skipped: true,
		detail: `notion init exited ${code} - skipped (retry: bun src/mcp/cli.ts ${args.join(" ")})`,
	};
}

export interface VerifyPiece {
	name: string;
	ok: boolean;
	detail: string;
}

/** The corrupt-config backup path for a user config path: `<path>.bak.<utc-timestamp>` (ISO 8601 UTC). */
export function configBackupPath(path: string, now: Date = new Date()): string {
	return `${path}.bak.${now.toISOString()}`;
}

/**
 * The `config:readable` verify piece (the first piece): reads the user config
 * file directly. A missing or empty/whitespace-only file is fresh (`ok`),
 * a JSON non-array object is readable (`ok`), anything else is corrupt
 * (`not ok`, detail names the path). Never throws.
 */
function configReadablePiece(deps: OnboardDeps): VerifyPiece {
	let path = "";
	try {
		path = userConfigPath(deps.env);
		if (!existsSync(path))
			return { name: "config:readable", ok: true, detail: `no user config yet at ${path} (fresh)` };
		const text = readFileSync(path, "utf8");
		if (!text.trim())
			return { name: "config:readable", ok: true, detail: `no user config yet at ${path} (fresh)` };
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return {
				name: "config:readable",
				ok: false,
				detail: `corrupt user config at ${path}: not valid JSON`,
			};
		}
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
			return { name: "config:readable", ok: true, detail: `user config readable at ${path}` };
		return {
			name: "config:readable",
			ok: false,
			detail: `corrupt user config at ${path}: not a JSON object`,
		};
	} catch (error) {
		return {
			name: "config:readable",
			ok: false,
			detail: `corrupt user config at ${path}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/**
 * The corrupt-config repair remedy, reported as the single `config-repair`
 * step (that name, not `config:config-repair`): copies the raw bytes to
 * `configBackupPath` mode 0600, removes the original so `applyFeatures`
 * re-seeds a fresh file, and reports `ok` only when the re-seed succeeds.
 * An existing backup aborts the remedy leaving the original intact.
 * This is a write, not a prompt, so non-interactive repair runs it too.
 */
async function repairCorruptConfig(
	deps: OnboardDeps,
	options: OnboardOptions,
): Promise<StepReport> {
	const path = userConfigPath(deps.env);
	const backup = configBackupPath(path);
	const fail = (detail: string): StepReport => ({
		step: "config-repair",
		ok: false,
		skipped: false,
		detail,
	});
	if (existsSync(backup))
		return fail(
			`config repair aborted: backup already exists at ${backup} - original left intact at ${path}`,
		);
	let bytes: Buffer;
	try {
		bytes = readFileSync(path);
	} catch (error) {
		return fail(
			`config repair failed: could not read ${path}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	try {
		// `wx` never overwrites an existing backup (guards the exists check above).
		writeFileSync(backup, bytes, { mode: 0o600, flag: "wx" });
	} catch (error) {
		return fail(
			`config repair failed: could not write backup at ${backup}: ${error instanceof Error ? error.message : String(error)} - original left intact at ${path}`,
		);
	}
	try {
		rmSync(path);
	} catch (error) {
		return fail(
			`config repair failed: backed up to ${backup} but could not remove ${path}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	let agentInfos: readonly AgentInfo[] = [];
	try {
		agentInfos = await listAgents(deps);
	} catch {
		agentInfos = [];
	}
	const features = await applyFeatures(deps, options, selectedAgents(options, agentInfos), false);
	if (!features.ok)
		return fail(`config backed up to ${backup} but re-seed failed: ${features.detail}`);
	return {
		step: "config-repair",
		ok: true,
		skipped: false,
		detail: `corrupt user config at ${path} backed up to ${backup} and re-seeded (${features.detail})`,
	};
}

/** Every piece verify checks, in report order. Failures here are missing pieces, never throws. */
export async function verify(deps: OnboardDeps): Promise<VerifyPiece[]> {
	const pieces: VerifyPiece[] = [];
	// First piece: the raw user config must be readable before anything reads it back.
	pieces.push(configReadablePiece(deps));
	const install = checkInstall(deps.repoRoot);
	pieces.push({ name: "install", ok: install.ok, detail: install.detail });
	try {
		const lines = setupStatus(deps.env, deps.run ?? defaultRun).split("\n");
		for (const line of lines) {
			const clean = line.trim();
			if (!clean) continue;
			const head = clean.split(":")[0] ?? "";
			const rest = clean.slice(head.length).replace(/^:\s*/, "");
			pieces.push({
				name: `setup:${head}`,
				ok: !/missing|not found/i.test(clean),
				detail: rest || clean,
			});
		}
	} catch (error) {
		pieces.push({
			name: "setup",
			ok: false,
			detail: error instanceof Error ? error.message : String(error),
		});
	}

	const config = deps.readConfig();
	const trackEnabled = config.trackEnabled !== false;
	const shipReviewer = config.shipReviewer?.trim() ? config.shipReviewer.trim() : "greptile";
	const statuses = deps.authStatus();
	for (const id of ONBOARD_PROVIDERS) {
		if (!trackEnabled && (id === "notion" || id === "linear")) {
			pieces.push({
				name: `auth:${id}`,
				ok: true,
				detail: `${MCP_PROVIDERS[id].label}: tracking off by selection - not required`,
			});
			continue;
		}
		if (id === "greptile" && shipReviewer !== "greptile") {
			pieces.push({
				name: "auth:greptile",
				ok: true,
				detail: `Greptile: reviewer is ${shipReviewer} - Greptile not required`,
			});
			continue;
		}
		const found = statuses.find((s) => s.provider === id);
		if (found?.ready) {
			try {
				const tools = await deps.checkProvider(id);
				pieces.push({
					name: `check:${id}`,
					ok: true,
					detail: `${MCP_PROVIDERS[id].label}: OK ${tools} tools`,
				});
			} catch (error) {
				pieces.push({
					name: `check:${id}`,
					ok: false,
					detail: `${MCP_PROVIDERS[id].label}: FAIL ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		} else {
			pieces.push({
				name: `auth:${id}`,
				ok: false,
				detail: `${MCP_PROVIDERS[id].label}: ${found?.detail ?? "not configured"} - ${loginHint(id)}`,
			});
		}
	}
	if (shipReviewer === "coderabbit") {
		const found = statuses.find((s) => s.provider === "coderabbit");
		pieces.push({
			name: "auth:coderabbit",
			ok: Boolean(found?.ready),
			detail: found?.ready
				? `${PROVIDERS.coderabbit.label}: ${found.detail}`
				: `${PROVIDERS.coderabbit.label}: ${found?.detail ?? "not configured"} - ${loginHint("coderabbit")}`,
		});
		// Presence variant (simpler honest form, no ship/github wiring here):
		// a ready CodeRabbit key plus reviewer=coderabbit is what this install
		// can honestly attest; whether the CodeRabbit bot has posted review
		// threads on a given PR is only knowable with a repo/PR context, which
		// onboard does not have - that presence is verified at ship time.
		pieces.push({
			name: "review:coderabbit-presence",
			ok: Boolean(found?.ready),
			detail: found?.ready
				? `${PROVIDERS.coderabbit.label}: API key ready and reviewer is coderabbit - bot review-thread presence is verified at ship time (not probed here: no repo/PR context)`
				: `${PROVIDERS.coderabbit.label}: ${found?.detail ?? "not configured"} - review-thread presence cannot be verified without a ready key (bot presence is verified at ship time)`,
		});
	}
	pieces.push({
		name: "config:linear.team",
		ok: !trackEnabled || config.linearTeam !== "",
		detail: !trackEnabled
			? "tracking off by selection - linear.team not required"
			: config.linearTeam === ""
				? "linear.team unset - Linear rows disabled"
				: `linear.team: ${config.linearTeam}`,
	});
	pieces.push({
		name: "config:notion.dataSourceUrl",
		ok: !trackEnabled || config.notionDataSource !== "",
		detail: !trackEnabled
			? "tracking off by selection - notion.dataSourceUrl not required"
			: config.notionDataSource === ""
				? "notion.dataSourceUrl unset - Notion rows disabled"
				: `notion.dataSourceUrl: ${config.notionDataSource}`,
	});
	pieces.push({
		name: "config:track.enabled",
		ok: true,
		detail: trackEnabled
			? "track.enabled: true"
			: "track.enabled: false - tracking off by selection",
	});
	pieces.push({
		name: "config:ship.reviewer",
		ok: true,
		detail: `ship.reviewer: ${shipReviewer}`,
	});
	const mcpMode = config.mcpMode.trim();
	const mcpConfigured = mcpMode === "remote" || mcpMode === "local";
	pieces.push({
		name: "config:mcp.mode",
		ok: mcpConfigured,
		detail: mcpConfigured
			? `mcp.mode: ${mcpMode}${mcpMode === "remote" && config.mcpUrl ? ` (${config.mcpUrl})` : ""}`
			: mcpMode === ""
				? "mcp.mode unconfigured - no MCP target chosen"
				: `mcp.mode unknown: ${mcpMode}`,
	});
	const teamKeyPrefix = linearTeamKeyPrefix(config.linearTeam);
	pieces.push({
		name: "config:linear.teamKeyPrefix",
		ok: true,
		detail: teamKeyPrefix
			? `linear team key prefix: ${teamKeyPrefix}-`
			: "linear team key prefix: unset (display only)",
	});
	return pieces;
}

/** The Linear issue-key prefix for a configured team (`ENG` → `ENG-`); display only, never a gate. */
function linearTeamKeyPrefix(team: string): string {
	const match = team.trim().match(/^[A-Za-z][A-Za-z0-9]*/);
	return match ? match[0].toUpperCase() : "";
}

export interface OnboardResult {
	reports: StepReport[];
	verifyPieces: VerifyPiece[];
	green: boolean;
}

export function renderReport(report: StepReport): string {
	const mark = report.ok ? (report.skipped ? "SKIP" : "OK") : "FAIL";
	return `[${mark}] ${report.step}: ${report.detail}`;
}

export function renderVerify(pieces: VerifyPiece[]): string[] {
	return pieces.map((piece) => `${piece.ok ? "green" : "missing"}  ${piece.name}: ${piece.detail}`);
}

/** The `--json` rendering shared by `main` and `runInstallCommand`: green, step reports and verify pieces. */
export function renderOnboardJson(result: OnboardResult): string {
	return JSON.stringify(
		{
			green: result.green,
			reports: result.reports.map((report) => ({
				step: report.step,
				ok: report.ok,
				skipped: report.skipped,
				detail: report.detail,
			})),
			verifyPieces: result.verifyPieces.map((piece) => ({
				name: piece.name,
				ok: piece.ok,
				detail: piece.detail,
			})),
		},
		null,
		2,
	);
}

/** The full chain. Only install/setup failures fail the run; features, auth, notion-init, agents and verify degrade. With `checkOnly`, only verify runs. */
export async function onboard(options: OnboardOptions, deps: OnboardDeps): Promise<OnboardResult> {
	const reports: StepReport[] = [];
	if (options.checkOnly) {
		for (const step of ["setup", "features", "mcp-probe", "auth", "notion-init", "agents"]) {
			reports.push({ step, ok: true, skipped: true, detail: "skipped by --check (verify only)" });
		}
		const verifyPieces = await verify(deps);
		return { reports, verifyPieces, green: verifyPieces.every((piece) => piece.ok) };
	}
	if (options.repairMode) {
		const install = checkInstall(deps.repoRoot);
		reports.push(install);
		if (!install.ok) return { reports, verifyPieces: [], green: false };
		if (options.skipSetup) {
			reports.push({ step: "setup", ok: true, skipped: true, detail: "skipped by --skip-setup" });
		} else {
			const setup = applySetup(deps);
			reports.push(setup);
			if (!setup.ok) return { reports, verifyPieces: [], green: false };
		}
		let verifyPieces = await verify(deps);
		// Corrupt user config: back it up and re-seed (a write, not a prompt, so
		// non-interactive repair does the same). Then re-verify as usual.
		if (verifyPieces.some((piece) => piece.name === "config:readable" && !piece.ok)) {
			reports.push(await repairCorruptConfig(deps, options));
			verifyPieces = await verify(deps);
		}
		if (!options.nonInteractive && deps.ask !== undefined) {
			for (const piece of verifyPieces) {
				if (piece.ok) continue;
				if (piece.name === "config:mcp.mode") {
					const mcpChoice = await resolveMcpChoice(options, deps);
					if (!mcpChoice.unconfigured && mcpChoice.options !== options) {
						let agentInfos: readonly AgentInfo[] = [];
						try {
							agentInfos = await listAgents(deps);
						} catch {
							agentInfos = [];
						}
						reports.push(
							await applyFeatures(
								deps,
								mcpChoice.options,
								selectedAgents(options, agentInfos),
								false,
							),
						);
					}
				} else if (piece.name.startsWith("auth:") && !options.skipAuth) {
					const id = piece.name.slice("auth:".length);
					if (id === "coderabbit") reports.push(await authCodeRabbit(deps, options));
					else if ((ONBOARD_PROVIDERS as readonly string[]).includes(id))
						reports.push(await authProvider(deps, options, id as McpProviderId));
				}
			}
			verifyPieces = await verify(deps);
		}
		const green = reports.every((report) => report.ok) && verifyPieces.every((piece) => piece.ok);
		return { reports, verifyPieces, green };
	}
	const install = checkInstall(deps.repoRoot);
	reports.push(install);
	if (!install.ok) return { reports, verifyPieces: [], green: false };
	if (options.skipSetup) {
		reports.push({ step: "setup", ok: true, skipped: true, detail: "skipped by --skip-setup" });
	} else {
		const setup = applySetup(deps);
		reports.push(setup);
		if (!setup.ok) return { reports, verifyPieces: [], green: false };
	}
	let agentInfos: readonly AgentInfo[] = [];
	try {
		agentInfos = await listAgents(deps);
	} catch {
		agentInfos = [];
	}
	const agents = selectedAgents(options, agentInfos);
	const mcpChoice = await resolveMcpChoice(options, deps);
	reports.push(await applyFeatures(deps, mcpChoice.options, agents, mcpChoice.unconfigured));
	reports.push(await probeMcpStep(deps, mcpChoice.options, mcpChoice.unconfigured));
	if (options.skipAuth) {
		reports.push({ step: "auth", ok: true, skipped: true, detail: "skipped by --skip-auth" });
	} else {
		for (const id of ONBOARD_PROVIDERS) {
			if (options.skipTracking && (id === "notion" || id === "linear")) {
				reports.push({
					step: `auth:${id}`,
					ok: true,
					skipped: true,
					detail: `${MCP_PROVIDERS[id].label} auth skipped - tracking off by selection (track.enabled=false)`,
				});
			} else if (options.reviewer === "coderabbit" && id === "greptile") {
				reports.push(await authCodeRabbit(deps, options));
			} else if (options.reviewer === "none" && id === "greptile") {
				reports.push({
					step: "auth:greptile",
					ok: true,
					skipped: true,
					detail: "Greptile auth skipped - reviewer none by selection",
				});
			} else {
				reports.push(await authProvider(deps, options, id));
			}
		}
	}
	if (options.skipTracking) {
		reports.push({
			step: "notion-init",
			ok: true,
			skipped: true,
			detail: "tracking off by selection - notion-init skipped (track.enabled=false)",
		});
	} else if (options.skipNotionInit) {
		reports.push({
			step: "notion-init",
			ok: true,
			skipped: true,
			detail: "skipped by --skip-notion-init",
		});
	} else {
		reports.push(await notionInit(deps, options));
	}
	reports.push(...(await applyAgents(deps, agents, agentInfos)));
	let verifyPieces: VerifyPiece[] = [];
	if (!options.skipVerify) verifyPieces = await verify(deps);
	// Skipped-by-selection (and other degraded-but-ok) steps do not block green;
	// only a failed report or a missing verify piece does.
	const green = reports.every((report) => report.ok) && verifyPieces.every((piece) => piece.ok);
	return { reports, verifyPieces, green };
}
function defaultAsk(question: string): Promise<string | undefined> {
	if (!process.stdin.isTTY) return Promise.resolve(undefined);
	process.stdout.write(question);
	return new Promise((resolve) => {
		let data = "";
		const onData = (chunk: Buffer): void => {
			data += chunk.toString();
			if (data.includes("\n")) {
				process.stdin.off("data", onData);
				process.stdin.pause();
				resolve(data.trim());
			}
		};
		process.stdin.on("data", onData);
		process.stdin.resume();
	});
}

async function defaultRunMcp(repoRoot: string, args: string[]): Promise<number> {
	// The working directory may be a project whose bunfig.toml preloads code.
	const cli = join(repoRoot, "src/mcp/cli.ts");
	const isolate = ["--no-env-file", `--env-file=${devNull}`, `--config=${devNull}`];
	const proc = Bun.spawn([process.execPath, ...isolate, cli, ...args], {
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	return await proc.exited;
}

/** Reads the user config for verify: typed fields via loadConfig, feature fields from the raw file (a recorded reviewer such as coderabbit is not yet a typed ship value). */
function defaultReadConfig(env: Record<string, string | undefined>): ConfigSnapshot {
	const path = userConfigPath(env);
	let linearTeam = "";
	let notionDataSource = "";
	try {
		const config = loadConfig([path]);
		linearTeam = config.linear.team;
		notionDataSource = config.notion.dataSourceUrl;
	} catch {
		// Raw fallback below still surfaces the tracker fields.
	}
	let raw: Record<string, unknown> = {};
	try {
		raw = asRecord(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		raw = {};
	}
	if (!linearTeam && typeof asRecord(raw.linear).team === "string")
		linearTeam = asRecord(raw.linear).team as string;
	if (!notionDataSource && typeof asRecord(raw.notion).dataSourceUrl === "string")
		notionDataSource = asRecord(raw.notion).dataSourceUrl as string;
	const agentsRaw = raw.agents;
	return {
		linearTeam,
		notionDataSource,
		trackEnabled: asRecord(raw.track).enabled !== false,
		shipReviewer:
			typeof asRecord(raw.ship).reviewer === "string"
				? (asRecord(raw.ship).reviewer as string)
				: "greptile",
		mcpMode:
			typeof asRecord(raw.mcp).mode === "string" ? (asRecord(raw.mcp).mode as string) : "remote",
		mcpUrl: typeof asRecord(raw.mcp).url === "string" ? (asRecord(raw.mcp).url as string) : "",
		agents: Array.isArray(agentsRaw)
			? agentsRaw.filter((agent): agent is string => typeof agent === "string")
			: [],
	};
}

/** The real deps `main` and `bin/ultrathink install` share: same store, CLI and config readers as the standalone script. */
export function defaultOnboardDeps(
	repoRoot: string,
	env: Record<string, string | undefined>,
	nonInteractive: boolean,
): OnboardDeps {
	return {
		repoRoot,
		env,
		run: undefined,
		authStatus: () => authStatusList({ storePath: storePath(env) }),
		checkProvider: (id) => checkOne(id, { storePath: storePath(env) }),
		readConfig: () => defaultReadConfig(env),
		runMcp: (args) => defaultRunMcp(repoRoot, args),
		ask: nonInteractive ? undefined : defaultAsk,
		writeFeatures: undefined,
		listAgents: undefined,
		runAgentInstall: undefined,
		probeMcp: undefined,
		probeTimeoutMs: undefined,
		spawnLocalMcp: undefined,
	};
}

async function main(): Promise<void> {
	// `--json` is stripped before `defaultOptions` (which would reject it as
	// unknown). Caveat: this naively steals a `--json` that is actually the
	// value of a preceding flag (e.g. `--notion-title --json`).
	const argv = process.argv.slice(2);
	const json = argv.includes("--json");
	const parsed = defaultOptions(argv.filter((arg) => arg !== "--json"));
	if (typeof parsed === "string") {
		console.error(parsed);
		process.exitCode = 2;
		return;
	}
	const repoRoot = join(import.meta.dir, "..");
	const nonInteractive = parsed.nonInteractive || !process.stdin.isTTY;
	const deps = defaultOnboardDeps(repoRoot, process.env, nonInteractive);
	const options: OnboardOptions = { ...parsed, nonInteractive };
	const result = await onboard(options, deps);
	if (json) {
		console.log(renderOnboardJson(result));
	} else {
		for (const report of result.reports) console.log(renderReport(report));
		for (const line of renderVerify(result.verifyPieces)) console.log(line);
		console.log(
			result.green
				? "onboard: green - every piece is in place"
				: "onboard: some pieces are missing - see SKIP/missing lines above",
		);
	}
	process.exitCode = result.green ? 0 : 1;
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
