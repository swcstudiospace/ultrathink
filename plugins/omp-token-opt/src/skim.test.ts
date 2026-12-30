import { afterEach, describe, expect, test } from "bun:test";
import { createTokenOpt } from "./core.ts";
import { ALL_FLAGS_OFF } from "./flags.ts";
import { FakeHost } from "./host/fake-host.ts";
import { drainCleanups, useHome } from "./index-test-helpers.ts";
import { SkimArchive, skimSource } from "./skim.ts";

describe("skimSource", () => {
	test("keeps an export line and drops a long body", () => {
		const body = `${"const hidden = 1;\n".repeat(400)}export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		expect(body.length).toBeGreaterThan(12_000);
		const out = skimSource(body, "src/kept.ts");
		expect(out).toContain("export function kept() {");
		expect(out).not.toContain("const hidden");
		expect(out).not.toContain("x".repeat(100));
		expect(out).toMatch(/token-opt: skimmed \d+ chars$/);
		expect(out.length).toBeLessThan(body.length);
	});

	test("returns the original text when no signature lines exist", () => {
		const body = `${"const hidden = 1;\n".repeat(800)}`;
		expect(body.length).toBeGreaterThan(12_000);
		expect(skimSource(body, "src/only-const.ts")).toBe(body);
	});

	test("does not skim markdown, diffs, or hashline text", () => {
		const md = `# title\n${"y".repeat(13_000)}\n`;
		expect(skimSource(md, "README.md")).toBe(md);
		const diff = `diff --git a/src/a.ts b/src/a.ts\n${"z".repeat(13_000)}\n`;
		expect(skimSource(diff, "src/a.ts")).toBe(diff);
		const hashline = `[src/a.ts#AB12]\n${"q".repeat(13_000)}\n`;
		expect(skimSource(hashline, "src/a.ts")).toBe(hashline);
		const ranged = `export const a = 1;\n${"n".repeat(13_000)}\n`;
		expect(skimSource(ranged, "src/a.ts:1-40")).toBe(ranged);
	});

	test("keeps at most 8 original bodies and returns a bounded span", () => {
		const archive = new SkimArchive();
		for (let i = 0; i < 9; i++)
			archive.remember(`src/f${i}.ts`, `export const n${i} = 1;\n${"z".repeat(20)}\n`);
		expect(archive.size).toBe(8);
		expect(archive.read("src/f0.ts", 1, 1)).toBeNull();
		expect(archive.read("src/f8.ts", 1, 1)).toBe("export const n8 = 1;");
		expect(archive.read("src/f8.ts", 1, 400)?.split("\n").length).toBeLessThanOrEqual(200);
	});
});

describe("SkimArchive.read matches the split-based reference", () => {
	const reference = (body: string, start: number, end: number) =>
		body
			.split("\n")
			.slice(start - 1, Math.min(end, start + 199))
			.join("\n");
	const bodies = ["", "a", "a\n", "a\nb", "a\nb\n", "\n\n", `${"x\n".repeat(450)}tail`];
	test("agrees on empty, trailing-newline and long bodies for in-range, past-end and capped spans", () => {
		for (const body of bodies) {
			const archive = new SkimArchive();
			archive.remember("src/ref.ts", body);
			for (const [start, end] of [
				[1, 1],
				[1, 2],
				[2, 3],
				[1, 500],
				[3, 3],
				[300, 600],
				[449, 460],
				[451, 460],
				[900, 901],
			] as const) {
				expect(archive.read("src/ref.ts", start, end)).toBe(reference(body, start, end));
			}
		}
	});
});

describe("SkimArchive.read bounds", () => {
	test("a valid integer span cannot return more than 200 lines", () => {
		const archive = new SkimArchive();
		archive.remember("src/big.ts", Array.from({ length: 1000 }, (_, i) => `l${i}`).join("\n"));
		for (const [start, end] of [
			[1, 900],
			[5, 900],
			[300, 600],
		] as const) {
			const out = archive.read("src/big.ts", start, end);
			expect((out ?? "").split("\n").length).toBeLessThanOrEqual(200);
		}
	});

	test("a negative, fractional or reversed bound returns nothing instead of a whole-body slice", () => {
		const archive = new SkimArchive();
		archive.remember("src/big.ts", Array.from({ length: 250 }, (_, i) => `l${i}`).join("\n"));
		for (const [start, end] of [
			[1, -1],
			[5, -2],
			[1.5, 900],
			[1, 2.5],
			[-3, 900],
			[0, 10],
			[10, 5],
			[1, Number.NaN],
		] as const) {
			expect(archive.read("src/big.ts", start, end)).toBe("");
		}
	});
});

describe("skim archive per session", () => {
	afterEach(drainCleanups);

	test("a second session in the same process neither wipes nor evicts the first one's archive", async () => {
		useHome();
		const mountCore = () => {
			const host = new FakeHost();
			createTokenOpt(host, {
				flags: ALL_FLAGS_OFF,
				rtkBinary: () => null,
				rtkExtensionPresent: () => false,
			});
			return host;
		};
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		const read = (host: FakeHost, path: string) =>
			host.emit("toolResult", { toolName: "read", input: { path }, texts: [body] });
		const parent = mountCore();
		await parent.emit("sessionStart", { sessionId: "skim-parent" });
		await read(parent, "src/parent.ts");
		const child = mountCore();
		await child.emit("sessionStart", { sessionId: "skim-child" });
		for (let i = 0; i < 8; i += 1) await read(child, `src/child${i}.ts`);
		const span = await parent.callTool("read_span", { path: "src/parent.ts", start: 1, end: 1 });
		expect(span.content[0]?.text).toBe("export function kept() {");
	});
});
