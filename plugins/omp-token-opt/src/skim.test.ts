import { describe, expect, test } from "bun:test";
import {
	clearSkimArchive,
	liveSkimKeys,
	readSkimSpan,
	rememberSkim,
	skimArchiveSize,
	skimSpanReachesEnd,
	skimSource,
} from "./skim.ts";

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

	test("the archive is bounded in total across owners that never clear", () => {
		clearSkimArchive();
		for (let i = 0; i < 70; i++) rememberSkim(`src/g${i}.ts`, `body${i}`, `owner-${i}`);
		expect(skimArchiveSize()).toBeLessThanOrEqual(64);
		expect(readSkimSpan("src/g0.ts", 1, 1, "owner-0")).toBeNull();
		expect(readSkimSpan("src/g69.ts", 1, 1, "owner-69")).toBe("body69");
		clearSkimArchive();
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
		clearSkimArchive();
		for (let i = 0; i < 9; i++)
			rememberSkim(`src/f${i}.ts`, `export const n${i} = 1;\n${"z".repeat(20)}\n`, "cap-owner");
		expect(skimArchiveSize()).toBe(8);
		expect(readSkimSpan("src/f0.ts", 1, 1, "cap-owner")).toBeNull();
		expect(readSkimSpan("src/f8.ts", 1, 1, "cap-owner")).toBe("export const n8 = 1;");
		expect(readSkimSpan("src/f8.ts", 1, 400, "cap-owner")?.split("\n").length).toBeLessThanOrEqual(
			200,
		);
		clearSkimArchive();
	});
});

describe("skim archive ownership", () => {
	test("archived bodies are normalized at write time regardless of caller (F-14)", () => {
		clearSkimArchive();
		rememberSkim("src/raw.ts", `\x1b_Gsecret\x1b\\visible\nline2`, "norm-owner");
		expect(readSkimSpan("src/raw.ts", 1, 2, "norm-owner")).toBe("visible\nline2");
		clearSkimArchive();
	});
	test("an entry is only served to its owning instance+session", () => {
		clearSkimArchive();
		rememberSkim("result:x:1", "secret-body", "instance-a:session-1");
		expect(readSkimSpan("result:x:1", 1, 1, "instance-a:session-1")).toBe("secret-body");
		expect(readSkimSpan("result:x:1", 1, 1, "instance-b:session-1")).toBeNull();
		expect(readSkimSpan("result:x:1", 1, 1, "instance-a:session-2")).toBeNull();
		expect(readSkimSpan("result:x:1", 1, 1)).toBeNull();
		expect(readSkimSpan("result:x:1", 1, 1, "")).toBeNull();
		clearSkimArchive();
	});
	test("missing owner fails closed and owners neither overwrite nor evict each other", () => {
		clearSkimArchive();
		rememberSkim("src/shared.ts", "a-body", "owner-a");
		rememberSkim("src/shared.ts", "b-body", "owner-b");
		rememberSkim("src/noowner.ts", "unscoped");
		expect(readSkimSpan("src/shared.ts", 1, 1, "owner-a")).toBe("a-body");
		expect(readSkimSpan("src/shared.ts", 1, 1, "owner-b")).toBe("b-body");
		expect(readSkimSpan("src/noowner.ts", 1, 1, "owner-a")).toBeNull();
		expect(readSkimSpan("src/shared.ts", 1, 1)).toBeNull();
		for (let i = 0; i < 9; i++) rememberSkim(`src/b${i}.ts`, `b${i}`, "owner-b");
		expect(readSkimSpan("src/shared.ts", 1, 1, "owner-a")).toBe("a-body");
		clearSkimArchive();
	});
});

describe("readSkimSpan matches the split-based reference", () => {
	const reference = (body: string, start: number, end: number) =>
		body
			.split("\n")
			.slice(start - 1, Math.min(end, start + 199))
			.join("\n");
	const bodies = ["", "a", "a\n", "a\nb", "a\nb\n", "\n\n", `${"x\n".repeat(450)}tail`];
	test("agrees on empty, trailing-newline and long bodies for in-range, past-end and capped spans", () => {
		for (const body of bodies) {
			clearSkimArchive();
			rememberSkim("src/ref.ts", body, "ref-owner");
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
				expect(readSkimSpan("src/ref.ts", start, end, "ref-owner")).toBe(
					reference(body, start, end),
				);
			}
		}
	});
});

describe("readSkimSpan bounds", () => {
	test("a valid integer span cannot return more than 200 lines", () => {
		clearSkimArchive();
		rememberSkim(
			"src/big.ts",
			Array.from({ length: 1000 }, (_, i) => `l${i}`).join("\n"),
			"bounds-owner",
		);
		for (const [start, end] of [
			[1, 900],
			[5, 900],
			[300, 600],
		] as const) {
			const out = readSkimSpan("src/big.ts", start, end, "bounds-owner");
			expect((out ?? "").split("\n").length).toBeLessThanOrEqual(200);
		}
	});

	test("skimSpanReachesEnd only at the final window; liveSkimKeys reflects eviction (F-19/F-20)", () => {
		clearSkimArchive();
		rememberSkim(
			"src/big.ts",
			Array.from({ length: 250 }, (_, i) => `l${i}`).join("\n"),
			"pages-owner",
		);
		expect(liveSkimKeys("pages-owner")).toEqual(["src/big.ts"]);
		expect(skimSpanReachesEnd("src/big.ts", 1, 200, "pages-owner")).toBe(false);
		expect(skimSpanReachesEnd("src/big.ts", 201, 250, "pages-owner")).toBe(true);
		expect(skimSpanReachesEnd("src/big.ts", 10, 5, "pages-owner")).toBe(false);
		expect(skimSpanReachesEnd("src/big.ts", 1, 250, "other-owner")).toBe(false);
		for (let i = 0; i < 9; i++) rememberSkim(`src/e${i}.ts`, `b${i}`, "pages-owner");
		expect(liveSkimKeys("pages-owner")).not.toContain("src/big.ts");
		clearSkimArchive();
	});

	test("a negative, fractional or reversed bound returns nothing instead of a whole-body slice", () => {
		clearSkimArchive();
		rememberSkim(
			"src/big.ts",
			Array.from({ length: 250 }, (_, i) => `l${i}`).join("\n"),
			"bounds-owner",
		);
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
			expect(readSkimSpan("src/big.ts", start, end, "bounds-owner")).toBe("");
		}
	});
});
