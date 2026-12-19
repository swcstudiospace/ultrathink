import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/** Dequoted, escape-resolved form of one shell word or whole path value. */
export function dequote(raw: string): string {
	let value = raw.trim();
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'")))
	)
		value = value.slice(1, -1);
	return value.replace(/\\(.)/g, "$1").replace(/['"]/g, "");
}

/** Follow a chain of symlinks whose final target may not exist yet (a dangling link), so a write through it is placed where it will land. */
function followDangling(path: string, depth = 0): string {
	if (depth > 8) return path;
	try {
		if (!lstatSync(path).isSymbolicLink()) return path;
		return followDangling(resolve(dirname(path), readlinkSync(path)), depth + 1);
	} catch {
		return path;
	}
}

/** Canonical absolute forms of `raw` (`~`-expanded, resolved against `base`): the kernel-resolved path, then the lexical one. Never the un-normalised join, which would match `<root>/../x`. Symlinks are followed where the target exists, and through a missing leaf via its parent directory. */
export function canonicalForms(raw: string, base: string, home: string = homedir()): string[] {
	let value = dequote(raw);
	if (value.length === 0) return [];
	if (value === "~") value = home;
	else if (value.startsWith("~/") || value.startsWith("~\\")) value = join(home, value.slice(2));
	const lexical = resolve(base, value);
	const manual = isAbsolute(value) ? value : `${base.replace(/\/+$/, "")}/${value}`;
	let canon = lexical;
	try {
		canon = realpathSync(manual);
	} catch {
		const through = followDangling(lexical);
		try {
			canon = join(realpathSync(dirname(through)), basename(through));
		} catch {
			canon = through;
		}
	}
	return [canon, lexical];
}

/** Each root plus its canonical (symlink-resolved) form, lowercase, without a trailing separator. Call once per root list. */
export function foldRoots(roots: readonly string[]): string[] {
	const out = new Set<string>();
	for (const root of roots) {
		for (const form of [root, safeRealpath(root)])
			out.add(form.replace(/[\\/]+$/, "").toLowerCase());
	}
	return [...out];
}

function safeRealpath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** True when the whole path `raw` resolves to a root from `foldRoots`, or to a path under one. Case-folded so a case-insensitive filesystem cannot evade it. */
export function resolvesUnder(
	raw: string,
	base: string,
	foldedRoots: readonly string[],
	home: string = homedir(),
): boolean {
	for (const candidate of canonicalForms(raw, base, home)) {
		const folded = candidate.toLowerCase();
		for (const root of foldedRoots) {
			if (folded === root || folded.startsWith(root + sep)) return true;
		}
	}
	return false;
}
