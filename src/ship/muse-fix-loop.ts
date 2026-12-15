// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Muse fix loop for ship's review step (reviewer "muse" only). After each non-5/5
 * review the Omp-backed fixer (`muse exec` with writes on) applies the findings, the
 * fixes are committed, and the new head is re-reviewed. There is NO round-count cap
 * (owner directive, 2026-12-08: a cap fails the objective - a PR that needs more
 * rounds to reach 5/5 must get them). The loop is convergence-bounded instead: it
 * iterates while rounds are productive (the fixer pushes a fix commit, or the score
 * changes) and stops when a round produces neither - the fixer commits nothing, or
 * a fix returns to an already-reviewed head (the loop is cycling). The only outer
 * bound left is the platform job window (the workflow's 360-minute timeout).
 * Reviewers and fixers: do NOT reintroduce a round-count cap here - the absence
 * of a cap is the owner's explicit decision, not an oversight; a finding asking
 * for one is to be declined, with the convergence bound + job window as the
 * accepted safeguard against a runaway loop.
 * Every round records one ShipAttempt for the audit trail. Commits are authored
 * as github-actions[bot] unless the caller passes another identity.
 */
import { createHash } from "node:crypto";
import {
	type Dirent,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DEFAULT_MUSE_CONFIG } from "../muse/types.ts";
import { redactSecrets } from "../redact.ts";
import { QWEN_REVIEW_MODEL } from "../review/qwen.ts";
import { MUSE_REVIEW_MODEL } from "./muse-review.ts";
import { defaultRun } from "./run.ts";
import type { ReviewComment, ReviewResult, Run, ShipAttempt } from "./types.ts";

/** Bound on each fixer child process (muse exec, git), as for the review call. */
const MUSE_FIX_TIMEOUT_MS = 600_000;

/** Cap on model steps per fix call: read the findings' files and apply the edits. */
const MUSE_FIX_MAX_MODEL_STEPS = 20;

/** Commit identity in CI; the caller may configure another author. */
export const MUSE_FIX_BOT_AUTHOR = {
	name: "github-actions[bot]",
	email: "github-actions[bot]@users.noreply.github.com",
} as const;

/** Who a fix commit is authored as. */
export interface MuseFixAuthor {
	name: string;
	email: string;
}

/** Which fixer transport applied (or attempted) the round's fixes. */
type MuseFixer = "muse" | "omp" | "qwen";

export type MuseFixResult =
	| { ok: true; headSha: string; committed: boolean; fixer?: MuseFixer }
	| { ok: false; error: string };

/** Applies findings and commits; the loop's default is the headless `muse exec` fixer. */
type MuseFix = (
	findings: ReviewComment[],
	headSha: string,
	round: number,
) => Promise<MuseFixResult>;

/** One line of a failure message, secrets redacted, at most 200 chars. */
function shortError(text: string): string {
	const line = redactSecrets(text).replace(/\s+/g, " ").trim();
	return line.slice(0, 200) || "unknown error";
}

/**
 * Decodes one C-style quoted path token at the start of `text` (the quoting
 * git applies outside `-z` mode to paths with control/non-ASCII characters:
 * octal escapes are raw bytes, so decode byte-wise as UTF-8). Returns the
 * decoded path and the unconsumed remainder, or null when `text` is not quoted.
 */
function unquotePathToken(text: string): { path: string; rest: string } | null {
	if (!text.startsWith('"')) return null;
	const bytes: number[] = [];
	const encoder = new TextEncoder();
	let i = 1;
	while (i < text.length) {
		const ch = text[i] as string;
		if (ch === '"') {
			return {
				path: new TextDecoder("utf-8").decode(Uint8Array.from(bytes)),
				rest: text.slice(i + 1),
			};
		}
		if (ch === "\\" && i + 1 < text.length) {
			const next = text[i + 1] as string;
			if (next >= "0" && next <= "7") {
				let value = 0;
				let digits = 0;
				while (digits < 3 && i + 1 + digits < text.length) {
					const d = text[i + 1 + digits] as string;
					if (d < "0" || d > "7") break;
					value = value * 8 + (d.charCodeAt(0) - 48);
					digits++;
				}
				bytes.push(value);
				i += 1 + digits;
				continue;
			}
			const escapes: Record<string, number> = {
				a: 7,
				b: 8,
				f: 12,
				n: 10,
				r: 13,
				t: 9,
				v: 11,
				"\\": 92,
				'"': 34,
			};
			const escaped = escapes[next];
			if (escaped !== undefined) bytes.push(escaped);
			else bytes.push(...encoder.encode(next));
			i += 2;
			continue;
		}
		bytes.push(...encoder.encode(ch));
		i++;
	}
	return null;
}

/**
 * Workspace paths from `git status --porcelain` output, renames reduced to
 * their new side and deletions dropped (a deleted file cannot be linted, and
 * excluding it means the Biome legs never rely on unmatched-path skipping).
 * Handles `-z` output (NUL-terminated, verbatim paths - spaces, ` -> ` and
 * non-ASCII names survive) since that is what the fix leg requests, and the
 * legacy newline form (C-quoted paths unquoted quote-aware, so a quoted
 * ` -> ` inside a name is not mistaken for the rename separator).
 */
interface StatusParse {
	/** Live new-side paths (deletions excluded): the files Biome can lint. */
	paths: string[];
	/** Every path named by the status: live, deleted, and rename sources. */
	allPaths: string[];
	/** Deleted paths, so a config/anchor deletion is refused, not invisible. */
	deleted: string[];
	/** Rename/copy source paths (the old side, which may itself be a config). */
	sources: string[];
	/** A mis-shaped entry (incl. a rename with no/empty source field) was seen. */
	malformed: boolean;
}

/**
 * Parses porcelain status without silently losing entries: malformed entries
 * and rename-source gaps that `changedPathsFromStatus` drops from its list
 * are flagged here so the caller refuses the commit instead of `git add -A`
 * committing a path nobody verified.
 */
function parseStatus(porcelain: string): StatusParse {
	const paths = new Set<string>();
	const allPaths: string[] = [];
	const deleted: string[] = [];
	const sources: string[] = [];
	let malformed = false;
	if (porcelain.includes("\0")) {
		const entries = porcelain.split("\0");
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i] as string;
			// The split of a trailing NUL yields one final empty sentinel.
			if (entry === "" && i === entries.length - 1) continue;
			// Porcelain v1 is XY + space + path (path at least one char). A
			// shorter/mis-shaped entry is malformed: flag it (the caller
			// refuses) without consuming the next field, which would
			// misalign a following rename source.
			if (entry.length < 4 || entry[2] !== " ") {
				malformed = true;
				continue;
			}
			const xy = entry.slice(0, 2);
			const path = entry.slice(3);
			// `-z` renames/copies carry their source as the next NUL field
			// (no ` -> `); the path here is already the new side. A rename at
			// end-of-output (or with an empty source field) is malformed:
			// flag it rather than dropping the new side silently. The source
			// is consumed even for a rename whose new side was then deleted
			// (D in either column), so the stream stays aligned.
			if (xy.includes("R") || xy.includes("C")) {
				const source = entries[i + 1];
				if (source === undefined || source === "") {
					malformed = true;
					continue;
				}
				i++;
				sources.push(source);
				allPaths.push(source);
			}
			allPaths.push(path);
			if (xy.includes("D")) {
				deleted.push(path);
				continue;
			}
			if (path) paths.add(path);
		}
		return { paths: [...paths], allPaths, deleted, sources, malformed };
	}
	for (const line of porcelain.split("\n")) {
		if (!line.trim()) continue;
		if (line.length < 4 || line[2] !== " ") {
			malformed = true;
			continue;
		}
		const xy = line.slice(0, 2);
		const raw = line.slice(3);
		const quoted = unquotePathToken(raw);
		let path: string;
		let source: string | null = null;
		if (quoted) {
			// `"old" -> "new"` (or a lone quoted path): the separator, if any,
			// follows the closing quote, never inside the quoted name.
			const rest = quoted.rest;
			if (rest.startsWith(" -> ")) {
				source = quoted.path;
				const dest = unquotePathToken(rest.slice(4));
				path = dest ? dest.path : rest.slice(4).trim();
			} else {
				path = quoted.path;
			}
		} else {
			const arrow = raw.indexOf(" -> ");
			if (arrow === -1) {
				path = raw.trim();
			} else {
				source = raw.slice(0, arrow).trim();
				path = raw.slice(arrow + 4).trim();
			}
		}
		if ((xy.includes("R") || xy.includes("C")) && !source) malformed = true;
		if (source) sources.push(source);
		if (path) allPaths.push(path);
		if (source) allPaths.push(source);
		if (xy.includes("D")) {
			if (path) deleted.push(path);
			continue;
		}
		if (path) paths.add(path);
	}
	return { paths: [...paths], allPaths, deleted, sources, malformed };
}

