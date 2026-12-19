import { isAbsolute, resolve } from "node:path";
import type { Segment, ShellContext, Word } from "./types.ts";

const WRAPPERS = new Set(["sudo", "env", "command", "exec", "nohup", "time", "nice", "builtin"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const MAX_DEPTH = 3;

interface State {
	/** Directory relative words resolve against; null once a dynamic `cd` made it unknowable. */
	base: string | null;
	/** Variables set earlier in this command line; null means set to a dynamic value. */
	env: Map<string, string | null>;
	dirs: (string | null)[];
}

const copy = (st: State): State => ({ base: st.base, env: new Map(st.env), dirs: [...st.dirs] });

/**
 * Split a command line into simple commands for the write guard. Reads text only: no variable is looked up on disk or in the process
 * environment beyond HOME and PWD, so the answer cannot go stale between check and run. Never throws.
 */
export function parseSegments(command: string, ctx: ShellContext): Segment[] {
	const out: Segment[] = [];
	try {
		run(command, ctx, { base: ctx.cwd, env: new Map(), dirs: [] }, out, 0);
	} catch {
		// best effort: whatever was parsed so far stands
	}
	return out;
}

function stripWrappers(words: Word[]): Word[] {
	let w = words;
	for (;;) {
		const head = (w[0]?.text ?? "").split("/").pop() ?? "";
		if (!WRAPPERS.has(head)) return w;
		let k = 1;
		const flag = (x: Word | undefined): boolean => x !== undefined && x.text.startsWith("-");
		if (head === "env") {
			while (k < w.length && (flag(w[k]) || ASSIGN.test(w[k]?.text ?? ""))) {
				if (/^-[uCS]$/.test(w[k]?.text ?? "")) k++;
				k++;
			}
		} else if (head === "sudo") {
			while (flag(w[k])) k += /^-[ugCpDhrRtT]$/.test(w[k]?.text ?? "") ? 2 : 1;
		} else if (head === "nice") {
			while (flag(w[k])) k += w[k]?.text === "-n" ? 2 : 1;
		} else {
			while (flag(w[k])) k++;
		}
		w = w.slice(k);
	}
}

function run(src: string, ctx: ShellContext, st: State, out: Segment[], depth: number): void {
	if (depth > MAX_DEPTH) return;
	const n = src.length;
	let i = 0;
	let words: Word[] = [];
	let redirects: Word[] = [];
	let pending: "out" | "skip" | "heredoc" | "dup" | null = null;
	let heredocStrip = false;
	const heredocs: { delim: string; strip: boolean }[] = [];
	const groups: State[] = [];

	const lookup = (name: string): string | null => {
		if (st.env.has(name)) return st.env.get(name) ?? null;
		if (name === "HOME") return ctx.home;
		if (name === "PWD") return st.base;
		return null;
	};

	/** Index just past the `)` matching an already-consumed `(`, skipping quotes. */
	const closeParen = (from: number): number => {
		let d = 1;
		for (let k = from; k < n; k++) {
			const c = src[k];
			if (c === "\\") k++;
			else if (c === "'") k = src.indexOf("'", k + 1) < 0 ? n : src.indexOf("'", k + 1);
			else if (c === '"') {
				for (k++; k < n && src[k] !== '"'; k++) if (src[k] === "\\") k++;
			} else if (c === "(") d++;
			else if (c === ")" && --d === 0) return k + 1;
		}
		return n;
	};

	/** Expand one `$...` or backtick at `i`; advances `i`. */
	const expansion = (): { text: string; dynamic: boolean } => {
		if (src[i] === "`") {
			let j = i + 1;
			while (j < n && src[j] !== "`") j += src[j] === "\\" ? 2 : 1;
			run(src.slice(i + 1, j).replace(/\\`/g, "`"), ctx, copy(st), out, depth + 1);
			i = Math.min(j + 1, n);
			return { text: "", dynamic: true };
		}
		const next = src[i + 1] ?? "";
		if (next === "(") {
			if (src[i + 2] === "(") {
				i = closeParen(i + 2);
				return { text: "", dynamic: true };
			}
			const end = closeParen(i + 2);
			run(src.slice(i + 2, end - 1), ctx, copy(st), out, depth + 1);
			i = end;
			return { text: "", dynamic: true };
		}
		if (next === "{") {
			const close = src.indexOf("}", i + 2);
			const body = src.slice(i + 2, close < 0 ? n : close);
			i = close < 0 ? n : close + 1;
			const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)(.*))?$/s.exec(body);
			const value = m?.[1] === undefined ? null : lookup(m[1]);
			if (value === null || (m?.[2] !== undefined && value === ""))
				return { text: body, dynamic: true };
			return { text: value, dynamic: false };
		}
		if (next === "'") {
			let j = i + 2;
			while (j < n && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
			const text = src.slice(i + 2, j);
			i = Math.min(j + 1, n);
			return { text, dynamic: true };
		}
		const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i + 1))?.[0];
		if (name !== undefined) {
			i += 1 + name.length;
			const value = lookup(name);
			return value === null ? { text: `$${name}`, dynamic: true } : { text: value, dynamic: false };
		}
		if (/[0-9?@*#!$-]/.test(next)) {
			i += 2;
			return { text: `$${next}`, dynamic: true };
		}
		i++;
		return { text: "$", dynamic: false };
	};

	const readWord = (): Word => {
		let text = "";
		let dynamic = false;
		if (src[i] === "~" && (i + 1 >= n || /[/\s;&|)]/.test(src[i + 1] ?? ""))) {
			text = ctx.home;
			i++;
		}
		while (i < n) {
			const c = src[i] ?? "";
			if (/\s/.test(c) || ";&|()<>".includes(c)) break;
			if (c === "\\") {
				if (src[i + 1] !== "\n") text += src[i + 1] ?? "";
				i += 2;
			} else if (c === "'") {
				const j = src.indexOf("'", i + 1);
				text += src.slice(i + 1, j < 0 ? n : j);
				i = j < 0 ? n : j + 1;
			} else if (c === '"') {
				i++;
				while (i < n && src[i] !== '"') {
					if (src[i] === "$" || src[i] === "`") {
						const r = expansion();
						text += r.text;
						dynamic ||= r.dynamic;
					} else if (src[i] === "\\" && i + 1 < n) {
						const d = src[i + 1] ?? "";
						text += d === "\n" ? "" : '$`"\\'.includes(d) ? d : `\\${d}`;
						i += 2;
					} else text += src[i++];
				}
				i++;
			} else if (c === "$" || c === "`") {
				const r = expansion();
				text += r.text;
				dynamic ||= r.dynamic;
			} else {
				text += c;
				i++;
			}
		}
		return { text, dynamic };
	};

	const applyDir = (cmd: string, w: Word[]): void => {
		if (cmd === "popd") {
			st.base = st.dirs.length > 0 ? (st.dirs.pop() ?? null) : null;
			return;
		}
		const operand = w.slice(1).find((x) => x.dynamic || !x.text.startsWith("-") || x.text === "-");
		let target: string | null;
		if (operand === undefined) target = cmd === "cd" ? ctx.home : null;
		else if (operand.dynamic || operand.text === "-") target = null;
		else if (st.base !== null) target = resolve(st.base, operand.text);
		else target = isAbsolute(operand.text) ? resolve(operand.text) : null;
		if (cmd === "pushd") st.dirs.push(st.base);
		st.base = target;
	};

	/** End the current simple command. `carry`: its `cd` and assignments persist (not true of pipeline and background commands). */
	const finish = (carry: boolean): void => {
		const startBase = st.base;
		let w = words;
		const r = redirects;
		words = [];
		redirects = [];
		const assigns: Word[] = [];
		while (w.length > 0 && ASSIGN.test(w[0]?.text ?? "")) assigns.push(w.shift() as Word);
		w = stripWrappers(w);
		if (w.length === 0) {
			if (assigns.length > 0 && carry && r.length === 0) {
				for (const a of assigns) {
					const eq = a.text.indexOf("=");
					st.env.set(
						a.text.slice(0, eq).replace(/\+$/, ""),
						a.dynamic || a.text[eq - 1] === "+" ? null : a.text.slice(eq + 1),
					);
				}
			}
			if (r.length > 0) out.push({ argv: [], redirects: r, base: startBase });
			return;
		}
		out.push({ argv: w, redirects: r, base: startBase });
		const cmd = (w[0]?.text ?? "").split("/").pop() ?? "";
		if (carry && (cmd === "cd" || cmd === "pushd" || cmd === "popd")) applyDir(cmd, w);
		const inner = (text: string): void =>
			run(text, ctx, { base: startBase, env: new Map(st.env), dirs: [] }, out, depth + 1);
		if (SHELLS.has(cmd)) {
			const at = w.findIndex((x) => /^-[a-z]*c[a-z]*$/.test(x.text));
			const code = at >= 0 ? w[at + 1] : undefined;
			if (code !== undefined && !code.dynamic) inner(code.text);
		} else if (cmd === "eval" && w.length > 1 && w.slice(1).every((x) => !x.dynamic)) {
			inner(
				w
					.slice(1)
					.map((x) => x.text)
					.join(" "),
			);
		}
	};

	const heredocBodies = (): void => {
		for (const h of heredocs.splice(0)) {
			while (i < n) {
				let eol = src.indexOf("\n", i);
				if (eol < 0) eol = n;
				const line = src.slice(i, eol);
				i = Math.min(eol + 1, n);
				if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
			}
		}
	};

	while (i < n) {
		const c = src[i] ?? "";
		const c1 = src[i + 1] ?? "";
		if (c === "\n") {
			finish(true);
			i++;
			heredocBodies();
		} else if (c === " " || c === "\t" || c === "\r") i++;
		else if (c === "#") {
			const eol = src.indexOf("\n", i);
			i = eol < 0 ? n : eol;
		} else if (c === ";") {
			finish(true);
			i++;
		} else if (c === "&" && c1 === ">") {
			i += src[i + 2] === ">" ? 3 : 2;
			pending = "out";
		} else if (c === "&") {
			finish(c1 === "&");
			i += c1 === "&" ? 2 : 1;
		} else if (c === "|") {
			finish(c1 === "|");
			i += c1 === "|" || c1 === "&" ? 2 : 1;
		} else if (c === "(") {
			groups.push(copy(st));
			i++;
		} else if (c === ")") {
			finish(true);
			const saved = groups.pop();
			if (saved) Object.assign(st, saved);
			i++;
		} else if (
			c === ">" ||
			c === "<" ||
			(/[0-9]/.test(c) && /^[0-9]+[<>]/.test(src.slice(i, i + 12)))
		) {
			while (/[0-9]/.test(src[i] ?? "")) i++;
			const op = src[i] ?? "";
			const op1 = src[i + 1] ?? "";
			if (op === ">") {
				i += op1 === ">" || op1 === "|" ? 2 : 1;
				if (src[i] === "&") {
					i++;
					pending = "dup";
				} else pending = "out";
			} else if (op1 === "<" && src[i + 2] === "<") {
				i += 3;
				pending = "skip";
			} else if (op1 === "<") {
				heredocStrip = src[i + 2] === "-";
				i += heredocStrip ? 3 : 2;
				pending = "heredoc";
			} else if (op1 === ">") {
				i += 2;
				pending = "out";
			} else {
				i += op1 === "&" ? 2 : 1;
				pending = "skip";
			}
		} else {
			const word = readWord();
			if (word.text === "" && !word.dynamic && i < n && src[i] === c) i++;
			else if (pending === "out") redirects.push(word);
			else if (pending === "dup") {
				if (!/^(?:[0-9]+-?|-)$/.test(word.text)) redirects.push(word);
			} else if (pending === "heredoc") heredocs.push({ delim: word.text, strip: heredocStrip });
			else if (pending === null && words.length === 0 && (word.text === "{" || word.text === "}")) {
				// reserved brace group markers
			} else if (pending === null) words.push(word);
			pending = null;
		}
	}
	finish(true);
}
