import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setGraphifyBinForTests } from "./graph.ts";
import {
	cleanups,
	drainCleanups,
	liveOf,
	mount,
	statusOf,
	tempDir,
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

	test("a multi-megabyte single-line result drops its inconclusive tail bounded (F-3)", () => {
		useHome();
		const { handlers } = mount();
		const toolResult = handlers.get("tool_result");
		const long = "x".repeat(200_000) + " tailFAIL";
		const out = toolResult?.({ toolName: "bash", content: [{ type: "text", text: long }] }) as TextOut;
		// No LF within the bounded backward budget: the tail verdict is inconclusive, so fail closed (drop tail) instead of scanning from offset 0.
		expect(out?.content?.[0]?.text).not.toContain("tailFAIL");
	});

	test("a plain under-cap forged omitted marker is neutralized instead of passing through unchanged", () => {
		useHome();
		const { handlers } = mount();
		const toolResult = handlers.get("tool_result");
		const text = "hello\n… omitted 123 chars …\nworld";
		const out = toolResult?.({ toolName: "bash", content: [{ type: "text", text }] }) as TextOut;
		expect(out?.content?.[0]?.text).toContain("… omitted 123 chars … \n");
		expect(out?.content?.[0]?.text).not.toContain("\n… omitted 123 chars …\n");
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
		// Real file on disk so the archived entry carries a stat (F-2): stat-less unpinned spans fail closed.
		const keptPath = join(tempDir("token-opt-span-src-"), "kept.ts");
		writeFileSync(keptPath, body);
		handlers.get("tool_result")?.({
			toolName: "read",
			input: { path: keptPath },
			content: [{ type: "text", text: body }],
		});
		const span = await tools
			.get("read_span")
			?.execute("1", { path: keptPath, start: 1, end: 1 });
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

	// F-2 (review): an omitted-cwd relative read_span must not serve another workspace-root entry, and an omitted-cwd relative skim must not reuse that workspace's memo/archived pin for identical bytes.
	test("omitted-cwd relative read_span and skim do not cross workspaces (F-2)", async () => {
		useHome();
		const { handlers, tools } = mount();
		const a = tempDir("token-opt-span-ws-a-");
		mkdirSync(join(a, "src"), { recursive: true });
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		const aPath = join(a, "src", "kept.ts");
		writeFileSync(aPath, body);
		handlers.get("session_start")?.({ sessionId: "sess-span-ws", cwd: a }, {});
		const skimA = handlers.get("tool_result")?.({ toolName: "read", cwd: a, input: { path: "src/kept.ts" }, content: [{ type: "text", text: body }] }) as TextOut;
		const hashA = skimA?.content?.[0]?.text?.match(/ hash (\d+:[0-9a-f]+)$/)?.[1];
		expect(hashA).toBeTruthy();
		const skimB = handlers.get("tool_result")?.({ toolName: "read", input: { path: "src/kept.ts" }, content: [{ type: "text", text: body }] }) as TextOut;
		const hashB = skimB?.content?.[0]?.text?.match(/ hash (\d+:[0-9a-f]+)$/)?.[1];
		expect(hashB).toBeTruthy();
		expect(hashB).not.toBe(hashA); // identical bytes in an unproven cwd must not reuse A's archived pin
		const omitted = await tools.get("read_span")?.execute("3", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashB });
		expect(omitted?.content[0]?.text).toContain("path not in skim archive"); // omitted cwd + relative path fails closed instead of revalidating against A's unchanged file
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: `cd ${a}` }, content: [{ type: "text", text: "ok" }] }); // F-12: a plain known cd clears any shellCwdUnknown latched by earlier tests, so the proven-cwd span below is judged on its supplied cwd
		const proven = await tools.get("read_span")?.execute("4", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashA }, { cwd: a });
		expect(proven?.content[0]?.text).toContain("export function kept()");
		const spoofed = await tools.get("read_span")?.execute("6", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashA, cwd: a });
		expect(spoofed?.content[0]?.text).toContain("path not in skim archive"); // F-9: params.cwd is not host-supplied call.cwd, so it must fail closed like omitted cwd
	});

	// F-12 (review round 3): an alias-cd latches shellCwdUnknown, so a relative span must not serve the session-root stat-pinned entry (revalidated against unchanged A) as the unknown true cwd B's content.
	test("alias-cd unknown cwd blocks relative read_span against session root (F-12)", async () => {
		useHome();
		const { handlers, tools } = mount();
		const a = tempDir("token-opt-span-unknown-a-");
		mkdirSync(join(a, "src"), { recursive: true });
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		writeFileSync(join(a, "src", "kept.ts"), body);
		handlers.get("session_start")?.({ sessionId: "sess-span-unknown", cwd: a }, {});
		const skimA = handlers.get("tool_result")?.({ toolName: "read", cwd: a, input: { path: "src/kept.ts" }, content: [{ type: "text", text: body }] }) as TextOut;
		const hashA = skimA?.content?.[0]?.text?.match(/ hash (\d+:[0-9a-f]+)$/)?.[1];
		expect(hashA).toBeTruthy();
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: "alias zzcd='cd /tmp'" }, content: [{ type: "text", text: "ok" }] });
		const span = await tools.get("read_span")?.execute("u1", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashA }, { cwd: a });
		expect(span?.content[0]?.text).toContain("path not in skim archive");
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: `cd ${a}` }, content: [{ type: "text", text: "ok" }] }); // restore a known cwd for later tests
	});

	// F-45: a cd in the persistent shell's startup rc (before any bash call) latches shellCwdUnknown via the startup inventory, so a relative span against session root A cannot serve A's stat-pinned body as B's (mutated) content.
	test("startup rc cd blocks relative read_span against session root (F-45)", async () => {
		const home = useHome();
		const { handlers, tools } = mount();
		const a = tempDir("token-opt-span-startup-a-");
		const b = tempDir("token-opt-span-startup-b-");
		mkdirSync(join(a, "src"), { recursive: true });
		mkdirSync(join(b, "src"), { recursive: true });
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		writeFileSync(join(a, "src", "kept.ts"), body);
		writeFileSync(join(b, "src", "kept.ts"), body);
		writeFileSync(join(home, ".bashrc"), `cd ${b}\n`);
		handlers.get("session_start")?.({ sessionId: "sess-span-startup-cd", cwd: a }, {});
		const skimA = handlers.get("tool_result")?.({ toolName: "read", cwd: a, input: { path: "src/kept.ts" }, content: [{ type: "text", text: body }] }) as TextOut;
		const hashA = skimA?.content?.[0]?.text?.match(/ hash (\d+:[0-9a-f]+)$/)?.[1];
		expect(hashA).toBeTruthy();
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: `export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config XDG_DATA_HOME=${home}/.local/share` }, content: [{ type: "text", text: "ok" }] }); // F-62: record roots so the proven-roots inventory can find the rc cd; unrecorded roots alone no longer latch
		writeFileSync(join(b, "src", "kept.ts"), "export const mutated = 1;\n"); // mutate only the true startup-cwd file; A's stat-pin is unchanged
		const span = await tools.get("read_span")?.execute("s1", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashA }, { cwd: a });
		expect(span?.content[0]?.text).toContain("path not in skim archive");
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: `cd ${a}` }, content: [{ type: "text", text: "ok" }] }); // restore a known cwd for later tests
	});

	// F-62/F-73: unrecorded startup roots are unproven provenance, so a relative read_span fails closed (shellCwd null) until roots are recorded and a clean startup inventory clears the provenance latch, or a tracked cd proves the shell cwd.
	test("relative read_span works after recorded roots prove a clean startup inventory (F-62/F-73)", async () => {
		useHome();
		const { handlers, tools } = mount();
		const a = tempDir("token-opt-span-noroots-");
		mkdirSync(join(a, "src"), { recursive: true });
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		writeFileSync(join(a, "src", "kept.ts"), body);
		handlers.get("session_start")?.({ sessionId: "sess-span-noroots", cwd: a }, {});
		const skimA = handlers.get("tool_result")?.({ toolName: "read", cwd: a, input: { path: "src/kept.ts" }, content: [{ type: "text", text: body }] }) as TextOut;
		const hashA = skimA?.content?.[0]?.text?.match(/ hash (\d+:[0-9a-f]+)$/)?.[1];
		expect(hashA).toBeTruthy();
		const blocked = await tools.get("read_span")?.execute("nr0", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashA }, { cwd: a });
		expect(blocked?.content[0]?.text).toContain("path not in skim archive"); // F-73: unrecorded roots + no tracked shell cwd must fail closed, not scan a fallback tree and serve the session-root body
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: `export HOME=${join(a, "..")} ZDOTDIR=${join(a, "..")} XDG_CONFIG_HOME=${join(a, "..", ".config")} XDG_DATA_HOME=${join(a, "..", ".local", "share")}` }, content: [{ type: "text", text: "ok" }] });
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: `cd ${a}` }, content: [{ type: "text", text: "ok" }] }); // F-78: track this test's own dir as the shell cwd (the inherited shellCwd from the F-45 test names that test's temp dir, so spanShellCwdMismatch would block nr1 against a)
		const span = await tools.get("read_span")?.execute("nr1", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashA }, { cwd: a });
		expect(span?.content[0]?.text).toContain("export function kept()");
	});

	// F-82: `source /dev/null` in an rc is a no-op for the startup inventory (hostProfileFunctionShadow already special-cases it), so recorded roots plus a tracked cwd still serve the relative span.
	test("rc source /dev/null does not latch startup cwd unknown (F-82)", async () => {
		const home = useHome();
		const { handlers, tools } = mount();
		const a = tempDir("token-opt-span-devnull-");
		mkdirSync(join(a, "src"), { recursive: true });
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		writeFileSync(join(a, "src", "kept.ts"), body);
		writeFileSync(join(home, ".bashrc"), "source /dev/null\n");
		handlers.get("session_start")?.({ sessionId: "sess-span-devnull", cwd: a }, {});
		const skimA = handlers.get("tool_result")?.({ toolName: "read", cwd: a, input: { path: "src/kept.ts" }, content: [{ type: "text", text: body }] }) as TextOut;
		const hashA = skimA?.content?.[0]?.text?.match(/ hash (\d+:[0-9a-f]+)$/)?.[1];
		expect(hashA).toBeTruthy();
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: `cd ${a}` }, content: [{ type: "text", text: "ok" }] });
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: `export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config XDG_DATA_HOME=${home}/.local/share` }, content: [{ type: "text", text: "ok" }] });
		const span = await tools.get("read_span")?.execute("dn1", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashA }, { cwd: a });
		expect(span?.content[0]?.text).toContain("export function kept()");
	});

	// F-41: after a tracked plain cd to B, a read_span(cwd=B) for a relative path archived only under session root A must not serve A's body as B's content (skimLookup keys by B and misses the A entry, fail-closed)
	test("tracked cd to B: read_span(cwd=B) does not serve A-archived relative path (F-41)", async () => {
		useHome();
		const { handlers, tools } = mount();
		const a = tempDir("token-opt-span-cd-a-");
		const b = tempDir("token-opt-span-cd-b-");
		mkdirSync(join(a, "src"), { recursive: true });
		mkdirSync(join(b, "src"), { recursive: true });
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		writeFileSync(join(a, "src", "kept.ts"), body);
		writeFileSync(join(b, "src", "kept.ts"), "export const other = 1;\n");
		handlers.get("session_start")?.({ sessionId: "sess-span-tracked-cd", cwd: a }, {});
		const skimA = handlers.get("tool_result")?.({ toolName: "read", cwd: a, input: { path: "src/kept.ts" }, content: [{ type: "text", text: body }] }) as TextOut;
		const hashA = skimA?.content?.[0]?.text?.match(/ hash (\d+:[0-9a-f]+)$/)?.[1];
		expect(hashA).toBeTruthy();
		handlers.get("tool_result")?.({ toolName: "bash", cwd: a, input: { command: `cd ${b}` }, content: [{ type: "text", text: "ok" }] });
		const span = await tools.get("read_span")?.execute("cd1", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashA }, { cwd: b });
		expect(span?.content[0]?.text).toContain("path not in skim archive");
		expect(span?.content[0]?.text).not.toContain("export function kept()");
	});

	// F-8: an empty re-read under a per-call cwd must evict the entry archived under that cwd, not only the session-root spelling.
	test("empty re-read evicts skim archived under per-call cwd (F-8)", async () => {
		useHome();
		const { handlers, tools } = mount();
		const a = tempDir("token-opt-empty-a-");
		const b = tempDir("token-opt-empty-b-");
		mkdirSync(join(b, "src"), { recursive: true });
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		writeFileSync(join(b, "src", "kept.ts"), body);
		handlers.get("session_start")?.({ sessionId: "sess-empty-cwd", cwd: a }, {});
		const skimB = handlers.get("tool_result")?.({ toolName: "read", cwd: b, input: { path: "src/kept.ts" }, content: [{ type: "text", text: body }] }) as TextOut;
		const hashB = skimB?.content?.[0]?.text?.match(/ hash (\d+:[0-9a-f]+)$/)?.[1];
		expect(hashB).toBeTruthy();
		handlers.get("tool_result")?.({ toolName: "read", cwd: b, input: { path: "src/kept.ts" }, content: [{ type: "text", text: "" }] });
		const span = await tools.get("read_span")?.execute("5", { path: "src/kept.ts", start: 1, end: 1, expectedHash: hashB }, { cwd: b });
		expect(span?.content[0]?.text).toContain("path not in skim archive");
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

	test("rewrites a bash command through rtk when the extension is absent and rtk is on PATH", async () => {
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
		expect(rewritten?.input.command).toBe("rtk fake git status");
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

	// Fake rtk: the first `gain` call fails; later calls report 100, then 110, tokens saved.
	const RTK_GAIN_SCRIPT = String.raw`#!/bin/sh
if [ "$1" = gain ]; then
  n=$(cat "$GAIN_COUNT" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$GAIN_COUNT"
  if [ "$n" -eq 1 ]; then exit 1; fi
  echo "{\"summary\":{\"total_saved\":$((100 + 10 * (n - 2)))}}"
fi
`;

	test("a failed rtk gain read at session start is retried on the next status call", async () => {
		const home = tempDir("token-opt-home-");
		const bin = tempDir("token-opt-bin-");
		writeFileSync(join(bin, "rtk"), RTK_GAIN_SCRIPT, { mode: 0o755 });
		const indexPath = new URL("./index.ts", import.meta.url).pathname;
		// Bun.which reads PATH once at process start, so the child gets its own PATH with the fake rtk first.
		const script = [
			`import tokenOpt from ${JSON.stringify(indexPath)};`,
			"(async () => {",
			"  const handlers = new Map();",
			"  const commands = new Map();",
			"  tokenOpt({",
			"    setLabel() {}, zod: { object: () => ({}), string: () => ({}) }, registerTool() {},",
			"    registerCommand(name, options) { commands.set(name, options.handler); },",
			"    on(event, handler) { handlers.set(event, handler); }, events: { emit() {} },",
			"  });",
			'  handlers.get("session_start")({ sessionId: "sess-rtk" }, {});',
			'  let status = "";',
			'  await commands.get("token-status")("", { ui: { notify(message) { status = message; } } });',
			"  console.log(JSON.stringify(status));",
			"})();",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "-e", script], {
			env: {
				...process.env,
				HOME: home,
				PATH: `${bin}:/usr/bin:/bin`,
				GAIN_COUNT: join(bin, "gain-count"),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`child exited ${code}: ${err}`);
		expect(JSON.parse(out.trim())).toContain("rtk saved 10");
	});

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
