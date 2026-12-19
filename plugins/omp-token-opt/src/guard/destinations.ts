import type { Destination, Extraction, Segment, Word } from "./types.ts";

const here: Word = { text: ".", dynamic: false };
const unknown: Word = { text: "<unknown>", dynamic: true };
const flags = (s: string): string[] => s.split(" ").filter(Boolean);

/** Flags that take a value, per command. A value is never an operand. */
const VALUE_FLAGS: Record<string, string[]> = {
	cp: flags("-t --target-directory -S --suffix --backup"),
	mv: flags("-t --target-directory -S --suffix"),
	install: flags("-t --target-directory -S --suffix -m --mode -o --owner -g --group"),
	ln: flags("-t --target-directory -S --suffix"),
	rsync: flags(
		"-e --rsh -T --temp-dir --exclude --include --exclude-from --include-from --rsync-path",
	),
	truncate: flags("-s --size -r --reference"),
	chmod: [],
	sed: flags("-e -f -l --expression --file --line-length"),
	perl: flags("-e -E -I -M -m -x"),
	ruby: flags("-e -I -r"),
	patch: flags(
		"-p -i -o -d -r -D -B -V -F -z -Y -g --strip --input --output --directory --reject-file",
	),
	curl: flags(
		"-o --output -c --cookie-jar -D --dump-header -H -d -X -u -A -e -b -K -m -x -w -T -F --data --header --user-agent --request --max-time --connect-timeout --retry --output-dir",
	),
	wget: flags(
		"-O --output-document -P --directory-prefix -o --output-file -a --append-output -e -U -t -T -w -i -B --header --user-agent --tries --timeout",
	),
	xargs: flags(
		"-a --arg-file -d --delimiter -E -e -I -i -L -l -n --max-args -P --max-procs -s --max-chars",
	),
	tar: flags(
		"-f --file -C --directory -T --files-from -X --exclude-from --exclude --strip-components --transform --use-compress-program -I",
	),
	unzip: flags("-d -x -P -O -I"),
	cpio: flags("-I -D --directory -O -H -F --file"),
};

interface Scan {
	operands: Word[];
	values: Map<string, Word[]>;
	seen: Set<string>;
}

/** Split argv (after the command) into operands, flag values and the set of flags seen. Short clusters read left to right; a value flag takes the rest of the cluster or the next word; `stopAt` ends a cluster at that letter (the rest is its suffix). */
function scan(argv: Word[], valueFlags: readonly string[], stopAt = ""): Scan {
	const out: Scan = { operands: [], values: new Map(), seen: new Set() };
	const put = (name: string, w: Word): void => {
		out.values.set(name, [...(out.values.get(name) ?? []), w]);
	};
	let flagsDone = false;
	for (let i = 1; i < argv.length; i++) {
		const w = argv[i] as Word;
		if (flagsDone || w.dynamic || !w.text.startsWith("-") || w.text === "-") {
			out.operands.push(w);
		} else if (w.text === "--") {
			flagsDone = true;
		} else if (w.text.startsWith("--")) {
			const eq = w.text.indexOf("=");
			const name = eq < 0 ? w.text : w.text.slice(0, eq);
			out.seen.add(name);
			if (eq >= 0) put(name, { text: w.text.slice(eq + 1), dynamic: false });
			else if (valueFlags.includes(name) && argv[i + 1]) put(name, argv[++i] as Word);
		} else {
			for (let k = 1; k < w.text.length; k++) {
				const name = `-${w.text[k]}`;
				out.seen.add(name);
				if (valueFlags.includes(name)) {
					if (k + 1 < w.text.length) put(name, { text: w.text.slice(k + 1), dynamic: false });
					else if (argv[i + 1]) put(name, argv[++i] as Word);
					break;
				}
				if (w.text[k] === stopAt) break;
			}
		}
	}
	return out;
}

const first = (s: Scan, ...names: string[]): Word | undefined => {
	for (const n of names) {
		const v = s.values.get(n)?.[0];
		if (v) return v;
	}
	return undefined;
};
const all = (s: Scan, ...names: string[]): Word[] => names.flatMap((n) => s.values.get(n) ?? []);
const has = (s: Scan, ...names: string[]): boolean => names.some((n) => s.seen.has(n));

const ALL_OPERANDS = new Set(flags("tee touch rm rmdir unlink shred mkdir mkfifo"));
const base = (w: Word | undefined): string => (w?.text ?? "").split("/").pop() ?? "";

