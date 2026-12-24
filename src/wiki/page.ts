// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Wiki page format. Each page is Markdown with one machine-readable header
 * comment naming the files it was written from, so staleness and "which pages
 * cover this diff" are answered without reading prose.
 */

const HEADER_PREFIX = "<!-- openwiki:v1 ";
const HEADER_SUFFIX = " -->";

interface WikiPageHeader {
	module: string;
	/** Hash of the inputs the page was written from. */
	sourcesHash: string;
	/** Commit the page was written at. */
	sourceSha: string;
	sources: string[];
}

/** File name of a module's page. */
export function pageFileName(moduleKey: string): string {
	const slug = moduleKey === "(root)" ? "_root" : moduleKey.replace(/\//g, "--");
	// A leading dot would hide the page from globs and file listings.
	return `${slug.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\./, "_")}.md`;
}

export function renderPage(
	header: WikiPageHeader,
	body: string,
	importers: readonly string[],
): string {
	// No `>` inside the comment, so nothing in a path can end it early (`-->` or
	// `--!>`); JSON reads \u003e back.
	const json = JSON.stringify(header).replace(/>/g, "\\u003e");
	const usedBy =
		importers.length === 0
			? ""
			: `\n\n## Used by\n\n${importers.map((p) => `- \`${p}\``).join("\n")}`;
	const files = header.sources.map((path) => `- \`${path}\``).join("\n");
	return `${HEADER_PREFIX}${json}${HEADER_SUFFIX}\n# ${header.module}\n\n${body.trim()}${usedBy}\n\n## Files\n\n${files}\n`;
}

/** The header of a rendered page, or null when the text is not a wiki page. */
export function parsePageHeader(page: string): WikiPageHeader | null {
	const line = page.slice(0, page.indexOf("\n"));
	if (!line.startsWith(HEADER_PREFIX) || !line.endsWith(HEADER_SUFFIX)) return null;
	try {
		const value: unknown = JSON.parse(line.slice(HEADER_PREFIX.length, -HEADER_SUFFIX.length));
		if (typeof value !== "object" || value === null) return null;
		const { module, sourcesHash, sourceSha, sources } = value as Record<string, unknown>;
		if (typeof module !== "string" || typeof sourcesHash !== "string") return null;
		if (typeof sourceSha !== "string" || !Array.isArray(sources)) return null;
		if (!sources.every((path): path is string => typeof path === "string")) return null;
		return { module, sourcesHash, sourceSha, sources };
	} catch {
		return null;
	}
}

/** First prose line of a page body, for the index. */
function summaryLine(page: string): string {
	const line = page
		.split("\n")
		.slice(1)
		.find((text) => text.trim() !== "" && !/^\s*(?:#|-|\*|\||```|>)/.test(text));
	const text = (line ?? "").trim();
	return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** `index.md`: every page with its first sentence. */
export function renderIndex(pages: ReadonlyArray<{ module: string; page: string }>): string {
	const rows = pages.map(({ module, page }) => {
		const summary = summaryLine(page);
		return `- [${module}](pages/${pageFileName(module)})${summary ? `: ${summary}` : ""}`;
	});
	return `# Codebase wiki\n\n${rows.join("\n")}\n`;
}
