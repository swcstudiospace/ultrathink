// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Entry point of bin/ultrathink-plane. `serve` (the default) is the stdio MCP server; `check` proves the workspace and
 * the key with one read. Under `serve`, stdout carries JSON-RPC lines and nothing else.
 */

import { type ConfigSource, claudeConfigPaths, loadConfig } from "../../../src/config.ts";
import { type PlaneResolution, resolvePlane } from "../../../src/plane/settings.ts";
import { assertToolDefinitions } from "../mcp/definitions.ts";
import { type LogLevel, createLogger } from "../obs/log.ts";
import { serveStdio } from "../stdio/server.ts";
import { createReceiptSink } from "../../../src/substrate/tool-receipts.ts";
import { PLANE_TOOL_DEFINITIONS, createPlaneToolHost, oneLine } from "./tools.ts";

const USAGE = `usage:
  ultrathink-plane serve   the MCP server on stdin and stdout (default)
  ultrathink-plane check   test the configured workspace and API key with one read`;

type Env = Record<string, string | undefined>;

/**
 * Plane settings from the user's own config files only. The workspace, the server the key is sent to and the project map
 * decide where writes go, so nothing in the working directory is read.
 */
function resolveFromUser(env: Env, log?: (message: string) => void): PlaneResolution {
	const userLayers = claudeConfigPaths(process.cwd(), env).filter(
		(source): source is Extract<ConfigSource, string> => typeof source === "string",
	);
	return resolvePlane(loadConfig(userLayers).plane, env, { log });
}

function logLevel(env: Env): LogLevel {
	const level = env.ULTRATHINK_LOG_LEVEL?.trim().toLowerCase();
	return level === "info" || level === "error" ? level : "warn";
}

async function check(env: Env): Promise<number> {
	const resolved = resolveFromUser(env);
	if (!resolved.ok) {
		process.stderr.write(`ultrathink-plane: ${resolved.detail}\n`);
		return 1;
	}
	try {
		const projects = await resolved.service.listProjects();
		process.stdout.write(
			`plane: OK ${projects.length} projects (key from ${resolved.keySource})\n${projects
				.map((project) => `  ${oneLine(project.identifier)}  ${oneLine(project.name)}\n`)
				.join("")}`,
		);
		return 0;
	} catch (error) {
		process.stderr.write(
			`plane: FAIL ${error instanceof Error ? error.message : "unknown error"}\n`,
		);
		return 1;
	}
}

async function serve(env: Env): Promise<number> {
	// A stray console.log anywhere in the import graph would corrupt the protocol stream: send it to stderr.
	console.log = console.error;
	console.info = console.error;
	console.debug = console.error;
	const logger = createLogger({
		write: (line) => void process.stderr.write(`${line}\n`),
		level: logLevel(env),
	});
	assertToolDefinitions(PLANE_TOOL_DEFINITIONS);
	const host = createPlaneToolHost({
		resolve: () => resolveFromUser(env, (message) => logger.info("plane_retry", { message })),
		cwd: process.cwd(),
		log: (event, fields) => logger.warn(event, fields),
	});
	const receipts = createReceiptSink(env);
	if (receipts) host.receipts = receipts;
	const controller = new AbortController();
	const stop = (): void => {
		controller.abort();
		// A write in flight may finish; the next run finds its row by key either way.
		setTimeout(() => process.exit(0), 1500);
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	process.stdout.on("error", () => controller.abort());
	await serveStdio({
		host,
		input: process.stdin,
		write: (line) =>
			new Promise<void>((resolve) => {
				process.stdout.write(`${line}\n`, () => resolve());
			}),
		logger,
		signal: controller.signal,
	});
	return 0;
}

export async function main(argv: string[], env: Env = process.env): Promise<number> {
	const command = argv[0] ?? "serve";
	if (argv.length <= 1 && command === "serve") return await serve(env);
	if (argv.length === 1 && command === "check") return await check(env);
	if (command === "--help" || command === "-h") {
		process.stdout.write(`${USAGE}\n`);
		return 0;
	}
	process.stderr.write(`ultrathink-plane: unknown command\n${USAGE}\n`);
	return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
