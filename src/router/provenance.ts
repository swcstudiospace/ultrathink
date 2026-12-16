// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Internal provenance registry (not exported from the router barrel or
 * from classifier.ts): only in-package host wiring mints tokens here,
 * bound to one actual classifier source's identity (id + endpoint +
 * model). External provider implementations cannot mint registered
 * tokens, so fabricated distinct endpoint/model strings declared by
 * wrappers fronting one backend prove nothing (F-6).
 */
const registeredProvenance = new WeakSet<object>();
const provenanceBindings = new WeakMap<object, { id: string; endpoint: string; model: string }>();

/**
 * Mint a registered provenance token bound to one actual classifier
 * source's identity (id + endpoint + model). Host wiring mints one per
 * real source; providers fronting the same source share one token (same
 * binding). A token minted without a complete binding is NOT registered
 * and can never graft: self-declared ids alone prove nothing.
 */
const mintToken = (id: string, endpoint?: string, model?: string, register: boolean): object => {
	const binding = {
		id: typeof id === "string" ? id.trim() : "",
		endpoint: typeof endpoint === "string" ? endpoint.trim() : "",
		model: typeof model === "string" ? model.trim() : "",
	};
	const token = Object.freeze({ ...binding });
	if (register && binding.id && binding.endpoint && binding.model) {
		registeredProvenance.add(token);
		provenanceBindings.set(token, binding);
	}
	return token;
};

/**
 * F-3: self-declared provenance. Any caller can fabricate a distinct
 * id/endpoint/model triple, so this NEVER registers: a token minted here
 * can never satisfy a graft check. Kept for declaring identity/shape only;
 * host wiring that has actually verified a distinct backend registers via
 * registerHostProvenance below instead.
 */
export function classifierProvenance(id: string, endpoint?: string, model?: string): object {
	return mintToken(id, endpoint, model, false);
}

/**
 * Host-only registration: in-package host wiring calls this once per
 * *verified* distinct backend (never provider/wrapper code minting its own
 * claimed identity). Only tokens minted here enter the registry the
 * ClassifierChain graft gate consults.
 */
export function registerHostProvenance(id: string, endpoint?: string, model?: string): object {
	return mintToken(id, endpoint, model, true);
}
export const mintHostProvenance = registerHostProvenance;
export const hostClassifierProvenance = registerHostProvenance;
export const registerClassifierProvenance = registerHostProvenance;

export const hasRegisteredProvenance = (token: object): boolean => registeredProvenance.has(token);

export const provenanceBinding = (
	token: object,
): { id: string; endpoint: string; model: string } | undefined => provenanceBindings.get(token);
