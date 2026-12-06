// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import type { ImpactClass } from "../decisions/ledger.ts";
import type { DecisionProvenance } from "../decisions/provenance.ts";

export interface ClarificationOption {
	label: string;
	description?: string;
}

/** A proposed inheritance of a prior same-shape answer: shown for confirm-or-override, never applied silently. */
interface InheritanceProposalView {
	priorNodeId?: string;
	priorAnswer: string;
	shapeFingerprint: string;
}

export interface Clarification {
	id: string;
	question: string;
	header: string;
	why: string;
	options: ClarificationOption[];
	default?: string;
	blocking: boolean;
	answer?: string;
	answeredAt?: number;
	source?: "user" | "assumed" | "knowledge";
	/** Knowledge-base document that settled this question (source "knowledge"). */
	evidence?: string;
	/** U2 impact (context) class of the decision; high-impact classes never inherit. */
	impactClass?: ImpactClass;
	/** U2 provenance of the decision, when recorded. */
	decisionProvenance?: DecisionProvenance;
	/** SLA burn that ordered this item in the queue; the queue view cites it. */
	burn?: number;
	burnSource?: "fabric" | "local";
	/** Proposed inheritance from a prior same-shape answer, when the pipeline found one. */
	inheritance?: InheritanceProposalView;
}

export interface HitlConfig {
	enabled: boolean;
	maxQuestions: number;
	/** Read the repository's local knowledge base before composing questions (opt-in). */
	knowledgeBase: boolean;
	/** Local knowledge-base directory; defaults to `<cwd>/.ultrathink/kb` (`ULTRATHINK_KB_DIR` overrides). */
	knowledgeDir?: string;
}

export const MAX_QUESTIONS = 4;
export const MAX_HEADER_CHARS = 12;
/** Most knowledge-base-settled questions one clarify pass records. */
export const MAX_SETTLED = 4;

export const DEFAULT_HITL_CONFIG: HitlConfig = {
	enabled: true,
	maxQuestions: MAX_QUESTIONS,
	knowledgeBase: false,
};
