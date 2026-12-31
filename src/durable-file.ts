// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * File steps shared by the stores that must survive a crash: the phase-loop records, the guarded planning files and
 * the continuum run logs. Imports only `node:*` modules, so any tree can use it without an import cycle.
 */
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Makes a create or rename inside `dir` durable. Throws where a directory cannot be fsynced. */
export function fsyncDirectory(dir: string): void {
	const fd = openSync(dir, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/** A unique name beside `path` for bytes that are set aside: `<path>.<label>-<timestamp>-<random>`. */
export function asideName(path: string, label: string): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	return `${path}.${label}-${stamp}-${randomBytes(4).toString("hex")}`;
}

/** Moves a corrupt file aside under a unique name. Its bytes are kept and never overwritten. */
export function setAsideCorrupt(
	path: string,
	rename: (from: string, to: string) => void = renameSync,
): string {
	const target = asideName(path, "corrupt");
	rename(path, target);
	return target;
}

/** Corrupt copies of `path` that were set aside, oldest first. A missing directory has none. */
export function corruptCopies(path: string): string[] {
	const dir = dirname(path);
	const prefix = `${basename(path)}.corrupt-`;
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	return names
		.filter((name) => name.startsWith(prefix))
		.sort()
		.map((name) => join(dir, name));
}
