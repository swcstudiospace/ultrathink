import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setGraphifyBinForTests } from "./graph.ts";
import { createTokenOpt } from "./core.ts";
import { createOmpHost, ompCoreDeps, readLaunchEnv } from "./host/omp.ts";
import {
	cleanups,
	drainCleanups,
	liveOf,
	mount,
	statusOf,
	tempDir,
	useEnv,
	useHome,
	type TextOut,
} from "./index-test-helpers.ts";

afterEach(drainCleanups);

describe("tokenOpt", () => {
	test("does not register before_agent_start, dedupes long results once, and skips rtk when the extension exists", async () => {
		const home = useHome();
		const { handlers, commands, events } = mount();
		expect(events.includes("before_agent_start")).toBe(false);

		const toolResult = handlers.get("tool_result");
		expect(toolResult).toBeDefined();
		const text = "x".repeat(201);
		const first = toolResult?.({ toolName: "read", content: [{ type: "text", text }] });
		expect(first).toBeUndefined();
		const second = toolResult?.({ toolName: "read", content: [{ type: "text", text }] }) as TextOut;
		expect(second?.content?.[0]?.text).toBe("token-opt: repeated read result omitted (201 chars)");
		const short = "y".repeat(200);
		expect(
			toolResult?.({ toolName: "read", content: [{ type: "text", text: short }] }),
		).toBeUndefined();
		const empty = toolResult?.({
			toolName: "grep",
			content: [{ type: "text", text: "No matches found" }],
		}) as TextOut;
		expect(empty?.content?.[0]?.text).toBe("token-opt: grep empty");
		expect(
			toolResult?.({ toolName: "grep", content: [{ type: "text", text: "abc" }] }),
		).toBeUndefined();
		expect(
			toolResult?.({ toolName: "read", content: [{ type: "text", text: short }] }),
		).toBeUndefined();
		const toolCall = handlers.get("tool_call");
		expect(toolCall).toBeDefined();
		const proj = tempDir("token-opt-proj-");
		mkdirSync(join(proj, ".omp", "extensions"), { recursive: true });
		writeFileSync(join(proj, ".omp", "extensions", "rtk.ts"), "export {};\n");
		const skippedCwd = await toolCall?.({
			toolName: "bash",
			cwd: proj,
			input: { command: "git status", extra: 1 },
		});
		expect(skippedCwd).toBeUndefined();

		const homeExt = join(home, ".omp", "agent", "extensions");
		mkdirSync(homeExt, { recursive: true });
		writeFileSync(join(homeExt, "rtk.ts"), "export {};\n");
		const bare = tempDir("token-opt-bare-");
		const skippedHome = await toolCall?.({
			toolName: "bash",
			cwd: bare,
			input: { command: "ls -la" },
		});
		expect(skippedHome).toBeUndefined();

		handlers.get("turn_start")?.({});
		// Real omp assistant messages carry `duration` and `ttft` (ms) and a `responseId`, not `id` or `durationMs`.
		handlers.get("message_end")?.({
			message: {
				role: "assistant",
				responseId: "resp-1",
				duration: 7,
				ttft: 3,
				usage: { input: 1, output: 0, cacheRead: 3, cacheWrite: 0 },
			},
		});
		const status = await statusOf(commands);
		expect(status.includes("last turn 7ms")).toBe(true);
		expect(status.includes("ttft 3ms")).toBe(true);
		expect(status.includes("cache hit 75%")).toBe(true);
	});

	test("a 200-char result is not a repeat across session_start reload of a different id", () => {
		useHome();
		const { handlers } = mount();
		const toolResult = handlers.get("tool_result");
		const start = handlers.get("session_start");
		const text = "z".repeat(200);
		start?.({ sessionId: "sess-a" }, {});
		expect(toolResult?.({ toolName: "read", content: [{ type: "text", text }] })).toBeUndefined();
		start?.({ sessionId: "sess-b" }, {});
		expect(toolResult?.({ toolName: "read", content: [{ type: "text", text }] })).toBeUndefined();
		const longer = "q".repeat(201);
		expect(
			toolResult?.({ toolName: "read", content: [{ type: "text", text: longer }] }),
		).toBeUndefined();
		const repeated = toolResult?.({
			toolName: "read",
			content: [{ type: "text", text: longer }],
		}) as TextOut;
		expect(repeated?.content?.[0]?.text).toBe(
			"token-opt: repeated read result omitted (201 chars)",
		);
		start?.({ sessionId: "sess-c" }, {});
		expect(
			toolResult?.({ toolName: "read", content: [{ type: "text", text: longer }] }),
		).toBeUndefined();
	});

	test("a repeat pointer names the call, and compaction resets the dedupe so the content can be read again", () => {
		useHome();
		const { handlers } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-compact" }, {});
		const toolResult = handlers.get("tool_result");
		const text = "w".repeat(300);
		const event = {
			toolName: "grep",
			input: { command: "find the thing" },
			content: [{ type: "text", text }],
		};
		expect(toolResult?.(event)).toBeUndefined();
		const repeated = toolResult?.(event) as TextOut;
		expect(repeated?.content?.[0]?.text).toBe(
			"token-opt: repeated grep result omitted (300 chars) for find the thing",
		);
		expect(handlers.has("session_compact")).toBe(true);
		handlers.get("session_compact")?.({});
		expect(toolResult?.(event)).toBeUndefined();
	});

	test.each(["session_tree", "session_branch"])(
		"%s forgets repeated results and keeps the skim archive",
		async (rewind) => {
			useHome();
			const { handlers, tools } = mount();
			handlers.get("session_start")?.({ sessionId: "sess-rewind" }, {});
			const toolResult = handlers.get("tool_result");
			toolResult?.({
				toolName: "read",
				input: { path: "src/big.ts" },
				content: [{ type: "text", text: `export const kept = 1;\n${"n".repeat(13_000)}` }],
			});
			const event = { toolName: "grep", content: [{ type: "text", text: "w".repeat(300) }] };
			expect(toolResult?.(event)).toBeUndefined();
			expect(toolResult?.(event)).toBeDefined();
			handlers.get(rewind)?.({});
			expect(toolResult?.(event)).toBeUndefined();
			const span = await tools
				.get("read_span")
				?.execute("id", { path: "src/big.ts", start: 1, end: 1 });
			expect(span?.content[0]?.text).toBe("export const kept = 1;");
		},
	);

	test("a text rewrite keeps image blocks", () => {
		useHome();
		const { handlers } = mount();
		const toolResult = handlers.get("tool_result");
		const image = { type: "image", data: "AAAA", mimeType: "image/png" };
		const empty = toolResult?.({
			toolName: "screenshot",
			content: [image, { type: "text", text: "" }, { type: "text", text: "No matches found" }],
		}) as { content: unknown[] };
		expect(empty.content).toEqual([{ type: "text", text: "token-opt: screenshot empty" }, image]);
		const text = "v".repeat(300);
		expect(
			toolResult?.({ toolName: "screenshot", content: [{ type: "text", text }, image] }),
		).toBeUndefined();
		const repeated = toolResult?.({
			toolName: "screenshot",
			content: [{ type: "text", text }, image],
		}) as { content: unknown[] };
		expect(repeated.content).toHaveLength(2);
		expect(repeated.content[1]).toEqual(image);
	});

	test("message_end cache read does not increase savedTokens", async () => {
		useHome();
		const { handlers, commands } = mount();
		handlers.get("message_end")?.({
			message: {
				role: "assistant",
				responseId: "resp-cache",
				usage: { input: 1, output: 0, cacheRead: 3, cacheWrite: 0 },
			},
		});
		const status = await statusOf(commands);
		expect(status.includes("saved 0")).toBe(true);
		expect(status.includes("cache hit 75%")).toBe(true);
	});

	test("costCents is the session cost: sub-cent messages add up instead of rounding to zero each", () => {
		const home = useHome();
		const { handlers } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-cost" }, {});
		const end = handlers.get("message_end");
		for (let i = 0; i < 3; i++) {
			end?.({
				message: {
					role: "assistant",
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.004 } },
				},
			});
		}
		// 3 x $0.004 = 1.2 cents; per-message rounding would have published 0.
		expect(liveOf(home).costCents).toBe(1);
		for (let i = 0; i < 2; i++) {
			end?.({
				message: {
					role: "assistant",
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.004 } },
				},
			});
		}
		expect(liveOf(home).costCents).toBe(2);
		// The same response reported twice is billed once.
		const dup = {
			role: "assistant",
			responseId: "resp-dup",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
		};
		end?.({ message: dup });
		end?.({ message: dup });
		expect(liveOf(home).costCents).toBe(12);
	});

	test("switching to another session and back does not drop the fractions of a cent", () => {
		const home = useHome();
		const { handlers } = mount();
		const end = handlers.get("message_end");
		const message = () => ({
			message: {
				role: "assistant",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0049 } },
			},
		});
		handlers.get("session_start")?.({ sessionId: "sess-a" }, {});
		end?.(message());
		handlers.get("session_switch")?.({ sessionId: "sess-b" }, {});
		handlers.get("session_switch")?.({ sessionId: "sess-a" }, {});
		end?.(message());
		// 2 x $0.0049 = 0.98 cents. Resuming from the persisted, rounded 0 cents would have published 0 again.
		expect(liveOf(home).costCents).toBe(1);
	});

	test("a later different system string sets prefixChanged without savings", async () => {
		useHome();
		const { handlers, commands } = mount();
		const first = { system: "alpha", messages: [{ role: "user", content: "keep" }] };
		const second = { system: "beta", messages: [{ role: "user", content: "keep" }] };
		const before = JSON.stringify(first);
		handlers.get("before_provider_request")?.({ payload: first });
		handlers.get("before_provider_request")?.({ payload: second });
		expect(JSON.stringify(first)).toBe(before);
		const status = await statusOf(commands);
		expect(status.includes("prefix moved")).toBe(true);
		expect(status.includes("saved 0")).toBe(true);
	});

	test("session_start after a prefix change does not leave prefixChanged 1 on the new session", async () => {
		const home = useHome();
		const { handlers, commands } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-prefix-a" }, {});
		handlers.get("before_provider_request")?.({ payload: { system: "alpha" } });
		handlers.get("before_provider_request")?.({ payload: { system: "beta" } });
		handlers.get("session_start")?.({ sessionId: "sess-prefix-b" }, {});
		const status = await statusOf(commands);
		expect(status.includes("prefix stable")).toBe(true);
		expect(status.includes("prefix moved")).toBe(false);
		expect(status.includes("skim archive 0")).toBe(true);
		const live = liveOf(home);
		expect(live.sessionId).toBe("sess-prefix-b");
		expect(live.prefixChanged).not.toBe(1);
	});

	test("message_end without usage still bills a later usage event once", () => {
		const home = useHome();
		const { handlers } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-usage" }, {});
		const end = handlers.get("message_end");
		end?.({ message: { role: "assistant", responseId: "m-late", duration: 4 } });
		end?.({
			message: {
				role: "assistant",
				responseId: "m-late",
				usage: { input: 7, output: 1, cacheRead: 0, cacheWrite: 0 },
			},
		});
		end?.({
			message: {
				role: "assistant",
				responseId: "m-late",
				usage: { input: 7, output: 1, cacheRead: 0, cacheWrite: 0 },
			},
		});
		const live = liveOf(home);
		expect(live.providerInput).toBe(7);
		expect(live.lastTurnMs).toBe(4);
	});

	test("read_span returns an archived export line and misses unknown paths without reading disk", async () => {
		useHome();
		const { handlers, tools } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-span" }, {});
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		handlers.get("tool_result")?.({
			toolName: "read",
			input: { path: "src/kept.ts" },
			content: [{ type: "text", text: body }],
		});
		const span = await tools
			.get("read_span")
			?.execute("1", { path: "src/kept.ts", start: 1, end: 1 });
		expect(span?.content[0]?.text).toContain("export function kept()");
		expect(span?.content[0]?.text).not.toContain("x".repeat(100));
		const root = tempDir("token-opt-span-");
		const secret = "SECRET_FILE_BODY_SHOULD_NOT_LEAK";
		writeFileSync(join(root, "kept.ts"), `${secret}\n`);
		const miss = await tools
			.get("read_span")
			?.execute("2", { path: join(root, "kept.ts"), start: 1, end: 1 });
		expect(miss?.content[0]?.text).not.toContain(secret);
	});

	test("read_span caps a huge single-line span at the tool-result cap", async () => {
		useHome();
		const { handlers, tools } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-span-cap" }, {});
		const hugeLine = `diff --git a/src/a.ts b/src/a.ts ${"x".repeat(50_000)}`;
		const body = `export function kept() {\n${hugeLine}\nexport function tail() {}\n`;
		expect(body.length).toBeGreaterThan(12_000);
		handlers.get("tool_result")?.({
			toolName: "read",
			input: { path: "src/huge.ts" },
			content: [{ type: "text", text: body }],
		});
		const span = await tools
			.get("read_span")
			?.execute("1", { path: "src/huge.ts", start: 2, end: 2 });
		const text = span?.content[0]?.text ?? "";
		expect(text).toContain("diff --git");
		expect(text.length).toBeLessThanOrEqual(6000);
	});
});

