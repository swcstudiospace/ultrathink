// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The tracking join key (U5): one graph id stamps every tracker record of
 * one uplift, so Linear, Notion, and Substrate can be reconciled by key.
 *
 * Existing convention, extended — never forked:
 * - Linear: a `ultrathink graph <graphId> · node <nodeId>[ · step <k>]`
 *   footer at the end of each issue/sub-issue description (title keeps
 *   `[nodeId]`; no title suffix — see `footer` in create.ts, which
 *   delegates here).
 * - Notion: the `"Graph ID"` property on every task/node/sub-issue row.
 * - Substrate: the graph id itself is the correlation key; adoption is
 *   verified per run by key, never assumed.
 *
 * This module is the single source for the marker's spelling: creation
 * stamps it through `joinKeyFooter`, reads it back through
 * `parseJoinKey`, and `hasJoinKey` answers whether a record carries it.
 */

/** The Notion property carrying the join key on every card. */
const NOTION_JOIN_KEY_PROPERTY = "Graph ID";

/** The footer prefix that opens a join-key marker. */
const JOIN_KEY_PREFIX = "ultrathink graph ";

/** A parsed join-key marker. */
export interface JoinKey {
	graphId: string;
	nodeId: string;
	step?: number;
}

/**
 * The footer stamped on every Linear issue/sub-issue description. Same
 * byte format as before U5: `correlationId` stays an optional trailing
 * ` · corr <id>` stamp, omitted or empty keeps the old footer identical.
 */
export function joinKeyFooter(
	graphId: string,
	nodeId: string,
	step?: number,
	correlationId?: string,
): string {
	const base = `${JOIN_KEY_PREFIX}${graphId} · node ${nodeId}${step === undefined ? "" : ` · step ${step}`}`;
	return correlationId ? `${base} · corr ${correlationId}` : base;
}

/**
 * Reads a join-key marker back out of a description (or any text carrying
 * one). `undefined` when no marker is present — the record was not
 * stamped and must not be trusted under this graph id.
 */
export function parseJoinKey(text: string): JoinKey | undefined {
	const at = text.indexOf(JOIN_KEY_PREFIX);
	if (at < 0) return undefined;
	const marker = text.slice(at + JOIN_KEY_PREFIX.length).split(/\s+/)[0];
	if (!marker) return undefined;
	const rest = text.slice(at + JOIN_KEY_PREFIX.length + marker.length);
	const node = / · node (\S+)/.exec(rest)?.[1];
	if (!node) return undefined;
	const step = / · step (\d+)/.exec(rest)?.[1];
	return step === undefined
		? { graphId: marker, nodeId: node }
		: { graphId: marker, nodeId: node, step: Number(step) };
}

/** True when `text` carries a join-key marker for `graphId`. */
export function hasJoinKey(text: string, graphId: string): boolean {
	return parseJoinKey(text)?.graphId === graphId;
}

/**
 * Whether a created record carries its join key in either carrier: the
 * marker in `description` (Linear) or the `"Graph ID"` property
 * (Notion). Enforced by tests and asserted against every creation path.
 */
export function isJoinKeyStamped(
	record: { description?: string; properties?: Record<string, unknown> },
	graphId: string,
): boolean {
	if (record.description !== undefined && hasJoinKey(record.description, graphId)) return true;
	return record.properties?.[NOTION_JOIN_KEY_PROPERTY] === graphId;
}
