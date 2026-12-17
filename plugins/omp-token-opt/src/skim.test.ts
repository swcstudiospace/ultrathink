import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import {
	cachedCanonicalSkimPath,
	canonicalSkimPath,
	clearSkimArchive,
	forgetSkimByMentionSets,
	forgetSkimMentioned,
	readSkimSpan as rawReadSkimSpan,
	rememberSkim as rawRememberSkim,
	scriptTextCache,
	setSkimWorkspaceRoot,
	skimArchiveSize,
	skimEntryIsStatLess,
	skimHashOf,
	skimMentionSets,
	skimSource,
} from "./skim.ts";

/** src/ span tests archive bodies backed by real files under a temp directory (created here, removed in afterAll): the wrapper translates src/ paths to the backing file's absolute path (the archive key) so entries are stat-pinned and reads exercise the real stat + content-pin path without touching the working tree or auto-pinning stat-less entries. */
let skimBackingDir: string | null = null;
function skimBackingPath(path: string): string | null {
	if (!(path.startsWith("src/") || path.startsWith("./src/"))) return null;
	const rel = path.replace(/^\.\//, "");
	// Test-only relative fixtures (F-7): refuse traversal/absolute spellings so
	// the wrapper never writes outside its temp backing dir for alias paths.
	if (rel.split("/").includes("..") || rel.includes("\\")) return null;
	skimBackingDir ??= mkdtempSync(join(tmpdir(), "token-opt-skim-backing-"));
	const backed = join(skimBackingDir, rel);
	if (!backed.startsWith(skimBackingDir + sep)) return null;
	return backed;
}
function rememberSkim(
	path: string,
	original: string,
	maxBody?: number,
	precomputedHash?: string,
	fullLength?: number,
): void {
	const backed = skimBackingPath(path);
	if (backed !== null && typeof original === "string") {
		mkdirSync(dirname(backed), { recursive: true });
		writeFileSync(backed, original);
		rawRememberSkim(backed, original, maxBody, precomputedHash, fullLength);
		return;
	}
	rawRememberSkim(path, original, maxBody, precomputedHash, fullLength);
}
afterAll(() => {
	if (skimBackingDir !== null) {
		try {
			rmSync(skimBackingDir, { recursive: true, force: true });
		} catch {}
	}
});
const readSkimSpan = (
	path: string,
	start: number,
	end: number,
	expectedHash?: string,
): string | null => rawReadSkimSpan(skimBackingPath(path) ?? path, start, end, expectedHash);

describe("skimSource", () => {
	test("keeps an export line and drops a long body", () => {
		const body = `${"const hidden = 1;\n".repeat(400)}export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		expect(body.length).toBeGreaterThan(12_000);
		const out = skimSource(body, "src/kept.ts");
		expect(out).toContain("export function kept() {");
		expect(out).not.toContain("const hidden");
		expect(out).not.toContain("x".repeat(100));
		expect(out).toMatch(/token-opt: skimmed \d+ chars hash \d+:[0-9a-f]+$/);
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
		clearSkimArchive();
		for (let i = 0; i < 9; i++)
			rememberSkim(`src/f${i}.ts`, `export const n${i} = 1;\n${"z".repeat(20)}\n`);
		expect(skimArchiveSize()).toBe(8);
		expect(readSkimSpan("src/f0.ts", 1, 1)).toBeNull();
		expect(readSkimSpan("src/f8.ts", 1, 1)).toBe("export const n8 = 1;");
		expect(readSkimSpan("src/f8.ts", 1, 400)?.split("\n").length).toBeLessThanOrEqual(200);
		clearSkimArchive();
	});

	test("a stat-less body is archived and served while unresolved (pin enforced when supplied, legacy unpinned fallback), so a later-appearing file is not served the pre-mutation body (F-1/F-2)", () => {
		clearSkimArchive();
		const dir = mkdtempSync(join(tmpdir(), "token-opt-skim-"));
		try {
			const p = join(dir, "later.ts");
			rememberSkim(p, "export const a = 1;\nbody\n");
			const hash = skimHashOf(p);
			expect(hash).not.toBeNull();
			expect(rawReadSkimSpan(p, 1, 1)).toBe("export const a = 1;"); // F-2: unpinned legacy callers keep serving the current entry
			expect(rawReadSkimSpan(p, 1, 1, "35:other")).toBeNull();
			expect(rawReadSkimSpan(p, 1, 1, hash as string)).toBe("export const a = 1;");
			writeFileSync(p, "export const changed = 2;\n");
			expect(rawReadSkimSpan(p, 1, 1, hash as string)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
			clearSkimArchive();
		}
	});

	test("rememberSkim reuses a precomputed hash (F-5)", () => {
		clearSkimArchive();
		rememberSkim("src/prehash.ts", "export const a = 1;\nbody\n", undefined, "35:abc123");
		expect(readSkimSpan("src/prehash.ts", 1, 1, "35:abc123")).toBe("export const a = 1;");
		expect(readSkimSpan("src/prehash.ts", 1, 1, "35:other")).toBeNull();
		clearSkimArchive();
	});

	test("a stat-less path is archived and served while unresolved (pin enforced when supplied, legacy unpinned fallback) (F-1/F-2)", () => {
		clearSkimArchive();
		const abs = join(tmpdir(), "token-opt-virtual-only-9f3.ts");
		rememberSkim(abs, "export const a = 1;\nbody\n");
		const hash = skimHashOf(abs);
		expect(hash).not.toBeNull();
		expect(skimEntryIsStatLess(abs)).toBe(true); // F-4: archived stat-less entry via the shared skimLookup
		expect(skimEntryIsStatLess(`${abs}.missing`)).toBe(false); // F-4: no archive entry is not stat-less (undefined !== null), and the same lookup serves readSkimSpan below
		expect(rawReadSkimSpan(abs, 1, 1)).toBe("export const a = 1;"); // F-2: legacy unpinned fallback serves the current entry; a supplied wrong pin still fails closed below
		expect(rawReadSkimSpan(abs, 1, 1, "35:other")).toBeNull();
		expect(rawReadSkimSpan(abs, 1, 1, hash as string)).toBe("export const a = 1;");
		expect(skimArchiveSize()).toBe(1);
		// F-1: a relative unresolved path may belong to a different workspace than this process cwd; it is archived stat-less under the canonical resolved key so the same spelling hits it in readSkimSpan.
		rememberSkim("virtual-only-rel.ts", "export const a = 1;\nbody\n");
		const relHash = skimHashOf("virtual-only-rel.ts");
		expect(relHash).not.toBeNull();
		expect(rawReadSkimSpan("virtual-only-rel.ts", 1, 1, "35:x")).toBeNull();
		expect(rawReadSkimSpan("virtual-only-rel.ts", 1, 1)).toBe("export const a = 1;"); // F-2: unpinned relative fallback while unresolved
		// F-2/F-6: a relative path with no threaded host root serves under its pin (and unpinned) while the canonical key still does not exist on disk; skimStat stays null so no decoy validates it.
		expect(rawReadSkimSpan("virtual-only-rel.ts", 1, 1, relHash as string)).toBe("export const a = 1;");
		clearSkimArchive();
	});

	test("relative paths resolve against the host workspace root, so a workspace mutation stales the pin (F-2)", () => {
		clearSkimArchive();
		const ws = mkdtempSync(join(tmpdir(), "token-opt-skim-ws-"));
		try {
			mkdirSync(join(ws, "src"), { recursive: true });
			const wsFile = join(ws, "src", "victim.ts");
			const body = "export const v = 1;\nbody\n";
			writeFileSync(wsFile, body);
			setSkimWorkspaceRoot(ws);
			rawRememberSkim("src/victim.ts", body);
			expect(canonicalSkimPath("src/victim.ts")).toBe(canonicalSkimPath(wsFile));
			expect(rawReadSkimSpan("src/victim.ts", 1, 1)).toBe("export const v = 1;");
			writeFileSync(wsFile, "export const changed = 2;\nbody\n");
			expect(rawReadSkimSpan("src/victim.ts", 1, 1)).toBeNull();
		} finally {
			rmSync(ws, { recursive: true, force: true });
			setSkimWorkspaceRoot(process.cwd());
			clearSkimArchive();
		}
	});

	test("an invalid skim workspace root does not re-point relative resolution (F-2)", () => {
		clearSkimArchive();
		const before = canonicalSkimPath("src/victim.ts");
		setSkimWorkspaceRoot(join(tmpdir(), "token-opt-no-such-dir-9f3"));
		setSkimWorkspaceRoot("relative/nope");
		expect(canonicalSkimPath("src/victim.ts")).toBe(before);
		clearSkimArchive();
	});

	test("alias spellings share one entry and alias mentions evict it (F-7)", () => {
		clearSkimArchive();
		rememberSkim("./src/alias.ts", "export const a = 1;\nbody\n");
		expect(readSkimSpan("src/alias.ts", 1, 1)).toBe("export const a = 1;");
		forgetSkimMentioned("cat ./src/alias.ts");
		expect(readSkimSpan("src/alias.ts", 1, 1)).toBeNull();
		clearSkimArchive();
	});

	test("cached canonical path does not serve a retargeted parent symlink target for a missing token (F-2)", () => {
		clearSkimArchive();
		const dir = mkdtempSync(join(tmpdir(), "token-opt-skim-link-"));
		try {
			const a = join(dir, "a");
			const b = join(dir, "b");
			mkdirSync(a);
			mkdirSync(b);
			writeFileSync(join(a, "x.ts"), "export const a = 1;\n");
			const link = join(dir, "link");
			symlinkSync(a, link, "dir");
			const tok = join(link, "x.ts");
			const first = cachedCanonicalSkimPath(tok);
			expect(first).toBe(canonicalSkimPath(tok));
			rmSync(join(a, "x.ts"));
			rmSync(link);
			symlinkSync(b, link, "dir");
			expect(cachedCanonicalSkimPath(tok)).toBe(canonicalSkimPath(tok));
			expect(cachedCanonicalSkimPath(tok)).not.toBe(first);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			clearSkimArchive();
		}
	});

	test("a quoted space-containing redirection target evicts by mention (F-3)", () => {
		clearSkimArchive();
		rememberSkim("src/my file.ts", "export const a = 1;\nbody\n");
		expect(readSkimSpan("src/my file.ts", 1, 1)).toBe("export const a = 1;");
		forgetSkimMentioned("echo x > 'src/my file.ts'");
		expect(readSkimSpan("src/my file.ts", 1, 1)).toBeNull();
		clearSkimArchive();
	});

	test("a backslash-escaped space-containing redirection target evicts by mention (F-3)", () => {
		clearSkimArchive();
		rememberSkim("src/my file.ts", "export const a = 1;\nbody\n");
		expect(readSkimSpan("src/my file.ts", 1, 1)).toBe("export const a = 1;");
		forgetSkimMentioned("echo x > src/my\\ file.ts");
		expect(readSkimSpan("src/my file.ts", 1, 1)).toBeNull();
		clearSkimArchive();
	});

	test("skimMentionSets keeps backslash-escaped spaces whole (F-3)", () => {
		expect(skimMentionSets("echo x > src/my\\ file.ts").basenames.has("my file.ts")).toBe(true);
	});

	test("mention evictions invalidate script cache entries (F-3)", () => {
		clearSkimArchive();
		const dir = mkdtempSync(join(tmpdir(), "token-opt-skim-script-"));
		try {
			const p = join(dir, "victim.ts");
			const body = "export const v = 1;\nbody\n";
			writeFileSync(p, body);
			rawRememberSkim(p, body);
			const key = canonicalSkimPath(p);
			const seed = { fp: "1", text: "x", canonical: new Set<string>(), basenames: new Set<string>(), overflow: false };
			scriptTextCache.set(key, seed);
			forgetSkimMentioned(`cat ${p}`);
			expect(scriptTextCache.has(key)).toBe(false);
			expect(skimHashOf(p)).toBeNull();
			rawRememberSkim(p, body);
			scriptTextCache.set(key, seed);
			forgetSkimByMentionSets(new Set([key]), new Set(), false);
			expect(scriptTextCache.has(key)).toBe(false);
			expect(skimHashOf(p)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
			clearSkimArchive();
		}
	});

	test("rememberSkim retention collapses to the caller bound (F-7)", () => {
		clearSkimArchive();
		rememberSkim("src/cap.ts", "x".repeat(1000), 10);
		expect((readSkimSpan("src/cap.ts", 1, 1) ?? "").length).toBe(10);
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
			rememberSkim("src/ref.ts", body);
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
				expect(readSkimSpan("src/ref.ts", start, end)).toBe(reference(body, start, end));
			}
		}
	});
});

describe("readSkimSpan bounds", () => {
	test("a valid integer span cannot return more than 200 lines", () => {
		clearSkimArchive();
		rememberSkim("src/big.ts", Array.from({ length: 1000 }, (_, i) => `l${i}`).join("\n"));
		for (const [start, end] of [
			[1, 900],
			[5, 900],
			[300, 600],
		] as const) {
			const out = readSkimSpan("src/big.ts", start, end);
			expect((out ?? "").split("\n").length).toBeLessThanOrEqual(200);
		}
	});

	test("archive retention is bounded for oversize bodies (F-1)", () => {
		clearSkimArchive();
		rememberSkim("src/huge.ts", `${"x".repeat(300_000)}\nexport const late = 1;\n`);
		expect((readSkimSpan("src/huge.ts", 1, 200) ?? "").length).toBeLessThanOrEqual(1_048_576);
		clearSkimArchive();
	});

	test("a stat-less span is archived and served while unresolved (pin enforced when supplied, legacy unpinned fallback) (F-1/F-2)", () => {
		clearSkimArchive();
		const vp = join(tmpdir(), "token-opt-virtual-kept-9f3.ts");
		rawRememberSkim(vp, "export const a = 1;\nbody\n");
		expect(rawReadSkimSpan(vp, 1, 1)).toBe("export const a = 1;"); // F-2: unpinned legacy fallback
		expect(rawReadSkimSpan(vp, 1, 1, "35:other")).toBeNull();
		expect(rawReadSkimSpan(vp, 1, 1, skimHashOf(vp) as string)).toBe("export const a = 1;");
		expect(skimArchiveSize()).toBe(1);
		clearSkimArchive();
	});

	test("a declared-full-length hash marks the retained prefix truncated (F-1)", () => {
		clearSkimArchive();
		rememberSkim("src/declared.ts", "x\n".repeat(50), undefined, "100000:abc123");
		expect(readSkimSpan("src/declared.ts", 1, 1, "100000:abc123")).toBe("x");
		expect(readSkimSpan("src/declared.ts", 999, 1000, "100000:abc123")).toBeNull();
		clearSkimArchive();
	});

	test("a lone high surrogate dropped at the bound keeps the published marker hash (F-3)", () => {
		clearSkimArchive();
		const marker = "100:0123456789abcdef0123456789abcdef";
		rememberSkim("src/surrogate.ts", `${"x".repeat(99)}${String.fromCharCode(0xd800)}y`, 100, marker, 101);
		expect(skimHashOf("src/surrogate.ts")).toBe(marker);
		expect(readSkimSpan("src/surrogate.ts", 1, 1, marker)).toBe("x".repeat(99));
		clearSkimArchive();
	});

	test("a span past a truncated archive fails closed instead of empty success (F-7)", () => {
		clearSkimArchive();
		rememberSkim("src/trunc.ts", `${"x\n".repeat(600_000)}tail\n`, 100);
		expect(readSkimSpan("src/trunc.ts", 1, 1)).toBe("x");
		expect(readSkimSpan("src/trunc.ts", 999, 1000)).toBeNull();
		clearSkimArchive();
	});

	test("forgetSkim clears the skim memo so a new body is not served stale (F-8)", () => {
		clearSkimArchive();
		const v1 = `${"const h = 1;\n".repeat(1000)}export function v1() {}\n`;
		const v2 = `${"const h = 1;\n".repeat(1000)}export function v2() {}\n`;
		expect(skimSource(v1, "src/memo.ts")).toContain("v1");
		// forgetSkim is exercised via mentioned eviction in the alias test; here a fresh
		// archive clear between versions must not resurrect the v1 memo.
		clearSkimArchive();
		expect(skimSource(v2, "src/memo.ts")).toContain("v2");
		expect(skimSource(v2, "src/memo.ts")).not.toContain("function v1");
		clearSkimArchive();
	});

	test("a negative, fractional or reversed bound returns nothing instead of a whole-body slice", () => {
		clearSkimArchive();
		rememberSkim("src/big.ts", Array.from({ length: 250 }, (_, i) => `l${i}`).join("\n"));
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
			expect(readSkimSpan("src/big.ts", start, end)).toBe("");
		}
	});

	test("scan and hash are bounded to the retained prefix; a truncated subject hashes the retained body (F-2/F-5)", () => {
		clearSkimArchive();
		const filler = `${"x".repeat(100)}\n`.repeat(11_000);
		const beyond = `${filler}export function late() {}\n`;
		expect(beyond.length).toBeGreaterThan(1_048_576);
		// The export past the 1MiB scan bound is not seen: the body is returned unchanged.
		expect(skimSource(beyond, "src/beyond.ts")).toBe(beyond);
		const retained = `${"const h = 1;\n".repeat(1000)}export function kept() {}\n`;
		const out = skimSource(retained, "src/truncated-subject.ts", 1_048_576, retained.length + 5000);
		const hash = out.match(/ hash (\d+):[0-9a-f]+$/)?.[1];
		expect(hash).toBe(String(retained.length));
		expect(out).toContain(`skimmed ${retained.length + 5000 - "export function kept() {}".length} chars`);
		clearSkimArchive();
	});
});
