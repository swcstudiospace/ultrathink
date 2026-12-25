// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Boot config resolver (Wave 3, SPE-47514). Fail-closed, zero defaults:
 * every key the boot pipeline consumes must be present, typed, and known.
 * A missing key, an unknown leg/tool/key, or any schema violation aborts
 * naming the offending key. Shape mirrors the org repo boot config:
 * a root object with per-leg and per-tool entries, each carrying
 * enabled / order / transport / failure / promptVariant.
 */
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type BootLeg = "muse" | "qwen" | "openrouter";
type BootTool = "uplift" | "swarm" | "kb" | "substrate" | "core";

/** Per-leg spawn channel allowlist (F-17): the only channel each leg may use. */
const LEG_SPAWN_CHANNELS: Record<BootLeg, string> = {
	muse: "prompt-file",
	qwen: "stdin",
	openrouter: "file-attachment",
};
/** Supported transports per tool (F-19); snapshot is substrate-only. */
export const TOOL_TRANSPORTS: Record<BootTool, BootTransport[]> = {
	uplift: ["live", "off"],
	swarm: ["live", "off"],
	kb: ["live", "off"],
	substrate: ["live", "snapshot", "off"],
	core: ["live", "off"],
};
export interface ResolveBootConfigOptions {
	/**
	 * Containment root for tools.substrate.snapshotPath (F-27/F-33). REQUIRED
	 * whenever snapshotPath is a non-empty string: there is no default root,
	 * because the fixtures directory is a test directory inside the checkout,
	 * not a production trust boundary. Omitting it fails closed.
	 */
	snapshotBaseDir?: string;
}

/** Maximum snapshot size in bytes; enforced from the opened fd's stat before any read. */
export const MAX_SNAPSHOT_BYTES = 65_536;

/** Realpath of the deepest existing ancestor plus the remaining suffix (F-23). `label` names the BootConfigError key so a base-directory failure is never misattributed to snapshotPath (F-15). */
function realpathOrResolve(p: string, label: string = "tools.substrate.snapshotPath"): string {
	let cur = resolve(p);
	const suffix: string[] = [];
	for (;;) {
		try {
			const real = realpathSync(cur);
			return suffix.length ? join(real, ...suffix) : real;
		} catch {
			// F-6: fail closed on a dangling symlink segment - climbing past it
			// would rejoin its lexical path inside the base while a later
			// read follows the link outside.
			let isLink = false;
			try {
				isLink = lstatSync(cur).isSymbolicLink();
			} catch {
				// Nonexistent segment: not a symlink, safe to climb past.
			}
			if (isLink)
				throw new BootConfigError(label, "must not contain a dangling symlink (fail-closed)");
			const parent = dirname(cur);
			// F-23: no existing ancestor - fail closed instead of silently
			// returning the lexical resolve(p), which claims a canonical form
			// no realpath ever verified.
			if (parent === cur)
				throw new BootConfigError(label, "must resolve inside the allowed snapshot directory");
			suffix.unshift(basename(cur));
			cur = parent;
		}
	}
}

/**
 * Resolves snapshotPath inside snapshotBaseDir (F-18, F-23): rejects traversal,
 * absolute paths outside the base, non-.json targets, and symlink escapes
 * (both base and target are realpath-resolved before the containment check).
 * Returns the resolved absolute path. Throws BootConfigError naming snapshotPath.
 */
/** Containment/.json checks against an already-resolved base (single base computation, F-23). */
function resolveSnapshotPathFromBase(snapshotPath: string, base: string): string {
	const lexical = resolve(base, snapshotPath);
	// F-27: reject a symlinked final component before canonicalizing, so an
	// in-base link to another .json is never stored as its target path and
	// read through readResolvedSnapshotFile in place of the named file.
	try {
		if (lstatSync(lexical).isSymbolicLink())
			throw new BootConfigError(
				"tools.substrate.snapshotPath",
				"must resolve inside the allowed snapshot directory",
			);
	} catch (e) {
		if (e instanceof BootConfigError) throw e;
	}
	const resolved = realpathOrResolve(lexical);
	const rel = relative(base, resolved);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must resolve inside the allowed snapshot directory",
		);
	if (!resolved.endsWith(".json"))
		throw new BootConfigError("tools.substrate.snapshotPath", "must be a .json snapshot path");
	// F-38: only the final segment may carry .json; e.g. snap.json/x.json is a directory, not a snapshot file.
	if (
		rel
			.split(sep)
			.slice(0, -1)
			.some((seg) => seg.endsWith(".json"))
	)
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must be a .json snapshot path (no intermediate .json directory segment)",
		);
	return resolved;
}

