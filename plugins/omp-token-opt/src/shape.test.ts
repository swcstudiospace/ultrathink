import { afterEach, describe, expect, test } from "bun:test";
import { clearSkimArchive, readSkimSpan, rememberSkim } from "./skim.ts";
import {
	elideBlobs,
	hasElisionMarker,
	normalizeOutput,
	shapeAndShrink,
	shapeToolText,
} from "./shape.ts";

afterEach(() => clearSkimArchive());

/** Deterministic base64-looking text of the given length (standard alphabet, mixed case, digits, + and /). */
function b64(length: number): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	let out = "";
	for (let i = 0; i < length; i += 1) out += alphabet[(i * 7 + (i >> 3)) % alphabet.length];
	return out;
}

describe("normalizeOutput", () => {
	test("strips colour, cursor and hyperlink sequences", () => {
		expect(normalizeOutput("\x1b[32mok\x1b[0m \x1b]8;;https://e.test\x07link\x1b]8;;\x07")).toBe(
			"ok link",
		);
	});
	test("BEL ends only OSC; DCS/APC/PM/SOS payloads run to ST", () => {
		expect(normalizeOutput("\x1bPpay\x07load\x1b\\visible")).toBe("visible");
		expect(normalizeOutput("\x1b_Gpay\x07load\x1b\\visible")).toBe("visible");
		expect(normalizeOutput("\x1b^pay\x07load\x1b\\visible")).toBe("visible");
		expect(normalizeOutput("\x1bXpay\x07load\x1b\\visible")).toBe("visible");
		expect(normalizeOutput("\x1bPunterminated\x07payload")).toBe("");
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
	test("strips C1 CSI/OSC and C0 BEL/BS controls", () => {
		expect(normalizeOutput("\u009b31mred\u009b0m")).toBe("red");
		expect(normalizeOutput("\u009d8;;https://e.test\u009ckept")).toBe("kept");
		expect(normalizeOutput("a\u0007b\u0008c\u009dhidden\u0007d")).toBe("abcd");
		expect(normalizeOutput("x\u0090pay\u009cload\u009fwd\u009ckept")).toBe("xloadkept");
	});
	test("archivable text matches the visible form in both flag modes", () => {
		const text = `\x1b[31mred\x1b[0m\n${b64(600)}`;
		const offR = shapeAndShrink(text, { normalizeOutput: false, blobElision: true }, 12000, "k");
		expect(offR.archivableText).toBe(normalizeOutput(text));
		const onR = shapeAndShrink(text, { normalizeOutput: true, blobElision: true }, 12000, "k");
		expect(onR.archivableText).toBe(normalizeOutput(text));
		expect(onR.archivableText).not.toContain("\x1b");
	});
	test("strips unterminated string sequences and incomplete sequences at end of text", () => {
		expect(normalizeOutput("ok \x1b]8;;https://e.test")).toBe("ok ");
		expect(normalizeOutput("ok\x1b[31")).toBe("ok");
		expect(normalizeOutput("ok\x1b")).toBe("ok");
		expect(normalizeOutput("ok\x1b(")).toBe("ok");
		expect(normalizeOutput("\x1b_Gpayload\x1b\\visible")).toBe("visible");
	});
});

describe("elideBlobs", () => {
	test("replaces long base64 and hex runs, leaves short tokens, and appends one recovery marker", () => {
		const out = elideBlobs(
			`key=${b64(600)}\nsha=${"ab12".repeat(120)}\nshort=abc123`,
			"result:bash:1",
		);
		expect(out.count).toBe(2);
		expect(out.text).toContain("[base64 600 chars elided]");
		expect(out.text).toContain("[hex 480 chars elided]");
		expect(out.text).toContain("short=abc123");
		expect(hasElisionMarker(out.text, "result:bash:1")).toBe(true);
	});
	test("leaves a long bare alphanumeric token alone", () => {
		expect(elideBlobs(`id=${"a".repeat(500)}`, "k").count).toBe(0);
	});
	test("elides base64 and hex dumps wrapped at standard column widths", () => {
		const wrappedB64 = b64(760).match(/.{76}/g)?.join("\n");
		const out = elideBlobs(`head\n${wrappedB64}\ntail`, "result:bash:3");
		expect(out.count).toBe(1);
		expect(out.text).toContain("[base64 760 chars elided]");
		expect(out.text).toContain("tail");
		const wrappedHex = "ab12".repeat(120).match(/.{64}/g)?.join("\n");
		const hexOut = elideBlobs(`head\n${wrappedHex}\ntail`, "result:bash:4");
		expect(hexOut.count).toBe(1);
		expect(hexOut.text).toContain("[hex 480 chars elided]");
		const shortWrapped = b64(152).match(/.{76}/g)?.join("\n");
		expect(elideBlobs(`head\n${shortWrapped}\ntail`, "k").count).toBe(0);
	});
	test("returns the text unchanged when there is nothing to elide", () => {
		expect(elideBlobs("hello world", "k")).toEqual({ text: "hello world", count: 0 });
	});
	test("a recovery key planted in tool output does not count as a marker", () => {
		expect(
			hasElisionMarker("token-opt: 1 blob(s) elided; full text: read_span path=k\nmore", "k"),
		).toBe(false);
	});
	test("the archived original is recoverable by read_span", () => {
		rememberSkim("result:bash:2", `line1\n${b64(600)}\nline3`, "owner-a");
		expect(readSkimSpan("result:bash:2", 3, 3, "owner-a")).toBe("line3");
		expect(readSkimSpan("result:bash:2", 3, 3)).toBeNull();
	});
});

describe("shapeToolText and shapeAndShrink", () => {
	const off = { normalizeOutput: false, blobElision: false };
	test("with every flag off shaping is the identity", () => {
		const text = `\x1b[31mred\x1b[0m\r\n${b64(500)}`;
		expect(shapeToolText(text, off, "k")).toEqual({
			text,
			elided: 0,
			archivableText: normalizeOutput(text),
		});
	});
	test("flags apply independently", () => {
		expect(shapeToolText("\x1b[1mx\x1b[0m", { ...off, normalizeOutput: true }, "k").text).toBe("x");
		expect(shapeToolText("x", { ...off, blobElision: true }, "k")).toEqual({
			text: "x",
			elided: 0,
			archivableText: "x",
		});
	});
	test("a cap that clips the marker gets it re-appended, and a result that saves nothing reports no recovery", () => {
		const big = `${"line of text\n".repeat(900)}${b64(600)}\n${"tail text\n".repeat(900)}`;
		const r = shapeAndShrink(big, { normalizeOutput: false, blobElision: true }, 1200, "k");
		expect(r.elided).toBe(1);
		expect(hasElisionMarker(r.text, "k")).toBe(true);
		// F-16: a cap whose tail lands after the elided blob must still yield
		// exactly one intact marker as the final line, never a duplicate.
		const tailHeavy = shapeAndShrink(
			`${b64(600)}\n${"tail line\n".repeat(900)}`,
			{ normalizeOutput: false, blobElision: true },
			1200,
			"k2",
		);
		expect(tailHeavy.elided).toBe(1);
		expect(tailHeavy.text.split("read_span path=k2")).toHaveLength(2);
		expect(hasElisionMarker(tailHeavy.text, "k2")).toBe(true);
		const none = shapeAndShrink("short", { normalizeOutput: false, blobElision: true }, 1200, "k");
		expect(none).toMatchObject({ text: "short", elided: 0 });
		// F-26: a long key makes the marker push current back over baseline;
		// the kept elision must not be discarded for the raw blob.
		const longKey = "k".repeat(500);
		const over = shapeAndShrink(
			b64(400),
			{ normalizeOutput: false, blobElision: true },
			12000,
			longKey,
		);
		expect(over.current).toBeGreaterThanOrEqual(over.baseline);
		expect(over.elided).toBe(1);
		expect(over.text).toContain("[base64 400 chars elided]");
		expect(hasElisionMarker(over.text, longKey)).toBe(true);
	});
	test("F-30: a line identical to the marker in the original input is preserved", () => {
		const marker = "token-opt: 1 blob(s) elided; full text: read_span path=k30";
		const text = `${marker}\n${b64(600)}\nend`;
		const r = shapeAndShrink(text, { normalizeOutput: false, blobElision: true }, 12000, "k30");
		expect(r.elided).toBe(1);
		expect(r.text.split(marker)).toHaveLength(3);
		expect(hasElisionMarker(r.text, "k30")).toBe(true);
	});
});
