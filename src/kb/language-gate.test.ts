// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { spawnSync } from "node:child_process";
import { describe, expect, test } from "bun:test";
import {
	existsSync,
	chmodSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	countCjk,
	evaluateGate,
	moveNoOverwrite,
	parseArgs,
	proseOf,
	quarantinePages,
	scanPage,
	scanStore,
} from "./language-gate.ts";

const CHINESE_PROSE = "# 仓库概述\n\n这个模块负责处理所有的同步任务，并保证数据的一致性。\n";
const ENGLISH_PAGE =
	"# Repository Overview\n\nThis module handles every sync task and keeps the data consistent.\n";
const QUOTED_ONLY =
	"# Overview\n\nThe generator is named `仓库生成器` in its own banner.\n\n```text\n仓库目录生成\n```\n";

function fixtureStore(): string {
	const root = mkdtempSync(join(tmpdir(), "kb-language-gate-"));
	mkdirSync(join(root, "proj-a"), { recursive: true });
	mkdirSync(join(root, "proj-b"), { recursive: true });
	writeFileSync(join(root, "proj-a", "overview.md"), ENGLISH_PAGE);
	writeFileSync(join(root, "proj-b", "overview.md"), CHINESE_PROSE);
	writeFileSync(join(root, "proj-b", "quoted.md"), QUOTED_ONLY);
	return root;
}

describe("countCjk", () => {
	test("counts Han characters and ignores English prose", () => {
		expect(countCjk("同步任务")).toBe(4);
		expect(countCjk(ENGLISH_PAGE)).toBe(0);
	});
});

describe("proseOf", () => {
	test("strips fenced blocks and inline code, keeps prose", () => {
		const prose = proseOf(QUOTED_ONLY);
		expect(countCjk(prose)).toBe(0);
		expect(prose).toContain("The generator is named");
	});
});

describe("scanPage", () => {
	test("a deliberately Chinese page fails on prose CJK", () => {
		const scan = scanPage(CHINESE_PROSE, "proj-b/overview.md");
		expect(scan.cjkProse).toBeGreaterThan(0);
		expect(scan.project).toBe("proj-b");
	});

	test("CJK inside quoted spans is exempt, not prose", () => {
		const scan = scanPage(QUOTED_ONLY, "proj-b/quoted.md");
		expect(scan.cjkProse).toBe(0);
		expect(scan.cjkQuoted).toBeGreaterThan(0);
	});
});

