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
export function classifierProvenance(id: string, endpoint?: string, model?: string): object {
	const binding = {
		id: typeof id === "string" ? id.trim() : "",
		endpoint: typeof endpoint === "string" ? endpoint.trim() : "",
		model: typeof model === "string" ? model.trim() : "",
	};
	const token = Object.freeze({ ...binding });
	if (binding.id && binding.endpoint && binding.model) {
		registeredProvenance.add(token);
		provenanceBindings.set(token, binding);
	}
	return token;
}

export const hasRegisteredProvenance = (token: object): boolean => registeredProvenance.has(token);

export const provenanceBinding = (
	token: object,
): { id: string; endpoint: string; model: string } | undefined => provenanceBindings.get(token);
