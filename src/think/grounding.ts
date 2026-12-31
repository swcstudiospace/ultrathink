// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Grounding layer (Wave 3, enhancement 6): RAGFlow document grounding wired into the planning pipeline.
 *
 * The grounding surface is the settled one in src/ragflow/ground.ts (groundDocs): search the operator's
 * RAGFlow and render the hits as a bounded "## Documents (RAGFlow)" section, retrieved text treated as
 * untrusted evidence. This module does NOT build a new retrieval client — the forensic gate (F9) put the
 * LightRAG leg behind its retrieval breaker, and the codebase has since settled on RAGFlow grounding as
 * the honest surface (the Texas LightRAG plane now sits behind the document index, ADR 0029).
 *
 * Two seams, both fail-closed on injection and fail-open on the plan:
 * - Uplift grounding: at planning start, one lookup for the user's request; hits fold into the graph
 *   stage payload alongside the edge memory section. No hits, off or degraded: NOTHING is injected.
 * - Node grounding: after the graph is built, ONE lookup per node for that node's question (capped per
 *   plan by MAX_GROUNDED_NODES_PER_PLAN); hits fold into every ToT branch payload of that node, so node
 *   conclusions can cite the sources. A node whose lookup returns nothing gets no injection.
 *
 * Citations are recorded as typed markers (status + document names, never document text): per plan on
 * ThinkResult.grounding and per node on ThoughtNode.grounding.
 */
import type { GatewayConfig } from "../gateway/types.ts";
import { redactSecrets } from "../redact.ts";
import { formatDocsSection, groundDocs } from "../ragflow/ground.ts";
import type { GroundOutcome, RagflowConfig } from "../ragflow/types.ts";
import type { GroundingMarker, ThoughtNode } from "./types.ts";

/**
 * Per-plan cap on node grounding lookups. MAX_NODES is 8, so at the current graph ceiling every node
 * can be grounded; the cap binds if the ceiling ever rises, in graph order.
 */
export const MAX_GROUNDED_NODES_PER_PLAN = 8;

export interface GroundingDeps {
	config: RagflowConfig;
	env: NodeJS.ProcessEnv;
	gateway?: GatewayConfig;
	storePath?: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
	/** Test seam: replaces groundDocs (a fake lookup returning a GroundOutcome). Resolution is not re-run. */
	lookup?: (query: string, signal?: AbortSignal) => Promise<GroundOutcome>;
}

export interface GroundingHit {
	marker: GroundingMarker;
	/** The rendered docs section when the lookup was used; "" otherwise (nothing is injected). */
	section: string;
}

/** The typed marker for one lookup: source document names only, deduplicated, in hit order. */
export function groundingMarker(outcome: GroundOutcome): GroundingMarker {
	if (outcome.status === "used") {
		const sources: string[] = [];
		for (const chunk of outcome.chunks) {
			const name = chunk.documentName ?? "document";
			if (!sources.includes(name)) sources.push(name);
		}
		return sources.length > 0 ? { status: "ok", sources } : { status: "absent", sources: [] };
	}
	if (outcome.status === "error") return { status: "degraded", sources: [] };
	// "none" (searched, no hits) and "off" (unconfigured/disabled) both inject nothing and read absent.
	return { status: "absent", sources: [] };
}

// Fresh objects per hit (never shared constants): markers are stamped onto plan and node records
// that callers may annotate, so two records must never alias the same marker or sources array.
const absentHit = (): GroundingHit => ({ marker: { status: "absent", sources: [] }, section: "" });
const degradedHit = (): GroundingHit => ({
	marker: { status: "degraded", sources: [] },
	section: "",
});

/**
 * Defence-in-depth on the rendered section (on top of ground.ts's flattening, capping and untrusted
 * framing): secrets are redacted, and heading markers on excerpt lines are stripped so retrieved text
 * cannot pose as a section of the prompt itself. The section's own title line is kept.
 */
function sanitizeSection(section: string): string {
	const lines = redactSecrets(section).split("\n");
	return lines
		.map((line, index) => (index === 0 ? line : line.replace(/^#{1,6}\s+/, "")))
		.join("\n");
}

/**
 * One grounding lookup. Never throws for lookup failures: a throwing lookup is a degraded outcome,
 * never a failed plan. Caller cancellation is NOT a lookup failure: when the caller's signal has
 * aborted, the abort propagates so an aborted plan is never mislabeled degraded and no further
 * grounding work runs after it.
 */
export async function groundQuery(deps: GroundingDeps, query: string): Promise<GroundingHit> {
	if (deps.signal?.aborted) throw deps.signal.reason ?? new Error("aborted");
	if (query.trim() === "") return absentHit();
	try {
		const outcome = deps.lookup
			? await deps.lookup(query, deps.signal)
			: await groundDocs({
					query,
					config: deps.config,
					gateway: deps.gateway,
					env: deps.env,
					storePath: deps.storePath,
					fetch: deps.fetch,
					signal: deps.signal,
				});
		if (deps.signal?.aborted) throw deps.signal.reason ?? new Error("aborted");
		const marker = groundingMarker(outcome);
		if (marker.status !== "ok") return marker.status === "degraded" ? degradedHit() : absentHit();
		const section = formatDocsSection(outcome, deps.config.groundChars);
		return section ? { marker, section: sanitizeSection(section) } : absentHit();
	} catch (error) {
		if (deps.signal?.aborted) throw error;
		return degradedHit();
	}
}

/**
 * Ground each node once, in graph order, up to the per-plan cap. Stamps node.grounding on every node
 * it looks up (nodes past the cap keep no marker) and returns the rendered section per grounded node id.
 * Sequential by design: one bounded retrieval at a time, never a fan-out against the retrieval plane.
 */
export async function groundNodes(
	deps: GroundingDeps,
	nodes: ThoughtNode[],
): Promise<Map<string, string>> {
	const sections = new Map<string, string>();
	for (const node of nodes.slice(0, MAX_GROUNDED_NODES_PER_PLAN)) {
		if (deps.signal?.aborted) throw deps.signal.reason ?? new Error("aborted");
		const hit = await groundQuery(deps, node.question);
		node.grounding = hit.marker;
		if (hit.section) sections.set(node.id, hit.section);
	}
	return sections;
}