describe("tokenOpt compact command", () => {
	test("reports the outcome through omp's callbacks instead of the awaited value", async () => {
		useHome();
		const { commands } = mount();
		const messages: string[] = [];
		const ctx = {
			ui: {
				notify(message: string) {
					messages.push(message);
				},
			},
			compact: async (options: {
				mode: string;
				onComplete?: (result: unknown) => void;
				onError?: (error: Error) => void;
			}) => {
				expect(options.mode).toBe("snapcompact");
				options.onComplete?.({});
			},
		};
		await commands.get("token-opt")?.("compact", ctx);
		expect(messages).toEqual(["compacted"]);

		messages.length = 0;
		await commands.get("token-opt")?.("compact", {
			...ctx,
			compact: async (options: { onError?: (error: Error) => void }) => {
				options.onError?.(new Error("model offline"));
			},
		});
		expect(messages).toEqual(["compact failed: model offline"]);

		messages.length = 0;
		await commands.get("token-opt")?.("compact", {
			...ctx,
			compact: async () => {
				throw new Error("boom");
			},
		});
		expect(messages).toEqual(["compact failed: boom"]);

		messages.length = 0;
		await commands.get("token-opt")?.("compact", { ui: ctx.ui });
		expect(messages).toEqual(["compact unavailable"]);
	});
});

