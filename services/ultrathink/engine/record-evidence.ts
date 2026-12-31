// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Record-layer surfacing for the delivered `ultrathink_result` payload (GoT x ToT Wave 3, F5 + enhancement 10).
 *
 * The persisted session record holds more than the delivered payload used to carry: per-node Tree of Thought
 * branch evidence (`totEvidence` / `branches` / `selectedBranch`), the pipeline's `stageMetrics`, and the inputs
 * for a plan provenance digest. Everything here is a defensive projection over that persisted record, computed at
 * result time, so historical sessions gain the fields on read whenever the record holds the inputs — and omit
 * them (typed absence) whenever it does not. Nothing is computed, guessed or fabricated: a field appears only
 * when the record itself carries it.
 *
 * Authentication posture (F-23, unchanged): a persisted record is unauthenticated data. `buildGraphView` still
 * never renders persisted `totEvidence` as authenticated evidence; the branch evidence surfaced here is the
 * record's own content, delivered to the record's owner, and is labelled `authenticated: false` so no consumer
 * mistakes it for a verified selector verdict. The graph view's spend accounting (F-25..F-30) is untouched.
 */
import type { SessionRecord } from "../../../src/claude/state.ts";
import { projectStageMetrics } from "../../../src/host/view.ts";
import { sha256Hex } from "../../../src/think/graph-expand.ts";
import { isCorrelationId } from "../../../src/workflow/correlation.ts";

/** The stage-metrics shape the host view projects (`PlanView["stageMetrics"]`); re-exported shape, one definition. */
export type ResultStageMetrics = NonNullable<ReturnType<typeof projectStageMetrics>>;

/** Stage metrics of the persisted record, projected exactly as the host view projects them; absent when the record carries none. */
export function resultStageMetrics(record: SessionRecord): ResultStageMetrics | undefined {
	return projectStageMetrics(record);
}

const SELECTOR_MODES: ReadonlySet<string> = new Set([
	"wave-bundled",
	"per-node",
	"single-survivor-skip",
	"selector-fallback",
]);

const NODES_MAX = 24;
const BRANCHES_MAX = 16;
const LENS_MAX = 120;
const REASON_MAX = 1_000;
const CONCLUSION_MAX = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedInt(value: unknown, max: number): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max
		? value
		: undefined;
}

