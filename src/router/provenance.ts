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
