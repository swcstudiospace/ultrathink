// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The trust boundary for text that ends up on a published page. Source on `main`
 * can steer the model that writes a page, and names a path picks for itself, so
 * neither may form a link or raw HTML.
 */

/** Zero-width space: invisible to a reader, enough to stop a construct forming. */
const BREAK = "\u200b";

/**
 * Text with no live link or HTML in it. Each way GitHub Markdown makes one needs
 * particular characters side by side; parting them holds however the text is
 * nested, with no Markdown parser to get wrong. A backslash between them is
 * covered too, as it may vanish before autolinking. Applying this twice changes
 * nothing, so text read back from a page can go through again.
 */
export function inert(text: string): string {
	return (
		text
			// Raw HTML and <autolinks>.
			.replace(/<(?!\u200b)/g, `<${BREAK}`)
			// Inline links, images and reference definitions.
			.replace(/\](?=[(:])/g, `]${BREAK}`)
			// Bare URL, www and email autolinks, and mentions.
			.replace(/:(?=\\?\/\\?\/)/g, `:${BREAK}`)
			.replace(/(www)(?=\\?\.)/gi, `$1${BREAK}`)
			.replace(/@(?!\u200b)/g, `@${BREAK}`)
			// Character references that would decode into any of the above.
			.replace(/&(?=[#A-Za-z])/g, `&${BREAK}`)
	);
}

/**
 * The model's text as a page may carry it: comments and link targets dropped for
 * the reader's sake, then made inert.
 */
export function sanitizeBody(body: string): string {
	return inert(
		body
			.replace(/<!--[\s\S]*?(?:--!?>|$)/g, "")
			.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)[^\s)`]+/gi, "[link removed]")
			.trim(),
	);
}

/** A tracked path or module name on one line, safe inside a code span. */
export function codeName(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f`]+/g, "_");
}

/** A tracked path or module name in running text, such as a heading or link label. */
export function textName(value: string): string {
	return inert(codeName(value)).replace(/[\\[\]]/g, "\\$&");
}