function boundText(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const flat = value.replace(/\s+/g, " ").trim();
	if (flat === "") return undefined;
	return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function boundBlock(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	if (text === "") return undefined;
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export interface RecordedBranchSummary {
	/** 1-based branch index, as recorded in `totEvidence` (or derived from the 0-based `branches` order). */
	index: number;
	lens?: string;
	steps?: number;
	survived?: boolean;
}

export interface RecordedSelectedBranch {
	/** 1-based branch index of the winner, as recorded. */
	index: number;
	lens?: string;
	reason?: string;
	selectorMode?: string;
	/** The winning branch's conclusion, when the record holds it. */
	conclusion?: string;
}

export interface RecordedNodeEvidence {
	nodeId: string;
	selectedBranch?: RecordedSelectedBranch;
	/** The node's recorded `totEvidence`: the selected branch in full, the others as lens+verdict summaries. */
	totEvidence?: {
		allocatedBranches?: number;
		branches: Array<RecordedBranchSummary & { conclusion?: string }>;
	};
	/** Recorded `branches[]` summaries, present only when the node carries no `totEvidence`. */
	branches?: Array<RecordedBranchSummary & { conclusion?: string }>;
}

export interface BranchEvidence {
	/** Always the persisted record: this evidence is the record's own content, never a re-verified verdict. */
	source: "persisted-record";
	/** Persisted records carry no provenance seal for branch evidence (F-23); never present this as authenticated. */
	authenticated: false;
	nodes: RecordedNodeEvidence[];
}

/** One branch row of recorded `totEvidence`, defensively projected; the selected branch keeps its conclusion. */
function totBranchRow(
	raw: unknown,
	selectedIndex: number | undefined,
): (RecordedBranchSummary & { conclusion?: string }) | undefined {
	if (!isRecord(raw)) return undefined;
	const index = boundedInt(raw.index, 10_000);
	if (index === undefined || index < 1) return undefined;
	const lens = boundText(raw.lens, LENS_MAX);
	const steps = boundedInt(raw.steps, 100_000);
	return {
		index,
		...(lens !== undefined ? { lens } : {}),
		...(steps !== undefined ? { steps } : {}),
		...(typeof raw.survived === "boolean" ? { survived: raw.survived } : {}),
		...(index === selectedIndex
			? {
					...(boundBlock(raw.conclusion, CONCLUSION_MAX) !== undefined
						? { conclusion: boundBlock(raw.conclusion, CONCLUSION_MAX) }
						: {}),
				}
			: {}),
	};
}

/** The recorded selector verdict of one node (`totEvidence.selectedBranch`), defensively projected. */
function totSelectedBranch(raw: unknown): RecordedSelectedBranch | undefined {
	if (!isRecord(raw)) return undefined;
	const index = boundedInt(raw.index, 10_000);
	if (index === undefined || index < 1) return undefined;
	const lens = boundText(raw.lens, LENS_MAX);
	const reason = boundText(raw.reason, REASON_MAX);
	return {
		index,
		...(lens !== undefined ? { lens } : {}),
		...(reason !== undefined ? { reason } : {}),
		...(typeof raw.selectorMode === "string" && SELECTOR_MODES.has(raw.selectorMode)
			? { selectorMode: raw.selectorMode }
			: {}),
	};
}

/**
 * Per-node branch evidence exactly as persisted, bounded and defensively projected. A node appears only when
 * the record holds branch evidence for it (`totEvidence`, or `branches` + `selectedBranch`); a record with no
 * branch evidence yields `undefined`, never an empty attestation.
 */
export function buildBranchEvidence(record: SessionRecord): BranchEvidence | undefined {
	const nodes = record.graph?.nodes;
	if (!Array.isArray(nodes)) return undefined;
	const out: RecordedNodeEvidence[] = [];
	for (const rawNode of nodes.slice(0, NODES_MAX)) {
		if (!isRecord(rawNode) || typeof rawNode.id !== "string" || rawNode.id.trim() === "") continue;
		const nodeId = rawNode.id.trim();
		const evidence = isRecord(rawNode.totEvidence) ? rawNode.totEvidence : undefined;
		if (evidence) {
			const selected = totSelectedBranch(evidence.selectedBranch);
			const rows: Array<RecordedBranchSummary & { conclusion?: string }> = [];
			if (Array.isArray(evidence.branches)) {
				for (const rawBranch of evidence.branches.slice(0, BRANCHES_MAX)) {
					const row = totBranchRow(rawBranch, selected?.index);
					if (row) rows.push(row);
				}
			}
			// The winning branch's conclusion, from its totEvidence row when the verdict itself carries none.
			const selectedRow = selected ? rows.find((row) => row.index === selected.index) : undefined;
			const allocated = boundedInt(evidence.allocatedBranches, 10_000);
			if (selected || rows.length > 0 || allocated !== undefined) {
				out.push({
					nodeId,
					...(selected
						? {
								selectedBranch: {
									...selected,
									...(selectedRow?.conclusion !== undefined
										? { conclusion: selectedRow.conclusion }
										: {}),
								},
							}
						: {}),
					totEvidence: {
						...(allocated !== undefined ? { allocatedBranches: allocated } : {}),
						branches: rows,
					},
				});
			}
			continue;
		}
		// No totEvidence: fall back to the node's own branches[] + selectedBranch (0-based) when recorded.
		const branches = Array.isArray(rawNode.branches) ? rawNode.branches : undefined;
		const selectedIndex = boundedInt(rawNode.selectedBranch, 10_000);
		if (!branches || selectedIndex === undefined || selectedIndex >= branches.length) continue;
		const rows: Array<RecordedBranchSummary & { conclusion?: string }> = [];
		for (const [i, rawBranch] of branches.slice(0, BRANCHES_MAX).entries()) {
			if (!isRecord(rawBranch)) continue;
			const lens = boundText(rawBranch.lens, LENS_MAX);
			rows.push({
				index: i + 1,
				...(lens !== undefined ? { lens } : {}),
				...(i === selectedIndex
					? {
							...(boundBlock(rawBranch.conclusion, CONCLUSION_MAX) !== undefined
								? { conclusion: boundBlock(rawBranch.conclusion, CONCLUSION_MAX) }
								: {}),
						}
					: {}),
			});
		}
		const winner = rows.find((row) => row.index === selectedIndex + 1);
		// F-1 (review): the winner must be one of the projected rows — a selectedBranch past the
		// branch cap, or pointing at a skipped non-record entry, attests a branch this payload
		// does not carry, so the node surfaces no fallback evidence at all.
		if (!winner) continue;
		out.push({
			nodeId,
			selectedBranch: {
				index: selectedIndex + 1,
				...(winner?.lens !== undefined ? { lens: winner.lens } : {}),
				...(winner?.conclusion !== undefined ? { conclusion: winner.conclusion } : {}),
			},
			branches: rows,
		});
	}
	return out.length > 0
		? { source: "persisted-record", authenticated: false, nodes: out }
		: undefined;
}

/**
 * Bounds for canonicalisation (F-3, review): a persisted graph is unauthenticated and may be deeply
 * nested or huge, so the traversal is depth-capped and string-budgeted like graph-view's field caps.
 * Past a bound the digest is not computed at all — typed absence, never an unbounded walk.
 */
const CANONICAL_MAX_DEPTH = 32;
const CANONICAL_TEXT_BUDGET = 4 * 1024 * 1024;
/** The budget counts visited values as well as string characters, so node count is bounded too. */

/** Recursively key-sorted copy of a JSON-shaped value (arrays keep their order; `undefined` values drop). Returns `undefined` past the depth/text bounds. */
function canonicalise(value: unknown, depth: number, budget: { left: number }): unknown {
	if (depth > CANONICAL_MAX_DEPTH) return undefined;
	// Every visited value costs budget, not only strings: a flat array of millions of
	// numbers must exhaust the budget exactly like a single huge string would.
	budget.left -= 1;
	if (budget.left < 0) return undefined;
	if (typeof value === "string") {
		budget.left -= value.length;
		return budget.left < 0 ? undefined : value;
	}
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		for (const item of value) {
			const inner = canonicalise(item, depth + 1, budget);
			if (inner === undefined && item !== undefined) return undefined;
			out.push(inner);
		}
		return out;
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const inner = value[key];
			if (inner === undefined) continue;
			const projected = canonicalise(inner, depth + 1, budget);
			if (projected === undefined) return undefined;
			out[key] = projected;
		}
		return out;
	}
	return value;
}

