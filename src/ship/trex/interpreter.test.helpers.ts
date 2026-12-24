// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { chmodSync, constants, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * The runner host refuses an interpreter its own user could rewrite, which is
 * how every per-user Bun is installed. These tests exercise the host, so they
 * run it from a read-only copy, the deployment the host is written for.
 */
export function useReadOnlyInterpreter(): { path: string; restore: () => void } {
	const original = process.execPath;
	const dir = mkdtempSync(join(tmpdir(), "trex-interpreter-"));
	const path = join(dir, basename(original));
	copyFileSync(original, path, constants.COPYFILE_FICLONE);
	chmodSync(path, 0o555);
	chmodSync(dir, 0o555);
	const point = (value: string): void => {
		Object.defineProperty(process, "execPath", { value, configurable: true, writable: true });
	};
	point(path);
	return {
		path,
		restore: () => {
			point(original);
			chmodSync(dir, 0o755);
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