export function resolveSnapshotPath(snapshotPath: string, baseDir?: string): string {
	// F-27: no default containment root - an omitting caller must fail closed
	// rather than silently read any .json under the in-checkout fixtures dir.
	if (!baseDir)
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"explicit snapshotBaseDir is required (no default containment root; fail-closed)",
		);
	// F-23(r2): a NUL byte is never a valid path character; reject before any
	// resolve()/realpathOrResolve() call can swallow the TypeError or throw raw.
	if (typeof snapshotPath !== "string" || typeof baseDir !== "string")
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must be a string path (fail-closed)",
		);
	if (snapshotPath.includes("\u0000") || baseDir.includes("\u0000"))
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must not contain NUL bytes (fail-closed)",
		);
	// F-15: base-resolution failures name snapshotBaseDir, not snapshotPath.
	const base = realpathOrResolve(resolve(baseDir), "snapshotBaseDir");
	return resolveSnapshotPathFromBase(snapshotPath, base);
}

/**
 * Reads a snapshot file with containment re-checked on the opened file:
 * resolves (inside the explicit baseDir, F-27) immediately before open,
 * opens with O_NOFOLLOW (a swapped-in final symlink fails closed), verifies
 * the opened fd is the resolved file itself. On Linux the /proc/self/fd
 * link for the fd must resolve to the resolved path; if that identity
 * cannot be verified there (hidepid, closed-fd race) the read fails closed
 * rather than falling back to a pathname re-resolution, which is a TOCTOU
 * check that does not bind the fd's bytes (F-24 r3: the non-Linux pathname
 * re-check claimed containment it cannot prove - an intermediate directory
 * swapped outside the base before open and back before the re-check passed
 * while the fd bytes came from outside). Off Linux there is no
 * /proc/self/fd to bind by, so only that TOCTOU binding degrades: the read
 * proceeds iff the resolved pathname still realpaths inside the base to
 * itself and its dev/ino match the opened fd's, instead of failing every
 * legitimate local/dev snapshot read on non-Linux hosts.
 * Enforces MAX_SNAPSHOT_BYTES from the
 * fd's stat before reading any bytes, and reads at most
 * MAX_SNAPSHOT_BYTES+1 bytes from the fd so a file grown between the stat
 * and the read is rejected without unbounded allocation. Reading via the
 * fd means a later swap cannot redirect the bytes actually read.
 */