/**
 * The canonical plan text the provenance digest covers: the final spec XML plus the graph, and the
 * correlation id and stage metrics the payload surfaces beside the digest, serialised as key-sorted JSON. Following the graph-expand manifest precedent (`sha256Hex` over the written bytes), the
 * digest is the SHA-256 of exactly this text, so any holder of the record can recompute it. Absent when the
 * record holds neither a spec XML nor a graph — a digest over nothing attests nothing.
 */
export function canonicalPlanText(record: SessionRecord): string | undefined {
	const xml = typeof record.result?.xml === "string" ? record.result.xml : "";
	const graph = isRecord(record.graph) ? record.graph : undefined;
	if (xml === "" && !graph) return undefined;
	// F-5 (review): the digest also covers the correlation id and stage metrics the result
	// payload surfaces beside it, so the provenance block cannot be re-paired with a
	// different id or metrics without the digest changing.
	const correlationId =
		(isCorrelationId(record.correlationId) ? record.correlationId : undefined) ??
		specRootCorrelationId(record);
	const canonical = canonicalise(
		{
			specXml: xml,
			...(graph ? { graph } : {}),
			...(correlationId !== undefined ? { correlationId } : {}),
			...(isRecord(record.stageMetrics) ? { stageMetrics: record.stageMetrics } : {}),
		},
		0,
		{ left: CANONICAL_TEXT_BUDGET },
	);
	return canonical === undefined ? undefined : JSON.stringify(canonical);
}

/** SHA-256 (lowercase hex) of `canonicalPlanText`; absent when the record holds no plan to digest. */
export function planDigestOf(record: SessionRecord): string | undefined {
	const text = canonicalPlanText(record);
	return text === undefined ? undefined : sha256Hex(text);
}

export interface ResultProvenance {
	/** Always false: the digest is an unsigned SHA-256 recomputed over the persisted record itself (F-23 posture) — it identifies the record's content, it does not authenticate it. */
	authenticated: false;
	/** `planDigestOf` over the persisted record's canonical plan (final spec XML + graph). */
	planDigest: string;
	/** The record's own correlation id (record field, or the spec root's stamped `corr`), when one exists. */
	correlationId?: string;
	/** The session id, named as itself when the record carries no correlation id — never dressed up as one. */
	sessionId?: string;
}

/** The spec root's stamped `corr="..."`, read only when it is a valid correlation id. */
function specRootCorrelationId(record: SessionRecord): string | undefined {
	const xml = typeof record.result?.xml === "string" ? record.result.xml : "";
	if (xml === "") return undefined;
	const rootTag = /^<[^>]*>/.exec(xml.trimStart())?.[0];
	if (!rootTag) return undefined;
	const corr = /\bcorr="([^"]+)"/.exec(rootTag)?.[1];
	return isCorrelationId(corr) ? corr : undefined;
}

/**
 * The result payload's provenance block, computed from the persisted record at result time. Present only when
 * a plan digest can be computed; the correlation id is surfaced only when the record actually carries one
 * (its `correlationId` field or the spec root's stamp), otherwise the session id is named as itself.
 */
export function buildResultProvenance(
	record: SessionRecord,
	sessionId: string,
): ResultProvenance | undefined {
	const planDigest = planDigestOf(record);
	if (planDigest === undefined) return undefined;
	const correlationId =
		(isCorrelationId(record.correlationId) ? record.correlationId : undefined) ??
		specRootCorrelationId(record);
	return {
		authenticated: false,
		planDigest,
		...(correlationId !== undefined ? { correlationId } : { sessionId }),
	};
}
