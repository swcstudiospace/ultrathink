// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** Read-modify-write of the `ship` section inside a session state file. One locked cycle per call. Never throws. */
import { createHash, randomBytes } from "node:crypto";
import {
	chownSync,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	linkSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { type LockOptions, withFileLock, writeFileAtomic } from "../claude/atomic.ts";
import { HOOK_LOCK } from "../claude/state.ts";
import {
	anchorKeyForStateDir,
	canonicalOrigins,
	effectiveOrigins,
	sealForRecordWithKey,
	stemOfPath,
	verifyOriginSeal,
	verifyOriginSealWithKey,
} from "../claude/origin-seal.ts";

/** F-4: ship writers re-stamp after writing ship, since the seal now MAC-covers ship; derived stateDir is the sessions dir's parent. No key -> honestly unsealed (writers never create/rotate the key). */
function stampRecord(
	record: Record<string, unknown>,
	statePath: string,
	priorVerified?: boolean,
	capturedKey?: Buffer | null,
): Record<string, unknown> {
	const stem = stemOfPath(statePath);
	// F-7/F-4/F-5: the caller's single captured key governs the whole
	// check-then-stamp sequence. Never recapture at stamp time: a key
	// that appears (or a corrupt read) after capture must not change
	// which key seals, and an omitted capture (undefined) fails closed
	// instead of sealing under a freshly read key.
	const anchorKey = capturedKey;
	// F-8: never re-stamp over an unverified prior (present-but-invalid seal, or a
	// stripped seal in a key-present dir): write honestly unsealed instead of
	// sealing forged ship provenance.
	// F-14: never reseal over an unverified prior in a key-present dir,
	// seal-absent (stripped) or present-but-invalid alike; the GitHub-
	// verified bind/mark paths pass only cleaned provenance and are
	// likewise written unsealed unless the bound prior verified above.
	// F-8: uniform strip-detection - seal-absent with a key present at stamp
	// time is tampered, exactly as a present-but-invalid seal is: never
	// legacy-stamp carried provenance (workRepos/plan/result/ship) under a
	// fresh seal. Write honestly unsealed instead.
	// F-4/F-5: fail closed on ANY unverified prior when a key is present —
	// present-but-invalid seal, seal-stripped record, or a caller that
	// never verified (priorVerified undefined, e.g. writeRecord without
	// it, or a key captured under a different/no key). Only a prior
	// verified under this same captured key may be resealed; anything
	// else is written honestly unsealed, never sealed over carried
	// ship/workRepos/plan/result. (No-key writers strip below via the
	// undefined seal, so legacy migration never launders provenance.)
	// F-8: uniform with the host writers - a seal-absent prior in a
	// key-present dir is indistinguishable from a stripped seal and
	// never reseals here; only a prior verified under this captured key
	// may be resealed (see the fail-closed block above).
	if (
		anchorKey !== null &&
		anchorKey !== undefined &&
		priorVerified !== true
	) {
		const { originSeal: _dropped, ...rest } = record;
		return rest;
	}
	const seal = sealForRecordWithKey(
		anchorKey,
		record as { workRepos?: unknown; plan?: { task?: { repo?: unknown } } },
		stem,
	);
	if (seal === undefined) {
		if (record.originSeal === undefined) return record;
		const { originSeal: _dropped, ...rest } = record;
		return rest;
	}
	return { ...record, originSeal: seal };
}
import { MAX_ATTEMPTS, MAX_SHIP_HISTORY } from "./types.ts";
import type { PrRef, ShipAttempt, ShipHistoryEntry, ShipState } from "./types.ts";

function readRecord(statePath: string): Record<string, unknown> | undefined {
	try {
		let text: string;
		if (constants.O_NOFOLLOW === undefined) {
			// F-9: no plain readFileSync fallback: bind the pathname by
			// lstat before and after the read (non-symlink regular file,
			// same dev/ino/size/mtime/ctime), failing closed on any
			// mismatch, so a swapped-in symlink is never followed.
			const pre = lstatSync(statePath);
			if (pre.isSymbolicLink() || !pre.isFile()) return undefined;
			text = readFileSync(statePath, "utf8");
			const post = lstatSync(statePath);
			if (
				post.isSymbolicLink() ||
				!post.isFile() ||
				post.dev !== pre.dev ||
				post.ino !== pre.ino ||
				post.size !== pre.size ||
				post.mtimeMs !== pre.mtimeMs ||
				post.ctimeMs !== pre.ctimeMs
			)
				return undefined;
		} else {
			// O_NOFOLLOW so a symlink swapped in after the caller's confinement
			// check fails the open instead of being followed on read paths.
			let fd: number | undefined;
			try {
				fd = openSync(statePath, (constants.O_RDONLY ?? 0) | constants.O_NOFOLLOW);
				const st = fstatSync(fd);
				if (!st.isFile()) return undefined;
				const buf = Buffer.alloc(st.size);
				let off = 0;
				while (off < st.size) {
					const n = readSync(fd, buf, off, st.size - off, off);
					if (n <= 0) return undefined;
					off += n;
				}
				const after = fstatSync(fd);
				if (
					!after.isFile() ||
					after.size !== st.size ||
					after.dev !== st.dev ||
					after.ino !== st.ino ||
					after.mtimeMs !== st.mtimeMs ||
					after.ctimeMs !== st.ctimeMs
				)
					return undefined;
				if (readSync(fd, Buffer.alloc(1), 0, 1, st.size) > 0) return undefined;
				text = buf.toString("utf8", 0, off);
			} finally {
				if (fd !== undefined) closeSync(fd);
			}
		}
		const parsed: unknown = JSON.parse(text);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

export function readShip(statePath: string): ShipState | undefined {
	const ship = readRecord(statePath)?.ship;
	return ship && typeof ship === "object" ? (ship as ShipState) : undefined;
}

/** Atomically replaces the state file's record (owner-only); false when the write fails. */
function writeRecord(
	statePath: string,
	record: Record<string, unknown>,
	priorVerified?: boolean,
	capturedKey?: Buffer | null,
): boolean {
	record = stampRecord(record, statePath, priorVerified, capturedKey);
	try {
		writeFileAtomic(statePath, `${JSON.stringify(record, null, 2)}\n`);
		return true;
	} catch {
		return false;
	}
}

interface BoundRecord {
	record: Record<string, unknown>;
	dev: number;
	ino: number;
	/** SHA-256 of the exact bytes read; the locked writer binds to this content, not just the inode (F-8). */
	hash: string;
	/** Parent dir dev/ino captured with the read; a parent swap after the read no longer passes write confinement (F-6). */
	dirDev?: number;
	dirIno?: number;
}

/** Reads a record bound to its opened fd's dev/ino, so a parent swap between confinement and read cannot substitute a different file. */
function readRecordBound(statePath: string): BoundRecord | undefined {
	try {
		if (constants.O_NOFOLLOW === undefined) {
			// F-9 fallback: actually bind by lstat (non-symlink regular
			// file) BEFORE opening, and again against the opened fd's
			// fstat below; a symlink at either check, or a dev/ino
			// mismatch, fails closed instead of following a swapped-in
			// symlink through the plain open.
			try {
				const pre = lstatSync(statePath);
				if (pre.isSymbolicLink() || !pre.isFile()) return undefined;
			} catch {
				return undefined;
			}
		}
		// Parent dir identity (F-4): captured non-symlink so the confined write can reject a parent swap.
		let dirDev: number | undefined;
		let dirIno: number | undefined;
		try {
			const dir = dirname(statePath);
			const lst = lstatSync(dir);
			if (lst.isSymbolicLink() || !lst.isDirectory()) return undefined;
			dirDev = lst.dev;
			dirIno = lst.ino;
		} catch {
			return undefined;
		}
		let fd: number | undefined;
		try {
			fd = openSync(statePath, (constants.O_RDONLY ?? 0) | constants.O_NOFOLLOW);
			const st = fstatSync(fd);
			if (!st.isFile()) return undefined;
			if (constants.O_NOFOLLOW === undefined) {
				try {
					const lst = lstatSync(statePath);
					if (lst.isSymbolicLink() || lst.dev !== st.dev || lst.ino !== st.ino) return undefined;
				} catch {
					return undefined;
				}
			}
			const buf = Buffer.alloc(st.size);
			let off = 0;
			while (off < st.size) {
				const n = readSync(fd, buf, off, st.size - off, off);
				if (n <= 0) return undefined;
				off += n;
			}
			// Stability (F-5): same checks as readRecord - size/mtime/ctime/dev/ino
			// unchanged, no extra byte, and a second read byte-identical, so a torn
			// concurrent in-place rewrite cannot yield a hybrid record.
			const after = fstatSync(fd);
			if (
				!after.isFile() ||
				after.size !== st.size ||
				after.dev !== st.dev ||
				after.ino !== st.ino ||
				after.mtimeMs !== st.mtimeMs ||
				after.ctimeMs !== st.ctimeMs
			)
				return undefined;
			if (readSync(fd, Buffer.alloc(1), 0, 1, st.size) > 0) return undefined;
			const verify = Buffer.alloc(st.size);
			let voff = 0;
			while (voff < st.size) {
				const n = readSync(fd, verify, voff, st.size - voff, voff);
				if (n <= 0) return undefined;
				voff += n;
			}
			if (!verify.equals(buf)) return undefined;
			const fin = fstatSync(fd);
			if (
				!fin.isFile() ||
				fin.size !== st.size ||
				fin.dev !== st.dev ||
				fin.ino !== st.ino ||
				fin.mtimeMs !== st.mtimeMs ||
				fin.ctimeMs !== st.ctimeMs
			)
				return undefined;
			// Parse and hash the verified second read, not the first buffer (F-5):
			// the returned record is exactly the bytes stability was proven on.
			const parsed: unknown = JSON.parse(verify.toString("utf8", 0, voff));
			return parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? {
						record: parsed as Record<string, unknown>,
						dev: st.dev,
						ino: st.ino,
						dirDev,
						dirIno,
						hash: createHash("sha256").update(verify.subarray(0, voff)).digest("hex"),
					}
				: undefined;
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

/** Revalidates confinement and the bound inode immediately before writing, so a parent swap after the entry check cannot redirect the write outside the trusted dir or onto a substituted file. */
function writeRecordConfined(
	statePath: string,
	record: Record<string, unknown>,
	confine: ((statePath: string) => boolean) | undefined,
	bound: BoundRecord | undefined,
): boolean {
	// F-4/F-5: confined GitHub-verified ship stamps re-stamp the seal over the
	// new ship (cleaned provenance only - see stripProvenance callers), but
	// never over an unverified prior: verify the bound prior record's seal at
	// this stamp layer (as updateShip/host writers do) instead of relying
	// solely on the caller's seal-verified snapshot + expectedOrigins.
	const capturedKey = anchorKeyForStateDir(dirname(dirname(statePath)));
	const priorVerified = bound
		? verifyOriginSealWithKey(
				capturedKey,
				bound.record as unknown as Parameters<typeof verifyOriginSealWithKey>[1],
				stemOfPath(statePath),
			)
		: undefined;
	// F-10: a sealed bound prior that does not verify under THIS captured
	// key means the key rotated/appeared/corrupted between the caller's
	// seal-verified snapshot (expectedOrigins under the old key) and this
	// write. Refuse instead of sealing under a different key than the
	// snapshot verified, or silently downgrading to an unsealed write:
	// no write lands, so the caller surfaces a failure, never a bound
	// record whose provenance was never checked under the current key.
	if (
		bound !== undefined &&
		(bound.record as { originSeal?: unknown }).originSeal !== undefined &&
		priorVerified !== true
	)
		return false;
	record = stampRecord(record, statePath, priorVerified, capturedKey);
	try {
		if (confine && !confine(statePath)) return false;
		if (bound) {
			const st = lstatSync(statePath);
			if (st.isSymbolicLink() || !st.isFile() || st.dev !== bound.dev || st.ino !== bound.ino)
				return false;
		}
	} catch {
		return false;
	}
	// Fd-bound write (F-4): when bound, write in place through an O_NOFOLLOW fd
	// whose fstat is the bound inode (parent dir fd revalidated too), so a swap
	// of file or sessions dir between check and write cannot redirect the write.
	// The bound inode is preserved, so the post-write revalidation verifies the
	// record landed at that inode - not merely that some file at the pathname parses.
	if (bound && constants.O_NOFOLLOW !== undefined) {
		let dirFd: number | undefined;
		try {
			if (bound.dirDev !== undefined && bound.dirIno !== undefined) {
				dirFd = openSync(dirname(statePath), (constants.O_RDONLY ?? 0) | constants.O_NOFOLLOW);
				const dst = fstatSync(dirFd);
				if (!dst.isDirectory() || dst.dev !== bound.dirDev || dst.ino !== bound.dirIno)
					return false;
			}
			// Atomic replace via a same-dir temp + rename (F-10): readers see the
			// old or new complete record, never a truncated/torn one, and a
			// failed write leaves the bound file intact (temp unlinked).
			const lst0 = lstatSync(statePath);
			if (
				lst0.isSymbolicLink() ||
				!lst0.isFile() ||
				lst0.dev !== bound.dev ||
				lst0.ino !== bound.ino
			)
				return false;
			const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8");
			const dir = dirname(statePath);
			// F-12: sweep .tmp/.bak leaked by a crashed writer (crash after
			// rename, before backup unlink): only names for this basename
			// whose embedded pid is dead — a concurrent writer's live-pid
			// temp/backup is never touched (F-9).
			try {
				const prefix = `.${basename(statePath)}.`;
				for (const name of readdirSync(dir)) {
					if (!name.startsWith(prefix)) continue;
					const m = name.match(/^\.([^.]+(?:\.[^.]+)*)\.(\d+)\.[0-9a-f]+\.(?:bak|tmp)$/);
					if (!m || m[1] !== basename(statePath)) continue;
					const pid = Number(m[2]);
					if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
					let alive = true;
					try {
						process.kill(pid, 0);
					} catch (e) {
						alive = (e as { code?: string }).code === "EPERM";
					}
					if (!alive) {
						try {
							unlinkSync(join(dir, name));
						} catch {
							/* already gone */
						}
					}
				}
			} catch {
				/* sweep is best-effort */
			}
			const tmp = join(
				dir,
				`.${basename(statePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
			);
			let tmpFd: number | undefined;
			let landed = false;
			let landedDev: number | undefined;
			let landedIno: number | undefined;
			let backup: string | undefined;
			try {
				tmpFd = openSync(
					tmp,
					(constants.O_WRONLY ?? 0) | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
					0o600,
				);
				// Preserve the replaced file's mode (and ownership where permitted) instead of forcing 0600 (F-8).
				fchmodSync(tmpFd, lst0.mode & 0o777);
				try {
					chownSync(tmp, lst0.uid, lst0.gid);
				} catch {
					/* best effort: same-user writes already own the temp */
				}
				let off = 0;
				while (off < bytes.length) {
					const n = writeSync(tmpFd, bytes, off, bytes.length - off, off);
					if (n <= 0) throw new Error("record short write");
					off += n;
				}
				fsyncSync(tmpFd);
				const tst = fstatSync(tmpFd);
				if (!tst.isFile()) throw new Error("record temp not a file");
				landedDev = tst.dev;
				landedIno = tst.ino;
				closeSync(tmpFd);
				tmpFd = undefined;
				// F-9: confinement and bound-inode revalidation happen BEFORE the rename;
				// once renameSync lands the write took effect, so never report failure after it.
				if (confine && !confine(statePath)) throw new Error("record confinement lost");
				const lstPre = lstatSync(statePath);
				if (
					lstPre.isSymbolicLink() ||
					!lstPre.isFile() ||
					lstPre.dev !== bound.dev ||
					lstPre.ino !== bound.ino
				)
					throw new Error("record inode changed");
				// F-13: recheck the bound hash + parent identity immediately
				// before the rename, so a same-inode rewrite or parent swap
				// after the caller's snapshot cannot be laundered by the seal.
				if (bound.dirDev !== undefined && bound.dirIno !== undefined) {
					const dl = lstatSync(dir);
					if (dl.isSymbolicLink() || !dl.isDirectory() || dl.dev !== bound.dirDev || dl.ino !== bound.dirIno)
						throw new Error("record parent changed before rename");
				}
				{
					const cur = createHash("sha256").update(readFileSync(statePath)).digest("hex");
					if (cur !== bound.hash) throw new Error("record changed before rename");
				}
				// F-11: Node has no fd-relative renameat, so the lexical rename
				// is not bound by dirFd; revalidate confinement via the held
				// dirFd and the bound parent/temp inodes after the rename and
				// roll back (unlink the landed destination) on mismatch.
				// Hardlink backup of the bound inode so a post-rename mismatch can
				// restore the original record instead of leaving the pathname deleted.
				// F-5: no backup, no rename - a failed hardlink aborts before the
				// rename (the outer catch removes only the temp), so a later
				// post-rename failure can never unlink the original record.
				// F-19: sweep .bak/.tmp leaked by a crash after rename but
				// before unlink(backup), so the old-inode hardlink cannot
				// accumulate in the sessions dir across writes.
				// F-9: never sweep by prefix - a concurrent writer's temp/backup
				// shares the prefix and must not be deleted mid-flight. Only
				// this writer's own temp/backup names are cleaned up below.
				// F-11: keep the rollback hardlink OUTSIDE the trusted sessions
				// dir (in the state parent): a leaked .bak there polluted the
				// sessions listing and its extra link kept the old record inode
				// alive (nlink>0), defeating deleted-pin/record proofs.
				backup = join(
					dirname(dir),
					`.${basename(statePath)}.${process.pid}.${randomBytes(4).toString("hex")}.bak`,
				);
				linkSync(statePath, backup);
				renameSync(tmp, statePath);
				landed = true;
				{
					if (dirFd !== undefined && bound.dirDev !== undefined && bound.dirIno !== undefined) {
						const dst = fstatSync(dirFd);
						if (!dst.isDirectory() || dst.dev !== bound.dirDev || dst.ino !== bound.dirIno)
							throw new Error("record parent changed after rename");
					}
					if (bound.dirDev !== undefined && bound.dirIno !== undefined) {
						const dlst = lstatSync(dir);
						if (
							dlst.isSymbolicLink() ||
							!dlst.isDirectory() ||
							dlst.dev !== bound.dirDev ||
							dlst.ino !== bound.dirIno
						)
							throw new Error("record parent changed after rename");
					}
					const post = lstatSync(statePath);
					if (
						post.isSymbolicLink() ||
						!post.isFile() ||
						post.dev !== tst.dev ||
						post.ino !== tst.ino
					)
						throw new Error("record destination changed after rename");
				}
				// Fsync the already-validated O_NOFOLLOW dir fd when held; never reopen the pathname,
				// which a swapped-in symlink dir would follow (F-8).
				try {
					if (dirFd !== undefined) fsyncSync(dirFd);
					else if (constants.O_NOFOLLOW !== undefined) {
						const dfd = openSync(dir, (constants.O_RDONLY ?? 0) | constants.O_NOFOLLOW);
						try {
							fsyncSync(dfd);
						} catch {
							/* best effort */
						}
						closeSync(dfd);
					}
				} catch {
					/* best effort */
				}
				if (backup !== undefined) {
					try {
						unlinkSync(backup);
					} catch {
						/* backup already gone */
					}
					backup = undefined;
				}
				return true;
			} catch {
				// F-11: a landed-but-misdirected rename is rolled back at the
				// destination pathname; otherwise only the temp name remains.
				if (landed) {
					// Only touch the pathname when it still names the landed temp
					// inode; then restore the bound original from the backup
					// hardlink (or unlink when no backup was made). A pathname
					// naming anything else is left alone.
					let isLanded = false;
					try {
						const cur = lstatSync(statePath);
						isLanded =
							!cur.isSymbolicLink() &&
							cur.isFile() &&
							cur.dev === landedDev &&
							cur.ino === landedIno;
					} catch {
						isLanded = false;
					}
					if (isLanded) {
						try {
							if (backup !== undefined) renameSync(backup, statePath);
							else unlinkSync(statePath);
						} catch {
							/* destination already gone */
						}
					} else if (backup !== undefined) {
						try {
							unlinkSync(backup);
						} catch {
							/* backup already gone */
						}
					}
					backup = undefined;
					landed = false;
				} else {
					try {
						unlinkSync(tmp);
					} catch {
						/* temp already gone */
					}
					if (backup !== undefined) {
						try {
							unlinkSync(backup);
						} catch {
							/* backup already gone */
						}
						backup = undefined;
					}
				}
				return false;
			} finally {
				if (tmpFd !== undefined) closeSync(tmpFd);
			}
		} catch {
			return false;
		} finally {
			if (dirFd !== undefined) closeSync(dirFd);
		}
		return true;
	}
	// Confinement was already revalidated above, before the write; a landed write is a success.
	// F-5: pass priorVerified through so this fallback cannot re-seal a record stampRecord stripped.
	// F-6: write the already-stamped/stripped record directly; a second
	// writeRecord/stampRecord pass on the stripped record could reseal
	// unverified content under a fresh key read on the fallback path.
	try {
		writeFileAtomic(statePath, `${JSON.stringify(record, null, 2)}\n`);
	} catch {
		return false;
	}
	return true;
}

function priorShip(record: Record<string, unknown>): Partial<ShipState> {
	return (record.ship && typeof record.ship === "object" ? record.ship : {}) as Partial<ShipState>;
}

/** The unlocked-fallback line goes to stderr, as the session writers do, so a lock that was not taken is visible. */
function logUnlockedWrite(message: string): void {
	process.stderr.write(`[ultrathink] ${message}\n`);
}

/**
 * The single read-modify-write behind every public writer: under the file's lock, reads the record, builds the new
 * ship from it and writes it back. Takes the lock once, so a writer that needs the old ship never has to call another
 * public writer (which would lock a second time and lose updates between the two cycles).
 */
function updateShip(
	statePath: string,
	build: (record: Record<string, unknown>) => ShipState,
	// The ship CLI and the stop hook run in their own short-lived processes and these writers never throw: wait long for a live
	// holder, then fall back to the unlocked write. The Omp extension passes `OMP_LOCK` explicitly to keep its 2 s bound.
	lock: LockOptions = HOOK_LOCK,
): ShipState | undefined {
	return withFileLock(
		statePath,
		() => {
			const record = readRecord(statePath);
			if (!record) return undefined;
			const capturedKey = anchorKeyForStateDir(dirname(dirname(statePath)));
			const priorVerified = verifyOriginSealWithKey(
				capturedKey,
				record as unknown as Parameters<typeof verifyOriginSealWithKey>[1],
				stemOfPath(statePath),
			);
			// F-30: uniform with the host writers - an unverified prior in a
			// key-present/corrupt-key dir (capturedKey !== null, seal present-
			// but-invalid or seal-stripped alike) contributes no carried ship:
			// build only from the caller's fresh patch over a ship-pruned
			// record, and stampRecord writes it honestly unsealed. Only a
			// verified prior, or a seal-absent prior with no key (null),
			// carries its ship (honestly unsealed when no key can stamp).
			const effectiveRecord =
				!priorVerified &&
				capturedKey !== null &&
				(record as { originSeal?: unknown }).originSeal !== undefined
					? (() => {
							const { ship: _ship, originSeal: _seal, ...rest } = record;
							return rest;
						})()
					: record;
			const ship = build(effectiveRecord);
			return writeRecord(statePath, { ...effectiveRecord, ship }, priorVerified, capturedKey)
				? ship
				: undefined;
		},
		{ log: logUnlockedWrite, ...lock },
	);
}

export function writeShip(
	statePath: string,
	patch: Partial<ShipState>,
	now: number = Date.now(),
	lock?: LockOptions,
): ShipState | undefined {
	return updateShip(
		statePath,
		(record) => ({
			phase: "not-done",
			rounds: [],
			...priorShip(record),
			...patch,
			updatedAt: now,
		}),
		lock,
	);
}

/**
 * Starts a fresh ship in the same session: the current ship (without its own history) moves to the end of
 * `history`, keeping the newest MAX_SHIP_HISTORY. Replaces `ship` rather than merging into it. Never throws.
 */
/** F-11: fields an archived history entry may carry — every enumerated ShipState field except history and assessment. A verbatim prior spread would persist a forged assessment and unenumerated (evil) fields into history and reseal them. */
const ARCHIVE_FIELDS: (keyof ShipState)[] = [
	"phase",
	"pr",
	"rounds",
	"mergedAt",
	"blockedReason",
	"nudgedAt",
	"reviewWaiver",
	"pending",
	"attempts",
	"waiting",
	"updatedAt",
];
function archiveEntry(source: Partial<ShipState>): ShipHistoryEntry {
	if (!source || typeof source !== "object") return {} as ShipHistoryEntry;
	const out: Partial<ShipState> = {};
	for (const field of ARCHIVE_FIELDS) {
		const value = (source as Record<string, unknown>)[field];
		if (value !== undefined) (out as Record<string, unknown>)[field] = value;
	}
	return out as ShipHistoryEntry;
}

export function archiveShip(statePath: string, now: number = Date.now()): ShipState | undefined {
	return updateShip(statePath, (record) => {
		const prior = priorShip(record);
		const history = Array.isArray(prior.history) ? prior.history : [];
		return {
			phase: "not-done",
			rounds: [],
			history: [...history.map((entry) => archiveEntry(entry)), archiveEntry(prior)].slice(
				-MAX_SHIP_HISTORY,
			),
			updatedAt: now,
		};
	});
}

/** Longest attempt detail kept in the log. */
const MAX_DETAIL = 200;

/** Appends attempts to the ship state's log, keeping the newest MAX_ATTEMPTS. Never throws. */
export function appendAttempts(
	statePath: string,
	attempts: ShipAttempt[],
	now: number = Date.now(),
	lock?: LockOptions,
): ShipState | undefined {
	// Details are one line of at most MAX_DETAIL characters.
	const added = attempts.map((attempt) =>
		attempt.detail === undefined
			? attempt
			: { ...attempt, detail: attempt.detail.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL) },
	);
	return updateShip(
		statePath,
		(record) => {
			const prior = priorShip(record);
			const log = [...(Array.isArray(prior.attempts) ? prior.attempts : []), ...added].slice(
				-MAX_ATTEMPTS,
			);
			return { phase: "not-done", rounds: [], ...prior, attempts: log, updatedAt: now };
		},
		lock,
	);
}

/**
 * A ship is finished when nothing more will happen to its PR: it merged or the ship blocked. The phase is
 * authoritative: a stray `mergedAt` on an in-flight phase (a partial or inconsistent write) does not finish
 * the ship, so a bind refuses it instead of silently archiving the in-flight state.
 */
export function isFinished(ship: Partial<ShipState>): boolean {
	return ship.phase === "merged" || ship.phase === "blocked";
}

/**
 * Head equality for recorded SHAs: exact case-insensitive equality only. An abbreviated
 * (legacy short) head never matches a full SHA by prefix: such a pair fails closed, so
 * bindShip takes the head-changed reset path and locked expectedPriorPr/expectedPr
 * comparisons report a mismatch instead of laundering review state onto another commit
 * that merely shares the short prefix.
 */
export function sameHead(a: unknown, b: unknown): boolean {
	if (typeof a !== "string" || typeof b !== "string" || a === "" || b === "") return false;
	return a.toLowerCase() === b.toLowerCase();
}

/** A head is 7-64 hex (an abbreviated legacy head is at least 7, never a branch name or free text). */
export function isValidHead(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value);
}

/**
 * Legacy-migration compatibility, used only where GitHub re-verifies the head afterwards
 * (mark-merged idempotence, CLI `headVerified`): exact equality, or the shorter head is an
 * exact prefix of the longer. Review-state laundering paths keep using exact `sameHead`.
 */
export function headsCompatible(a: unknown, b: unknown): boolean {
	if (!isValidHead(a) || !isValidHead(b)) return false;
	const [short, long] = a.length <= b.length ? [a, b] : [b, a];
	return long.toLowerCase().startsWith(short.toLowerCase());
}

/** Strict `owner/repo`: the same segments the CLI accepts for `--repo` (no traversal, no credentials). */
export function isValidRepo(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const parts = value.split("/");
	if (parts.length !== 2) return false;
	const [owner, name] = parts;
	if (owner === undefined || name === undefined) return false;
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner) || owner.length > 39) return false;
	if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === ".." || name.includes(".."))
		return false;
	return true;
}

/**
 * The one PrRef invariant set: integer number > 0, hex head, non-empty base, and a canonical
 * `https://github.com/<owner>/<repo>/pull/<number>` url naming that number (and the recorded
 * repo, when present). `author` is optional for legacy refs recorded before it existed (a
 * present author must be a valid login); the CLI always stamps a GitHub-verified author on
 * new binds and, for legacy author-less refs, requires GitHub author == authenticated user
 * at mark-merged, so legacy entries stay visible to state readers instead of vanishing.
 */
export function isValidPrRef(value: unknown): value is PrRef {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const pr = value as Record<string, unknown>;
	if (typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0) return false;
	if (!isValidHead(pr.head)) return false;
	if (typeof pr.base !== "string" || !pr.base) return false;
	// Author optional (legacy refs predate it); when present it must be a valid login.
	if (
		pr.author !== undefined &&
		(typeof pr.author !== "string" ||
			!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(pr.author))
	)
		return false;
	if (typeof pr.url !== "string") return false;
	const match = pr.url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/);
	if (!match) return false;
	const [, owner, name, digits] = match;
	if (Number(digits) !== pr.number || !isValidRepo(`${owner}/${name}`)) return false;
	if (
		pr.repo !== undefined &&
		(!isValidRepo(pr.repo) || pr.repo.toLowerCase() !== `${owner}/${name}`.toLowerCase())
	)
		return false;
	return true;
}

/**
 * owner/repo of a recorded PR (lowercased: GitHub names are case-insensitive), else parsed from its url.
 * Never throws on a type-corrupt stored/entry PR: a present-but-non-string `repo` yields undefined
 * rather than falling back to a url that could launder a different repo's same-number PR.
 */
function prRepo(pr: PrRef): string | undefined {
	if (!pr || typeof pr !== "object" || Array.isArray(pr)) return undefined;
	if (pr.repo !== undefined)
		return typeof pr.repo === "string" && pr.repo ? pr.repo.toLowerCase() : undefined;
	if (typeof pr.url !== "string") return undefined;
	const match = pr.url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
	return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}

/** Repos the record itself proves it worked in: the shared effectiveOrigins (src/claude/origin-seal.ts), the same function the ship CLI's seal-verified reader uses, so the two cannot drift (F-1 / V3-2). Seal-blind by design: the locked re-check is sound only because the caller threads expectedOrigins from its seal-verified snapshot together with expectedHash (V2-10) - and the confined path refuses outright when expectedOrigins is absent (bindShip / markShipMerged). */
function originRepos(record: Record<string, unknown>): string[] {
	return effectiveOrigins(record as { workRepos?: unknown; plan?: { task?: { repo?: unknown } } });
}

/** Origin snapshot equality over the shared canonical form (valid entries, lowercased, sorted, deduped - src/claude/origin-seal.ts), so stamp, verify and this comparison can never diverge (V3-5). */
function sameOrigins(a: string[], b: string[]): boolean {
	const [na, nb] = [canonicalOrigins(a), canonicalOrigins(b)];
	return na.length === nb.length && na.every((v, i) => v === nb[i]);
}

/** Author snapshot equality: both absent (legacy) or the same login case-insensitively. */
function sameAuthor(a: unknown, b: unknown): boolean {
	if (a === undefined || b === undefined) return a === b;
	return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

/** Full locked snapshot equality for a PR ref: number/repo/head plus author, base and url. */
function samePrSnapshot(a: PrRef, b: PrRef): boolean {
	return (
		a.number === b.number &&
		prRepo(a) !== undefined &&
		prRepo(a) === prRepo(b) &&
		sameHead(a.head, b.head) &&
		sameAuthor(a.author, b.author) &&
		a.base === b.base &&
		typeof a.url === "string" &&
		typeof b.url === "string" &&
		a.url.toLowerCase() === b.url.toLowerCase()
	);
}

type BindShipOutcome =
	| "bound"
	| "updated"
	| "refused"
	| "mismatch"
	| "unavailable"
	| "invalid"
	| "missing";

export interface BindShipResult {
	outcome: BindShipOutcome;
	/** The ship now recorded, for the `bound` and `updated` outcomes. */
	ship?: ShipState;
	/** The PR the bind archived out of the live slot, when the session had one. */
	archivedPr?: PrRef;
	/** The archived PR, when it was still in flight and `replace` displaced it. */
	displaced?: PrRef;
	/** Why a bind was refused, naming the in-flight PR. */
	reason?: string;
}

/**
 * Records the session↔PR binding in the ship section, in one locked cycle: the refusal decision and the write are
 * the same cycle, so no second writer can slip a different PR in between (the `updateShip` rule: a writer that
 * needs the old ship never composes two public writers). A session ships one PR at a time: a different in-flight
 * PR refuses the bind unless `replace` archives it first; a finished PR is archived (the `archiveShip`
 * construction, inline) and the new ship starts clean: no merge stamp, block, assessment or wait state carries
 * over from the old PR. Re-binding the same PR refreshes its ref in place and keeps its rounds and attempts.
 * Never throws.
 */
/** F-4/F-5: no review provenance (rounds/reviewWaiver/attempts/pending/waiting) or mergedAt ever carries across a GitHub-verified bind/mark-merged stamp. Prior provenance is unauthenticated file content: a same-inode rewrite before the caller's snapshot can tag forged passed rounds with the genuine head, and the locked rechecks only detect changes after that snapshot - so preservation would launder the forgery under the verified ref. Callers supply fresh rounds/attempts where needed (base `rounds: []`, the merge attempt). History entries are stripped the same way (F-4/F-7): carried-over entries are equally unauthenticated, and stepFind verifies history by ref fields alone, so verbatim history would persist forged provenance as verified history. */
function stripProvenance<T extends Partial<ShipState>>(ship: T): T {
	delete ship.blockedReason;
	delete ship.mergedAt;
	delete ship.rounds;
	delete ship.reviewWaiver;
	delete ship.attempts;
	delete ship.pending;
	delete ship.waiting;
	return ship;
}

/**
 * F-8: a wholesale spread of a prior ship would persist a forged `assessment` (or any
 * arbitrary extra field from a corrupt prior section) into the live ship and into
 * history, where readers may trust it. Only known, non-provenance fields carry over;
 * assessment and unenumerated fields are dropped, provenance is stripped as before.
 */
function cleanPriorShip(source: Partial<ShipState>): Partial<ShipState> {
	const kept: Partial<ShipState> = {};
	if (!source || typeof source !== "object" || Array.isArray(source)) return kept;
	if (source.phase !== undefined) kept.phase = source.phase;
	if (source.pr !== undefined) kept.pr = source.pr;
	// F-16: blockedReason/nudgedAt are unauthenticated prior state; never
	// carry them across a GitHub-verified reseal.
	if (source.updatedAt !== undefined) kept.updatedAt = source.updatedAt;
	stripProvenance(kept);
	return kept;
}

/**
 * cleanPriorShip for a history entry: the result must stay a ShipHistoryEntry, so the
 * required ShipState fields are restored from the entry itself when the stripped copy
 * lacks them (cleanPriorShip copies them whenever present, so this only fires on a
 * type-corrupt stored entry).
 */
function cleanPriorEntry(entry: ShipHistoryEntry): ShipHistoryEntry {
	if (!entry || typeof entry !== "object" || Array.isArray(entry))
		return { phase: "not-done", rounds: [], updatedAt: 0 };
	const kept = cleanPriorShip(entry);
	// F-5: history entries are stripped exactly like the live ship on every
	// GitHub-verified stamp: carried rounds/attempts/mergedAt are
	// unauthenticated prior content and must never be re-added here.
	return {
		...kept,
		phase: kept.phase ?? entry.phase,
		updatedAt: kept.updatedAt ?? entry.updatedAt,
		rounds: [],
	};
}

function priorForHead(prior: Partial<ShipState>, _head: string, _ref?: PrRef): Partial<ShipState> {
	const kept = cleanPriorShip(prior);
	if (Array.isArray(prior.history))
		kept.history = prior.history.map((entry) => cleanPriorEntry(entry));
	return kept;
}

export function bindShip(
	statePath: string,
	pr: PrRef,
	opts: {
		replace?: boolean;
		expectedPriorPr?: PrRef | null;
		/** Origin repos verified from the caller's snapshot; the locked record must still prove exactly these. */
		expectedOrigins?: string[];
		/** Revalidated under the lock before any read/write (parent-swap TOCTOU confinement). */
		confine?: (statePath: string) => boolean;
		/** Dev/ino of the file the caller verified before the lock (F-6); the locked
		 * record must be that exact inode, not whatever a file swap put at the path. */
		expectedDev?: number;
		expectedIno?: number;
		/** SHA-256 of the record bytes the caller verified pre-GitHub (F-8); any same-inode rewrite since mismatches. */
		expectedHash?: string;
	} = {},
	now: number = Date.now(),
	lock: LockOptions = HOOK_LOCK,
): BindShipResult {
	const result = withFileLock(
		statePath,
		(): BindShipResult => {
			if (opts.confine && !opts.confine(statePath)) return { outcome: "unavailable" };
			// F-1 (V3-2): the confined (gated) path never skips the origin check -
			// a caller that cannot name the seal-verified origins it verified
			// against is refused, not trusted by convention.
			if (opts.confine && opts.expectedOrigins === undefined) return { outcome: "mismatch" };
			const bound = readRecordBound(statePath);
			const record = bound?.record;
			if (!record) return { outcome: "missing" };
			if (
				(opts.expectedDev !== undefined && bound.dev !== opts.expectedDev) ||
				(opts.expectedIno !== undefined && bound.ino !== opts.expectedIno) ||
				(opts.expectedHash !== undefined && bound.hash !== opts.expectedHash)
			)
				return { outcome: "mismatch" };
			const prior = priorShip(record);
			// A corrupt stored `pr: null` (or any non-object) is no prior PR, not a dereference:
			// normalize it to undefined so the expectedPriorPr/samePr checks below treat it
			// exactly like an absent prior instead of throwing on `.number`.
			const priorPr =
				prior.pr && typeof prior.pr === "object" && !Array.isArray(prior.pr) ? prior.pr : undefined;
			// Same PR means same number in the same repo. The repo is recovered from the recorded url for
			// legacy records that omit it; when neither side establishes a repo the identity is unproven,
			// so the bind falls through to the refusal/replace path instead of silently rebinding.
			if (!isValidPrRef(pr)) return { outcome: "invalid" };
			const incomingRepo = prRepo(pr);
			const priorRepo = priorPr ? prRepo(priorPr) : undefined;
			// Locked re-verification of the caller's snapshots on every path: the origin
			// repos it verified against pre-GitHub (exactly, and still proving the incoming
			// repo) and the prior PR (`null` expects none; a value expects exactly that PR
			// - number/repo/head/author/base/url - still bound). Any change since the
			// snapshot mismatches instead of being silently updated/displaced.
			if (opts.expectedOrigins !== undefined) {
				const lockedOrigins = originRepos(record);
				if (
					!sameOrigins(lockedOrigins, opts.expectedOrigins) ||
					incomingRepo === undefined ||
					!lockedOrigins.some((o) => o.toLowerCase() === incomingRepo.toLowerCase())
				)
					return { outcome: "mismatch" };
			}
			if (opts.expectedPriorPr !== undefined) {
				const expected = opts.expectedPriorPr;
				if (expected === null) {
					if (priorPr) return { outcome: "mismatch" };
				} else if (priorPr === undefined || !samePrSnapshot(priorPr as PrRef, expected)) {
					return { outcome: "mismatch" };
				}
			}
			const samePr =
				priorPr !== undefined &&
				priorPr.number === pr.number &&
				priorRepo !== undefined &&
				incomingRepo !== undefined &&
				priorRepo === incomingRepo;
			if (priorPr && samePr && !isFinished(prior)) {
				if (sameHead(priorPr.head, pr.head)) {
					// F-6: same-PR/same-head re-bind strips review provenance
					// exactly like every other GitHub-verified stamp path.
					// Prior rounds/attempts/reviewWaiver/pending/waiting are
					// unauthenticated file content: the locked rechecks only
					// prove PrRef/origins against the pre-GitHub snapshot, so
					// spreading prior verbatim would launder forged passing
					// review provenance planted before that snapshot under
					// the verified ref. Keep only the cleaned prior fields
					// (phase/block stamps) and stripped history.
					const ship: ShipState = {
						phase: "not-done",
						rounds: [],
						...priorForHead(prior, pr.head, pr),
						pr,
						updatedAt: now,
					};
					delete ship.mergedAt;
					delete ship.attempts;
					return writeRecordConfined(statePath, { ...record, ship }, opts.confine, bound)
						? { outcome: "updated", ship }
						: { outcome: "unavailable" };
				}
				// Head changed: prior review/merge state was for the old head and must not
				// launder onto the new, unreviewed one. Build the ship from scratch keeping
				// only history: no assessment (it has no reliable head
				// key), waiver, pending/waiting, merge/block stamps or any unenumerated
				// prior field carries over. Every attempt without an exact head match -
				// including non-passing and missing/non-string headSha - is dropped.
				// F-5: forged pre-snapshot rounds/attempts tagged with the new head must not survive a head change either - start clean.
				const ship: ShipState = {
					phase: "pr-open",
					rounds: [],
					pr,
					...(Array.isArray(prior.history)
						? {
								// History entries for this same PR were recorded against the old head:
								// drop them so find/history cannot attribute the old head's reviewed
								// record to the session now bound to the unreviewed new head.
								// F-4: carried history is stripped like every other path -
								// filtering alone would persist forged rounds/attempts/mergedAt
								// verbatim as verified history.
								history: prior.history
									.filter((entry) => {
										const entryPr = entry?.pr;
										if (!entryPr || typeof entryPr !== "object" || entryPr.number !== pr.number)
											return true;
										// Same PR number: drop only when it is this PR in this repo, or
										// when either repo is unproven (cannot prove it is another repo's PR).
										const entryRepo = prRepo(entryPr);
										if (entryRepo === undefined || incomingRepo === undefined) return false;
										return entryRepo !== incomingRepo;
									})
									// F-8: preserve genuine merged provenance across
									// stamps, so a later gh that drops mergedAt/mergeSha
									// does not erase it (stepFind excuses gh-omitted
									// fields against present recorded values).
									.map((entry) => cleanPriorEntry(entry)),
							}
						: {}),
					updatedAt: now,
				};
				return writeRecordConfined(statePath, { ...record, ship }, opts.confine, bound)
					? { outcome: "updated", ship }
					: { outcome: "unavailable" };
			}
			if (priorPr && !isFinished(prior) && !opts.replace) {
				return {
					outcome: "refused",
					reason: `session already bound to PR #${priorPr.number}${priorPr.repo ? ` in ${priorPr.repo}` : ""}, still in flight`,
				};
			}
			// F-4: the archived finished ship is stripped like every other GitHub-verified
			// stamp: the locked rechecks only prove the ref fields against the caller's
			// pre-GitHub snapshot, so verbatim rounds/attempts/mergedAt from that snapshot
			// would be laundered into verified history (stepFind checks refs alone).
			const priorHistory = Array.isArray(prior.history)
				? prior.history.map((entry) => cleanPriorEntry(entry))
				: [];
			let history = priorHistory;
			let displaced: PrRef | undefined;
			if (priorPr) {
				// F-4: archive via cleanPriorEntry (like carried history) so a genuinely
				// merged PR keeps mergedAt + its passed merge attempt for stepFind.
				const finished = cleanPriorEntry(prior as unknown as ShipHistoryEntry) as ShipState;
				history = [...priorHistory, finished].slice(-MAX_SHIP_HISTORY);
				if (!isFinished(prior)) displaced = priorPr;
			}
			const ship: ShipState = {
				phase: "pr-open",
				rounds: [],
				pr,
				...(history.length > 0 ? { history } : {}),
				updatedAt: now,
			};
			return writeRecordConfined(statePath, { ...record, ship }, opts.confine, bound)
				? {
						outcome: "bound",
						ship,
						...(priorPr ? { archivedPr: priorPr } : {}),
						...(displaced ? { displaced } : {}),
					}
				: { outcome: "unavailable" };
		},
		{ log: logUnlockedWrite, ...lock },
	);
	return result ?? { outcome: "unavailable" };
}

type MarkShipMergedOutcome = "merged" | "already-merged" | "unbound" | "mismatch" | "unavailable";

export interface MarkShipMergedResult {
	outcome: MarkShipMergedOutcome;
	/** The recorded merge time, for the `merged` and `already-merged` outcomes. */
	mergedAt?: number;
	/** The ship now recorded, for the `merged` outcome. */
	ship?: ShipState;
}

/**
 * Records the bound PR's merge, in the same locked cycle that checks the preconditions: no bound PR is
 * `unbound`, and a `merged` phase whose recorded merge attempt (if any) names the current head makes the
 * call idempotent (`already-merged`, no write) even when `mergedAt` is missing/non-numeric from a partial
 * write. A recorded merge for a different head does not short-circuit. The merge is
 * appended to the attempts log against the PR's head SHA. The merge commit itself rides in the attempt detail,
 * it is not a head SHA, and the block and wait state that only an open PR can hold is cleared. Never throws.
 */
export function markShipMerged(
	statePath: string,
	opts: {
		mergedAt?: number;
		mergeSha?: string;
		/** GitHub's authoritative head SHA for the verified PR (F-9); stamped on the merge attempt instead of a legacy branch-style pr.head. */
		githubHeadSha?: string;
		expectedPr?: PrRef;
		/** Origin repos verified from the caller's snapshot; the locked record must still prove exactly these. */
		expectedOrigins?: string[];
		/** Revalidated under the lock before any read/write (parent-swap TOCTOU confinement). */
		confine?: (statePath: string) => boolean;
		/** Dev/ino of the file the caller verified on GitHub before the lock (F-6). */
		expectedDev?: number;
		expectedIno?: number;
		/** SHA-256 of the record bytes the caller verified pre-GitHub (F-8). */
		expectedHash?: string;
	} = {},
	now: number = Date.now(),
	lock: LockOptions = HOOK_LOCK,
): MarkShipMergedResult {
	const result = withFileLock(
		statePath,
		(): MarkShipMergedResult => {
			if (opts.confine && !opts.confine(statePath)) return { outcome: "unavailable" };
			// F-1 (V3-2): the confined (gated) path never skips the origin check -
			// a caller that cannot name the seal-verified origins it verified
			// against is refused, not trusted by convention.
			if (opts.confine && opts.expectedOrigins === undefined) return { outcome: "mismatch" };
			if (
				opts.mergedAt !== undefined &&
				(!Number.isSafeInteger(opts.mergedAt) || opts.mergedAt <= 0)
			)
				return { outcome: "mismatch" };
			if (opts.mergeSha !== undefined && !isValidHead(opts.mergeSha))
				return { outcome: "mismatch" };
			if (opts.githubHeadSha !== undefined && !isValidHead(opts.githubHeadSha))
				return { outcome: "mismatch" };
			const bound = readRecordBound(statePath);
			const record = bound?.record;
			if (!record) return { outcome: "unavailable" };
			if (
				(opts.expectedDev !== undefined && bound.dev !== opts.expectedDev) ||
				(opts.expectedIno !== undefined && bound.ino !== opts.expectedIno) ||
				(opts.expectedHash !== undefined && bound.hash !== opts.expectedHash)
			)
				return { outcome: "mismatch" };
			const prior = priorShip(record);
			const pr = prior.pr;
			if (!pr) return { outcome: "unbound" };
			// F-8: legacy non-hex (branch-style) heads are accepted for migration,
			// mirroring the CLI's validatedPrRef: GitHub verification already ran
			// on the caller's snapshot, so rejecting them here would surface as
			// state-file-missing instead of marking the verified PR merged.
			const isLegacyPrRef = (v: unknown): boolean => {
				if (!v || typeof v !== "object" || Array.isArray(v)) return false;
				const p = v as Record<string, unknown>;
				return (
					typeof p.number === "number" &&
					Number.isInteger(p.number) &&
					p.number > 0 &&
					typeof p.url === "string" &&
					p.url !== "" &&
					typeof p.head === "string" &&
					p.head !== "" &&
					!/\s/.test(p.head) &&
					typeof p.base === "string" &&
					p.base !== ""
				);
			};
			// F-9: legacy non-hex (branch-style) refs stamp/repeat a merge
			// idempotently too (GitHub verification ran in the CLI); strict
			// refs unchanged. isLegacyPrRef above is that shape check.
			const prOk = isValidPrRef(pr) || isLegacyPrRef(pr);
			const expOk =
				opts.expectedPr === undefined ||
				isValidPrRef(opts.expectedPr) ||
				isLegacyPrRef(opts.expectedPr);
			if (!prOk || !expOk)
				return { outcome: opts.expectedPr ? "mismatch" : "unbound" };
			// The caller verified a snapshot on GitHub before this locked write; only stamp the
			// merge when the bound PR is still that verified one (number/repo/head/author/base/
			// url) and the locked record still proves exactly the origin repos verified then.
			if (
				opts.expectedOrigins !== undefined &&
				!sameOrigins(originRepos(record), opts.expectedOrigins)
			)
				return { outcome: "mismatch" };
			if (opts.expectedPr && !samePrSnapshot(pr, opts.expectedPr)) return { outcome: "mismatch" };
			if (prior.phase === "merged") {
				const recorded = [...(Array.isArray(prior.attempts) ? prior.attempts : [])]
					.reverse()
					.find(
						(a) =>
							a?.step === "merge" &&
							a?.outcome === "passed" &&
							typeof a.headSha === "string" &&
							a.headSha !== "",
					);
				// Phase alone is never authoritative: a merged phase with no recorded passed
				// merge (a partial/corrupt write) falls through and stamps a fresh passed
				// attempt for the bound head, so recovery re-derives the evidence instead of
				// trusting the phase. A recorded merge matches on exact equality or the
				// legacy short/full prefix form (GitHub re-verifies in the CLI path).
				// F-9: a legacy non-hex recorded head matches its own exact
				// stamp (headsCompatible requires hex on both sides).
				// F-13: a recorded GitHub hex head also corroborates a legacy
				// branch-style pr.head (the CLI already verified that head on
				// GitHub), instead of falling through and re-stamping the
				// branch name over the GitHub head provenance.
				if (
					recorded &&
					(headsCompatible(recorded.headSha, pr.head) ||
						sameHead(recorded.headSha, pr.head) ||
						(isValidHead(recorded.headSha) && !isValidHead(pr.head)))
				) {
					const priorMergedAt =
						typeof prior.mergedAt === "number" && Number.isFinite(prior.mergedAt)
							? prior.mergedAt
							: undefined;
					// A GitHub-verified corrective call repairs a forged/absent
					// mergedAt/merge detail in place instead of returning it as
					// authoritative (and later archiving it into history).
					// F-5: only a hex-SHA token counts as a recorded merge SHA; a non-SHA
					// token (e.g. `merge garbage`) is no recorded SHA, so a state-layer
					// caller supplying a mergeSha repairs instead of comparing to garbage.
					const recordedToken =
						typeof recorded.detail === "string"
							? recorded.detail.match(/^merge\s+(\S+)/)?.[1]
							: undefined;
					// F-6: an undefined opts value means gh dropped the field, not
					// a mismatch: only a present value that differs needs repair,
					// and a repair never erases priorMergedAt/recordedSha.
					// F-6: a present GitHub SHA contradicts the recorded token
					// unless prefix-compatible (headsCompatible, as find
					// checks); a non-SHA/short token alone never triggers
					// repair when gh omits the SHA — repair then has no
					// authoritative value to install and would only erase
					// prior mergedAt/SHA provenance on a repeat call.
					const shaMismatch =
						opts.mergeSha !== undefined &&
						!(recordedToken !== undefined && headsCompatible(recordedToken, opts.mergeSha));
					const needsRepair =
						(opts.mergedAt !== undefined && opts.mergedAt !== priorMergedAt) || shaMismatch;
					if (!needsRepair) {
						// Already merged, no write - even when mergedAt is missing/non-numeric
						// from a partial write (then mergedAt stays undefined).
						return { outcome: "already-merged", mergedAt: priorMergedAt };
					}
					// F-5/F-6: persist the GitHub-named value when present; when gh
					// omitted it (opts undefined), keep the prior recorded mergedAt
					// instead of erasing genuine provenance with a tokenless stamp.
					const mergedAt = opts.mergedAt ?? priorMergedAt;
					// F-7: a corrective stamp records only the fresh single merge attempt,
					// exactly like the non-corrective path: preserving prior attempts would
					// carry attacker-invented passed review/merge attempts (and, via
					// priorForHead, history) under the GitHub-verified merged stamp.
					// F-5/F-6: persist the GitHub-named SHA when present; when gh
					// omitted it, keep the prior recorded SHA rather than erasing it.
					// F-6: install GitHub's SHA when present; when gh omitted
					// it, preserve the recorded attempt's detail verbatim
					// (valid, short-prefixed, or legacy token alike) instead
					// of dropping to a tokenless stamp.
					const effectiveDetail = opts.mergeSha ? `merge ${opts.mergeSha}` : recorded.detail;
					const attempts: ShipAttempt[] = [
						{
							at: now,
							step: "merge",
							// F-13: preserve the recorded GitHub hex head over a
							// legacy branch-style pr.head (see detection above).
							headSha:
								isValidHead(pr.head) || !isValidHead(recorded.headSha)
									? pr.head
									: recorded.headSha,
							outcome: "passed",
							...(typeof effectiveDetail === "string" && effectiveDetail !== ""
								? {
										detail: effectiveDetail.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL),
									}
								: {}),
						},
					];
					const ship: ShipState = {
						phase: "not-done",
						rounds: [],
						...priorForHead(prior, pr.head),
						...(mergedAt !== undefined ? { mergedAt } : {}),
						attempts,
						updatedAt: now,
					};
					ship.phase = "merged";
					if (mergedAt === undefined) delete ship.mergedAt;
					delete ship.blockedReason;
					return writeRecordConfined(statePath, { ...record, ship }, opts.confine, bound)
						? { outcome: "already-merged", mergedAt, ship }
						: { outcome: "unavailable" };
				}
				// Recorded merge was for a different head: fall through and record this head.
			}
			// F-8: never fabricate a merge time: caller/GitHub-supplied only, so a GitHub-omitted mergedAt stays absent instead of a local-now stamp that cleanPriorEntry would preserve into history where find could reject it against GitHub's real mergedAt.
			const mergedAt = opts.mergedAt;
			const mergeAttempt: ShipAttempt = {
				at: now,
				step: "merge",
				// F-9: a legacy branch-style pr.head names no GitHub head and
				// can never corroborate in find; stamp GitHub's head when the
				// caller verified it, falling back to pr.head only otherwise.
				headSha: isValidHead(opts.githubHeadSha) ? opts.githubHeadSha : pr.head,
				outcome: "passed",
				...(opts.mergeSha
					? { detail: `merge ${opts.mergeSha}`.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL) }
					: {}),
			};
			// F-5: only the GitHub-verified merge attempt is recorded; prior attempts are unauthenticated and must not carry under the verified merged stamp.
			const attempts = [mergeAttempt];
			const ship: ShipState = {
				phase: "not-done",
				rounds: [],
				...priorForHead(prior, pr.head),
				...(mergedAt !== undefined ? { mergedAt } : {}),
				attempts,
				updatedAt: now,
			};
			ship.phase = "merged";
			if (mergedAt === undefined) delete ship.mergedAt;
			delete ship.blockedReason;
			delete ship.pending;
			delete ship.waiting;
			return writeRecordConfined(statePath, { ...record, ship }, opts.confine, bound)
				? { outcome: "merged", mergedAt, ship }
				: { outcome: "unavailable" };
		},
		{ log: logUnlockedWrite, ...lock },
	);
	return result ?? { outcome: "unavailable" };
}
