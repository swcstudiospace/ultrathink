// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** Putting plain text into patterns: regular expressions and `*` path patterns. */

/** Text as a regular expression source that matches exactly that text. */
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A tsconfig `paths` target with its star filled in. Such a target holds one
 * star at most, so a later one is a plain character of the path.
 */
export function fillPathStar(target: string, matched: string): string {
	const star = target.indexOf("*");
	return star < 0 ? target : target.slice(0, star) + matched + target.slice(star + 1);
}

/** A package.json `exports` target with every star filled in, as Node resolves it. */
export const fillExportStars = (target: string, matched: string): string =>
	target.split("*").join(matched);