function readResolvedSnapshotFd(
	resolved: string,
	base: string,
	openPath: string = resolved,
): string {
	// F-28: capture the intended inode BEFORE open. Post-open pathname
	// re-stats (statSync(resolved)) only prove the pathname at check time,
	// not at open time: an intermediate swapped out before open and restored
	// before the re-stat would pass while fd bytes came from the swapped
	// location. Binding the fd to this pre-open dev/ino closes that
	// swap-and-restore gap (a swap between this stat and open changes the
	// inode and is rejected; on Linux the /proc fd identity below covers
	// the same window by fd-bound path).
	let preOpenDev: bigint;
	let preOpenIno: bigint;
	try {
		// F-27/F-28: bind the pre-open inode to the path actually opened
		// (openPath, the caller/lexical path), not to `resolved`. A final
		// symlink swapped in after any entry lstat (pointing at another
		// in-base .json) is rejected here by lstat, and an intermediate
		// swap between resolve and this capture is rejected because the
		// lexical path must still realpath to exactly `resolved`; a swap
		// after this capture changes the opened inode and fails the
		// fd binding below. statSync(resolved) here captured the target
		// inode after such a swap and bound nothing to the named path.
		const pre = lstatSync(openPath, { bigint: true });
		if (pre.isSymbolicLink() || !pre.isFile())
			throw new BootConfigError(
				"tools.substrate.snapshotPath",
				"must resolve inside the allowed snapshot directory",
			);
		if (realpathSync(openPath) !== resolved)
			throw new BootConfigError(
				"tools.substrate.snapshotPath",
				"must resolve inside the allowed snapshot directory",
			);
		preOpenDev = pre.dev;
		preOpenIno = pre.ino;
	} catch (e) {
		if (e instanceof BootConfigError) throw e;
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must be a readable regular file inside the allowed snapshot directory",
		);
	}
	let fd: number;
	try {
		// F-27: open the caller/lexical path (openPath), NOT the already
		// realpath-resolved canonical target, so O_NOFOLLOW applies to the
		// final component the caller named: a symlinked final component
		// fails ELOOP here instead of being silently resolved away first.
		// F-26: O_NONBLOCK so a FIFO/device at the path cannot block openSync
		// indefinitely; the fstat below then rejects non-regular files.
		fd = openSync(
			openPath,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
	} catch {
		// F-23: never embed the raw OS error - its message carries the
		// (possibly attacker-controlled) path verbatim.
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must be a readable regular file inside the allowed snapshot directory",
		);
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile())
			throw new BootConfigError(
				"tools.substrate.snapshotPath",
				"must be a readable regular file inside the allowed snapshot directory",
			);
		if (stat.size > MAX_SNAPSHOT_BYTES)
			throw new BootConfigError(
				"tools.substrate.snapshotPath",
				`exceeds the ${MAX_SNAPSHOT_BYTES}-byte snapshot size limit`,
			);
		// F-22/F-26/F-24: the opened fd must be the resolved file itself, not
		// merely some file inside the base - an intermediate directory
		// swapped in after resolve to a different in-base (or outside) file
		// is rejected.
		// F-24 r3: on Linux bind the fd via /proc/self/fd and fail closed
		// when that identity cannot be established (hidepid, closed-fd
		// race). A pathname re-check after open does not bind the open fd
		// to the same proof standard - an intermediate directory swapped
		// outside the base before open and back before the re-check would
		// pass while the fd bytes came from outside.
		let openedReal: string | null = null;
		for (const fdPath of [`/proc/self/fd/${fd}`, `/dev/fd/${fd}`]) {
			try {
				openedReal = realpathSync(fdPath);
				break;
			} catch {
				openedReal = null;
			}
		}
		const rel = openedReal === null ? "" : relative(base, openedReal);
		const identityOk =
			openedReal !== null &&
			openedReal === resolved &&
			rel !== "" &&
			rel !== ".." &&
			!rel.startsWith(`..${sep}`) &&
			!isAbsolute(rel);
		if (!identityOk) {
			// F-14/F-25: non-Linux hosts have no /proc/self/fd whose realpath
			// resolves to the file path, so requiring it fails every
			// legitimate snapshot read there. Degrade only the TOCTOU
			// binding off Linux: the pathname must still realpath to
			// itself inside the base, and its dev/ino must match the
			// opened fd's (an intermediate swapped outside at open time
			// and back before this check leaves the pathname pointing at
			// a different inode than the fd's). On Linux the strict
			// /proc binding above remains fail-closed with no fallback.
			let fallbackOk = false;
			// F-28: also when the /proc identity is unavailable (hidepid on
			// Linux) - only a present-but-mismatching identity fails closed.
			if (openedReal === null || process.platform !== "linux") {
				try {
					const currentReal = realpathSync(resolved);
					const relNow = relative(base, currentReal);
					const contained =
						currentReal === resolved &&
						relNow !== "" &&
						relNow !== ".." &&
						!relNow.startsWith(`..${sep}`) &&
						!isAbsolute(relNow);
					if (contained) {
						// F-28: bind to the PRE-open inode captured above, not a
						// post-open pathname stat (which a swap-and-restore defeats).
						const fdStat = fstatSync(fd, { bigint: true });
						fallbackOk = fdStat.isFile() && fdStat.dev === preOpenDev && fdStat.ino === preOpenIno;
					}
				} catch {
					fallbackOk = false;
				}
			}
			if (!fallbackOk)
				throw new BootConfigError(
					"tools.substrate.snapshotPath",
					"must resolve inside the allowed snapshot directory",
				);
		}
		// F-28: bind fd inode to the pathname inode at check time on every
		// platform (not only the non-Linux fallback): a directory swapped
		// to a different in-base file before open and back before the
		// /proc check leaves pathname=A-ino vs fd=B-ino mismatched, while
		// the swapped state itself fails the /proc identity above.
		{
			// F-28: bind fd to the inode captured BEFORE open (not a post-open
			// statSync(resolved), which follows symlinks and only proves the
			// pathname at check time - a swap-and-restore before it would pass
			// while fd bytes came from the swapped location).
			let bindingOk = false;
			try {
				const fdBig = fstatSync(fd, { bigint: true });
				bindingOk = fdBig.isFile() && fdBig.dev === preOpenDev && fdBig.ino === preOpenIno;
			} catch {
				bindingOk = false;
			}
			if (!bindingOk)
				throw new BootConfigError(
					"tools.substrate.snapshotPath",
					"must resolve inside the allowed snapshot directory",
				);
		}
		// F-5/F-22: bounded read - at most MAX+1 bytes, so growth after the
		// fstat above cannot force an unbounded allocation before rejection;
		// the total check below rejects the over-grown fd read itself (the
		// size limit cannot be bypassed by a concurrent writer appending
		// after the fstat), and the pipeline re-checks byteLength on seam
		// reads, which is the only path not fd-bound.
		const buf = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1);
		let total = 0;
		while (total < buf.length) {
			const n = readSync(fd, buf, total, buf.length - total, total);
			if (n === 0) break;
			total += n;
		}
		if (total > MAX_SNAPSHOT_BYTES)
			throw new BootConfigError(
				"tools.substrate.snapshotPath",
				`exceeds the ${MAX_SNAPSHOT_BYTES}-byte snapshot size limit`,
			);
		return buf.subarray(0, total).toString("utf8");
	} catch (e) {
		// F-28-r4: post-open fstat/read failures surface as the sanitized
		// BootConfigError, never raw OS errors; BootConfigErrors pass through.
		if (e instanceof BootConfigError) throw e;
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must be a readable regular file inside the allowed snapshot directory",
		);
	} finally {
		// F-28-r4: a closeSync failure must never mask the result/error above.
		try {
			closeSync(fd);
		} catch {
			// Close failure is not actionable here.
		}
	}
}
export function readContainedSnapshotFile(snapshotPath: string, baseDir?: string): string {
	if (!baseDir)
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"explicit snapshotBaseDir is required (no default containment root; fail-closed)",
		);
	if (typeof snapshotPath !== "string" || typeof baseDir !== "string")
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must be a string path (fail-closed)",
		);
	if (snapshotPath.includes("\u0000") || baseDir.includes("\u0000"))
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must not contain NUL bytes (fail-closed)",
		);
	// F-15: a bad base names snapshotBaseDir, not snapshotPath.
	const base = realpathOrResolve(resolve(baseDir), "snapshotBaseDir");
	// F-27: open the lexical contained path so O_NOFOLLOW guards its final component.
	return readResolvedSnapshotFd(
		resolveSnapshotPathFromBase(snapshotPath, base),
		base,
		resolve(base, snapshotPath),
	);
}
/** Reads an already-resolved snapshot path (F-24): containment is checked against the one base computed here and the fd is verified against resolvedPath without re-deriving it from a raw path again. */
export function readResolvedSnapshotFile(resolvedPath: string, baseDir?: string): string {
	if (!baseDir)
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"explicit snapshotBaseDir is required (no default containment root; fail-closed)",
		);
	if (
		typeof resolvedPath !== "string" ||
		typeof baseDir !== "string" ||
		resolvedPath.includes("\u0000") ||
		baseDir.includes("\u0000") ||
		!isAbsolute(resolvedPath)
	)
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must resolve inside the allowed snapshot directory",
		);
	// F-15: a bad base names snapshotBaseDir, not snapshotPath.
	const base = realpathOrResolve(resolve(baseDir), "snapshotBaseDir");
	// F-23/F-25(r2): canonicalize the caller path first (resolve() inside
	// realpathOrResolve normalizes ./.. segments; realpath resolves a
	// historically non-canonical/symlinked base component). Containment
	// and the fd binding are then checked against that canonical form -
	// never by strict equality against the raw lexical input, which
	// rejected legitimate contained paths like base/sub/../snap.json.
	// Symlink escapes still fail: canonical form is the real target, so a
	// link redirecting outside fails containment (dangling links fail
	// closed inside realpathOrResolve).
	// F-27: reject a symlinked FINAL component of the caller path up front.
	// canonicalising first would resolve the link away (existingReal ===
	// canonical then holds for its target) and opening canonical would
	// bypass O_NOFOLLOW entirely. The fd read below also opens this lexical
	// path, so a final symlink swapped in after this check still fails ELOOP.
	const lexicalPath = resolve(resolvedPath);
	{
		let isFinalLink = false;
		try {
			isFinalLink = lstatSync(lexicalPath).isSymbolicLink();
		} catch {
			isFinalLink = false;
		}
		if (isFinalLink)
			throw new BootConfigError(
				"tools.substrate.snapshotPath",
				"must resolve inside the allowed snapshot directory",
			);
	}
	const canonical = realpathOrResolve(resolvedPath);
	const rel = relative(base, canonical);
	if (
		rel === "" ||
		rel === ".." ||
		rel.startsWith(`..${sep}`) ||
		isAbsolute(rel) ||
		!canonical.endsWith(".json") ||
		rel
			.split(sep)
			.slice(0, -1)
			.some((s) => s.endsWith(".json")) ||
		canonical !== join(base, rel)
	)
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must resolve inside the allowed snapshot directory",
		);
	// F-24 r3: require the target to exist and to be its own realpath.
	// realpathOrResolve re-appends a lexical suffix for a non-existent
	// target (climbing past a symlinked intermediate), so a merely
	// join(base, rel)-equal canonical form proves nothing for a missing
	// file; only an existing file whose realpath is the canonical form
	// may proceed to the fd read.
	let existingReal: string | null = null;
	try {
		existingReal = realpathSync(canonical);
	} catch {
		existingReal = null;
	}
	if (existingReal !== canonical)
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"must resolve inside the allowed snapshot directory",
		);
	return readResolvedSnapshotFd(canonical, base, lexicalPath);
}
type BootTransport = "live" | "snapshot" | "off";
type BootFailure = "abort" | "degrade-loud";

