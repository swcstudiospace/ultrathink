#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * scripts/onboard.ts - one chained onboarding run for a fresh checkout.
 *
 * Chain: install check → setup apply → credential login prompts (Greptile,
 * Linear, Notion - each optional, skipping degrades to untracked providers and
 * is reported, never fatal) → Notion one-click tracker init → verify step that
 * reports green or the missing pieces.
 *
 * Every credential step is optional by design: the chain runs end to end with
 * zero, some, or all credentials present. Missing pieces are reported by the
 * verify step; only a failed install check or setup apply fails the run.
 *
 * Usage:
 *   bun scripts/onboard.ts [--yes] [--notion-parent <url-or-id>] [--notion-title <t>]
 *     [--skip-setup] [--skip-auth] [--skip-notion-init] [--skip-verify]
 *
 * `--yes` (or a non-TTY stdin) never prompts: uncredentialed providers are
 * recorded as skipped. Without it, each missing credential offers an
 * interactive login before degrading to skipped.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, userConfigPath } from "../src/config.ts";
import { checkOne } from "../src/mcp/cli.ts";
import { loginHint } from "../src/mcp/client.ts";
import { status as authStatusList } from "../src/mcp/oauth.ts";
import type { McpProviderId } from "../src/mcp/providers.ts";
import { MCP_PROVIDER_IDS, MCP_PROVIDERS } from "../src/mcp/providers.ts";
import { storePath } from "../src/mcp/store.ts";
import { apply, applyReport, status as setupStatus, type Run } from "./setup.ts";

export const ONBOARD_PROVIDERS: readonly McpProviderId[] = MCP_PROVIDER_IDS;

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
}

export interface OnboardDeps {
	repoRoot: string;
	env: Record<string, string | undefined>;
	/** The `claude` runner for setup apply/status; undefined runs the real CLI. */
	run: Run | undefined;
	authStatus: () => { provider: string; kind: string; ready: boolean; detail: string }[];
	checkProvider: (id: McpProviderId) => Promise<number>;
	readConfig: () => { linearTeam: string; notionDataSource: string };
	runMcp: (args: string[]) => Promise<number>;
	ask: ((question: string) => Promise<string | undefined>) | undefined;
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
		} else if (arg === "--notion-parent") {
			const value = argv[++i];
			if (!value) return "--notion-parent needs a value";
			options.notionParent = value;
		} else if (arg === "--notion-title") {
			const value = argv[++i];
			if (!value) return "--notion-title needs a value";
			options.notionTitle = value;
		} else if (arg === "--help" || arg === "-h") {
			return "usage: bun scripts/onboard.ts [--yes] [--notion-parent <url-or-id>] [--notion-title <t>] [--skip-setup] [--skip-auth] [--skip-notion-init] [--skip-verify]";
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
	const statuses = deps.authStatus();
	for (const id of ONBOARD_PROVIDERS) {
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
	const config = deps.readConfig();
	pieces.push({
		name: "config:linear.team",
		ok: config.linearTeam !== "",
		detail:
			config.linearTeam === ""
				? "linear.team unset - Linear rows disabled"
				: `linear.team: ${config.linearTeam}`,
	});
	pieces.push({
		name: "config:notion.dataSourceUrl",
		ok: config.notionDataSource !== "",
		detail:
			config.notionDataSource === ""
				? "notion.dataSourceUrl unset - Notion rows disabled"
				: `notion.dataSourceUrl: ${config.notionDataSource}`,
	});
	return pieces;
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

/** The full chain. Only install/setup failures fail the run; auth, notion-init and verify degrade. */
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
	if (options.skipAuth) {
		reports.push({ step: "auth", ok: true, skipped: true, detail: "skipped by --skip-auth" });
	} else {
		for (const id of ONBOARD_PROVIDERS) reports.push(await authProvider(deps, options, id));
	}
	if (options.skipNotionInit) {
		reports.push({
			step: "notion-init",
			ok: true,
			skipped: true,
			detail: "skipped by --skip-notion-init",
		});
	} else {
		reports.push(await notionInit(deps, options));
	}
	let verifyPieces: VerifyPiece[] = [];
	if (!options.skipVerify) verifyPieces = await verify(deps);
	const green =
		reports.every((report) => report.ok && !report.skipped) &&
		verifyPieces.every((piece) => piece.ok);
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
		readConfig: () => {
			const config = loadConfig([userConfigPath()]);
			return { linearTeam: config.linear.team, notionDataSource: config.notion.dataSourceUrl };
		},
		runMcp: (args) => defaultRunMcp(repoRoot, args),
		ask: nonInteractive ? undefined : defaultAsk,
	};
	const options: OnboardOptions = { ...parsed, nonInteractive };
	for (const report of (await onboard(options, deps)).reports) console.log(renderReport(report));
	const result = await onboard(options, deps);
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