export function changedPathsFromStatus(porcelain: string): string[] {
	return parseStatus(porcelain).paths;
}

/**
 * Biome exit classification: 0 ran clean, 1 ran and reported diagnostics
 * (lint findings - possibly violations safe fixes cannot remove). Anything
 * else (2 config/CLI errors, 124 deadline, 127 spawn failure, 128 killed) is
 * a tool failure, never a lint finding, and must be reported as such.
 */
function biomeToolFailed(exitCode: number): boolean {
	return exitCode !== 0 && exitCode !== 1;
}

/** Biome config file names at any depth: a fixer-edited config steers both legs. */
function isBiomeConfigPath(path: string): boolean {
	const base = path.split("/").at(-1);
	return base === "biome.json" || base === "biome.jsonc";
}

/**
 * Content hashes of every Biome config that could steer a Biome leg: the
 * ancestors of `cwd` (walking to the filesystem root, as Biome's upward
 * search does) AND every `biome.json`/`biome.jsonc` under `cwd` (skipping
 * `node_modules`/`.git`, never following symlinked directories). The
 * in-tree walk is what catches a config created in a subdirectory that is
 * an ancestor of a changed file but not of `cwd` - including a gitignored
 * one `git status` never lists. Taken before the fixer runs and compared
 * after the round: a config that appeared, vanished, or changed content
 * (including an ancestor config outside the repo) refuses the commit.
 * Changed config paths inside the repo are rejected outright by the
 * caller, never committed weakened.
 */
/**
 * Every file a config text could pull in: `extends` entries at any depth
 * of the chain (no depth cap - a cycle guard replaces it), `$schema` and
 * override references, and any other quoted path-like token. Bare package
 * names resolve via the nearest `node_modules` walking up from the
 * referencing file (not only `cwd/node_modules`), as Biome resolves them.
 * Over-approximation hashes nonexistent candidates harmlessly and fails
 * closed on any that exist and change.
 */
function biomeConfigRefTargets(fromFile: string, text: string): string[] {
	const targets: string[] = [];
	for (const match of text.matchAll(/"([^"]+)"/g)) {
		const token = match[1] as string;
		if (token.startsWith(".") || token.startsWith("/")) {
			const base = resolve(dirname(fromFile), token);
			targets.push(base);
			if (!token.endsWith(".json") && !token.endsWith(".jsonc")) {
				targets.push(`${base}.json`, `${base}.jsonc`);
			}
		} else {
			targets.push(resolve(dirname(fromFile), token));
			let dir = dirname(fromFile);
			for (;;) {
				targets.push(
					join(dir, "node_modules", token, "biome.json"),
					join(dir, "node_modules", token, "biome.jsonc"),
					join(dir, "node_modules", token),
					join(dir, "node_modules", token, "package.json"),
				);
				const parent = dirname(dir);
				if (parent === dir) break;
				dir = parent;
			}
		}
	}
	return targets;
}

function biomeConfigSnapshot(cwd: string): Map<string, string> {
	const snapshot = new Map<string, string>();
	const root = resolve(cwd);
	// `extends` targets (and any other referenced config) steer Biome
	// exactly like the config naming them, so they are snapshotted too,
	// to a fixpoint over every hashed file: a visited set replaces the
	// old depth cap, so chains deeper than any fixed cap, targets under
	// `node_modules`, and targets introduced via a file hashed earlier in
	// the same scan are all reached and hashed.
	const visitedCandidates = new Set<string>();
	const add = (candidate: string): void => {
		if (visitedCandidates.has(candidate)) return;
		visitedCandidates.add(candidate);
		let text: string;
		try {
			text = readFileSync(candidate, "utf8");
		} catch {
			// Absent/unreadable here: not a discoverable config (or the
			// mocked-cwd tests). A later appearance is caught by the diff.
			return;
		}
		snapshot.set(candidate, createHash("sha256").update(text).digest("hex"));
		for (const target of biomeConfigRefTargets(candidate, text)) add(target);
	};
	let dir = root;
	for (;;) {
		add(join(dir, "biome.json"));
		add(join(dir, "biome.jsonc"));
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	// In-tree walk following symlinked directories (a config reachable only
	// through a symlinked parent still steers per-file resolution), with a
	// realpath visit guard so link cycles cannot loop forever. `Dirent`
	// types lie for links, so directory-ness is re-checked with `statSync`.
	const visitedDirs = new Set<string>();
	const walk = (current: string): void => {
		let real = current;
		try {
			real = realpathSync(current);
		} catch {
			// Unresolvable dir (mocked cwd): nothing readable below it either.
		}
		if (visitedDirs.has(real)) return;
		visitedDirs.add(real);
		let entries: Dirent[];
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const child = join(current, entry.name);
			if (entry.name === "biome.json" || entry.name === "biome.jsonc") {
				let isDir = false;
				try {
					isDir = statSync(child).isDirectory();
				} catch {
					isDir = false;
				}
				if (!isDir) add(child);
				continue;
			}
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			let isDir = false;
			try {
				isDir = statSync(child).isDirectory();
			} catch {
				continue;
			}
			if (isDir) walk(child);
		}
	};
	walk(root);
	return snapshot;
}

/**
 * Refuses when a Biome config Biome will load for one of `paths` is not
 * exactly the pre-round snapshot's entry. The snapshot walk covers `cwd`
 * and its ancestors, but a changed file's own ancestor chain can leave
 * that universe (a file above `cwd`, a symlinked parent whose realpath
 * chain the walk's visited-dir guard never spelled that way, or a
 * non-ancestor intermediate directory). Per changed path, every ancestor
 * directory (lexical and realpath-resolved, up to the filesystem root)
 * is checked for `biome.json`/`biome.jsonc`, and each such config's
 * referenced targets are checked recursively - a config (or target)
 * that appeared, vanished, or changed hash versus the pre-round snapshot
 * (keyed by both lexical and real paths) refuses the round, on
 * empty/deletion-only rounds too.
 */
