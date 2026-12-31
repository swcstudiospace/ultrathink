// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Loop-contract drift alarms (Ultrathink 40 feature 27). Pure: no
 * I/O, deterministic.
 *
 * The loop contract (loop-contract.ts) publishes what a loop may
 * do: its legal transitions. This module is the runtime half —
 * given a running loop's OBSERVED transitions, it alarms on every
 * step the contract does not allow. A loop that leaves its
 * contract is not "being flexible"; it is drifting, and the alarm
 * is the record that it did, naming the step, the position in the
 * observed run, and what the contract expected instead. Contract
 * artefacts already carry a build-time drift discipline (the guard
 * catalogue's CI check); this is the same discipline at runtime,
 * over behaviour rather than files.
 */

export interface ContractTransition {
	from: string;
	to: string;
	event: string;
}

export interface ObservedTransition {
	from: string;
	to: string;
	event: string;
	/** When the step was observed (ISO or epoch — carried, never interpreted). */
	at: string;
}

export interface DriftAlarm {
	/** Index of the offending step in the observed run. */
	index: number;
	observed: ObservedTransition;
	/** The events the contract allows from the observed `from` state. */
	allowedEvents: string[];
	alarm: string;
}

export interface DriftReport {
	alarms: DriftAlarm[];
	stepsChecked: number;
	/** True when every observed step is a contract transition. */
	withinContract: boolean;
}

/** Check an observed run against the contract's transition table. */
export function checkLoopDrift(
	contract: readonly ContractTransition[],
	observed: readonly ObservedTransition[],
): DriftReport {
	// Length-prefixed field encoding: state and event names may
	// contain any separator, so a plain join would let distinct
	// transitions collide into one key and pass illegally.
	const keyOf = (from: string, event: string, to: string) =>
		`${from.length}:${from}|${event.length}:${event}|${to.length}:${to}`;
	const legal = new Set(contract.map((t) => keyOf(t.from, t.event, t.to)));
	const allowedByFrom = new Map<string, string[]>();
	for (const t of contract) {
		const list = allowedByFrom.get(t.from) ?? [];
		if (!list.includes(t.event)) list.push(t.event);
		allowedByFrom.set(t.from, list);
	}
	const alarms: DriftAlarm[] = [];
	observed.forEach((step, index) => {
		if (!legal.has(keyOf(step.from, step.event, step.to))) {
			const allowed = allowedByFrom.get(step.from) ?? [];
			alarms.push({
				index,
				observed: step,
				allowedEvents: allowed,
				alarm: `step ${index}: ${step.from} --${step.event}--> ${step.to} is not a contract transition (contract allows from ${step.from}: ${allowed.length > 0 ? allowed.join(", ") : "nothing — terminal or unknown state"})`,
			});
		}
	});
	return { alarms, stepsChecked: observed.length, withinContract: alarms.length === 0 };
}
