import { afterEach, describe, expect, test } from "bun:test";
import { clearSkimArchive, readSkimSpan, rememberSkim } from "./skim.ts";
import { elideBlobs, normalizeOutput, shapeAndShrink, shapeToolText } from "./shape.ts";

afterEach(() => clearSkimArchive());

describe("normalizeOutput", () => {
	test("strips ANSI colour, keeps the last carriage-return frame, trims trailing blanks", () => {
		const text = "\x1b[32mok\x1b[0m   \nprogress 10%\rprogress 55%\rprogress 100%\ndone\t\n";
		expect(normalizeOutput(text)).toBe("ok\nprogress 100%\ndone\n");
	});
	test("normalises CRLF and caps blank-line runs without touching content", () => {
		expect(normalizeOutput("a\r\n\r\n\r\n\r\n\r\nb")).toBe("a\n\n\nb");
		expect(normalizeOutput("plain text")).toBe("plain text");
	});
});

describe("elideBlobs", () => {
	test("replaces long base64 and hex runs with a recoverable marker, and leaves short tokens alone", () => {
		const b64 = "QUJD".repeat(150);
		const hex = "ab12".repeat(120);
		const out = elideBlobs(`key=${b64}\nsha=${hex}\nshort=abc123`, "result:bash:1");
		expect(out.count).toBe(2);
		expect(out.text).toContain("[base64 600 chars elided]");
		expect(out.text).toContain("[hex 480 chars elided]");
		expect(out.text).toContain("short=abc123");
		expect(out.text).toContain("read_span path=result:bash:1");
	});
	test("returns the text unchanged when there is nothing to elide", () => {
		expect(elideBlobs("hello world", "k")).toEqual({ text: "hello world", count: 0 });
	});
	test("the archived original is recoverable by read_span", () => {
		const original = `line1\n${"QUJD".repeat(150)}\nline3`;
		rememberSkim("result:bash:2", original);
		expect(readSkimSpan("result:bash:2", 3, 3)).toBe("line3");
	});
});

describe("shapeToolText", () => {
	const off = { normalizeOutput: false, blobElision: false };
	test("with every flag off it is the identity", () => {
		const text = `\x1b[31mred\x1b[0m\r\n${"QUJD".repeat(200)}`;
		expect(shapeToolText(text, off, "k")).toEqual({ text, elided: 0 });
	});
	test("flags apply independently", () => {
		expect(shapeToolText("\x1b[1mx\x1b[0m", { ...off, normalizeOutput: true }, "k").text).toBe("x");
		expect(shapeToolText("x", { ...off, blobElision: true }, "k")).toEqual({
			text: "x",
			elided: 0,
		});
	});
});

describe("review regressions", () => {
	test("normalizeOutput strips OSC hyperlinks/titles and other ESC sequences", () => {
		const text =
			"\x1b]0;Title\x07\x1b]8;;https://example.com\x07link\x1b]8;;\x07\x1b(B\x1b7plain\x1b[0m";
		expect(normalizeOutput(text)).toBe("linkplain");
	});
	test("elideBlobs covers wrapped 76-column and base64url blobs", () => {
		const line = "QUJD".repeat(19); // 76 chars
		const wrapped = Array.from({ length: 8 }, () => line).join("\n");
		const urlSafe = "ab-_".repeat(150);
		const out = elideBlobs(`head\n${wrapped}\nmid=${urlSafe}\ntail`, "k2");
		expect(out.count).toBe(2);
		expect(out.text).toContain("[base64 608 chars elided]");
		expect(out.text).toContain("[base64 600 chars elided]");
	});
	test("shapeAndShrink re-appends the recovery marker when the cap clips it", () => {
		const text = `payload\n${"QUJD".repeat(300)}\n${"filler line\n".repeat(40)}end`;
		const out = shapeAndShrink(
			text,
			{ normalizeOutput: false, blobElision: true },
			80,
			"result:bash:99",
		);
		expect(out.elided).toBeGreaterThan(0);
		expect(out.text).toContain("read_span path=result:bash:99");
	});
});
