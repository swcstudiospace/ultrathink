// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * TREX loop error extraction, grouping and stable identity (Wave 3 W3a,
 * SPE-47756).
 *
 * A TREX error's stable ID is a hash of (normalised error signature +
 * file + command). Normalisation strips the volatile parts of a line
 * (timestamps, hex addresses, temp paths, line:col suffixes move into
 * the file field) so the SAME error keeps the SAME ID across rounds -
 * which is what lets the loop recognise a recurrence after a fixer
 * attempt and short-circuit instead of burning further rounds.
 */
import { createHash } from "node:crypto";

/** One extracted runtime-check error, before or after grouping. */
export interface TrexError {
	/** Stable ID: `trex-<16 hex>` over (normalised signature + file + command). */
	id: string;
	/** The normalised signature the ID was hashed from (kept for audit). */
	signature: string;
	/** Source file the error points at, when the output names one; "" otherwise. */
	file: string;
	/** The runtime-check command (argv joined) that produced the error. */
	command: string;
	/** The literal output line the error was extracted from (un-normalised). */
	line: string;
	/** How many times this ID appeared in the round's output. */
	occurrences: number;
}

/** Normalises one output line into a stable signature. */
export function normaliseSignature(line: string): string {
	return (
		line
			// F-50: strip :line(:col) only after a known source/data
			// extension, so a host:port (`api.example.com:443`) keeps
			// its port and does not merge signatures across ports.
			.replace(
				/([^\s:'"()]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py|rb|go|rs|java|kt|kts|c|h|cpp|cc|php|swift|scala|sh|bash|zsh|json|md|mdx|txt|yml|yaml|toml))(?::\d+(?::\d+)?)/gi,
				"$1",
			)
			.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g, "<ts>")
			.replace(/0x[0-9a-fA-F]+/g, "<hex>")
			.replace(/\/(tmp|private\/tmp|var\/folders)\/[^\s:'"]+/g, "<tmp>")
			.replace(/\b\d+(\.\d+)?\s?(ms|s|µs|ns)\b/g, "<dur>")
			// F-56: bare numbers (ports, HTTP/error codes, counts) stay
			// literal -- collapsing them to <port>/<n> merged distinct
			// failures (host:443 vs host:80, HTTP 404 vs 500) into one ID.
			.replace(/\s+/g, " ")
			.trim()
			.toLowerCase()
	);
}

/** The stable ID for one (signature, file, command) triple. Pure and deterministic. */
export function trexErrorId(signature: string, file: string, command: string): string {
	const digest = createHash("sha256")
		.update(`${signature}\0${file}\0${command}`, "utf8")
		.digest("hex");
	return `trex-${digest.slice(0, 16)}`;
}

// F-55: only plausible source paths (known source/data extensions) count
// as files -- `api.example.com:443` / version strings must not become one.
const FILE_LINE =
	/((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py|rb|go|rs|java|kt|kts|c|h|cpp|cc|php|swift|scala|sh|bash|zsh|json|md|mdx|txt|yml|yaml|toml))(?::(\d+))(?::(\d+))?/i;

/**
 * Benign zero-count summaries (`0 fail`, `# fail 0`): every fail/error
 * mention on the line carries a 0 count and no other error marker
 * remains once those tokens are stripped, so a passing bun/node test
 * summary never mints an error. A non-zero count (`1 fail`, `0 fail 1
 * error`) or a bare marker (`error: ...`) is not benign.
 */
// F-46: *Error class names (TypeError, AssertionError, ...) carry the
// marker mid-word, so a leading \b alone never matches them; allow the
// word to END in "error", and assert-prefixed words (AssertionError).
const ERROR_MARKER =
	// F-63: trailing \b matches at a hyphen (fail-safe, error-free, errors-free, no-error are benign compounds, not markers); require the next char not be '-'/'_'/alnum.
	/\b(?:errors?|fails?|failed|failing|failures?|exceptions?|panics?|panicked|panicking)(?![-\w])|\b[A-Za-z]{2,}error(?![-\w])/i;

function isZeroCountSummary(line: string): boolean {
	if (/^not ok\b/i.test(line) || /[✗✕✘✖]/.test(line)) return false;
	const stripped = line
		.replace(/\b0\s+(?:fail\w*|error\w*)\b/gi, " ")
		.replace(/\b(?:fail\w*|error\w*)\s*[:=]?\s*0\b/gi, " ")
		// F-60: benign passing phrases (error-free, no errors found,
		// 0 errors handled) must not mint errors on exit-0 runs.
		// F-63: benign compounds fail-safe / errors-free / fails-free / no-error(s) / error-free.
		.replace(/\b(?:errors?|fails?|failures?)[-\s]?free\b/gi, " ")
		.replace(/\bfail[-\s]?safe\b/gi, " ")
		// F-63: worded zero counts ("no failures found", "zero errors",
		// "no failed tests", "errors: none") are benign summaries too --
		// previously they left an ERROR_MARKER and minted errors on exit-0.
		.replace(/\bno\s+(?:errors?|failures?|fails?|failed|exceptions?)\b(?:\s+found)?/gi, " ")
		.replace(/\bzero\s+(?:errors?|failures?|fails?|failed|exceptions?)\b/gi, " ")
		.replace(/\b(?:errors?|failures?|fails?|failed)\s*:\s*none\b/gi, " ")
		.replace(/\bwithout\s+(?:any\s+)?(?:errors?|failures?|fails?|failed|exceptions?)\b/gi, " ")
		.replace(
			/\b(?:errors?|failures?|fails?|failed|exceptions?)(?:\s+(?:count|total|number))?\s*[:=]\s*0\b(?:\s+found)?/gi,
			" ",
		)
		.replace(
			/\bno\s+(?:errors?|failures?|fails?|failed|exceptions?)\b(?:\s+(?:found|occurred|detected|reported|observed|were\s+found|was\s+found))?/gi,
			" ",
		)
		// F-62: worded zero counts where the word precedes/follows the
		// count ("error count: zero", "failures: none", "zero failed")
		// and negations without a listed noun ("never failed",
		// "no test failed", "not a single error") are benign summaries.
		.replace(
			/\b(?:errors?|failures?|fails?|failed|exceptions?)(?:\s+(?:count|total|number))?\s*[:=]?\s*(?:zero|none)\b/gi,
			" ",
		)
		.replace(
			/\b(?:never|no|not|none|zero|without(?:\s+any)?|not\s+a\s+single)\s+(?:\w+\s+){0,6}?(?:errors?|errored|failures?|fails?|failed|failing|exceptions?)\b/gi,
			" ",
		)
		.replace(
			/\b(?:errors?|failures?|fails?|failed|exceptions?)\s+(?:count|total|number)\s+(?:is\s+)?(?:zero|none)\b/gi,
			" ",
		)
		// F-75: zero after count noun with copula/intervening words ("error count was zero"), and zero within four intervening words after the marker.
		.replace(
			/\b(?:errors?|failures?|fails?|failed|exceptions?)(?:\s+(?:count|total|number))?(?:\s+\w+){0,4}?\s+(?:was|is|were|are)?\s*(?:zero|none)\b/gi,
			" ",
		)
		.replace(
			/\b(?:errors?|failures?|fails?|failed|exceptions?)\s+(?:count|total|number)\s+(?:was|is|were|are|equals?)\s+(?:zero|none|0)\b/gi,
			" ",
		);
	if (stripped === line) return false;
	return !ERROR_MARKER.test(stripped);
}

/** Lines that carry an error, in output order. Deliberately narrow: error/fail markers only. */
function errorLines(output: string): string[] {
	return output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(
			(line) =>
				line.length > 0 &&
				// F-61: TAP `not ok` lines and ✗/✕/✘/✖ harness glyphs are
				// failures even on exit-0 runs; without them classify() mints
				// a false NO_ERRORS clean (gate contribution 0) for glyph-only
				// failures. F-60: × (U+00D7) is the multiplication sign, not
				// a failure glyph -- "2 × 3" dimensions/counts must not mint
				// an error, so it is deliberately excluded.
				!isZeroCountSummary(line) &&
				(ERROR_MARKER.test(line) || /^not ok\b/i.test(line) || /[✗✕✘✖]/.test(line)),
		);
}

/**
 * Extracts and groups the errors in one runtime-check output.
 * Identical normalised lines collapse into one TrexError with an
 * occurrence count; IDs are stable across calls for the same inputs.
 */
export function extractErrors(output: string, command: readonly string[]): TrexError[] {
	const commandText = command.join(" ");
	const grouped = new Map<string, TrexError>();
	for (const line of errorLines(output)) {
		const match = FILE_LINE.exec(line);
		const file = match?.[1] ?? "";
		const signature = normaliseSignature(line);
		const id = trexErrorId(signature, file, commandText);
		const existing = grouped.get(id);
		if (existing) {
			existing.occurrences += 1;
		} else {
			grouped.set(id, { id, signature, file, command: commandText, line, occurrences: 1 });
		}
	}
	return [...grouped.values()];
}

/** Builds the synthetic error for a required artifact that a run failed to produce. */
export function missingArtifactError(artifact: string, command: readonly string[]): TrexError {
	const commandText = command.join(" ");
	const signature = normaliseSignature(`error: missing required artifact ${artifact}`);
	return {
		id: trexErrorId(signature, artifact, commandText),
		signature,
		file: artifact,
		command: commandText,
		line: `missing required artifact: ${artifact}`,
		occurrences: 1,
	};
}
