// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Edge-typed Graph of Thought (phase 148): structural typing for the
 * relations between thought-graph nodes. Four closed edge kinds:
 *  - `depends-on`: data flow (the target needs the source's output);
 *  - `validates`:  review/verification (the source checks the target);
 *  - `blocks`:     ordering (the source must finish before the target runs);
 *  - `cites`:      provenance (the source cites the target as evidence).
 *
 * Every edge carries `{type, from, to, reason?}`. An unknown type or a
 * missing `from`/`to` endpoint refuses at uplift with a typed
 * `INVALID_EDGE` refusal, so a malformed edge can never reach compile.
 */

export const EDGE_TYPES = ["depends-on", "validates", "blocks", "cites"] as const;

export type EdgeType = (typeof EDGE_TYPES)[number];

const EDGE_TYPE_SET: ReadonlySet<string> = new Set(EDGE_TYPES);

/** Boundary guard: true only for one of the four closed edge kinds. */
export function isEdgeType(value: unknown): value is EdgeType {
	return typeof value === "string" && EDGE_TYPE_SET.has(value);
}

export interface TypedEdge {
	type: EdgeType;
	from: string;
	to: string;
	reason?: string;
}

/** Typed refusal for a malformed edge. `code` is always `INVALID_EDGE`. */
interface EdgeRefusal {
	ok: false;
	code: "INVALID_EDGE";
	reason: string;
}

export type EdgeValidation = { ok: true; edge: TypedEdge } | EdgeRefusal;

function isEndpoint(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validates one untrusted edge value. Returns the typed edge on success, or
 * a typed `INVALID_EDGE` refusal naming the first defect (unknown type,
 * missing `from`, missing `to`). Never throws.
 */
export function validateEdge(edge: unknown): EdgeValidation {
	if (!edge || typeof edge !== "object") {
		return { ok: false, code: "INVALID_EDGE", reason: "edge must be an object" };
	}
	const candidate = edge as Record<string, unknown>;
	if (!isEdgeType(candidate.type)) {
		return {
			ok: false,
			code: "INVALID_EDGE",
			reason: `unknown edge type: ${String(candidate.type)}`,
		};
	}
	if (!isEndpoint(candidate.from)) {
		return { ok: false, code: "INVALID_EDGE", reason: "edge missing 'from' endpoint" };
	}
	if (!isEndpoint(candidate.to)) {
		return { ok: false, code: "INVALID_EDGE", reason: "edge missing 'to' endpoint" };
	}
	const typed: TypedEdge = {
		type: candidate.type,
		from: candidate.from.trim(),
		to: candidate.to.trim(),
	};
	if (typeof candidate.reason === "string" && candidate.reason.trim().length > 0) {
		typed.reason = candidate.reason.trim();
	}
	return { ok: true, edge: typed };
}

/** Validates a list of untrusted edges, collecting every refusal (never throws). */
export function validateEdges(edges: readonly unknown[]): EdgeValidation[] {
	return edges.map((edge) => validateEdge(edge));
}
