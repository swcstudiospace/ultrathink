import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, dirname } from "node:path";
import { readArchiveLinks } from "./archive.ts";
import { extraction, writeDestinations } from "./destinations.ts";
import { canonicalForms, resolvesUnder } from "./paths.ts";
import { parseSegments } from "./shell.ts";
import type { GuardFinding, Word } from "./types.ts";

export { foldRoots } from "./paths.ts";
export type { GuardFinding } from "./types.ts";

export interface ShellGuardOptions {
	/** Directory the command runs in. */
	cwd: string;
	/** Roots from `foldRoots`: the assets a command must not write. */
	roots: readonly string[];
	home?: string;
	env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Findings that rest on what a command line cannot tell us now (a computed destination, an archive rewritten earlier in the line) and fire on ordinary commands: 146 of 34,155 real omp bash commands (0.43%) for the first, 3 of 3 archive hits a plain re-download. A host that can ask turns them into a prompt; a host that cannot (omp) must let them run, because a block there is a hard failure (the script-run bug in SPE-52309). Every other rule names a path under an asset, or a link into one, and always blocks.
 */
export function needsAsk(f: GuardFinding): boolean {
	return f.rule === "dynamic-destination" || f.rule === "archive-unverifiable";
}

/**
 * The first way this command line would write an asset (see docs/THREAT-MODEL.md), or null. Reads text and, for archive extraction, the member table of an archive that exists now. Nothing is guessed from files: a destination that depends on a file's contents is flagged as computed.
 */
export function shellFinding(command: string, o: ShellGuardOptions): GuardFinding | null {
	const home = o.home ?? homedir();
	const segments = parseSegments(command, { cwd: o.cwd, home, env: o.env ?? process.env });
	/** Canonical forms of every path an earlier segment of this line wrote. */
	const written: string[][] = [];

	for (const seg of segments) {
		const at = seg.base;
		/** `null` when the word is a safe place; else why not. */
		const place = (w: Word, verb: string, rule: GuardFinding["rule"]): GuardFinding | null => {
			if (w.dynamic)
				return {
					rule: "dynamic-destination",
					detail: `${verb}: the destination is computed at run time`,
				};
			if (at === null && !isAbsolute(w.text) && !w.text.startsWith("~"))
				return {
					rule: "dynamic-destination",
					detail: `${verb}: ${w.text} is relative to a directory that is computed at run time`,
				};
			return resolvesUnder(w.text, at ?? "/", o.roots, home)
				? { rule, detail: `${verb} writes ${w.text}` }
				: null;
		};

		for (const d of writeDestinations(seg)) {
			const found = place(d.word, d.verb, "write-destination");
			if (found) return found;
			if (!d.word.dynamic) written.push(canonicalForms(d.word.text, at ?? "/", home));
		}

		const ex = extraction(seg);
		if (ex === null) continue;
		const target = ex.dest ?? { text: ".", dynamic: false };
		const found = place(target, ex.verb, "archive-dest");
		if (found) return found;
		const archive = ex.archive;
		if (archive === null || archive.dynamic || (at === null && !isAbsolute(archive.text))) continue;
		const forms = canonicalForms(archive.text, at ?? "/", home);
		const real = forms[0];
		if (real === undefined || !existsSync(real)) continue;
		if (written.some((w) => w.some((f) => forms.includes(f))))
			return {
				rule: "archive-unverifiable",
				detail: `${ex.verb}: ${archive.text} is overwritten earlier in this command, so its member table cannot be trusted`,
			};
		const links = readArchiveLinks(real);
		const destDir = canonicalForms(target.text, at ?? "/", home)[0] ?? "/";
		for (const link of links ?? []) {
			const from = link.kind === "symlink" ? join(destDir, dirname(link.member)) : destDir;
			if (resolvesUnder(link.target, from, o.roots, home))
				return {
					rule: "archive-link",
					detail: `${archive.text}: ${link.kind} ${link.member} -> ${link.target}`,
				};
		}
	}
	return null;
}
