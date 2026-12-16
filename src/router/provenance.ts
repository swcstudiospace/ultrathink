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
 * therefore refuses trivial forwarding functions (a lone call, or a
 * call bound to a local and returned); the host must register the
 * actual backend function it also installs as `classify`.
 */
const isPureDelegatingFunction = (fn: Function): boolean => {
	try {
		const src = fn.toString().trim();
		const arrow = src.indexOf("=>");
		let body = arrow >= 0 ? src.slice(arrow + 2).trim() : "";
		if (arrow < 0) {
			const open = src.indexOf("{");
			if (open < 0) return false;
			body = src.slice(open + 1, src.lastIndexOf("}")).trim();
		}
		if (body.startsWith("{") && body.endsWith("}") && arrow >= 0) {
			// Block body (or an object literal, which the statement
			// patterns below reject as non-call statements).
			body = body.slice(1, -1).trim();
		}
		const callLike = (expr: string): boolean => {
			const e = expr.trim().replace(/;$/, "").replace(/^return\s+/, "").replace(/^await\s+/, "");
			return /^[\w$]+(?:\.[\w$]+|\[[^\]]+\])*\s*\(/.test(e) && e.endsWith(")");
		};
		const statements = body.split(";").map((s) => s.trim()).filter(Boolean);
		if (statements.length === 0) return false;
		let sawCall = false;
		const locals = new Set<string>();
		for (const stmt of statements) {
			const decl = stmt.match(/^(?:const|let|var)\s+([\w$]+)\s*=\s*(.+)$/);
			if (decl) {
				if (!callLike(decl[2] as string) && !/^[\w$]+$/.test((decl[2] as string).trim())) return false;
				if (callLike(decl[2] as string)) sawCall = true;
				locals.add(decl[1] as string);
				continue;
			}
			if (/^return\s+/.test(stmt)) {
				const rest = stmt.replace(/^return\s+/, "");
				if (callLike(rest)) { sawCall = true; continue; }
				if (locals.has(rest.trim())) continue;
				return false;
			}
			if (/^void\s+[\w$.\[\]]+$/.test(stmt)) continue;
			if (callLike(stmt)) { sawCall = true; continue; }
			return false;
		}
		return sawCall;
	} catch {
		return false;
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
