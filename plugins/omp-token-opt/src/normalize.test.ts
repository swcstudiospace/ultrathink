import { afterEach, describe, expect, test } from "bun:test";
import { createTokenOpt } from "./core.ts";
import { ALL_FLAGS_OFF } from "./flags.ts";
import { FakeHost } from "./host/fake-host.ts";
import { drainCleanups, useHome } from "./index-test-helpers.ts";
import { normalizeCheckedOutput, normalizeOutput } from "./normalize.ts";
import { estimateTokens } from "./estimate.ts";
import { shrinkToolText } from "./compress.ts";
import { skimHashOf } from "./skim.ts";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

afterEach(drainCleanups);

describe("normalizeOutput", () => {
	test("strips colour, cursor and hyperlink sequences", () => {
		expect(normalizeOutput("\x1b[32mok\x1b[0m \x1b]8;;https://e.test\x07link\x1b]8;;\x07")).toBe(
			"ok link",
		);
		expect(normalizeOutput("\x1b[2K\x1b[1Gdone\x1b(B")).toBe("done");
	});
	test("folds bare carriage returns to LF so they cannot overwrite a line", () => {
		expect(normalizeOutput("progress 10%\rFAIL hidden\rprogress 100%\n")).toBe(
			"progress 10%\nFAIL hidden\nprogress 100%\n",
		);
		expect(normalizeOutput("FAIL...\rPASS...")).toBe("FAIL...\nPASS...");
		expect(normalizeOutput("a\rb,c\rd")).toBe("a\nb,c\nd");
		expect(normalizeOutput("a\r\nb")).toBe("a\nb");
		expect(normalizeOutput("a\r\r\nb")).toBe("a\n\nb");
		expect(normalizeOutput("a\b\bb")).toBe("ab");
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
	test("deprecated directional formatting controls U+206A-U+206F are stripped (F-2)", () => {
		for (let code = 0x206a; code <= 0x206f; code += 1) {
			expect(normalizeOutput(`a${String.fromCharCode(code)}b`)).toBe("ab");
		}
	});
	test("tabs expand to the next 8-column stop so they cannot displace columns (F-4)", () => {
		expect(normalizeOutput("\tb")).toBe("        b");
		expect(normalizeOutput("a\tb")).toBe("a       b");
		expect(normalizeOutput("1234567\tb")).toBe("1234567 b");
		expect(normalizeOutput("12345678\tb")).toBe("12345678        b");
		expect(normalizeOutput("a\n\tb")).toBe("a\n        b");
		expect(normalizeOutput("a\rb\tc")).toBe("a\nb       c");
		expect(normalizeOutput("a\tb").includes("\t")).toBe(false);
	});
	test("tab stops count terminal cells: wide CJK/emoji are 2, combining marks are 0 (F-2)", () => {
		expect(normalizeOutput("中\tb")).toBe("中      b");
		expect(normalizeOutput("😀\tb")).toBe("😀      b");
		expect(normalizeOutput("Ａ\tb")).toBe("Ａ      b");
		expect(normalizeOutput("123456中\tb")).toBe("123456中        b");
		expect(normalizeOutput("e\u0301\tb")).toBe("e\u0301       b");
		expect(normalizeOutput("👨\u200d👩\tb")).toBe("👨\u200d👩      b");
	});
	test("tab stops count clusters the old tables missed: Indic/Khmer marks, lone flag, symbols, keycaps (F-1)", () => {
		expect(normalizeOutput("a\u2060\tb")).toBe("a       b");
		expect(normalizeOutput("\u0915\u094d\tb")).toBe("\u0915\u094d       b");
		expect(normalizeOutput("\u0915\u093e\tb")).toBe("\u0915\u093e       b");
		expect(normalizeOutput("\u1780\u17d2\tb")).toBe("\u1780\u17d2       b");
		expect(normalizeOutput("\u{1f1e6}\tb")).toBe("\u{1f1e6}      b");
		expect(normalizeOutput("\u{1f1e6}\u{1f1e7}\tb")).toBe("\u{1f1e6}\u{1f1e7}      b");
		expect(normalizeOutput("\u2600\tb")).toBe("\u2600      b");
		expect(normalizeOutput("\u2605\ufe0f\tb")).toBe("★       b");
		expect(normalizeOutput("1\ufe0f\u20e3\tb")).toBe("1\ufe0f\u20e3      b");
	});
	test("width lookahead uses emitted neighbours: a dropped point does not break FE0F/keycap adjacency (F-5)", () => {
		// Base separated from FE0F by a dropped point is adjacent in the output, so it
		// counts two cells, preservation and width agree, and TAB gets 6 spaces.
		expect(normalizeOutput("\u00a9\u200b\ufe0f\tb")).toBe("\u00a9\ufe0f      b");
		expect(normalizeOutput("\u00a9\ufe0f\tb")).toBe("\u00a9\ufe0f      b");
		expect(normalizeOutput("1\ufe0f\u200b\u20e3\tb")).toBe("1\ufe0f\u20e3      b");
	});
	test("width lookahead and virama join skip intervening marks and dropped points generally (F-4)", () => {
		// An emitted combining mark between base and FE0F breaks the rendered emoji
		// adjacency (F-5 emitted neighbours): FE0F is dropped and the base is one cell.
		// F-5: preservation and width share emitted adjacency — FE0F after an emitted mark is dropped and the base counts one cell (7 TAB spaces).
		expect(normalizeOutput("\u00a9\u0301\u200b\ufe0f\tb")).toBe("\u00a9\u0301       b");
		// Keycap with an emitted mark between base and FE0F likewise breaks the keycap.
		expect(normalizeOutput("1\u0301\ufe0f\u20e3\tb")).toBe("1\u0301       b");
		expect(normalizeOutput("\u2764\u200b\ufe0f\tb")).toBe("\u2764\ufe0f      b");
		// Keycap with a dropped point between base and FE0F is adjacent in the output.
		expect(normalizeOutput("1\u200b\ufe0f\u20e3\tb")).toBe("1\ufe0f\u20e3      b");
		// ZWJ flanked by an emitted mark is not emoji-adjacent in the output either (F-5): dropped.
		expect(normalizeOutput("\u{1f600}\u0301\u200d\u{1f600}")).toBe("\u{1f600}\u0301\u{1f600}");
		// Virama conjunct across an intervening mark and a dropped ZWSP counts zero cells.
		expect(normalizeOutput("\u0915\u094d\u0301\u0915\tb")).toBe("\u0915\u094d\u0301\u0915       b");
		expect(normalizeOutput("\u0915\u094d\u200b\u0915\tb")).toBe("\u0915\u094d\u0915       b");
	});
	test("keycap bases and copyright/registered marks preserve FE0F as emoji-capable (F-1)", () => {
		expect(normalizeOutput("\u00a9\ufe0f")).toBe("\u00a9\ufe0f");
		expect(normalizeOutput("\u00ae\ufe0f")).toBe("\u00ae\ufe0f");
		expect(normalizeOutput("#\ufe0f\u20e3")).toBe("#\ufe0f\u20e3");
		expect(normalizeOutput("*\ufe0f\u20e3")).toBe("*\ufe0f\u20e3");
	});
	test("tab stops count viramas, Lao/Mongolian marks and conjuncts as zero-width (F-4)", () => {
		expect(normalizeOutput("a\u0bcd\tb")).toBe("a\u0bcd       b");
		expect(normalizeOutput("a\u0c4d\tb")).toBe("a\u0c4d       b");
		expect(normalizeOutput("a\u0d4d\tb")).toBe("a\u0d4d       b");
		expect(normalizeOutput("a\u0eb1\tb")).toBe("a\u0eb1       b");
		expect(normalizeOutput("a\u180b\tb")).toBe("a\u180b       b");
		expect(normalizeOutput("\u0915\u094d\u0915\tb")).toBe("\u0915\u094d\u0915       b");
	});
	test("format code points and stray variation selectors are stripped; ZWJ/VS16 survive only in emoji (F-2)", () => {
		for (const code of [
			0x200b, 0x200c, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff, 0x180e, 0xfff9, 0xfffa,
			0xfffb, 0x00ad,
		]) {
			expect(normalizeOutput(`a${String.fromCharCode(code)}b`)).toBe("ab");
		}
		expect(normalizeOutput("a\u{e0001}b\u{e0067}c")).toBe("abc");
		expect(normalizeOutput("a\ufe00b")).toBe("ab");
		expect(normalizeOutput("a\u{e0100}b")).toBe("ab");
		expect(normalizeOutput("a\u200db")).toBe("ab");
		expect(normalizeOutput("\u{1f600}\u200da")).toBe("\u{1f600}a");
		expect(normalizeOutput("a\u200d\u{1f600}")).toBe("a\u{1f600}");
		expect(normalizeOutput("👨\u200d👩")).toBe("👨\u200d👩");
		expect(normalizeOutput("\u2764\ufe0f")).toBe("\u2764\ufe0f");
		expect(normalizeOutput("a\ufe0fb")).toBe("ab");
		expect(normalizeCheckedOutput("a\u2060b").sanitized).toBe(true);
	});
	test("NEL, VT and FF fold to LF instead of merging lines (F-2)", () => {
		expect(normalizeOutput("a\u0085b")).toBe("a\nb");
		expect(normalizeOutput("a\u000bb")).toBe("a\nb");
		expect(normalizeOutput("a\u000cb")).toBe("a\nb");
		expect(normalizeCheckedOutput("a\u0085b")).toEqual({ text: "a\nb", sanitized: true });
	});
	test("any emitted difference counts as sanitized, including CRLF and TAB folding (F-1)", () => {
		expect(normalizeCheckedOutput("a\r\nb\tc")).toEqual({ text: "a\nb       c", sanitized: true });
		expect(normalizeCheckedOutput("a\rb")).toEqual({ text: "a\nb", sanitized: true });
		expect(normalizeCheckedOutput("\x1b[31ma\tb")).toEqual({ text: "a       b", sanitized: true });
		expect(normalizeCheckedOutput("a\u2028b")).toEqual({ text: "a\nb", sanitized: true });
		expect(normalizeCheckedOutput("plain")).toEqual({ text: "plain", sanitized: false });
	});
	test("CSI aborted by a control drops the control but keeps following text and newlines", () => {
		expect(normalizeOutput("\x1b[31\x07RED")).toBe("RED");
		expect(normalizeOutput("\x1b[31\nred")).toBe("\nred");
		expect(normalizeOutput("\x1b[31\rred")).toBe("\nred");
		expect(normalizeOutput("a\x07b\x18c\x1ad\x00e\x7ff")).toBe("abcdef");
	});
	test("malformed CSI (parameter byte after intermediates) consumes the printable payload to the abort", () => {
		expect(normalizeOutput("\x1b[31 32mRED\nnext")).toBe("\nnext");
		expect(normalizeOutput("\x1b[(31mRED\nnext")).toBe("\nnext");
		expect(normalizeOutput("\x1b[31 \x1b[0mok")).toBe("ok");
	});
	test("unterminated or CAN/SUB/LF-aborted strings swallow at most their own line", () => {
		expect(normalizeOutput("\x1b]8;;https://e.test\nline two\nline three")).toBe(
			"\nline two\nline three",
		);
		expect(normalizeOutput("\x1b]8;;https://e.test\x18rest")).toBe("rest");
		expect(normalizeOutput("\x1b]8;;https://e.test\x1arest")).toBe("rest");
		expect(normalizeOutput("\x1bPpayload\nok")).toBe("\nok");
	});
	test("C1 introducers and controls are stripped", () => {
		expect(normalizeOutput("a\u009b31mb\u009b0mc")).toBe("abc");
		expect(normalizeOutput("\u009d8;;https://e.test\u009clink")).toBe("link");
		expect(normalizeOutput("a\u0085b\u009cc")).toBe("a\nbc");
	});
	test("aborted sequences cannot recombine with a following ESC/C1 escape", () => {
		const cases: [string, string][] = [
			["\x1b]8;;x\x1b[31mRED", "RED"],
			["\x1b]8;;x\x1b]8;;y\x07RED", "RED"],
			["\x1b]pay\x1b\x1b[31mRED", "RED"],
			["\x1b[31 \x1b]8;;y\x07ok", "ok"],
			["\x1b[31 32mRED\x1b[0mok", "ok"],
			["\x1b[31 32mRED\nnext", "\nnext"],
			["\x1b[31 32mRED", ""],
			["\x1b]pay\u009b31mRED", "RED"],
			["\x1b[31\u009b0mRED", "RED"],
			["\u009d8;;x\x1b[31mRED", "RED"],
			["\u009b31\x1b[0mRED", "RED"],
			["\u009b31 32mRED\x1b[0mok", "ok"],
			["\x1b]pay\x1b\\RED", "RED"],
			["\x1b[31\x1b", ""],
		];
		for (const [input, expected] of cases) expect(normalizeOutput(input)).toBe(expected);
	});
	test("every C1 introducer is stripped at EOF and on BEL/ST/LF/CR/CAN/ESC/C1 aborts", () => {
		for (const code of [0x90, 0x98, 0x9d, 0x9e, 0x9f]) {
			const c = String.fromCharCode(code);
			expect(normalizeOutput(`${c}payload\u009cok`)).toBe("ok");
			expect(normalizeOutput(`${c}payload\x07ok`)).toBe("ok");
			expect(normalizeOutput(`${c}payload`)).toBe("");
			expect(normalizeOutput(`${c}payload\nok`)).toBe("\nok");
			expect(normalizeOutput(`${c}payload\rok`)).toBe("\nok");
			expect(normalizeOutput(`${c}payload\x18ok`)).toBe("ok");
			expect(normalizeOutput(`${c}payload\x1b[31mok`)).toBe("ok");
			expect(normalizeOutput(`${c}payload\u009b31mok`)).toBe("ok");
		}
		for (const intro of ["\x1b[", "\u009b"]) {
			expect(normalizeOutput(`${intro}31mok`)).toBe("ok");
			expect(normalizeOutput(`${intro}31m`)).toBe("");
			expect(normalizeOutput(`${intro}31`)).toBe("");
			expect(normalizeOutput(`${intro}31\nok`)).toBe("\nok");
			expect(normalizeOutput(`${intro}31\rok`)).toBe("\nok");
			expect(normalizeOutput(`${intro}31\x07ok`)).toBe("ok");
			expect(normalizeOutput(`${intro}31\x1b[0mok`)).toBe("ok");
			expect(normalizeOutput(`${intro}31\u009b0mok`)).toBe("ok");
			expect(normalizeOutput(`${intro}31 32mRED\nok`)).toBe("\nok");
			expect(normalizeOutput(`${intro}31 32mRED`)).toBe("");
			expect(normalizeOutput(`${intro}31 32mRED\x1b[0mok`)).toBe("ok");
		}
		const intros = new Set([0x90, 0x98, 0x9b, 0x9d, 0x9e, 0x9f]);
		for (let code = 0x80; code <= 0x9f; code += 1) {
			if (intros.has(code)) continue;
			// NEL (U+0085) folds to LF like CR; every other stray C1 control is dropped.
			expect(normalizeOutput(`a${String.fromCharCode(code)}b`)).toBe(code === 0x85 ? "a\nb" : "ab");
		}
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
	test("off: a coloured result below the cap is sanitized, never shipped raw (F-4)", async () => {
		const host = mount(false);
		await host.emit("sessionStart", { sessionId: "norm-off" });
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [coloured] });
		expect(reply?.text.includes("\x1b")).toBe(false);
		expect(reply?.text).toContain("FAIL hidden-frame");
		expect(reply?.text).not.toContain("\rPASS");
	});

	test("off: a CRLF result below the cap is left alone (F-1)", async () => {
		const host = mount(false);
		await host.emit("sessionStart", { sessionId: "norm-off-crlf" });
		expect(
			await host.emit("toolResult", {
				toolName: "bash",
				texts: ["plain\r\nlines here\r\n".repeat(5)],
			}),
		).toBeUndefined();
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

	test("on: non-terminal tools have escapes and bare CR stripped (F-1/F-2)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-read" });
		const reply = await host.emit("toolResult", {
			toolName: "grep",
			texts: ["\x1b[31mneedle\x1b[0m ".repeat(20)],
		});
		expect(reply?.text.includes("\x1b")).toBe(false);
		expect(reply?.text).toContain("needle");
		// Sanitized but token-neutral: must still rewrite, not return undefined (F-2).
		const cr = await host.emit("toolResult", {
			toolName: "grep",
			texts: ["FAIL hidden\rPASS shown"],
		});
		expect(cr?.text).toBe("FAIL hidden\nPASS shown");
		// U+2028 folds like a bare CR (F-3).
		expect(normalizeOutput("a\u2028b\u2029c")).toBe("a\nb\nc");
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

	test("on: a repeated identical emission is booked again, split intact (F-2)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-repeat-book" });
		// Under the 200-char dedupe-pointer threshold, so each emit is a real emission.
		const small = "\x1b[32mok\x1b[0m ".repeat(5);
		await host.emit("toolResult", { toolName: "bash", texts: [small] });
		await host.emit("toolResult", { toolName: "bash", texts: [small] });
		const points = host.savings().at(-1)?.points ?? [];
		expect(points.filter((p) => p.source === "normalize")).toHaveLength(2);
	});

	test("on: oversize varying output keeps true tail and full baseline under bounded join (F-3)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-huge-bound" });
		const joined = `${"x".repeat(300_000)}TAIL-MARKER`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [joined] });
		expect(reply?.text).toContain("TAIL-MARKER");
		expect((reply?.text ?? "").length).toBeLessThanOrEqual(6000);
		const points = host.savings().at(-1)?.points ?? [];
		expect(points.reduce((sum, p) => sum + p.saved, 0)).toBe(
			estimateTokens(joined) - estimateTokens(reply?.text ?? ""),
		);
	});

	test("on: sanitization rewrites even when it saves no tokens", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-gate" });
		// Same length/tokens after folding: CR must still not reach the transcript.
		const cr = await host.emit("toolResult", {
			toolName: "bash",
			texts: ["FAIL hidden\rPASS shown"],
		});
		expect(cr?.text).toBe("FAIL hidden\nPASS shown");
		// 12 chars -> 11 chars both estimate to 3 tokens; the lone ESC must still be stripped.
		const esc = await host.emit("toolResult", { toolName: "bash", texts: ["0123456789a\x1b"] });
		expect(esc?.text).toBe("0123456789a");
	});

	test("on: a repeated bash result pointer carries no escapes or bare CR", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-dedupe" });
		const cmd = "\x1b[31mevil\x1b[0m cmd";
		await host.emit("toolResult", { toolName: "bash", input: { command: cmd }, texts: [coloured] });
		const again = await host.emit("toolResult", {
			toolName: "bash",
			input: { command: cmd },
			texts: [coloured],
		});
		expect(again?.text.includes("\x1b")).toBe(false);
		expect(again?.text.includes("\r")).toBe(false);
	});

	test("on: dedupe pointer subject is normalized before slicing for non-bash tools (F-3)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-dedupe-subject" });
		const path = `\x1b[31m\x1b[0m${"y".repeat(100)}`;
		await host.emit("toolResult", { toolName: "grep", input: { path }, texts: [coloured] });
		const again = await host.emit("toolResult", {
			toolName: "grep",
			input: { path },
			texts: [coloured],
		});
		expect(again?.text).toContain("y".repeat(80));
	});

	test("on: dedupe pointer subject slicing cannot split a surrogate pair (F-3)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-dedupe-surrogate" });
		const path = `${"a".repeat(79)}\u{1f600}${"b".repeat(20)}`;
		await host.emit("toolResult", { toolName: "grep", input: { path }, texts: [coloured] });
		const again = await host.emit("toolResult", {
			toolName: "grep",
			input: { path },
			texts: [coloured],
		});
		const text = again?.text ?? "";
		for (let i = 0; i < text.length; i += 1) {
			const code = text.charCodeAt(i);
			if (code >= 0xd800 && code <= 0xdbff) {
				const next = text.charCodeAt(i + 1);
				expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
			} else {
				expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
			}
		}
	});

	test("on: a result with nothing to strip is not rewritten", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-noop" });
		expect(
			await host.emit("toolResult", { toolName: "bash", texts: ["plain output ".repeat(20)] }),
		).toBeUndefined();
	});

	test("on: CRLF folding alone rewrites (F-1)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-crlf" });
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			texts: ["plain\r\nlines here\r\n".repeat(20)],
		});
		expect(reply?.text).toBe("plain\nlines here\n".repeat(20));
	});

	test("on: TAB expansion (with or without CRLF) alone rewrites but books no saving (F-1/F-2)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-tab" });
		const tabOnly = await host.emit("toolResult", {
			toolName: "bash",
			texts: ["col\tvalue\n".repeat(20)],
		});
		expect(tabOnly?.text).toBe("col     value\n".repeat(20));
		const tabCrlf = await host.emit("toolResult", {
			toolName: "bash",
			texts: ["a\tb\r\n".repeat(20)],
		});
		expect(tabCrlf?.text).toBe("a       b\n".repeat(20));
		expect(host.savings().at(-1)?.points ?? []).toEqual([]);
		const rtk = await host.emit("toolResult", {
			toolName: "bash",
			input: { command: "rtk ls" },
			texts: ["col\tvalue\n".repeat(20)],
		});
		expect(rtk?.text).toBe("col     value\n".repeat(20));
		expect(host.savings().at(-1)?.points ?? []).toEqual([]);
		// Cf-only payloads also rewrite with the format code point stripped (F-3).
		const cfOnly = await host.emit("toolResult", {
			toolName: "bash",
			texts: ["FAIL\u200b hidden"],
		});
		expect(cfOnly?.text).toBe("FAIL hidden");
	});

	test("on: escapes stripped alongside a TAB still rewrite with the TAB expanded (F-1)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-tab-sanitized" });
		const reply = await host.emit("toolResult", { toolName: "bash", texts: ["\x1b[31ma\tb"] });
		expect(reply?.text).toBe("a       b");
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
		expect(
			host
				.savings()
				.at(-1)
				?.points?.some((p) => p.source === "normalize"),
		).toBe(true);
	});

	test("on: the read/skim path has escapes stripped (F-1)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-skim" });
		const reply = await host.emit("toolResult", {
			toolName: "read",
			input: { path: "src/x.ts" },
			texts: ["\x1b[32mok\x1b[0m ".repeat(20)],
		});
		expect(reply?.text.includes("\x1b")).toBe(false);
		expect(reply?.text).toContain("ok");
		// Skim + TAB + ESC: rewriting is triggered by the change, booking never reports a
		// saving for text that grew (F-6).
		const tabbed = await host.emit("toolResult", {
			toolName: "read",
			input: { path: "src/x.ts" },
			texts: [`export function kept() {\t\x1b[32mok\x1b[0m\n${"x".repeat(13_000)}\n`],
		});
		expect(tabbed?.text.includes("\x1b")).toBe(false);
		expect(tabbed?.text.includes("\t")).toBe(false);
		expect(tabbed?.text).toContain("export function kept()");
	});

	test("on: skim keeps a declaration in the pre-cap omitted middle (F-2)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-skim-mid" });
		const filler = `${"x".repeat(100)}\n`.repeat(400);
		const body = `${filler}export function middleKept() {}\n${"y".repeat(100)}\n`.repeat(3);
		const reply = await host.emit("toolResult", {
			toolName: "read",
			input: { path: "src/mid.ts" },
			texts: [body],
		});
		expect(reply?.text).toContain("export function middleKept() {}");
		expect(reply?.text.includes("\u2066")).toBe(false);
	});

	test("on: pre-cap tail cut drops the second regional indicator of a pair (F-3)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-precab-ri" });
		// Total 49200 chars: pair at 29998..30001, so the 48000 raw-limit tail cut (30000)
		// lands on its second RI; LF at 29500 keeps the escape-window branch on the cut.
		const text =
			"[a#b]\n" +
			"a".repeat(29494) +
			"\n" +
			"a".repeat(497) +
			"\u{1f1e6}\u{1f1e7}" +
			"x".repeat(19198);
		expect(text.length).toBe(49200);
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [text] });
		expect(reply?.text).toContain("… omitted");
		expect(reply?.text.includes("\u{1f1e7}")).toBe(false);
		expect(reply?.text.includes("\u{1f1e6}")).toBe(false);
	});

	test("on: read_span normalizes before the 200-line cap (F-5)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-span" });
		const firstLine = `export function kept() {${"\rsecond".repeat(250)}`;
		await host.emit("toolResult", {
			toolName: "read",
			input: { path: "src/span.ts" },
			texts: [`${firstLine}\n${"x".repeat(13_000)}\n`],
		});
		const span = await host.callTool("read_span", { path: "src/span.ts", start: 1, end: 200, expectedHash: skimHashOf("src/span.ts") ?? "" });
		const text = span.content?.[0]?.type === "text" ? span.content[0].text : "";
		expect(text.includes("\r")).toBe(false);
		expect(text).toContain("export function kept() {");
		expect(text).toContain("second");
		expect(text).not.toContain("path not in skim archive");
		expect(text.split("\n").length).toBeLessThanOrEqual(200);
		// F-11: retained first line verbatim (CRs become LFs) and omission disclosed with a count.
		expect(text.startsWith("export function kept() {\nsecond\nsecond")).toBe(true);
		expect(Number(text.match(/… omitted (\d+) chars …/)?.[1] ?? -1)).toBeGreaterThan(13_000);
	});

	test("headTail flag cut drops one regional indicator for runs over one pair (F-4)", () => {
		for (const count of [3, 5]) {
			const ris = "\u{1f1e6}".repeat(count);
			const text = `${"a".repeat(300 - ris.length)}${ris}${"x".repeat(600)}`;
			const head = shrinkToolText(text, 500, true).text.split("\n\u2026 omitted")[0] ?? "";
			const trailing = head.match(/(?:[\uD83C\uD83D][\uDDE6-\uDDFF])+/)?.[0] ?? "";
			expect(trailing.length % 4).toBe(0);
		}
	});

	test("on: TAB growth followed by shrink books only baseline minus emitted (F-2)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f2" });
		const joined = `\x1b[31m${"\t".repeat(1000)}${"x".repeat(13_000)}`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [joined] });
		expect(reply?.text.includes("\t")).toBe(false);
		const points = host.savings().at(-1)?.points ?? [];
		const booked = points.reduce((sum, p) => sum + p.saved, 0);
		expect(booked).toBe(estimateTokens(joined) - estimateTokens(reply?.text ?? ""));
	});

	test("on: rtk TAB-heavy result is capped after expansion (F-3)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f3" });
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			input: { command: "rtk ls" },
			texts: [`\x1b[31m${"\t".repeat(2000)}${"x".repeat(2000)}`],
		});
		expect(reply?.text.length).toBeLessThan(7000);
		expect(reply?.text.includes("\t")).toBe(false);
		expect(reply?.text.includes("\x1b")).toBe(false);
	});

	test("on: read_span caps a TAB-expanded single retained line (F-5)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f5" });
		await host.emit("toolResult", {
			toolName: "read",
			input: { path: "src/tabspan.ts" },
			texts: [`export function kept() {${"\t".repeat(2000)}\n${"x".repeat(13_000)}\n`],
		});
		const span = await host.callTool("read_span", { path: "src/tabspan.ts", start: 1, end: 200, expectedHash: skimHashOf("src/tabspan.ts") ?? "" });
		const text = span.content?.[0]?.type === "text" ? span.content[0].text : "";
		expect(text.length).toBeLessThan(7000);
		expect(text.split("\n").length).toBeLessThanOrEqual(200);
		expect(text.includes("\t")).toBe(false);
		expect(text).toContain("export function kept() {");
		expect(text).not.toContain("path not in skim archive");
		// F-11: the TAB-expanded first line is retained verbatim (prefix + spaces only) and omission is counted.
		expect(/^export function kept\(\) \{ *$/.test(text.split("\n")[0] ?? "")).toBe(true);
		expect(Number(text.match(/… omitted (\d+) chars …/)?.[1] ?? -1)).toBeGreaterThan(10_000);
	});

	test("on: error results are normalized even when they fit the cap (F-1)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-err" });
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			isError: true,
			texts: ["\x1b[31mboom\rnext"],
		});
		expect(reply).toBeDefined();
		expect(reply?.text).toContain("boom");
		expect(reply?.text.includes("\x1b")).toBe(false);
		expect(reply?.text.includes("\r")).toBe(false);
	});

	test("on: rtk oversize omitted count reflects the true joined length (F-3)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-rtk3" });
		const joined = `\x1b[31m${"x".repeat(100_000)}`;
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			input: { command: "rtk ls" },
			texts: [joined],
		});
		const omitted = Number(reply?.text.match(/… omitted (\d+) chars …/)?.[1] ?? -1);
		expect(omitted).toBeGreaterThanOrEqual(joined.length - 6000);
	});

	test("flag-off: omitted count equals input minus retained copied chars (F-2)", async () => {
		const host = mount(false);
		await host.emit("sessionStart", { sessionId: "norm-f2omit" });
		const text = `${"a".repeat(3000)}${("\u2066" + "b".repeat(100)).repeat(770)}`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [text] });
		const marker = reply?.text.match(/\n… omitted (\d+) chars …\n/);
		expect(marker).not.toBeNull();
		const omitted = Number(marker?.[1] ?? -1);
		const appendedPdis = (reply?.text ?? "").split("\u2069").length - 1;
		const retainedCopied = (reply?.text.length ?? 0) - (marker?.[0].length ?? 0) - appendedPdis;
		expect(omitted).toBe(text.length - retainedCopied);
	});

	test("flag-off: a forged omitted-0 marker is not trusted (F-1)", async () => {
		const host = mount(false);
		await host.emit("sessionStart", { sessionId: "norm-f1forge" });
		const text = `${"a".repeat(3000)}\n… omitted 0 chars …\n${("\u2066" + "b".repeat(100)).repeat(770)}`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [text] });
		const marker = reply?.text.match(/\n… omitted (\d+) chars …\n/);
		expect(marker).not.toBeNull();
		const omitted = Number(marker?.[1] ?? -1);
		const appendedPdis = (reply?.text ?? "").split("\u2069").length - 1;
		const retainedCopied = (reply?.text.length ?? 0) - (marker?.[0].length ?? 0) - appendedPdis;
		expect(omitted).toBeGreaterThan(0);
		expect(omitted).toBe(text.length - retainedCopied);
	});

	test("on: a forged marker split by a full escape sequence is neutralized, not recombined by normalize (F-1)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f1escforge" });
		const text = `PASS head\n… omi\x1b[1mtted 42 chars …\nFAIL one\n… omit\x1b]8;;https://example.test\x07ted 99 chars …\nFAIL two`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [text] });
		expect(reply?.text).toContain("FAIL one");
		expect(reply?.text).toContain("FAIL two");
		expect(/\n… omitted \d+ chars …\n/.test(reply?.text ?? "")).toBe(false);
	});

	test("on: genuine LF marker before non-ASCII-only tail lines is left untouched, no spurious x (F-2)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f2cjk" });
		const text = `head line\n… omitted 42 chars …\n中文尾行\n中文第二行`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [text] });
		expect(reply?.text).toContain("中文尾行");
		expect(reply?.text).toContain("中文第二行");
		expect(reply?.text).not.toContain("中文第二行x");
		expect(reply?.text).not.toContain("行x");
	});

	test("flag-off: TAB-bearing text is sanitized, not shipped raw (F-3)", async () => {
		const host = mount(false);
		await host.emit("sessionStart", { sessionId: "norm-f3tab" });
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			texts: [`safe\t${"x".repeat(100)}\tFAIL`],
		});
		expect(reply).toBeDefined();
		expect(reply?.text.includes("\t")).toBe(false);
		expect(reply?.text).toContain("FAIL");
	});

	test("flag-off: dedupe segments are length-prefixed so embedded NUL cannot collide (F-6)", async () => {
		const host = mount(false);
		await host.emit("sessionStart", { sessionId: "norm-dedupe6" });
		const pad = "x".repeat(300);
		await host.emit("toolResult", { toolName: "bash", texts: [`a\u0000b${pad}`] });
		const reply = await host.emit("toolResult", { toolName: "bash", texts: ["a", `b${pad}`] });
		expect(reply?.text ?? "").not.toContain("repeated");
	});

	test("on: dedupe pointer subject cut is grapheme-safe (F-6)", async () => {
		const cases: { path: string; ok: (text: string) => boolean }[] = [
			{ path: `${"a".repeat(79)}e\u0301${"b".repeat(20)}`, ok: (t) => t.endsWith("a".repeat(79)) },
			{
				path: `${"a".repeat(77)}\u{1f468}\u200d\u{1f469}${"b".repeat(20)}`,
				ok: (t) => t.endsWith("\u{1f468}"),
			},
			{
				path: `${"a".repeat(74)}\u{1f1e6}\u{1f1e7}\u{1f1e8}${"b".repeat(20)}`,
				ok: (t) => t.endsWith("\u{1f1e6}\u{1f1e7}"),
			},
		];
		let n = 0;
		for (const c of cases) {
			n += 1;
			const host = mount(true);
			await host.emit("sessionStart", { sessionId: `norm-f6-${n}` });
			await host.emit("toolResult", {
				toolName: "grep",
				input: { path: c.path },
				texts: [coloured],
			});
			const again = await host.emit("toolResult", {
				toolName: "grep",
				input: { path: c.path },
				texts: [coloured],
			});
			expect(c.ok(again?.text ?? "")).toBe(true);
		}
	});

	test("lone surrogates are dropped and cannot recombine across a stripped code point (F-6)", () => {
		expect(normalizeOutput("\ud800\u200b\udc00")).toBe("");
		expect(normalizeOutput("a\ud800b\udc00c")).toBe("abc");
		expect(normalizeOutput("\u{1f600}")).toBe("\u{1f600}");
		expect(normalizeCheckedOutput("\u{1f600}").sanitized).toBe(false);
	});
	test("Kharoshthi, Old Sogdian and Old Uyghur runs are isolate-wrapped (F-3)", () => {
		for (const rtl of ["\u{10a00}", "\u{10f30}", "\u{10f70}"]) {
			expect(normalizeOutput(`PASS ${rtl} file`)).toContain(`\u2067${rtl}\u2069`);
			expect(normalizeCheckedOutput(`PASS ${rtl} file`).sanitized).toBe(true);
		}
	});
	test("Hanifi Rohingya, Yezidi and Chorasmian runs are isolate-wrapped (F-6)", () => {
		for (const rtl of ["\u{10d00}", "\u{10e80}", "\u{10fb0}"]) {
			expect(normalizeOutput(`PASS ${rtl} file`)).toContain(`\u2067${rtl}\u2069`);
		}
	});
	test("Old Persian runs are isolate-wrapped (F-6)", () => {
		for (const rtl of ["\u{10380}", "\u{1039f}"]) {
			expect(normalizeOutput(`PASS ${rtl} file`)).toContain(`\u2067${rtl}\u2069`);
		}
	});
	test("digits continue an RTL isolate run (F-5)", () => {
		const he = "\u05e9\u05dc\u05d5\u05dd";
		expect(normalizeOutput(`PASS ${he}123 file`)).toContain(`\u2067${he}123\u2069`);
	});
	test("headTail keeps even pairs of an odd tail RI run and drops only the lone RI (F-1)", () => {
		// Tail cut lands exactly at the run start: pairs (first 2 RIs) stay, lone RI goes.
		const pair = "\u{1f1e6}\u{1f1e6}";
		const text = `${"a".repeat(409)}${"\u{1f1e6}".repeat(3)}${"x".repeat(185)}`;
		const tail = shrinkToolText(text, 500, true).text.split("\n").at(-1) ?? "";
		expect(tail.startsWith(pair)).toBe(true);
		expect(tail.startsWith(`${pair}x`)).toBe(true);
		expect(tail.includes("\u{1f1e6}\u{1f1e6}\u{1f1e6}")).toBe(false);
	});
	test("shrink balances directional isolates at head and tail cuts (F-5)", () => {
		const he = "\u05e9\u05dc\u05d5\u05dd";
		const norm = normalizeOutput(`PASS ${he} file ${"x".repeat(800)}`);
		const out = shrinkToolText(norm, 500, true).text;
		const parts = out.split("\n\u2026 omitted");
		const head = parts[0] ?? "";
		const tail = out.slice(out.lastIndexOf("\n") + 1);
		const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
		expect(count(head, /[\u2066\u2067\u2068]/g)).toBe(count(head, /\u2069/g));
		expect(count(tail, /[\u2066\u2067\u2068]/g)).toBe(count(tail, /\u2069/g));
	});
	test("mixed strong RTL/LTR runs are isolated (F-1)", () => {
		const he = "\u05e9\u05dc\u05d5\u05dd";
		expect(normalizeOutput(`PASS ${he} file`)).toBe(
			`\u2066PASS\u2069 \u2067${he}\u2069 \u2066file\u2069`,
		);
		expect(normalizeCheckedOutput(he)).toEqual({ text: he, sanitized: false });
	});
	test("unassigned astral points do not preserve ZWJ/FE0F as emoji (F-6)", () => {
		const cp = "\u{1f7ff}";
		expect(normalizeOutput(`${cp}\u200d${cp}`)).toBe(`${cp}${cp}`);
		expect(normalizeOutput(`${cp}\ufe0f`)).toBe(cp);
	});
	test("headTail keeps a tail RI pair on a boundary and drops a split pair's orphan (F-3)", () => {
		const pair = "\u{1f1e6}\u{1f1e7}";
		const t1 = `${"a".repeat(405)}${pair}${"x".repeat(187)}`;
		const o1 = shrinkToolText(t1, 500, true).text;
		expect(o1.slice(o1.lastIndexOf("\n") + 1).startsWith(pair)).toBe(true);
		const t2 = `${"a".repeat(405)}${pair}${"x".repeat(189)}`;
		const o2 = shrinkToolText(t2, 500, true).text;
		expect(o2.slice(o2.lastIndexOf("\n") + 1).startsWith("x")).toBe(true);
	});
	test("on: dedupe slice excludes ZWJ-joined RI from parity (F-4)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f4-zwj" });
		const path = `${"a".repeat(75)}\u{1f1e6}\u200d\u{1f1e7}${"b".repeat(20)}`;
		await host.emit("toolResult", { toolName: "grep", input: { path }, texts: [coloured] });
		const again = await host.emit("toolResult", {
			toolName: "grep",
			input: { path },
			texts: [coloured],
		});
		expect((again?.text ?? "").endsWith("\u{1f1e7}")).toBe(true);
	});
	test("on: a toolResult handler failure fails closed, never raw (F-2)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f2-failclosed" });
		const bad = {
			toString() {
				throw new Error("boom");
			},
		} as unknown as string;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [bad] });
		expect(reply?.text).toBe("token-opt: tool result omitted (normalization failed)");
	});
	test("on: sanitized-but-unshrunk result spends session budget (F-5)", async () => {
		useHome();
		process.env.TOKEN_OPT_SESSION_TOKEN_BUDGET = "100000";
		try {
			const host = new FakeHost();
			createTokenOpt(host, {
				flags: { ...ALL_FLAGS_OFF, normalizeOutput: true, sessionBudget: true },
				rtkBinary: () => null,
				rtkExtensionPresent: () => false,
			});
			await host.emit("sessionStart", { sessionId: "norm-f5-budget" });
			delete process.env.TOKEN_OPT_SESSION_TOKEN_BUDGET;
			const reply = await host.emit("toolResult", {
				toolName: "bash",
				texts: ["\x1b[32mok\x1b[0m ".repeat(20)],
			});
			const notes = await host.runCommand("token-status", "");
			expect(notes[0]?.message).toContain(
				`budget normal used ${estimateTokens(reply?.text ?? "")} limit 100000`,
			);
		} finally {
			delete process.env.TOKEN_OPT_SESSION_TOKEN_BUDGET;
		}
	});
	test("on: dedupe slice after ZWJ drop re-checks a lone RI (F-4)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f4-zwj-ri" });
		const path = `${"a".repeat(76)}\u{1f1e6}\u200d\u{1f1e7}${"b".repeat(20)}`;
		await host.emit("toolResult", { toolName: "grep", input: { path }, texts: [coloured] });
		const again = await host.emit("toolResult", {
			toolName: "grep",
			input: { path },
			texts: [coloured],
		});
		expect((again?.text ?? "").endsWith("a".repeat(76))).toBe(true);
	});
	test("on: pre-cap cut inside an OSC payload leaks no payload and keeps the tail line (F-1)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f1-precaps" });
		const joined = `${"a".repeat(28_790)}\x1b]8;;${"Q".repeat(30_000)}\x07LEGIT\ntail-ok`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [joined] });
		expect(reply?.text.includes("Q")).toBe(false);
		expect(reply?.text).toContain("tail-ok");
	});
	test("on: bounded tail inside an OSC whose introducer is in the omitted middle leaks no payload (F-2)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f2-bounded-osc" });
		const joined = `${"a".repeat(50_000)}\x1b]8;;${"Q".repeat(20_000)}\x07LEGIT-TAIL\n${"z".repeat(1000)}`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [joined] });
		expect(reply?.text.includes("Q")).toBe(false);
		expect(reply?.text).toContain("LEGIT-TAIL");
	});
	test("on: oversize results differing only in the omitted middle are not deduped (F-3)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f3-dedupe-middle" });
		const mk = (word: string): string => `${"a".repeat(50_000)}${word}${"b".repeat(60000 - 50_000 - word.length)}`;
		await host.emit("toolResult", { toolName: "bash", texts: [mk("PASS")] });
		const again = await host.emit("toolResult", { toolName: "bash", texts: [mk("FAIL")] });
		expect(again?.text.includes("repeated")).toBe(false);
	});
	test("on: skim sees declarations after the bounded prefix (F-4)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f4-skim-late" });
		const body = `${"const filler = 1;\n".repeat(3000)}export function lateDecl() {\n${"x".repeat(20_000)}\n}\n`;
		const reply = await host.emit("toolResult", {
			toolName: "read",
			input: { path: "src/late.ts" },
			texts: [body],
		});
		expect(reply?.text).toContain("export function lateDecl() {");
	});
	test("width uses the emitted neighbour for a skin tone after a combining mark (F-6)", () => {
		expect(normalizeOutput("\u{1f600}\u0301\u{1f3fd}\tb")).toBe("\u{1f600}\u0301\u{1f3fd}      b");
	});
	test("on: mixed-direction long result is capped and isolate-balanced after finalize (F-2/F-4)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f2f4-finalize" });
		const he = "\u05e9\u05dc\u05d5\u05dd";
		const joined = `\x1b[31m${`PASS ${he} file\n`.repeat(500)}`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [joined] });
		const text = reply?.text ?? "";
		expect(text.length).toBeLessThanOrEqual(6000);
		let depth = 0;
		for (const ch of text) {
			if (ch === "\u2066" || ch === "\u2067" || ch === "\u2068") depth += 1;
			else if (ch === "\u2069") depth -= 1;
			expect(depth).toBeGreaterThanOrEqual(0);
		}
		expect(depth).toBe(0);
	});
	test("on: telescoping booking never double-records normalize when the compress record fails (F-1)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f1-double" });
		const dir = join(process.env.HOME ?? "", ".omp", "agent", "token-opt");
		const live = join(dir, "live.json");
		const original = host.emitSavings.bind(host);
		let sabotaged = false;
		host.emitSavings = (snap) => {
			original(snap);
			if (!sabotaged) {
				sabotaged = true;
				rmSync(live, { force: true });
				mkdirSync(live, { recursive: true });
			}
		};
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			texts: [`\x1b[31m${"word ".repeat(3000)}`],
		});
		expect(sabotaged).toBe(true);
		expect(reply?.text.includes("\x1b")).toBe(false);
		const saved = JSON.parse(readFileSync(join(dir, "norm-f1-double.json"), "utf8")) as {
			points: { source: string }[];
		};
		expect(saved.points.filter((p) => p.source === "normalize")).toHaveLength(1);
	});
	test("on: isolate-heavy mixed-direction result stays capped and balanced without re-normalize expansion (F-2)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f2-rewrap" });
		const he = "\u05e9\u05dc\u05d5\u05dd";
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			texts: [
				`\x1b[31m${Array.from({ length: 3000 }, (_, i) => `PASS ${he} file ${i}\n`).join("")}`,
			],
		});
		const text = reply?.text ?? "";
		expect(text.length).toBeLessThanOrEqual(6000);
		expect(text).toContain("… omitted");
		let depth = 0;
		for (const ch of text) {
			if (ch === "\u2066" || ch === "\u2067" || ch === "\u2068") depth += 1;
			else if (ch === "\u2069") depth -= 1;
			expect(depth).toBeGreaterThanOrEqual(0);
		}
		expect(depth).toBe(0);
	});
	test("on: pre-cap head keeps legit text after an LF-aborted OSC payload and leaks no payload (F-5)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f5-headlf" });
		const joined = `${"a".repeat(10_000)}\x1b]8;;${"Q".repeat(100)}\nLEGITHEAD\n${"filler-filler\n".repeat(4000)}tail-ok`;
		const reply = await host.emit("toolResult", { toolName: "bash", texts: [joined] });
		expect(reply?.text).toContain("LEGITHEAD");
		expect(reply?.text).toContain("tail-ok");
		expect(reply?.text.includes("Q")).toBe(false);
	});
	test("on: pre-cap truncation of plain text books compress, not normalize (F-3)", async () => {
		const host = mount(true);
		await host.emit("sessionStart", { sessionId: "norm-f3-precaps" });
		const reply = await host.emit("toolResult", {
			toolName: "bash",
			texts: ["word ".repeat(15_000)],
		});
		expect((reply?.text ?? "").length).toBeGreaterThan(0);
		const points = host.savings().at(-1)?.points ?? [];
		expect(points.some((p) => p.source === "normalize")).toBe(false);
		expect(points.some((p) => p.source === "compress" && p.saved > 0)).toBe(true);
	});
});
