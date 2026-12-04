// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * SLA burn for the HTIL queue: items are ordered by how much of their SLA
 * budget they have burned, with age as the tiebreak, and the queue view cites
 * the burn that ordered each item.
 *
 * The burn number itself may come from Substrate's HTIL service when the item
 * rides the loop, or be computed locally — same numbers either way;
 * {@link fabricOrLocalBurn} is the parity switch and the caller compares the
 * two against one fixture. Nothing here allocates beyond the returned list.
 */

/** An item that carries (or can be given) an SLA burn. `Clarification` satisfies this structurally. */
export interface Burnable {
	burn?: number;
	burnSource?: "fabric" | "local";
	createdAt?: number;
	enqueuedAt?: number;
	answeredAt?: number;
	ageMs?: number;
}

/** Local SLA burn: the fraction of the SLA budget already spent, scaled by `weight`. */
export function localBurn(ageMs: number, slaMs: number, weight = 1): number {
	if (!Number.isFinite(ageMs) || !Number.isFinite(slaMs) || slaMs <= 0) return weight;
	return (Math.max(0, ageMs) / slaMs) * weight;
}

/**
 * The burn to order by: the fabric's number when it rode the loop, the local
 * computation otherwise. The caller passes both so a fixture can prove the two
 * agree; this function only picks, it never recomputes.
 */
export function fabricOrLocalBurn(
	viaFabric: number | undefined,
	local: number,
): { burn: number; source: "fabric" | "local" } {
	if (viaFabric !== undefined && Number.isFinite(viaFabric)) {
		return { burn: viaFabric, source: "fabric" };
	}
	return { burn: Number.isFinite(local) ? local : 0, source: "local" };
}

/** Age for the tiebreak: explicit `ageMs`, else an earlier timestamp means older. */
function ageOfItem(item: Burnable): number {
	if (item.ageMs !== undefined && Number.isFinite(item.ageMs)) return item.ageMs;
	const stamp = item.createdAt ?? item.enqueuedAt ?? item.answeredAt;
	return stamp !== undefined && Number.isFinite(stamp) ? -stamp : 0;
}

/**
 * Pure: `items` sorted by burn descending, age descending (older first) as the
 * tiebreak, input order last. The input array is never mutated.
 */
export function orderByBurn<T extends Burnable>(
	items: readonly T[],
	burnOf: (item: T) => number,
	ageOf?: (item: T) => number,
): T[] {
	return items
		.map((item, index) => {
			const burn = burnOf(item);
			const age = ageOf ? ageOf(item) : ageOfItem(item);
			return {
				item,
				index,
				burn: Number.isFinite(burn) ? burn : Number.NEGATIVE_INFINITY,
				age: Number.isFinite(age) ? age : 0,
			};
		})
		.sort((a, b) => b.burn - a.burn || b.age - a.age || a.index - b.index)
		.map((entry) => entry.item);
}

/** The label the queue view shows for the burn that ordered `item` (`burn 2.5`, `burn 2.5 (fabric)`). */
export function burnLabel(item: Burnable, burn?: number): string {
	const value = burn ?? item.burn;
	if (value === undefined || !Number.isFinite(value)) return "burn unknown";
	return item.burnSource ? `burn ${value} (${item.burnSource})` : `burn ${value}`;
}
