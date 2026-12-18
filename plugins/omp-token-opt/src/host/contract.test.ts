import { describe, expect, test } from "bun:test";
import type { TokenSavingsSnapshot } from "../ledger.ts";
import {
	type CommandOptions,
	type HostHarness,
	type Notification,
	runHostContract,
} from "./contract.ts";
import { FakeHost } from "./fake-host.ts";
import { createOmpHost, type PiLike } from "./omp.ts";
import {
	type AgentStartEvent,
	FULL_CAPABILITIES,
	type HostCapabilities,
	type HostEventMap,
	type NotifyLevel,
	type ToolOutput,
	type ToolResultEvent,
} from "./types.ts";

type NativeHandler = (...args: unknown[]) => unknown;
type NativeTool = { execute: (...args: unknown[]) => Promise<ToolOutput> };
type NativeCommand = (args: string, ctx: unknown) => Promise<void>;
type NativeCompactOptions = {
	mode: string;
	onComplete?: (result: unknown) => void;
	onError?: (error: Error) => void;
};

/** omp's event names for each normalised event; the first one is the one the harness delivers. */
const NATIVE_EVENTS: Record<keyof HostEventMap, string[]> = {
	sessionStart: ["session_start", "session_switch"],
	sessionCompact: ["session_compact"],
	turnStart: ["turn_start"],
	toolCall: ["tool_call"],
	toolResult: ["tool_result"],
	messageEnd: ["message_end"],
	providerRequest: ["before_provider_request"],
	agentStart: ["before_agent_start"],
	shutdown: ["session_shutdown"],
};

const IMAGE_BLOCK = { type: "image", data: "aGk=" };

/** Plays omp: translates each normalised call into omp's native one and omp's reply back. */
function makeOmpHarness(capabilities?: Partial<HostCapabilities>): HostHarness {
	const handlers = new Map<string, NativeHandler>();
	const tools = new Map<string, NativeTool>();
	const commands = new Map<string, NativeCommand>();
	const savings: TokenSavingsSnapshot[] = [];
	let label: string | undefined;
	const pi = {
		setLabel(value: string) {
			label = value;
		},
		zod: { object: (shape: Record<string, unknown>) => shape, string: () => "string" },
		registerTool(tool: { name: string } & NativeTool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, options: { handler: NativeCommand }) {
			commands.set(name, options.handler);
		},
		on(event: string, handler: NativeHandler) {
			handlers.set(event, handler);
		},
		events: {
			emit(_name: string, data: TokenSavingsSnapshot) {
				savings.push(data);
			},
		},
	};
	const host = createOmpHost(pi as unknown as PiLike, capabilities);

	async function deliver(event: keyof HostEventMap, payload: unknown): Promise<unknown> {
		const handler = handlers.get(NATIVE_EVENTS[event][0] ?? "");
		if (!handler) return undefined;
		switch (event) {
			case "sessionStart":
				return handler(payload, {});
			case "toolResult": {
				const normalised = payload as ToolResultEvent;
				const reply = (await handler({
					toolName: normalised.toolName,
					isError: normalised.isError,
					input: normalised.input,
					content: [...normalised.texts.map((text) => ({ type: "text", text })), IMAGE_BLOCK],
				})) as { content?: Array<{ type?: string; text?: string }> } | undefined;
				if (!reply) return undefined;
				// omp replaces the whole content array, so the image must still be there after the text.
				expect(reply.content?.slice(1)).toEqual([IMAGE_BLOCK]);
				return { text: reply.content?.[0]?.text };
			}
			case "agentStart": {
				const normalised = payload as AgentStartEvent;
				return handler({ systemPrompt: normalised.systemPrompt }, { cwd: normalised.cwd });
			}
			case "sessionCompact":
			case "turnStart":
			case "shutdown":
				return handler({});
			case "toolCall": {
				const reply = await handler(payload);
				// omp blocks a requiresApproval reply natively; translate that native block back to the core-level requiresApproval-on-original outcome.
				if (reply && typeof reply === "object" && (reply as { block?: unknown }).block === true)
					return {
						input: (payload as { input: unknown }).input,
						requiresApproval: true,
						dangerous: true,
					};
				return reply;
			}
			default:
				return handler(payload);
		}
	}

	return {
		host,
		async emit<K extends keyof HostEventMap>(
			event: K,
			...args: Parameters<HostEventMap[K]>
		): Promise<Awaited<ReturnType<HostEventMap[K]>> | undefined> {
			return (await deliver(event, args[0])) as Awaited<ReturnType<HostEventMap[K]>> | undefined;
		},
		isRegistered: (event) => NATIVE_EVENTS[event].every((native) => handlers.has(native)),
		toolNames: () => [...tools.keys()],
		commandNames: () => [...commands.keys()],
		label: () => label,
		callTool(name, params, cwd) {
			const tool = tools.get(name);
			if (!tool) throw new Error(`no tool registered as ${name}`);
			return tool.execute("call-1", params, undefined, undefined, { cwd });
		},
		async runCommand(name, args, options: CommandOptions = {}) {
			const command = commands.get(name);
			if (!command) throw new Error(`no command registered as ${name}`);
			const notes: Notification[] = [];
			const ctx: Record<string, unknown> = {
				cwd: options.cwd,
				ui: {
					notify(message: string, level?: NotifyLevel) {
						notes.push({ message, level: level ?? "info" });
					},
				},
			};
			if (options.compact !== undefined) {
				ctx.compact = async (native: NativeCompactOptions) => {
					expect(native.mode).toBe("snapcompact");
					if (options.compact === "ok") native.onComplete?.(undefined);
					else native.onError?.(new Error("model offline"));
				};
			}
			await command(args, ctx);
			return notes;
		},
		savings: () => savings,
	};
}

