import { afterEach, describe, expect, test } from "bun:test";
import { createTokenOpt } from "./core.ts";
import { ALL_FLAGS_OFF } from "./flags.ts";
import { FakeHost } from "./host/fake-host.ts";
import { drainCleanups, useHome } from "./index-test-helpers.ts";
import { normalizeOutput } from "./normalize.ts";

afterEach(drainCleanups);

describe("normalizeOutput", () => {
	test("strips colour, cursor and hyperlink sequences", () => {
		expect(normalizeOutput("\x1b[32mok\x1b[0m \x1b]8;;https://e.test\x07link\x1b]8;;\x07")).toBe(
			"ok link",
		);
		expect(normalizeOutput("\x1b[2K\x1b[1Gdone\x1b(B")).toBe("done");
	});
	test("turns every carriage-return frame into its own line, so no frame is lost", () => {
		expect(normalizeOutput("progress 10%\rFAIL hidden\rprogress 100%\n")).toBe(
			"progress 10%\nFAIL hidden\nprogress 100%\n",
		);
		expect(normalizeOutput("a\r\nb")).toBe("a\nb");
	});
	test("plain text is returned unchanged", () => {
		expect(normalizeOutput("plain  text\n\n\n\n\nend ")).toBe("plain  text\n\n\n\n\nend ");
	});
});

function mount(on: boolean): FakeHost {
	useHome();
	const host = new FakeHost();
	createTokenOpt(host, {
		flags: { ...ALL_FLAGS_OFF, normalizeOutput: on },
		rtkBinary: () => null,
		rtkExtensionPresent: () => false,
	});
	return host;
}

const coloured = `${Array.from({ length: 200 }, (_, i) => `\x1b[1m\x1b[32mPASS\x1b[0m case ${i}`).join("\n")}\nprogress\rFAIL hidden-frame\rdone`;

describe("normalizeOutput through the core", () => {
	test("off: a coloured result below the cap is left alone", async () => {
		const host = mount(false);
		await host.emit("sessionStart", { sessionId: "norm-off" });
		expect(await host.emit("toolResult", { toolName: "bash", texts: [coloured] })).toBeUndefined();
	});

	test("on: escapes are removed, every frame is kept, and the saving is published", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-on" });
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [coloured] });
		expect(reply?.text.includes("\x1b")).toBe(false);
		expect(reply?.text).toContain("FAIL hidden-frame");
		expect(reply?.text).toContain("done");
		expect(host.savings().at(-1)?.savedTokens).toBeGreaterThan(0);
	});

	test("on: a result with nothing to strip is not rewritten", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-noop" });
		expect(
			await host.emit("toolResult", { toolName: "bash", texts: ["plain output ".repeat(20)] }),
		).toBeUndefined();
	});
});
