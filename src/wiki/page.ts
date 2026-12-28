// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Wiki page format. Each page is Markdown with one machine-readable header
 * comment naming the files it was written from, so staleness and "which pages
 * cover this diff" are answered without reading prose.
 */
import { createHash } from "node:crypto";
import { codeName, textName } from "./sanitize.ts";

const HEADER_PREFIX = "<!-- openwiki:v1 ";
const HEADER_SUFFIX = " -->";
const PROVENANCE =
	"> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.";
/** Ends the model's text. A sanitized body cannot contain it. */
const GENERATED = "<!-- openwiki:generated -->";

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
	const slug = (moduleKey === "(root)" ? "_root" : moduleKey.replace(/\//g, "--"))
		.replace(/[^A-Za-z0-9._-]/g, "_")
		// A leading dot would hide the page from globs and file listings.
		.replace(/^\./, "_")
		.slice(0, 100);
	// The slug is lossy; the digest keeps two modules from sharing a file.
	const digest = createHash("sha256").update(moduleKey).digest("hex").slice(0, 16);
	return `${slug}-${digest}.md`;
}

/** `body` must already be sanitized; names are made safe here. */
export function renderPage(
	header: WikiPageHeader,
	body: string,
	importers: readonly string[],
): string {
	// No `>` inside the comment, so nothing in a path can end it early (`-->` or
	// `--!>`); JSON reads \u003e back.
	const json = JSON.stringify(header).replace(/>/g, "\\u003e");
	const list = (paths: readonly string[]): string =>
		paths.map((path) => `- \`${codeName(path)}\``).join("\n");
	const usedBy = importers.length === 0 ? "" : `\n\n## Used by\n\n${list(importers)}`;
	return `${HEADER_PREFIX}${json}${HEADER_SUFFIX}\n# ${textName(header.module)}\n\n${PROVENANCE}\n\n${body.trim()}\n\n${GENERATED}${usedBy}\n\n## Files\n\n${list(header.sources)}\n`;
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

/** A rendered page split back into its header, the model's text and its importers. */
export function parsePage(
	page: string,
): { header: WikiPageHeader; body: string; usedBy: string[] } | null {
	const header = parsePageHeader(page);
	const start = page.indexOf(PROVENANCE);
	const end = page.lastIndexOf(`\n\n${GENERATED}`);
	if (header === null || start < 0 || end < start) return null;
	const tail = page.slice(end + GENERATED.length + 2);
	const files = tail.lastIndexOf("\n\n## Files\n");
	const usedBy = [...tail.slice(0, Math.max(files, 0)).matchAll(/^- `([^`\n]+)`$/gm)].map(
		(match) => match[1] as string,
	);
	return { header, body: page.slice(start + PROVENANCE.length, end).trim(), usedBy };
}

/** First prose line of a page body, for the index. */
function summaryLine(body: string): string {
	const line = body
		.split("\n")
		.find((text) => text.trim() !== "" && !/^\s*(?:#|-|\*|\||```|>)/.test(text));
	const text = (line ?? "").trim();
	return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** `index.md`: every page with its first sentence. */
export function renderIndex(pages: ReadonlyArray<{ module: string; body: string }>): string {
	const rows = pages.map(({ module, body }) => {
		const summary = summaryLine(body);
		return `- [${textName(module)}](pages/${pageFileName(module)})${summary ? `: ${summary}` : ""}`;
	});
	return `# Codebase wiki\n\n${rows.join("\n")}\n`;
}
