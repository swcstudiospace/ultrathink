// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Helpers shared by root and services code. Imports only `node:*` modules so
 * that every tree can import it without an import cycle.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";

/** A non-null, non-array object: the shape every JSON-object check means. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value as a record, or `undefined` when it is not one. */
export function asObj(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

/** The value when it is a string, else `undefined`. */
export function asStr(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** The value when it is an array, else `[]`. */
export function asArr(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/** Parsed JSON of `text`, or `undefined` when it is not valid JSON. */
export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

export function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

export function isScalar(value: unknown): value is string | number | boolean {
	return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/** Parsed JSON from `path`, or `undefined` when the file is missing or is not valid JSON. */
export function readJson(path: string): unknown {
	try {
		if (!existsSync(path)) return undefined;
		return JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

export function isAbortError(error: unknown): boolean {
	if (error instanceof Error) return error.name === "AbortError";
	if (!error || typeof error !== "object" || !("name" in error)) return false;
	return error.name === "AbortError";
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** `count` and `noun`, the noun in its plural form unless the count is exactly one. */
export function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** `text` with each run of whitespace collapsed to one space and the ends trimmed. */
export function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** The message of an `Error`, or the string form of any other thrown value. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A file's identity on disk (size, mtime, inode), or `undefined` when it cannot be stat'ed. */
export function diskFingerprint(
	path: string,
): { readonly size: number; readonly mtimeMs: number; readonly ino: number } | undefined {
	try {
		const stat = statSync(path);
		return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
	} catch {
		return undefined;
	}
}

/** The clock a teach context injects, else the wall clock. */
export function nowOf(ctx: { readonly now?: () => number }): number {
	return (ctx.now ?? Date.now)();
}

/** Distinct items in first-seen order. `keep` drops items before the dedupe; `max` caps how many are returned. */
export function unique<T>(
	items: Iterable<T>,
	options: { readonly keep?: (item: T) => boolean; readonly max?: number } = {},
): T[] {
	const kept = options.keep ? [...items].filter(options.keep) : items;
	return [...new Set(kept)].slice(0, options.max);
}

/** SHA-256 hex digest of text: the identity a reviewed draft is checked against. */
export function fingerprintOf(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Minimal timer port: the platform `setTimeout`/`clearTimeout` by default, or a test double. The handle is opaque. */
export type TimerPort = {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
};

/** A platform timer handle. `unref` exists on Node and Bun timers; injected handles may omit it. */
type TimerHandle = { unref?: () => unknown };

/** Timer seam: one-shot and repeating timers. `clear*` takes any handle the seam returned. */
export type TimerSeam = {
	setTimeout(fn: () => void, ms: number): TimerHandle;
	clearTimeout(handle: unknown): void;
	setInterval(fn: () => void, ms: number): TimerHandle;
	clearInterval(handle: unknown): void;
};

/** The platform timers. Repeating timers are unref'd, so they never keep the process alive. */
/** The message of the error a cancelled planning call rejects with. */
export const PLANNING_CANCELLED_MESSAGE = "Ultrathink planning was cancelled";

/**
 * Where a planning abort came from (ULTRATHINK-69). Only `user-cancel` is the user's own intent: it alone may
 * classify as a deliberate skip. Every other source is a planning failure — the run is announced and relaunched or
 * resumed under the existing relaunch discipline, and its record is marked held/superseded with the resume entry
 * point named, never stored as the silent plan of record.
 */
export type AbortSource =
	"user-cancel" | "host-lifecycle" | "turn-lifecycle" | "deadline" | "nested-child" | "unknown";

/** The abort provenance a planning record carries when a run was cancelled (ULTRATHINK-69). */
export interface PlanningAbortRecord {
	source: AbortSource;
	/** The human-readable reason the abort happened, as recorded at the throw site. */
	reason: string;
	/** ISO timestamp of the abort. */
	at: string;
}

const ABORT_SOURCES: ReadonlySet<string> = new Set([
	"user-cancel",
	"host-lifecycle",
	"turn-lifecycle",
	"deadline",
	"nested-child",
	"unknown",
]);

export function isAbortSource(value: unknown): value is AbortSource {
	return typeof value === "string" && ABORT_SOURCES.has(value);
}

/** The abort source an error carries, when a throw site attached one; `unknown` when it attached none. */
export function abortSourceOf(error: unknown): AbortSource {
	if (typeof error === "object" && error !== null && "abortSource" in error) {
		const source = (error as { abortSource?: unknown }).abortSource;
		if (isAbortSource(source)) return source;
	}
	return "unknown";
}

/** The abort provenance record an error carries, when a throw site attached one. */
export function planningAbortOf(error: unknown): PlanningAbortRecord | undefined {
	if (typeof error === "object" && error !== null && "abortRecord" in error) {
		const record = (error as { abortRecord?: unknown }).abortRecord;
		if (
			typeof record === "object" &&
			record !== null &&
			isAbortSource((record as PlanningAbortRecord).source) &&
			typeof (record as PlanningAbortRecord).reason === "string" &&
			typeof (record as PlanningAbortRecord).at === "string"
		)
			return record as PlanningAbortRecord;
	}
	return undefined;
}

export const platformTimers: TimerSeam = {
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
	setInterval: (fn, ms) => {
		const timer = setInterval(fn, ms);
		timer.unref();
		return timer;
	},
	clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};
