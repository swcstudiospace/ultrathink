#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Copies the pinned `xstate` runtime out of node_modules into src/continuum/kernel/xstate, unmodified. Run it after
 * changing the xstate version in package.json. src/continuum/kernel/xstate.test.ts fails while the copy differs.
 */
import { copyFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PACKAGE = join(ROOT, "node_modules/xstate");
const ENTRY = "xstate.esm.js";

export const VENDOR_DIR = join(ROOT, "src/continuum/kernel/xstate");

/** Vendored name to upstream path: the entry, every file it reaches by relative import, and the licence. */
export function upstreamFiles(packageDir: string = PACKAGE): Map<string, string> {
	const dist = join(packageDir, "dist");
	const names = new Set([ENTRY]);
	for (const name of names) {
		const source = readFileSync(join(dist, name), "utf8");
		for (const [, imported] of source.matchAll(/^(?:import|export)\b[^;]*?'\.\/([^']+)';$/gm)) {
			names.add(imported as string);
		}
	}
	const files = new Map([...names].sort().map((name) => [name, join(dist, name)]));
	return files.set("LICENSE", join(packageDir, "LICENSE"));
}

/** The vendored files that came from upstream, sorted: everything but our own types and README. */
export function vendoredFiles(): string[] {
	return readdirSync(VENDOR_DIR)
		.filter((name) => name.endsWith(".js") || name === "LICENSE")
		.sort();
}

if (import.meta.main) {
	const upstream = upstreamFiles();
	for (const name of vendoredFiles()) rmSync(join(VENDOR_DIR, name));
	for (const [name, source] of upstream) copyFileSync(source, join(VENDOR_DIR, name));
	console.log(`vendored ${upstream.size} files into ${VENDOR_DIR}`);
}
