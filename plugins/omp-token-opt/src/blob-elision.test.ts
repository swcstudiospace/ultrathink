import { afterEach, describe, expect, test } from "bun:test";
import { createTokenOpt } from "./core.ts";
import { ALL_FLAGS_OFF } from "./flags.ts";
import { FakeHost } from "./host/fake-host.ts";
import { drainCleanups, useHome } from "./index-test-helpers.ts";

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
