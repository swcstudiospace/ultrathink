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
		const callRe = /[\w$]+(?:\s*\?\.\s*(?:[\w$]+|\[[^\]]+\])?|\.[\w$]+|\[[^\]]+\])*\s*(?:\?\.\s*)?(?:\(|`)/;
		const derived = new Set<string>();
		for (const decl of body.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^\n;]+)/g)) {
			const rhs = (decl[2] as string).trim();
			if (/^[A-Za-z_$][\w$]*$/.test(rhs) && derived.has(rhs)) derived.add(decl[1] as string);
			else if (callRe.test(rhs)) derived.add(decl[1] as string);
		}
		for (const decl of body.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*([^\n;]+)/g)) {
			const rhs = (decl[2] as string).trim();
			if (!derived.has(rhs) && !callRe.test(rhs)) continue;
			for (const part of (decl[1] as string).split(",")) {
				const name = part.split(/[:=]/).map((s) => s.trim()).filter(Boolean).pop();
				if (name) derived.add(name);
			}
		}
		// F-2: array destructuring derives each bound element like object
		// destructuring: `const [r] = [await backend(x)]` (call anywhere in
		// the RHS array) or `const [r] = derivedArray` derives r, so a
		// later `return r` is delegation even though r's own RHS has no call.
		const arrayBoundNames = (pattern: string): string[] =>
			pattern.split(",").map((part) => {
				const head = part.trim().replace(/^\.\.\./, "").split("=")[0]?.trim() ?? "";
				const m = head.match(/[A-Za-z_$][\w$]*\s*$/);
				return m ? m[0].trim() : "";
			}).filter(Boolean);
		for (const decl of body.matchAll(/(?:const|let|var)\s*\[([^\]]*)\]\s*=\s*([^\n;]+)/g)) {
			const rhs = (decl[2] as string).trim();
			const rhsDerived = (rhs.match(/[A-Za-z_$][\w$]*/g) ?? []).some((id) => derived.has(id));
			if (!rhsDerived && !callRe.test(rhs)) continue;
			for (const name of arrayBoundNames(decl[1] as string)) derived.add(name);
		}
		// F-2: bare array assignment `[r] = [await backend(x)]` derives r
		// the same way (the plain-assignment shape below cannot see the
		// bracketed target).
		for (const decl of body.matchAll(/(?<![\w$])\[([^\]]+)\]\s*=(?![=>])\s*([^\n;]+)/g)) {
			const rhs = (decl[2] as string).trim();
			const rhsDerived = (rhs.match(/[A-Za-z_$][\w$]*/g) ?? []).some((id) => derived.has(id));
			if (!rhsDerived && !callRe.test(rhs)) continue;
			for (const name of arrayBoundNames(decl[1] as string)) derived.add(name);
		}
		// Plain assignments (F-1): `let r; r = await backend(x); return r`
		// derives r exactly like a declaration init does. Computed/member
		// stores (`a[0] = await backend(x); return a[0]`) derive the base.
		for (const decl of body.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)(?:\s*(?:\.[\w$]+|\[[^\]]+\]))*\s*=(?![=>])\s*([^\n;]+)/g)) {
			const rhs = (decl[2] as string).trim();
			// F-4: a tier picked from a Decisions answer (`result.answers.tier`)
			// is transformed construction, not forwarding a classifier outcome.
			if (/\.answers\b/.test(rhs)) continue;
			const rhsDerived = (rhs.match(/[A-Za-z_$][\w$]*/g) ?? []).some((id) => derived.has(id));
			if (rhsDerived || callRe.test(rhs)) derived.add(decl[1] as string);
		}
		// F-1: mutation stores derive the receiver base:
		// `const a=[]; a.push(await backend(x)); return a[0]`.
		for (const stmt of body.split(";")) {
			const mut = stmt.match(/^\s*([A-Za-z_$][\w$]*)(?:\s*\.\s*[\w$]+|\s*\[[^\]]+\])*\.\s*(?:push|unshift|splice|add|set|append|insert)\s*\(([\s\S]*)$/);
			if (!mut) continue;
			const args = mut[2] as string;
			const argDerived = (args.match(/[A-Za-z_$][\w$]*/g) ?? []).some((id) => derived.has(id));
			if (argDerived || callRe.test(args)) derived.add(mut[1] as string);
		}
		const exprs: string[] = isExpressionBody
			? [body]
			: [...body.matchAll(/\breturn\s+([^;]+)/g)].map((m) => m[1] as string);
		for (const rawExpr of exprs) {
			let expr = rawExpr.trim().replace(/;$/, "");
			expr = expr.replace(/^await\s+/, "");
			while (expr.startsWith("(") && expr.endsWith(")")) expr = expr.slice(1, -1).trim().replace(/^await\s+/, "");
			// A `status:` literal is independent only when no call/derived
			// value feeds it: the anchored-call, derived-local and
			// call-anywhere checks below must run first, so a wrapper that
			// picks fields off a backend result is still delegation.
			const callTarget = expr.replace(/[\s}]+$/, "");
			if (/^[\w$]+(?:\s*\?\.\s*(?:[\w$]+|\[[^\]]+\])?|\.[\w$]+|\[[^\]]+\])*\s*(?:\?\.\s*)?(?:\(|`)/.test(callTarget) && (callTarget.endsWith(")") || callTarget.endsWith("`"))) return true;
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
	typeof fn === "function" && isPureDelegatingFunction(fn as Function);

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

const mintToken = (
	id: string,
	endpoint?: string,
	model?: string,
	backend?: unknown,
): object => {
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
