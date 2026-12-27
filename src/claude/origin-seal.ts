// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The sessions anchor-key substrate and the F-1 origin seal, shared by the ship CLI
 * (src/ship/cli.ts), the session writers (src/claude/hook.ts, src/host/omp.ts) and
 * the ship state writers (src/ship/state.ts). One implementation serves all of
 * them: a second copy of the key substrate or of the origin canonicalisation
 * anywhere else is a defect (design v2.1, V2-1 / V3-5).
 *
 * Threat model (V3-1, stated not implied): the seal's boundary is the anchor
 * substrate's existing one — an attacker confined to writing the state/sessions
 * dirs who cannot read the state-parent dir (e.g. a Realm-confined writer). The
 * 0600 owner-only key file excludes OTHER uids; it does NOT exclude the agent:
 * the harness, both writers and the ship CLI share one euid, and an
 * unconstrained same-uid agent could read the key or import this module. The
 * seal attests "the host observed this behaviour" (the session's writers
 * recorded these origins at write time), not "the owner intended this origin".
 * What it kills is forgery, planting and transplant of origin proof in the
 * record at rest — the F-1 chain. Writer-time stamping is the boundary: a seal
 * stamped at gate time by the agent-invoked CLI would be self-attestation.
 *
 * Adding any field to the MAC input re-opens the writer audit (V3-4): every
 * writer of `plan.task.repo` / `workRepos` must re-stamp, and the audit test
 * (src/ship/origin-seal.test.ts) must be extended with it.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	fsyncSync,
	linkSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isValidRepo } from "../ship/state.ts";

/** The lexical sessions path for a state dir, computed identically everywhere (cli.ts's sessionsPin is the reference). */
export function sessionsLexical(stateDir: string): string {
	return resolve(join(stateDir, "sessions"));
}

/** HMAC key for the persistent anchor (F-5/F-4): stored owner-only OUTSIDE the writable state/sessions dirs (in the state dir's parent, named by a hash of the lexical path); a writer of the state dir alone can neither read nor replace a genuine key, so a self-consistent forged anchor+key pair placed in the state dir never validates. */
export function anchorKeyPath(lexical: string): string {
	const tag = createHash("sha256").update(lexical).digest("hex");
	return join(dirname(dirname(lexical)), `.sessions-anchor-${tag}.key`);
}

/** F-4: the first key this process validates is pinned by lexical path (dev/ino + content hash), kept across invocation boundaries like the one-shot reset: a key file replaced afterwards (planted key + forged anchor) no longer validates in this process. Only an operator-reset rotation (ensureAnchorKey with replaceCorrupt) re-pins trust. */
const trustedAnchorKeys = new Map<string, { dev: number; ino: number; hash: string }>();

