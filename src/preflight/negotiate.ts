// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Version negotiation between a caller and a fabric manifest. The caller offers the manifest versions it can speak;
 * negotiation picks the HIGHEST version both sides support, or refuses with a typed reason. It is pure and total:
 * unknown fabrics, empty offers and disjoint version sets are refusals, never throws, and never fall back to a
 * version the fabric did not declare.
 */
import { getFabric, type FabricManifest } from "./fabric.ts";

export type Negotiation =
	| { ok: true; fabric: string; version: number }
	| {
			ok: false;
			fabric: string;
			reason: "unknown_fabric" | "invalid_offer" | "no_common_version";
			detail: string;
	  };

/** The highest version present in both `offered` and the manifest's supported set, or undefined. */
export function highestCommonVersion(
	supported: readonly number[],
	offered: readonly number[],
): number | undefined {
	const offeredSet = new Set(offered);
	let best: number | undefined;
	for (const v of supported) {
		if (offeredSet.has(v) && (best === undefined || v > best)) best = v;
	}
	return best;
}

export function negotiateVersion(fabricId: string, offered: readonly number[]): Negotiation {
	const fabric: FabricManifest | undefined = getFabric(fabricId);
	if (!fabric)
		return {
			ok: false,
			fabric: fabricId,
			reason: "unknown_fabric",
			detail: `unknown fabric ${fabricId}`,
		};
	if (offered.length === 0 || offered.some((v) => !Number.isInteger(v) || v < 1)) {
		return {
			ok: false,
			fabric: fabricId,
			reason: "invalid_offer",
			detail: "offered versions must be positive integers",
		};
	}
	const version = highestCommonVersion(fabric.supportedVersions, offered);
	if (version === undefined) {
		return {
			ok: false,
			fabric: fabricId,
			reason: "no_common_version",
			detail: `fabric supports [${fabric.supportedVersions.join(", ")}], offered [${[...offered].sort((a, b) => a - b).join(", ")}]`,
		};
	}
	return { ok: true, fabric: fabricId, version };
}
