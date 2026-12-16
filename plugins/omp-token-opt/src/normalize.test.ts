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
	test("leaves bare carriage returns untouched and only folds CRLF to LF", () => {
		expect(normalizeOutput("progress 10%\rFAIL hidden\rprogress 100%\n")).toBe(
			"progress 10%\rFAIL hidden\rprogress 100%\n",
		);
		expect(normalizeOutput("a\rb,c\rd")).toBe("a\rb,c\rd");
		expect(normalizeOutput("a\r\nb")).toBe("a\nb");
	});
	test("a lone ESC cannot recombine with following text into a live escape", () => {
		expect(normalizeOutput("\x1b\x1b[0m[31mRED")).toBe("[31mRED");
		expect(normalizeOutput("\x1b\x1b]8;;https://e.test\x07link")).toBe("link");
	});
	test("drops string and CSI payloads aborted by a following escape", () => {
		expect(normalizeOutput("\x1b]8;;https://e.test\x1b[0mlink")).toBe("link");
		expect(normalizeOutput("\x1bPpayload\x1b[0mok")).toBe("ok");
		expect(normalizeOutput("\x1b[31\x1b[0mRED")).toBe("RED");
	});
	test("strips an unterminated OSC and a lone ESC at EOF", () => {
		expect(normalizeOutput("ok \x1b]8;;https://e.test")).toBe("ok ");
		expect(normalizeOutput("ok \x1b")).toBe("ok ");
		expect(normalizeOutput("ok \x1b[31")).toBe("ok ");
	});
	test("plain text is returned unchanged", () => {
		expect(normalizeOutput("plain  text\n\n\n\n\nend ")).toBe("plain  text\n\n\n\n\nend ");
	});
	test("CSI aborted by a control drops the control but keeps following text and newlines", () => {
		expect(normalizeOutput("\x1b[31\x07RED")).toBe("RED");
		expect(normalizeOutput("\x1b[31\nred")).toBe("\nred");
		expect(normalizeOutput("\x1b[31\rred")).toBe("\rred");
		expect(normalizeOutput("a\x07b\x18c\x1ad\x00e\x7ff")).toBe("abcdef");
	});
	test("malformed CSI (parameter byte after intermediates) consumes the printable payload to the abort", () => {
		expect(normalizeOutput("\x1b[31 32mRED\nnext")).toBe("\nnext");
		expect(normalizeOutput("\x1b[(31mRED\nnext")).toBe("\nnext");
		expect(normalizeOutput("\x1b[31 \x1b[0mok")).toBe("ok");
	});
	test("unterminated or CAN/SUB/LF-aborted strings swallow at most their own line", () => {
		expect(normalizeOutput("\x1b]8;;https://e.test\nline two\nline three")).toBe("\nline two\nline three");
		expect(normalizeOutput("\x1b]8;;https://e.test\x18rest")).toBe("rest");
		expect(normalizeOutput("\x1b]8;;https://e.test\x1arest")).toBe("rest");
		expect(normalizeOutput("\x1bPpayload\nok")).toBe("\nok");
	});
	test("C1 introducers and controls are stripped", () => {
		expect(normalizeOutput("a\u009b31mb\u009b0mc")).toBe("abc");
		expect(normalizeOutput("\u009d8;;https://e.test\u009clink")).toBe("link");
		expect(normalizeOutput("a\u0085b\u009cc")).toBe("abc");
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

	test("on: non-terminal tools keep escapes verbatim", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-read" });
		expect(
			await host.emit("toolResult", {
				toolName: "grep",
				texts: ["\x1b[31mneedle\x1b[0m ".repeat(20)],
			}),
		).toBeUndefined();
	});

	test("on: a normalization-only saving is booked as normalize, not compress", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-ledger" });
		const small = "\x1b[32mok\x1b[0m ".repeat(20);
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [small] });
		expect(reply?.text.includes("\x1b")).toBe(false);
		const points = host.savings().at(-1)?.points ?? [];
		expect(points.some((p) => p.source === "normalize" && p.saved > 0)).toBe(true);
		expect(points.some((p) => p.source === "compress")).toBe(false);
	});

	test("on: a result with nothing to strip is not rewritten", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-noop" });
		expect(
			await host.emit("toolResult", { toolName: "bash", texts: ["plain output ".repeat(20)] }),
		).toBeUndefined();
	});

	test("on: CRLF folding alone is not rewritten or booked as normalize", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-crlf" });
		expect(
			await host.emit("toolResult", {
				toolName: "bash",
				texts: ["plain\r\nlines here\r\n".repeat(20)],
			}),
		).toBeUndefined();
		expect(host.savings().at(-1)?.points ?? []).toEqual([]);
	});

	test("on: an rtk-prefixed bash result still has escapes stripped", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-rtk" });
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			input: { command: "rtk ls" },
			texts: ["\x1b[32mok\x1b[0m ".repeat(20)],
		});
		expect(reply?.text.includes("\x1b")).toBe(false);
		expect(host.savings().at(-1)?.points?.some((p) => p.source === "normalize")).toBe(true);
	});

	test("on: the read/skim path keeps escapes verbatim (bash-only flag)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-skim" });
		expect(
			await host.emit("toolResult", {
				toolName: "read",
				input: { path: "src/x.ts" },
				texts: ["\x1b[32mok\x1b[0m ".repeat(20)],
			}),
		).toBeUndefined();
	});
});
