// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, test, expect } from "bun:test";
import {
	DEFAULT_REMOTE_URL,
	defaultLocalCommand,
	resolveMcpTarget,
	validateRemoteUrl,
} from "./mcp-target.ts";

describe("validateRemoteUrl", () => {
	test("accepts https remote URLs", () => {
		expect(validateRemoteUrl("https://example.com/mcp")).toBe("https://example.com/mcp");
		expect(validateRemoteUrl(DEFAULT_REMOTE_URL)).toBe(DEFAULT_REMOTE_URL);
	});

	test("accepts loopback http URLs", () => {
		expect(validateRemoteUrl("http://localhost:3939/mcp")).toBe("http://localhost:3939/mcp");
		expect(validateRemoteUrl("http://127.0.0.1:3939/mcp")).toBe("http://127.0.0.1:3939/mcp");
		expect(validateRemoteUrl("http://127.0.0.1:8080/some/path")).toBe("http://127.0.0.1:8080/some/path");
	});

	test("rejects plain http outside loopback", () => {
		expect(() => validateRemoteUrl("http://example.com/mcp")).toThrow(/plain-http/i);
	});
	test("rejects credentials-bearing URLs even over https", () => {
		expect(() => validateRemoteUrl("https://user:pass@example.com/mcp")).toThrow(/credential/i);
		expect(() => validateRemoteUrl("https://user@example.com/mcp")).toThrow(/credential/i);
		expect(() => validateRemoteUrl("http://user:pass@127.0.0.1:9999/mcp")).toThrow(/credential/i);
	});

	test("rejects loopback lookalikes outside the loopback hosts", () => {
		expect(() => validateRemoteUrl("http://localhost.evil.com/mcp")).toThrow(/plain-http/i);
		expect(() => validateRemoteUrl("http://127.0.0.1.evil.com/mcp")).toThrow(/plain-http/i);
		expect(() => validateRemoteUrl("http://evil-localhost/mcp")).toThrow(/plain-http/i);
	});

	test("rejects non-http schemes and bare words", () => {
		expect(() => validateRemoteUrl("ftp://example.com/mcp")).toThrow(/refusing MCP URL/);
		expect(() => validateRemoteUrl("nota-url")).toThrow(/refusing MCP URL/);
		expect(() => validateRemoteUrl("")).toThrow(/refusing MCP URL/);
		expect(() => validateRemoteUrl("   ")).toThrow(/refusing MCP URL/);
		expect(() => validateRemoteUrl("file:///etc/passwd")).toThrow(/refusing MCP URL/);
	});
});

describe("defaultLocalCommand", () => {
	test("spawns the connector entry directly on POSIX", () => {
		const cmd = defaultLocalCommand("file:///plugin/src/mcp-target.ts", "linux");
		// The implementation appends without normalizing `..`: assert the real shape.
		expect(cmd).toEqual(["/plugin/src/../../bin/ultrathink-connector"]);
	});

	test("runs the stdio main under bun on Windows, without the working directory's .env or bunfig.toml", () => {
		const cmd = defaultLocalCommand("file:///plugin/src/mcp-target.ts", "win32");
		expect(cmd).toEqual([
			process.execPath,
			"--no-env-file",
			"--env-file=\\\\.\\nul",
			"--config=\\\\.\\nul",
			"/plugin/src/../../services/ultrathink/stdio/main.ts",
		]);
	});
});

describe("resolveMcpTarget precedence", () => {
	test("defaults to the hosted remote URL", () => {
		expect(resolveMcpTarget({}, {})).toEqual({ kind: "remote", url: DEFAULT_REMOTE_URL });
	});

	test("empty env strings fall through to the default", () => {
		expect(resolveMcpTarget({}, { ULTRATHINK_MCP_URL: "", ULTRATHINK_MCP_MODE: "" })).toEqual({
			kind: "remote",
			url: DEFAULT_REMOTE_URL,
		});
	});

	test("env URL beats the remote default", () => {
		const t = resolveMcpTarget({}, { ULTRATHINK_MCP_URL: "https://env.example.com/mcp" });
		expect(t).toEqual({ kind: "remote", url: "https://env.example.com/mcp" });
	});

	test("explicit options beat env", () => {
		const t = resolveMcpTarget(
			{ mcpUrl: "https://opts.example.com/mcp" },
			{ ULTRATHINK_MCP_URL: "https://env.example.com/mcp" },
		);
		expect(t).toEqual({ kind: "remote", url: "https://opts.example.com/mcp" });
	});

	test("env loopback URL is honored", () => {
		const t = resolveMcpTarget({}, { ULTRATHINK_MCP_URL: "http://127.0.0.1:9999/mcp" });
		expect(t).toEqual({ kind: "remote", url: "http://127.0.0.1:9999/mcp" });
	});

	test("local mode via env spawns the derived connector", () => {
		const t = resolveMcpTarget(
			{},
			{ ULTRATHINK_MCP_MODE: "local" },
			"file:///plugin/src/mcp-target.ts",
		);
		expect(t).toEqual({ kind: "local", command: ["/plugin/src/../../bin/ultrathink-connector"] });
	});

	test("local mode via options uses an explicit command and ignores URL", () => {
		const t = resolveMcpTarget(
			{
				mcpMode: "local",
				mcpUrl: "https://ignored.example.com/mcp",
				localCommand: ["my-mcp", "--stdio"],
			},
			{ ULTRATHINK_MCP_URL: "https://env.example.com/mcp", ULTRATHINK_MCP_MODE: "remote" },
			"file:///plugin/src/mcp-target.ts",
		);
		expect(t).toEqual({ kind: "local", command: ["my-mcp", "--stdio"] });
	});

	test("local mode carries an explicit cwd through to the spawn", () => {
		const t = resolveMcpTarget(
			{ mcpMode: "local", localCwd: "/srv/ultrathink" },
			{},
			"file:///plugin/src/mcp-target.ts",
		);
		expect(t).toEqual({
			kind: "local",
			command: ["/plugin/src/../../bin/ultrathink-connector"],
			cwd: "/srv/ultrathink",
		});
	});

	test("options mode beats env mode", () => {
		const t = resolveMcpTarget(
			{ mcpMode: "remote", mcpUrl: "https://opts.example.com/mcp" },
			{ ULTRATHINK_MCP_MODE: "local" },
		);
		expect(t).toEqual({ kind: "remote", url: "https://opts.example.com/mcp" });
	});

	test("bad mode is rejected from options and env", () => {
		expect(() => resolveMcpTarget({ mcpMode: "weird" as never }, {})).toThrow(/unknown MCP mode/);
		expect(() => resolveMcpTarget({}, { ULTRATHINK_MCP_MODE: "weird" })).toThrow(/unknown MCP mode/);
	});

	test("bad URL is rejected from options and env", () => {
		expect(() => resolveMcpTarget({ mcpUrl: "ftp://example.com/mcp" }, {})).toThrow();
		expect(() => resolveMcpTarget({}, { ULTRATHINK_MCP_URL: "nota-url" })).toThrow();
		expect(() => resolveMcpTarget({}, { ULTRATHINK_MCP_URL: "http://example.com/mcp" })).toThrow(
			/plain-http/,
		);
	});
});
