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

export function escapeFence(value: string): string {
	return value
		.replace(/```/g, "``'")
		.replace(/<\s*\/\s*trex_fix\s*>/gi, "<\\/trex_fix>");
}

export function escapeInlineCode(value: string): string {
	return value.replace(/`/g, "'").replace(/[\r\n]+/g, " ");
}

/** Renders one trace as markdown: literal output first, codeblock beside it. */
function renderTrace(trace: TrexTrace): string {
	const parts = [
		`#### \`${escapeInlineCode(trace.errorId)}\` - \`${escapeInlineCode(trace.command)}\` (exit ${String(trace.exitCode)})`,
		"",
		"Sandbox output (literal):",
		"```",
		escapeFence(trace.stderrExcerpt) || "(empty)",
		"```",
	];
	if (trace.codeblock) {
		parts.push("", "Offending code:", "```", escapeFence(trace.codeblock), "```");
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
	return [...header, "", ...input.traces.map(renderTrace)].join("\n\n");
}