/** null = absent, undefined = corrupt/unreadable/wrong-mode (fail closed). */
export function readAnchorKeyFileBound(
	lexical: string,
): { key: Buffer; dev: number; ino: number } | null | undefined {
	let fd: number | undefined;
	try {
		const keyPath = anchorKeyPath(lexical);
		if (constants.O_NOFOLLOW === undefined) {
			// F-10: without O_NOFOLLOW a plain open follows a planted symlink, so
			// bind the pathname BEFORE opening (non-symlink regular file, ENOENT
			// stays the absent/null case) and again after (below); a symlink at
			// either check, or an inode mismatch, fails closed as corrupt.
			try {
				const pre = lstatSync(keyPath);
				if (pre.isSymbolicLink() || !pre.isFile()) return undefined;
			} catch (error) {
				return (error as { code?: string })?.code === "ENOENT" ? null : undefined;
			}
		}
		fd = openSync(keyPath, (constants.O_RDONLY ?? 0) | (constants.O_NOFOLLOW ?? 0));
		const st = fstatSync(fd);
		if (constants.O_NOFOLLOW === undefined) {
			// F-8 fallback (e.g. Windows): bind the plain open to its lstat
			// inode instead of failing closed permanently.
			try {
				const lst = lstatSync(keyPath);
				if (lst.isSymbolicLink() || lst.dev !== st.dev || lst.ino !== st.ino) return undefined;
			} catch {
				return undefined;
			}
		}
		const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
		if (
			!st.isFile() ||
			st.nlink !== 1 ||
			(euid !== undefined && st.uid !== euid) ||
			(st.size !== 64 && st.size !== 65) ||
			(st.mode & 0o077) !== 0
		)
			return undefined;
		const buf = Buffer.alloc(st.size);
		let off = 0;
		while (off < st.size) {
			const n = readSync(fd, buf, off, st.size - off, off);
			if (n <= 0) return undefined;
			off += n;
		}
		const text = buf.toString("utf8", 0, off).trim();
		if (!/^[0-9a-f]{64}$/.test(text)) return undefined;
		const key = Buffer.from(text, "hex");
		return key.length === 32 ? { key, dev: st.dev, ino: st.ino } : undefined;
	} catch (error) {
		return (error as { code?: string })?.code === "ENOENT" ? null : undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Reads the anchor key through the F-4 trust pin: a key file whose dev/ino or content differs from the first key this process validated fails closed. */
export function readTrustedAnchorKey(lexical: string): Buffer | null | undefined {
	const bound = readAnchorKeyFileBound(lexical);
	if (bound === null || bound === undefined) return bound;
	const hash = createHash("sha256").update(bound.key).digest("hex");
	const trusted = trustedAnchorKeys.get(lexical);
	if (trusted && (trusted.dev !== bound.dev || trusted.ino !== bound.ino || trusted.hash !== hash))
		return undefined;
	if (!trusted) trustedAnchorKeys.set(lexical, { dev: bound.dev, ino: bound.ino, hash });
	return bound.key;
}

/** Loads the anchor key, creating it (0600, exclusive) when absent. On an operator reset (replaceCorrupt) any pre-existing key is ROTATED, never trusted (F-6): a well-formed key planted at the predictable path before first genuine anchoring is attacker-known, so trusting it would let the planter forge anchors later with only state-dir write access. A create race fails closed instead of trusting a racer's key. */
export function ensureAnchorKey(lexical: string, replaceCorrupt: boolean): Buffer | undefined {
	const existing = readTrustedAnchorKey(lexical);
	// F-9: rotation is live only on the operator-reset path
	// (replaceCorrupt): a pre-existing key — including a well-formed key
	// planted at the predictable path before first genuine anchoring —
	// is ROTATED below, never adopted as the trust root. Without
	// replaceCorrupt a present key is returned as-is and a corrupt one
	// fails closed, so no plain anchoring path can rotate the root.
	// (The bootstrap caller keeps replaceCorrupt=false: the reset proof
	// that gates it already required sealed records verifying under the
	// existing key or an empty/absent-key dir, and rotating there would
	// invalidate genuine seals in a merely re-anchored genuine dir.)
	if (existing && !replaceCorrupt) {
		// F-9/F-10: return exactly the key readTrustedAnchorKey validated
		// and pinned; a second bound read could adopt/re-pin a key file
		// replaced between the reads.
		return existing;
	}
	if (existing === undefined && !replaceCorrupt) return undefined;
	// F-10: never unlink the live key at its predictable hashed path before
	// creating the replacement (a state-parent writer could win the gap and
	// plant a known key that a later fresh process trusts). Write the fresh
	// key to a unique sibling temp, fsync it, then land it atomically: an
	// exclusive link for a first creation (a racer's key is never adopted by
	// this call), or a rename over the target for a rotation on reset (rename
	// replaces the pathname — including a symlink itself — without an
	// unlink gap and without following it).
	const target = anchorKeyPath(lexical);
	const rotating = replaceCorrupt && existing !== null;
	const key = randomBytes(32);
	const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	let fd: number | undefined;
	let landed = false;
	try {
		fd = openSync(
			tmp,
			(constants.O_WRONLY ?? 0) | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		const bytes = Buffer.from(`${key.toString("hex")}\n`, "utf8");
		let off = 0;
		while (off < bytes.length) {
			const n = writeSync(fd, bytes, off, bytes.length - off, off);
			if (n <= 0) return undefined;
			off += n;
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		if (rotating) {
			renameSync(tmp, target);
		} else {
			linkSync(tmp, target);
			unlinkSync(tmp);
		}
		landed = true;
		try {
			const dfd = openSync(dirname(target), constants.O_RDONLY ?? 0);
			try {
				fsyncSync(dfd);
			} catch {
				/* best effort */
			}
			closeSync(dfd);
		} catch {
			/* best effort */
		}
		// F-4/F-10: re-pin trust to the fresh key this process generated, by
		// the identity of the file actually landed at the target.
		let kfd: number | undefined;
		try {
			kfd = openSync(target, (constants.O_RDONLY ?? 0) | constants.O_NOFOLLOW);
			const kst = fstatSync(kfd);
			// F-17: pin/return only the key actually landed at the target: read
			// its bytes back through the fd and require they are the generated
			// key, instead of trusting the in-memory key after a rename/link race.
			const landedBuf = Buffer.alloc(kst.size);
			let loff = 0;
			while (loff < kst.size) {
				const n = readSync(kfd, landedBuf, loff, kst.size - loff, loff);
				if (n <= 0) return undefined;
				loff += n;
			}
			const landedText = landedBuf.toString("utf8", 0, loff).trim();
			if (!/^[0-9a-f]{64}$/.test(landedText)) return undefined;
			const landedKey = Buffer.from(landedText, "hex");
			if (landedKey.length !== 32 || !landedKey.equals(key)) return undefined;
			trustedAnchorKeys.set(lexical, {
				dev: kst.dev,
				ino: kst.ino,
				hash: createHash("sha256").update(landedKey).digest("hex"),
			});
			return landedKey;
		} finally {
			if (kfd !== undefined) closeSync(kfd);
		}
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
		if (!landed) {
			try {
				unlinkSync(tmp);
			} catch {
				/* temp already gone */
			}
		}
	}
}

/** Constant-time MAC comparison (the bindingProof generations' macEqual pattern): a type-corrupt stored value fails closed, never throws. */
function macEqual(a: unknown, b: string): boolean {
	if (typeof a !== "string") return false;
	const ba = Buffer.from(a, "utf8");
	const bb = Buffer.from(b, "utf8");
	return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** The record fields the origin seal reads: the session's edited repos and its plan's labelled repo. */
export interface OriginFields {
	workRepos?: unknown;
	/** F-7: clarifications are MAC-covered too, so editing planted answers in a sealed file breaks verification. */
	clarifications?: unknown;
	plan?: { task?: { repo?: unknown } } | null;
	/** F-6: the whole plan (not only its labelled repo), the result, and the decisions are MAC-covered too, so editing only their bodies in a sealed record breaks verification instead of surviving as host-recorded content. */
	result?: unknown;
	decisions?: unknown;
	/** F-4: the ship section is MAC-covered too, so editing ship.pr/history/rounds in a genuinely sealed file breaks verification instead of laundering forged provenance through public GitHub data. */
	ship?: unknown;
	/** F-4: repoMismatch is MAC-covered too, so editing its edited set (to a non-array, or to suppress the mismatch warning) in a sealed record breaks verification. */
	repoMismatch?: unknown;
}

/** Stable JSON with recursively sorted object keys (F-4): the canonical ship projection for the MAC, independent of key order. */
function canonicalShip(ship: unknown): unknown {
	// F-6: canonicalisation is exactly JSON.parse(JSON.stringify(x))
	// semantics (Date via toJSON, NaN/Infinity -> null, functions/undefined
	// dropped in objects and null in arrays, class instances by enumerable
	// own keys), then recursively sorted keys - so an in-memory stamp
	// verifies against its JSON re-read. Top-level undefined (a field
	// absent from the persisted record) keeps a distinct sentinel, and
	// values JSON cannot represent at all (bigint, cycles) get a sentinel
	// no persisted record can produce, so the stamp honestly fails to
	// verify instead of collapsing onto its round-trip.
	// F-7: every present value is wrapped in a tagged envelope, so the absent /
	// non-JSON sentinels below are distinct from ANY persisted JSON value: a
	// stored object of exactly {$undefined:true} (or {$nonJson:true}) round-trips
	// to ["$present",{$undefined:true}], never to the absent sentinel, so adding
	// that junk object to a sealed record with an absent field breaks the seal.
	if (ship === undefined) return ["$absent"];
	let roundTripped: unknown;
	try {
		const text = JSON.stringify(ship);
		if (text === undefined) return ["$nonJson"];
		roundTripped = JSON.parse(text);
	} catch {
		return ["$nonJson"];
	}
	const sort = (v: unknown): unknown => {
		if (v === null || typeof v !== "object") return v;
		if (Array.isArray(v)) return v.map(sort);
		const out: Record<string, unknown> = Object.create(null);
		for (const key of Object.keys(v as Record<string, unknown>).sort())
			Object.defineProperty(out, key, {
				value: sort((v as Record<string, unknown>)[key]),
				enumerable: true,
				writable: true,
				configurable: true,
			});
		return out;
	};
	return ["$present", sort(roundTripped)];
}

/**
 * The effective origins a record proves: valid `workRepos` entries in order, then the
 * plan's labelled repo when valid. This is the ONE implementation both origin
 * readers (the ship CLI's sessionOriginRepos and state.ts's originRepos) share, so
 * they cannot drift (V3-2).
 */
export function effectiveOrigins(record: OriginFields | undefined): string[] {
	const repos: string[] = [];
	if (Array.isArray(record?.workRepos))
		for (const repo of record.workRepos)
			if (typeof repo === "string" && isValidRepo(repo)) repos.push(repo);
	const labelled = record?.plan?.task?.repo;
	if (typeof labelled === "string" && isValidRepo(labelled)) repos.push(labelled);
	return repos;
}

/**
 * The canonical MAC input form of an origin set (V2-4 / V3-5): valid entries only,
 * lowercased, sorted, deduped — a pure function of the effective origins, so the
 * dedupe choice cannot create a stamp/verify divergence. An invalid labelled repo
 * counts as absent because effectiveOrigins already filters it.
 */
export function canonicalOrigins(origins: string[]): string[] {
	return [...new Set(origins.filter((r) => isValidRepo(r)).map((r) => r.toLowerCase()))].sort();
}

/** Canonical seal input: one JSON array, so no two origin sets can concatenate to the same text. F-4: the canonical ship projection is a MAC input too, so editing only ship.pr/history/rounds in a sealed file breaks the seal. F-7: clarifications are MAC-covered too, so editing planted answers in a sealed file breaks the seal. */
function originSealInput(
	stem: string,
	origins: string[],
	ship?: unknown,
	clarifications?: unknown,
	plan?: unknown,
	result?: unknown,
	decisions?: unknown,
	repoMismatch?: unknown,
): string {
	return JSON.stringify([
		stem,
		canonicalOrigins(origins),
		canonicalShip(ship),
		canonicalShip(clarifications),
		canonicalShip(plan),
		canonicalShip(result),
		canonicalShip(decisions),
		canonicalShip(repoMismatch),
	]);
}

/** The seal over a record's effective origins and ship section under an explicit key (the test seeder's path; production goes through stampOriginSeal/verifyOriginSeal). */
export function computeOriginSeal(
	key: Buffer,
	stem: string,
	record: OriginFields | undefined,
): string {
	// F-23: MAC only the origin fields originSealInput names; MAC-ing the
	// whole record would let any benign timestamp-only writer (recall,
	// updatedAt, ...) silently invalidate the seal and unbind the session.
	return createHmac("sha256", key)
		.update(
			originSealInput(
				stem,
				effectiveOrigins(record),
				record?.ship,
				record?.clarifications,
				record?.plan,
				record?.result,
				record?.decisions,
				record?.repoMismatch,
			),
		)
		.digest("hex");
}

/** The stem a seal binds: the basename of the file actually written/read, minus `.json` — never record.sessionId, never lowercased (legacy filenames keep case; V2-7 / V3-5). */
export function stemOfPath(path: string): string {
	const base = basename(path);
	return base.endsWith(".json") ? base.slice(0, -".json".length) : base;
}

/**
 * The seal for a record about to be written, or undefined when no genuine seal can
 * be stamped: writers NEVER create or rotate the anchor key (V2-2), so an
 * absent/corrupt/unreadable key stamps nothing and the record is written unsealed
 * (attribution stays best-effort; verification then fails closed).
 */
export function sealForRecord(
	record: OriginFields,
	stem: string,
	stateDir: string,
): string | undefined {
	const key = readTrustedAnchorKey(sessionsLexical(stateDir));
	if (key === null || key === undefined) return undefined;
	return computeOriginSeal(key, stem, record);
}

/**
 * A record ready to write, with its origin seal stamped — or, when no genuine
 * seal can be stamped (key absent/corrupt: writers never create or rotate it,
 * V2-2), with any stale seal removed so the record is honestly unsealed.
 */
/** The anchor key for a state dir, read once. Callers doing a check-then-stamp sequence capture this single read and pass it to the `*WithKey` helpers below, so a key created/rotated by another process between the recheck and the stamp cannot change which key seals (or whether a seal lands): the sequence is bound to one key read, atomically in effect. */
export function anchorKeyForStateDir(stateDir: string): Buffer | null | undefined {
	return readTrustedAnchorKey(sessionsLexical(stateDir));
}

/** `sealForRecord` under an explicitly captured key (see {@link anchorKeyForStateDir}). */
export function sealForRecordWithKey(
	key: Buffer | null | undefined,
	record: OriginFields,
	stem: string,
): string | undefined {
	if (key === null || key === undefined) return undefined;
	return computeOriginSeal(key, stem, record);
}

/** `verifyOriginSeal` under an explicitly captured key (see {@link anchorKeyForStateDir}). */
export function verifyOriginSealWithKey(
	key: Buffer | null | undefined,
	record: (OriginFields & { originSeal?: unknown }) | undefined,
	stem: string,
): boolean {
	if (!record || key === null || key === undefined) return false;
	return macEqual(record.originSeal, computeOriginSeal(key, stem, record));
}

export function withOriginSeal<T extends OriginFields & { originSeal?: string }>(
	record: T,
	stem: string,
	stateDir: string,
): T {
	const seal = sealForRecord(record, stem, stateDir);
	if (seal === undefined) {
		if (record.originSeal === undefined) return record;
		const next = { ...record };
		delete next.originSeal;
		return next;
	}
	return { ...record, originSeal: seal };
}

/**
 * For a writer that changes sealed fields of `prior` itself (tracking rows injected into the spec): `next`
 * re-stamped when `prior` verifies, else `next` unchanged, so unverified content never gains a seal.
 * The seal covers all of `next`: build it as a new object from `prior`, under the lock `prior` was read
 * in, and never by mutating `prior`.
 */
export function resealVerified<T extends OriginFields & { originSeal?: string }>(
	prior: T,
	next: T,
	stem: string,
	stateDir: string,
): T {
	const key = anchorKeyForStateDir(stateDir);
	if (!verifyOriginSealWithKey(key, prior, stem)) return next;
	return { ...next, originSeal: sealForRecordWithKey(key, next, stem) };
}

/**
 * Verify a record's origin seal against its current fields. Fail closed on every
 * doubt: absent or type-corrupt seal, absent/corrupt key, MAC mismatch (an edited
 * workRepos/labelled repo, or a seal transplanted from another session's record —
 * the stem is a MAC input, so a copied seal never verifies under a new filename).
 */
export function verifyOriginSeal(
	record: (OriginFields & { originSeal?: unknown }) | undefined,
	stem: string,
	stateDir: string,
): boolean {
	if (!record) return false;
	const key = readTrustedAnchorKey(sessionsLexical(stateDir));
	if (key === null || key === undefined) return false;
	return macEqual(record.originSeal, computeOriginSeal(key, stem, record));
}
