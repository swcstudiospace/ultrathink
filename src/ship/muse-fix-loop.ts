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
 * Handles `-z` output (NUL-terminated, verbatim paths — spaces, ` -> ` and
 * non-ASCII names survive) since that is what the fix leg requests, and the
 * legacy newline form (C-quoted paths unquoted quote-aware, so a quoted
 * ` -> ` inside a name is not mistaken for the rename separator).
 */
export function changedPathsFromStatus(porcelain: string): string[] {
	const paths = new Set<string>();
	if (porcelain.includes("\0")) {
		const entries = porcelain.split("\0");
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i] as string;
			// Porcelain v1 is XY + space + path (path at least one char). A
			// shorter/mis-shaped entry is malformed: drop it without consuming
			// the next field, which would misalign a following rename source.
			if (entry.length < 4 || entry[2] !== " ") continue;
			const xy = entry.slice(0, 2);
			// `-z` renames/copies carry their source as the next NUL field
			// (no ` -> `); the path here is already the new side. Only consume
			// that source when it exists; a rename at end-of-output (or with an
			// empty source field) is malformed and its path is dropped. The
			// source is consumed even for a rename whose new side was then
			// deleted (D in either column), so the stream stays aligned.
			if (xy.includes("R") || xy.includes("C")) {
				const source = entries[i + 1];
				if (source === undefined || source === "") continue;
				i++;
			}
			if (xy.includes("D")) continue;
			const path = entry.slice(3);
			if (path) paths.add(path);
		}
		return [...paths];
	}
	for (const line of porcelain.split("\n")) {
		if (!line.trim()) continue;
		const xy = line.slice(0, 2);
		if (xy.includes("D")) continue;
		const raw = line.slice(3);
		const quoted = unquotePathToken(raw);
		let path: string;
		if (quoted) {
			// `"old" -> "new"` (or a lone quoted path): the separator, if any,
			// follows the closing quote, never inside the quoted name.
			const rest = quoted.rest;
			if (rest.startsWith(" -> ")) {
				const dest = unquotePathToken(rest.slice(4));
				path = dest ? dest.path : rest.slice(4).trim();
			} else {
				path = quoted.path;
			}
		} else {
			const arrow = raw.indexOf(" -> ");
			path = (arrow === -1 ? raw : raw.slice(arrow + 4)).trim();
		}
		if (path) paths.add(path);
	}
	return [...paths];
}

/**
 * Biome exit classification: 0 ran clean, 1 ran and reported diagnostics
 * (lint findings — possibly violations safe fixes cannot remove). Anything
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
 * an ancestor of a changed file but not of `cwd` — including a gitignored
 * one `git status` never lists. Taken before the fixer runs and compared
 * after the round: a config that appeared, vanished, or changed content
 * (including an ancestor config outside the repo) refuses the commit.
 * Changed config paths inside the repo are rejected outright by the
 * caller, never committed weakened.
 */
function biomeConfigSnapshot(cwd: string): Map<string, string> {
	const snapshot = new Map<string, string>();
	const add = (candidate: string): void => {
		try {
			snapshot.set(candidate, createHash("sha256").update(readFileSync(candidate)).digest("hex"));
		} catch {
			// Absent/unreadable here: not a discoverable config (or the
			// mocked-cwd tests). A later appearance is caught by the diff.
		}
	};
	const root = resolve(cwd);
	let dir = root;
	for (;;) {
		add(join(dir, "biome.json"));
		add(join(dir, "biome.jsonc"));
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	const walk = (current: string): void => {
		let entries: Dirent[];
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const child = join(current, entry.name);
			if (entry.name === "biome.json" || entry.name === "biome.jsonc") {
				if (!entry.isDirectory()) add(child);
				continue;
			}
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				if (entry.name === "node_modules" || entry.name === ".git") continue;
				walk(child);
			}
		}
	};
	walk(root);
	return snapshot;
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
 * segment are rejected outright. Callers additionally pass `--` before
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
			} else {
				const stat = lstatSync(abs);
				if (stat.isSymbolicLink() || !stat.isFile()) return false;
			}
		} catch {
			// Fail closed: an unstatable path in a real workspace (missing,
			// raced away, transient error) is dropped, never handed to Biome
			// on the assumption it resolves safely later — the caller refuses
			// the commit for any dropped path. Only when `cwd` itself cannot
			// be realpathed (mocked cwd in unit tests, where the fake `run`
			// stands in for Biome) is the lexical result kept.
			if (rootReal !== null) return false;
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
	 * package, and `.bin` itself) — not only the `@biomejs` scope.
	 */
	treeHash: string;
}