describe("the gate over a store", () => {
	test("withholds the Chinese page and then passes", () => {
		const root = fixtureStore();
		const quarantineDir = mkdtempSync(join(tmpdir(), "kb-language-gate-quarantine-"));
		try {
			const first = evaluateGate(scanStore(root));
			expect(first.pass).toBe(false);
			expect(first.failing.map((f) => f.path)).toEqual(["proj-b/overview.md"]);
			const moved = quarantinePages(root, first.failing, quarantineDir);
			expect(moved).toEqual(["proj-b/overview.md"]);
			expect(existsSync(join(quarantineDir, "proj-b", "overview.md"))).toBe(true);
			expect(existsSync(join(root, "proj-b", "overview.md"))).toBe(false);
			expect(evaluateGate(scanStore(root)).pass).toBe(true);
		} finally {
			rmSync(quarantineDir, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("countCjk ranges", () => {
	test("counts extension and halfwidth characters", () => {
		expect(countCjk("\u{2A700}")).toBe(1);
		expect(countCjk("\u{30000}")).toBe(1);
		expect(countCjk("\u{31350}")).toBe(1);
		expect(countCjk("\u{323AF}")).toBe(1);
		expect(countCjk("\uFF71")).toBe(1);
		expect(countCjk("\uFF9E")).toBe(1);
		expect(countCjk("\uFF9F")).toBe(1);
	});
});

describe("proseOf edge cases", () => {
	test("multi-backtick, multi-line spans, long/unclosed/indented fences are exempt", () => {
		expect(countCjk(proseOf("a ``code `x` 仓库`` b"))).toBe(0);
		expect(countCjk(proseOf("a `one\n仓库\ntwo` b"))).toBe(0);
		expect(countCjk(proseOf("```\n仓库\n````\nplain"))).toBe(0);
		expect(countCjk(proseOf("```\n仓库\nplain"))).toBe(0);
		expect(countCjk(proseOf("  - item\n  ```\n  仓库\n  ```\nplain"))).toBe(0);
		expect(countCjk(proseOf("   ```\n仓库\n   ```\nplain"))).toBe(0);
		expect(countCjk(proseOf("~~~text\n仓库 `x`\n~~~"))).toBe(0);
	});
	test("fences need <=3-space indent and a closing fence of the opening char", () => {
		// >=4-space indent is not a fence: following prose still counts.
		expect(countCjk(proseOf("    ```\n仓库"))).toBe(2);
		expect(countCjk(proseOf("```\n仓库\n    ```\n```\n仓库"))).toBe(2);
		// A tilde run does not close a backtick fence (and vice versa).
		expect(countCjk(proseOf("```\n仓库\n~~~\n```\n仓库"))).toBe(2);
	});
	test("unmatched backtick and info-with-backtick fence are not code", () => {
		expect(countCjk(proseOf("a ` 仓库"))).toBe(2);
		expect(countCjk(proseOf("```bad`info\n仓库"))).toBe(2);
		// A longer closing run does not close a shorter opener (exact-run rule).
		expect(countCjk(proseOf("a `仓库`` b"))).toBe(2);
		expect(countCjk(proseOf("a ``仓库` b"))).toBe(2);
	});
	test("link destinations/titles, autolinks and tags are not prose; bare quotes are", () => {
		expect(countCjk(proseOf('[Overview](/wiki/仓库/overview.md "标题仓库")'))).toBe(0);
		expect(countCjk(proseOf("<https://example.com/仓库>"))).toBe(0);
		expect(countCjk(proseOf('<!-- 仓库 --><span title="仓库">ok</span>'))).toBe(0);
		expect(countCjk(proseOf('The "仓库" file'))).toBe(2);
		expect(countCjk(proseOf("[仓库](/x.md)"))).toBe(2);
		// Bare <…> spans are prose comparisons, not autolinks.
		expect(countCjk(proseOf("a <仓库> b"))).toBe(2);
		expect(countCjk(proseOf("x < 仓库 > y"))).toBe(2);
	});
});

describe("parseArgs", () => {
	test("rejects missing --quarantine value, unknown options and extra positionals", () => {
		expect(() => parseArgs(["store", "--quarantine"])).toThrow();
		expect(() => parseArgs(["store", "--quarantine", "--json"])).toThrow();
		expect(() => parseArgs(["store", "--bogus"])).toThrow();
		expect(() => parseArgs(["a", "b"])).toThrow();
		expect(parseArgs(["store", "--quarantine", "q", "--json"])).toEqual({
			root: "store",
			quarantineDir: "q",
			json: true,
		});
		// Equals form accepts a value starting with "--"; "--" ends options.
		expect(parseArgs(["store", "--quarantine=--foo"])).toEqual({
			root: "store",
			quarantineDir: "--foo",
			json: false,
		});
		expect(() => parseArgs(["store", "--quarantine="])).toThrow();
		expect(parseArgs(["--", "--weird-store"])).toEqual({
			root: "--weird-store",
			quarantineDir: null,
			json: false,
		});
	});
});

describe("scanStore symlinks and quarantine safety", () => {
	test("does not follow symlinked files/dirs or loops", () => {
		const root = fixtureStore();
		const outside = mkdtempSync(join(tmpdir(), "kb-language-gate-outside-"));
		try {
			writeFileSync(join(outside, "evil.md"), CHINESE_PROSE);
			symlinkSync(join(outside, "evil.md"), join(root, "proj-a", "evil.md"));
			symlinkSync(outside, join(root, "proj-a", "linked-dir"));
			symlinkSync(root, join(root, "proj-a", "loop"));
			expect(scanStore(root).map((s) => s.path)).not.toContain("proj-a/evil.md");
			expect(scanStore(root).some((s) => s.path.includes("linked-dir"))).toBe(false);
		} finally {
			rmSync(outside, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("rejects traversal/absolute paths, refuses overwrite, continues after failures", () => {
		const root = fixtureStore();
		const quarantineDir = mkdtempSync(join(tmpdir(), "kb-language-gate-quarantine-"));
		try {
			const errors: string[] = [];
			const onError = (p: string) => errors.push(p);
			mkdirSync(join(quarantineDir, "proj-b"), { recursive: true });
			writeFileSync(join(quarantineDir, "proj-b", "exists.md"), "sentinel");
			writeFileSync(join(root, "proj-b", "exists.md"), CHINESE_PROSE);
			const scans = [
				scanPage("x", "../evil.md"),
				scanPage("x", "/tmp/evil.md"),
				scanPage("x", "proj-b/exists.md"),
				scanPage("x", "proj-b/overview.md"),
			];
			const moved = quarantinePages(root, scans, quarantineDir, onError);
			expect(moved).toEqual(["proj-b/overview.md"]);
			expect(errors).toEqual(["../evil.md", "/tmp/evil.md", "proj-b/exists.md"]);
			expect(readFileSync(join(quarantineDir, "proj-b", "exists.md"), "utf8")).toBe("sentinel");
			expect(existsSync(join(root, "proj-b", "exists.md"))).toBe(true);
		} finally {
			rmSync(quarantineDir, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("refuses to quarantine a symlinked page", () => {
		const root = fixtureStore();
		const quarantineDir = mkdtempSync(join(tmpdir(), "kb-language-gate-quarantine-"));
		try {
			symlinkSync(join(root, "proj-a", "overview.md"), join(root, "proj-b", "link.md"));
			const errors: string[] = [];
			const moved = quarantinePages(root, [scanPage("x", "proj-b/link.md")], quarantineDir, (p) =>
				errors.push(p),
			);
			expect(moved).toEqual([]);
			expect(errors).toEqual(["proj-b/link.md"]);
		} finally {
			rmSync(quarantineDir, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("review regressions F1-F8", () => {
	test("F1 escaped, comment/tag and cross-paragraph backticks do not exempt prose", () => {
		expect(countCjk(proseOf("\\`仓库\\`"))).toBe(2);
		expect(countCjk(proseOf("<!-- ` --> 仓库 `x`"))).toBe(2);
		expect(countCjk(proseOf('<span title="`">仓库</span>'))).toBe(2);
		expect(countCjk(proseOf("`code\n\n仓库 `"))).toBe(2);
		expect(countCjk(proseOf("`code 仓库` plain"))).toBe(0);
	});
	test("F2 numeric character references decode to CJK prose", () => {
		expect(countCjk(proseOf("&#x4ED3;&#20179;"))).toBe(2);
		expect(countCjk(proseOf("`&#x4ED3;`"))).toBe(0);
	});
	test("F3 omitted CJK blocks count", () => {
		for (const ch of ["\u3002", "\u3105", "\u3131", "\u31A0", "\u31C0", "\u3200"])
			expect(countCjk(ch)).toBe(1);
	});
	test("F4 invalid reference definition is prose; img alt is prose", () => {
		expect(countCjk(proseOf("[a]: /url 仓库 words"))).toBe(2);
		expect(countCjk(proseOf('[a]: /url "title"'))).toBe(0);
		expect(countCjk(proseOf('<img alt="仓库" src="/x.png">'))).toBe(2);
		expect(countCjk(proseOf('<span title="仓库">ok</span>'))).toBe(0);
	});
	test("F5/F6 symlinked quarantine subdir is refused and creates nothing outside", () => {
		const root = fixtureStore();
		const quarantineDir = mkdtempSync(join(tmpdir(), "kb-language-gate-q-"));
		const outside = mkdtempSync(join(tmpdir(), "kb-language-gate-out-"));
		try {
			mkdirSync(join(root, "proj-b", "link", "sub"), { recursive: true });
			writeFileSync(join(root, "proj-b", "link", "sub", "evil.md"), CHINESE_PROSE);
			symlinkSync(outside, join(quarantineDir, "proj-b"));
			const errors: string[] = [];
			const moved = quarantinePages(
				root,
				[scanPage("x", "proj-b/link/sub/evil.md")],
				quarantineDir,
				(p) => errors.push(p),
			);
			expect(moved).toEqual([]);
			expect(errors).toEqual(["proj-b/link/sub/evil.md"]);
			expect(existsSync(join(outside, "link"))).toBe(false);
			expect(existsSync(join(root, "proj-b", "link", "sub", "evil.md"))).toBe(true);
		} finally {
			rmSync(quarantineDir, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("F7 quarantine inside or equal to the store root is rejected before creation", () => {
		const root = fixtureStore();
		try {
			for (const q of [join(root, "quarantine"), root]) {
				const errors: string[] = [];
				const moved = quarantinePages(root, [scanPage("x", "proj-b/overview.md")], q, (p) =>
					errors.push(p),
				);
				expect(moved).toEqual([]);
				expect(errors).toEqual(["proj-b/overview.md"]);
			}
			expect(existsSync(join(root, "quarantine"))).toBe(false);
			expect(existsSync(join(root, "proj-b", "overview.md"))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("F8 --json before a bad option still yields a JSON error on stdout", () => {
		const res = spawnSync(
			process.execPath,
			[join(import.meta.dir, "language-gate.ts"), "store", "--json", "--bogus"],
			{
				encoding: "utf8",
			},
		);
		expect(res.status).toBe(1);
		expect(JSON.parse(res.stdout).pass).toBe(false);
	});
});

describe("review regressions round 2 F1-F6", () => {
	test("F1 backslash is literal inside a code span", () => {
		expect(countCjk(proseOf("`a\\` 仓库 `b`"))).toBe(2);
		expect(countCjk(proseOf("`仓库\\` plain"))).toBe(0);
	});
	test("F2 > and newline inside quoted attributes do not end the tag", () => {
		expect(countCjk(proseOf('<span title="a > `">仓库</span> x `y`'))).toBe(2);
		expect(countCjk(proseOf('<span title="a\n`">仓库</span>'))).toBe(2);
		expect(countCjk(proseOf('<img alt="a > 仓库" src="/x.png">'))).toBe(2);
	});
	test("F3 blank line after ]( is not a valid link destination", () => {
		expect(countCjk(proseOf("[a](\n\n仓库)"))).toBe(2);
		expect(countCjk(proseOf("[a](\n/x.md)"))).toBe(0);
	});
	test("F4 reference-definition title may be on the following line", () => {
		expect(countCjk(proseOf('[a]: /url\n"仓库标题"'))).toBe(0);
		expect(countCjk(proseOf('[a]: /url\n"仓库" extra'))).toBe(2);
	});
	test("F5 Kanbun, radicals and ideographic description characters count", () => {
		for (const ch of ["\u3190", "\u319F", "\u2E80", "\u2FDF", "\u2FF0", "\u2FFF"])
			expect(countCjk(ch)).toBe(1);
	});
	test("F6 numeric-reference-only page has no negative quoted count", () => {
		const scan = scanPage("&#x4ED3;&#20179;", "p.md");
		expect(scan.cjkProse).toBe(2);
		expect(scan.cjkQuoted).toBe(0);
		expect(scanPage("`&#x4ED3;`", "p.md").cjkQuoted).toBe(1);
	});
});

describe("review fix round: F-7 inline link title after a newline", () => {
	test("a title on the line after the destination is part of the link, not prose", () => {
		expect(countCjk(proseOf('[a](/url\n"仓库")'))).toBe(0);
		expect(countCjk(proseOf("[a](/url\n'仓库')"))).toBe(0);
		expect(countCjk(proseOf("[a](/url\n(仓库))"))).toBe(0);
	});
	test("a title after a blank line is not a link title and stays prose", () => {
		expect(countCjk(proseOf('[a](/url\n\n"仓库")'))).toBeGreaterThan(0);
	});
});

describe("review fix round: uppercase .MD cannot evade the scan", () => {
	test("a Chinese page named .MD is scanned and fails the gate", () => {
		const root = mkdtempSync(join(tmpdir(), "kb-language-gate-"));
		try {
			mkdirSync(join(root, "proj-x"), { recursive: true });
			writeFileSync(join(root, "proj-x", "PAGE.MD"), CHINESE_PROSE);
			writeFileSync(join(root, "proj-x", "notes.Md"), ENGLISH_PAGE);
			const scans = scanStore(root);
			expect(scans.map((s) => s.path)).toContain("proj-x/PAGE.MD");
			const gate = evaluateGate(scans);
			expect(gate.pass).toBe(false);
			expect(gate.failing.map((f) => f.path)).toEqual(["proj-x/PAGE.MD"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("review fix round: F-18 moveNoOverwrite unlink-failure rollback", () => {
	test("when the source cannot be unlinked after linking, the destination is rolled back", () => {
		const root = mkdtempSync(join(tmpdir(), "kb-language-gate-"));
		const srcDir = join(root, "src");
		const dstDir = join(root, "dst");
		mkdirSync(srcDir);
		mkdirSync(dstDir);
		const from = join(srcDir, "page.md");
		const to = join(dstDir, "page.md");
		writeFileSync(from, ENGLISH_PAGE);
		chmodSync(srcDir, 0o500);
		try {
			expect(() => moveNoOverwrite(from, to)).toThrow();
			expect(existsSync(to)).toBe(false);
			expect(existsSync(from)).toBe(true);
			chmodSync(srcDir, 0o700);
			moveNoOverwrite(from, to);
			expect(existsSync(to)).toBe(true);
			expect(existsSync(from)).toBe(false);
		} finally {
			try {
				chmodSync(srcDir, 0o700);
			} catch {
				// Best-effort restore; the rmSync below is the real cleanup.
			}
			rmSync(root, { recursive: true, force: true });
		}
	});
});
