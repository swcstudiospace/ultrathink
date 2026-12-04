// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Deny-by-default gate for protected paths (phase 146, D-04).
 *
 * Protected paths (repo-relative): `.planning/STATE.md`,
 * `.planning/ROADMAP.md`, `.planning/phases/**`, `scripts/*gate*`,
 * `.git/**`. A write to a protected path from any layer other than the
 * allowlisted single sources, `snapshot-bus`, `generate-state`, and
 * `closeout`, is refused with a typed `PROTECTED_PATH` error and logged
 * as `{ path, writer, at }`. Every other path stays writable by anyone.
 *
 * The gate wraps both direct file writes (`writeProtectedFile`) and the
 * snapshot bus (which consults the gate before queueing and again when it
 * materializes a snapshot): defense in depth, in that order.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The single allowlisted sources: the only writers a protected path accepts. */
export const ALLOWED_PROTECTED_PATH_WRITERS: readonly string[] = [
	"snapshot-bus",
	"generate-state",
	"closeout",
];

/** One refused protected-path write, logged with the caller. */
export interface ProtectedPathRefusal {
	readonly path: string;
	readonly writer: string;
	readonly at: string;
}

/**
 * Typed refusal of a protected-path write. The file is not touched.
 */
export class ProtectedPathError extends Error {
	readonly code = "PROTECTED_PATH";
	readonly path: string;
	readonly writer: string;

	constructor(path: string, writer: string) {
		super(`write to protected path ${path} refused for writer ${writer}`);
		this.name = "ProtectedPathError";
		this.path = path;
		this.writer = writer;
	}
}

/** Lexical posix normalization: resolves `.`/`..` segments without touching disk. */
function normalizePosix(path: string): string {
	const parts: string[] = [];
	for (const segment of path.replaceAll("\\", "/").split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			parts.pop();
			continue;
		}
		parts.push(segment);
	}
	return parts.join("/");
}

/** Whether `path` is a protected path (matched on its normalized form). */
function isProtectedPath(path: string): boolean {
	const normalized = normalizePosix(path);
	if (
		normalized === ".planning/STATE.md" ||
		normalized === ".planning/ROADMAP.md" ||
		normalized.startsWith(".planning/phases/") ||
		normalized === ".git" ||
		normalized.startsWith(".git/")
	) {
		return true;
	}
	// Absolute or nested paths: match the repo-relative form at any depth.
	const segments = normalized.split("/");
	const planningIndex = segments.lastIndexOf(".planning");
	if (planningIndex >= 0) {
		const tail = segments.slice(planningIndex).join("/");
		if (
			tail === ".planning/STATE.md" ||
			tail === ".planning/ROADMAP.md" ||
			tail.startsWith(".planning/phases/")
		) {
			return true;
		}
	}
	const gitIndex = segments.indexOf(".git");
	if (gitIndex >= 0) return true;
	const scriptsIndex = segments.lastIndexOf("scripts");
	return scriptsIndex >= 0 && /(^|[^a-z])gate/.test(segments[scriptsIndex + 1] ?? "");
}

/** The deny-by-default protected-path gate. One instance per process (or per test). */
export class ProtectedPaths {
	readonly #now: () => string;
	readonly #refusals: ProtectedPathRefusal[] = [];

	constructor(options: { now?: () => string } = {}) {
		this.#now = options.now ?? (() => new Date().toISOString());
	}

	/** Whether `path` is protected. */
	isProtectedPath(path: string): boolean {
		return isProtectedPath(path);
	}

	/**
	 * Throws a typed `PROTECTED_PATH` error (and logs `{ path, writer, at }`)
	 * when `writer` may not write `path`. Non-protected paths always pass.
	 */
	assertWritable(path: string, writer: string): void {
		if (!isProtectedPath(path)) return;
		if (ALLOWED_PROTECTED_PATH_WRITERS.includes(writer)) return;
		this.#refusals.push({ path, writer, at: this.#now() });
		throw new ProtectedPathError(path, writer);
	}

	/** Writes `content` to `path` (creating parent directories) after the gate check. */
	writeProtectedFile(path: string, content: string, writer: string): void {
		this.assertWritable(path, writer);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content, "utf8");
	}

	/** Every refused write so far, in order. */
	refusals(): readonly ProtectedPathRefusal[] {
		return [...this.#refusals];
	}
}

/** The process-wide gate; the bus and generators share it. */
export const protectedPathGate = new ProtectedPaths();