function biomeConfigChangedForPaths(
	before: Map<string, string>,
	cwd: string,
	paths: string[],
): string | null {
	if (paths.length === 0) return null;
	const root = resolve(cwd);
	const known = new Map<string, string>();
	for (const [path, hash] of before) {
		known.set(path, hash);
		try {
			known.set(realpathSync(path), hash);
		} catch {
			// Unresolvable pre-round path: the lexical key above stands.
		}
	}
	const checkFile = (candidate: string): string | null => {
		let exists = false;
		try {
			exists = statSync(candidate).isFile();
		} catch {
			exists = false;
		}
		let normalized = candidate;
		if (exists) {
			try {
				normalized = realpathSync(candidate);
			} catch {
				// Keep the lexical spelling.
			}
		}
		const beforeHash = known.get(normalized) ?? known.get(candidate);
		if (!exists) return beforeHash !== undefined ? candidate : null;
		let hash: string;
		try {
			hash = createHash("sha256").update(readFileSync(candidate)).digest("hex");
		} catch {
			return candidate;
		}
		return beforeHash === hash ? null : candidate;
	};
	const scanned = new Set<string>();
	const scan = (candidate: string): string | null => {
		if (scanned.has(candidate)) return null;
		scanned.add(candidate);
		const changed = checkFile(candidate);
		if (changed) return changed;
		let text: string;
		try {
			text = readFileSync(candidate, "utf8");
		} catch {
			return null;
		}
		for (const target of biomeConfigRefTargets(candidate, text)) {
			const hit = scan(target);
			if (hit) return hit;
		}
		return null;
	};
	for (const path of paths) {
		const abs = resolve(root, path);
		const dirs = new Set<string>();
		let dir = dirname(abs);
		for (;;) {
			dirs.add(dir);
			try {
				dirs.add(realpathSync(dir));
			} catch {
				// Deleted/unresolvable dir: its lexical chain still counts.
			}
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
		// Realpath chain of the (nearest existing) file itself: a symlinked
		// parent resolves outside the lexical chain above.
		let probe = abs;
		for (;;) {
			try {
				let realDir = dirname(realpathSync(probe));
				for (;;) {
					dirs.add(realDir);
					const parent = dirname(realDir);
					if (parent === realDir) break;
					realDir = parent;
				}
				break;
			} catch {
				const parent = dirname(probe);
				if (parent === probe) break;
				probe = parent;
			}
		}
		for (const ancestor of dirs) {
			for (const name of ["biome.json", "biome.jsonc"]) {
				const hit = scan(join(ancestor, name));
				if (hit) return hit;
			}
		}
	}
	return null;
}

/** Lockfiles + manifests: the version anchor must not move mid-round. */
const BIOME_ANCHOR_FILES = [
	"package.json",
	"bun.lock",
	"package-lock.json",
	"yarn.lock",
	"pnpm-lock.yaml",
] as const;

/**
 * Every lockfile/manifest that could anchor the installed Biome: at
 * `cwd`, in every ancestor of `cwd` (the workspace root Biome installs
 * from may sit above a nested `cwd`), and at any depth under `cwd`
 * (skipping `node_modules`/`.git`, following symlinked dirs with a
 * realpath visit guard). A nested anchor planted mid-round - alongside
 * the `node_modules` Biome actually executes from - is diffed like the
 * root copies, never trusted just because it is not at the root.
 */
function biomeAnchorSnapshot(cwd: string): Map<string, string> {
	const snapshot = new Map<string, string>();
	const root = resolve(cwd);
	const add = (path: string): void => {
		try {
			snapshot.set(path, createHash("sha256").update(readFileSync(path)).digest("hex"));
		} catch {
			// Absent/unreadable (mocked cwd or a repo without that lockfile):
			// a later appearance is caught by the diff.
		}
	};
	let dir = root;
	for (;;) {
		for (const name of BIOME_ANCHOR_FILES) add(join(dir, name));
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	const visitedDirs = new Set<string>();
	const walk = (current: string): void => {
		let real = current;
		try {
			real = realpathSync(current);
		} catch {
			// Unresolvable dir (mocked cwd): nothing readable below it either.
		}
		if (visitedDirs.has(real)) return;
		visitedDirs.add(real);
		let entries: Dirent[];
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			const child = join(current, entry.name);
			if ((BIOME_ANCHOR_FILES as readonly string[]).includes(entry.name)) {
				let isDir = false;
				try {
					isDir = statSync(child).isDirectory();
				} catch {
					isDir = false;
				}
				if (!isDir) add(child);
				continue;
			}
			let isDir = false;
			try {
				isDir = statSync(child).isDirectory();
			} catch {
				continue;
			}
			if (isDir) walk(child);
		}
	};
	walk(root);
	return snapshot;
}

function isBiomeAnchorPath(path: string): boolean {
	const base = path.split("/").at(-1);
	return (BIOME_ANCHOR_FILES as readonly string[]).includes(base ?? "");
}

function sameBiomeConfigSnapshot(a: Map<string, string>, b: Map<string, string>): boolean {
	if (a.size !== b.size) return false;
	for (const [path, hash] of a) if (b.get(path) !== hash) return false;
	return true;
}

/**
 * Paths safe to hand to Biome from untrusted changed paths: leading-`-`
 * names are rejected (they would parse as CLI options, e.g.
 * `--config-path=...`, steering the trusted ship loop), collapsed untracked
 * directories (trailing `/`) are dropped (passing one would expand `--write`
 * far beyond the files actually changed), paths escaping `cwd` are dropped,
 * and symlinks / non-regular files are dropped so `biome check --write`
 * cannot write through a link to a target outside the repo (invisible to
 * the later `git add -A`, which stages only the link). The leaf `lstat` is
 * not enough: a symlinked *parent* directory inside the repo pointing
 * outside passes it (the leaf stats the outside file), so whenever the
 * path (or its nearest existing ancestor) can be `realpath`ed, the real
 * path must stay inside the real `cwd`. A path that cannot be `lstat`ed
 * (e.g. under a mocked cwd in tests, where `cwd` itself does not exist) is
 * kept: Biome surfaces the unmatched-path error itself. Any symlink
 * component (leaf or intermediate directory) is rejected per se, not only
 * when it resolves outside `cwd`: an intermediate link to a gitignored
 * in-repo target (e.g. under `node_modules`) would let `--write` modify a
 * file `git add -A` never stages. Paths with a `node_modules`/`.git`
 * segment are rejected outright. Callers also pass `--` before
 * the paths (defense in depth against option parsing).
 */
export function biomeSafePaths(cwd: string, changed: string[]): string[] {
	const root = resolve(cwd);
	let rootReal: string | null = null;
	try {
		rootReal = realpathSync(root);
	} catch {
		rootReal = null;
	}
	// A `cwd` that exists but cannot be realpathed (transient failure, raced
	// symlink chain) must fail closed per-path below; the lenient lexical
	// fallback is only for a `cwd` that does not exist at all (mocked tests).
	let rootExists = false;
	try {
		lstatSync(root);
		rootExists = true;
	} catch {
		rootExists = false;
	}
	const insideRoot = (real: string): boolean =>
		rootReal !== null && (real === rootReal || real.startsWith(`${rootReal}${sep}`));
	return changed.filter((path) => {
		if (!path || path.startsWith("-") || path.endsWith("/")) return false;
		if (isBiomeConfigPath(path)) return false;
		const abs = resolve(root, path);
		if (abs !== root && !abs.startsWith(`${root}${sep}`)) return false;
		if (path.split("/").some((segment) => segment === "node_modules" || segment === ".git"))
			return false;
		try {
			if (rootReal !== null) {
				// Every component must be a non-symlink (directories, then a
				// regular leaf file): a symlinked intermediate directory is
				// rejected even when its target stays inside `cwd`.
				const segments = relative(root, abs)
					.split(sep)
					.filter((s) => s.length > 0);
				if (segments.length === 0) return false;
				let current = root;
				for (let i = 0; i < segments.length; i++) {
					current = join(current, segments[i] as string);
					const stat = lstatSync(current);
					if (stat.isSymbolicLink()) return false;
					if (i === segments.length - 1 ? !stat.isFile() : !stat.isDirectory()) return false;
				}
				try {
					if (!insideRoot(realpathSync(abs))) return false;
				} catch {
					return false;
				}
			} else if (rootExists) {
				// Real workspace whose root will not realpath: no intermediate
				// symlink check is possible, so nothing is safe to hand over.
				return false;
			} else {
				const stat = lstatSync(abs);
				if (stat.isSymbolicLink() || !stat.isFile()) return false;
			}
		} catch {
			// Fail closed: an unstatable path in a real workspace (missing,
			// raced away, transient error) is dropped, never handed to Biome
			// on the assumption it resolves safely later - the caller refuses
			// the commit for any dropped path. Only when `cwd` itself does not
			// exist (mocked cwd in unit tests, where the fake `run` stands in
			// for Biome) is the lexical result kept.
			if (rootReal !== null || rootExists) return false;
		}
		return true;
	});
}

/**
 * Env overrides for both Biome legs: the JS launcher honours `BIOME_BINARY`
 * over its platform package, and Node honours `NODE_PATH`/`NODE_OPTIONS`
 * for module resolution, so an inherited value could redirect execution
 * outside the fingerprinted `node_modules` tree. Empty values neutralise
 * each redirect (`BIOME_BINARY=""` is falsy in the launcher); native
 * loader variables are cleared the same way.
 */
const BIOME_SAFE_ENV: Record<string, string> = {
	BIOME_BINARY: "",
	NODE_PATH: "",
	NODE_OPTIONS: "",
	LD_PRELOAD: "",
	LD_LIBRARY_PATH: "",
	DYLD_INSERT_LIBRARIES: "",
	DYLD_LIBRARY_PATH: "",
};

/** Fingerprint of the pinned Biome entry point before the fixer runs. */
interface BiomeFingerprint {
	real: string;
	hash: string;
	/**
	 * Hash of the whole `node_modules` tree: the `@biomejs` scope, `.bin`,
	 * and every sibling/nested package the launcher could load or resolve
	 * (require.resolve candidates shadow packages nested under the biome
	 * package, and `.bin` itself) - not only the `@biomejs` scope.
	 */
	treeHash: string;
	/** Lockfile/pin anchor captured pre-fixer with this fingerprint. */
	anchor: BiomeAnchorVersions;
}

/**
 * Recursive content hash of a directory tree: sorted relative paths, file
 * contents, symlink targets, and non-regular markers. Hashing only the bin
 * entry would miss a shim imported by it from elsewhere in the package (or
 * the native CLI package it spawns), so the gate fingerprints the tree -
 * the whole `node_modules`, covering sibling loader packages and nested
 * `node_modules` shadowing outside the `@biomejs` scope as well.
 */
function biomeTreeHash(root: string): string | null {
	try {
		const hash = createHash("sha256");
		// Recursion-stack realpaths only: a link cycle back into an ancestor
		// is a marker, but a target tree reached again through another link
		// (`.bin`/`@biomejs` spellings of the same payload) is re-walked and
		// its file contents re-hashed at every reach. Hashing a linked
		// payload only once let the second reach's spelling hide a swap
		// behind an unchanged link target from this fingerprint.
		const stack = new Set<string>();
		const walk = (dir: string, rel: string): void => {
			let realDir = dir;
			try {
				realDir = realpathSync(dir);
			} catch {
				// Broken/unresolvable dir: readdir below fails closed (null).
			}
			if (stack.has(realDir)) {
				hash.update(`V ${rel} -> ${realDir}\n`);
				return;
			}
			stack.add(realDir);
			try {
				const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
					a.name.localeCompare(b.name),
				);
				for (const entry of entries) {
					const childRel = rel ? `${rel}/${entry.name}` : entry.name;
					const child = join(dir, entry.name);
					if (entry.isSymbolicLink()) {
						// Hash the link target string AND the resolved target's
						// content: a payload swapped behind an unchanged link
						// (target file/dir outside the tree) must move the hash.
						hash.update(`L ${childRel} -> ${readlinkSync(child)}\n`);
						try {
							const real = realpathSync(child);
							hash.update(`R ${childRel} = ${real}\n`);
							const stat = statSync(child);
							if (stat.isFile()) {
								hash.update(`S ${childRel}\0`);
								hash.update(readFileSync(child));
								hash.update("\n");
							} else if (stat.isDirectory()) {
								walk(child, `${childRel}/~link~`);
							} else {
								hash.update(`O ${childRel}\n`);
							}
						} catch {
							hash.update(`B ${childRel}\n`);
						}
					} else if (entry.isDirectory()) {
						hash.update(`D ${childRel}\n`);
						walk(child, childRel);
					} else if (entry.isFile()) {
						hash.update(`F ${childRel}\0`);
						hash.update(readFileSync(child));
						hash.update("\n");
					} else {
						hash.update(`O ${childRel}\n`);
					}
				}
			} finally {
				stack.delete(realDir);
			}
		};
		walk(root, "");
		return hash.digest("hex");
	} catch {
		return null;
	}
}

