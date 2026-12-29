// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The append-only log of one continuum run (ADR-0029): one file per run, one line per entry, one writer at a time.
 *
 * A line is `<checksum> <entry JSON>`. Each checksum covers the line before it and the run id, so an edited, dropped,
 * reordered or foreign line is found on the next read. `append` returns only after the line is fsynced, which makes
 * the file the truth: whatever a caller does after an append can rely on finding that entry again.
 *
 * Damage is never replayed. A last line without its newline is a write that was cut off before `append` returned, so
 * nothing was built on it: its bytes move to `<log>.torn-...` and the log goes on. Any other bad line may have been
 * relied on, so the whole file moves to `<log>.corrupt-...` and the run refuses to open until an operator restores
 * the log or removes the copy. An entry written by a newer version is left in place and refused.
 */
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readFileSync,
	statSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { holdFileLock, LockTimeoutError } from "../claude/atomic.ts";
import { asideName, corruptCopies, fsyncDirectory, setAsideCorrupt } from "../durable-file.ts";
import { isRecord, parseJson } from "../shared.ts";

const LOG_VERSION = 1;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const NEWLINE = 0x0a;
/** Longest hex name used as is; with the suffixes it stays under the 255-byte file name limit. */
const MAX_HEX_NAME = 160;

export type Json =
	string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

export interface LogEntry<E> {
	v: typeof LOG_VERSION;
	/** Position in the log, from 1, without gaps. */
	seq: number;
	/** Names what happened, not when it was written: a second append of the same id changes nothing. */
	id: string;
	/** ISO 8601. */
	at: string;
	event: E;
}

/** Another live writer holds the run. */
export class RunBusyError extends Error {
	constructor(runId: string) {
		super(`run ${runId} has another live writer`);
		this.name = "RunBusyError";
	}
}

/** The log cannot be trusted or extended. `setAside` names the copy that was moved away, when there is one. */
export class RunLogError extends Error {
	readonly setAside: string | undefined;
	constructor(runId: string, why: string, setAside?: string) {
		super(`run ${runId}: ${why}${setAside === undefined ? "" : ` (kept as ${setAside})`}`);
		this.name = "RunLogError";
		this.setAside = setAside;
	}
}

export interface RunLogOptions {
	/** How long to wait for another writer before {@link RunBusyError} (default 0). */
	waitMs?: number;
	now?: () => string;
}

export interface RunLog<E> {
	readonly entries: readonly LogEntry<E>[];
	/** Where the bytes of a cut-off last line went, when opening found one. */
	readonly torn: string | undefined;
	/** Writes the entry and returns it once it is durable. An id that is already present returns the stored entry. */
	append(id: string, event: E): LogEntry<E>;
	/** The stored entry with this id. */
	get(id: string): LogEntry<E> | undefined;
	/** Gives the run up to the next writer. Appending afterwards throws. */
	close(): void;
}

