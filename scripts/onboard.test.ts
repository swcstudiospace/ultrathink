// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	defaultOptions,
	onboard,
	renderVerify,
	verify,
	writeFeatureSelection,
	type ConfigSnapshot,
	type FeatureSelection,
	type OnboardDeps,
	type OnboardOptions,
} from "./onboard.ts";

function options(overrides: Partial<OnboardOptions> = {}): OnboardOptions {
	return {
		nonInteractive: true,
		skipSetup: false,
		skipAuth: false,
		skipNotionInit: false,
		skipVerify: false,
		notionParent: undefined,
		notionTitle: undefined,
		skipTracking: false,
		reviewer: "greptile",
		mcpMode: "remote",
		agents: [],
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
				agents: selection.agents,
			});
		},
		listAgents: async () => [],
		runAgentInstall: async () => 0,
		...rest,
	};
}

describe("defaultOptions", () => {
	test("parses flags", () => {
		const parsed = defaultOptions(["--yes", "--notion-parent", "abc123", "--skip-auth"]);
		expect(parsed).toMatchObject({ nonInteractive: true, notionParent: "abc123", skipAuth: true });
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
		).toMatchObject({ reviewer: "coderabbit", mcpMode: "local", agents: ["codex", "kimi"] });
		expect(defaultOptions(["--agents", "all"])).toMatchObject({ agents: "all" });
		expect(defaultOptions(["--agents", "none"])).toMatchObject({ agents: [] });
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
		const declined = await onboard(
			options({ nonInteractive: false }),
			deps({ ask: async () => "" }),
		);
		const byDeclined = new Map(declined.reports.map((r) => [r.step, r]));
		expect(byDeclined.get("auth:notion")).toMatchObject({ ok: true, skipped: true });
		expect(byDeclined.get("auth:notion")?.detail).toContain("skipped by answer");

		const calls: string[][] = [];
		const failed = await onboard(
			options({ nonInteractive: false }),
			deps({
				ask: async () => "y",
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
			{ trackEnabled: false, reviewer: "none", mcpMode: "local", agents: [] },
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
			agents: ["codex"],
		});
		const written = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		expect(written.keep).toBe(1);
		expect(written.track).toEqual({ budgetMs: 5, enabled: false });
		expect(written.ship).toEqual({ enabled: true, reviewer: "coderabbit" });
		expect(written.mcp).toEqual({ mode: "local" });
		expect(written.agents).toEqual(["codex"]);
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
