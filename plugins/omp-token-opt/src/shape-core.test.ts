import { afterEach, describe, expect, test } from "bun:test";
import { createTokenOpt } from "./core.ts";
import { ALL_FLAGS_OFF } from "./flags.ts";
import { FakeHost } from "./host/fake-host.ts";
import { drainCleanups, useHome } from "./index-test-helpers.ts";
import { clearSkimArchive } from "./skim.ts";

afterEach(() => {
	drainCleanups();
	clearSkimArchive();
});

function mount(flags: Partial<typeof ALL_FLAGS_OFF>): FakeHost {
	useHome();
	const host = new FakeHost();
	createTokenOpt(host, {
		flags: { ...ALL_FLAGS_OFF, ...flags },
		rtkBinary: () => null,
		rtkExtensionPresent: () => false,
	});
	return host;
}

const DUMP = `payload\n${"QUJD".repeat(300)}\nend`;

describe("blobElision through the core", () => {
	test("off: a base64 dump below the cap is left alone", async () => {
		const host = mount({});
		await host.emit("sessionStart", { sessionId: "shape-off" });
		expect(await host.emit("toolResult", { toolName: "bash", texts: [DUMP] })).toBeUndefined();
	});

	test("on: the blob is elided and the original is recoverable with read_span", async () => {
		const host = mount({ blobElision: true });
		await host.emit("sessionStart", { sessionId: "shape-on" });
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [DUMP] });
		expect(reply?.text).toContain("[base64 1200 chars elided]");
		const key = /read_span path=(\S+)/.exec(reply?.text ?? "")?.[1];
		expect(key).toBeDefined();
		const span = await host.callTool("read_span", { path: key, start: 1, end: 3 });
		expect(span.isError).toBeUndefined();
		expect(span.content[0]?.text).toBe(DUMP);
	});

	test("two instances mint distinct recovery keys that do not overwrite each other", async () => {
		const first = mount({ blobElision: true });
		await first.emit("sessionStart", { sessionId: "shape-first" });
		const other = `payload\n${"REVG".repeat(300)}\nend`;
		const firstReply = await first.emit("toolResult", { toolName: "bash", texts: [DUMP] });
		const second = mount({ blobElision: true });
		const secondReply = await second.emit("toolResult", { toolName: "bash", texts: [other] });
		const firstKey = /read_span path=(\S+)/.exec(firstReply?.text ?? "")?.[1];
		const secondKey = /read_span path=(\S+)/.exec(secondReply?.text ?? "")?.[1];
		expect(firstKey).toBeDefined();
		expect(secondKey).toBeDefined();
		expect(secondKey).not.toBe(firstKey);
		const span = await first.callTool("read_span", { path: firstKey, start: 1, end: 3 });
		expect(span.content[0]?.text).toBe(DUMP);
	});
});

describe("normalizeOutput through the core", () => {
	test("on: ANSI colour is stripped and the saving is published", async () => {
		const host = mount({ normalizeOutput: true });
		await host.emit("sessionStart", { sessionId: "shape-ansi" });
		const coloured = Array.from(
			{ length: 200 },
			(_, i) => `\x1b[1m\x1b[32mPASS\x1b[0m case ${i}`,
		).join("\n");
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [coloured] });
		expect(reply?.text.includes("\x1b[")).toBe(false);
		expect(reply?.text.split("\n")).toHaveLength(200);
		expect(host.savings().at(-1)?.savedTokens).toBeGreaterThan(0);
	});
});
