// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Deterministic page plan for the codebase wiki: which tracked files matter,
 * which page each belongs to, and who imports whom. No model is involved, so
 * the same tree always yields the same pages and a change maps to exactly the
 * pages that cite it.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

/** Most source one page is written from; anything larger is split, never truncated. */
const PAGE_BYTES = 150_000;
/** A subdirectory smaller than this stays on its parent's page rather than getting its own. */
const FOLD_BYTES = 40_000;
/** Larger files are data or generated output, not something to document. */
const MAX_FILE_BYTES = 1_000_000;
const MAX_IMPORTERS = 20;

const SOURCE_FILE =
	/\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs|py|rs|go|cs|java|kt|rb|sh|bash|sql|proto)$|^\.github\/.+\.ya?ml$/;
const EXCLUDED =
	/(?:^|\/)(?:node_modules|vendor|dist|build|fixtures|test|tests|__tests__|coverage|Migrations)\/|\.(?:test|spec)\.[a-z]+$|_test\.(?:py|go)$|\.min\.[a-z]+$/;

/** One tracked source file as git sees it. */
export interface SourceFile {
	path: string;
	/** SHA-256 of the bytes on disk, which are the bytes a page is written from. */
	digest: string;
	bytes: number;
	/** Set when the file is too big for one page: which piece of it this is. */
	slice?: { index: number; count: number };
}

/** One wiki page to be: a module key and the files it documents. */
export interface WikiModule {
	/** Page name: the directory, or `(root)`, with ` (n/m)` when it takes several pages. */
	key: string;
	/** The directory the page belongs to, shared by all of its pages. */
	area: string;
	files: SourceFile[];
}

/** True when a tracked path is source the wiki documents. */
export function isWikiSource(path: string): boolean {
	return SOURCE_FILE.test(path) && !EXCLUDED.test(path);
}

/** Tracked source files of `repoRoot`, sorted by path. Symlinks and submodules are skipped. */
export function listSourceFiles(repoRoot: string): SourceFile[] {
	const listing = execFileSync("git", ["ls-files", "-s", "-z"], {
		cwd: repoRoot,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	const files: SourceFile[] = [];
	for (const entry of listing.split("\0")) {
		const path = /^(?:100644|100755) [0-9a-f]+ 0\t([\s\S]+)$/.exec(entry)?.[1];
		if (path === undefined || !isWikiSource(path)) continue;
		const full = join(repoRoot, path);
		const bytes = statSync(full, { throwIfNoEntry: false })?.size;
		if (bytes === undefined || bytes > MAX_FILE_BYTES) continue;
		const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
		files.push({ path, digest, bytes });
	}
	return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const byPath = (a: SourceFile, b: SourceFile): number =>
	a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** The pages for one directory: its files packed in path order, oversized files sliced. */
function paginate(area: string, files: readonly SourceFile[], pageBytes: number): WikiModule[] {
	const pieces = [...files].sort(byPath).flatMap((file): SourceFile[] => {
		const count = Math.ceil(file.bytes / pageBytes);
		if (count <= 1) return [file];
		return Array.from({ length: count }, (_, index) => ({
			...file,
			bytes: Math.ceil(file.bytes / count),
			slice: { index, count },
		}));
	});
	const pages: SourceFile[][] = [];
	let used = Number.POSITIVE_INFINITY;
	for (const piece of pieces) {
		if (used + piece.bytes > pageBytes) {
			pages.push([]);
			used = 0;
		}
		pages.at(-1)?.push(piece);
		used += piece.bytes;
	}
	return pages.map((members, index) => ({
		key: pages.length === 1 ? area : `${area} (${index + 1}/${pages.length})`,
		area,
		files: members,
	}));
}

/**
 * Groups files into pages by directory: a directory stays one page until its
 * source outgrows a page, then each sizeable subdirectory gets its own and the
 * small ones stay with it. The top level is always split, so a small
 * repository still has one page per area.
 */
export function planModules(
	files: readonly SourceFile[],
	pageBytes = PAGE_BYTES,
	foldBytes = FOLD_BYTES,
): WikiModule[] {
	const modules: WikiModule[] = [];
	const visit = (prefix: string, group: readonly SourceFile[]): void => {
		const own: SourceFile[] = [];
		const subdirs = new Map<string, SourceFile[]>();
		for (const file of group) {
			const rest = prefix === "" ? file.path : file.path.slice(prefix.length + 1);
			const slash = rest.indexOf("/");
			if (slash < 0) {
				own.push(file);
				continue;
			}
			const name = rest.slice(0, slash);
			const child = prefix === "" ? name : `${prefix}/${name}`;
			const members = subdirs.get(child);
			if (members === undefined) subdirs.set(child, [file]);
			else members.push(file);
		}
		const total = group.reduce((sum, file) => sum + file.bytes, 0);
		if (prefix !== "" && (total <= pageBytes || subdirs.size === 0)) {
			modules.push(...paginate(prefix, group, pageBytes));
			return;
		}
		for (const [child, members] of subdirs) {
			const bytes = members.reduce((sum, file) => sum + file.bytes, 0);
			// Top-level areas always get their own page, however small.
			if (prefix !== "" && bytes < foldBytes) own.push(...members);
			else visit(child, members);
		}
		if (own.length > 0) modules.push(...paginate(prefix || "(root)", own, pageBytes));
	};
	visit("", files);
	// Numeric, so page (10/12) follows (9/12) rather than (1/12).
	return modules.sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));
}

/** Identity of a page's inputs: it changes when a file is added, removed or edited. */
export function sourcesHash(module: WikiModule, salt: string): string {
	const hash = createHash("sha256").update(salt);
	for (const file of module.files)
		hash.update(
			`\0${file.path}\0${file.digest}\0${file.slice?.index ?? 0}/${file.slice?.count ?? 1}`,
		);
	return hash.digest("hex");
}

const RELATIVE_IMPORT =
	/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"'\n]+)["']/g;
const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const RESOLVE_SUFFIXES = [
	"",
	...SCRIPT_EXTENSIONS,
	...SCRIPT_EXTENSIONS.map((extension) => `/index${extension}`),
];

/**
 * For each area, the files outside it that import one of its files through a
 * relative path (JavaScript and TypeScript only). This is computed, never
 * asked of a model: it is what tells a reviewer who a change can break.
 */
export function importersByModule(
	modules: readonly WikiModule[],
	read: (path: string) => string,
): Map<string, string[]> {
	const owner = new Map<string, string>();
	for (const module of modules) for (const file of module.files) owner.set(file.path, module.area);
	const importers = new Map<string, Set<string>>();
	for (const path of owner.keys()) {
		if (!SCRIPT_EXTENSIONS.includes(posix.extname(path))) continue;
		for (const match of read(path).matchAll(RELATIVE_IMPORT)) {
			const target = posix.join(posix.dirname(path), match[1] ?? "");
			const found = RESOLVE_SUFFIXES.map((suffix) => `${target}${suffix}`).find((candidate) =>
				owner.has(candidate),
			);
			const module = found === undefined ? undefined : owner.get(found);
			if (module === undefined || module === owner.get(path)) continue;
			const set = importers.get(module);
			if (set === undefined) importers.set(module, new Set([path]));
			else set.add(path);
		}
	}
	return new Map(
		[...importers].map(([key, set]) => [key, [...set].sort().slice(0, MAX_IMPORTERS)]),
	);
}