function forVerb(verb: string, argv: Word[]): Word[] {
	const vf = VALUE_FLAGS[verb] ?? [];
	if (ALL_OPERANDS.has(verb)) {
		return scan(argv, vf).operands;
	}
	switch (verb) {
		case "cp":
		case "install":
		case "rsync":
		case "ln": {
			const s = scan(argv, vf);
			const target = first(s, "-t", "--target-directory");
			if (target) return [target];
			if (verb === "ln" && s.operands.length < 2) return [here];
			const last = s.operands.at(-1);
			return last ? [last] : [];
		}
		case "mv": {
			const s = scan(argv, vf);
			return [...all(s, "-t", "--target-directory"), ...s.operands];
		}
		case "truncate":
			return scan(argv, vf).operands;
		case "chmod":
		case "chown":
		case "chgrp": {
			const s = scan(argv, vf);
			return s.operands.slice(1);
		}
		case "dd":
			return argv
				.filter((w) => w.text.startsWith("of="))
				.map((w) => ({ text: w.text.slice(3), dynamic: w.dynamic }));
		case "sed":
		case "perl":
		case "ruby": {
			const s = scan(argv, vf, "i");
			if (!has(s, "-i", "--in-place")) return [];
			const scripted =
				verb === "sed" ? has(s, "-e", "-f", "--expression", "--file") : has(s, "-e", "-E");
			return scripted ? s.operands : s.operands.slice(1);
		}
		case "patch": {
			const s = scan(argv, vf);
			const dir = first(s, "-d", "--directory");
			const out = all(s, "-o", "--output");
			const file = s.operands[0];
			if (!file) return [...out, dir ?? here];
			if (dir && !dir.dynamic && !file.dynamic && !file.text.startsWith("/"))
				return [...out, { text: `${dir.text}/${file.text}`, dynamic: false }];
			return [...out, file];
		}
		case "curl": {
			const s = scan(argv, vf);
			const out = all(s, "-o", "--output", "-c", "--cookie-jar", "-D", "--dump-header").filter(
				(w) => w.text !== "-",
			);
			return has(s, "-O", "--remote-name") ? [...out, here] : out;
		}
		case "wget": {
			const s = scan(argv, vf);
			const named = all(s, "-O", "--output-document", "-P", "--directory-prefix");
			const out = [...named, ...all(s, "-o", "--output-file", "-a", "--append-output")].filter(
				(w) => w.text !== "-",
			);
			return named.length > 0 ? out : [...out, here];
		}
		case "find": {
			const roots: Word[] = [];
			for (const w of argv.slice(1)) {
				if (w.text.startsWith("-") || w.text === "(" || w.text === "!") break;
				roots.push(w);
			}
			const names = argv.map((w) => w.text);
			const writes = names.includes("-delete") || execWrites(argv);
			const files = argv.flatMap((w, i) =>
				/^-f(?:print0?|printf|ls)$/.test(w.text) && argv[i + 1] ? [argv[i + 1] as Word] : [],
			);
			return [...files, ...(writes ? (roots.length > 0 ? roots : [here]) : [])];
		}
		case "xargs": {
			let k = 1;
			while (k < argv.length && argv[k]?.text.startsWith("-"))
				k += VALUE_FLAGS.xargs?.includes(argv[k]?.text ?? "") ? 2 : 1;
			const inner = argv.slice(k);
			return inner.length > 0 &&
				forVerb(base(inner[0]), inner).length + (ALL_OPERANDS.has(base(inner[0])) ? 1 : 0) > 0
				? [unknown]
				: [];
		}
		default:
			return [];
	}
}

/** True when a `find` carries `-exec`/`-execdir`/`-ok`/`-okdir CMD ... ;|+` whose CMD is a write command. */
function execWrites(argv: Word[]): boolean {
	for (let i = 0; i < argv.length; i++) {
		if (!/^-(?:exec|execdir|ok|okdir)$/.test(argv[i]?.text ?? "")) continue;
		const end = argv.findIndex(
			(w, j) => j > i && (w.text === ";" || w.text === "+" || w.text === "\\;"),
		);
		const inner = argv.slice(i + 1, end < 0 ? undefined : end);
		const verb = base(inner[0]);
		if (
			inner.length > 0 &&
			(ALL_OPERANDS.has(verb) ||
				forVerb(verb, [...inner, { text: "{}", dynamic: false }]).length > 0)
		)
			return true;
	}
	return false;
}

/** Every word this simple command would write, remove, truncate or create. A dynamic word is returned as is. */
export function writeDestinations(seg: Segment): Destination[] {
	const out: Destination[] = seg.redirects.map((word) => ({ word, verb: ">" }));
	const head = seg.argv[0];
	if (head === undefined) return out;
	const verb = base(head);
	for (const word of forVerb(verb, seg.argv)) out.push({ word, verb });
	return out;
}

/** The archive extraction this command performs, if any. */
export function extraction(seg: Segment): Extraction | null {
	const head = seg.argv[0];
	if (head === undefined) return null;
	const verb = base(head);
	if (verb === "tar" || verb === "bsdtar" || verb === "gtar") {
		const words = seg.argv.slice(1);
		const mode = words[0] && !words[0].text.startsWith("-") ? words[0] : undefined;
		const s = scan(seg.argv, VALUE_FLAGS.tar ?? []);
		const extract =
			has(s, "-x", "--extract", "--get") || (mode !== undefined && mode.text.includes("x"));
		if (!extract) return null;
		let archive = first(s, "-f", "--file");
		if (!archive && mode !== undefined && /f/.test(mode.text)) archive = words[1];
		return {
			verb,
			archive: archive === undefined || archive.text === "-" ? null : archive,
			dest: first(s, "-C", "--directory") ?? null,
		};
	}
	if (verb === "unzip") {
		const s = scan(seg.argv, VALUE_FLAGS.unzip ?? []);
		if (has(s, "-l", "-t", "-v", "-Z", "-z")) return null;
		return { verb, archive: s.operands[0] ?? null, dest: first(s, "-d") ?? null };
	}
	if (verb === "7z" || verb === "7za" || verb === "7zr") {
		const sub = seg.argv[1]?.text;
		if (sub !== "x" && sub !== "e") return null;
		const archive = seg.argv.slice(2).find((w) => !w.text.startsWith("-"));
		const o = seg.argv.find((w) => w.text.startsWith("-o") && w.text.length > 2);
		return {
			verb,
			archive: archive ?? null,
			dest: o ? { text: o.text.slice(2), dynamic: o.dynamic } : null,
		};
	}
	if (verb === "cpio") {
		const s = scan(seg.argv, VALUE_FLAGS.cpio ?? []);
		if (!has(s, "-i", "--extract")) return null;
		return { verb, archive: first(s, "-I") ?? null, dest: first(s, "-D", "--directory") ?? null };
	}
	return null;
}