/** The log file of a run. Hex keeps the name safe and inside `dir`; a long id is hashed to fit a file name. */
export function runLogPath(dir: string, runId: string): string {
	const hex = Buffer.from(runId, "utf8").toString("hex");
	return join(dir, `${hex.length <= MAX_HEX_NAME ? hex : `sha256-${sha256(runId)}`}.log`);
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function chain(previous: string, json: string): string {
	return sha256(`${previous}\n${json}`);
}

function writeDurably(fd: number, bytes: Uint8Array): void {
	let written = 0;
	while (written < bytes.length) written += writeSync(fd, bytes, written);
	fsyncSync(fd);
}

interface ParsedLog<E> {
	entries: LogEntry<E>[];
	/** Checksum of the last good line. */
	head: string;
	/** Bytes up to and including the last newline. */
	size: number;
	torn: Buffer | undefined;
	fault?: { why: string; corrupt: boolean };
}

function parseLog<E>(runId: string, bytes: Buffer): ParsedLog<E> {
	const size = bytes.lastIndexOf(NEWLINE) + 1;
	const parsed: ParsedLog<E> = {
		entries: [],
		head: sha256(runId),
		size,
		torn: size < bytes.length ? bytes.subarray(size) : undefined,
	};
	const ids = new Set<string>();
	for (const line of bytes.toString("utf8", 0, size).split("\n").slice(0, -1)) {
		const seq = parsed.entries.length + 1;
		const json = line.slice(65);
		const sum = chain(parsed.head, json);
		if (line.slice(0, 65) !== `${sum} `) {
			parsed.fault = { why: `entry ${seq} does not match its checksum`, corrupt: true };
			return parsed;
		}
		const entry = parseJson(json);
		// The checksum holds, so these bytes are what a writer meant: an unknown version is newer, not damaged.
		if (isRecord(entry) && entry.v !== LOG_VERSION) {
			parsed.fault = {
				why: `entry ${seq} has version ${entry.v}, newer than this`,
				corrupt: false,
			};
			return parsed;
		}
		if (
			!isRecord(entry) ||
			entry.seq !== seq ||
			typeof entry.id !== "string" ||
			ids.has(entry.id) ||
			typeof entry.at !== "string"
		) {
			parsed.fault = { why: `entry ${seq} is not a log entry`, corrupt: true };
			return parsed;
		}
		ids.add(entry.id);
		parsed.entries.push(entry as unknown as LogEntry<E>);
		parsed.head = sum;
	}
	return parsed;
}

function refuseEarlierCopy(runId: string, path: string): void {
	const copy = existsSync(path) ? undefined : corruptCopies(path).at(-1);
	if (copy !== undefined) throw new RunLogError(runId, "the log was set aside as corrupt", copy);
}

/** The entries of a run without taking its lock or changing its files; none when the run never started. */
export function readRunLog<E>(dir: string, runId: string): readonly LogEntry<E>[] {
	const path = runLogPath(dir, runId);
	refuseEarlierCopy(runId, path);
	if (!existsSync(path)) return [];
	const parsed = parseLog<E>(runId, readFileSync(path));
	if (parsed.fault) throw new RunLogError(runId, parsed.fault.why);
	return parsed.entries;
}

/** Opens a run for writing, creating it when it is new. The caller holds the run until `close`. */
export function openRunLog<E>(dir: string, runId: string, options: RunLogOptions = {}): RunLog<E> {
	mkdirSync(dir, { recursive: true, mode: DIR_MODE });
	const path = runLogPath(dir, runId);
	let unlock: () => void;
	try {
		unlock = holdFileLock(path, { timeoutMs: options.waitMs ?? 0 });
	} catch (error) {
		if (error instanceof LockTimeoutError) throw new RunBusyError(runId);
		throw error;
	}
	let fd: number | undefined;
	try {
		refuseEarlierCopy(runId, path);
		fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_APPEND, FILE_MODE);
		const parsed = parseLog<E>(runId, readFileSync(path));
		if (parsed.fault) {
			const setAside = parsed.fault.corrupt ? setAsideCorrupt(path) : undefined;
			if (setAside !== undefined) fsyncDirectory(dir);
			throw new RunLogError(runId, parsed.fault.why, setAside);
		}
		const torn = parsed.torn === undefined ? undefined : asideName(path, "torn");
		if (torn !== undefined && parsed.torn !== undefined) {
			const copy = openSync(torn, "wx", FILE_MODE);
			try {
				writeDurably(copy, parsed.torn);
			} finally {
				closeSync(copy);
			}
			ftruncateSync(fd, parsed.size);
			fsyncSync(fd);
		}
		fsyncDirectory(dir);
		return writer(runId, path, fd, parsed, torn, unlock, options.now);
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		unlock();
		throw error;
	}
}

function writer<E>(
	runId: string,
	path: string,
	fd: number,
	parsed: ParsedLog<E>,
	torn: string | undefined,
	unlock: () => void,
	now: () => string = () => new Date().toISOString(),
): RunLog<E> {
	const { entries } = parsed;
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	let { head, size } = parsed;
	/** Why nothing more may be written: closed, or a write whose outcome is unknown. */
	let ended: string | undefined;

	/** The lock already keeps other writers out. This also catches a lock that was reclaimed or deleted. */
	const assertSoleWriter = (): void => {
		const own = fstatSync(fd);
		const named = statSync(path, { throwIfNoEntry: false });
		if (own.size === size && named?.ino === own.ino && named.dev === own.dev) return;
		throw new Error("the log changed under its writer");
	};

	return {
		entries,
		torn,
		get: (id) => byId.get(id),
		append(id, event) {
			const stored = byId.get(id);
			if (stored) return stored;
			if (ended !== undefined) throw new RunLogError(runId, ended);
			const entry: LogEntry<E> = { v: LOG_VERSION, seq: entries.length + 1, id, at: now(), event };
			const json = JSON.stringify(entry);
			const sum = chain(head, json);
			const line = Buffer.from(`${sum} ${json}\n`, "utf8");
			try {
				assertSoleWriter();
				writeDurably(fd, line);
			} catch (error) {
				// After a failed write or fsync the tail is unknown, so only a fresh open may write again.
				ended = `an append failed: ${error instanceof Error ? error.message : String(error)}`;
				throw new RunLogError(runId, ended);
			}
			// Callers see what the file holds, not the object they passed in.
			const durable = JSON.parse(json) as LogEntry<E>;
			entries.push(durable);
			byId.set(id, durable);
			head = sum;
			size += line.length;
			return durable;
		},
		close() {
			if (ended === "the log is closed") return;
			ended = "the log is closed";
			closeSync(fd);
			unlock();
		},
	};
}
