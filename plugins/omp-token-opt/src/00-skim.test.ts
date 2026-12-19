import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { FLAG_ENV } from "./flags.ts";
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

// This file sorts first among this directory's test files (00- prefix), so it runs within the
// preload-covered window where src/test.setup.ts setDefaultTimeout still applies under Bun
// (the preload's setDefaultTimeout does not carry past the first file; see test.setup.ts).
describe("tokenOpt", () => {
	// Bounded at 30s against bun's 5s default test timeout (cf. the chaos smoke precedent in
	// services/ultrathink/chaos/cli.test.ts): this test mounts the plugin and processes 13k-char reads
	// through handler paths, so under a loaded full-suite run the wall duration alone can exceed the default.
	test("skims a long read before shrink and reports graph readiness without spawning", async () => {
		// With TOKEN_OPT_FF_ASYNC_LEDGER on, the ledger defers live.json to a setTimeout(0) flush
		// (ledger.ts markDirty), so the synchronous liveOf() read below races the write. This test asserts the
		// synchronously persisted point, so mount with every TOKEN_OPT_FF_* flag off.
		for (const name of Object.values(FLAG_ENV)) {
			const previous = process.env[name];
			delete process.env[name];
			cleanups.push(() => {
				if (previous === undefined) delete process.env[name];
				else process.env[name] = previous;
			});
		}
		const home = useHome();
		const { handlers, commands } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-skim" }, {});
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		const skimmed = handlers.get("tool_result")?.({
			toolName: "read",
			input: { path: "src/kept.ts" },
			content: [{ type: "text", text: body }],
		}) as TextOut;
		expect(skimmed?.content?.[0]?.text).toContain("export function kept()");
		expect(skimmed?.content?.[0]?.text).toMatch(/token-opt: skimmed \d+ chars/);
		expect(skimmed?.content?.[0]?.text).not.toContain("x".repeat(100));
		const live = liveOf(home) as { points: Array<{ source: string; saved: number }> };
		expect(live.points.some((point) => point.source === "compress" && point.saved > 0)).toBe(true);
		const md = `# title\n${"y".repeat(13_000)}\n`;
		const markdown = handlers.get("tool_result")?.({
			toolName: "read",
			input: { path: "README.md" },
			content: [{ type: "text", text: md }],
		}) as TextOut | undefined;
		expect(markdown?.content?.[0]?.text ?? md).not.toContain("token-opt: skimmed");
		const root = tempDir("token-opt-graph-");
		expect((await statusOf(commands, { cwd: root })).endsWith("graph missing")).toBe(true);
		mkdirSync(join(root, "graphify-out"), { recursive: true });
		writeFileSync(join(root, "graphify-out", "graph.json"), "{}\n");
		expect((await statusOf(commands, { cwd: root })).endsWith("graph ready")).toBe(true);
	}, 30_000);
});
