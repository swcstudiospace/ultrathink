// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { userConfigPath } from "../src/config.ts";
import {
	configBackupPath,
	defaultOptions,
	onboard,
	probeLocalMcp,
	probeRemoteMcp,
	renderOnboardJson,
	renderReport,
	renderVerify,
	verify,
	writeFeatureSelection,
	type ConfigSnapshot,
	type FeatureSelection,
	type LocalMcpChild,
	type McpProbeTarget,
	type OnboardDeps,
	type OnboardOptions,
	type OnboardResult,
} from "./onboard.ts";

function options(overrides: Partial<OnboardOptions> = {}): OnboardOptions {
	return {
		nonInteractive: true,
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
		agents: [],
		probeTimeoutMs: undefined,
		...overrides,
	};
}

function config(overrides: Partial<ConfigSnapshot> = {}): ConfigSnapshot {
	return {
		linearTeam: "",
		notionDataSource: "",
		trackEnabled: true,
		shipReviewer: "greptile",
		mcpMode: "remote",
		mcpUrl: "",
		agents: [],
		...overrides,
	};
}

/** Setup status that reports every setup piece healthy, so verify can go green. */
function healthyRun(cmd: string[]): { stdout: string; stderr: string; code: number } {
	if (cmd[0] !== "claude") return { stdout: "", stderr: "", code: 127 };
	if (cmd.includes("list"))
		return { stdout: "notion: http - healthy\nlinear: http - healthy\n", stderr: "", code: 0 };
	return { stdout: "", stderr: "", code: 0 };
}

/** A user home where setup apply has already run, so `setup status` reports every piece installed. */
function installedEnv(): Record<string, string | undefined> {
	const home = mkdtempSync(join(tmpdir(), "onboard-installed-"));
	const grokHome = join(home, ".grok");
	const claudeDir = join(home, ".claude");
	const primeDir = join(home, ".prime", "agent");
	mkdirSync(join(grokHome, "rules"), { recursive: true });
	mkdirSync(join(grokHome, "hooks"), { recursive: true });
	mkdirSync(claudeDir, { recursive: true });
	mkdirSync(join(primeDir, "skills", "ultrathink"), { recursive: true });
	const block = "<!-- ultrathink:start -->\nrule\n<!-- ultrathink:end -->\n";
	writeFileSync(join(grokHome, "rules", "ultrathink.md"), block);
	writeFileSync(join(grokHome, "hooks", "ultrathink.json"), "{}\n");
	writeFileSync(join(claudeDir, "CLAUDE.md"), block);
	writeFileSync(join(primeDir, "skills", "ultrathink", "SKILL.md"), "---\nname: ultrathink\n---\n");
	return {
		XDG_CONFIG_HOME: home,
		GROK_HOME: grokHome,
		CLAUDE_CONFIG_DIR: claudeDir,
		PRIME_AGENT_CODING_AGENT_DIR: primeDir,
		ULTRATHINK_AGENT_SKILLS_DIR: join(home, ".agents", "skills"),
	};
}

/** A scratch checkout with the files the install check requires. */
function writeCheckout(): string {
	const root = mkdtempSync(join(tmpdir(), "onboard-"));
	mkdirSync(join(root, "bin"), { recursive: true });
	mkdirSync(join(root, "hooks"), { recursive: true });
	writeFileSync(join(root, "hooks", "hooks.json"), '{"hooks":{}}\n');
	mkdirSync(join(root, "hosts", "prime-agent"), { recursive: true });
	writeFileSync(join(root, "hosts", "prime-agent", "SKILL.md"), "---\nname: ultrathink\n---\n");
	mkdirSync(join(root, "hosts", "grok"), { recursive: true });
	writeFileSync(
		join(root, "hosts", "grok", "ultrathink.md"),
		"<!-- ultrathink:start -->\nrule\n<!-- ultrathink:end -->\n",
	);
	mkdirSync(join(root, "scripts"), { recursive: true });
	mkdirSync(join(root, "src", "mcp"), { recursive: true });
	for (const file of ["bin/run-bun", "bin/ultrathink-mcp", "scripts/setup.ts", "src/mcp/cli.ts"]) {
		writeFileSync(join(root, file), "# stub\n");
	}
	return root;
}

interface StatusEntry {
	provider: string;
	kind: string;
	ready: boolean;
	detail: string;
}