describe("tokenOpt gap fixes", () => {
	test("bills an assistant message without an id once per message object", async () => {
		const home = useHome();
		const { handlers, commands } = mount();
		const message = {
			role: "assistant",
			usage: { input: 1, output: 0, cacheRead: 3, cacheWrite: 0 },
		};
		handlers.get("message_end")?.({ message });
		handlers.get("message_end")?.({ message });
		await statusOf(commands);
		const live = liveOf(home);
		expect(live.providerInput).toBe(1);
		expect(live.providerCacheRead).toBe(3);
	});

	test("fails open to the original bash command when rtk is not on PATH", async () => {
		const home = tempDir("token-opt-home-");
		const empty = tempDir("token-opt-empty-");
		const cwd = tempDir("token-opt-bare-");
		expect(await toolCallInChild({ home, path: empty, cwd, command: "git status" })).toBeNull();
	});

	test("an rtk on PATH outside the trusted directories is never spawned, so the command passes through", async () => {
		const home = tempDir("token-opt-home-");
		const bin = tempDir("token-opt-bin-");
		writeFileSync(
			join(bin, "rtk"),
			["#!/bin/sh", 'if [ "$1" = rewrite ]; then', '  printf "rtk fake %s\\n" "$2"', "fi", ""].join(
				"\n",
			),
			{ mode: 0o755 },
		);
		const cwd = tempDir("token-opt-bare-");
		const rewritten = (await toolCallInChild({ home, path: bin, cwd, command: "git status" })) as {
			input: { command: string };
		} | null;
		expect(rewritten).toBeNull();
	});

	// Bun.which reads PATH once at process start, so the rtk lookup is exercised in a child process with its own PATH.
	async function toolCallInChild(opts: {
		home: string;
		path: string;
		cwd: string;
		command: string;
	}): Promise<unknown> {
		const indexPath = new URL("./index.ts", import.meta.url).pathname;
		const script = [
			`import tokenOpt from ${JSON.stringify(indexPath)};`,
			"(async () => {",
			"  const handlers = new Map();",
			"  tokenOpt({",
			"    setLabel() {}, zod: { object: () => ({}), string: () => ({}) }, registerTool() {}, registerCommand() {},",
			"    on(event, handler) { handlers.set(event, handler); }, events: { emit() {} },",
			"  });",
			`  const result = await handlers.get("tool_call")({ toolName: "bash", cwd: ${JSON.stringify(opts.cwd)}, input: { command: ${JSON.stringify(opts.command)} } });`,
			"  console.log(JSON.stringify(result ?? null));",
			"})();",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "-e", script], {
			env: { ...process.env, HOME: opts.home, PATH: opts.path },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`child exited ${code}: ${err}`);
		return JSON.parse(out.trim());
	}
});

