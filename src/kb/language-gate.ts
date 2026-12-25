// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB output language gate (Ultrathink /kb Language programme, Wave 4).
 *
 * The bar, from the owner's rulings on this programme: generated wiki prose
 * is written in one consistent English locale (en-AU, decided 2026-12-25),
 * and the acceptance scan is zero CJK characters in generated prose.
 * Verbatim quoted source material is exempt (owner Q3 ruling): file names,
 * symbol names and literal strings quoted from the code being documented
 * stay as they are. In the generated markdown those quotes live in inline
 * code spans and fenced code blocks, so the prose scan strips both before
 * counting; everything left is prose and must scan zero.
 *
 * Two modes:
 *
 *   check       scan a wiki store directory and report, per page and per
 *               project, the CJK counts (raw, quoted-exempt, prose). Exit 1
 *               when any page carries CJK in prose. This is the gate W5
 *               (verification) and W6 (full re-ingest) run after each
 *               generation/refresh, before the Plane mirror sync reads the
 *               store: a non-zero exit stops the run for that batch.
 *
 *   quarantine  the withhold behaviour: pages failing the prose scan are
 *               moved, relative path preserved, into a quarantine directory
 *               so the mirror never serves them, and the run still exits 1
 *               so the withholding is never silent. The store is otherwise
 *               untouched; nothing is edited or translated in place.
 *
 * Usage:
 *   bun run src/kb/language-gate.ts <store-dir> [--quarantine <dir>] [--json]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** CJK ranges the gate counts: Han (incl. Ext B), Hiragana, Katakana, Hangul. */
export const CJK_PATTERN =
	/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF\u1100-\u11FF\u{20000}-\u{2A6DF}]/gu;

export function countCjk(text: string): number {
	const matches = text.match(CJK_PATTERN);
	return matches ? matches.length : 0;
}

/**
 * Reduce a generated markdown page to its prose: fenced code blocks, inline
 * code spans and HTML comments are removed. What remains is the generated
 * prose the language bar applies to; the removed spans are exactly where
 * verbatim quoted identifiers and literal strings live (the Q3 exemption).
 */
export function proseOf(markdown: string): string {
	return markdown
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[^\n]*$/gm, " ")
		.replace(/`[^`\n]*`/g, " ");
}

export interface PageScan {
	/** Path relative to the scanned store root, POSIX separators. */
	path: string;
	/** First path segment under the root (the project), or "" for root pages. */
	project: string;
	/** CJK characters in the page as stored. */
	cjkRaw: number;
	/** CJK characters inside quoted spans (exempt under the Q3 ruling). */
	cjkQuoted: number;
	/** CJK characters in generated prose. The gate bar is zero. */
	cjkProse: number;
}

export function scanPage(markdown: string, path: string): PageScan {
	const cjkRaw = countCjk(markdown);
	const cjkProse = countCjk(proseOf(markdown));
	const segments = path.split("/");
	return {
		path,
		project: segments.length > 1 ? (segments[0] ?? "") : "",
		cjkRaw,
		cjkQuoted: cjkRaw - cjkProse,
		cjkProse,
	};
}

function walkMarkdown(dir: string, out: string[]): void {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walkMarkdown(full, out);
		else if (entry.endsWith(".md")) out.push(full);
	}
}

/** Scan every markdown page under a wiki store root, sorted by path. */
export function scanStore(root: string): PageScan[] {
	const files: string[] = [];
	walkMarkdown(root, files);
	return files
		.map((full) => {
			const rel = relative(root, full).split(sep).join("/");
			return scanPage(readFileSync(full, "utf8"), rel);
		})
		.sort((a, b) => a.path.localeCompare(b.path));
}

export interface GateResult {
	pass: boolean;
	pages: number;
	failing: PageScan[];
	byProject: Map<string, { pages: number; cjkProse: number }>;
}

export function evaluateGate(scans: PageScan[]): GateResult {
	const failing = scans.filter((s) => s.cjkProse > 0);
	const byProject = new Map<string, { pages: number; cjkProse: number }>();
	for (const s of scans) {
		const agg = byProject.get(s.project) ?? { pages: 0, cjkProse: 0 };
		agg.pages += 1;
		agg.cjkProse += s.cjkProse;
		byProject.set(s.project, agg);
	}
	return { pass: failing.length === 0, pages: scans.length, failing, byProject };
}

/**
 * Withhold failing pages: move each, relative path preserved, from the
 * store into `quarantineDir`. Returns the moved relative paths.
 */
export function quarantinePages(
	root: string,
	failing: PageScan[],
	quarantineDir: string,
): string[] {
	const moved: string[] = [];
	for (const page of failing) {
		const from = join(root, page.path);
		if (!existsSync(from)) continue;
		const to = join(quarantineDir, page.path);
		mkdirSync(dirname(to), { recursive: true });
		renameSync(from, to);
		moved.push(page.path);
	}
	return moved;
}

function parseArgs(argv: string[]): { root: string; quarantineDir: string | null; json: boolean } {
	const positional: string[] = [];
	let quarantineDir: string | null = null;
	let json = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i] ?? "";
		if (arg === "--quarantine") {
			quarantineDir = argv[i + 1] ?? null;
			i += 1;
		} else if (arg === "--json") json = true;
		else positional.push(arg);
	}
	const root = positional[0];
	if (!root) throw new Error("usage: language-gate <store-dir> [--quarantine <dir>] [--json]");
	return { root, quarantineDir, json };
}

if (import.meta.main) {
	const { root, quarantineDir, json } = parseArgs(process.argv.slice(2));
	const result = evaluateGate(scanStore(root));
	let withheld: string[] = [];
	if (quarantineDir && !result.pass)
		withheld = quarantinePages(root, result.failing, quarantineDir);
	if (json) {
		console.log(
			JSON.stringify(
				{
					pass: result.pass,
					pages: result.pages,
					failing: result.failing,
					byProject: Object.fromEntries(result.byProject),
					withheld,
				},
				null,
				2,
			),
		);
	} else {
		for (const [project, agg] of [...result.byProject.entries()].sort()) {
			console.log(`${project || "(root)"}: ${agg.pages} pages, ${agg.cjkProse} CJK in prose`);
		}
		for (const page of result.failing) {
			console.log(
				`FAIL ${page.path}: ${page.cjkProse} CJK in prose (${page.cjkQuoted} quoted-exempt)`,
			);
		}
		if (withheld.length > 0) console.log(`withheld ${withheld.length} page(s) to quarantine`);
		console.log(
			result.pass
				? "GATE PASS: zero CJK in generated prose"
				: "GATE FAIL: CJK present in generated prose",
		);
	}
	process.exit(result.pass ? 0 : 1);
}
