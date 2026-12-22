// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Internal provenance registry (not exported from the router barrel or
 * from classifier.ts): only host wiring that binds a token to an actual
 * backend function/object registers here. A bare id/endpoint/model
 * triple proves nothing: two wrappers over one backend can fabricate
 * distinct triples, so registration requires the backend identity
 * itself (the provider's classify function) and binds one triple per
 * backend; a second registration for the same backend never registers
 * the fabricated triple (F-1).
 */
/**
 * A wrapper closure that merely forwards to another function does not
 * bind that delegate: registering the wrapper would let two wrappers
 * over one backend mint distinct registered triples (F-1). Registration
 * therefore refuses functions that return another function's result —
 * directly, awaited, aliased through a local, destructured-and-rebuilt,
 * spread, or field-picked from a call result — whatever dead statements
 * surround the delegation; the host must register the actual backend
 * function it also installs as `classify`. Fail-closed: unparseable,
 * native, or bound functions cannot prove they are the backend.
 * Returning a freshly constructed outcome (a literal `status:` field)
 * is independent construction, not delegation.
 */
// F-1: the Jev exemption is the genuine adapter's classify identity alone,
// marked only by createJevTierClassifier at build time (internal, never
// barrel-exported). It used to also demand the adapter's source shape, which
// proved nothing the identity does not and broke whenever Bun's transpiler
// inlined a local; no shape a local function can mimic earns it.
const genuineJevClassify = new WeakSet<object>();
export const markGenuineJevClassify = (fn: Function): void => {
	genuineJevClassify.add(fn);
};

const isPureDelegatingFunction = (fn: Function): boolean => {
	try {
		// Own `toString` is attacker-controlled: read the real source via
		// Function.prototype.toString so a benign-looking literal returned
		// by an own toString cannot disguise a delegating wrapper (F-1).
		const src = Function.prototype.toString.call(fn).trim();
		if (src.includes("[native code]")) return true;
		const arrow = src.indexOf("=>");
		let body = "";
		let isExpressionBody = false;
		if (arrow >= 0) {
			const rest = src.slice(arrow + 2).trim();
			if (rest.startsWith("{") && rest.endsWith("}")) body = rest.slice(1, -1);
			else {
				body = rest;
				isExpressionBody = true;
			}
		} else {
			const open = src.indexOf("{");
			if (open < 0) return true;
			body = src.slice(open + 1, src.lastIndexOf("}"));
		}
		// Optional calls (`backend?.()`, `backend.foo?.()`, `backend?.foo()`)
		// and tagged templates (`backend\`...\``) delegate exactly like a
		// plain call, so the call shape must cover `?.` segments/calls and
		// a backtick callee terminator (F-1).
		const callRe =
			/[\w$]+(?:\s*\?\.\s*(?:[\w$]+|\[[^\]]+\])?|\.[\w$]+|\[[^\]]+\])*\s*(?:\?\.\s*)?(?:\(|` )|\[[^\]]+\](?:\s*(?:\?\.\s*(?:[\w$]+|\[[^\]]+\])?|\.[\w$]+|\[[^\]]+\]))*\s*(?:\?\.\s*)?(?:\(|`)|\)+\s*(?:\[[^\]]+\]|\.[\w$]+)*\s*(?:\(|`)/;
		const derived = new Set<string>();
		const idsOf = (s: string): string[] => s.match(/[A-Za-z_$][\w$]*/g) ?? [];
		const pureChain = (s: string): boolean =>
			/^[A-Za-z_$][\w$]*(?:\s*(?:\?\.\s*|\.\s*)[A-Za-z_$][\w$]*|\s*\[[^\]]+\])*\s*$/.test(s.trim());
		// Balanced outer-paren stripping: `(backend)(input)` must not be
		// mangled to `backend)(input` by naive first/last-char slicing.
		const stripOuter = (s: string): string => {
			let r = s.trim().replace(/^await\s+/, "");
			while (r.startsWith("(") && r.endsWith(")")) {
				let depth = 0;
				let wraps = true;
				for (let i = 0; i < r.length; i++) {
					if (r[i] === "(") depth += 1;
					else if (r[i] === ")") {
						depth -= 1;
						if (depth === 0 && i < r.length - 1) {
							wraps = false;
							break;
						}
					}
				}
				if (!wraps || depth !== 0) break;
				r = r
					.slice(1, -1)
					.trim()
					.replace(/^await\s+/, "");
			}
			return r;
		};
		// F-2: RHS capture must span lines while brackets are open, so a
		// backend call wrapped over several lines is still seen whole.
		const extractRhs = (s: string, start: number): string => {
			let depth = 0;
			let i = start;
			while (i < s.length) {
				const c = s[i] as string;
				if (c === "(" || c === "[" || c === "{") depth += 1;
				else if (c === ")" || c === "]" || c === "}") {
					if (depth === 0) break;
					depth -= 1;
				} else if ((c === ";" || c === "\n") && depth === 0) break;
				i += 1;
			}
			return s.slice(start, i);
		};
		const rhsTainted = (rhs: string): boolean =>
			idsOf(rhs).some((id) => derived.has(id)) || callRe.test(rhs);
		const splitTop = (s: string): string[] => {
			const parts: string[] = [];
			let depth = 0;
			let cur = "";
			for (const ch of s) {
				if ("([{".includes(ch)) depth += 1;
				else if (")]}".includes(ch)) depth -= 1;
				if (ch === "," && depth === 0) {
					parts.push(cur);
					cur = "";
				} else cur += ch;
			}
			if (cur.trim() !== "") parts.push(cur);
			return parts;
		};
		const boundNames = (pattern: string): string[] => {
			const out: string[] = [];
			const walk = (p: string): void => {
				const t = p.trim().replace(/^\.\.\./, "");
				if (t === "") return;
				if (t.startsWith("{") || t.startsWith("[")) {
					const close = t.startsWith("{") ? "}" : "]";
					let depth = 0;
					let end = -1;
					for (let i = 0; i < t.length; i++) {
						if (t[i] === t[0]) depth += 1;
						else if (t[i] === close) {
							depth -= 1;
							if (depth === 0) {
								end = i;
								break;
							}
						}
					}
					const inner = end > 0 ? t.slice(1, end) : t.slice(1);
					for (const part of splitTop(inner)) walk(part);
					return;
				}
				let depth = 0;
				let colon = -1;
				for (let i = 0; i < t.length; i++) {
					const c = t[i] as string;
					if ("([{".includes(c)) depth += 1;
					else if (")]}".includes(c)) depth -= 1;
					else if (c === ":" && depth === 0) {
						colon = i;
						break;
					}
				}
				if (colon >= 0) {
					walk(t.slice(colon + 1));
					return;
				}
				const name = (t.split("=")[0] ?? "").trim();
				if (/^[A-Za-z_$][\w$]*$/.test(name)) out.push(name);
			};
			for (const part of splitTop(pattern)) walk(part);
			return out;
		};
		const balancedInner = (s: string, start: number): [string, number] | undefined => {
			const open = s[start] as string;
			const close = open === "{" ? "}" : "]";
			let depth = 0;
			for (let i = start; i < s.length; i++) {
				if (s[i] === open) depth += 1;
				else if (s[i] === close) {
					depth -= 1;
					if (depth === 0) return [s.slice(start + 1, i), i];
				}
			}
			return undefined;
		};
		const aliasPairs: Array<[string, string]> = [];
		{
			const seenPairs = new Set<string>();
			const addPair = (l: string, r: string): void => {
				if (l === r) return;
				const k = `${l}=${r}`;
				if (seenPairs.has(k)) return;
				seenPairs.add(k);
				aliasPairs.push([l, r]);
			};
			for (const stmt of body.split(";")) {
				const m = stmt
					.trim()
					.match(
						/^(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)(?:\s*:\s*[^=\n]+?)?\s*=(?![=>])\s*(?:await\s+)?\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*$/,
					);
				if (m) addPair(m[1] as string, m[2] as string);
			}
			for (const decl of body.matchAll(
				/(?:(?:const|let|var)\s+|(?<![\w$]))([A-Za-z_$][\w$]*)\s*=(?![=>])\s*\(*\s*(?:await\s+)?([A-Za-z_$][\w$]*)\s*\)*\s*(?:[,;\n]|$)/g,
			)) {
				addPair(decl[1] as string, decl[2] as string);
			}
			// F-2: container-routed alias — `const b=[a][0]`, `const b={arr:a}.arr`,
			// `const o={arr:a}`, `const b=o.arr`: lhs aliases the sole value
			// identifier (property keys/access names excluded), so mutating
			// lhs derives that identifier too.
			const containerAlias = (rhs: string): string | undefined => {
				// F-2: a field pick off an `.answers` envelope is not a
				// same-object alias, so it pairs with nothing here.
				if (/\banswers\b/.test(rhs) || /\[\s*['"]answers['"]\s*\]/.test(rhs)) return undefined;
				const s = stripOuter(rhs.trim());
				const valueIds = [...s.matchAll(/[A-Za-z_$][\w$]*/g)]
					.filter((m) => s[(m.index ?? 0) + m[0].length] !== ":" && s[(m.index ?? 0) - 1] !== ".")
					.map((m) => m[0] as string);
				if (/^\s*[\[{]/.test(s) && !callRe.test(s)) {
					const uniq = [...new Set(valueIds)];
					return uniq.length === 1 ? uniq[0] : undefined;
				}
				if (pureChain(s) && !callRe.test(s)) return valueIds[0];
				// F-5: sole-value-id RHS of any other call-free shape
				// (`a || a`, `cond ? a : a` with one repeated id, `!a`):
				// lhs derives from that sole identifier.
				if (!callRe.test(s)) {
					const uniq = [
						...new Set(
							valueIds.filter(
								(w) =>
									![
										"await",
										"typeof",
										"void",
										"new",
										"in",
										"of",
										"true",
										"false",
										"null",
										"undefined",
									].includes(w),
							),
						),
					];
					return uniq.length === 1 ? uniq[0] : undefined;
				}
				return undefined;
			};
			for (const decl of body.matchAll(
				/(?:(?:const|let|var)\s+|(?<![\w$]))([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g,
			)) {
				const aliased = containerAlias(extractRhs(body, (decl.index ?? 0) + decl[0].length));
				if (aliased) addPair(decl[1] as string, aliased);
			}
			// F-5: destructured alias (`const [b] = [a]`, `const {p: b} = o`)
			// and for-of alias (`for (const b of [a])`) pair each bound
			// name with the RHS sole value identifier.
			for (const m of body.matchAll(/(?:(?:const|let|var)\s*|(?<![\w$]))([[{])/g)) {
				const start = (m.index ?? 0) + m[0].length - 1;
				const bal = balancedInner(body, start);
				if (!bal) continue;
				const after = body.slice(bal[1] + 1);
				const eq = after.match(/^\s*=(?![=>])\s*/);
				if (!eq) continue;
				const aliased = containerAlias(extractRhs(body, bal[1] + 1 + eq[0].length));
				if (!aliased) continue;
				for (const n of boundNames(body.slice(start, bal[1] + 1))) addPair(n, aliased);
			}
			for (const m of body.matchAll(/\bfor\b[\s\S]{0,24}?\(/g)) {
				const open = (m.index ?? 0) + m[0].length - 1;
				let depth = 0;
				let endParen = -1;
				for (let i = open; i < body.length; i++) {
					if (body[i] === "(") depth += 1;
					else if (body[i] === ")") {
						depth -= 1;
						if (depth === 0) {
							endParen = i;
							break;
						}
					}
				}
				if (endParen < 0) continue;
				const hm = body
					.slice(open + 1, endParen)
					.match(
						/^\s*(?:(?:const|let|var)\s+)?(\{[\s\S]*\}|\[[\s\S]*\]|[A-Za-z_$][\w$]*)\s+(?:of|in)\s+([\s\S]*)$/,
					);
				if (!hm) continue;
				const aliased = containerAlias(hm[2] as string);
				if (!aliased) continue;
				const pat = hm[1] as string;
				for (const n of pat.startsWith("{") || pat.startsWith("[") ? boundNames(pat) : [pat])
					addPair(n, aliased);
			}
		}
		// F-5: every locally bound name (declarations, assignment targets,
		// destructuring/for bindings) — the blanket alias fallback below
		// derives these when a tainted mutation targets any one of them,
		// since any could be the aliased container the return reads.
		// F-1: setter parameters: a tainted store through a setter
		// (`holder.v = await backend(x)` where holder's literal setter
		// pushes its param into a captured array) taints the param, so
		// the setter body's mutation derives the captured receiver.
		const setterParams = new Set<string>();
		for (const m of body.matchAll(
			/\bset\s+(?:[A-Za-z_$][\w$]*|['"`][^'"`]+['"`]|\[[^\]]+\])\s*\(\s*([A-Za-z_$][\w$]*)/g,
		))
			setterParams.add(m[1] as string);
		for (const m of body.matchAll(
			/\bset\s*:\s*(?:async\s+)?(?:function\s*)?\(?\s*([A-Za-z_$][\w$]*)/g,
		))
			setterParams.add(m[1] as string);
		const boundLocals = new Set<string>();
		for (const decl of body.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g))
			boundLocals.add(decl[1] as string);
		for (const decl of body.matchAll(
			/(?<![\w$])([A-Za-z_$][\w$]*)(?:\s*(?:\.[\w$]+|\[[^\]]+\]))*\s*=(?![=>])/g,
		))
			boundLocals.add(decl[1] as string);
		for (const m of body.matchAll(/(?:(?:const|let|var)\s*|(?<![\w$]))([[{])/g)) {
			const start = (m.index ?? 0) + m[0].length - 1;
			const bal = balancedInner(body, start);
			if (!bal) continue;
			const after = body.slice(bal[1] + 1);
			if (!/^\s*=(?![=>])/.test(after) && !/^\s+(?:of|in)\b/.test(after)) continue;
			for (const n of boundNames(body.slice(start, bal[1] + 1))) boundLocals.add(n);
		}
		for (let iter = 0; iter < 25; iter++) {
			const beforeCount = derived.size;
			// F-2: RHS capture spans lines while brackets are open (extractRhs),
			// never a first-line `[^\n;]+`: a truncated RHS would hide a call.
			for (const decl of body.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g)) {
				const rhs = extractRhs(body, (decl.index ?? 0) + decl[0].length).trim();
				if (rhsTainted(rhs)) derived.add(decl[1] as string);
			}
			for (const decl of body.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*/g)) {
				const rhs = extractRhs(body, (decl.index ?? 0) + decl[0].length).trim();
				if (!derived.has(rhs) && !callRe.test(rhs)) continue;
				for (const part of (decl[1] as string).split(",")) {
					const name = part
						.split(/[:=]/)
						.map((s) => s.trim())
						.filter(Boolean)
						.pop();
					if (name) derived.add(name);
				}
			}
			// F-2: array destructuring derives each bound element like object
			// destructuring: `const [r] = [await backend(x)]` (call anywhere in
			// the RHS array) or `const [r] = derivedArray` derives r, so a
			// later `return r` is delegation even though r's own RHS has no call.
			const arrayBoundNames = (pattern: string): string[] =>
				pattern
					.split(",")
					.map((part) => {
						const head =
							part
								.trim()
								.replace(/^\.\.\./, "")
								.split("=")[0]
								?.trim() ?? "";
						const m = head.match(/[A-Za-z_$][\w$]*\s*$/);
						return m ? m[0].trim() : "";
					})
					.filter(Boolean);
			for (const decl of body.matchAll(/(?:const|let|var)\s*\[([^\]]*)\]\s*=\s*/g)) {
				const rhs = extractRhs(body, (decl.index ?? 0) + decl[0].length).trim();
				const rhsDerived = (rhs.match(/[A-Za-z_$][\w$]*/g) ?? []).some((id) => derived.has(id));
				if (!rhsDerived && !callRe.test(rhs)) continue;
				for (const name of arrayBoundNames(decl[1] as string)) derived.add(name);
			}
			// F-2: bare array assignment `[r] = [await backend(x)]` derives r
			// the same way (the plain-assignment shape below cannot see the
			// bracketed target).
			for (const decl of body.matchAll(/(?<![\w$])\[([^\]]+)\]\s*=(?![=>])\s*/g)) {
				const rhs = extractRhs(body, (decl.index ?? 0) + decl[0].length).trim();
				const rhsDerived = (rhs.match(/[A-Za-z_$][\w$]*/g) ?? []).some((id) => derived.has(id));
				if (!rhsDerived && !callRe.test(rhs)) continue;
				for (const name of arrayBoundNames(decl[1] as string)) derived.add(name);
			}
			// Nested/bare destructuring (F-2): balanced scan binds nested
			// patterns the flat regexes above stop at (`[[r]]`, `{answers:{tier}}`).
			for (const m of body.matchAll(/(?:(?:const|let|var)\s*|(?<![\w$]))([[{])/g)) {
				const start = (m.index ?? 0) + m[0].length - 1;
				const bal = balancedInner(body, start);
				if (!bal) continue;
				const [, endIdx] = bal;
				const after = body.slice(endIdx + 1);
				const eq = after.match(/^\s*=(?![=>])\s*/);
				if (!eq) continue;
				const rhs = extractRhs(body, endIdx + 1 + eq[0].length).trim();
				const names = boundNames(body.slice(start, endIdx + 1));
				if (rhsTainted(rhs)) for (const n of names) derived.add(n);
			}
			// Plain assignments (F-1): `let r; r = await backend(x); return r`
			// derives r exactly like a declaration init does. Computed/member
			// stores (`a[0] = await backend(x); return a[0]`) derive the base.
			for (const decl of body.matchAll(
				/(?<![\w$])([A-Za-z_$][\w$]*)(?:\s*(?:\.[\w$]+|\[[^\]]+\]))*\s*=(?![=>])\s*/g,
			)) {
				const rhs = extractRhs(body, (decl.index ?? 0) + decl[0].length).trim();
				if (rhsTainted(rhs)) derived.add(decl[1] as string);
				// F-1 setter-mediated: member store through a literal setter
				// taints the setter param, deriving the captured receiver.
				if (
					setterParams.size > 0 &&
					/(?:\.[\w$]+|\[[^\]]+\])\s*=(?![=>])/.test(decl[0]) &&
					rhsTainted(rhs)
				)
					for (const p of setterParams) derived.add(p);
			}
			if (setterParams.size > 0 && /\bReflect\s*\.\s*set\s*\(/.test(body) && rhsTainted(body))
				for (const p of setterParams) derived.add(p);
			// F-1: mutation stores derive the receiver base:
			// `const a=[]; a.push(await backend(x)); return a[0]`, including
			// computed-member `a['push'](await backend(x))` and a mutator
			// name held in a local (`const m = 'push'; a[m](...)`).
			let taintedMutation = false;
			// F-2 (round-21): a mutator name may be built by string-literal
			// concatenation (`a['pu'+'sh']`, `const m='pu'+'sh'; a[m](...)`),
			// not only a lone literal — evaluate literal/identifier concat
			// chains (nothing else) to recover the name.
			const evalStringConcat = (expr: string, vars: Map<string, string>): string | undefined => {
				const toks = [
					...expr.matchAll(
						/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|[A-Za-z_$][\w$]*|\+|\(|\)|\s+/g,
					),
				].map((m) => m[0]);
				if (
					toks.join("") !== expr.replace(/\s+/g, " ").trim().replace(/ /g, "") &&
					toks.map((t) => t.trim()).join("") !== expr.replace(/\s+/g, "")
				)
					return undefined;
				let out = "";
				for (const t of toks) {
					const lit = t.match(/^'(.*)'$|^"(.*)"$|^`(.*)`$/s);
					if (lit) {
						const v = lit[1] ?? lit[2] ?? lit[3] ?? "";
						if (v.includes("${")) return undefined;
						out += v;
					} else if (/^[A-Za-z_$][\w$]*$/.test(t)) {
						const v = vars.get(t);
						if (v === undefined) return undefined;
						out += v;
					} else if (!/^[\s+()]+$/.test(t)) return undefined;
				}
				return out;
			};
			const stringVars = new Map<string, string>();
			const mutatorStringVars = new Map<string, string>();
			for (let pass = 0; pass < 3; pass++) {
				for (const decl of body.matchAll(
					/(?:(?:const|let|var)\s+|(?<![\w$]))([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g,
				)) {
					const v = evalStringConcat(
						extractRhs(body, (decl.index ?? 0) + decl[0].length).trim(),
						stringVars,
					);
					if (v !== undefined) {
						stringVars.set(decl[1] as string, v);
						if (
							/^(?:push|unshift|splice|add|addAll|set|append|insert|prepend|fill|sort|reverse|shift|pop|copyWithin|clear|delete|put|putAll|merge|extend|truncate|assign)$/.test(
								v,
							)
						)
							mutatorStringVars.set(decl[1] as string, v);
					}
				}
			}
			const mutatorVars = [...mutatorStringVars.keys()];
			const dynMutRe =
				mutatorVars.length > 0
					? new RegExp(
							`^\\s*([A-Za-z_$][\\w$]*)(?:\\s*(?:\\?\\.)?\\s*(?:\\.[\\w$]+|\\[[^\\]]+\\]))*?\\s*(?:\\?\\.\\s*)?\\[\\s*(?:${mutatorVars.join("|")})\\s*\\]\\s*(?:\\?\\.\\s*)?\\(([\\s\\S]*)$`,
						)
					: undefined;
			// F-3: extracted/bound mutators (`const p=a['push'].bind(a); p(x)`,
			// `const push=a.push; push.call(a,x)`, `Reflect.apply(Array.prototype.push,a,[x])`)
			// mutate the receiver exactly like a direct `a.push(x)`.
			const MUT =
				"(?:push|unshift|splice|add|addAll|set|append|insert|prepend|fill|sort|reverse|shift|pop|copyWithin|clear|delete|put|putAll|merge|extend|truncate|assign)";
			const extractedMutators = new Map<string, string | undefined>();
			for (const decl of body.matchAll(
				/(?:(?:const|let|var)\s+|(?<![\w$]))([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g,
			)) {
				const rhs = extractRhs(body, (decl.index ?? 0) + decl[0].length);
				const mm = rhs.match(
					new RegExp(
						`^\\s*(?:await\\s+)?\\(?\\s*([A-Za-z_$][\\w$]*)\\s*(?:\\?\\.\\s*${MUT}\\b|\\[\\s*['"\`]\\s*${MUT}\\s*['"\`]\\s*\\]|\\.prototype\\.${MUT}\\b)`,
					),
				);
				const isMut =
					mm !== null ||
					new RegExp(`\\.${MUT}\\s*(?:\\?\\.\\s*)?\\.bind\\s*\\(`).test(rhs) ||
					new RegExp(`\\[\\s*['"\`]${MUT}['"\`]\\s*\\]\\s*(?:\\?\\.\\s*)?\\.bind\\s*\\(`).test(
						rhs,
					) ||
					new RegExp(`prototype\\.${MUT}\\b`).test(rhs);
				if (isMut)
					extractedMutators.set(
						decl[1] as string,
						mm && mm[1] !== "Array" ? (mm[1] as string) : undefined,
					);
			}
			// F-1: extracted mutators bound through any shape — destructured
			// (`const [p] = [a.push]`, `const {push: p} = a`), wrapped
			// (`const p = [a.push][0]`, `const p = a?.push`), or computed
			// (`const p = a[m]` with m a mutator-name string var): every bound
			// name whose RHS carries a mutator access is the same mutator, so
			// a later direct call through it mutates the receiver. Without
			// this, `p` lands in boundLocals (destructuring scan) but never
			// in extractedMutators, the direct-call fallback required an
			// unbound callee, and the mutation was missed entirely.
			{
				const mutAccessRe = new RegExp(
					`([A-Za-z_$][\\w$]*)\\s*(?:\\?\\.\\s*${MUT}\\b|\\[\\s*['"\`]\\s*${MUT}\\s*['"\`]\\s*\\]|\\.prototype\\.${MUT}\\b)`,
				);
				const receiverOf = (rhs: string): string | undefined => {
					const mm = rhs.match(mutAccessRe);
					if (mm) return mm[1] === "Array" ? undefined : (mm[1] as string);
					const cm = rhs.match(/([A-Za-z_$][\w$]*)\s*\[\s*([^\]]+)\]\s*/);
					if (cm) {
						const nm = evalStringConcat((cm[2] as string).trim(), stringVars);
						if (nm !== undefined && new RegExp(`^(?:${MUT})$`).test(nm)) return cm[1] as string;
					}
					return undefined;
				};
				const rhsHasMutAccess = (rhs: string): boolean =>
					mutAccessRe.test(rhs) ||
					[...rhs.matchAll(/([A-Za-z_$][\w$]*)\s*\[\s*([^\]]+)\]\s*/g)].some((cm) => {
						const nm = evalStringConcat((cm[2] as string).trim(), stringVars);
						return nm !== undefined && new RegExp(`^(?:${MUT})$`).test(nm);
					});
				for (const decl of body.matchAll(
					/(?:(?:const|let|var)\s+|(?<![\w$]))([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g,
				)) {
					const rhs = extractRhs(body, (decl.index ?? 0) + decl[0].length);
					if (rhsHasMutAccess(rhs) && !extractedMutators.has(decl[1] as string)) {
						extractedMutators.set(decl[1] as string, receiverOf(rhs));
					}
				}
				for (const m of body.matchAll(/(?:(?:const|let|var)\s*|(?<![\w$]))([[{])/g)) {
					const start = (m.index ?? 0) + m[0].length - 1;
					const bal = balancedInner(body, start);
					if (!bal) continue;
					const after = body.slice(bal[1] + 1);
					const eq = after.match(/^\s*=(?![=>])\s*/);
					if (!eq && !/^\s+(?:of|in)\b/.test(after)) continue;
					const rhs = eq ? extractRhs(body, bal[1] + 1 + eq[0].length) : "";
					const pattern = body.slice(start, bal[1] + 1);
					const names = boundNames(pattern);
					if (eq && rhsHasMutAccess(rhs)) {
						for (const n of names)
							if (!extractedMutators.has(n)) extractedMutators.set(n, receiverOf(rhs));
					}
					// Object pattern naming the mutator itself (`{push: p}`,
					// `{push}`): p is a mutator extracted from the RHS root.
					if (pattern.startsWith("{") && rhs.trim() !== "") {
						const recv = (rhs.match(/[A-Za-z_$][\w$]*/) ?? [])[0] as string | undefined;
						const inner = pattern.slice(1, -1);
						for (const part of splitTop(inner)) {
							const head = part.split("=")[0] ?? "";
							const prop = (head.split(":")[0] ?? "")
								.trim()
								.replace(/^\.\.\./, "")
								.replace(/^['"`]|['"`]$/g, "");
							if (new RegExp(`^(?:${MUT})$`).test(prop)) {
								for (const n of boundNames(part))
									if (!extractedMutators.has(n)) extractedMutators.set(n, recv);
							}
						}
					}
				}
			}
			const paramRoots = new Set<string>();
			{
				const paramTextP = arrow >= 0 ? src.slice(0, arrow) : src.slice(0, src.indexOf("{"));
				const poP = paramTextP.indexOf("(");
				if (poP >= 0)
					for (const mmP of paramTextP
						.slice(poP + 1, Math.max(poP + 1, paramTextP.lastIndexOf(")")))
						.matchAll(/[A-Za-z_$][\w$]*/g))
						paramRoots.add(mmP[0]);
				else {
					const mmP = paramTextP.trim().match(/([A-Za-z_$][\w$]*)$/);
					if (mmP) paramRoots.add(mmP[1] as string);
				}
			}
			// F-2: propagate extracted-mutator identity through aliases
			// (`const p=a.push; const q=p; q(await backend(x))`): q is the
			// same mutator as p (same receiver), so a direct q(...) call
			// mutates the receiver exactly like p(...).
			for (let iter = 0; iter < aliasPairs.length + 1; iter++) {
				let changed = false;
				for (const [lhs, rhsId] of aliasPairs) {
					if (extractedMutators.has(lhs) && !extractedMutators.has(rhsId)) {
						extractedMutators.set(rhsId, extractedMutators.get(lhs));
						changed = true;
					}
					if (extractedMutators.has(rhsId) && !extractedMutators.has(lhs)) {
						extractedMutators.set(lhs, extractedMutators.get(rhsId));
						changed = true;
					}
				}
				if (!changed) break;
			}
			const mutTainted = (args: string): boolean =>
				(args.match(/[A-Za-z_$][\w$]*/g) ?? []).some((id) => derived.has(id)) || callRe.test(args);
			// F-3: free variables (factory-closure mutators/aliases and
			// string fragments bound outside this body) are unknown
			// callees — a tainted call through one, or through a local
			// aliased from one, is a potential mutation of its receiver.
			const freeIds = new Set<string>();
			const aliasFreeRoots = new Set<string>();
			{
				const paramTextF = arrow >= 0 ? src.slice(0, arrow) : src.slice(0, src.indexOf("{"));
				const paramsF = new Set<string>();
				const poF = paramTextF.indexOf("(");
				if (poF >= 0)
					for (const m of paramTextF
						.slice(poF + 1, Math.max(poF + 1, paramTextF.lastIndexOf(")")))
						.matchAll(/[A-Za-z_$][\w$]*/g))
						paramsF.add(m[0]);
				else {
					const m = paramTextF.trim().match(/([A-Za-z_$][\w$]*)$/);
					if (m) paramsF.add(m[1] as string);
				}
				const GLOBALS_F = new Set([
					"await",
					"async",
					"return",
					"const",
					"let",
					"var",
					"if",
					"else",
					"for",
					"of",
					"in",
					"new",
					"typeof",
					"void",
					"Array",
					"Object",
					"Reflect",
					"Promise",
					"Math",
					"JSON",
					"String",
					"Number",
					"Boolean",
					"Error",
					"console",
					"setTimeout",
					"setInterval",
					"clearTimeout",
					"clearInterval",
					"undefined",
					"null",
					"true",
					"false",
					"this",
					"function",
					"yield",
					"delete",
					"instanceof",
					"switch",
					"case",
					"break",
					"continue",
					"do",
					"while",
					"try",
					"catch",
					"finally",
					"throw",
					"class",
					"extends",
					"super",
					"static",
					"get",
					"set",
					"arguments",
					"globalThis",
					"Infinity",
					"NaN",
				]);
				for (const m of body.matchAll(/[A-Za-z_$][\w$]*/g)) {
					const idx = m.index ?? 0;
					const id = m[0];
					if (body[idx - 1] === "." || paramsF.has(id) || boundLocals.has(id) || GLOBALS_F.has(id))
						continue;
					if (body.slice(idx + id.length).match(/^\s*:/) && /[{,\n]\s*$/.test(body.slice(0, idx)))
						continue;
					freeIds.add(id);
				}
				for (let iterF = 0; iterF < 10; iterF++) {
					let chF = false;
					for (const [l, rId] of aliasPairs) {
						if (
							(freeIds.has(rId) || aliasFreeRoots.has(rId)) &&
							!aliasFreeRoots.has(l) &&
							!freeIds.has(l)
						) {
							aliasFreeRoots.add(l);
							chF = true;
						}
						if (
							(freeIds.has(l) || aliasFreeRoots.has(l)) &&
							!aliasFreeRoots.has(rId) &&
							!freeIds.has(rId)
						) {
							aliasFreeRoots.add(rId);
							chF = true;
						}
					}
					if (!chF) break;
				}
			}
			const rootIdOf = (s: string): string => (s.match(/[A-Za-z_$][\w$]*/) ?? [""])[0] ?? "";
			const freeOrAlias = (id: string): boolean => freeIds.has(id) || aliasFreeRoots.has(id);
			for (let stmt of body.split(";")) {
				// F-2: block-wrapped mutations (`{ a.push(await backend(x)); }`)
				// must not hide behind a leading brace — strip block openers so
				// the anchored patterns below see the statement-initial call.
				stmt = stmt.trim().replace(/^(?:[\s{(]+|await\s+)+/, "");
				const mut =
					stmt.match(
						/^\s*([A-Za-z_$][\w$]*)(?:\s*(?:\?\.)?\s*(?:\.[\w$]+|\[[^\]]+\]))*?\s*(?:(?:\?\.\s*|\.\s*)(?:push|unshift|splice|add|addAll|set|append|insert|prepend|fill|sort|reverse|shift|pop|copyWithin|clear|delete|put|putAll|merge|extend|truncate|assign)|(?:\?\.\s*)?\[\s*['"`]\s*(?:push|unshift|splice|add|addAll|set|append|insert|prepend|fill|sort|reverse|shift|pop|copyWithin|clear|delete|put|putAll|merge|extend|truncate|assign)\s*['"`]\s*\])\s*(?:\?\.\s*)?\(([\s\S]*)$/,
					) ?? (dynMutRe ? stmt.match(dynMutRe) : null);
				if (mut) {
					const args = mut[2] as string;
					if (mutTainted(args)) {
						derived.add(mut[1] as string);
						taintedMutation = true;
					}
					continue;
				}
				const dynStrM = stmt.match(
					/^\s*([A-Za-z_$][\w$]*)(?:\s*(?:\?\.)?\s*(?:\.[\w$]+|\[[^\]]+\]))*?\s*(?:\?\.\s*)?\[\s*((?:'[^']*'|"[^"]*"|`[^`]*`|[^\]'`])+)\s*\]\s*(?:\?\.\s*)?\(([\s\S]*)$/,
				);
				if (dynStrM) {
					const name = evalStringConcat((dynStrM[2] as string).trim(), stringVars);
					if (
						name !== undefined &&
						/^(?:push|unshift|splice|add|addAll|set|append|insert|prepend|fill|sort|reverse|shift|pop|copyWithin|clear|delete|put|putAll|merge|extend|truncate|assign)$/.test(
							name,
						) &&
						mutTainted(dynStrM[3] as string)
					) {
						derived.add(dynStrM[1] as string);
						taintedMutation = true;
					} else if (mutTainted(dynStrM[3] as string)) {
						// F-3/F-7: computed name unresolvable in-body (bound
						// outside) or a non-enumerated method name — any
						// computed call with tainted args may mutate.
						derived.add(dynStrM[1] as string);
						taintedMutation = true;
					}
					continue;
				}
				// F-2: Object.assign(receiver, ...tainted) mutates receiver like push.
				const assignM = stmt.match(
					/\bObject\s*\.\s*assign\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*(?:\?\.)?\s*(?:\.[\w$]+|\[[^\]]+\]))*\s*,([\s\S]*)$/,
				);
				if (assignM) {
					if (mutTainted(assignM[2] as string)) {
						derived.add(assignM[1] as string);
						taintedMutation = true;
					}
					continue;
				}
				const reflectM = stmt.match(
					new RegExp(
						`Reflect\\.apply\\s*\\(\\s*([^,]+),\\s*([A-Za-z_$][\\w$]*)\\s*,\\s*([\\s\\S]*)$`,
					),
				);
				if (
					reflectM &&
					(new RegExp(`\\b${MUT}\\b`).test(reflectM[1] as string) ||
						extractedMutators.has(
							((reflectM[1] as string).match(/[A-Za-z_$][\w$]*/) ?? [])[0] as string,
						) ||
						freeOrAlias(rootIdOf(reflectM[1] as string)))
				) {
					if (mutTainted(reflectM[3] as string)) {
						derived.add(reflectM[2] as string);
						taintedMutation = true;
					}
					continue;
				}
				const callM = stmt.match(
					/([A-Za-z_$][\w$]*(?:\s*(?:\?\.)?\.\s*[A-Za-z_$][\w$]*|\s*\[[^\]]+\])*)\s*\.\s*(?:call|apply)\s*\(\s*([A-Za-z_$][\w$]*)[\s\S]*$/,
				);
				if (
					callM &&
					(new RegExp(`\\b${MUT}\\b`).test(callM[1] as string) ||
						extractedMutators.has((callM[1] as string).trim()) ||
						freeOrAlias(rootIdOf(callM[1] as string)) ||
						[...extractedMutators.keys()].some((v) =>
							new RegExp(`^${v}(?:\\s|\\.|$)`).test((callM[1] as string).trim()),
						))
				) {
					if (
						mutTainted(
							stmt.slice(
								stmt.indexOf(callM[2] as string, (callM[0] as string).length - 1) +
									(callM[2] as string).length,
							),
						)
					) {
						derived.add(callM[2] as string);
						taintedMutation = true;
					}
					continue;
				}
				const boundCall = stmt.match(
					new RegExp(`\\b${MUT}\\b[^;]*\\.bind\\s*\\([^)]*\\)\\s*\\(([\\s\\S]*)$`),
				);
				if (boundCall && mutTainted(boundCall[1] as string)) {
					taintedMutation = true;
					continue;
				}
				const freeBindM = stmt.match(
					/^\s*([A-Za-z_$][\w$]*)(?:\s*(?:\?\.)?\s*(?:\.[\w$]+|\[[^\]]+\]))*?\s*(?:\?\.\s*)?\.bind\s*\([^)]*\)\s*(?:\?\.\s*)?\(([\s\S]*)$/,
				);
				if (
					freeBindM &&
					(freeOrAlias(freeBindM[1] as string) || extractedMutators.has(freeBindM[1] as string)) &&
					mutTainted(freeBindM[2] as string)
				) {
					const recvF = extractedMutators.get(freeBindM[1] as string);
					if (recvF) derived.add(recvF);
					taintedMutation = true;
					continue;
				}
				const directM = stmt.match(/^\s*([A-Za-z_$][\w$]*)\s*(?:\?\.\s*)?\(([\s\S]*)$/);
				if (
					directM &&
					extractedMutators.has(directM[1] as string) &&
					mutTainted(directM[2] as string)
				) {
					const recv = extractedMutators.get(directM[1] as string);
					if (recv) derived.add(recv);
					taintedMutation = true;
				} else if (
					directM &&
					![
						"Promise",
						"Array",
						"Object",
						"Reflect",
						"String",
						"Number",
						"Boolean",
						"Error",
						"JSON",
						"Math",
						"Symbol",
						"BigInt",
					].includes(directM[1] as string) &&
					mutTainted(directM[2] as string)
				) {
					// F-1: a statement-initial direct call with tainted args is a
					// potential mutation whatever callee binding shape delivered
					// it (destructured/extracted/local helper/free) — the old
					// unbound-only fallback missed bound extracted mutators.
					taintedMutation = true;
				}
				// F-2 fallbacks: unanchored enumerated mutator calls (control
				// headers/block prefixes), custom method calls on free/param
				// receivers (`holder.mut(await backend(x))` with holder/arr
				// outside this body), computed calls on such receivers, and
				// block-initial extracted-mutator calls (`{ p(...) }`).
				const enumM = stmt.match(
					new RegExp(
						`([A-Za-z_$][\\w$]*)(?:\\s*(?:\\?\\.)?\\s*(?:\\.[\\w$]+|\\[[^\\]]+\\]))*?\\s*(?:(?:\\?\\.\\s*|\\.\\s*)${MUT}|(?:\\?\\.\\s*)?\\[\\s*['"\`]\\s*${MUT}\\s*['"\`]\\s*\\])\\s*(?:\\?\\.\\s*)?\\(([\\s\\S]*)$`,
					),
				);
				if (enumM && mutTainted(enumM[2] as string) && mut?.[1] !== enumM[1]) {
					derived.add(enumM[1] as string);
					taintedMutation = true;
				}
				const methM = stmt.match(
					/([A-Za-z_$][\w$]*)(?:\s*(?:\?\.)?\s*(?:\.[\w$]+|\[[^\]]+\]))*?\s*(?:\?\.\s*|\.\s*)([A-Za-z_$][\w$]*)\s*(?:\?\.\s*)?\(([\s\S]*)$/,
				);
				if (
					methM &&
					(freeOrAlias(methM[1] as string) ||
						paramRoots.has(methM[1] as string) ||
						boundLocals.has(methM[1] as string)) &&
					![
						"then",
						"catch",
						"finally",
						"slice",
						"substring",
						"substr",
						"charAt",
						"charCodeAt",
						"toString",
						"valueOf",
						"toLowerCase",
						"toUpperCase",
						"trim",
						"trimStart",
						"trimEnd",
						"indexOf",
						"lastIndexOf",
						"includes",
						"startsWith",
						"endsWith",
						"padStart",
						"padEnd",
						"repeat",
						"at",
						"bind",
						"call",
						"apply",
					].includes(methM[2] as string) &&
					mutTainted(methM[3] as string)
				) {
					derived.add(methM[1] as string);
					taintedMutation = true;
				}
				const compM = stmt.match(
					/([A-Za-z_$][\w$]*)(?:\s*(?:\?\.)?\s*(?:\.[\w$]+|\[[^\]]+\]))*?\s*\[\s*[^\]]+\]\s*(?:\?\.\s*)?\(([\s\S]*)$/,
				);
				if (
					compM &&
					(freeOrAlias(compM[1] as string) ||
						paramRoots.has(compM[1] as string) ||
						boundLocals.has(compM[1] as string)) &&
					mutTainted(compM[2] as string)
				) {
					derived.add(compM[1] as string);
					taintedMutation = true;
				}
				const blockDirect = stmt.match(/\{\s*([A-Za-z_$][\w$]*)\s*(?:\?\.\s*)?\(([\s\S]*)$/);
				if (
					blockDirect &&
					extractedMutators.has(blockDirect[1] as string) &&
					mutTainted(blockDirect[2] as string)
				) {
					const recvB = extractedMutators.get(blockDirect[1] as string);
					if (recvB) derived.add(recvB);
					taintedMutation = true;
				}
			}
			// F-5: alias-then-mutate via any binding shape: a tainted
			// mutation may target an alias of any bound local, so derive
			// every bound local — returning any of them is delegation.
			if (taintedMutation) {
				for (const n of boundLocals) derived.add(n);
				// F-2 (round-21): free closure variables (factory alias
				// `const b=a` outside the returned classify) may alias the
				// mutated receiver — derive every referenced name not bound
				// in this body (params/globals/properties/keys excluded).
				const paramText = arrow >= 0 ? src.slice(0, arrow) : src.slice(0, src.indexOf("{"));
				const params = new Set<string>();
				const po = paramText.indexOf("(");
				if (po >= 0)
					for (const m of paramText
						.slice(po + 1, Math.max(po + 1, paramText.lastIndexOf(")")))
						.matchAll(/[A-Za-z_$][\w$]*/g))
						params.add(m[0]);
				else {
					const m = paramText.trim().match(/([A-Za-z_$][\w$]*)$/);
					if (m) params.add(m[1] as string);
				}
				const GLOBALS = new Set([
					"await",
					"async",
					"return",
					"const",
					"let",
					"var",
					"if",
					"else",
					"for",
					"of",
					"in",
					"new",
					"typeof",
					"void",
					"Array",
					"Object",
					"Reflect",
					"Promise",
					"Math",
					"JSON",
					"String",
					"Number",
					"Boolean",
					"Error",
					"console",
					"setTimeout",
					"setInterval",
					"clearTimeout",
					"clearInterval",
					"undefined",
					"null",
					"true",
					"false",
					"this",
					"function",
					"yield",
					"delete",
					"instanceof",
					"switch",
					"case",
					"break",
					"continue",
					"do",
					"while",
					"try",
					"catch",
					"finally",
					"throw",
					"class",
					"extends",
					"super",
					"static",
					"get",
					"set",
					"arguments",
					"globalThis",
				]);
				for (const m of body.matchAll(/[A-Za-z_$][\w$]*/g)) {
					const idx = m.index ?? 0;
					const id = m[0];
					if (body[idx - 1] === "." || params.has(id) || boundLocals.has(id) || GLOBALS.has(id))
						continue;
					if (body.slice(idx + id.length).match(/^\s*:/) && /[{,\n]\s*$/.test(body.slice(0, idx)))
						continue;
					derived.add(id);
				}
			}
			// F-3/F-4 (round-17): alias fixpoint — `const b = a; b.push(await
			// backend(x))` derives b by mutation; a (same object) derives too,
			// so returning `a[0]` is delegation even though a was bound before
			// b mutated. Alias pairs are collected per statement (anchored,
			// so a global-scan miss cannot hide `const b = a`), and deriving
			// one side derives the other: same object.
			for (const [lhs, rhsId] of aliasPairs) {
				if (derived.has(lhs)) derived.add(rhsId);
				if (derived.has(rhsId)) derived.add(lhs);
			}
			// For-of/in binds (F-2): `for (const r of [await backend(x)]) return r`
			// and destructured loop variables derive like declarations.
			for (const m of body.matchAll(/\bfor\b[\s\S]{0,24}?\(/g)) {
				const open = (m.index ?? 0) + m[0].length - 1;
				let depth = 0;
				let endParen = -1;
				for (let i = open; i < body.length; i++) {
					if (body[i] === "(") depth += 1;
					else if (body[i] === ")") {
						depth -= 1;
						if (depth === 0) {
							endParen = i;
							break;
						}
					}
				}
				if (endParen < 0) continue;
				const hm = body
					.slice(open + 1, endParen)
					.match(
						/^\s*(?:(?:const|let|var)\s+)?(\{[\s\S]*\}|\[[\s\S]*\]|[A-Za-z_$][\w$]*)\s+(?:of|in)\s+([\s\S]*)$/,
					);
				if (!hm) continue;
				const pat = hm[1] as string;
				const names = pat.startsWith("{") || pat.startsWith("[") ? boundNames(pat) : [pat];
				const rhs = hm[2] as string;
				if (rhsTainted(rhs)) for (const n of names) derived.add(n);
			}
			if (derived.size === beforeCount) break;
		}
		const exprs: string[] = isExpressionBody
			? [body]
			: [...body.matchAll(/\breturn\s+([^;]+)/g)].map((m) => m[1] as string);
		for (const rawExpr of exprs) {
			let expr = rawExpr.trim().replace(/;$/, "");
			expr = stripOuter(expr);
			// A `status:` literal is independent only when no call/derived
			// value feeds it: the anchored-call, derived-local and
			// call-anywhere checks below must run first, so a wrapper that
			// picks fields off a backend result is still delegation.
			const callTarget = expr.replace(/[\s}]+$/, "");
			if (
				(/^\(?\s*[\w$]+(?:\s*\?\.\s*(?:[\w$]+|\[[^\]]+\])?|\.[\w$]+|\[[^\]]+\])*\s*(?:\?\.\s*)?(?:\(|`)/.test(
					callTarget,
				) ||
					/^\(+[^()]*\)+\s*(?:\[[^\]]+\]|\.[\w$]+)*\s*(?:\?\.\s*)?(?:\(|`)/.test(callTarget)) &&
				(callTarget.endsWith(")") || callTarget.endsWith("`"))
			)
				return true;
			const refsDerived = (expr.match(/[A-Za-z_$][\w$]*/g) ?? []).some((id) => derived.has(id));
			if (refsDerived) return true;
			// F-1: a call anywhere in the returned expression delegates,
			// even when nested (ternary branch, `[await backend(x)][0]`,
			// field pick, spread): the result still comes from that call.
			if (callRe.test(expr)) return true;
		}
		return false;
	} catch {
		return true;
	}
};

export const isPureDelegatingClassify = (fn: unknown): boolean =>
	typeof fn === "function" &&
	!genuineJevClassify.has(fn) &&
	isPureDelegatingFunction(fn as Function);

const registeredProvenance = new WeakSet<object>();
const provenanceBindings = new WeakMap<
	object,
	{ id: string; endpoint: string; model: string; backend?: unknown }
>();
const backendBindings = new WeakMap<object, { id: string; endpoint: string; model: string }>();

export interface ProvenanceBinding {
	id: string;
	endpoint: string;
	model: string;
	/** Backend identity (classify function) the token was bound to, when registered. */
	backend?: unknown;
}

const mintToken = (id: string, endpoint?: string, model?: string, backend?: unknown): object => {
	const binding: ProvenanceBinding = {
		id: typeof id === "string" ? id.trim() : "",
		endpoint: typeof endpoint === "string" ? endpoint.trim() : "",
		model: typeof model === "string" ? model.trim() : "",
		backend,
	};
	const token = Object.freeze({ id: binding.id, endpoint: binding.endpoint, model: binding.model });
	const backendKey =
		backend !== null && (typeof backend === "object" || typeof backend === "function")
			? (backend as object)
			: undefined;
	if (
		backendKey !== undefined &&
		!isPureDelegatingClassify(backend) &&
		binding.id &&
		binding.endpoint &&
		binding.model &&
		!backendBindings.has(backendKey)
	) {
		backendBindings.set(backendKey, binding);
		registeredProvenance.add(token);
		provenanceBindings.set(token, binding);
	}
	return token;
};

/**
 * Self-declared provenance. Any caller can fabricate a distinct
 * id/endpoint/model triple, so this NEVER registers: a token minted here
 * can never satisfy a graft check. Kept for declaring identity/shape only.
 */
export function classifierProvenance(id: string, endpoint?: string, model?: string): object {
	return mintToken(id, endpoint, model);
}

/**
 * Host registration bound to a verified backend: `backend` must be the
 * provider's actual classify function (or backend object). Registration
 * is refused (token never registers) when no backend identity is given
 * or when that backend already has a registered binding, so wrappers
 * over one backend cannot mint distinct registered triples for it.
 */
export function registerHostProvenance(
	id: string,
	endpoint?: string,
	model?: string,
	backend?: unknown,
): object {
	return mintToken(id, endpoint, model, backend);
}

export const hasRegisteredProvenance = (token: object): boolean => registeredProvenance.has(token);

export const provenanceBinding = (token: object): ProvenanceBinding | undefined =>
	provenanceBindings.get(token);
