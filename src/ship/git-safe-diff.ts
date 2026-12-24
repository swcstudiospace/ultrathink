// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Keeps git's diff machinery from running programs named by a repo's config.
 *
 * `diff.external`, `diff.<driver>.command`, `diff.<driver>.textconv` and
 * GIT_EXTERNAL_DIFF all name a program git runs while it renders a patch, and
 * the checkouts this driver reads are not trusted. There is no config value
 * that switches those programs off: git treats an empty value as a program
 * named "" and dies ("external diff died"), so `-c diff.external=` breaks every
 * plain `git diff`. The command-line flags are the only reliable switch.
 */

/** Flags that stop git running a configured external diff or textconv program. */
export const SAFE_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv"] as const;

/** Subcommands that render patches and accept {@link SAFE_DIFF_FLAGS}. */
const PATCH_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"diff",
	"diff-files",
	"diff-index",
	"diff-tree",
	"format-patch",
	"log",
	"show",
	"whatchanged",
]);

/** Git-global options whose value is the next argument. */
const VALUE_GLOBALS: ReadonlySet<string> = new Set([
	"-C",
	"-c",
	"--attr-source",
	"--config-env",
	"--exec-path",
	"--git-dir",
	"--namespace",
	"--super-prefix",
	"--work-tree",
]);

/** Any spelling of the two switches, on or off, that a caller already passed. */
const DIFF_PROGRAM_SWITCH = /^--(?:no-)?(?:ext-diff|textconv)$/;

/** Index of the subcommand in a `git ...` argv, or -1 when there is none. */
function subcommandIndex(argv: readonly string[]): number {
	for (let i = 1; i < argv.length; i += 1) {
		const arg = argv[i] as string;
		if (VALUE_GLOBALS.has(arg)) i += 1;
		else if (!arg.startsWith("-")) return i;
	}
	return -1;
}

/**
 * Returns `argv` with {@link SAFE_DIFF_FLAGS} right after a patch-rendering
 * subcommand. A caller's own `--ext-diff` or `--textconv` is removed, because
 * git lets the last switch win; pathspecs after `--` are never touched. Any
 * other argv comes back unchanged.
 */
export function withSafeDiffFlags(argv: readonly string[]): string[] {
	const at = argv[0] === "git" ? subcommandIndex(argv) : -1;
	if (at < 0 || !PATCH_SUBCOMMANDS.has(argv[at] as string)) return [...argv];
	const separator = argv.indexOf("--", at + 1);
	const end = separator < 0 ? argv.length : separator;
	return [
		...argv.slice(0, at + 1),
		...SAFE_DIFF_FLAGS,
		...argv.slice(at + 1, end).filter((arg) => !DIFF_PROGRAM_SWITCH.test(arg)),
		...argv.slice(end),
	];
}
