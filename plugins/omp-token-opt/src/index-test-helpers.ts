import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tokenOpt from "./index.ts";

export type Handler = (...args: unknown[]) => unknown;
export type Tool = {
	execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
};
export type Command = (args: string, ctx: unknown) => Promise<void>;
export type TextOut = { content?: Array<{ type?: string; text?: string }> };

export const cleanups: Array<() => void> = [];

export function drainCleanups(): void {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
}

export function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Set or (undefined) unset an env var for the test. An unset one is deleted on restore, never set to "undefined". */
export function useEnv(name: string, value: string | undefined): void {
	const previous = process.env[name];
	const set = (next: string | undefined) => {
		if (next === undefined) delete process.env[name];
		else process.env[name] = next;
	};
	set(value);
	cleanups.push(() => set(previous));
}

/** Point HOME at a fresh directory for the test, with none of omp's directory overrides. */
export function useHome(): string {
	const home = tempDir("token-opt-home-");
	useEnv("HOME", home);
	for (const name of ["OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR"])
		useEnv(name, undefined);
	return home;
}

export function mount(entry: typeof tokenOpt = tokenOpt) {
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, Tool>();
	const commands = new Map<string, Command>();
	const events: string[] = [];
	const pi = {
		setLabel() {},
		zod: { object: () => ({}), string: () => ({}) },
		registerTool(tool: { name: string } & Tool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, options: { handler: Command }) {
			commands.set(name, options.handler);
		},
		on(event: string, handler: Handler) {
			events.push(event);
			handlers.set(event, handler);
		},
		events: { emit() {} },
	};
	entry(pi as unknown as Parameters<typeof tokenOpt>[0]);
	return { handlers, tools, commands, events };
}

export function liveOf(home: string): Record<string, unknown> {
	return JSON.parse(
		readFileSync(join(home, ".omp", "agent", "token-opt", "live.json"), "utf8"),
	) as Record<string, unknown>;
}

export async function statusOf(
	commands: Map<string, Command>,
	ctx: { cwd?: string } = {},
): Promise<string> {
	let status = "";
	await commands.get("token-status")?.("", {
		...ctx,
		ui: {
			notify(message: string) {
				status = message;
			},
		},
	});
	return status;
}
