// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Blackboard planning (Ultrathink 40 feature 33). Pure: no I/O,
 * deterministic.
 *
 * Concurrent uplifts by different agents share a programme
 * BLACKBOARD: each agent posts the nodes it has filled — its
 * conclusion, under its name — and the blackboards MERGE instead
 * of colliding. The merge rule is the whole design:
 *
 *   - a node only one agent filled carries over as-is;
 *   - a node two agents filled with the SAME conclusion merges
 *     silently (agreement is not a conflict);
 *   - a node two agents filled DIFFERENTLY is a CONFLICT: both
 *     entries are kept, the conflict is named, and nothing is
 *     silently overwritten. A merge that picks a winner without
 *     saying so is how concurrent work corrupts a plan.
 *
 * The merged blackboard feeds the plan the way a single agent's
 * would — minus its conflicts, which are work, not noise.
 */

export interface BlackboardEntry {
	nodeId: string;
	agent: string;
	conclusion: string;
	/** When the entry was posted (ISO; carried, never interpreted beyond ordering). */
	at: string;
}

export interface Blackboard {
	programme: string;
	entries: BlackboardEntry[];
}

export interface BlackboardConflict {
	nodeId: string;
	entries: BlackboardEntry[];
	conflict: string;
}

export interface MergedBlackboard {
	programme: string;
	/** One entry per uncontested node (the earliest posting of an agreed conclusion). */
	entries: BlackboardEntry[];
	conflicts: BlackboardConflict[];
	/** True when the merge produced no conflicts: the blackboards composed cleanly. */
	clean: boolean;
}

/** Merge two agents' blackboards over one programme. Throws when the two boards name different programmes — merging across programmes would mix two plans' nodes under one name. */
export function mergeBlackboards(a: Blackboard, b: Blackboard): MergedBlackboard {
	if (a.programme !== b.programme) {
		throw new Error(
			`blackboard programme mismatch: "${a.programme}" vs "${b.programme}" — boards from different programmes do not merge`,
		);
	}
	const byNode = new Map<string, BlackboardEntry[]>();
	for (const entry of [...a.entries, ...b.entries]) {
		const list = byNode.get(entry.nodeId) ?? [];
		list.push(entry);
		byNode.set(entry.nodeId, list);
	}
	const entries: BlackboardEntry[] = [];
	const conflicts: BlackboardConflict[] = [];
	for (const [nodeId, list] of [...byNode.entries()].sort(([x], [y]) => x.localeCompare(y))) {
		const conclusions = new Set(list.map((e) => e.conclusion));
		if (conclusions.size === 1) {
			entries.push([...list].sort((x, y) => x.at.localeCompare(y.at))[0] as BlackboardEntry);
		} else {
			const agents = new Set(list.map((e) => e.agent)).size;
			conflicts.push({
				nodeId,
				entries: list,
				conflict: `${agents} agent(s) filled node ${nodeId} with ${conclusions.size} different conclusions (${list.length} entries) — all kept; a human or a ruling resolves it, the merge does not`,
			});
		}
	}
	return { programme: a.programme, entries, conflicts, clean: conflicts.length === 0 };
}
