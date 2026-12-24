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

	test("read_span output is not recompressed, repeated or charged twice", async () => {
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
		expect(await host.emit("toolResult", event)).toBeUndefined();
		expect(await used()).toBe(afterSpan);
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
