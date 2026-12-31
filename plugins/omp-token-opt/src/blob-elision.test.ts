import { afterEach, describe, expect, test } from "bun:test";
import { createTokenOpt } from "./core.ts";
import { ALL_FLAGS_OFF } from "./flags.ts";
import { FakeHost } from "./host/fake-host.ts";
import { cleanups, drainCleanups, useHome } from "./index-test-helpers.ts";

afterEach(drainCleanups);

function mount(blobElision: boolean): FakeHost {
	useHome();
	const host = new FakeHost();
	createTokenOpt(host, {
		flags: { ...ALL_FLAGS_OFF, blobElision },
		rtkBinary: () => null,
		rtkExtensionPresent: () => false,
	});
	return host;
}

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const blob = Array.from({ length: 4000 }, (_, i) => alphabet[(i * 7 + (i >> 3)) % 64]).join("");
const dump = `assets/logo.b64 (4000 chars)\n${blob}\nend of file`;

describe("blobElision through the core", () => {
	test("off: a blob result below the cap is left alone", async () => {
		const host = mount(false);
		await host.emit("sessionStart", { sessionId: "blob-off" });
		expect(await host.emit("toolResult", { toolName: "bash", texts: [dump] })).toBeUndefined();
	});

	test("on: the blob is replaced, and read_span returns it byte for byte", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "blob-on" });
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [dump] });
		expect(reply?.text).toBeDefined();
		const text = reply?.text ?? "";
		expect(text).not.toContain(blob.slice(0, 200));
		expect(text).toContain("assets/logo.b64 (4000 chars)");
		expect(text).toContain("end of file");
		const m = /read_span path=(blob:[0-9a-f]{12}) start=(\d+) end=(\d+)\]/.exec(text);
		expect(m).not.toBeNull();
		const span = await host.callTool("read_span", {
			path: m?.[1],
			start: Number(m?.[2]),
			end: Number(m?.[3]),
		});
		expect(span.isError).toBeUndefined();
		expect(span.content[0]?.text).toBe(blob);
		expect(host.savings().at(-1)?.savedTokens).toBeGreaterThan(800);
	});

	test("a repeated read_span is omitted until compaction drops the first one", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "blob-repeat" });
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [dump] });
		const m = /read_span path=(blob:[0-9a-f]{12}) start=(\d+) end=(\d+)\]/.exec(reply?.text ?? "");
		const read = async () =>
			(
				await host.callTool("read_span", {
					path: m?.[1],
					start: Number(m?.[2]),
					end: Number(m?.[3]),
				})
			).content[0]?.text;
		expect(await read()).toBe(blob);
		expect(await read()).not.toContain(blob.slice(0, 200));
		await host.emit("sessionCompact");
		expect(await read()).toBe(blob);
	});

	test("read_span output is not recompressed or charged twice; a repeat is omitted", async () => {
		const previous = process.env.TOKEN_OPT_SESSION_TOKEN_BUDGET;
		process.env.TOKEN_OPT_SESSION_TOKEN_BUDGET = "100000";
		cleanups.push(() => {
			if (previous === undefined) delete process.env.TOKEN_OPT_SESSION_TOKEN_BUDGET;
			else process.env.TOKEN_OPT_SESSION_TOKEN_BUDGET = previous;
		});
		useHome();
		const host = new FakeHost();
		createTokenOpt(host, {
			flags: { ...ALL_FLAGS_OFF, blobElision: true, sessionBudget: true },
			rtkBinary: () => null,
			rtkExtensionPresent: () => false,
		});
		await host.emit("sessionStart", { sessionId: "blob-span" });
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [dump] });
		const m = /read_span path=(blob:[0-9a-f]{12}) start=(\d+) end=(\d+)\]/.exec(reply?.text ?? "");
		const used = async () =>
			/ used (\d+) /.exec((await host.runCommand("token-status", ""))[0]?.message ?? "")?.[1];
		const span = await host.callTool("read_span", {
			path: m?.[1],
			start: Number(m?.[2]),
			end: Number(m?.[3]),
		});
		const afterSpan = await used();
		expect(afterSpan).toBeDefined();
		const event = { toolName: "read_span", texts: [span.content[0]?.text ?? ""] };
		expect(await host.emit("toolResult", event)).toBeUndefined();
		// Merge resolution (PR #615): main's dedupe policy governs a re-delivered own span -
		// the repeat is omitted behind a pointer (the branch's F-12 skip-everything policy
		// lost). The span itself is still never charged twice: only the pointer is booked.
		const repeat = await host.emit("toolResult", event);
		expect(repeat?.text).toStartWith("token-opt: repeated read_span result omitted");
		expect(Number(await used()) - Number(afterSpan)).toBeLessThan(50);
	});

	test("on: when the cap cuts the marker out, the appended recovery key keeps the result within the cap", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "blob-cap" });
		const log = (tag: string) =>
			Array.from({ length: 120 }, (_, i) => `${tag} step ${i}: compiled module ${i * 37} ok`).join(
				"\n",
			);
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			texts: [`${log("head")}\n${blob}\n${log("tail")}`],
		});
		const text = reply?.text ?? "";
		expect(text).toMatch(/\n\[token-opt: blobs elided; read_span path=blob:[0-9a-f]{12}\]$/);
		expect(text).not.toContain("chars elided");
		// headTail adds its "… omitted N chars …" line on top of the cap; the key line must fit inside it.
		expect(text.length).toBeLessThanOrEqual(6000 + "\n… omitted 00000 chars …\n".length);
	});

	test("on: a read result keeps its blob, and a result with no blob is left alone", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "blob-read" });
		expect(await host.emit("toolResult", { toolName: "read", texts: [dump] })).toBeUndefined();
		expect(
			await host.emit("toolResult", {
				toolName: "bash",
				texts: ["plain output line\n".repeat(30)],
			}),
		).toBeUndefined();
	});
});

describe("read_span through the core", () => {
	test("another instance's session start and skims leave this archive alone", async () => {
		const parent = mount(false);
		const child = mount(false);
		const source = (i: number) => `export const n${i} = 1;\n${"z".repeat(13_000)}`;
		const skim = (host: FakeHost, i: number) =>
			host.emit("toolResult", {
				toolName: "read",
				input: { path: `src/f${i}.ts` },
				texts: [source(i)],
			});
		await parent.emit("sessionStart", { sessionId: "parent" });
		await skim(parent, 0);
		await child.emit("sessionStart", { sessionId: "child" });
		for (let i = 1; i <= 8; i++) await skim(child, i);
		const span = await parent.callTool("read_span", { path: "src/f0.ts", start: 1, end: 1 });
		expect(span.content[0]?.text).toBe("export const n0 = 1;");
	});

	test("its output is not elided again, and a repeat is still omitted", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "span-hook" });
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [dump] });
		const path = /read_span path=(blob:[0-9a-f]{12})/.exec(reply?.text ?? "")?.[1];
		const span = await host.callTool("read_span", { path, start: 2, end: 2 });
		const event = { toolName: "read_span", texts: [span.content[0]?.text ?? ""] };
		expect(await host.emit("toolResult", event)).toBeUndefined();
		expect((await host.emit("toolResult", event))?.text).toStartWith(
			"token-opt: repeated read_span result omitted",
		);
	});
});
