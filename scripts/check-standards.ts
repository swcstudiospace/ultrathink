// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// Standards-presence check (graph ut-26dda18058, Wave 4): verifies the three
// docs/standards/*.md files exist and contain their required numbered
// sections. A standard that silently loses a section stops being a standard,
// so this gate fails loudly on a missing file or a missing/renamed section.
// Pure predicate over in-memory file contents: the caller (CLI main below)
// feeds it files read from the tree; tests feed it fixtures.
// Follows the scripts/grep-gate.ts pattern.

import { join, resolve } from "node:path";

/** One file's path (repo-relative) and text. */
export interface StandardsFile {
	path: string;
	content: string;
}

/** One required `## N. <title>` section. `want` is a distinctive keyword the heading must contain (case-insensitive). */
export interface RequiredSection {
	n: number;
	want: string;
}

/** One required standards document and the numbered sections it must contain. */
export interface RequiredDoc {
	path: string;
	sections: RequiredSection[];
}

/**
 * The three Wave-3 standards documents and the section headings each must
 * carry. Keywords mirror the documents' own titles; keep them in sync when a
 * standard legitimately renames a section (same PR, reviewer sign-off).
 */
export const REQUIRED_DOCS: RequiredDoc[] = [
	{
		path: "docs/standards/workflows.md",
		sections: [
			{ n: 1, want: "small focused" },
			{ n: 2, want: "green ci" },
			{ n: 3, want: "greptile" },
			{ n: 4, want: "new-module" },
			{ n: 5, want: "domain-test" },
			{ n: 6, want: "cheapest check" },
			{ n: 7, want: "merge discipline" },
		],
	},
	{
		path: "docs/standards/architecture-patterns.md",
		sections: [
			{ n: 1, want: "module boundaries" },
			{ n: 2, want: "readme" },
			{ n: 3, want: "file-length" },
			{ n: 4, want: "package-manager" },
			{ n: 5, want: "boring design" },
		],
	},
	{
		path: "docs/standards/test-quality-metrics.md",
		sections: [
			{ n: 1, want: "metrics definitions" },
			{ n: 2, want: "tracking method" },
			{ n: 3, want: "coverage thresholds" },
			{ n: 4, want: "testing tiers" },
			{ n: 5, want: "quick reference" },
		],
	},
];

export type StandardsCheckResult = { ok: true } | { ok: false; reason: string };

const HEADING_PATTERN = /^##\s+(\d+)\.\s+(.+?)\s*$/;

/**
 * Pure predicate: rejects with a `file:line` reason on the first missing
 * file, empty file, or missing/renamed required section. Files not listed in
 * REQUIRED_DOCS are ignored. A missing section points at the file's last
 * line (there is no line to point at for absent content); a missing or empty
 * file points at line 1.
 */
export function checkStandards(files: StandardsFile[]): StandardsCheckResult {
	const byPath = new Map(files.map((file) => [file.path, file.content]));
	for (const doc of REQUIRED_DOCS) {
		const content = byPath.get(doc.path);
		if (content === undefined || content.trim() === "") {
			return { ok: false, reason: `${doc.path}:1: standards document missing or empty` };
		}
		const lines = content.split("\n");
		const headings = new Map<number, string>();
		for (const line of lines) {
			const match = HEADING_PATTERN.exec(line);
			if (match) {
				const n = Number(match[1]);
				if (!headings.has(n)) headings.set(n, match[2] ?? "");
			}
		}
		for (const section of doc.sections) {
			const title = headings.get(section.n);
			if (title === undefined || !title.toLowerCase().includes(section.want)) {
				return {
					ok: false,
					reason: `${doc.path}:${lines.length}: missing required section "## ${section.n}." containing "${section.want}"`,
				};
			}
		}
	}
	return { ok: true };
}

// CLI mode: `bun scripts/check-standards.ts [--root <dir>]` reads the three
// standards documents from the tree and exits 1 on the first violation,
// 2 on usage error.
if (import.meta.main) {
	const argv = process.argv.slice(2);
	let root = resolve(import.meta.dir, "..");
	if (argv.length === 2 && argv[0] === "--root") {
		root = resolve(argv[1] ?? "");
	} else if (argv.length !== 0) {
		console.error("usage: bun scripts/check-standards.ts [--root <dir>]");
		process.exit(2);
	}
	const files: StandardsFile[] = [];
	for (const doc of REQUIRED_DOCS) {
		const file = Bun.file(join(root, doc.path));
		if (await file.exists()) files.push({ path: doc.path, content: await file.text() });
	}
	const result = checkStandards(files);
	if (!result.ok) {
		console.error(`check-standards FAIL: ${result.reason}`);
		process.exit(1);
	}
	const total = REQUIRED_DOCS.reduce((n, doc) => n + doc.sections.length, 0);
	console.log(`check-standards OK: ${REQUIRED_DOCS.length} files, ${total} sections verified`);
}