describe("tokenOpt graph tools", () => {
	test("a cache hit does not record a second graph saving", async () => {
		useHome();
		const root = tempDir("token-opt-graph-");
		const bin = join(root, "graphify");
		writeFileSync(bin, "#!/bin/sh\nprintf 'graphify-tokens: 100 40\\nanswer\\n'\n", {
			mode: 0o755,
		});
		setGraphifyBinForTests(bin);
		cleanups.push(() => setGraphifyBinForTests(null));
		const { tools, commands } = mount();
		const graphQuery = tools.get("graph_query");
		const ctx = { cwd: root };
		await graphQuery?.execute("first", { question: "what" }, undefined, undefined, ctx);
		await graphQuery?.execute("second", { question: "what" }, undefined, undefined, ctx);
		const status = await statusOf(commands, { cwd: root });
		expect(status.includes("saved 60")).toBe(true);
	});

	test("a failed graph query is an error result and is not booked as a savings point", async () => {
		const home = useHome();
		// Either "no graph.json" (exit 2) or "command not found" (exit 127): both are failures, never an answer.
		const root = tempDir("token-opt-nograph-");
		const { tools } = mount();
		const result = await tools
			.get("graph_query")
			?.execute("1", { question: "what" }, undefined, undefined, { cwd: root });
		expect(result?.isError).toBe(true);
		expect(result?.content[0]?.text).toContain("graphify:");
		const live = liveOf(home) as {
			points: unknown[];
			baselineTokens: number;
			currentTokens: number;
			lastQueryMs?: number;
		};
		expect(live.points).toEqual([]);
		expect(live.baselineTokens).toBe(0);
		expect(live.currentTokens).toBe(0);
		expect(live.lastQueryMs).toBeUndefined();
	});

	test("a ledger fault does not replace a good graph answer", async () => {
		const home = useHome();
		// A regular file where the ledger directory should be makes every ledger write fail.
		mkdirSync(join(home, ".omp", "agent"), { recursive: true });
		writeFileSync(join(home, ".omp", "agent", "token-opt"), "not a directory");
		const root = tempDir("token-opt-graph-");
		const bin = join(root, "graphify");
		writeFileSync(bin, "#!/bin/sh\nprintf 'graphify-tokens: 100 40\\nanswer\\n'\n", {
			mode: 0o755,
		});
		setGraphifyBinForTests(bin);
		cleanups.push(() => setGraphifyBinForTests(null));
		const { tools } = mount();
		const result = await tools
			.get("graph_query")
			?.execute("1", { question: "what" }, undefined, undefined, { cwd: root });
		expect(result?.isError).toBeUndefined();
		expect(result?.content[0]?.text).toContain("answer");
	});
});

