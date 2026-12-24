// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Runs the pre-recorded router corpus through the core and writes the
 * guardrail report (actual vs expected per case + the Wonder trace) to the
 * path given as argv[2], or stdout when no path is given. When a
 * receipts path is given as argv[3], the run's escalation receipts
 * (feature 14: one per NEW Wonder escalation) are written there as JSON.
 * Usage: bun scripts/router-corpus.ts [report-path [receipts-path]]
 */
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	ftruncateSync,
	lstatSync,
	openSync,
	readlinkSync,
	realpathSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { buildGuardrailReport, RouterAccounting } from "../src/router/accounting.ts";
import corpusCases from "../src/router/corpus-cases.json";
import { buildCorpusReport, runCorpus, validateCorpusCases } from "../src/router/corpus.ts";
import { EscalationReceiptLedger } from "../src/router/escalation-receipts.ts";

const cases = validateCorpusCases(corpusCases);

/** Canonical path with symlinks resolved for the existing prefix/ancestors. A dangling symlink (realpath throws) resolves through its link target, so containment sees the real destination instead of the unresolved in-tree path (F-2). */
function canonicalize(p: string, depth = 0): string {
	if (depth > 40) throw new Error(`symlink loop resolving path: ${p}`);
	try {
		return realpathSync(p);
	} catch {
		try {
			if (lstatSync(p).isSymbolicLink()) {
				return canonicalize(resolve(dirname(p), readlinkSync(p)), depth + 1);
			}
		} catch {
			/* not a symlink: fall through to parent resolution */
		}
		const parent = dirname(p);
		return parent === p ? p : `${canonicalize(parent, depth + 1)}${sep}${basename(p)}`;
	}
}

/** Report path must, after realpath() symlink resolution, stay inside the
 * working tree as a .md/.txt file — a symlink inside the tree pointing
 * outside must not let the write overwrite an outside .md/.txt. Containment
 * alone is not enough (F-4): an in-tree symlink can redirect within the
 * tree onto a different trusted document, so no component of the path at
 * or below the work tree may be a symlink. */
function validatedOutPath(
	arg: string,
	ext: RegExp = /\.(md|markdown|txt)$/i,
	extName = ".md/.txt",
): string {
	const cwd = canonicalize(process.cwd());
	const out = canonicalize(resolve(process.cwd(), arg));
	if (out !== cwd && !out.startsWith(cwd + sep))
		throw new Error(`report path escapes work tree: ${arg}`);
	if (!ext.test(out)) throw new Error(`report path must be ${extName}: ${arg}`);
	const relParts = relative(process.cwd(), resolve(process.cwd(), arg))
		.split(sep)
		.filter((part) => part !== "" && part !== ".");
	let prefix = cwd; // canonical cwd: a symlinked cwd resolves before the component walk (F-5)
	for (let i = 0; i < relParts.length; i++) {
		prefix = join(prefix, relParts[i] as string);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(prefix);
		} catch {
			break;
		}
		if (stat.isSymbolicLink()) throw new Error(`report path must not traverse a symlink: ${arg}`);
		// F-6: a hardlink to a trusted in-tree document is not a symlink
		// and O_NOFOLLOW does not block it; refuse multi-link targets.
		if (i === relParts.length - 1 && stat.isFile() && stat.nlink > 1) {
			throw new Error(`report path must not be a hardlink: ${arg}`);
		}
		// F-8: a FIFO/non-regular file at the destination must be rejected
		// here, before any blocking open can hang on it.
		if (i === relParts.length - 1 && !stat.isFile()) {
			throw new Error(`report path must be a regular file: ${arg}`);
		}
	}
	return out;
}

/**
 * Write without following a symlink planted at the destination or in any
 * intermediate directory (F-6). Where /proc/self/fd is available, walk the
 * parent directories one component at a time from an opened directory fd
 * (each step relative to the previous fd, O_NOFOLLOW), then open the final
 * component relative to the parent fd and check the opened file (regular,
 * link count 1) BEFORE truncating, so a swapped-in symlink or a hardlink
 * to a trusted document is never truncated. No path-based fallback:
 * if the fd-relative walk is unavailable the write fails closed (F-2).
 */
