/** Shared shapes of the plugin-source write guard. See docs/THREAT-MODEL.md. */

/** One shell word after literal expansion. */
export interface Word {
	/** Dequoted text. When `dynamic`, the computed part is missing or shown raw, so it must not be used as a path. */
	text: string;
	/**
	 * True when the shell computes the word at run time from something this process cannot know now: command substitution, backticks, arithmetic, or a variable that is not set earlier in the same command line and is not HOME or PWD. Globs (`*`, `?`, `[`) are not dynamic.
	 */
	dynamic: boolean;
}

/** One simple command of a command line (split on `;`, `&&`, `||`, `|`, `&`, newlines; recursed into `$(...)`, backticks and `sh -c '...'` strings). */
export interface Segment {
	/** Command words. Leading `VAR=value` assignments are folded into the expansion environment; wrapper words (`sudo`, `env`, `command`, `exec`, `nohup`, `time`, `nice`) are stripped. */
	argv: Word[];
	/** Output redirection targets (`>`, `>>`, `>|`, `&>`, `&>>`, `N>`, `N>>`), in order. Input redirections are not listed. */
	redirects: Word[];
	/** Absolute directory relative operands resolve against: the caller's cwd narrowed by preceding `cd`/`pushd` segments of the same command line. `null` when a `cd` target was dynamic, so no relative operand can be placed. */
	base: string | null;
}

export interface ShellContext {
	/** Absolute directory the command runs in. */
	cwd: string;
	home: string;
	env: Readonly<Record<string, string | undefined>>;
}

/** A path a segment would write, remove or create. */
export interface Destination {
	word: Word;
	/** Verb basename that produced it (`cp`, `tee`, `>`), for reasons only. */
	verb: string;
}

/** A segment that extracts an archive. */
export interface Extraction {
	verb: string;
	/** Archive operand; `null` when it comes from stdin. */
	archive: Word | null;
	/** `-C`/`-d`/`--directory` value; `null` means the segment's base directory. */
	dest: Word | null;
}

/** A link entry inside an archive. */
export interface ArchiveLink {
	member: string;
	kind: "symlink" | "hardlink";
	/** Link target exactly as stored. */
	target: string;
}

/** Why a call was flagged, for the block/ask reason. */
export interface GuardFinding {
	rule:
		| "write-destination"
		| "dynamic-destination"
		| "archive-dest"
		| "archive-link"
		| "archive-unverifiable";
	detail: string;
}