/**
 * `@biomejs/biome` version recorded in any lockfile at `cwd`, if parseable:
 * bun.lock (the recorded `pkg@version` entry, in either shape), npm
 * package-lock.json (modern `packages` and legacy `dependencies`), yarn,
 * and pnpm. Returns null only when no lockfile yields a version - the
 * caller treats that as "no anchor" and fails closed, never skips.
 */
/** A full exact semver (no ranges, no trailing `|| ...` alternatives). */
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function firstExactVersion(text: string, re: RegExp): string | null {
	for (const match of text.matchAll(re)) {
		const captured = match[1];
		if (captured && EXACT_VERSION_RE.test(captured)) return captured;
	}
	return null;
}

function lockVersionFromText(name: string, text: string): string | null {
	if (name === "bun.lock") {
		// Only an exact recorded `pkg@version` counts: a range/workspace
		// capture is not an anchor and must fail closed upstream.
		return (
			firstExactVersion(text, /"@biomejs\/biome":\s*\[\s*"@biomejs\/biome@([^"]+)"/g) ??
			firstExactVersion(text, /"@biomejs\/biome@([^"]+)"/g)
		);
	}
	if (name === "package-lock.json") {
		try {
			const lock = JSON.parse(text) as {
				packages?: Record<string, { version?: unknown }>;
				dependencies?: Record<string, { version?: unknown }>;
			};
			const version =
				lock.packages?.["node_modules/@biomejs/biome"]?.version ??
				lock.dependencies?.["@biomejs/biome"]?.version;
			return typeof version === "string" && EXACT_VERSION_RE.test(version) ? version : null;
		} catch {
			return null;
		}
	}
	if (name === "yarn.lock") {
		return firstExactVersion(text, /@biomejs\/biome@[^:\n]*:\s*\n\s*version\s+"?([^"\s]+)"?/g);
	}
	if (name === "pnpm-lock.yaml") {
		return firstExactVersion(text, /^[ \t]*'?@biomejs\/biome@([^':\s]+)'?:/gm);
	}
	return null;
}

