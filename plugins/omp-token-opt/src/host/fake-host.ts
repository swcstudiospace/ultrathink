/** A `Host` test double that records what the core registers and publishes, and lets a test play the host's part. */
import type { TokenSavingsSnapshot } from "../ledger.ts";
import type { CommandOptions, HostHarness, Notification } from "./contract.ts";
import {
	FULL_CAPABILITIES,
	type Host,
	type HostCapabilities,
	type HostCommand,
	type HostCommandContext,
	type HostEventMap,
	type HostTool,
	type ToolOutput,
} from "./types.ts";

export class FakeHost implements Host, HostHarness {
	readonly host: Host = this;
	readonly capabilities: HostCapabilities;
	#label: string | undefined;
	readonly #handlers = new Map<keyof HostEventMap, unknown>();
	readonly #tools = new Map<string, HostTool>();
	readonly #commands = new Map<string, HostCommand>();
	readonly #savings: TokenSavingsSnapshot[] = [];

	constructor(capabilities: Partial<HostCapabilities> = {}) {
		this.capabilities = { ...FULL_CAPABILITIES, ...capabilities };
	}

	setLabel(label: string): void {
		this.#label = label;
	}

	registerTool(tool: HostTool): void {
		this.#tools.set(tool.name, tool);
	}

	registerCommand(command: HostCommand): void {
		this.#commands.set(command.name, command);
	}

	emitSavings(snapshot: TokenSavingsSnapshot): void {
		this.#savings.push(snapshot);
	}

	on<K extends keyof HostEventMap>(event: K, handler: HostEventMap[K]): void {
		this.#handlers.set(event, handler);
	}

	async emit<K extends keyof HostEventMap>(
		event: K,
		...args: Parameters<HostEventMap[K]>
	): Promise<Awaited<ReturnType<HostEventMap[K]>> | undefined> {
		const handler = this.#handlers.get(event) as
			| ((...handlerArgs: Parameters<HostEventMap[K]>) => ReturnType<HostEventMap[K]>)
			| undefined;
		if (!handler) return undefined;
		const reply: unknown = await handler(...args);
		// `dangerous` is a cannot-ask binding hint, not part of the normalised contract outcome.
		if (reply && typeof reply === "object" && "dangerous" in reply) {
			const { dangerous: _dangerous, ...rest } = reply as Record<string, unknown>;
			return rest as unknown as Awaited<ReturnType<HostEventMap[K]>>;
		}
		return reply as Awaited<ReturnType<HostEventMap[K]>>;
	}

	isRegistered(event: keyof HostEventMap): boolean {
		return this.#handlers.has(event);
	}

	toolNames(): string[] {
		return [...this.#tools.keys()];
	}

	commandNames(): string[] {
		return [...this.#commands.keys()];
	}

	label(): string | undefined {
		return this.#label;
	}

	callTool(name: string, params: Record<string, unknown>, cwd?: string): Promise<ToolOutput> {
		const tool = this.#tools.get(name);
		if (!tool) throw new Error(`no tool registered as ${name}`);
		return tool.execute(params, { cwd });
	}

	async runCommand(
		name: string,
		args: string,
		options: CommandOptions = {},
	): Promise<Notification[]> {
		const command = this.#commands.get(name);
		if (!command) throw new Error(`no command registered as ${name}`);
		const notes: Notification[] = [];
		const ctx: HostCommandContext = {
			cwd: options.cwd,
			notify: (message, level) => {
				notes.push({ message, level });
			},
			compact:
				options.compact === undefined
					? undefined
					: (callbacks) => {
							if (options.compact === "ok") callbacks.onComplete?.();
							else callbacks.onError?.(new Error("model offline"));
						},
		};
		await command.handler(args, ctx);
		return notes;
	}

	savings(): TokenSavingsSnapshot[] {
		return this.#savings;
	}
}