function deps(overrides: Partial<OnboardDeps> & { statuses?: StatusEntry[] } = {}): OnboardDeps {
	const { statuses, ...rest } = overrides;
	// The fake user config the features step writes and verify reads back.
	let stored = config();
	return {
		repoRoot: writeCheckout(),
		env: (() => {
			const home = mkdtempSync(join(tmpdir(), "onboard-home-"));
			return {
				XDG_CONFIG_HOME: home,
				GROK_HOME: join(home, ".grok"),
				CLAUDE_CONFIG_DIR: join(home, ".claude"),
				PRIME_AGENT_CODING_AGENT_DIR: join(home, ".prime", "agent"),
				ULTRATHINK_AGENT_SKILLS_DIR: join(home, ".agents", "skills"),
			};
		})(),
		run: () => ({ stdout: "", stderr: "", code: 127 }),
		authStatus: () =>
			(statuses ?? []).map((s) => ({
				provider: s.provider,
				kind: s.kind,
				ready: s.ready,
				detail: s.detail,
			})),
		checkProvider: async () => 3,
		readConfig: () => ({ ...stored }),
		runMcp: async () => 0,
		ask: undefined,
		writeFeatures: (selection: FeatureSelection) => {
			stored = config({
				...stored,
				trackEnabled: selection.trackEnabled,
				shipReviewer: selection.reviewer,
				mcpMode: selection.mcpMode,
				mcpUrl: selection.mcpUrl ?? "",
				agents: selection.agents,
			});
		},
		listAgents: async () => [],
		runAgentInstall: async () => 0,
		probeMcp: async (target: McpProbeTarget) => ({
			ok: true,
			detail: `remote MCP at ${target.url ?? "local"} ready - stub probe returned 3 tools`,
		}),
		probeTimeoutMs: undefined,
		spawnLocalMcp: () => ({
			stdin: { write: () => undefined },
			stdout: (async function* () {
				yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "stub" } } })}\n`;
			})(),
			close: () => undefined,
		}),
		...rest,
	};
}

describe("defaultOptions", () => {
	test("parses flags", () => {
		const parsed = defaultOptions(["--yes", "--notion-parent", "abc123", "--skip-auth"]);
		expect(parsed).toMatchObject({ nonInteractive: true, notionParent: "abc123", skipAuth: true });
		expect(defaultOptions(["--check"])).toMatchObject({ checkOnly: true });
		expect(defaultOptions([])).toMatchObject({ checkOnly: false });
	});
	test("parses --repair and rejects --repair with --check", () => {
		expect(defaultOptions(["--repair"])).toMatchObject({ repairMode: true });
		expect(defaultOptions([])).toMatchObject({ repairMode: false });
		expect(defaultOptions(["--repair", "--check"])).toBe("--repair is incompatible with --check");
		expect(defaultOptions(["--check", "--repair"])).toBe("--repair is incompatible with --check");
	});
	test("parses feature selection flags and defaults", () => {
		expect(defaultOptions([])).toMatchObject({
			skipTracking: false,
			reviewer: "greptile",
			mcpMode: "remote",
			agents: "all",
		});
		expect(defaultOptions(["--skip-tracking"])).toMatchObject({ skipTracking: true });
		expect(defaultOptions(["--no-tracking"])).toMatchObject({ skipTracking: true });
		expect(
			defaultOptions(["--reviewer", "coderabbit", "--mcp-mode", "local", "--agents", "codex,kimi"]),
		).toMatchObject({
			reviewer: "coderabbit",
			mcpMode: "local",
			mcpModeProvided: true,
			agents: ["codex", "kimi"],
		});
		expect(defaultOptions(["--agents", "all"])).toMatchObject({ agents: "all" });
		expect(defaultOptions(["--agents", "none"])).toMatchObject({ agents: [] });
		expect(defaultOptions(["--mcp-url", "https://example.com/mcp"])).toMatchObject({
			mcpMode: "remote",
			mcpUrl: "https://example.com/mcp",
			mcpModeProvided: true,
		});
		expect(typeof defaultOptions(["--mcp-url", "http://example.com/mcp"])).toBe("string");
		expect(typeof defaultOptions(["--mcp-url", "https://user:pass@example.com/mcp"])).toBe(
			"string",
		);
		expect(typeof defaultOptions(["--mcp-url"])).toBe("string");
	});
	test("rejects unknown arguments and valueless flags", () => {
		expect(typeof defaultOptions(["--bogus"])).toBe("string");
		expect(typeof defaultOptions(["--notion-parent"])).toBe("string");
	});
	test("rejects invalid feature flag values", () => {
		for (const argv of [
			["--reviewer", "bogus"],
			["--reviewer"],
			["--mcp-mode", "bogus"],
			["--mcp-mode"],
			["--agents", "bogus"],
			["--agents", "codex,bogus"],
			["--agents", "codex,,kimi"],
			["--agents"],
		]) {
			expect(typeof defaultOptions(argv)).toBe("string");
		}
	});
	test("parses --probe-timeout within bounds and puts it in usage", () => {
		expect(defaultOptions([])).toMatchObject({ probeTimeoutMs: undefined });
		expect(defaultOptions(["--probe-timeout", "250"])).toMatchObject({ probeTimeoutMs: 250 });
		expect(defaultOptions(["--probe-timeout", "1"])).toMatchObject({ probeTimeoutMs: 1 });
		expect(defaultOptions(["--probe-timeout", "60000"])).toMatchObject({ probeTimeoutMs: 60000 });
		const usage = defaultOptions(["--help"]);
		expect(typeof usage).toBe("string");
		expect(usage as string).toContain("--probe-timeout");
	});
	test("rejects --probe-timeout missing/non-numeric/zero/negative/over-cap with usage errors", () => {
		for (const argv of [
			["--probe-timeout"],
			["--probe-timeout", "abc"],
			["--probe-timeout", "0"],
			["--probe-timeout", "-5"],
			["--probe-timeout", "1.5"],
			["--probe-timeout", "60001"],
			["--probe-timeout", "70000"],
		]) {
			const parsed = defaultOptions(argv);
			expect(typeof parsed).toBe("string");
			expect(parsed as string).toContain("--probe-timeout");
		}
	});
});
describe("zero credentials", () => {
	test("chain completes with every credential step skipped and exit-0 reports", async () => {
		const calls: string[][] = [];
		const result = await onboard(
			options(),
			deps({
				runMcp: async (args: string[]) => {
					calls.push(args);
					return 0;
				},
			}),
		);
		expect(calls).toEqual([]);
		expect(result.reports.every((r) => r.ok)).toBe(true);
		expect(result.reports.filter((r) => r.skipped).map((r) => r.step)).toEqual([
			"auth:notion",
			"auth:linear",
			"auth:greptile",
			"notion-init",
			"agents",
		]);
		expect(result.green).toBe(false);
		expect(result.verifyPieces.some((p) => !p.ok)).toBe(true);
	});
});

describe("some credentials", () => {
	test("ready providers pass through; missing ones degrade with manual commands", async () => {
		const result = await onboard(
			options(),
			deps({
				statuses: [
					{ provider: "linear", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
				],
			}),
		);
		const byStep = new Map(result.reports.map((r) => [r.step, r]));
		expect(byStep.get("auth:linear")).toMatchObject({ ok: true, skipped: false });
		expect(byStep.get("auth:greptile")?.skipped).toBe(true);
		expect(byStep.get("auth:greptile")?.detail).toContain("auth set-key greptile");
		expect(byStep.get("auth:notion")?.skipped).toBe(true);
		expect(byStep.get("notion-init")?.skipped).toBe(true);
	});
});

describe("interactive prompts", () => {
	test("a declined prompt skips with the manual command; a failed login degrades", async () => {
		const mcpAware = (authAnswer: string) => async (question: string) => {
			if (question.includes("MCP target")) return "remote";
			if (question.includes("Use MCP")) return "y";
			return authAnswer;
		};
		const declined = await onboard(options({ nonInteractive: false }), deps({ ask: mcpAware("") }));
		const byDeclined = new Map(declined.reports.map((r) => [r.step, r]));
		expect(byDeclined.get("auth:notion")).toMatchObject({ ok: true, skipped: true });
		expect(byDeclined.get("auth:notion")?.detail).toContain("skipped by answer");

		const calls: string[][] = [];
		const failed = await onboard(
			options({ nonInteractive: false }),
			deps({
				ask: mcpAware("y"),
				runMcp: async (args: string[]) => {
					calls.push(args);
					return 0;
				},
			}),
		);
		expect(calls).toEqual([
			["auth", "login", "notion"],
			["auth", "login", "linear"],
			["auth", "login", "greptile"],
		]);
		const byFailed = new Map(failed.reports.map((r) => [r.step, r]));
		expect(byFailed.get("auth:notion")?.detail).toContain("did not complete");
	});
});

describe("coderabbit reviewer", () => {
	const mcpAware = (authAnswer: string) => async (question: string) => {
		if (question.includes("MCP target")) return "remote";
		if (question.includes("Use MCP")) return "y";
		return authAnswer;
	};

	test("non-interactive offers the coderabbit key step instead of greptile and verify reports it missing", async () => {
		const result = await onboard(options({ reviewer: "coderabbit" }), deps());
		const byStep = new Map(result.reports.map((r) => [r.step, r]));
		expect(byStep.get("auth:coderabbit")).toMatchObject({ ok: true, skipped: true });
		expect(byStep.get("auth:coderabbit")?.detail).toContain("auth set-key coderabbit --stdin");
		expect(byStep.has("auth:greptile")).toBe(false);
		const piece = result.verifyPieces.find((p) => p.name === "auth:coderabbit");
		expect(piece).toMatchObject({ ok: false });
		expect(piece?.detail).toContain("CodeRabbit");
	});

	test("a stored coderabbit key passes and verify reports it ready", async () => {
		const result = await onboard(
			options({ reviewer: "coderabbit" }),
			deps({
				statuses: [
					{
						provider: "coderabbit",
						kind: "api_key",
						ready: true,
						detail: "api key set (10 chars)",
					},
				],
			}),
		);
		const byStep = new Map(result.reports.map((r) => [r.step, r]));
		expect(byStep.get("auth:coderabbit")).toMatchObject({ ok: true, skipped: false });
		expect(byStep.has("auth:greptile")).toBe(false);
		expect(result.verifyPieces.find((p) => p.name === "auth:coderabbit")).toMatchObject({
			ok: true,
		});
	});

	test("a declined coderabbit offer is skipped and reported, never a failure", async () => {
		const calls: string[][] = [];
		const result = await onboard(
			options({ reviewer: "coderabbit", nonInteractive: false }),
			deps({
				ask: mcpAware(""),
				runMcp: async (args: string[]) => {
					calls.push(args);
					return 0;
				},
			}),
		);
		const byStep = new Map(result.reports.map((r) => [r.step, r]));
		expect(byStep.get("auth:coderabbit")).toMatchObject({ ok: true, skipped: true });
		expect(byStep.get("auth:coderabbit")?.detail).toContain("skipped by answer");
		expect(byStep.has("auth:greptile")).toBe(false);
		expect(calls).toEqual([]);
	});

	test("an accepted coderabbit offer stores the key via set-key, never a greptile login", async () => {
		const calls: string[][] = [];
		let stored = false;
		const result = await onboard(
			options({ reviewer: "coderabbit", nonInteractive: false }),
			deps({
				ask: mcpAware("y"),
				authStatus: () =>
					stored
						? [
								{
									provider: "coderabbit",
									kind: "api_key",
									ready: true,
									detail: "api key set (10 chars)",
								},
							]
						: [],
				runMcp: async (args: string[]) => {
					calls.push(args);
					if (args.join(" ") === "auth set-key coderabbit --stdin") stored = true;
					return 0;
				},
			}),
		);
		expect(calls).toContainEqual(["auth", "set-key", "coderabbit", "--stdin"]);
		expect(calls).not.toContainEqual(["auth", "login", "greptile"]);
		const byStep = new Map(result.reports.map((r) => [r.step, r]));
		expect(byStep.get("auth:coderabbit")).toMatchObject({ ok: true, skipped: false });
		expect(byStep.has("auth:greptile")).toBe(false);
	});

	test("reviewer greptile is unchanged: greptile offered, coderabbit not offered", async () => {
		const result = await onboard(options({ reviewer: "greptile" }), deps());
		const byStep = new Map(result.reports.map((r) => [r.step, r]));
		expect(byStep.get("auth:greptile")).toMatchObject({ ok: true, skipped: true });
		expect(byStep.has("auth:coderabbit")).toBe(false);
		expect(result.verifyPieces.some((p) => p.name === "auth:coderabbit")).toBe(false);
	});
});

describe("MCP choice", () => {
	const HOSTED = "https://ultrathink.swcstudio.space/mcp";
	function scripted(answers: readonly (string | undefined)[], questions: string[] = []) {
		const queue = [...answers];
		return async (question: string) => {
			questions.push(question);
			return queue.shift();
		};
	}
	async function run(answers: readonly (string | undefined)[], questions: string[] = []) {
		const recorded: FeatureSelection[] = [];
		const result = await onboard(
			options({
				nonInteractive: false,
				skipSetup: true,
				skipAuth: true,
				skipNotionInit: true,
				skipVerify: true,
			}),
			deps({
				ask: scripted(answers, questions),
				writeFeatures: (selection) => {
					recorded.push(selection);
				},
			}),
		);
		return { recorded, features: result.reports.find((r) => r.step === "features") };
	}

	test("remote confirmed writes selection remote with the hosted URL", async () => {
		const { recorded, features } = await run(["remote", "y"]);
		expect(recorded).toEqual([
			{ trackEnabled: true, reviewer: "greptile", mcpMode: "remote", mcpUrl: HOSTED, agents: [] },
		]);
		expect(features?.detail).toContain(`mcp mode remote (${HOSTED})`);
	});

	test("local confirmed writes selection local without a URL", async () => {
		const { recorded, features } = await run(["local", "yes"]);
		expect(recorded.map((s) => [s.mcpMode, s.mcpUrl])).toEqual([["local", undefined]]);
		expect(features?.detail).toContain("mcp mode local (stdio)");
	});

	test("custom URL confirmed persists the URL", async () => {
		const { recorded } = await run(["custom", "https://example.com/mcp", "y"]);
		expect(recorded.map((s) => [s.mcpMode, s.mcpUrl])).toEqual([
			["remote", "https://example.com/mcp"],
		]);
	});

	test("custom invalid URL is refused and re-asked", async () => {
		const questions: string[] = [];
		const { recorded } = await run(
			["custom", "http://example.com/mcp", "https://example.com/mcp", "y"],
			questions,
		);
		expect(questions.filter((q) => q.includes("MCP URL"))).toHaveLength(2);
		expect(questions.some((q) => q.includes("plain-http"))).toBe(true);
		expect(recorded.map((s) => s.mcpUrl)).toEqual(["https://example.com/mcp"]);
	});

	test("no at confirmation re-asks, then confirms the next choice", async () => {
		const { recorded } = await run(["remote", "no", "local", "y"]);
		expect(recorded.map((s) => s.mcpMode)).toEqual(["local"]);
	});

	test("abort leaves MCP marked unconfigured and keeps the default mode, not chosen", async () => {
		const { recorded, features } = await run([undefined]);
		expect(recorded.map((s) => [s.mcpMode, s.mcpUrl])).toEqual([["remote", undefined]]);
		expect(features?.detail).toContain("mcp unconfigured");
		expect(features?.detail).toContain("not chosen");
	});

	test("non-interactive never calls ask", async () => {
		let askCalls = 0;
		const result = await onboard(
			options({ nonInteractive: true, skipSetup: true, skipNotionInit: true, skipVerify: true }),
			deps({
				ask: async () => {
					askCalls++;
					return "local";
				},
			}),
		);
		expect(askCalls).toBe(0);
		expect(result.reports.find((r) => r.step === "features")?.detail).toContain("mcp mode remote");
	});
});

describe("all credentials", () => {
	test("notion init runs one-click with the given parent and verify is green", async () => {
		const calls: string[][] = [];
		const result = await onboard(
			options({
				notionParent: "https://notion.so/abc123abc123abc123abc123abc12345",
				agents: ["codex"],
			}),
			deps({
				statuses: [
					{ provider: "notion", kind: "oauth", ready: true, detail: "oauth token expires in 50m" },
					{ provider: "linear", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
					{ provider: "greptile", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
				],
				runMcp: async (args: string[]) => {
					calls.push(args);
					return 0;
				},
				readConfig: () => config({ linearTeam: "ENG", notionDataSource: "collection://abc123" }),
				listAgents: async () => [{ id: "codex", configRoot: "/tmp/codex-config", detected: true }],
				run: healthyRun,
			}),
		);
		expect(calls).toEqual([
			[
				"notion",
				"init",
				"--parent",
				"https://notion.so/abc123abc123abc123abc123abc12345",
				"--write-config",
			],
		]);
		expect(result.reports.every((r) => r.ok && !r.skipped)).toBe(true);
		expect(result.verifyPieces.every((p) => p.ok)).toBe(true);
		expect(result.green).toBe(true);
	});
});

describe("feature selection", () => {
	test("all-skip path is green: tracking off, reviewer none and no agents count as satisfied", async () => {
		const recorded: FeatureSelection[] = [];
		const result = await onboard(
			options({ skipTracking: true, reviewer: "none", mcpMode: "local", agents: [] }),
			deps({
				run: healthyRun,
				writeFeatures: (selection) => {
					recorded.push(selection);
				},
				readConfig: () =>
					config({ trackEnabled: false, shipReviewer: "none", mcpMode: "local", agents: [] }),
			}),
		);
		expect(recorded).toEqual([
			{ trackEnabled: false, reviewer: "none", mcpMode: "local", mcpUrl: undefined, agents: [] },
		]);
		const byStep = new Map(result.reports.map((r) => [r.step, r]));
		expect(byStep.get("features")).toMatchObject({ ok: true, skipped: false });
		expect(byStep.get("auth:notion")?.detail).toContain("tracking off by selection");
		expect(byStep.get("auth:linear")?.detail).toContain("tracking off by selection");
		expect(byStep.get("auth:greptile")?.detail).toContain("reviewer none");
		expect(byStep.get("notion-init")?.detail).toContain("tracking off by selection");
		expect(byStep.get("agents")).toMatchObject({ ok: true, skipped: true });
		expect(result.reports.every((r) => r.ok)).toBe(true);
		expect(result.verifyPieces.every((p) => p.ok)).toBe(true);
		expect(result.green).toBe(true);
		expect(result.verifyPieces.find((p) => p.name === "config:track.enabled")?.detail).toContain(
			"false",
		);
	});

	test("reviewer coderabbit is recorded and Greptile is not required by verify", async () => {
		const recorded: FeatureSelection[] = [];
		const result = await onboard(
			options({
				reviewer: "coderabbit",
				notionParent: "https://notion.so/abc123abc123abc123abc123abc12345",
			}),
			deps({
				statuses: [
					{ provider: "notion", kind: "oauth", ready: true, detail: "oauth token expires in 50m" },
					{ provider: "linear", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
					{ provider: "greptile", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
					{
						provider: "coderabbit",
						kind: "api_key",
						ready: true,
						detail: "api key set (10 chars)",
					},
				],
				run: healthyRun,
				writeFeatures: (selection) => {
					recorded.push(selection);
				},
				readConfig: () =>
					config({
						linearTeam: "ENG",
						notionDataSource: "collection://abc123",
						shipReviewer: "coderabbit",
					}),
			}),
		);
		expect(recorded.map((s) => s.reviewer)).toEqual(["coderabbit"]);
		expect(result.reports.find((r) => r.step === "features")?.detail).toContain("coderabbit");
		const reviewerPiece = result.verifyPieces.find((p) => p.name === "config:ship.reviewer");
		expect(reviewerPiece).toMatchObject({ ok: true });
		expect(reviewerPiece?.detail).toContain("coderabbit");
		expect(result.verifyPieces.find((p) => p.name === "auth:greptile")?.ok).toBe(true);
		expect(
			result.verifyPieces.find((p) => p.name === "config:linear.teamKeyPrefix")?.detail,
		).toContain("ENG-");
		expect(result.green).toBe(true);
	});

	test("agents subset installs only detected agents and reports the rest skipped", async () => {
		const installed: string[] = [];
		const recorded: FeatureSelection[] = [];
		const result = await onboard(
			options({ agents: ["codex", "kimi"] }),
			deps({
				writeFeatures: (selection) => {
					recorded.push(selection);
				},
				readConfig: () => config({ shipReviewer: "greptile", agents: ["codex", "kimi"] }),
				listAgents: async () => [
					{ id: "codex", configRoot: "/tmp/codex-config", detected: true },
					{ id: "kimi", configRoot: "/tmp/kimi-config", detected: false },
				],
				// Dry-run runner: records the install instead of touching a real config root.
				runAgentInstall: async (id: string) => {
					installed.push(id);
					return 0;
				},
			}),
		);
		expect(installed).toEqual(["codex"]);
		expect(recorded.map((s) => s.agents)).toEqual([["codex", "kimi"]]);
		const byStep = new Map(result.reports.map((r) => [r.step, r]));
		expect(byStep.get("agents:codex")).toMatchObject({ ok: true, skipped: false });
		expect(byStep.get("agents:kimi")).toMatchObject({ ok: true, skipped: true });
		expect(byStep.get("agents:kimi")?.detail).toContain("not detected");
	});

	test("writeFeatureSelection preserves other keys and writes mode 0600", () => {
		const dir = mkdtempSync(join(tmpdir(), "onboard-config-"));
		const path = join(dir, "config.json");
		writeFileSync(
			path,
			`${JSON.stringify({ keep: 1, track: { budgetMs: 5 }, ship: { enabled: true } })}\n`,
		);
		writeFeatureSelection(path, {
			trackEnabled: false,
			reviewer: "coderabbit",
			mcpMode: "local",
			mcpUrl: undefined,
			agents: ["codex"],
		});
		const written = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		expect(written.keep).toBe(1);
		expect(written.track).toEqual({ budgetMs: 5, enabled: false });
		expect(written.ship).toEqual({ enabled: true, reviewer: "coderabbit" });
		expect(written.mcp).toEqual({ mode: "local" });
		writeFeatureSelection(path, {
			trackEnabled: false,
			reviewer: "coderabbit",
			mcpMode: "remote",
			mcpUrl: "https://example.com/mcp",
			agents: ["codex"],
		});
		const rewritten = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		expect(rewritten.mcp).toEqual({ mode: "remote", url: "https://example.com/mcp" });
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});
});

describe("verify", () => {
	test("reports green or missing per piece, never throws on failures", async () => {
		const pieces = await verify(
			deps({
				checkProvider: async () => {
					throw new Error("connection refused");
				},
			}),
		);
		const lines = renderVerify(pieces);
		expect(lines.some((l) => l.startsWith("green  install"))).toBe(true);
		expect(lines.some((l) => l.startsWith("missing  auth:linear"))).toBe(true);
		expect(
			lines.some((l) => l.startsWith("missing  check:") || l.startsWith("missing  auth:")),
		).toBe(true);
	});
	test("install fails the chain before setup runs", async () => {
		let setupRan = false;
		const bad: OnboardDeps = deps({ repoRoot: mkdtempSync(join(tmpdir(), "onboard-empty-")) });
		const result = await onboard(options(), {
			...bad,
			run: () => {
				setupRan = true;
				return { stdout: "", stderr: "", code: 0 };
			},
		});
		expect(result.reports).toHaveLength(1);
		expect(result.reports[0]).toMatchObject({ step: "install", ok: false });
		expect(setupRan).toBe(false);
	});
});

describe("mcp-probe", () => {
	const readyStatuses = [
		{ provider: "notion", kind: "oauth", ready: true, detail: "oauth token expires in 50m" },
		{ provider: "linear", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
		{ provider: "greptile", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
	];
	const greenDeps = (overrides: Partial<OnboardDeps> = {}) =>
		deps({
			statuses: readyStatuses,
			run: healthyRun,
			readConfig: () => config({ linearTeam: "ENG", notionDataSource: "collection://abc123" }),
			...overrides,
		});

	test("probe success reports the chosen remote target ready, after features", async () => {
		const targets: McpProbeTarget[] = [];
		const result = await onboard(
			options({ mcpUrl: "https://example.com/mcp", mcpModeProvided: true }),
			greenDeps({
				probeMcp: async (target) => {
					targets.push(target);
					return { ok: true, detail: "remote MCP ready - 4 tools" };
				},
			}),
		);
		expect(targets).toEqual([{ mode: "remote", url: "https://example.com/mcp" }]);
		const steps = result.reports.map((r) => r.step);
		expect(steps.indexOf("mcp-probe")).toBe(steps.indexOf("features") + 1);
		expect(result.reports.find((r) => r.step === "mcp-probe")).toMatchObject({
			ok: true,
			skipped: false,
		});
		expect(result.green).toBe(true);
	});

	test("probe failure degrades to skipped and never blocks green", async () => {
		const result = await onboard(
			options(),
			greenDeps({
				probeMcp: async () => ({ ok: false, detail: "remote MCP returned HTTP 502 on initialize" }),
			}),
		);
		const probe = result.reports.find((r) => r.step === "mcp-probe");
		expect(probe).toMatchObject({ ok: true, skipped: true });
		expect(probe?.detail).toContain("HTTP 502");
		expect(result.green).toBe(true);
	});

	test("probe timeout degrades to skipped and never blocks green", async () => {
		const result = await onboard(
			options(),
			greenDeps({
				probeMcp: async () => {
					throw new Error("remote MCP timed out after 10000ms");
				},
			}),
		);
		const probe = result.reports.find((r) => r.step === "mcp-probe");
		expect(probe).toMatchObject({ ok: true, skipped: true });
		expect(probe?.detail).toContain("timed out");
		expect(result.green).toBe(true);
	});

	test("local target spawns the local entry and reports ready with the remote seam untouched", async () => {
		let probeCalls = 0;
		const spawned: string[][] = [];
		const written: string[] = [];
		let closes = 0;
		const child: LocalMcpChild = {
			stdin: {
				write: (text) => {
					written.push(text);
				},
			},
			stdout: (async function* () {
				yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "stub-mcp" } } })}\n`;
			})(),
			close: () => {
				closes++;
			},
		};
		const result = await onboard(
			options({ mcpMode: "local", mcpModeProvided: true }),
			greenDeps({
				probeMcp: async () => {
					probeCalls++;
					return { ok: true, detail: "should not happen" };
				},
				spawnLocalMcp: (cmd) => {
					spawned.push([...cmd]);
					return child;
				},
			}),
		);
		expect(probeCalls).toBe(0);
		expect(spawned).toHaveLength(1);
		expect(spawned[0]?.join(" ")).toContain("bin/ultrathink-connector");
		expect(written).toHaveLength(1);
		// The child wrote the initialize line: a one-off read of what the probe sent.
		const request = JSON.parse(written[0] ?? "{}") as { method?: string };
		expect(request.method).toBe("initialize");
		expect(closes).toBe(1);
		const probe = result.reports.find((r) => r.step === "mcp-probe");
		expect(probe).toMatchObject({ ok: true, skipped: false });
		expect(probe?.detail).toContain("local (stdio)");
		expect(probe?.detail).toContain("ready");
		expect(result.green).toBe(true);
	});

	test("local target hanging past the timeout degrades and the child is still reaped", async () => {
		let closes = 0;
		const result = await onboard(
			options({ mcpMode: "local", mcpModeProvided: true }),
			greenDeps({
				probeTimeoutMs: 10,
				spawnLocalMcp: () => ({
					stdin: { write: () => undefined },
					stdout: (async function* () {
						await new Promise(() => undefined);
					})(),
					close: () => {
						closes++;
					},
				}),
			}),
		);
		expect(closes).toBe(1);
		const probe = result.reports.find((r) => r.step === "mcp-probe");
		expect(probe).toMatchObject({ ok: true, skipped: true });
		expect(probe?.detail).toContain("timed out after 10ms");
		expect(result.green).toBe(true);
	});

	test("local target failing to spawn degrades and never blocks green", async () => {
		const result = await onboard(
			options({ mcpMode: "local", mcpModeProvided: true }),
			greenDeps({
				spawnLocalMcp: () => {
					throw new Error("spawn ENOENT");
				},
			}),
		);
		const probe = result.reports.find((r) => r.step === "mcp-probe");
		expect(probe).toMatchObject({ ok: true, skipped: true });
		expect(probe?.detail).toContain("could not start");
		expect(result.green).toBe(true);
	});

	test("probeLocalMcp closes the child on ready, timeout and early exit", async () => {
		const ready: LocalMcpChild = {
			stdin: { write: () => undefined },
			stdout: (async function* () {
				yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "stub-mcp" } } })}\n`;
			})(),
			close: () => undefined,
		};
		let readyCloses = 0;
		await expect(
			probeLocalMcp(["stub-mcp"], {
				spawn: () => ({
					...ready,
					close: () => {
						readyCloses++;
					},
				}),
			}),
		).resolves.toMatchObject({ ok: true });
		expect(readyCloses).toBe(1);
		let hangingCloses = 0;
		const timedOut = await probeLocalMcp(["stub-mcp"], {
			timeoutMs: 5,
			spawn: () => ({
				stdin: { write: () => undefined },
				stdout: (async function* () {
					await new Promise(() => undefined);
				})(),
				close: () => {
					hangingCloses++;
				},
			}),
		});
		expect(timedOut.ok).toBe(false);
		expect(timedOut.detail).toContain("timed out after 5ms");
		expect(hangingCloses).toBe(1);
		let exitCloses = 0;
		const exited = await probeLocalMcp(["stub-mcp"], {
			timeoutMs: 100,
			spawn: () => ({
				stdin: { write: () => undefined },
				stdout: (async function* () {
					yield "not json at all\n";
				})(),
				close: () => {
					exitCloses++;
				},
			}),
		});
		expect(exited.ok).toBe(false);
		expect(exited.detail).toContain("did not answer initialize");
		expect(exitCloses).toBe(1);
	});

	test("unconfigured MCP skips the probe without calling the seam", async () => {
		let probeCalls = 0;
		const result = await onboard(
			options({ nonInteractive: false }),
			deps({
				ask: async () => undefined,
				probeMcp: async () => {
					probeCalls++;
					return { ok: true, detail: "should not happen" };
				},
			}),
		);
		expect(probeCalls).toBe(0);
		expect(result.reports.find((r) => r.step === "mcp-probe")).toMatchObject({
			ok: true,
			skipped: true,
		});
		expect(result.reports.find((r) => r.step === "mcp-probe")?.detail).toContain("unconfigured");
	});

	test("probeRemoteMcp answers initialize + tools/list and bounds a hanging endpoint", async () => {
		const okFetch = (async (_url: string, init?: { body?: string }) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
			const payload =
				body.method === "tools/list"
					? { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "a" }, { name: "b" }] } }
					: body.method === "initialize"
						? { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } }
						: undefined;
			return new Response(payload ? JSON.stringify(payload) : null, { status: 200 });
		}) as typeof fetch;
		await expect(
			probeRemoteMcp("https://example.com/mcp", { fetchFn: okFetch }),
		).resolves.toMatchObject({
			ok: true,
		});
		const hangingFetch = ((_url: string, init?: { signal?: AbortSignal }) => {
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			return promise;
		}) as typeof fetch;
		const timedOut = await probeRemoteMcp("https://example.com/mcp", {
			fetchFn: hangingFetch,
			timeoutMs: 5,
		});
		expect(timedOut.ok).toBe(false);
		expect(timedOut.detail).toContain("timed out after 5ms");
	});
});

describe("coderabbit presence", () => {
	test("ready key + reviewer coderabbit is ok and names ship-time bot-thread verification", async () => {
		const pieces = await verify(
			deps({
				statuses: [
					{
						provider: "coderabbit",
						kind: "api_key",
						ready: true,
						detail: "api key set (10 chars)",
					},
				],
				readConfig: () => config({ shipReviewer: "coderabbit" }),
			}),
		);
		const piece = pieces.find((p) => p.name === "review:coderabbit-presence");
		expect(piece).toMatchObject({ ok: true });
		expect(piece?.detail).toContain("verified at ship time");
	});

	test("missing key fails the presence piece", async () => {
		const pieces = await verify(deps({ readConfig: () => config({ shipReviewer: "coderabbit" }) }));
		expect(pieces.find((p) => p.name === "review:coderabbit-presence")).toMatchObject({
			ok: false,
		});
	});

	test("no presence piece when the reviewer is not coderabbit", async () => {
		const pieces = await verify(deps({ readConfig: () => config({ shipReviewer: "greptile" }) }));
		expect(pieces.some((p) => p.name === "review:coderabbit-presence")).toBe(false);
	});
});

describe("--check", () => {
	test("runs only verify: no writes, prompts, logins, installs or probe", async () => {
		let askCalls = 0;
		let runMcpCalls = 0;
		let writeCalls = 0;
		let probeCalls = 0;
		let agentInstallCalls = 0;
		const result = await onboard(
			options({ checkOnly: true, nonInteractive: false }),
			deps({
				statuses: [
					{ provider: "notion", kind: "oauth", ready: true, detail: "oauth token expires in 50m" },
					{ provider: "linear", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
					{ provider: "greptile", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
				],
				run: healthyRun,
				env: installedEnv(),
				readConfig: () => config({ linearTeam: "ENG", notionDataSource: "collection://abc123" }),
				ask: async () => {
					askCalls++;
					return "y";
				},
				runMcp: async () => {
					runMcpCalls++;
					return 0;
				},
				writeFeatures: () => {
					writeCalls++;
				},
				probeMcp: async () => {
					probeCalls++;
					return { ok: true, detail: "should not happen" };
				},
				runAgentInstall: async () => {
					agentInstallCalls++;
					return 0;
				},
			}),
		);
		expect({ askCalls, runMcpCalls, writeCalls, probeCalls, agentInstallCalls }).toEqual({
			askCalls: 0,
			runMcpCalls: 0,
			writeCalls: 0,
			probeCalls: 0,
			agentInstallCalls: 0,
		});
		expect(result.reports.map((r) => r.step)).toEqual([
			"setup",
			"features",
			"mcp-probe",
			"auth",
			"notion-init",
			"agents",
		]);
		expect(result.reports.every((r) => r.ok && r.skipped && r.detail.includes("--check"))).toBe(
			true,
		);
		expect(result.verifyPieces.some((p) => p.name === "install")).toBe(true);
		expect(result.green).toBe(true);
	});
});

describe("--repair", () => {
	const readyStatuses = [
		{ provider: "notion", kind: "oauth", ready: true, detail: "oauth token expires in 50m" },
		{ provider: "linear", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
		{ provider: "greptile", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
	];

	test("all-green verify: no prompts and no features write", async () => {
		let askCalls = 0;
		let writeCalls = 0;
		const result = await onboard(
			options({ repairMode: true, nonInteractive: false }),
			deps({
				statuses: readyStatuses,
				run: healthyRun,
				readConfig: () => config({ linearTeam: "ENG", notionDataSource: "collection://abc123" }),
				ask: async () => {
					askCalls++;
					return "y";
				},
				writeFeatures: () => {
					writeCalls++;
				},
			}),
		);
		expect(askCalls).toBe(0);
		expect(writeCalls).toBe(0);
		expect(result.reports.map((r) => r.step)).toEqual(["install", "setup"]);
		expect(result.verifyPieces.every((p) => p.ok)).toBe(true);
		expect(result.green).toBe(true);
	});

	test("mcp unconfigured prompts the choice and confirm, persists the selection, re-verifies", async () => {
		const HOSTED = "https://ultrathink.swcstudio.space/mcp";
		let storedConfig = config({
			mcpMode: "",
			linearTeam: "ENG",
			notionDataSource: "collection://abc123",
		});
		const questions: string[] = [];
		const recorded: FeatureSelection[] = [];
		const answers = ["remote", "y"];
		const result = await onboard(
			options({ repairMode: true, nonInteractive: false }),
			deps({
				statuses: readyStatuses,
				run: healthyRun,
				readConfig: () => ({ ...storedConfig }),
				writeFeatures: (selection) => {
					recorded.push(selection);
					storedConfig = config({
						...storedConfig,
						mcpMode: selection.mcpMode,
						mcpUrl: selection.mcpUrl ?? "",
					});
				},
				ask: async (question) => {
					questions.push(question);
					return answers.shift();
				},
			}),
		);
		expect(questions.some((q) => q.includes("MCP target"))).toBe(true);
		expect(questions.some((q) => q.includes("Use MCP"))).toBe(true);
		expect(recorded).toEqual([
			{ trackEnabled: true, reviewer: "greptile", mcpMode: "remote", mcpUrl: HOSTED, agents: [] },
		]);
		const features = result.reports.find((r) => r.step === "features");
		expect(features).toMatchObject({ ok: true, skipped: false });
		expect(result.verifyPieces.find((p) => p.name === "config:mcp.mode")).toMatchObject({
			ok: true,
		});
		expect(result.green).toBe(true);
	});

	test("non-interactive repair reports missing pieces without prompting", async () => {
		let askCalls = 0;
		let writeCalls = 0;
		const result = await onboard(
			options({ repairMode: true, nonInteractive: true }),
			deps({
				run: healthyRun,
				readConfig: () => config({ linearTeam: "ENG", notionDataSource: "collection://abc123" }),
				ask: async () => {
					askCalls++;
					return "y";
				},
				writeFeatures: () => {
					writeCalls++;
				},
			}),
		);
		expect(askCalls).toBe(0);
		expect(writeCalls).toBe(0);
		expect(result.verifyPieces.some((p) => !p.ok && p.name.startsWith("auth:"))).toBe(true);
		expect(result.green).toBe(false);
	});

	test("missing auth offers the login for each provider and re-verifies green", async () => {
		const ready = new Set<string>();
		const runMcpCalls: string[][] = [];
		const result = await onboard(
			options({ repairMode: true, nonInteractive: false }),
			deps({
				run: healthyRun,
				readConfig: () => config({ linearTeam: "ENG", notionDataSource: "collection://abc123" }),
				authStatus: () =>
					["notion", "linear", "greptile"].map((id) => ({
						provider: id,
						kind: "api_key",
						ready: ready.has(id),
						detail: ready.has(id) ? "ready" : "not configured",
					})),
				runMcp: async (args) => {
					runMcpCalls.push([...args]);
					if (args[0] === "auth" && args[1] === "login" && args[2]) ready.add(args[2]);
					return 0;
				},
				ask: async () => "y",
			}),
		);
		expect(runMcpCalls).toEqual([
			["auth", "login", "notion"],
			["auth", "login", "linear"],
			["auth", "login", "greptile"],
		]);
		for (const id of ["notion", "linear", "greptile"]) {
			expect(result.reports.find((r) => r.step === `auth:${id}`)).toMatchObject({
				ok: true,
				skipped: false,
			});
		}
		expect(result.verifyPieces.every((p) => p.ok)).toBe(true);
		expect(result.green).toBe(true);
	});
});

describe("config:readable", () => {
	async function verifyWithConfig(text: string | undefined) {
		const d = deps();
		if (text !== undefined) {
			const path = userConfigPath(d.env);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		}
		return { pieces: await verify(d), path: userConfigPath(d.env) };
	}
	test("missing, empty and whitespace-only configs are fresh ok as the first piece", async () => {
		for (const text of [undefined, "", "  \n\t "]) {
			const { pieces, path } = await verifyWithConfig(text);
			expect(pieces[0]).toMatchObject({ name: "config:readable", ok: true });
			expect(pieces[0]?.detail).toContain("fresh");
			expect(pieces[0]?.detail).toContain(path);
		}
	});
	test("a JSON non-array object config is readable ok", async () => {
		const { pieces } = await verifyWithConfig('{"track":{"enabled":true}}');
		expect(pieces[0]).toMatchObject({ name: "config:readable", ok: true });
	});
	test("corrupt configs are pinned not-ok by verify and never throw", async () => {
		for (const text of ["not json {", "[]", '"hello"', "123", "null"]) {
			const { pieces, path } = await verifyWithConfig(text);
			expect(pieces[0]).toMatchObject({ name: "config:readable", ok: false });
			expect(pieces[0]?.detail).toContain("corrupt user config");
			expect(pieces[0]?.detail).toContain(path);
		}
	});
});

describe("config-repair", () => {
	const readyStatuses = [
		{ provider: "notion", kind: "oauth", ready: true, detail: "oauth token expires in 50m" },
		{ provider: "linear", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
		{ provider: "greptile", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
	];
	function corruptSetup(text: string) {
		const home = mkdtempSync(join(tmpdir(), "onboard-corrupt-"));
		const env: Record<string, string | undefined> = {
			XDG_CONFIG_HOME: home,
			GROK_HOME: join(home, ".grok"),
			CLAUDE_CONFIG_DIR: join(home, ".claude"),
			PRIME_AGENT_CODING_AGENT_DIR: join(home, ".prime", "agent"),
			ULTRATHINK_AGENT_SKILLS_DIR: join(home, ".agents", "skills"),
		};
		const path = userConfigPath(env);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
		const recorded: FeatureSelection[] = [];
		const d = deps({
			statuses: readyStatuses,
			run: healthyRun,
			env,
			readConfig: () => config({ linearTeam: "ENG", notionDataSource: "collection://abc123" }),
			writeFeatures: (selection: FeatureSelection) => {
				recorded.push(selection);
			},
		});
		return { d, path, recorded };
	}
	test("repair backs up corrupt bytes (0600), re-seeds and goes green (non-interactive)", async () => {
		const corrupt = "not json { corrupt bytes";
		const { d, path, recorded } = corruptSetup(corrupt);
		const result = await onboard(options({ repairMode: true, nonInteractive: true }), d);
		const step = result.reports.find((r) => r.step === "config-repair");
		expect(step).toMatchObject({ ok: true, skipped: false });
		expect(recorded).toHaveLength(1);
		const backups = readdirSync(dirname(path)).filter((name) =>
			name.startsWith("config.json.bak."),
		);
		expect(backups).toHaveLength(1);
		const backup = join(dirname(path), backups[0] as string);
		expect(readFileSync(backup, "utf8")).toBe(corrupt);
		expect(statSync(backup).mode & 0o777).toBe(0o600);
		// Original removed so the writer saw a fresh path; re-verify is green.
		expect(existsSync(path)).toBe(false);
		expect(result.verifyPieces.find((p) => p.name === "config:readable")).toMatchObject({
			ok: true,
		});
		expect(result.green).toBe(true);
	});
	test("backup collision aborts without touching the original", async () => {
		const corrupt = "{broken";
		const { d, path, recorded } = corruptSetup(corrupt);
		const fixed = new Date("2026-01-02T03:04:05.006Z");
		const backup = configBackupPath(path, fixed);
		writeFileSync(backup, "pre-existing backup\n");
		const RealDate = Date;
		class FrozenDate extends RealDate {
			constructor(...args: unknown[]) {
				const arg = args[0];
				super(
					arg instanceof Date || typeof arg === "string" || typeof arg === "number" ? arg : fixed,
				);
			}
			static override now() {
				return fixed.getTime();
			}
		}
		Object.assign(globalThis, { Date: FrozenDate });
		let result: OnboardResult;
		try {
			result = await onboard(options({ repairMode: true, nonInteractive: true }), d);
		} finally {
			Object.assign(globalThis, { Date: RealDate });
		}
		const step = result.reports.find((r) => r.step === "config-repair");
		expect(step).toMatchObject({ ok: false });
		expect(step?.detail).toContain("backup already exists");
		expect(readFileSync(path, "utf8")).toBe(corrupt);
		expect(readFileSync(backup, "utf8")).toBe("pre-existing backup\n");
		expect(recorded).toHaveLength(0);
		expect(result.green).toBe(false);
	});
	test("valid config repair does no backup and no re-seed", async () => {
		const { d, path, recorded } = corruptSetup('{"track":{"enabled":true}}');
		const result = await onboard(options({ repairMode: true, nonInteractive: true }), d);
		expect(result.reports.some((r) => r.step === "config-repair")).toBe(false);
		expect(readdirSync(dirname(path)).filter((name) => name.includes(".bak."))).toHaveLength(0);
		expect(existsSync(path)).toBe(true);
		expect(recorded).toHaveLength(0);
		expect(result.green).toBe(true);
	});
});

describe("--json and --probe-timeout wiring", () => {
	const readyStatuses = [
		{ provider: "notion", kind: "oauth", ready: true, detail: "oauth token expires in 50m" },
		{ provider: "linear", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
		{ provider: "greptile", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
	];
	const greenDeps = (overrides: Partial<OnboardDeps> = {}) =>
		deps({
			statuses: readyStatuses,
			run: healthyRun,
			readConfig: () => config({ linearTeam: "ENG", notionDataSource: "collection://abc123" }),
			...overrides,
		});
	test("renderOnboardJson parses as JSON and contains the mcp-probe step with detail", async () => {
		const result = await onboard(
			options({ mcpUrl: "https://example.com/mcp", mcpModeProvided: true }),
			greenDeps({ probeMcp: async () => ({ ok: true, detail: "remote MCP ready - 4 tools" }) }),
		);
		const parsed = JSON.parse(renderOnboardJson(result)) as {
			green: boolean;
			reports: { step: string; ok: boolean; skipped: boolean; detail: string }[];
			verifyPieces: { name: string; ok: boolean; detail: string }[];
		};
		expect(parsed.green).toBe(true);
		const probe = parsed.reports.find((r) => r.step === "mcp-probe");
		expect(probe).toMatchObject({ ok: true, skipped: false });
		expect(probe?.detail).toContain("remote MCP ready");
		expect(parsed.verifyPieces.length).toBeGreaterThan(0);
		expect(
			parsed.verifyPieces.every((p) => typeof p.name === "string" && typeof p.detail === "string"),
		).toBe(true);
		// Text default is unchanged.
		expect(
			renderReport(result.reports[0] ?? { step: "", ok: false, skipped: false, detail: "" }),
		).toMatch(/^\[(OK|SKIP|FAIL)\] /);
		expect(renderVerify(result.verifyPieces).join("\n")).toContain("green  config:readable");
	});
	test("options probe timeout reaches the local probe when deps timeout is unset", async () => {
		const result = await onboard(
			options({ mcpMode: "local", mcpModeProvided: true, probeTimeoutMs: 10 }),
			greenDeps({
				probeTimeoutMs: undefined,
				spawnLocalMcp: () => ({
					stdin: { write: () => undefined },
					stdout: (async function* () {
						await new Promise(() => undefined);
					})(),
					close: () => undefined,
				}),
			}),
		);
		const probe = result.reports.find((r) => r.step === "mcp-probe");
		expect(probe).toMatchObject({ ok: true, skipped: true });
		expect(probe?.detail).toContain("timed out after 10ms");
		expect(result.green).toBe(true);
	});
	test("deps probe timeout wins over the options timeout", async () => {
		const result = await onboard(
			options({ mcpMode: "local", mcpModeProvided: true, probeTimeoutMs: 10000 }),
			greenDeps({
				probeTimeoutMs: 5,
				spawnLocalMcp: () => ({
					stdin: { write: () => undefined },
					stdout: (async function* () {
						await new Promise(() => undefined);
					})(),
					close: () => undefined,
				}),
			}),
		);
		expect(result.reports.find((r) => r.step === "mcp-probe")?.detail).toContain(
			"timed out after 5ms",
		);
	});
});

describe("idempotency", () => {
	test("a second full run records the same feature selection and step outcomes as the first", async () => {
		const selections: FeatureSelection[] = [];
		const shared = deps({
			statuses: [
				{ provider: "notion", kind: "oauth", ready: true, detail: "oauth token expires in 50m" },
				{ provider: "linear", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
				{ provider: "greptile", kind: "api_key", ready: true, detail: "api key set (10 chars)" },
			],
			run: healthyRun,
			writeFeatures: (selection) => {
				selections.push({ ...selection, agents: [...selection.agents] });
			},
			readConfig: () =>
				config({ linearTeam: "ENG", notionDataSource: "collection://abc123", agents: ["codex"] }),
			listAgents: async () => [{ id: "codex", configRoot: "/tmp/codex-config", detected: true }],
		});
		const runOptions = options({
			notionParent: "https://notion.so/abc123abc123abc123abc123abc12345",
			agents: ["codex"],
		});
		const first = await onboard(runOptions, shared);
		const second = await onboard(runOptions, shared);
		expect(selections).toHaveLength(2);
		expect(selections[1]).toEqual(selections[0]);
		expect(second.reports.map((r) => ({ step: r.step, ok: r.ok, skipped: r.skipped }))).toEqual(
			first.reports.map((r) => ({ step: r.step, ok: r.ok, skipped: r.skipped })),
		);
		expect(second.verifyPieces).toEqual(first.verifyPieces);
		expect(second.green).toBe(first.green);
		expect(first.green).toBe(true);
	});
});

describe("writeFeatureSelection", () => {
	test("creates the missing target of a dangling symlinked config and keeps the link", () => {
		const dir = mkdtempSync(join(tmpdir(), "onboard-dangling-"));
		const link = join(dir, "config.json");
		symlinkSync("hop.json", link);
		symlinkSync("dotfiles.json", join(dir, "hop.json"));
		writeFeatureSelection(link, {
			trackEnabled: false,
			reviewer: "greptile",
			mcpMode: "local",
			mcpUrl: "",
			agents: [],
		});
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(lstatSync(join(dir, "hop.json")).isSymbolicLink()).toBe(true);
		expect(JSON.parse(readFileSync(join(dir, "dotfiles.json"), "utf8"))).toMatchObject({
			agents: [],
		});
		rmSync(dir, { recursive: true, force: true });
	});

	test("refuses a symlinked config whose target is not a JSON object, leaving both", () => {
		const dir = mkdtempSync(join(tmpdir(), "onboard-link-other-"));
		const target = join(dir, "shellrc");
		const link = join(dir, "config.json");
		writeFileSync(target, "export A=1\n");
		symlinkSync(target, link);
		expect(() =>
			writeFeatureSelection(link, {
				trackEnabled: false,
				reviewer: "greptile",
				mcpMode: "local",
				mcpUrl: "",
				agents: [],
			}),
		).toThrow("not a JSON object");
		expect(readFileSync(target, "utf8")).toBe("export A=1\n");
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		rmSync(dir, { recursive: true, force: true });
	});

	test("updates the target of a symlinked config and keeps the link", () => {
		const dir = mkdtempSync(join(tmpdir(), "onboard-link-"));
		const target = join(dir, "dotfiles.json");
		const link = join(dir, "config.json");
		writeFileSync(target, '{"keep":1}\n');
		symlinkSync(target, link);
		writeFeatureSelection(link, {
			trackEnabled: false,
			reviewer: "greptile",
			mcpMode: "local",
			mcpUrl: "",
			agents: [],
		});
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(JSON.parse(readFileSync(target, "utf8"))).toMatchObject({ keep: 1, agents: [] });
		rmSync(dir, { recursive: true, force: true });
	});
});