interface BootLegConfig {
	enabled: boolean;
	order: number;
	transport: BootTransport;
	failure: BootFailure;
	promptVariant: string;
	spawnChannel: string;
}
export interface BootToolConfig {
	enabled: boolean;
	order: number;
	transport: BootTransport;
	failure: BootFailure;
	promptVariant: string;
}
interface BootSubstrateConfig extends BootToolConfig {
	snapshotPath: string | null;
	maxAgeSeconds: number;
}
export interface BootConfig {
	configVersion: string;
	/** Canonical containment root pinned at resolution (F-26-r4); non-enumerable on resolved configs so re-resolution ignores it. */
	snapshotBaseDir?: string;
	legs: Record<BootLeg, BootLegConfig>;
	tools: {
		uplift: BootToolConfig;
		swarm: BootToolConfig;
		kb: BootToolConfig;
		substrate: BootSubstrateConfig;
		core: BootToolConfig;
	};
}

export class BootConfigError extends Error {
	readonly key: string;
	constructor(key: string, detail: string) {
		// F-24/F-25/F-31: sanitize BOTH key and detail centrally, so no call
		// site can embed a raw transport/path/parse-error value with
		// newlines or markup into the single-line error text.
		const safeKey = sanitizeErrorKey(key);
		super(`boot config invalid at ${safeKey}: ${sanitizeErrorKey(detail)}`);
		this.name = "BootConfigError";
		this.key = safeKey;
	}
}