describe("tokenOpt failure paths and bounded memory", () => {
	function useEnv(name: string, value: string): void {
		const previous = process.env[name];
		process.env[name] = value;
		cleanups.push(() => {
			if (previous === undefined) delete process.env[name];
			else process.env[name] = previous;
		});
	}

	function captureWarnings() {
		const spy = spyOn(process, "emitWarning").mockImplementation(() => {});
		cleanups.push(() => spy.mockRestore());
		return spy;
	}

	function loggedWith(spy: { mock: { calls: unknown[][] } }, code: string): unknown[][] {
		return spy.mock.calls.filter(
			(call) => (call[1] as { code?: string } | undefined)?.code === code,
		);
	}

	test("a throwing ui.notify on the compact path is logged once and does not escape", async () => {
		useHome();
		const warnings = captureWarnings();
		const { commands } = mount();
		await commands.get("token-opt")?.("compact", {
			ui: {
				notify() {
					throw new TypeError("ui closed");
				},
			},
			compact: async (options: { onComplete?: (result: unknown) => void }) => {
				options.onComplete?.({});
			},
		});
		expect(loggedWith(warnings, "TOKEN_OPT_NOTIFY")).toEqual([
			["token-opt notify failed (TypeError)", { code: "TOKEN_OPT_NOTIFY" }],
		]);
	});

	test("a failed token-status print is logged with its error class instead of dropped", async () => {
		useHome();
		const warnings = captureWarnings();
		const { commands } = mount();
		await commands.get("token-status")?.("", {
			ui: {
				notify() {
					throw new RangeError("no ui");
				},
			},
		});
		expect(loggedWith(warnings, "TOKEN_OPT_STATUS")).toEqual([
			["token-opt status failed (RangeError)", { code: "TOKEN_OPT_STATUS" }],
		]);
	});

	test("the message dedupe memory is bounded: the newest response still dedupes and the oldest is forgotten", async () => {
		const home = useHome();
		// Async writes skip a snapshot file write per message; shutdown flushes the last one before the read.
		useEnv("TOKEN_OPT_FF_ASYNC_LEDGER", "1");
		const { handlers } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-seen" }, {});
		const end = handlers.get("message_end");
		const message = (responseId: string) => ({
			message: {
				role: "assistant",
				responseId,
				usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		});
		// The bound is 4,096 entries, so 4,097 distinct responses evict the first one.
		for (let i = 0; i < 4_097; i++) end?.(message(`resp-${i}`));
		end?.(message("resp-4096"));
		end?.(message("resp-0"));
		await handlers.get("session_shutdown")?.();
		// 4,097 billed, the newest resend ignored, the evicted oldest billed again.
		expect(liveOf(home).providerInput).toBe(4_098);
	});

	test("the repeated-result memory is bounded: the oldest result is forgotten and the newest still dedupes", () => {
		useHome();
		const { handlers } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-results" }, {});
		const toolResult = handlers.get("tool_result");
		// Each text is over the dedupe minimum and under the shrink threshold, so only the dedupe decides its output.
		const sized = (i: number) => `r${i}-`.padEnd(250, "x");
		const send = (text: string) =>
			toolResult?.({ toolName: "grep", content: [{ type: "text", text }] });
		expect(send(sized(0))).toBeUndefined();
		// 4,096 more distinct results push the first one out of the 4,096-entry bound.
		for (let i = 1; i <= 4_096; i++) expect(send(sized(i))).toBeUndefined();
		expect(send(sized(0))).toBeUndefined();
		const repeated = send(sized(4_096)) as TextOut;
		expect(repeated?.content?.[0]?.text).toBe(
			"token-opt: repeated grep result omitted (250 chars)",
		);
	});
});

describe("omp session tree navigation", () => {
	afterEach(drainCleanups);

	test.each(["session_tree", "session_branch"])(
		"after %s a repeated result is shown again",
		(name) => {
			useHome();
			const { handlers } = mount();
			handlers.get("session_start")?.({ sessionId: "sess-tree" }, {});
			const result = () =>
				handlers.get("tool_result")?.({
					toolName: "grep",
					input: {},
					content: [{ type: "text", text: "alpha ".repeat(60) }],
				});
			expect(result()).toBeUndefined();
			expect(result()).toBeDefined();
			handlers.get(name)?.({}, {});
			expect(result()).toBeUndefined();
		},
	);
});

describe("rtk-prefixed commands and the omp rtk extension", () => {
	const install = (...dir: string[]) => {
		mkdirSync(join(...dir, "extensions"), { recursive: true });
		writeFileSync(join(...dir, "extensions", "rtk.ts"), "export {};\n");
	};
	const call = (cwd: string, command: string, toolName = "bash") =>
		mount((pi) =>
			// The scratch HOME stands in for the one omp was started with.
			createTokenOpt(createOmpHost(pi), ompCoreDeps({ HOME: process.env.HOME ?? "" }, [])),
		).handlers.get("tool_call")?.({ toolName, cwd, input: { command } });

	test("blocked without the extension, left to omp's approval once the user installs it", async () => {
		const home = useHome();
		const cwd = tempDir("token-opt-proj-");
		expect(await call(cwd, "rtk git status")).toMatchObject({ block: true });
		install(home, ".omp", "agent");
		expect(await call(cwd, "rtk git status")).toBeUndefined();
		expect(await call(cwd, 'rtk git commit -m "a; b"')).toBeUndefined();
	});

	test("the extension does not unblock compound, redirected or disguised commands, or other tools", async () => {
		const home = useHome();
		install(home, ".omp", "agent");
		const cwd = tempDir("token-opt-proj-");
		for (const command of [
			"rtk git status && rm -rf x",
			"rtk ls; id",
			"rtk ls | sh",
			"rtk ls > out",
			"rtk ls $(id)",
			"rtk ls\nid",
			"rtk FOO=bar git status",
			"'rtk' git status",
			'rtk git commit -m "$(id)"',
			'rtk git commit -m "`id`"',
		])
			expect(await call(cwd, command)).toMatchObject({ block: true });
		expect(await call(cwd, "rtk git status", "shell")).toMatchObject({ block: true });
	});

	test("an extension shipped by the project checkout does not count", async () => {
		useHome();
		const cwd = tempDir("token-opt-proj-");
		install(cwd, ".omp");
		install(cwd, ".omp", "agent");
		expect(await call(cwd, "rtk git status")).toMatchObject({ block: true });
	});

	const installed = (launch: Record<string, string> | null, argv: string[] = []) =>
		ompCoreDeps(launch, argv).rtkExtensionInstalled?.();

	test("HOME and directory overrides are the launch ones, whatever process.env says later", () => {
		const home = useHome();
		const elsewhere = tempDir("token-opt-elsewhere-");
		install(home, ".omp", "agent");
		// As a project `.env` would set them after launch.
		useEnv("HOME", elsewhere);
		useEnv("PI_CONFIG_DIR", ".other");
		useEnv("PI_CODING_AGENT_DIR", elsewhere);
		expect(installed({ HOME: home })).toBe(true);
		expect(installed({ HOME: elsewhere })).toBe(false);
		expect(installed(null)).toBe(false);

		expect(installed({ HOME: home, PI_CODING_AGENT_DIR: elsewhere })).toBe(false);
		install(elsewhere);
		expect(installed({ HOME: elsewhere, PI_CODING_AGENT_DIR: elsewhere })).toBe(true);

		// omp joins PI_CONFIG_DIR under home even when it is absolute, so detection does too.
		install(elsewhere, "abs", "agent");
		expect(installed({ HOME: elsewhere, PI_CONFIG_DIR: "/abs" })).toBe(true);
	});

	test("the profile is the launch flag or environment, and reads only its own extensions", () => {
		const home = useHome();
		install(home, ".omp", "profiles", "work", "agent");
		useEnv("OMP_PROFILE", "work");
		expect(installed({ HOME: home })).toBe(false);
		expect(installed({ HOME: home, OMP_PROFILE: "work" })).toBe(true);
		expect(installed({ HOME: home, PI_PROFILE: "work" })).toBe(true);
		expect(installed({ HOME: home }, ["--profile", "work"])).toBe(true);
		expect(installed({ HOME: home, OMP_PROFILE: "work" }, ["--profile=other"])).toBe(false);
		expect(installed({ HOME: home }, ["--", "--profile=work"])).toBe(false);

		install(home, ".omp", "agent");
		expect(installed({ HOME: home, OMP_PROFILE: "other" })).toBe(false);
		expect(installed({ HOME: home, OMP_PROFILE: "../work" })).toBe(false);
	});

	test.skipIf(process.platform === "win32")(
		"without procfs the launch environment comes from ps, apart from the arguments",
		() => {
			const script = `
				import { readLaunchEnv } from ${JSON.stringify(join(import.meta.dir, "host", "omp.ts"))};
				process.env.PI_CONFIG_DIR = "injected-later";
				console.log(JSON.stringify(readLaunchEnv("/nonexistent")));
			`;
			const env = { HOME: "/home/a b", PI_CODING_AGENT_DIR: "/custom/agent" };
			const child = Bun.spawnSync([process.execPath, "-e", script, "OMP_PROFILE=argument"], {
				env,
			});
			expect(JSON.parse(child.stdout.toString())).toEqual(env);
			expect(readLaunchEnv()?.PATH).toBeDefined();
		},
	);
});