/**
 * Recursive content hash of a directory tree: sorted relative paths, file
 * contents, symlink targets, and non-regular markers. Hashing only the bin
 * entry would miss a shim imported by it from elsewhere in the package (or
 * the native CLI package it spawns), so the gate fingerprints the tree —
 * the whole `node_modules`, covering sibling loader packages and nested
 * `node_modules` shadowing outside the `@biomejs` scope as well.
 */
function biomeTreeHash(root: string): string | null {
	try {
		const hash = createHash("sha256");
		const walk = (dir: string, rel: string): void => {
			const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
				a.name.localeCompare(b.name),
			);
			for (const entry of entries) {
				const childRel = rel ? `${rel}/${entry.name}` : entry.name;
				const child = join(dir, entry.name);
				if (entry.isSymbolicLink()) {
					hash.update(`L ${childRel} -> ${readlinkSync(child)}\n`);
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
 * and pnpm. Returns null only when no lockfile yields a version — the
 * caller treats that as "no anchor" and fails closed, never skips.
 */
function biomeLockfileVersion(cwd: string): string | null {
	try {
		const text = readFileSync(join(cwd, "bun.lock"), "utf8");
		const match =
			text.match(/"@biomejs\/biome":\s*\[\s*"@biomejs\/biome@([^"]+)"/) ??
			text.match(/"@biomejs\/biome@([^"]+)"/);
		if (match?.[1]) return match[1];
	} catch {
		// No bun.lock (npm/pnpm repo or mocked cwd): try the other lockfiles.
	}
	try {
		const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8")) as {
			packages?: Record<string, { version?: unknown }>;
			dependencies?: Record<string, { version?: unknown }>;
		};
		const version =
			lock.packages?.["node_modules/@biomejs/biome"]?.version ??
			lock.dependencies?.["@biomejs/biome"]?.version;
		if (typeof version === "string") return version;
	} catch {
		// No package-lock.json: fall through to yarn/pnpm.
	}
	try {
		const text = readFileSync(join(cwd, "yarn.lock"), "utf8");
		const match = text.match(/@biomejs\/biome@[^:\n]*:\s*\n\s*version\s+"?([^"\s]+)"?/);
		if (match?.[1]) return match[1];
	} catch {
		// No yarn.lock: fall through to pnpm.
	}
	try {
		const text = readFileSync(join(cwd, "pnpm-lock.yaml"), "utf8");
		const match = text.match(/^[ \t]*'?@biomejs\/biome@([^':\s]+)'?:/m);
		if (match?.[1]) return match[1];
	} catch {
		// No pnpm-lock.yaml (or mocked cwd).
	}
	return null;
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
		return { real, hash, treeHash };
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
		return before
			? { error: "pinned biome disappeared during the fix round; fix commit refused" }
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
		// version must match the lockfile — or, absent a parseable lockfile
		// entry, an exact rootManifest pin. With neither anchor the round is
		// refused rather than the check skipped: a package tampered before
		// the fingerprint was taken (this or an earlier round, any version)
		// would otherwise pass name/tree checks against its poisoned baseline.
		const lockVersion = biomeLockfileVersion(cwd);
		let exactPin: string | null = null;
		try {
			const rootPkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
				devDependencies?: Record<string, unknown>;
				dependencies?: Record<string, unknown>;
			};
			const pin =
				rootPkg.devDependencies?.["@biomejs/biome"] ?? rootPkg.dependencies?.["@biomejs/biome"];
			if (typeof pin === "string" && /^\d+\.\d+\.\d+/.test(pin)) exactPin = pin;
		} catch {
			// No readable root manifest (mocked cwd): only a lockfile anchor counts.
		}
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
		if (declaredBin !== null && real !== realpathSync(join(pkgReal, declaredBin))) {
			return {
				error:
					"pinned biome does not resolve to the package's declared bin entry; fix commit refused",
			};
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
	// `-z`: verbatim, NUL-terminated paths — no C-quoting of spaces/non-ASCII
	// names and no ` -> ` separator to mis-split (see changedPathsFromStatus).
	// `--untracked-files=all`: expand untracked directories to their files so a
	// collapsed `?? dir/` never reaches Biome and expands `--write` unchecked.
	const status = run(["git", "status", "--porcelain", "-z", "--untracked-files=all"], {
		cwd: input.cwd,
		timeoutMs,
	});
	if (status.exitCode !== 0) return failed(`git status failed: ${status.stderr}`);
	if (!status.stdout.trim()) return { ok: true, headSha: input.headSha, committed: false, fixer };
	const author: MuseFixAuthor = input.author ?? MUSE_FIX_BOT_AUTHOR;
	// Fail closed before staging/committing: a Biome config that appeared,
	// vanished, or changed (in-repo or an ancestor outside `git status`)
	// refuses the round, as does any changed config path — committing a
	// weakened config would persist the bypass into later rounds and CI.
	if (!sameBiomeConfigSnapshot(biomeConfigBefore, biomeConfigSnapshot(input.cwd))) {
		return failed("biome configuration changed during the fix round; fix commit refused");
	}
	const rawChanged = changedPathsFromStatus(status.stdout);
	const configChanged = rawChanged.filter(isBiomeConfigPath);
	if (configChanged.length > 0) {
		return failed(
			`biome configuration file(s) changed (${configChanged.join(", ")}); fix commit refused`,
		);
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
	const add = run(["git", "add", "-A"], { cwd: input.cwd, timeoutMs });
	if (add.exitCode !== 0) return failed(`git add failed: ${add.stderr}`);
	// Gate parity (fix-loop churn): a fix commit that turns "Check and test (Bun
	// latest)" red costs another full review round. Run the repo's own Biome
	// autofix over exactly the files this round changed, re-stage, then verify.
	// Violations that survive autofix abort the commit leg: the loop stops with
	// the reason, which the verdict artefact records, and no red code is pushed.
	// Scoring, the gate, and the merge decision are untouched.
	if (changed.length > 0) {
		// The repo's own pinned Biome (package.json devDependency via the lockfile
		// install), never a bare `bunx biome` fetch — parity with the CI gate.
		// `.bin/biome` is gitignored and fixer-writable, so only execute it when
		// it still resolves, unchanged, into the installed @biomejs/biome package.
		// No `--no-errors-on-unmatched`: deletions are already excluded above, so
		// an unmatched path is a real error and must fail the gate, not skip it.
		const pinned = pinnedBiome(input.cwd, biomeBefore);
		if ("error" in pinned) return failed(pinned.error);
		const biome = pinned.path;
		const autofix = run([biome, "check", "--write", "--", ...changed], {
			cwd: input.cwd,
			timeoutMs,
			env: BIOME_SAFE_ENV,
		});
		// Exit 1 means Biome ran and diagnostics remain (unsafe fixes it cannot
		// apply) — the verify leg below judges those. Any other non-zero exit
		// (2 config/CLI error, 124 deadline, 127 spawn failure) means Biome did
		// not run at all: refuse as a tool failure, do not mislabel it lint.
		if (biomeToolFailed(autofix.exitCode)) {
			return failed(
				`biome autofix could not run (exit ${autofix.exitCode}): ${autofix.stdout || autofix.stderr}`,
			);
		}
		// Re-validate between the legs: code the autofix leg executed (or a
		// tamper racing it) must not swap the binary — or plant a Biome
		// config — unchecked before the gating verify leg executes it.
		const pinnedVerify = pinnedBiome(input.cwd, biomeBefore);
		if ("error" in pinnedVerify) return failed(pinnedVerify.error);
		if (!sameBiomeConfigSnapshot(biomeConfigBefore, biomeConfigSnapshot(input.cwd))) {
			return failed("biome configuration changed during the fix round; fix commit refused");
		}
		const restage = run(["git", "add", "-A"], { cwd: input.cwd, timeoutMs });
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
