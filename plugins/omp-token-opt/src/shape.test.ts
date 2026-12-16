import { afterEach, describe, expect, test } from "bun:test";
import { clearSkimArchive, readSkimSpan, rememberSkim, skimSource } from "./skim.ts";
import { elideBlobs, normalizeOutput, shapeToolText } from "./shape.ts";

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

describe("skimSource extended", () => {
	const md = `# Title\n\n${"prose line\n".repeat(1500)}\n## Section\nmore\n`;
	test("markdown is untouched by default and skimmed to headings when enabled", () => {
		expect(skimSource(md, "docs/a.md")).toBe(md);
		const skimmed = skimSource(md, "docs/a.md", true);
		expect(skimmed.startsWith("# Title\n## Section")).toBe(true);
		expect(skimmed).toContain("token-opt: skimmed");
	});
	test("json keeps top-level keys; yaml keeps top-level keys", () => {
		const json = `{\n${Array.from({ length: 400 }, (_, i) => `  "key${i}": {\n    "nested": "${"v".repeat(30)}"\n  }`).join(",\n")}\n}`;
		expect(skimSource(json, "a.json", true).split("\n")[0]).toBe('  "key0": {');
		const yaml = Array.from({ length: 600 }, (_, i) => `top${i}:\n  child: ${"v".repeat(25)}`).join(
			"\n",
		);
		expect(skimSource(yaml, "a.yaml", true).split("\n")[0]).toBe("top0:");
	});
});
