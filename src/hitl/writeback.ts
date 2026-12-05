// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Answer write-back: a confirmed HTIL answer (fresh or inherited) is emitted
 * to the fabric through `desk_event_emit` so U3 planning recall inherits this
 * graph's decisions. Follows the loop-recall fail-open pattern: a missing
 * gateway or a failed emit is the typed `absent` outcome, never a throw, and
 * the answer flow carries on exactly as before.
 */
import { gatewayEmit } from "../gateway/substrate.ts";
import type { ResolvedGateway } from "../gateway/settings.ts";
import { isDecisionProvenance } from "../decisions/provenance.ts";
import type { RecallProvenanceEntry } from "../recall/provenance.ts";
import { shapeFingerprint } from "./shape.ts";

export const WRITEBACK_KIND = "hitl.answer.writeback";

export interface AnswerWriteBackInput {
	graphId?: string;
	nodeId: string;
	question: string;
	answer: string;
	/** U2 provenance of the decision; when present, only `jev`/`default`/`local-rubric` write back. */
	provenance?: unknown;
	/** U1 recall provenance that contributed the answer; carried into the fabric write-back. */
	recallProvenance?: readonly RecallProvenanceEntry[];
	/** Digest of the recall policy the answer was recalled under (see recall/ledger-adapters.ts). */
	policyVersion?: string;
	shapeFingerprint?: string;
	signal?: AbortSignal;
}

export type AnswerWriteBackOutcome = { kind: "written" } | { kind: "absent" };

/**
 * Emit one confirmed answer for loop recall. Returns `{ kind: "written" }`
 * when the fabric accepted it, `{ kind: "absent" }` when there is no gateway,
 * the decision does not participate, or the emit failed. Never rejects.
 */
export async function recordAnswerWriteBack(
	gateway: ResolvedGateway | undefined,
	input: AnswerWriteBackInput,
	fetchImpl?: typeof fetch,
): Promise<AnswerWriteBackOutcome> {
	try {
		if (!gateway) return { kind: "absent" };
		const question = input.question.trim();
		const answer = input.answer.trim();
		if (!question || !answer) return { kind: "absent" };
		if (input.provenance !== undefined && !isDecisionProvenance(input.provenance)) {
			return { kind: "absent" };
		}
		const payload: Record<string, unknown> = {
			node_id: input.nodeId,
			question,
			answer,
			source: "hitl",
			shape_fingerprint: input.shapeFingerprint ?? shapeFingerprint({ question }),
		};
		if (input.provenance !== undefined) payload.provenance = input.provenance;
		if (input.recallProvenance !== undefined) {
			payload.recall_provenance = input.recallProvenance.map((entry) => ({ ...entry }));
		}
		if (input.policyVersion?.trim()) payload.policy_version = input.policyVersion.trim();
		const ok = await gatewayEmit(
			gateway,
			{
				kind: WRITEBACK_KIND,
				summary: `HTIL answer: ${question} -> ${answer}`,
				graphId: input.graphId,
				payload,
			},
			fetchImpl,
			input.signal,
		);
		return ok ? { kind: "written" } : { kind: "absent" };
	} catch {
		return { kind: "absent" };
	}
}
