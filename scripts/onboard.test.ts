// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	defaultOptions,
	onboard,
	renderVerify,
	verify,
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
		...overrides,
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
		readConfig: () => ({ linearTeam: "", notionDataSource: "" }),
		runMcp: async () => 0,
		ask: undefined,
		...rest,
	};
}

describe("defaultOptions", () => {
	test("parses flags", () => {
		const parsed = defaultOptions(["--yes", "--notion-parent", "abc123", "--skip-auth"]);
		expect(parsed).toMatchObject({ nonInteractive: true, notionParent: "abc123", skipAuth: true });
	});
	test("rejects unknown arguments and valueless flags", () => {
		expect(typeof defaultOptions(["--bogus"])).toBe("string");
		expect(typeof defaultOptions(["--notion-parent"])).toBe("string");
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
			options({ notionParent: "https://notion.so/abc123abc123abc123abc123abc12345" }),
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
				readConfig: () => ({ linearTeam: "ENG", notionDataSource: "collection://abc123" }),
				run: (cmd: string[]) => {
					if (cmd[0] !== "claude") return { stdout: "", stderr: "", code: 127 };
					if (cmd.includes("list"))
						return {
							stdout: "notion: http - healthy\nlinear: http - healthy\n",
							stderr: "",
							code: 0,
						};
					return { stdout: "", stderr: "", code: 0 };
				},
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
