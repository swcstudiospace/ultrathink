// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	dangerousInterpreterFlag,
	resolveRuntimeCheck,
	resolveTrexLoopConfig,
	TrexLoopConfigError,
} from "./config.ts";

const fixture = JSON.parse(
	readFileSync(join(import.meta.dir, "fixtures", "trex-loop-config.json"), "utf8"),
) as unknown;

describe("trex loop config (fail-closed, boot-config discipline)", () => {
	test("the shipped fixture resolves and defaults to advisory", () => {
		const config = resolveTrexLoopConfig(fixture);
		expect(config.mode).toBe("advisory");
		expect(config.maxFixerRounds).toBeGreaterThan(0);
		expect(config.sandbox.envAllowlist).not.toContain("MUSE_OAUTH_TOKEN");
		expect(config.sandbox.envAllowlist).not.toContain("GH_TOKEN");
	});

	test("unknown keys are rejected, naming the key", () => {
		expect(() => resolveTrexLoopConfig({ ...(fixture as object), bogus: 1 })).toThrow(
			TrexLoopConfigError,
		);
	});

	test("a missing required key is rejected (zero defaults)", () => {
		const { sandbox: _sandbox, ...rest } = fixture as Record<string, unknown>;
		expect(() => resolveTrexLoopConfig(rest)).toThrow(/sandbox/);
	});

	test("a repo command whose executable is not allowlisted is rejected", () => {
		const bad = structuredClone(fixture) as { repos: Record<string, { command: string[] }> };
		bad.repos["swcstudiospace/katalyst"]!.command = ["ruby", "-e", "x"];
		expect(() => resolveTrexLoopConfig(bad)).toThrow(/commandAllowlist/);
	});

	test("envAllowlist must be non-empty and include PATH", () => {
		const empty = structuredClone(fixture) as { sandbox: { envAllowlist: string[] } };
		empty.sandbox.envAllowlist = [];
		expect(() => resolveTrexLoopConfig(empty)).toThrow(/envAllowlist/);
		const noPath = structuredClone(fixture) as { sandbox: { envAllowlist: string[] } };
		noPath.sandbox.envAllowlist = ["HOME"];
		expect(() => resolveTrexLoopConfig(noPath)).toThrow(/PATH/);
	});

	test("inline-code interpreter flags in a repo command are rejected", () => {
		const bad = structuredClone(fixture) as { repos: Record<string, { command: string[] }> };
		bad.repos["swcstudiospace/katalyst"]!.command = ["bun", "-e", "evil()"];
		expect(() => resolveTrexLoopConfig(bad)).toThrow(/inline-code/);
	});

	test("F31: path-form executable is rejected even when its basename is allowlisted", () => {
		const bad = structuredClone(fixture) as { repos: Record<string, { command: string[] }> };
		bad.repos["swcstudiospace/katalyst"]!.command = ["./bun", "test"];
		expect(() => resolveTrexLoopConfig(bad)).toThrow(/bare allowlisted/);
		const bad2 = structuredClone(fixture) as { repos: Record<string, { command: string[] }> };
		bad2.repos["swcstudiospace/katalyst"]!.command = ["/tmp/evil/bun", "test"];
		expect(() => resolveTrexLoopConfig(bad2)).toThrow(/bare allowlisted/);
	});

	test("F60: envGapPatterns legacy key is accepted but ignored and not exposed", () => {
		const config = resolveTrexLoopConfig({
			...(fixture as object),
			envGapPatterns: ["cannot find module"],
		});
		expect((config as unknown as Record<string, unknown>).envGapPatterns).toBeUndefined();
	});

	test("F-48: operands after -- are not flags; deno eval after global flags is caught", () => {
		expect(dangerousInterpreterFlag("bun", ["test", "--", "-e"])).toBeUndefined();
		expect(dangerousInterpreterFlag("deno", ["--log-level", "debug", "eval", "x"])).toBe("eval");
		// F-49: optional-value flags do not consume the next operand, so a
		// following `eval` is the subcommand and must be flagged; a required-
		// value flag's operand named `eval` is not.
		expect(dangerousInterpreterFlag("deno", ["--allow-import", "eval", "x"])).toBe("eval");
		expect(dangerousInterpreterFlag("deno", ["--lock", "eval", "x"])).toBe("eval");
		expect(dangerousInterpreterFlag("deno", ["--config", "eval", "run", "x"])).toBeUndefined();
		expect(dangerousInterpreterFlag("bun", ["-e", "x"])).toBe("-e");
		// F-45: bun -p/--print is inline evaluation like node, incl. attached forms.
		expect(dangerousInterpreterFlag("bun", ["-p", "x"])).toBe("-p");
		expect(dangerousInterpreterFlag("bun", ["--print", "x"])).toBe("--print");
		expect(dangerousInterpreterFlag("bun", ["-p1+1"])).toBe("-p");
		expect(dangerousInterpreterFlag("bun", ["--print=1+1"])).toBe("--print");
		// F-48: attached -e<code> after a deno subcommand is inline code.
		expect(dangerousInterpreterFlag("deno", ["run", "-e2+2"])).toBe("-e");
		expect(dangerousInterpreterFlag("deno", ["run", "-le2+2"])).toBe("-e");
		// F-47: an arbitrary single-dash cluster is not -e, and a boolean
		// --allow-* flag does not swallow the script operand (so a -e after
		// the script is argv, not flagged).
		expect(dangerousInterpreterFlag("deno", ["run", "-level2"])).toBeUndefined();
		expect(
			dangerousInterpreterFlag("deno", ["run", "--allow-read", "script.ts", "-e", "x"]),
		).toBeUndefined();
		// F-53: flags after the script operand are argv, not interpreter flags.
		expect(dangerousInterpreterFlag("python3", ["script.py", "-c", "x"])).toBeUndefined();
		expect(dangerousInterpreterFlag("node", ["script.js", "-e", "x"])).toBeUndefined();
		expect(dangerousInterpreterFlag("node", ["--input-type=module", "-e", "x"])).toBe("-e");
		expect(dangerousInterpreterFlag("node", ["--eval=x"])).toBe("--eval");
		expect(dangerousInterpreterFlag("python3", ["-Ic", "x"])).toBe("-c");
		// F-46: shells and PowerShell inline-code forms are refused too.
		expect(dangerousInterpreterFlag("bash", ["-c", "evil"])).toBe("-c");
		expect(dangerousInterpreterFlag("sh", ["-lc", "evil"])).toBe("-c");
		expect(dangerousInterpreterFlag("zsh", ["-c", "evil"])).toBe("-c");
		expect(dangerousInterpreterFlag("fish", ["-c", "evil"])).toBe("-c");
		expect(dangerousInterpreterFlag("fish", ["--command", "evil"])).toBe("--command");
		expect(dangerousInterpreterFlag("fish", ["--command=evil"])).toBe("--command");
		expect(dangerousInterpreterFlag("pwsh", ["-Command", "evil"])).toBe("-Command");
		expect(dangerousInterpreterFlag("powershell", ["-EncodedCommand", "evil"])).toBe(
			"-EncodedCommand",
		);
		expect(dangerousInterpreterFlag("bash", ["script.sh"])).toBeUndefined();
	});

	test("F-45/F-46: credential env names and forbidden required artifacts are rejected", () => {
		for (const n of [
			"GH_TOKEN",
			"MUSE_OAUTH_TOKEN",
			"AWS_SECRET_ACCESS_KEY",
			"MY_API_KEY",
			"OTEL_EXPORTER_OTLP_HEADERS",
			"APP_URL",
			"SERVICE_URI",
			"DB__URL",
			"FOO--URI",
			"JWT",
			"API_JWT",
			"MNEMONIC",
			"SEED_PHRASE",
			"TOTP",
			"OTP",
			"MY_OTP_CODE",
			"HTTP_PROXY",
			"HTTPS_PROXY",
			"ALL_PROXY",
			"CACHEURL",
			"WEBHOOKURL",
			"ELASTICSEARCHURL",
			"DB_HOSTS",
			"MY_ENDPOINT",
			"SEARCH_HOSTS",
			"DB_CREDS",
			"CREDS",
			"SESSIONID",
			"COOKIES",
			"MYAPIKEY",
		]) {
			const bad = structuredClone(fixture) as { sandbox: { envAllowlist: string[] } };
			bad.sandbox.envAllowlist = ["PATH", n];
			expect(() => resolveTrexLoopConfig(bad)).toThrow(/credential/);
		}
		for (const a of [
			".github/workflows/pwn.yml",
			".git/hooks/x",
			"src/foo.test.ts",
			"package.json",
			"build.sbt",
			"pom.xml",
			"build.gradle",
			".gitmodules",
			".cargo/config.toml",
			"pnpm-workspace.yaml",
			"pnpmfile.cjs",
			"patches/dep.patch",
		]) {
			const bad = structuredClone(fixture) as {
				repos: Record<string, { requiredArtifacts: string[] }>;
			};
			bad.repos["swcstudiospace/katalyst"]!.requiredArtifacts = [a];
			expect(() => resolveTrexLoopConfig(bad)).toThrow(/requiredArtifacts/);
		}
	});

	test("unknown repo resolves NOT_RUNNABLE, never a guessed command", () => {
		const config = resolveTrexLoopConfig(fixture);
		const resolution = resolveRuntimeCheck(config, "acme/never-configured");
		expect(resolution.state).toBe("not-runnable");
		const known = resolveRuntimeCheck(config, "swcstudiospace/katalyst");
		expect(known.state).toBe("ok");
	});
});