runHostContract("FakeHost", (capabilities) => new FakeHost(capabilities));
runHostContract("omp binding", makeOmpHarness);

describe("omp binding", () => {
	function captureTools(zod: Record<string, unknown>) {
		const captured: Array<{ name: string; parameters: unknown }> = [];
		const pi = {
			setLabel() {},
			zod,
			registerTool(tool: { name: string; parameters: unknown }) {
				captured.push(tool);
			},
			registerCommand() {},
			on() {},
		};
		const host = createOmpHost(pi as unknown as PiLike);
		host.registerTool({
			name: "probe",
			label: "Probe",
			description: "probe",
			parameters: { a: "number", b: "string" },
			execute: async () => ({ content: [] }),
		});
		return captured;
	}

	test("claims every capability by default (FULL_CAPABILITIES incl. asking on a rewritten input), unless told otherwise (F-14)", () => {
		const pi = { setLabel() {}, zod: {}, registerTool() {}, registerCommand() {}, on() {} };
		expect(createOmpHost(pi as unknown as PiLike).capabilities).toEqual({ ...FULL_CAPABILITIES });
		expect(createOmpHost(pi as unknown as PiLike).capabilities.askOnToolInputRewrite).toBe(true);
		expect(
			createOmpHost(pi as unknown as PiLike, { providerRequestHook: false }).capabilities,
		).toEqual({ ...FULL_CAPABILITIES, providerRequestHook: false });
		expect(
			createOmpHost(pi as unknown as PiLike, { askOnToolInputRewrite: false }).capabilities,
		).toEqual({ ...FULL_CAPABILITIES, askOnToolInputRewrite: false });
	});

	test("builds tool schemas from the plain parameter description", () => {
		const withNumber = captureTools({
			object: (shape: Record<string, unknown>) => shape,
			string: () => "string",
			number: () => "number",
		});
		expect(withNumber[0]?.parameters).toEqual({ a: "number", b: "string" });
	});

	test("falls back to a string schema where the schema library has no number type", () => {
		const withoutNumber = captureTools({
			object: (shape: Record<string, unknown>) => shape,
			string: () => "string",
		});
		expect(withoutNumber[0]?.parameters).toEqual({ a: "string", b: "string" });
	});
});