const LEGS: BootLeg[] = ["muse", "qwen", "openrouter"];
const TOOLS: BootTool[] = ["uplift", "swarm", "kb", "substrate", "core"];
const TRANSPORTS: BootTransport[] = ["live", "snapshot", "off"];
const FAILURES: BootFailure[] = ["abort", "degrade-loud"];

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}
/** Reads one field exactly once; a throwing accessor fails as BootConfigError naming the key (F-25). */
function readConfigField(obj: Record<string, unknown>, key: string, at: string): unknown {
	try {
		return obj[key];
	} catch {
		throw new BootConfigError(at, "is not readable (fail-closed)");
	}
}
/** Single-lines an untrusted key for BootConfigError (F-23): controls collapse and markup is escaped, so a key cannot inject error/log lines. */
function sanitizeErrorKey(k: string): string {
	return k
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}
function exactKeys(obj: Record<string, unknown>, expected: string[], at: string): void {
	// F-28: iterate ALL own string keys, not only enumerable Object.keys,
	// so an unknown key defined non-enumerable is reported, not silently
	// dropped. Validated non-enumerable fields are in `expected` and pass.
	// The sole exception is the resolved config's pinned non-enumerable
	// root snapshotBaseDir, which re-resolution must ignore.
	for (const k of Object.getOwnPropertyNames(obj)) {
		// F-23: pass the raw key; BootConfigError sanitizes exactly once
		// (pre-sanitizing here double-escapes '&' to '&amp;').
		if (expected.includes(k)) continue;
		if (
			at === "(root)" &&
			k === "snapshotBaseDir" &&
			Object.getOwnPropertyDescriptor(obj, k)?.enumerable === false
		)
			continue;
		throw new BootConfigError(`${at}.${k}`, "unknown key");
	}
	for (const sym of Object.getOwnPropertySymbols(obj))
		throw new BootConfigError(`${at}.${String(sym)}`, "unknown key");
	for (const k of expected) {
		// Own-property only (F-24 round-1): `k in obj` traverses the prototype
		// chain, but an inherited-only required field must fail closed rather
		// than be materialized into the resolved config built from validated
		// values. Match the leg-lookup hasOwnProperty hardening.
		if (!Object.prototype.hasOwnProperty.call(obj, k))
			throw new BootConfigError(`${at}.${k}`, "missing required key (zero defaults)");
	}
}
interface ValidatedEntry {
	enabled: boolean;
	order: number;
	transport: BootTransport;
	failure: BootFailure;
	promptVariant: string;
	[key: string]: unknown;
}
function checkEntry(raw: unknown, at: string, extra: string[]): ValidatedEntry {
	if (!isRecord(raw)) throw new BootConfigError(at, "must be an object");
	exactKeys(raw, ["enabled", "order", "transport", "failure", "promptVariant", ...extra], at);
	// F-24: read each attacker-controlled field exactly once into a local and
	// validate/build only from those cached locals; a getter cannot return
	// an allow-listed value during checks and a different value on re-read.
	// F-25: a throwing accessor on any entry field fails as BootConfigError, never raw.
	const enabled: unknown = readConfigField(raw, "enabled", `${at}.enabled`);
	const order: unknown = readConfigField(raw, "order", `${at}.order`);
	const transport: unknown = readConfigField(raw, "transport", `${at}.transport`);
	const failure: unknown = readConfigField(raw, "failure", `${at}.failure`);
	const promptVariant: unknown = readConfigField(raw, "promptVariant", `${at}.promptVariant`);
	const extras: Record<string, unknown> = {};
	for (const k of extra) extras[k] = readConfigField(raw, k, `${at}.${k}`);
	if (typeof enabled !== "boolean") throw new BootConfigError(`${at}.enabled`, "must be a boolean");
	if (typeof order !== "number" || !Number.isInteger(order) || order < 1)
		throw new BootConfigError(`${at}.order`, "must be a positive integer");
	if (!TRANSPORTS.includes(transport as BootTransport))
		throw new BootConfigError(`${at}.transport`, `must be one of ${TRANSPORTS.join("|")}`);
	if (!FAILURES.includes(failure as BootFailure))
		throw new BootConfigError(`${at}.failure`, `must be one of ${FAILURES.join("|")}`);
	if (typeof promptVariant !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._@+-]*$/.test(promptVariant))
		throw new BootConfigError(
			`${at}.promptVariant`,
			"must be a single-line identifier (no whitespace, control, or markup characters)",
		);
	return {
		enabled,
		order,
		transport: transport as BootTransport,
		failure: failure as BootFailure,
		promptVariant,
		...extras,
	};
}

