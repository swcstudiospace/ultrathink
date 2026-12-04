// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The defaulted-decision ledger: every decision that was taken on a default while the Jev breaker was open, so the
 * degraded period stays enumerated instead of silently riding on defaults.
 *
 * The ledger is a persisted array of plain entries (JSON-safe; callers serialise it next to the breaker state
 * file). Append is pure: `append` and `appendDefaulted` return a new array and never mutate the input.
 *
 * On recovery the breaker probe closes the rail; `reAskSet` then returns exactly the high-impact entries taken
 * before the close, for re-asking (the operator may waive some by id). A re-ask whose new answer changed after
 * work flowed from the default is recorded with `recordReAskOutcome`: it becomes an HTIL item, never a silent
 * rewrite of the work that already happened.
 */

export type ImpactClass =
	| "data"
	| "ship"
	| "spend"
	| "identity"
	| "plan"
	| "knowledge"
	| "teachable"
	| "other";

/** The classes that are re-asked on recovery. Every other class is low-impact and stays taken. */
const HIGH_IMPACT_CLASSES: readonly ImpactClass[] = ["data", "ship", "spend", "identity"];

/** True for the impact classes that are re-asked when the breaker closes. */
function isHighImpact(impactClass: ImpactClass): boolean {
	return HIGH_IMPACT_CLASSES.includes(impactClass);
}

/** One decision taken on a default. `question` is the decision point's question key or text, `defaultTaken` the action taken. */
export interface DefaultedDecisionEntry {
	id: string;
	nodeId: string;
	question: string;
	defaultTaken: string;
	impactClass: ImpactClass;
	/** Epoch ms when the default was taken. */
	at: number;
}

/** The ledger: a persisted array. `[]` is the empty ledger. */
export type DefaultedDecisionLedger = DefaultedDecisionEntry[];

/** A new array with `entry` appended. Pure: the input array is never mutated. */
export function append(
	ledger: DefaultedDecisionLedger,
	entry: DefaultedDecisionEntry,
): DefaultedDecisionLedger {
	return [...ledger, entry];
}

/**
 * `append` for a defaulted decision whose id is derived: `default-<nodeId>-<at>`, with a `-2`, `-3`, … suffix when
 * the derived id is taken, so ids stay unique without any randomness. Pure.
 */
export function appendDefaulted(
	ledger: DefaultedDecisionLedger,
	input: {
		nodeId: string;
		question: string;
		defaultTaken: string;
		impactClass: ImpactClass;
		at: number;
	},
): DefaultedDecisionLedger {
	const base = `default-${input.nodeId}-${input.at}`;
	const taken = new Set(ledger.map((entry) => entry.id));
	let id = base;
	for (let suffix = 2; taken.has(id); suffix++) id = `${base}-${suffix}`;
	return append(ledger, { id, ...input });
}

/** The number of decisions currently riding on defaults. One number for the status surfaces, not a state-file read. */
export function defaultedCount(ledger: DefaultedDecisionLedger): number {
	return ledger.length;
}

/**
 * The entries to re-ask when the breaker probe closed the rail at `closedAt`: high-impact entries taken at or
 * before the close, minus the ids the operator explicitly waived. Low-impact entries are never re-asked.
 */
export function reAskSet(
	ledger: DefaultedDecisionLedger,
	closedAt: number,
	waivedIds: readonly string[] = [],
): DefaultedDecisionEntry[] {
	const waived = new Set(waivedIds);
	return ledger.filter(
		(entry) => entry.at <= closedAt && isHighImpact(entry.impactClass) && !waived.has(entry.id),
	);
}

/** A human-verification item for a re-ask that changed after work flowed from the default. Open, owned by the operator; never silently rewritten. */
interface HtilItem {
	id: string;
	nodeId: string;
	question: string;
	reason: string;
	owner: string;
	state: "open";
}

/** The result of re-asking one defaulted decision after recovery. */
export type ReAskOutcome =
	| { entry: DefaultedDecisionEntry; newAnswer: string; status: "confirmed-default" }
	| {
			entry: DefaultedDecisionEntry;
			newAnswer: string;
			status: "changed-after-work";
			htilItem: HtilItem;
	  };

/**
 * Record a re-ask's result. `changed: false` confirms the default stands. `changed: true` means work already flowed
 * from the default, so the outcome is an HTIL item for a human to reconcile — never a silent rewrite.
 */
export function recordReAskOutcome(
	entry: DefaultedDecisionEntry,
	newAnswer: string,
	changed: boolean,
): ReAskOutcome {
	if (!changed) return { entry, newAnswer, status: "confirmed-default" };
	return {
		entry,
		newAnswer,
		status: "changed-after-work",
		htilItem: {
			id: `htil-${entry.id}`,
			nodeId: entry.nodeId,
			question: entry.question,
			reason: `Re-ask of ${entry.question} changed after work flowed from the default ${entry.defaultTaken}; a human must reconcile, the default is not silently rewritten.`,
			owner: "operator",
			state: "open",
		},
	};
}

/** A JSON round-trip: serialise a ledger for persistence. */
export function serializeLedger(ledger: DefaultedDecisionLedger): string {
	return JSON.stringify(ledger);
}

/** Parse a serialised ledger; anything unexpected becomes an empty ledger, never a throw. */
export function parseLedger(raw: unknown): DefaultedDecisionLedger {
	if (typeof raw !== "string") return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(entry): entry is DefaultedDecisionEntry =>
				typeof entry === "object" &&
				entry !== null &&
				"id" in entry &&
				"nodeId" in entry &&
				"impactClass" in entry &&
				"at" in entry,
		);
	} catch {
		return [];
	}
}
