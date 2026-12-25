// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The pure text rules of the Plane integration: external ids, the HTML of a description with its revision mark, and the
 * name and identifier a new project gets. No I/O.
 *
 * Plane sanitizes the HTML it stores, so a stored description never compares equal to the one that was sent. Each
 * description therefore ends in a short revision mark (a digest of the source text); a re-run compares that mark and
 * writes only when the source changed, which also keeps edits people make to the description in Plane.
 */
import { createHash } from "node:crypto";
import { redactSecrets } from "../redact.ts";
import { clip } from "../resilience/limits.ts";

const MAX_EXTERNAL_ID = 255;
/** Plane refuses a longer work item name. */
const MAX_NAME = 255;
const MAX_DESCRIPTION_CHARS = 60_000;
const MAX_PROJECT_NAME = 80;
/** Plane stores 12 characters; its web form offers fewer, so new projects stay at 10. */
const MAX_IDENTIFIER = 10;
/** Characters Plane refuses in a project name or identifier (`FORBIDDEN_IDENTIFIER_CHARS_PATTERN` in its source). */
const FORBIDDEN_NAME_CHARS = /[&+,:;$^}{*=?@#|'<>.()%!-]/g;
const REVISION = /ultrathink rev ([0-9a-f]{12})(?: p:([a-z]+))?\b/g;

function digest(text: string, length: number): string {
	return createHash("sha256").update(text).digest("hex").slice(0, length);
}

/**
 * The external id of a row: its key parts joined by `/`, with `/` and `%` escaped inside a part so two different part
 * lists never share an id. An id over Plane's limit keeps its head and ends in a digest of the whole.
 */
export function externalId(...parts: string[]): string {
	const id = parts
		.map((part) => part.trim().replaceAll("%", "%25").replaceAll("/", "%2F"))
		.join("/");
	return id.length <= MAX_EXTERNAL_ID ? id : `${id.slice(0, 200)}~${digest(id, 40)}`;
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

/** Inline code and bold, on already escaped text. */
function inline(line: string): string {
	return escapeHtml(line)
		.replace(/`([^`\n]+)`/g, "<code>$1</code>")
		.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
}

const BULLET = /^\s*[-*]\s+/;
const HEADING = /^#{1,6}\s+(.+)$/;

/** Plain or lightly marked-up text as the small HTML subset Plane keeps: paragraphs, headings, bullets and code blocks. */
export function textToHtml(source: string): string {
	const out: string[] = [];
	let paragraph: string[] = [];
	let bullets: string[] = [];
	let code: string[] | undefined;
	const flush = (): void => {
		if (paragraph.length > 0) out.push(`<p>${paragraph.map(inline).join("<br>")}</p>`);
		if (bullets.length > 0)
			out.push(`<ul>${bullets.map((item) => `<li><p>${inline(item)}</p></li>`).join("")}</ul>`);
		paragraph = [];
		bullets = [];
	};
	const flushCode = (): void => {
		if (code) out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
		code = undefined;
	};
	for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
		if (/^\s*```/.test(line)) {
			if (code) flushCode();
			else {
				flush();
				code = [];
			}
			continue;
		}
		if (code) {
			code.push(line);
			continue;
		}
		const heading = HEADING.exec(line)?.[1];
		if (line.trim() === "") flush();
		else if (heading !== undefined) {
			flush();
			out.push(`<h3>${inline(heading.trim())}</h3>`);
		} else if (BULLET.test(line)) {
			if (paragraph.length > 0) flush();
			bullets.push(line.replace(BULLET, "").trim());
		} else {
			if (bullets.length > 0) flush();
			paragraph.push(line.trim());
		}
	}
	flushCode();
	flush();
	return out.join("");
}

export interface ItemContent {
	name: string;
	html: string;
	revision: string;
}

/**
 * What a row is written with. Secrets are masked first: a plan can quote a command or a log, and everyone in the
 * workspace reads the board. `footer` carries the join key other trackers print too.
 */
export function itemContent(input: {
	title: string;
	description: string;
	footer?: string;
	/** Written beside the mark, so a changed priority is seen and an omitted one changes nothing. */
	priority?: string;
}): ItemContent {
	const title = redactSecrets(input.title).replace(/\s+/g, " ").trim() || "Untitled";
	const body = clip(redactSecrets(input.description).trim(), MAX_DESCRIPTION_CHARS).text;
	const footer = redactSecrets(input.footer ?? "").trim();
	const name = clip(title, MAX_NAME, "...").text;
	const revision = digest(`${name}\0${body}\0${footer}`, 12);
	const priority = input.priority ? ` p:${escapeHtml(input.priority)}` : "";
	const mark = `ultrathink rev ${revision}${priority}`;
	const tail = footer === "" ? mark : `${escapeHtml(footer)}<br>${mark}`;
	return { name, html: `${textToHtml(body)}<p>${tail}</p>`, revision };
}

/** The mark in a stored description; undefined when someone removed it or ultrathink never wrote it. */
export function revisionOf(html: string): { revision: string; priority?: string } | undefined {
	// The last one: the footer is written at the end, and text above it may quote another row's mark.
	const mark = Array.from(html.matchAll(REVISION)).at(-1);
	if (!mark?.[1]) return undefined;
	return { revision: mark[1], ...(mark[2] ? { priority: mark[2] } : {}) };
}

export function projectName(raw: string): string {
	const cleaned = raw.replace(FORBIDDEN_NAME_CHARS, " ").replace(/\s+/g, " ").trim();
	return cleaned.slice(0, MAX_PROJECT_NAME).trim();
}

/**
 * A readable project identifier: the whole name when it fits (`ULTRATHINK`), else the initials of three or more words,
 * else the head of the name. Always starts with a letter.
 */
export function projectIdentifier(raw: string): string {
	const words = raw
		.toUpperCase()
		.split(/[^A-Z0-9]+/)
		.filter(Boolean);
	const joined = words.join("");
	let base = joined;
	if (joined.length > MAX_IDENTIFIER)
		base =
			words.length >= 3 ? words.map((word) => word[0]).join("") : joined.slice(0, MAX_IDENTIFIER);
	if (base === "") base = `UT${digest(raw, 4).toUpperCase()}`;
	if (/^\d/.test(base)) base = `P${base}`;
	return base.slice(0, MAX_IDENTIFIER);
}

/** `CORE`, `CORE2`, `CORE3`…, cut so the number always fits. */
export function numberedIdentifier(base: string, attempt: number): string {
	const suffix = attempt <= 1 ? "" : String(attempt);
	return `${base.slice(0, MAX_IDENTIFIER - suffix.length)}${suffix}`;
}