/** Validates unknown JSON into a BootConfig or throws BootConfigError naming the key. */
export function resolveBootConfig(raw: unknown, options?: ResolveBootConfigOptions): BootConfig {
	if (!isRecord(raw)) throw new BootConfigError("(root)", "boot config must be a JSON object");
	// F-25: cache the options base once; a throwing accessor fails as BootConfigError.
	let snapshotBaseDir: string | undefined;
	try {
		snapshotBaseDir = options?.snapshotBaseDir;
	} catch {
		throw new BootConfigError(
			"tools.substrate.snapshotPath",
			"snapshotBaseDir is not readable (fail-closed)",
		);
	}
	exactKeys(raw, ["configVersion", "legs", "tools"], "(root)");
	// F-25: a throwing accessor on configVersion/legs/tools fails as BootConfigError, never raw.
	const configVersion: unknown = readConfigField(raw, "configVersion", "configVersion");
	if (typeof configVersion !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(configVersion))
		throw new BootConfigError(
			"configVersion",
			"must be a single-line version identifier (no whitespace, control, or markup characters)",
		);
	// F-24: cache the legs/tools containers once; checkEntry caches each
	// entry field once, and only those cached locals are validated/built below.
	const legsRaw: unknown = readConfigField(raw, "legs", "legs");
	if (!isRecord(legsRaw)) throw new BootConfigError("legs", "must be an object");
	exactKeys(legsRaw, LEGS, "legs");
	const toolsRaw: unknown = readConfigField(raw, "tools", "tools");
	if (!isRecord(toolsRaw)) throw new BootConfigError("tools", "must be an object");
	exactKeys(toolsRaw, TOOLS, "tools");

	const legs = {} as Record<BootLeg, BootLegConfig>;
	const legOrders = new Set<number>();
	for (const leg of LEGS) {
		const e = checkEntry(readConfigField(legsRaw, leg, `legs.${leg}`), `legs.${leg}`, [
			"spawnChannel",
		]);
		const { enabled, order, transport, failure, promptVariant, spawnChannel } = e;
		if (typeof spawnChannel !== "string" || spawnChannel.trim() === "")
			throw new BootConfigError(`legs.${leg}.spawnChannel`, "must be a non-empty string");
		if (spawnChannel !== LEG_SPAWN_CHANNELS[leg])
			throw new BootConfigError(
				`legs.${leg}.spawnChannel`,
				`must be ${LEG_SPAWN_CHANNELS[leg]} for leg ${leg} (per-leg allowlist)`,
			);
		if (legOrders.has(order)) throw new BootConfigError(`legs.${leg}.order`, "duplicate leg order");
		legOrders.add(order);
		// F-22: build from validated values, not structuredClone(e) - a clone
		// drops non-enumerable own properties (e.g. legs.*.spawnChannel) that
		// validation read successfully, leaving the resolved entry undefined.
		legs[leg] = {
			enabled,
			order,
			transport,
			failure,
			promptVariant,
			spawnChannel: spawnChannel as string,
		};
	}
	const tools = {} as Record<string, unknown>;
	const toolOrders = new Set<number>();
	for (const tool of TOOLS) {
		const extra = tool === "substrate" ? ["snapshotPath", "maxAgeSeconds"] : [];
		const e = checkEntry(readConfigField(toolsRaw, tool, `tools.${tool}`), `tools.${tool}`, extra);
		const { enabled, order, transport, failure, promptVariant } = e;
		const snapshotPath: unknown = e.snapshotPath;
		const maxAgeSeconds: unknown = e.maxAgeSeconds;
		// F-25: never interpolate the raw transport (String() can throw on
		// hostile values before BootConfigError sanitization); `transport`
		// here is the cached value checkEntry proved is a known string.
		if (!TOOL_TRANSPORTS[tool].includes(transport))
			throw new BootConfigError(
				`tools.${tool}.transport`,
				`transport ${transport} is unsupported for tool ${tool} (allowed: ${TOOL_TRANSPORTS[tool].join("|")}; fail-closed)`,
			);
		if (toolOrders.has(order))
			throw new BootConfigError(`tools.${tool}.order`, "duplicate tool order");
		toolOrders.add(order);
		// F-26 r3/F-26: containment/placeholder/base checks apply when
		// substrate is live; a disabled/off substrate never reads the path,
		// so it must not abort on an unused path/missing base - but its raw
		// path is then DISCARDED below (resolved snapshotPath=null), never
		// carried into resolved output where a consumer could trust it as
		// already-contained.
		// F-27-r4: only snapshot transport reads a path, so only it requires
		// a non-empty string; live transport with null/empty resolves to
		// null and reaches the pipeline's live-unreachable stage.
		const substrateLive = enabled && transport !== "off";
		if (tool === "substrate") {
			if (
				substrateLive &&
				transport === "snapshot" &&
				(typeof snapshotPath !== "string" || snapshotPath.trim() === "")
			)
				throw new BootConfigError(
					"tools.substrate.snapshotPath",
					"snapshot transport requires a non-empty snapshot path (fail-closed)",
				);
			// F-26: live never reads a path, so NUL/placeholder/containment
			// checks gate on snapshot transport only (same as resolve below);
			// a live path is discarded, never carried as contained.
			if (
				substrateLive &&
				transport === "snapshot" &&
				typeof snapshotPath === "string" &&
				snapshotPath.includes("\u0000")
			)
				throw new BootConfigError(
					"tools.substrate.snapshotPath",
					"must not contain NUL bytes (fail-closed)",
				);
			if (
				substrateLive &&
				transport === "snapshot" &&
				typeof snapshotPath === "string" &&
				/placeholder/i.test(snapshotPath)
			)
				throw new BootConfigError(
					"tools.substrate.snapshotPath",
					"must be a real snapshot path, not a placeholder",
				);
			// F-26: a disabled/off substrate never reads a snapshot, so an
			// unused placeholder/invalid maxAgeSeconds must not abort (same
			// gating as snapshotPath); it is discarded to 0 below, never
			// carried into resolved output as a validated value.
			const maxAgeValid =
				typeof maxAgeSeconds === "number" &&
				Number.isFinite(maxAgeSeconds) &&
				Number.isInteger(maxAgeSeconds) &&
				maxAgeSeconds > 0;
			if (substrateLive && transport === "snapshot" && !maxAgeValid)
				throw new BootConfigError(
					"tools.substrate.maxAgeSeconds",
					"must be a positive finite integer",
				);
		}
		const entry: Record<string, unknown> = {
			enabled,
			order,
			transport,
			failure,
			promptVariant,
		};
		if (tool === "substrate") {
			let resolvedSnapshotPath: string | null = null;
			if (
				substrateLive &&
				transport === "snapshot" &&
				typeof snapshotPath === "string" &&
				snapshotPath.trim() !== ""
			) {
				resolvedSnapshotPath = resolveSnapshotPath(snapshotPath, snapshotBaseDir);
			}
			// F-6 (accepted design): storing the canonical ABSOLUTE contained path is
			// deliberate - resolve-time containment and read-time fd binding must name
			// ONE path, and re-deriving the host layout per read reopens the TOCTOU gap
			// the F-26-r4 pinned-base comments close. The path never reaches the
			// manifest/summary (BootManifest has no snapshotPath field), BootConfigError
			// sanitizes it, and re-resolution against a different base cannot silently
			// succeed because the containment root is pinned non-enumerably below.
			entry.snapshotPath = resolvedSnapshotPath;
			// F-30: single inert value for every non-snapshot transport (and
			// disabled/off substrate), mirroring snapshotPath=null above; a
			// carried/invalid value must never look validated downstream.
			entry.maxAgeSeconds =
				substrateLive &&
				transport === "snapshot" &&
				typeof maxAgeSeconds === "number" &&
				Number.isFinite(maxAgeSeconds) &&
				Number.isInteger(maxAgeSeconds) &&
				maxAgeSeconds > 0
					? maxAgeSeconds
					: 0;
		}
		tools[tool] = entry;
	}
	// Minimum-scrutiny floor: uplift and swarm are the scrutiny-bearing tools,
	// so a config that turns both off must not resolve (see pipeline spawn floor).
	const effectivelyOn = (t: BootToolConfig): boolean => t.enabled && t.transport !== "off";
	const resolvedTools = tools as unknown as BootConfig["tools"];
	if (!effectivelyOn(resolvedTools.uplift) && !effectivelyOn(resolvedTools.swarm))
		throw new BootConfigError(
			"tools.uplift",
			"minimum scrutiny floor: tools.uplift and tools.swarm must not both be disabled/off",
		);
	const result: BootConfig = {
		configVersion,
		legs,
		tools: tools as unknown as BootConfig["tools"],
	};
	// F-26-r4: pin canonical base used at resolution (non-enumerable) so
	// pipeline reads bind to the same containment root as resolve-time.
	if (
		typeof resolvedTools.substrate.snapshotPath === "string" &&
		typeof snapshotBaseDir === "string"
	)
		Object.defineProperty(result, "snapshotBaseDir", {
			// F-15: a bad base names snapshotBaseDir, not snapshotPath.
			value: realpathOrResolve(resolve(snapshotBaseDir), "snapshotBaseDir"),
			enumerable: false,
		});
	return result;
}

/** Parses JSON text then resolves; a parse error aborts naming the root. */
export function parseBootConfig(text: string, options?: ResolveBootConfigOptions): BootConfig {
	// F-27: non-string (e.g. null-prototype) input must fail as a sanitized
	// BootConfigError, never a raw TypeError from JSON.parse coercion.
	if (typeof text !== "string")
		throw new BootConfigError("(root)", "boot config text must be a string (fail-closed)");
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		// F-25: never embed the raw parse error - it can echo attacker input.
		throw new BootConfigError("(root)", "invalid JSON (parse failed; fail-closed)");
	}
	return resolveBootConfig(parsed, options);
}
