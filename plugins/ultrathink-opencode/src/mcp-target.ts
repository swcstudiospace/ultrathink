// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * MCP target resolution for the OpenCode plugin. Two modes, no secrets:
 *
 * - remote (default): the operator's hosted endpoint, or the user's own URL
 *   via `mcpUrl` / ULTRATHINK_MCP_URL. No auth headers exist anywhere in the
 *   package: the transport sends only content-type/accept, the hosted
 *   endpoint speaks the MCP Streamable HTTP transport unauthenticated, same
 *   as the connector's `.mcp.json`.
 * - local: spawns `bin/ultrathink-connector` (the stdio MCP server: the client
 *   model plans through the same tools the hosted server offers) with no
 *   network access at all.
 *
 * Pure module: no OpenCode SDK imports, no I/O. Fully unit-testable.
 */

export const DEFAULT_REMOTE_URL = "https://ultrathink.swcstudio.space/mcp";

export type McpTarget =
	| { kind: "remote"; url: string }
	| { kind: "local"; command: string[]; cwd?: string };

export interface McpTargetOptions {
	mcpUrl?: string;
	mcpMode?: "remote" | "local";
	localCommand?: string[];
	localCwd?: string;
}

/** Default local stdio command derived from the plugin's own location.
 *
 * POSIX spawns the repo's connector entry directly (it is an executable
 * shebang script; routing it through bun would misparse the shell source).
 * Windows has no shebang support, so it runs the connector's stdio main
 * under bun instead, with the flags bin/run-bun passes: the working directory
 * is the user's project, whose .env and bunfig.toml must not reach the
 * connector. `\\.\nul` is the Windows null device; Bun there cannot read
 * `/dev/null`. `platform` defaults to the host and exists for tests.
 */
export function defaultLocalCommand(pluginFileUrl: string, platform: string = process.platform): string[] {
	const pluginDir = new URL(".", pluginFileUrl).pathname.replace(/\/$/, "");
	if (platform === "win32") {
		const main = `${pluginDir}/../../services/ultrathink/stdio/main.ts`;
		return [process.execPath, "--no-env-file", "--env-file=\\\\.\\nul", "--config=\\\\.\\nul", main];
	}
	return [`${pluginDir}/../../bin/ultrathink-connector`];
}

const HTTP_URL = /^https?:\/\/[^/\s]+(\/\S*)?$/;

/** Fail-closed URL check: only http(s) URLs are accepted, never credentials-bearing or non-web schemes. */
export function validateRemoteUrl(raw: string): string {
	const url = raw.trim();
	if (!HTTP_URL.test(url)) {
		throw new Error(
			`refusing MCP URL (must be http(s) without embedded credentials): ${JSON.stringify(raw.slice(0, 80))}`,
		);
	}
	const authority = url.replace(/^https?:\/\//, "").split("/", 1)[0] ?? "";
	if (authority.includes("@")) {
		throw new Error(
			`refusing MCP URL with embedded credentials (userinfo is never sent): ${JSON.stringify(raw.slice(0, 80))}`,
		);
	}
	if (url.startsWith("http://")) {
		const host = authority.startsWith("[")
			? (authority.slice(1).split("]", 1)[0] ?? "").toLowerCase()
			: (authority.split(":", 1)[0] ?? "").toLowerCase();
		if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
			return url;
		}
		throw new Error("refusing plain-http MCP URL outside loopback (use https or a loopback address)");
	}
	return url;
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const value = env[name];
	if (value === undefined || value === "") return undefined;
	return value;
}

/**
 * Resolve which MCP to talk to. Precedence: explicit options, then
 * ULTRATHINK_MCP_URL / ULTRATHINK_MCP_MODE env, then the remote default.
 * Never returns credentials, never touches the network.
 */
export function resolveMcpTarget(
	options: McpTargetOptions = {},
	env: NodeJS.ProcessEnv = process.env,
	pluginFileUrl: string = import.meta.url,
): McpTarget {
	const mode = options.mcpMode ?? readEnv(env, "ULTRATHINK_MCP_MODE");
	const url = options.mcpUrl ?? readEnv(env, "ULTRATHINK_MCP_URL");
	if (mode !== undefined && mode !== "remote" && mode !== "local") {
		throw new Error(`unknown MCP mode ${JSON.stringify(mode)} (expected "remote" or "local")`);
	 }
	if (mode === "local") {
		const command = options.localCommand ?? defaultLocalCommand(pluginFileUrl);
		return options.localCwd === undefined
			? { kind: "local", command }
			: { kind: "local", command, cwd: options.localCwd };
	}
	return { kind: "remote", url: validateRemoteUrl(url ?? DEFAULT_REMOTE_URL) };
}
