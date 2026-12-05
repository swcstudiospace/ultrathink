// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// CI schema gate for the review artifact store (Program V, Phase 162). Every
// `.ultrathink/reviews/<sha>.json` file must validate against the artifact
// schema and carry a matching content address, so tampering with an artifact
// fails CI. Follows the scripts/check-coverage.ts pure-predicate pattern: the
// exported functions are pure over in-memory text/records; the CLI main feeds
// them the files on disk; tests feed them fixtures.
//
// Usage: bun scripts/validate-reviews.ts [reviewsDir]  (default .ultrathink/reviews)
// A missing directory validates clean: there is nothing to check.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { reviewsDir, validateStoredText } from "../src/review/artifact-store.ts";

export type ReviewsValidation = { ok: true; checked: number } | { ok: false; failures: string[] };

/** Pure predicate: validate one stored file's text; every failure names `<name>: <field>`. */
export function validateStoredFile(name: string, text: string): string[] {
	return validateStoredText(text).map((f) => `${name}: ${f}`);
}

/** Pure predicate: validate a directory's `<name> -> text` entries. Filenames not ending `.json` are ignored. */
export function validateReviews(entries: Iterable<[string, string]>): ReviewsValidation {
	const failures: string[] = [];
	let checked = 0;
	for (const [name, text] of entries) {
		if (!name.endsWith(".json")) continue;
		checked++;
		failures.push(...validateStoredFile(name, text));
	}
	return failures.length === 0 ? { ok: true, checked } : { ok: false, failures };
}

// CLI mode: exits 1 naming each offending file + field; otherwise reports how
// many artifacts were checked.
if (import.meta.main) {
	const dir = Bun.argv[2] ?? reviewsDir(process.cwd());
	const entries: [string, string][] = existsSync(dir)
		? readdirSync(dir)
				.filter((name) => name.endsWith(".json"))
				.map((name) => [name, readFileSync(join(dir, name), "utf8")] as [string, string])
		: [];
	const result = validateReviews(entries);
	if (!result.ok) {
		for (const f of result.failures) console.error(`validate-reviews FAIL: ${f}`);
		process.exit(1);
	}
	console.log(`validate-reviews OK: ${result.checked} review artifact(s) valid`);
}