function exactPinFromManifestText(text: string): string | null {
	try {
		const rootPkg = JSON.parse(text) as {
			devDependencies?: Record<string, unknown>;
			dependencies?: Record<string, unknown>;
		};
		const pin =
			rootPkg.devDependencies?.["@biomejs/biome"] ?? rootPkg.dependencies?.["@biomejs/biome"];
		return typeof pin === "string" && EXACT_VERSION_RE.test(pin) ? pin : null;
	} catch {
		return null;
	}
}

function biomeLockfileVersion(cwd: string): string | null {
	for (const name of ["bun.lock", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"] as const) {
		try {
			const version = lockVersionFromText(name, readFileSync(join(cwd, name), "utf8"));
			if (version) return version;
		} catch {
			// Absent/unreadable (mocked cwd): try the next lockfile.
		}
	}
	return null;
}

/** Pre-round anchor values, captured before the fixer runs and never re-read live at validation time. */
interface BiomeAnchorVersions {
	lockVersion: string | null;
	exactPin: string | null;
}

function biomeAnchorVersions(cwd: string): BiomeAnchorVersions {
	let exactPin: string | null = null;
	try {
		exactPin = exactPinFromManifestText(readFileSync(join(cwd, "package.json"), "utf8"));
	} catch {
		exactPin = null;
	}
	return { lockVersion: biomeLockfileVersion(cwd), exactPin };
}

/**
 * Fingerprints `node_modules/.bin/biome` (realpath + content hash + the
 * whole `node_modules` tree the launcher loads/resolves from), or null
 * when it cannot be read here (absent, e.g. a mocked cwd in tests).
 */
function biomeFingerprint(cwd: string): BiomeFingerprint | null {
	try {
		const real = realpathSync(join(cwd, "node_modules", ".bin", "biome"));
		const hash = createHash("sha256").update(readFileSync(real)).digest("hex");
		realpathSync(join(cwd, "node_modules", "@biomejs", "biome"));
		const treeHash = biomeTreeHash(join(cwd, "node_modules"));
		if (treeHash === null) return null;
		// Anchor values captured with the fingerprint, before the fixer
		// runs: validation compares against these (or the committed
		// lockfile override in fixMuseFindings), never a live re-read a
		// coordinated lockfile+package tamper could self-satisfy.
		return { real, hash, treeHash, anchor: biomeAnchorVersions(cwd) };
	} catch {
		return null;
	}
}

/**
 * Validates the Biome binary about to execute against the fingerprint taken
 * before the (untrusted) fixer ran: `.bin/biome` is gitignored and invisible
 * in the diff, so the fixer could replace it with a shim exiting 0 and
 * fabricate a clean gate. It must resolve (realpath) to a regular file
 * inside the lockfile-installed `@biomejs/biome` package, that package must
 * identify itself by name, and neither the resolved target nor its content
 * may have changed since the fingerprint. A binary that is simply absent
 * (mocked cwd) keeps the plain path and lets the spawn fail as a tool
 * failure; one that appeared, disappeared, moved, or changed is refused.
 */
function pinnedBiome(
	cwd: string,
	before: BiomeFingerprint | null,
): { path: string } | { error: string } {
	const bin = join(cwd, "node_modules", ".bin", "biome");
	try {
		lstatSync(bin);
	} catch {
		if (before) {
			return { error: "pinned biome disappeared during the fix round; fix commit refused" };
		}
		// Fail closed in a real workspace: no pre-round fingerprint and no
		// binary means there is no lockfile-installed Biome to execute. The
		// plain path is kept only for a nonexistent (mocked-test) cwd, where
		// a fake `run` stands in for the spawn and no real code would run.
		let realWorkspace = false;
		try {
			realpathSync(cwd);
			realWorkspace = true;
		} catch {
			realWorkspace = false;
		}
		return realWorkspace
			? {
					error:
						"pinned biome is not installed in this workspace (no pre-round fingerprint); fix commit refused",
				}
			: { path: bin };
	}
	if (!before) {
		return {
			error:
				"pinned biome appeared during the fix round (not lockfile-installed beforehand); fix commit refused",
		};
	}
	let real: string;
	let pkgReal: string;
	try {
		real = realpathSync(bin);
		pkgReal = realpathSync(join(cwd, "node_modules", "@biomejs", "biome"));
	} catch (error) {
		return {
			error: `pinned biome cannot be resolved to the @biomejs/biome package (${error instanceof Error ? error.message : String(error)}); fix commit refused`,
		};
	}
	if (real !== pkgReal && !real.startsWith(`${pkgReal}${sep}`)) {
		return {
			error: `pinned biome resolves outside the @biomejs/biome package (${real}); fix commit refused`,
		};
	}
	try {
		if (!statSync(real).isFile()) {
			return { error: `pinned biome is not a regular file (${real}); fix commit refused` };
		}
		const pkg = JSON.parse(readFileSync(join(pkgReal, "package.json"), "utf8")) as {
			name?: unknown;
			version?: unknown;
			bin?: unknown;
		};
		if (pkg.name !== "@biomejs/biome") {
			return {
				error: "pinned biome package does not identify as @biomejs/biome; fix commit refused",
			};
		}
		// Independent version anchor, fail closed: `package.json` inside the
		// (fixer-writable) installed package is attacker-controlled, so its
		// version must match the lockfile - or, absent a parseable lockfile
		// entry, an exact rootManifest pin. With neither anchor the round is
		// refused rather than the check skipped: a package tampered before
		// the fingerprint was taken (this or an earlier round, any version)
		// would otherwise pass name/tree checks against its poisoned baseline.
		// Use the pre-fingerprint anchor (committed-lockfile override applied
		// in fixMuseFindings), never the live workspace files: a tamper
		// planted before the round or coordinated mid-round cannot anchor a
		// backdoored package by editing the lockfile to match it.
		const lockVersion = before.anchor.lockVersion;
		const exactPin = before.anchor.exactPin;
		if (typeof pkg.version !== "string") {
			return { error: "pinned biome package reports no version; fix commit refused" };
		}
		if (lockVersion !== null && pkg.version !== lockVersion) {
			return {
				error: `pinned biome version ${pkg.version} does not match lockfile ${lockVersion}; fix commit refused`,
			};
		}
		if (exactPin !== null && pkg.version !== exactPin) {
			return {
				error: `pinned biome version ${pkg.version} does not match package.json pin ${exactPin}; fix commit refused`,
			};
		}
		if (lockVersion === null && exactPin === null) {
			return {
				error:
					"pinned biome has no lockfile or exact package.json version anchor; fix commit refused",
			};
		}
		// The resolved bin must be the package's declared `bin` entry.
		const declaredBin =
			typeof pkg.bin === "string"
				? pkg.bin
				: pkg.bin !== null &&
						typeof pkg.bin === "object" &&
						typeof (pkg.bin as Record<string, unknown>).biome === "string"
					? ((pkg.bin as Record<string, unknown>).biome as string)
					: null;
		if (declaredBin === null) {
			return {
				error: "pinned biome package declares no bin entry; fix commit refused",
			};
		}
		if (real !== realpathSync(join(pkgReal, declaredBin))) {
			return {
				error:
					"pinned biome does not resolve to the package's declared bin entry; fix commit refused",
			};
		}
		// `package.json` is attacker-writable, so its declared bin must also
		// be the published launcher layout, not merely self-consistent: a
		// pre-round tamper could otherwise repoint `bin` at a payload inside
		// the package (with `.bin/biome` following) and pass the check above.
		if (declaredBin !== "bin/biome") {
			return {
				error: "pinned biome package declares an unexpected bin entry; fix commit refused",
			};
		}
		// The launcher execs a platform binary from a sibling `@biomejs/cli-*`
		// package: every such package present must identify as its own
		// `@biomejs/cli-*` name at the same anchored version and resolve
		// inside `node_modules`, or the pinned check refuses before either
		// leg executes it (the tree hash still catches in-round swaps).
		const modulesReal = realpathSync(join(cwd, "node_modules"));
		for (const entry of readdirSync(join(cwd, "node_modules", "@biomejs"))) {
			if (!entry.startsWith("cli-")) continue;
			const cliDir = join(cwd, "node_modules", "@biomejs", entry);
			if (!statSync(cliDir).isDirectory()) continue;
			const cliReal = realpathSync(cliDir);
			if (cliReal !== modulesReal && !cliReal.startsWith(`${modulesReal}${sep}`)) {
				return {
					error: `pinned biome cli package resolves outside node_modules (${entry}); fix commit refused`,
				};
			}
			const cliPkg = JSON.parse(readFileSync(join(cliReal, "package.json"), "utf8")) as {
				name?: unknown;
				version?: unknown;
			};
			if (cliPkg.name !== `@biomejs/${entry}` || cliPkg.version !== pkg.version) {
				return {
					error: `pinned biome cli package ${entry} does not match the anchored biome version; fix commit refused`,
				};
			}
		}
		const hash = createHash("sha256").update(readFileSync(real)).digest("hex");
		if (real !== before.real || hash !== before.hash) {
			return { error: "pinned biome changed during the fix round; fix commit refused" };
		}
		if (biomeTreeHash(join(cwd, "node_modules")) !== before.treeHash) {
			return {
				error: "pinned biome node_modules tree changed during the fix round; fix commit refused",
			};
		}
	} catch (error) {
		return {
			error: `pinned biome validation failed (${error instanceof Error ? error.message : String(error)}); fix commit refused`,
		};
	}
	return { path: bin };
}

/**
 * The fixer instruction for one round: the findings it must apply. The caller commits;
 * the child must not (no shell), must not push, and must keep the diff minimal.
 */
export function museFixPrompt(findings: ReviewComment[], headSha: string, round: number): string {
	// Findings carry their ledger ids (Greptile-Parity Phase 2): the fixer is
	// handed the ids it must address, so the round binds to records, not to
	// comment text. A finding without an id (a provider outside the ledger
	// path) renders as before.
	const lines = findings.map((finding) =>
		`- ${finding.findingId ? `[${finding.findingId}] ` : ""}${finding.body.split("\n")[0]}`.replace(
			/ +/g,
			" ",
		),
	);
	return [
		"You are fixing review findings in this repository checkout. The review scored below 5/5.",
		`Round ${round}: apply every finding below to the files it names, with the smallest edit that resolves it, then stop.`,
		"Do not commit, push, amend, or open pull requests; the caller commits. Do not use the network.",
		`Reviewed commit: ${headSha}.`,
		"Findings:",
		...lines,
		"Reply with one line per file you changed.",
	].join("\n");
}

/**
 * Applies the findings with the Omp-backed fixer and commits them. Exit non-zero, or a
 * git failure, is `{ ok: false }`; no workspace change is `{ ok: true, committed: false }`
 * and the loop stops (there is nothing to re-review).
 */
export async function fixMuseFindings(input: {
	run?: Run;
	cwd: string;
	findings: ReviewComment[];
	/** Head the findings were reviewed on; the base of the fix commit. */
	headSha: string;
	/** 1-based round, named in the fix commit. */
	round: number;
	author?: MuseFixAuthor;
	/** Bound on each child process (muse exec, git). */
	timeoutMs?: number;
	now?: () => number;
	/** CI uplift prefix (trusted, our own text) prepended to the fix prompt; absent = unchanged. */
	promptPrefix?: string;
}): Promise<MuseFixResult> {
	const run = input.run ?? defaultRun;
	const timeoutMs = input.timeoutMs ?? MUSE_FIX_TIMEOUT_MS;
	const failed = (error: string): MuseFixResult => ({ ok: false, error: shortError(error) });
	// Fixer chain (hierarchy): the pinned muse fixer first; on ANY spawn
	// failure (throw or non-zero exit) the same fix prompt retries through
	// omp (`--approval-mode yolo`), then qwen (`--approval-mode auto-edit`),
	// both with writes allowed so the fallback can actually edit files.
	// ULTRATHINK_CHILD=1 marks every fixer child so hooks do not recurse.
	// Git handling below is unchanged whichever fixer applied the edits.
	// Fingerprint the pinned Biome binary before the untrusted fixer runs, so
	// a shim swapped in during the round is detected at the gate below.
	const biomeBefore = biomeFingerprint(input.cwd);
	const biomeConfigBefore = biomeConfigSnapshot(input.cwd);
	const biomeAnchorBefore = biomeAnchorSnapshot(input.cwd);
	// Trusted anchor override: the lockfile/manifest as committed at the
	// reviewed head (`git show`), captured before the fixer runs. A
	// backdoored package planted before the round self-consistently with
	// the workspace lockfile cannot move this anchor; where no committed
	// copy is obtainable (mocked cwd) the pre-fixer workspace capture in
	// the fingerprint stands.
	if (biomeBefore) {
		for (const name of BIOME_ANCHOR_FILES) {
			try {
				const shown = run(["git", "show", `${input.headSha}:${name}`], {
					cwd: input.cwd,
					timeoutMs,
				});
				if (shown.exitCode !== 0 || !shown.stdout) continue;
				if (name === "package.json") {
					const pin = exactPinFromManifestText(shown.stdout);
					if (pin) biomeBefore.anchor.exactPin = pin;
				} else {
					const version = lockVersionFromText(name, shown.stdout);
					if (version) biomeBefore.anchor.lockVersion = version;
				}
			} catch {
				// Unavailable transport/mock: keep the pre-fixer capture.
			}
		}
	}
	const prompt = `${input.promptPrefix ? `${input.promptPrefix}\n\n` : ""}${museFixPrompt(input.findings, input.headSha, input.round)}`;
	const dir = mkdtempSync(join(tmpdir(), "ultrathink-muse-fix-"));
	const promptFile = join(dir, "prompt.txt");
	try {
		writeFileSync(promptFile, prompt, { encoding: "utf8", mode: 0o600 });
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		return failed(
			`muse fix prompt file failed (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	const attempts: { fixer: MuseFixer; argv: string[] }[] = [
		{
			fixer: "muse",
			argv: [
				"env",
				"ULTRATHINK_CHILD=1",
				"muse",
				"exec",
				"--json",
				"--disable-shell",
				"--disable-web-tools",
				"--disable-request-user-input",
				"--approval-mode",
				"never",
				"--max-model-steps",
				String(MUSE_FIX_MAX_MODEL_STEPS),
				"--model",
				MUSE_REVIEW_MODEL,
				"--reasoning-effort",
				DEFAULT_MUSE_CONFIG.reasoningEffort,
				"--prompt-file",
				promptFile,
			],
		},
		{
			fixer: "omp",
			argv: ["env", "ULTRATHINK_CHILD=1", "omp", "-p", prompt, "--approval-mode", "yolo"],
		},
		{
			fixer: "qwen",
			argv: [
				"env",
				"ULTRATHINK_CHILD=1",
				"qwen",
				"-p",
				prompt,
				"--approval-mode",
				"auto-edit",
				"-m",
				QWEN_REVIEW_MODEL,
			],
		},
	];
	let fixer: MuseFixer | undefined;
	const failures: string[] = [];
	try {
		for (const attempt of attempts) {
			let reply: { exitCode: number; stdout: string; stderr: string };
			try {
				reply = run(attempt.argv, { cwd: input.cwd, timeoutMs });
			} catch (error) {
				failures.push(
					`${attempt.fixer} spawn failed: ${error instanceof Error ? error.message : String(error)}`,
				);
				continue;
			}
			if (reply.exitCode !== 0) {
				failures.push(`${attempt.fixer} fix failed (exit ${reply.exitCode}): ${reply.stderr}`);
				continue;
			}
			fixer = attempt.fixer;
			break;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (!fixer) {
		return failed(`fixer failed on all transports: ${failures.join("; ")}`);
	}
	// `-z`: verbatim, NUL-terminated paths - no C-quoting of spaces/non-ASCII
	// names and no ` -> ` separator to mis-split (see changedPathsFromStatus).
	// `--untracked-files=all`: expand untracked directories to their files so a
	// collapsed `?? dir/` never reaches Biome and expands `--write` unchecked.
	const status = run(["git", "status", "--porcelain", "-z", "--untracked-files=all"], {
		cwd: input.cwd,
		timeoutMs,
	});
	if (status.exitCode !== 0) return failed(`git status failed: ${status.stderr}`);
	const author: MuseFixAuthor = input.author ?? MUSE_FIX_BOT_AUTHOR;
	// Parse losslessly first: malformed porcelain (incl. a rename with no
	// source field) must refuse, never let `git add -A` commit the path the
	// parser dropped.
	const parsed = parseStatus(status.stdout);
	if (parsed.malformed) {
		return failed("malformed git status output during the fix round; fix commit refused");
	}
	// Fail closed before staging/committing - on EVERY round shape, including
	// empty and deletion-only rounds: a Biome config (or its `extends`
	// target, incl. via symlinked dirs) that appeared, vanished, or changed,
	// and any lockfile/manifest anchoring the pinned version, refuses the
	// round. Validating only when lintable paths remain would let a tamper
	// round poison the next round's trusted baseline fingerprint.
	if (!sameBiomeConfigSnapshot(biomeConfigBefore, biomeConfigSnapshot(input.cwd))) {
		return failed("biome configuration changed during the fix round; fix commit refused");
	}
	if (!sameBiomeConfigSnapshot(biomeAnchorBefore, biomeAnchorSnapshot(input.cwd))) {
		return failed(
			"biome lockfile or package.json changed during the fix round; fix commit refused",
		);
	}
	// Configs Biome loads for a changed file can sit outside the snapshot
	// walk's universe (above `cwd`, behind a symlinked parent): check every
	// changed path's ancestor chain against the pre-round snapshot, on
	// empty and deletion-only rounds too, before any staging/commit.
	if (biomeConfigChangedForPaths(biomeConfigBefore, input.cwd, parsed.allPaths)) {
		return failed("biome configuration changed during the fix round; fix commit refused");
	}
	// Config/anchor checks cover deletions and rename sources too: deleting
	// a stricter nested config, or renaming a config/anchor away to an
	// ordinary name, is a changed config/anchor, not an invisible deletion.
	const configChanged = parsed.allPaths.filter(isBiomeConfigPath);
	if (configChanged.length > 0) {
		return failed(
			`biome configuration file(s) changed (${configChanged.join(", ")}); fix commit refused`,
		);
	}
	const anchorChanged = parsed.allPaths.filter(isBiomeAnchorPath);
	if (anchorChanged.length > 0) {
		return failed(
			`lockfile or package.json changed (${anchorChanged.join(", ")}); fix commit refused`,
		);
	}
	const rawChanged = parsed.paths;
	if (parsed.allPaths.length === 0) {
		// No tracked change: still validate the pinned binary against the
		// pre-round fingerprint before reporting a clean no-op, so tampering
		// node_modules in an empty round is refused instead of baselined.
		const pinnedEmpty = pinnedBiome(input.cwd, biomeBefore);
		if ("error" in pinnedEmpty) return failed(pinnedEmpty.error);
		return { ok: true, headSha: input.headSha, committed: false, fixer };
	}
	// Any path Biome cannot safely verify (unsafe, escaping, symlink,
	// non-regular, unstatable, trailing-slash) refuses the commit instead of
	// being silently excluded from verification while `git add -A` commits it.
	const changed = biomeSafePaths(input.cwd, rawChanged);
	const dropped = rawChanged.filter((path) => !changed.includes(path));
	if (dropped.length > 0) {
		return failed(
			`unsafe or unverifiable changed path(s) dropped from biome verification (${dropped.join(", ")}); fix commit refused`,
		);
	}
	// Validate the pinned binary unconditionally (deletion-only rounds have
	// no lintable paths but still commit via `git add -A`), before staging.
	const pinnedPre = pinnedBiome(input.cwd, biomeBefore);
	if ("error" in pinnedPre) return failed(pinnedPre.error);
	// Stage exactly the parsed status paths (live, deleted and rename
	// sources), never a bare `git add -A`: a path that appeared after the
	// status snapshot (raced in, or created by the autofix leg) must not
	// enter the index unverified while dropped paths stay refused above.
	const stagePaths = [...new Set(parsed.allPaths)];
	const add = run(["git", "add", "-A", "--", ...stagePaths], { cwd: input.cwd, timeoutMs });
	if (add.exitCode !== 0) return failed(`git add failed: ${add.stderr}`);
	// Gate parity (fix-loop churn): a fix commit that turns "Check and test (Bun
	// latest)" red costs another full review round. Run the repo's own Biome
	// autofix over exactly the files this round changed, re-stage, then verify.
	// Violations that survive autofix abort the commit leg: the loop stops with
	// the reason, which the verdict artefact records, and no red code is pushed.
	// Scoring, the gate, and the merge decision are untouched.
	if (changed.length > 0) {
		// The repo's own pinned Biome (package.json devDependency via the lockfile
		// install), never a bare `bunx biome` fetch - parity with the CI gate.
		// `.bin/biome` is gitignored and fixer-writable, so only execute it when
		// it still resolves, unchanged, into the installed @biomejs/biome package.
		// No `--no-errors-on-unmatched`: deletions are already excluded above, so
		// an unmatched path is a real error and must fail the gate, not skip it.
		const biome = pinnedPre.path;
		const autofix = run([biome, "check", "--write", "--", ...changed], {
			cwd: input.cwd,
			timeoutMs,
			env: BIOME_SAFE_ENV,
		});
		// Exit 1 means Biome ran and diagnostics remain (unsafe fixes it cannot
		// apply) - the verify leg below judges those. Any other non-zero exit
		// (2 config/CLI error, 124 deadline, 127 spawn failure) means Biome did
		// not run at all: refuse as a tool failure, do not mislabel it lint.
		if (biomeToolFailed(autofix.exitCode)) {
			return failed(
				`biome autofix could not run (exit ${autofix.exitCode}): ${autofix.stdout || autofix.stderr}`,
			);
		}
		// Re-validate between the legs: code the autofix leg executed (or a
		// tamper racing it) must not swap the binary - or plant a Biome
		// config - unchecked before the gating verify leg executes it.
		const pinnedVerify = pinnedBiome(input.cwd, biomeBefore);
		if ("error" in pinnedVerify) return failed(pinnedVerify.error);
		if (!sameBiomeConfigSnapshot(biomeConfigBefore, biomeConfigSnapshot(input.cwd))) {
			return failed("biome configuration changed during the fix round; fix commit refused");
		}
		if (!sameBiomeConfigSnapshot(biomeAnchorBefore, biomeAnchorSnapshot(input.cwd))) {
			return failed(
				"biome lockfile or package.json changed during the fix round; fix commit refused",
			);
		}
		const restage = run(["git", "add", "-A", "--", ...stagePaths], { cwd: input.cwd, timeoutMs });
		if (restage.exitCode !== 0) return failed(`git add after autofix failed: ${restage.stderr}`);
		// Matches the CI lint gate (`biome check --error-on-warnings`).
		const verify = run([pinnedVerify.path, "check", "--error-on-warnings", "--", ...changed], {
			cwd: input.cwd,
			timeoutMs,
			env: BIOME_SAFE_ENV,
		});
		if (biomeToolFailed(verify.exitCode)) {
			return failed(
				`biome check could not run (exit ${verify.exitCode}): ${verify.stdout || verify.stderr}; fix commit refused`,
			);
		}
		if (verify.exitCode !== 0) {
			return failed(
				`biome check still failing after autofix on ${changed.join(", ")}; fix commit refused: ${verify.stdout || verify.stderr}`,
			);
		}
		// Re-validate after the verify leg too: a payload swapped behind an
		// unchanged symlink target while verify executed must refuse the
		// commit, not ride the already-open image past the gate.
		const pinnedPost = pinnedBiome(input.cwd, biomeBefore);
		if ("error" in pinnedPost) return failed(pinnedPost.error);
		if (!sameBiomeConfigSnapshot(biomeConfigBefore, biomeConfigSnapshot(input.cwd))) {
			return failed("biome configuration changed during the fix round; fix commit refused");
		}
		if (!sameBiomeConfigSnapshot(biomeAnchorBefore, biomeAnchorSnapshot(input.cwd))) {
			return failed(
				"biome lockfile or package.json changed during the fix round; fix commit refused",
			);
		}
		if (biomeConfigChangedForPaths(biomeConfigBefore, input.cwd, parsed.allPaths)) {
			return failed("biome configuration changed during the fix round; fix commit refused");
		}
	}
	const commit = run(
		[
			"git",
			"-c",
			`user.name=${author.name}`,
			"-c",
			`user.email=${author.email}`,
			"commit",
			"-m",
			`ship: address muse review findings (round ${input.round})`,
		],
		{ cwd: input.cwd, timeoutMs },
	);
	if (commit.exitCode !== 0) return failed(`git commit failed: ${commit.stderr}`);
	const head = run(["git", "rev-parse", "HEAD"], { cwd: input.cwd, timeoutMs });
	if (head.exitCode !== 0 || !head.stdout.trim()) {
		return failed(`git rev-parse HEAD failed: ${head.stderr}`);
	}
	return { ok: true, headSha: head.stdout.trim(), committed: true, fixer };
}

export interface MuseFixLoopInput {
	run?: Run;
	cwd: string;
	/** First review, already run by the review step: round 1, never re-run. */
	initial: ReviewResult;
	/** Head `initial` reviewed. */
	headSha: string;
	/** Commit identity; defaults to the CI bot. */
	author?: MuseFixAuthor;
	/** Bound on each child process (muse exec, git). */
	timeoutMs?: number;
	now?: () => number;
	/** Reviews one head (round 2+): the same reviewer the first round used. */
	review: (headSha: string) => Promise<ReviewResult>;
	/** Applies findings and commits; defaults to the headless `muse exec` fixer. */
	fix?: MuseFix;
	/** The merge gate's review side: true when the review passes. */
	passes: (result: ReviewResult) => boolean;
	/** One-line audit detail per round; defaults to the review's error. */
	detail?: (result: ReviewResult) => string | undefined;
}

export interface MuseFixLoopOutcome {
	/** Every review round in order, starting with `initial`. */
	rounds: ReviewResult[];
	/** One audit attempt per round, aligned with `rounds`. */
	attempts: ShipAttempt[];
	/** Head the last round reviewed. */
	headSha: string;
	/** "passed": a round passed; "blocked": the review itself blocked; "needs-fixes": the loop converged without passing. */
	status: "passed" | "blocked" | "needs-fixes";
	/** Why a non-passing loop stopped. */
	reason?: string;
}

/**
 * Runs the review->fix->review loop to its end: the first passing round stops it; a
 * fixer that fails, commits nothing, or returns to an already-reviewed head stops it
 * with needs-fixes (convergence - nothing left to iterate on). Failed or timed-out
 * reviews carry no findings, so the fixer never runs on them. Every round records
 * one ShipAttempt for the audit trail.
 */
export async function runMuseFixLoop(input: MuseFixLoopInput): Promise<MuseFixLoopOutcome> {
	const run = input.run ?? defaultRun;
	const now = input.now ?? Date.now;
	const fix: MuseFix =
		input.fix ??
		((findings, headSha, round) =>
			fixMuseFindings({
				run,
				cwd: input.cwd,
				findings,
				headSha,
				round,
				...(input.author !== undefined ? { author: input.author } : {}),
				timeoutMs: input.timeoutMs ?? MUSE_FIX_TIMEOUT_MS,
			}));
	const rounds: ReviewResult[] = [];
	const attempts: ShipAttempt[] = [];
	let head = input.headSha;
	const record = (result: ReviewResult): void => {
		rounds.push(result);
		const detail = input.detail === undefined ? result.error : input.detail(result);
		attempts.push({
			at: now(),
			step: "review",
			headSha: head,
			outcome:
				result.status === "failed" || result.status === "timeout"
					? result.status
					: input.passes(result)
						? "passed"
						: "needs-fixes",
			score: result.score,
			...(detail === undefined ? {} : { detail }),
		});
	};
	record(input.initial);
	const seenHeads = new Set<string>([head]);
	let current = input.initial;
	for (;;) {
		if (current.status === "completed" && input.passes(current)) {
			return { rounds, attempts, headSha: head, status: "passed" };
		}
		if (current.status === "blocked") {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "blocked",
				reason: current.error ?? "review blocked",
			};
		}
		if (current.status !== "completed") {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: current.error ?? `review ${current.status}`,
			};
		}
		if (current.comments.length === 0) {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: "review did not list a finding to fix",
			};
		}
		const fixed = await fix(current.comments, head, rounds.length);
		if (!fixed.ok) {
			return { rounds, attempts, headSha: head, status: "needs-fixes", reason: fixed.error };
		}
		if (!fixed.committed || fixed.headSha === head) {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: `fixer committed no changes for round ${rounds.length}`,
			};
		}
		if (seenHeads.has(fixed.headSha)) {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: `fixer returned to already-reviewed head ${fixed.headSha}: the loop is cycling without converging`,
			};
		}
		seenHeads.add(fixed.headSha);
		head = fixed.headSha;
		current = await input.review(head);
		record(current);
	}
}
