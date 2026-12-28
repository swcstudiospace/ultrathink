// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Codex hook registration. Codex (>= 0.137.0) loads command hooks from
 * `<config root>/hooks.json`; the user-scope default root is `~/.codex`.
 * The hook must be reviewed and trusted via `/hooks` in Codex before it
 * fires, so registering it does not prove gating.
 */
import { join, resolve } from "node:path";
import type { KeyedEdit } from "./edits.ts";

const CODEX_HOOK_FILE = "hooks.json";
const CODEX_HOOK_EVENT = "UserPromptSubmit";
export const CODEX_HOOK_TIMEOUT_SECONDS = 600;

/** The shell command that runs the Codex prompt wrapper inside the clone: its path, single-quoted. */
export function codexHookCommand(cloneRoot: string): string {
	const path = join(resolve(cloneRoot), "hooks", "codex-prompt");
	return `'${path.replaceAll("'", "'\\''")}'`;
}

/** The keyed edit that registers the Codex UserPromptSubmit command hook. */
export function codexHookEdits(cloneRoot: string): readonly KeyedEdit[] {
	return [
		{
			kind: "hook",
			file: CODEX_HOOK_FILE,
			event: CODEX_HOOK_EVENT,
			command: codexHookCommand(cloneRoot),
			timeout: CODEX_HOOK_TIMEOUT_SECONDS,
		},
	];
}
