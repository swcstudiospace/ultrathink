#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * scripts/onboard.ts - one chained onboarding run for a fresh checkout.
 *
 * Chain: install check → setup apply → feature selection (persisted to the
 * user config) → credential login prompts (Greptile, Linear, Notion - each
 * optional, skipping degrades to untracked providers and is reported, never
 * fatal) → Notion one-click tracker init → per-agent runtime install →
 * verify step that reports green or the missing pieces.
 *
 * Every credential step is optional by design: the chain runs end to end with
 * zero, some, or all credentials present. Missing pieces are reported by the
 * verify step; only a failed install check or setup apply fails the run.
 * Tracking off by selection (`--skip-tracking`) skips Notion/Linear auth and
 * notion-init and counts as satisfied, as does reviewer `none` for Greptile.
 *
 * Usage:
 *   bun scripts/onboard.ts [--yes] [--notion-parent <url-or-id>] [--notion-title <t>]
 *     [--skip-setup] [--skip-auth] [--skip-notion-init] [--skip-verify]
 *     [--skip-tracking|--no-tracking] [--reviewer <greptile|coderabbit|claude|none>]
 *     [--mcp-mode <remote|local>] [--agents <comma list|all|none>]
 *
 * `--yes` (or a non-TTY stdin) never prompts: uncredentialed providers are
 * recorded as skipped. Without it, each missing credential offers an
 * interactive login before degrading to skipped.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../src/claude/atomic.ts";
import { loadConfig, userConfigPath } from "../src/config.ts";
import { checkOne } from "../src/mcp/cli.ts";
import { loginHint } from "../src/mcp/client.ts";
import { status as authStatusList } from "../src/mcp/oauth.ts";
import type { McpProviderId } from "../src/mcp/providers.ts";
import { MCP_PROVIDER_IDS, MCP_PROVIDERS } from "../src/mcp/providers.ts";
import { storePath } from "../src/mcp/store.ts";
import { installRuntime, listRuntimes } from "../src/runtime-install/engine.ts";
import { RUNTIMES } from "../src/runtime-install/runtimes.ts";
import { apply, applyReport, status as setupStatus, type Run } from "./setup.ts";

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
	notionParent: string | undefined;
	notionTitle: string | undefined;
	skipTracking: boolean;
	reviewer: Reviewer;
	mcpMode: McpMode;
	agents: AgentsSelection;
}

/** The feature choices the features step persists into the user config. */
export interface FeatureSelection {
	trackEnabled: boolean;
	reviewer: Reviewer;
	mcpMode: McpMode;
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
	agents: readonly string[];
}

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
}

export function defaultOptions(argv: readonly string[]): OnboardOptions | string {
	const options: OnboardOptions = {
		nonInteractive: false,
		skipSetup: false,
		skipAuth: false,
		skipNotionInit: false,
		skipVerify: false,
		notionParent: undefined,
		notionTitle: undefined,
		skipTracking: false,
		reviewer: "greptile",
		mcpMode: "remote",
		agents: "all",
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
			return "usage: bun scripts/onboard.ts [--yes] [--notion-parent <url-or-id>] [--notion-title <t>] [--skip-setup] [--skip-auth] [--skip-notion-init] [--skip-verify] [--skip-tracking|--no-tracking] [--reviewer <greptile|coderabbit|claude|none>] [--mcp-mode <remote|local>] [--agents <comma list|all|none>]";
		} else {
			return `unknown argument: ${arg}`;
		}
	}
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
	const next = {
		...current,
		track: { ...asRecord(current.track), enabled: selection.trackEnabled },
		ship: { ...asRecord(current.ship), reviewer: selection.reviewer },
		mcp: { ...asRecord(current.mcp), mode: selection.mcpMode },
		agents: [...selection.agents],
	};
	writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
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
 * The features step: persists the selected tracking/reviewer/mcp/agents
 * choices into the user config before any credential work reads them back.
 */
async function applyFeatures(
	deps: OnboardDeps,
	options: OnboardOptions,
	agents: readonly string[],
): Promise<StepReport> {
	const selection: FeatureSelection = {
		trackEnabled: !options.skipTracking,
		reviewer: options.reviewer,
		mcpMode: options.mcpMode,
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
	return {
		step: "features",
		ok: true,
		skipped: false,
		detail: `tracking ${selection.trackEnabled ? "on" : "off"}; reviewer ${selection.reviewer}; mcp mode ${selection.mcpMode}; agents ${agents.length > 0 ? agents.join(", ") : "none"} - recorded in user config`,
	};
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

/** Every piece verify checks, in report order. Failures here are missing pieces, never throws. */
export async function verify(deps: OnboardDeps): Promise<VerifyPiece[]> {
	const pieces: VerifyPiece[] = [];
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

function renderReport(report: StepReport): string {
	const mark = report.ok ? (report.skipped ? "SKIP" : "OK") : "FAIL";
	return `[${mark}] ${report.step}: ${report.detail}`;
}

export function renderVerify(pieces: VerifyPiece[]): string[] {
	return pieces.map((piece) => `${piece.ok ? "green" : "missing"}  ${piece.name}: ${piece.detail}`);
}

/** The full chain. Only install/setup failures fail the run; features, auth, notion-init, agents and verify degrade. */
export async function onboard(options: OnboardOptions, deps: OnboardDeps): Promise<OnboardResult> {
	const reports: StepReport[] = [];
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
	reports.push(await applyFeatures(deps, options, agents));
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
	const proc = Bun.spawn(["bun", join(repoRoot, "src/mcp/cli.ts"), ...args], {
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
		agents: Array.isArray(agentsRaw)
			? agentsRaw.filter((agent): agent is string => typeof agent === "string")
			: [],
	};
}

async function main(): Promise<void> {
	const parsed = defaultOptions(process.argv.slice(2));
	if (typeof parsed === "string") {
		console.error(parsed);
		process.exitCode = 2;
		return;
	}
	const repoRoot = join(import.meta.dir, "..");
	const nonInteractive = parsed.nonInteractive || !process.stdin.isTTY;
	const deps: OnboardDeps = {
		repoRoot,
		env: process.env,
		run: undefined,
		authStatus: () => authStatusList({ storePath: storePath() }),
		checkProvider: (id) => checkOne(id, { storePath: storePath() }),
		readConfig: () => defaultReadConfig(process.env),
		runMcp: (args) => defaultRunMcp(repoRoot, args),
		ask: nonInteractive ? undefined : defaultAsk,
		writeFeatures: undefined,
		listAgents: undefined,
		runAgentInstall: undefined,
	};
	const options: OnboardOptions = { ...parsed, nonInteractive };
	const result = await onboard(options, deps);
	for (const report of result.reports) console.log(renderReport(report));
	for (const line of renderVerify(result.verifyPieces)) console.log(line);
	console.log(
		result.green
			? "onboard: green - every piece is in place"
			: "onboard: some pieces are missing - see SKIP/missing lines above",
	);
	process.exitCode = result.reports.every((report) => report.ok) ? 0 : 1;
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