function writeReport(dest: string, report: string, ext?: RegExp, extName?: string): void {
	const validated = validatedOutPath(dest, ext, extName);
	const cwd = canonicalize(process.cwd());
	const relParts = relative(cwd, validated)
		.split(sep)
		.filter((p) => p !== "" && p !== ".");
	if (
		relParts.length === 0 ||
		relParts.some(
			(p) => p === ".." || p === "." || p.includes("/") || p.includes("\\") || p.includes("\0"),
		)
	) {
		throw new Error(`report path must name a regular file inside the work tree: ${dest}`);
	}
	const nofollow = constants.O_NOFOLLOW;
	const odirectory = constants.O_DIRECTORY;
	// F-6: without O_NOFOLLOW/O_DIRECTORY the fd-relative walk would follow
	// a swapped-in symlink; fail closed instead of claiming protection.
	if (typeof nofollow !== "number" || typeof odirectory !== "number") {
		throw new Error(`no fd-relative write path available on this host: ${dest}`);
	}
	const writeChecked = (fd: number, expected?: { dev: number; ino: number }): void => {
		// F-7: fstat the opened fd before any truncate — the fd pins the
		// inode, so this check and the truncate are atomic w.r.t. swaps.
		const st = fstatSync(fd);
		if (!st.isFile() || st.nlink > 1)
			throw new Error(`report path must be a regular single-link file: ${dest}`);
		if (expected && (st.dev !== expected.dev || st.ino !== expected.ino))
			throw new Error(`report path changed during open: ${dest}`);
		ftruncateSync(fd, 0);
		writeSync(fd, report);
	};
	// F-7: portable fd root — Linux /proc/self/fd, macOS/BSD /dev/fd.
	const fdRoot = ["/proc/self/fd", "/dev/fd"].find((p) => existsSync(p));
	// F-7: capture the validated final component's identity before the
	// walk; a swapped-in inode (dev/ino mismatch on the opened fd, or
	// EEXIST under O_EXCL for a path validated absent) is never opened
	// for truncation — validation and use are bound by the fd check.
	let expectedInode: { dev: number; ino: number } | undefined;
	try {
		const st = lstatSync(validated);
		if (!st.isFile() || st.nlink > 1 || st.isSymbolicLink())
			throw new Error(`report path must be a regular single-link file: ${dest}`);
		expectedInode = { dev: st.dev, ino: st.ino };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
	let dirFd: number | undefined;
	try {
		if (!fdRoot) {
			// F-6: no fd-relative walk on this host: fail closed. A
			// pathname open would follow an intermediate symlink swapped
			// in after validatedOutPath's checks (O_NOFOLLOW covers only
			// the final component, and may be 0), redirecting the
			// truncate/write outside the validated in-tree location.
			throw new Error(`no fd-relative write path available on this host: ${dest}`);
		}
		// F-6 (round-17): bind every intermediate component to the inode
		// validated in-tree BEFORE the walk. The /proc/self/fd path
		// resolves components by pathname within the fd dir, so a swapped
		// intermediate symlink could otherwise redirect outside the
		// validated location on hosts not enforcing O_NOFOLLOW there; a
		// dev/ino mismatch on the opened fd fails closed regardless.
		const expectedDirs: Array<{ dev: number; ino: number }> = [];
		{
			let prefix = cwd;
			for (const part of relParts.slice(0, -1)) {
				prefix = join(prefix, part);
				const st = lstatSync(prefix);
				if (st.isSymbolicLink() || !st.isDirectory())
					throw new Error(`report path must traverse validated in-tree directories: ${dest}`);
				expectedDirs.push({ dev: st.dev, ino: st.ino });
			}
		}
		dirFd = openSync(cwd, constants.O_RDONLY | odirectory);
		{
			const rootSt = fstatSync(dirFd);
			const cwdSt = lstatSync(cwd);
			if (rootSt.dev !== cwdSt.dev || rootSt.ino !== cwdSt.ino)
				throw new Error(`report path root changed during open: ${dest}`);
		}
		const intermediateParts = relParts.slice(0, -1);
		for (let pi = 0; pi < intermediateParts.length; pi++) {
			const part = intermediateParts[pi] as string;
			const next = openSync(
				`${fdRoot}/${dirFd}/${part}`,
				constants.O_RDONLY | odirectory | nofollow,
			);
			const st = fstatSync(next);
			const expected = expectedDirs[pi];
			if (!st.isDirectory() || !expected || st.dev !== expected.dev || st.ino !== expected.ino) {
				closeSync(next);
				throw new Error(`report path intermediate changed during open: ${dest}`);
			}
			closeSync(dirFd);
			dirFd = next;
		}
		const finalFlags = expectedInode
			? constants.O_WRONLY | constants.O_NONBLOCK | nofollow
			: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NONBLOCK | nofollow;
		const fd = openSync(
			`${fdRoot}/${dirFd}/${relParts[relParts.length - 1] as string}`,
			finalFlags,
			0o666,
		);
		try {
			writeChecked(fd, expectedInode);
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		// F-2: fail closed on ANY walk/open/check failure. A by-path
		// fallback open would follow intermediate symlinks swapped in
		// after validatedOutPath's point-in-time lstat checks (only the
		// final component had O_NOFOLLOW), defeating containment — e.g.
		// ENOENT for /proc/self/fd on non-Linux hosts must not retry by
		// pathname. Revalidating dest here would still race the open.
		throw error;
	} finally {
		if (dirFd !== undefined) {
			try {
				closeSync(dirFd);
			} catch {
				/* already closed */
			}
		}
	}
}
const decisions = runCorpus(cases);
const accounting = new RouterAccounting();
for (const decision of decisions.values()) accounting.record(decision);
const receiptLedger = new EscalationReceiptLedger();
for (const decision of decisions.values()) receiptLedger.record(decision);
const report = buildCorpusReport(
	cases,
	decisions,
	buildGuardrailReport(accounting, "Wonder-share guardrail report"),
);
const out = process.argv[2];
// Guardrail first (F-4): a run with violations must write nothing, even
// to an otherwise-valid in-tree path.
const guardrail = accounting.guardrail();
if (guardrail.violations.length > 0) {
	console.error(`guardrail violations: ${guardrail.violations.length}`);
	process.exit(1);
}
const receiptsOut = process.argv[3];
if (out) {
	const dest = validatedOutPath(out);
	writeReport(dest, report);
	console.log(`corpus report written to ${dest}`);
	if (receiptsOut) {
		const rdest = validatedOutPath(receiptsOut, /\.json$/i, ".json");
		writeReport(
			rdest,
			`${JSON.stringify(receiptLedger.list(), null, 2)}
`,
			/\.json$/i,
			".json",
		);
		console.log(`escalation receipts written to ${rdest}`);
	}
} else {
	console.log(report);
}
console.log(
	`escalation receipts filed: ${receiptLedger.size} (${receiptLedger
		.list()
		.map((r) => r.id)
		.join(", ")})`,
);
