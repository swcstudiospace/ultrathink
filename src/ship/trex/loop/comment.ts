// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * TREX loop TRACE + COMMENT stages (Wave 3 W3a, SPE-47756).
 *
 * A trace quotes the sandbox's LITERAL output (command, exit code,
 * stderr excerpt) beside the offending codeblock - never a paraphrase.
 * The comment builder renders those traces as the GitHub comment body.
 *
 * Posting seam (recorded honestly): the driver's existing comment path
 * is `github.ts`'s `comment(number, body)` (`gh pr comment
 * --body-file -`), used by the verdict flow. The loop itself does NOT
 * post: `runTrexLoop` returns the built body on its artefact, and the
 * additive ci-suites seam (`seams.trexLoop` in ci-suites.ts) is where a
 * host wires artefact → that post path. Keeping the post out of the
 * loop keeps the loop pure, fixture-testable, and fail-open exactly
 * like the existing shadow wiring.
 */
import type { TrexError } from "./errors.ts";

/** One traced error: literal sandbox output beside the offending code. */
export interface TrexTrace {
	errorId: string;
	/** The runtime-check command, argv joined. */
	command: string;
	exitCode: number | null;
	/** Literal stderr excerpt from the sandbox run (bounded at capture). */
	stderrExcerpt: string;
	/** The offending source excerpt, when a codeblock provider supplied one; "" otherwise. */
	codeblock: string;
	/** The literal output line the error was extracted from. */
	line: string;
	/** Source file the error points at (regex-constrained by extraction); "" when unknown. */
	file?: string;
}

/** Supplies the offending codeblock for an error's file; injected so the loop stays IO-free. */
export type CodeblockProvider = (error: TrexError) => string | Promise<string>;

/** F-24: sanitize PR-controlled trace text before publication: strip
 * ANSI/control chars, escape HTML comments/tags, markdown links/mentions/headings,
 * and break any fence run so content cannot escape the code block. */
function sanitizeTraceText(value: string): string {
	const out = value
		.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\r\n/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
		.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
		// F-49: escape & FIRST (like escapeInlineCode) so entity-smuggled
		// `&lt;/trex_fix&gt;` renders literally, never as a real tag.
		.replace(/&/g, "&amp;")
		// F-48: neutralise spaced trex_fix closers BEFORE the lone `>`
		// escape below turns their `>` into `&gt;` (which would defeat
		// this match); the introduced entities are not re-escaped.
		.replace(/<\s*\/\s*trex_fix\s*>/gi, "&lt;/trex_fix&gt;")
		.replace(/<(\/?[A-Za-z][^>\n]*)>/g, "&lt;$1&gt;")
		// F-48: a lone `>` (no opening tag) is escaped too, so no raw angle
		// bracket survives sanitisation inside the fence.
		.replace(/>/g, "&gt;")
		.replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1 ($2)")
		.replace(/@([A-Za-z][A-Za-z0-9_-]*)/g, "@\u200b$1")
		.replace(/^([ \t]{0,3})#{1,6}[ \t]/gm, "$1#\u200b ")
		// F-36: no backtick survives at all -- a capped run can rejoin a
		// following original backtick and close the surrounding fence.
		.replace(/`+/g, "'");
	// Final escape LAST, single pass: trex_fix neutralisation and every
	// "<" (hence "<!--") are escaped after all other transforms.
	return out.replace(/<\s*\/\s*trex_fix\s*>/gi, "&lt;/trex_fix&gt;").replace(/</g, "&lt;");
}

function escapeFence(value: string): string {
	return sanitizeTraceText(value);
}

export function escapeInlineCode(value: string): string {
	// F-54: inline code does not neutralise HTML parsing -- escape `<`/`>`
	// (hence `</trex_fix>` and `<!--`) everywhere, not only inside fences.
	// F-45: strip ANSI/control/bidi like fenced text, so PR-controlled
	// trace.line carries no escape sequences into the published comment.
	return (
		value
			.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
			.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
			.replace(
				/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
				"",
			)
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			// F-55: inline-code escaping alone does not stop @mentions or
			// markdown links (header repo/outcome/labels use it), so apply
			// the same link/@ neutralisation as fenced trace text.
			.replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1 ($2)")
			.replace(/@([A-Za-z][A-Za-z0-9_-]*)/g, "@\u200b$1")
			// F-57: a complete []() pair is flattened above, but a lone
			// `](`, `[`, `(` or `**` still breaks out of the inline-code /
			// bold span this value is rendered into (traces, outcome,
			// labels). Backslash-escape markdown structure chars so no
			// link/image/emphasis can form from PR-controlled text.
			// F-48: entity-encode in ONE pass instead of doubling then
			// backslash-escaping: a doubled backslash can neutralise the
			// bracket escape (`\\](url)` link formation) or escape a
			// closing delimiter (trailing `\` before template `**`/backtick).
			// Entities cannot escape anything, and `*`/backtick encode as `'`
			// so no emphasis/fence break-out survives into the bold span.
			.replace(/[\\[\]()`*]/g, (ch) =>
				ch === "\\"
					? "&#92;"
					: ch === "["
						? "&#91;"
						: ch === "]"
							? "&#93;"
							: ch === "("
								? "&#40;"
								: ch === ")"
									? "&#41;"
									: "'",
			)
			.replace(/[\r\n]+/g, " ")
	);
}

/** F-50: same bound as stderr excerpts, so a provider result cannot blow past comment size limits. */
const CODEBLOCK_MAX_CHARS = 2_000;

/** Renders one trace as markdown: literal output first, codeblock beside it. */
function renderTrace(trace: TrexTrace): string {
	const parts = [
		`#### \`${escapeInlineCode(trace.errorId)}\` - \`${escapeInlineCode(trace.command)}\` (exit ${String(trace.exitCode)})`,
		"",
		...(trace.file ? [`File: \`${escapeInlineCode(trace.file)}\``] : []),
		`Error: \`${escapeInlineCode(trace.line.slice(0, CODEBLOCK_MAX_CHARS))}\``,
		"Sandbox output (literal):",
		"```",
		escapeFence(trace.stderrExcerpt) || "(empty)",
		"```",
	];
	if (trace.codeblock) {
		parts.push(
			"",
			"Offending code:",
			"```",
			escapeFence(trace.codeblock.slice(0, CODEBLOCK_MAX_CHARS)),
			"```",
		);
	}
	return parts.join("\n");
}

export interface TrexCommentInput {
	repo: string;
	prNumber?: number;
	outcome: string;
	traces: readonly TrexTrace[];
	/** The `environment-gap` label, present only for ENV_GAP outcomes. */
	labels?: readonly string[];
}

/**
 * Builds the GitHub comment body for one loop run. Advisory by
 * construction: the body states that TREX findings inform and do not
 * block the merge.
 */
export function buildTrexCommentBody(input: TrexCommentInput): string {
	const header = [
		`### TREX runtime check - \`${escapeInlineCode(input.repo)}\`${input.prNumber !== undefined ? ` PR #${input.prNumber}` : ""}`,
		"",
		`Outcome: **${escapeInlineCode(input.outcome)}** · advisory: TREX findings inform; they do not block merges.`,
	];
	if (input.labels && input.labels.length > 0) {
		header.push(
			`Labels: ${input.labels.map((label) => `\`${escapeInlineCode(label)}\``).join(", ")}`,
		);
	}
	if (input.traces.length === 0) return header.join("\n");
	header.push(
		"",
		`${input.traces.length} traced error(s) follow; each trace quotes its own error line.`,
	);
	return [...header, "", ...input.traces.map(renderTrace)].join("\n\n");
}
