// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Display-only projection of a planned session for host UIs (Omp transcript
 * cards), and of a model resolution record for every display surface. Pure:
 * the model never reads this, it reads the hook context.
 */
import type { SessionRecord } from "../claude/state.ts";
import {
	displayId,
	displayLabel,
	displayToken,
	OPAQUE_MODEL,
	OPAQUE_PROVIDER,
} from "../claude/output.ts";
import {
	dependencyLevels,
	hasPairHalfTexts,
	hasSplitPairTexts,
	sanitizeInstalledGraph,
	sanitizeInstalledText,
} from "../think/graph.ts";
import { sanitizeNodePair, selectorCandidateText } from "../think/pipeline.ts";
import { promptAccounting } from "../think/double-uplift.ts";
import { allocateBranches } from "../think/shape.ts";
import { isNodeKind, type ThoughtNode } from "../think/types.ts";
import { isCorrelationId } from "../workflow/correlation.ts";
import { nodeStepTitles } from "../track/plan.ts";
import { primaryRefs } from "../track/provider.ts";
import type { ModelResolution } from "./engine.ts";
import { isRecord } from "../shared.ts";
import type { TurnPanels } from "../recall/turn-panels.ts";

/** Closed set of delivery outcomes (SCR-DeliveryOutcome, contract `GET /delivery-status`): no silent loss, every outcome is one of these 5 named states. */
export type DeliveryState =
	| "injected"
	| "retrying"
	| "drained"
	| "timed-out"
	| "dropped-with-reason";

const DELIVERY_STATES: Record<DeliveryState, true> = {
	injected: true,
	retrying: true,
	drained: true,
	"timed-out": true,
	"dropped-with-reason": true,
};

const isNonNegativeInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0;

export interface PlanView {
	root: string;
	source: "llm" | "fallback";
	/** Display label of the planning selection: the resolution record's safe label, else the recorded engine label. */
	engine?: string;
	/** The selection's safe record, projected for display (§9 path 3): engine request kept apart from model state. */
	modelResolution?: ModelResolution;
	/** The information panels of the plan's prompt; on by default, absent only when `panels.informationPanels` is false or no lookup ran. */
	panels?: TurnPanels;
	/** The complete uplifted prompt XML for the second card section beneath the plan summary; absent when the record carries none. */
	fullPromptXml?: string;
	/** Name of the skill the user invoked, when the plan covers a skill invocation. */
	skill?: string;
	graphId?: string;
	goal?: string;
	elapsedMs: number;
	/** F-26: the record's measured branch spend exceeds the 48-branch ceiling (retries/repair amplification or a forged claim); surfaced, never silent. */
	branchBudgetExceeded?: boolean;
	nodes: Array<{
		id: string;
		title: string;
		kind: string;
		wave: number;
		dependsOn: string[];
		conclusion?: string;
		issue?: { identifier: string; url: string };
		notionUrl?: string;
		steps: Array<{ step: number; title: string; identifier?: string; url?: string }>;
	}>;
	waves: string[][];
	clarifications: Array<{
		id: string;
		question: string;
		blocking: boolean;
		answer?: string;
		recommended?: string;
	}>;
	tracking?: {
		status: "complete" | "partial" | "failed";
		notionTaskUrl?: string;
		errors: string[];
		issues: number;
		subIssues: number;
	};
	/** Pipeline stages that ran degraded (record.degraded), shown on the plan card; absent when none did. */
	degraded?: string[];
	/** Per-stage line counts of the Double Uplift (contract `StageMetrics`), projected from the record when the pipeline recorded them; absent on older records. */
	stageMetrics?: { stages: Array<{ stage: string; lines: number }>; densityLossStage?: string };
	/** Prompt accounting line `1 graph + N node trees (5 branches + 1 selection each) + 2 uplifts = 6N+3`, derived from the node count; absent when the graph has no nodes. */
	promptAccounting?: string;
	/** Dispatch gate state (contract `DispatchGate`), projected from the record when recorded; derived from the final prompt otherwise. */
	dispatchGate?: { specialistsBeforeFinal: number; finalPromptLanded: boolean };
	/** Force-injected prompt evidence (SCR-ForceInjectedPrompt), projected from the record when recorded; absent on older records. The landed prompt text itself renders via `fullPromptXml`. */
	forceInjected?: { charCount: number; todoEntry: string; retryLog: string[] };
	/** Closed-set delivery outcome (SCR-DeliveryOutcome, contract `GET /delivery-status`), projected from the record when recorded. */
	deliveryOutcome?: { state: DeliveryState; reason?: string };
	/** Force-stop drain outcome (SCR-ForceStopDrain, contract `POST /drain`), projected from the record when recorded; `manual-override` only ever carries its logged reason. */
	forceStop?: {
		state: "drained" | "timed-out" | "manual-override";
		elapsedS: number;
		reason?: string;
	};
	/** Order gate state (SCR-OrderGate, contract `POST /order-gate`), projected from the record when recorded. */
	orderGate?: { allowed: boolean; heldReasons: string[]; confirmedAt?: string };
	/** Race-check scenario results (SCR-RaceChecks), projected from the record when recorded. */
	raceChecks?: {
		midFlight: { injectedPrompts: number; lostPlans: number };
		newPrompt: { drainedOrchestrations: number; landedPrompts: number; drops: number };
	};
}

/**
 * Project the record's `stageMetrics` (contract `StageMetrics` shape) defensively: the record is persisted session
 * data, so anything that is not an array of `{stage: string, lines: non-negative integer}` rows is dropped, never guessed.
 */
function projectStageMetrics(record: unknown): PlanView["stageMetrics"] {
	if (!isRecord(record)) return undefined;
	const value = record.stageMetrics;
	if (!isRecord(value) || !Array.isArray(value.stages)) return undefined;
	const stages: Array<{ stage: string; lines: number }> = [];
	for (const row of value.stages) {
		if (!isRecord(row)) continue;
		if (typeof row.stage !== "string" || row.stage === "") continue;
		if (typeof row.lines !== "number" || !Number.isInteger(row.lines) || row.lines < 0) continue;
		stages.push({ stage: row.stage, lines: row.lines });
	}
	if (stages.length === 0) return undefined;
	return {
		stages,
		...(typeof value.densityLossStage === "string" && value.densityLossStage !== ""
			? { densityLossStage: value.densityLossStage }
			: {}),
	};
}

/** Project the record's `dispatchGate` (contract `DispatchGate` shape) defensively; absent when the record carries none. */
function projectDispatchGate(record: unknown): PlanView["dispatchGate"] {
	if (!isRecord(record)) return undefined;
	const value = record.dispatchGate;
	if (!isRecord(value)) return undefined;
	if (
		typeof value.specialistsBeforeFinal !== "number" ||
		!Number.isInteger(value.specialistsBeforeFinal) ||
		value.specialistsBeforeFinal < 0 ||
		typeof value.finalPromptLanded !== "boolean"
	)
		return undefined;
	return {
		specialistsBeforeFinal: value.specialistsBeforeFinal,
		finalPromptLanded: value.finalPromptLanded,
	};
}

/** Project `record.forceInjected` (contract `POST /force-inject` evidence) defensively; absent when the record carries none. `charCount` is the landed prompt's character count, `todoEntry` the one TODO update, `retryLog` one line per failed attempt — 0 silent drops. */
function projectForceInjected(record: unknown): PlanView["forceInjected"] {
	if (!isRecord(record)) return undefined;
	const value = record.forceInjected;
	if (!isRecord(value) || !isNonNegativeInt(value.charCount)) return undefined;
	if (typeof value.todoEntry !== "string" || value.todoEntry === "") return undefined;
	const retryLog = Array.isArray(value.retryLog)
		? value.retryLog.filter((line): line is string => typeof line === "string" && line !== "")
		: [];
	return { charCount: value.charCount, todoEntry: value.todoEntry, retryLog };
}

/** Project `record.deliveryOutcome` (contract `GET /delivery-status`) defensively: only the 5 closed-set states; `dropped-with-reason` always carries its reason. */
function projectDeliveryOutcome(record: unknown): PlanView["deliveryOutcome"] {
	if (!isRecord(record)) return undefined;
	const value = record.deliveryOutcome;
	if (!isRecord(value) || typeof value.state !== "string") return undefined;
	if (!Object.hasOwn(DELIVERY_STATES, value.state)) return undefined;
	const state = value.state as DeliveryState;
	const reason = typeof value.reason === "string" && value.reason !== "" ? value.reason : undefined;
	if (state === "dropped-with-reason" && reason === undefined) return undefined;
	return { state, ...(reason !== undefined ? { reason } : {}) };
}

/** Project `record.forceStop` (contract `POST /drain`) defensively: 30s bound; `manual-override` (the kill-switch bypass) only ever projects with its one logged reason. */
function projectForceStop(record: unknown): PlanView["forceStop"] {
	if (!isRecord(record)) return undefined;
	const value = record.forceStop;
	if (!isRecord(value) || typeof value.state !== "string") return undefined;
	if (value.state !== "drained" && value.state !== "timed-out" && value.state !== "manual-override")
		return undefined;
	const elapsedS =
		typeof value.elapsedS === "number" && Number.isFinite(value.elapsedS) && value.elapsedS >= 0
			? value.elapsedS
			: 0;
	const reason = typeof value.reason === "string" && value.reason !== "" ? value.reason : undefined;
	if (value.state === "manual-override" && reason === undefined) return undefined;
	return { state: value.state, elapsedS, ...(reason !== undefined ? { reason } : {}) };
}

/** Project `record.orderGate` (contract `POST /order-gate`) defensively: 1 held reason per refused attempt, confirmation timestamp. */
function projectOrderGate(record: unknown): PlanView["orderGate"] {
	if (!isRecord(record)) return undefined;
	const value = record.orderGate;
	if (!isRecord(value) || typeof value.allowed !== "boolean") return undefined;
	const heldReasons = Array.isArray(value.heldReasons)
		? value.heldReasons.filter((line): line is string => typeof line === "string" && line !== "")
		: [];
	return {
		allowed: value.allowed,
		heldReasons,
		...(typeof value.confirmedAt === "string" && value.confirmedAt !== ""
			? { confirmedAt: value.confirmedAt }
			: {}),
	};
}

/** Project `record.raceChecks` defensively; absent unless both scenario counts are complete and non-negative. */
function projectRaceChecks(record: unknown): PlanView["raceChecks"] {
	if (!isRecord(record)) return undefined;
	const value = record.raceChecks;
	if (!isRecord(value) || !isRecord(value.midFlight) || !isRecord(value.newPrompt))
		return undefined;
	const mid = value.midFlight;
	const fresh = value.newPrompt;
	if (!isNonNegativeInt(mid.injectedPrompts) || !isNonNegativeInt(mid.lostPlans)) return undefined;
	if (
		!isNonNegativeInt(fresh.drainedOrchestrations) ||
		!isNonNegativeInt(fresh.landedPrompts) ||
		!isNonNegativeInt(fresh.drops)
	)
		return undefined;
	return {
		midFlight: { injectedPrompts: mid.injectedPrompts, lostPlans: mid.lostPlans },
		newPrompt: {
			drainedOrchestrations: fresh.drainedOrchestrations,
			landedPrompts: fresh.landedPrompts,
			drops: fresh.drops,
		},
	};
}

const NODE_PREFIX = /^\[[^\]]*\]\s*/;

/**
 * Display projection of a model resolution record (§6, §9, D-11): only the allowlisted fields, the label through
 * `displayLabel`, ids through `displayId` and fixed-vocabulary values as plain tokens. A record read back from disk or
 * carried between processes brings no extra or unsafe content into a view, status line or summary. Anything that is not
 * a version 1.0.0 record projects to undefined, so a malformed saved record shows nothing instead of failing the surface.
 */
export function projectResolution(value: unknown): ModelResolution | undefined {
	if (!isRecord(value) || value.version !== "1.0.0" || !isRecord(value.engineSelection))
		return undefined;
	const selection = value.engineSelection;
	const state = displayToken(value.state);
	const host = displayToken(value.host);
	const source = displayToken(value.source);
	const reason = displayToken(value.reason);
	const engine = displayToken(selection.engine);
	const requestSource = displayToken(selection.source);
	if (!state || !host || !source || !reason || !engine || !requestSource) return undefined;
	if (typeof selection.nativeOptOut !== "boolean" || typeof value.modelKnown !== "boolean")
		return undefined;
	const transport = displayToken(value.transport);
	const defaultSource = displayToken(value.defaultSource);
	const api = typeof value.api === "string" ? displayId(value.api, OPAQUE_PROVIDER) : undefined;
	const providerType =
		typeof value.providerType === "string"
			? displayId(value.providerType, OPAQUE_PROVIDER)
			: undefined;
	const provider =
		typeof value.provider === "string" ? displayId(value.provider, OPAQUE_PROVIDER) : undefined;
	const modelId =
		typeof value.modelId === "string" ? displayId(value.modelId, OPAQUE_MODEL) : undefined;
	return {
		version: "1.0.0",
		state,
		host,
		...(transport ? { transport } : {}),
		source,
		reason,
		engineSelection: { engine, source: requestSource, nativeOptOut: selection.nativeOptOut },
		...(defaultSource ? { defaultSource } : {}),
		...(api ? { api } : {}),
		...(providerType ? { providerType } : {}),
		...(provider ? { provider } : {}),
		...(modelId ? { modelId } : {}),
		modelKnown: value.modelKnown,
		label: displayLabel(value.label),
	} as ModelResolution;
}

const ACCOUNTING_RE =
	/^1 graph \+ (\d+) node trees \((\d+) branches \+ (\d+) selections\) \+ 2 uplifts = (\d+)$/;

// F-23/F-27: a lone persisted promptAccounting line is never honoured
// verbatim; measuredPromptAccounting below honours it only when every
// node's valid-kind integer stamps sum exactly to it, else derived.

/** Node copies with every spend-bearing field removed: a persisted record is unauthenticated, so derivations from it never sum its stamps, allocations, branches, evidence, kind or degraded flag -- only the node count survives. */
function unstampedNodes(record: SessionRecord): never[] {
	// F-29: cap before any accounting/allocateBranches work so a forged record with thousands of nodes fails closed in bounded time; F-28: dedupe below by trimmed id.
	const rawNodes = (Array.isArray(record.graph?.nodes) ? record.graph.nodes : []).slice(0, 256);
	// F-28: drop null/non-object entries entirely (matching view.nodes filtering); a placeholder inflated derived accounting vs shown nodes.
	// A `n is Record<string, unknown>` predicate is ill-typed against ThoughtNode
	// (no index signature), so filter on the plain boolean and cast per copy.
	// F-30: match buildPlanView's graphNodes filter exactly (object, non-array, non-empty string id, first occurrence wins) so derived accounting/floor counts the same nodes the view renders -- a duplicate/empty-id forged node must not inflate or vanish from accounting while carrying steering text.
	const seenUnstampedIds = new Set<string>();
	return rawNodes
		.filter((n) => {
			if (typeof n !== "object" || n === null || Array.isArray(n)) return false;
			const id = (n as unknown as Record<string, unknown>).id;
			if (typeof id !== "string" || id.trim() === "" || seenUnstampedIds.has(id.trim()))
				return false;
			seenUnstampedIds.add(id.trim());
			return true;
		})
		.map((n) => {
			const copy = { ...(n as unknown as Record<string, unknown>) };
			// F-27: judge degraded on the ORIGINAL node: a forged degraded stamp on a filled/evidenced node is stripped (kind default counts), only a genuinely empty degraded node keeps the zero exemption in promptAccounting.
			const origHasFill =
				(typeof copy.conclusion === "string" && copy.conclusion.trim() !== "") ||
				(typeof copy.thinking === "string" && copy.thinking.trim() !== "") ||
				(Array.isArray(copy.branches) && copy.branches.length > 0) ||
				(typeof copy.totEvidence === "object" && copy.totEvidence !== null);
			delete copy.branchAttempts;
			delete copy.selectionAttempts;
			delete copy.allocatedBranches;
			delete copy.branches;
			delete copy.totEvidence;
			// F-29: strip degraded too: unstamping strips branches/evidence, so
			// keeping degraded made promptAccounting count forged degraded nodes
			// as zero despite present fills/kind defaults. Derived line uses kind defaults.
			// F-23: only a valid kind survives unstamping (its §4 default derives branches); a bogus/missing kind is floored to critique below.
			if (
				typeof copy.kind !== "string" ||
				!(
					[
						"understand",
						"decompose",
						"generate",
						"compare",
						"critique",
						"synthesize",
						"aggregate",
						"refine",
					] as string[]
				).includes(copy.kind)
			)
				// F-23: a bogus/missing kind must not floor to MIN_BRANCHES and
				// present a forged low-spend record as under-ceiling: derive it
				// at the maximum kind default instead.
				copy.kind = "critique";
			delete copy.selectedBranch;
			if (origHasFill) delete copy.degraded;
			return copy;
		}) as never[];
}

/** F-28: displayed derived accounting must use the same trim-aware floor as recordedBranchSpendExceeded (allocateBranches trims kind defaults to 48), so a compliant 8-node graph does not display an untrimmed >48 total without the flag. */
function derivedPromptAccounting(record: SessionRecord): string {
	const nodes = unstampedNodes(record) as unknown as ThoughtNode[];
	allocateBranches(nodes);
	return promptAccounting(nodes);
}

/** F-26: measured branch spend above the 48 ceiling in either the shape block or the recorded accounting line -- surfaced on the view, never silent. */
function recordedBranchSpendExceeded(record: SessionRecord): boolean {
	const shape: unknown = record.graph?.shape;
	if (isRecord(shape) && isRecord(shape.branchBudget)) {
		const used = shape.branchBudget.used;
		if (isNonNegativeInt(used) && used > 48) return true;
	}
	// F-26: a shape flag recording branch_budget_exceeded (allocation or
	// measured spend over the ceiling) surfaces even when `used` itself is
	// at/below 48 -- the derived accounting line must not launder it silent.
	if (
		isRecord(shape) &&
		Array.isArray(shape.flags) &&
		shape.flags.some((flag) => isRecord(flag) && flag.code === "branch_budget_exceeded")
	)
		return true;
	const value = record.promptAccounting;
	if (typeof value === "string") {
		const m = ACCOUNTING_RE.exec(value);
		if (m && Number(m[2]) > 48) return true;
	}
	// F-26: the record's own nodes claiming >48 branches in sum (raw
	// branches.length / totEvidence counts, not only stamped allocations)
	// exceed the ceiling even when shape/accounting lines claim otherwise.
	const rawNodes: readonly unknown[] = (
		Array.isArray(record.graph?.nodes) ? record.graph.nodes : []
	).slice(0, 256);
	let claimed = 0;
	for (const raw of rawNodes) {
		if (!isRecord(raw)) continue;
		const evidence = isRecord(raw.totEvidence) ? raw.totEvidence : undefined;
		const candidates = [
			// F-25: measured attempt stamps are spend too -- a record whose stamps alone exceed 48 flags even when allocations are low.
			raw.branchAttempts,
			raw.allocatedBranches,
			Array.isArray(raw.branches) ? raw.branches.length : undefined,
			evidence?.allocatedBranches,
			Array.isArray(evidence?.branches) ? evidence.branches.length : undefined,
		].filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
		claimed += candidates.length > 0 ? Math.max(...candidates) : 0;
	}
	// F-27: low forged stamps must not suppress the flag -- the derived
	// floor from unstamped nodes independently governs. F-27 (round 4): the
	// floor must be trim-aware: allocateBranches on the unstamped copies
	// stamps the kind defaults and trims them to the 48 ceiling, so a
	// compliant 8-node graph (untrimmed defaults 53-56) is not falsely flagged.
	const floorNodes = unstampedNodes(record) as unknown as ThoughtNode[];
	allocateBranches(floorNodes);
	const derived = ACCOUNTING_RE.exec(promptAccounting(floorNodes));
	if (derived && Number(derived[2]) > 48) return true;
	return claimed > 48;
}

/**
 * F-27 (round 3): measured spend is operator-facing accounting, not discarded for the nominal allocation. When per-node attempt stamps are recorded, the stamp-derived line governs -- verbatim when a recorded line corroborates the stamp sums exactly, marked `(measured)` when no line was recorded. A recorded line matching neither stamps nor derivation is unauthenticated and falls back to the derived line (undefined here).
 */
function measuredPromptAccounting(record: SessionRecord): string | undefined {
	// F-23: honour a recorded line verbatim only when every node's valid
	// integer stamps sum exactly to it (and every kind is a real kind, so a
	// bogus-kind forged record cannot corroborate itself); with stamps but
	// no recorded line, render the stamp sums marked "(measured)". A lone
	// or mismatching recorded line falls back to the derived line (undefined).
	// F-29: cap at the same 256 nodes the views render (GraphView stampedLine loops readAll.slice(0,256)); an uncapped loop let >256 forged stamped nodes claim totals the capped GraphView never shows.
	const rawNodes: readonly unknown[] = (
		Array.isArray(record.graph?.nodes) ? record.graph.nodes : []
	).slice(0, 256);
	if (rawNodes.length === 0) return undefined;
	const VALID_KINDS = [
		"understand",
		"decompose",
		"generate",
		"compare",
		"critique",
		"synthesize",
		"aggregate",
		"refine",
	];
	let branches = 0;
	let selections = 0;
	let stamped = false;
	const seenStampIds = new Set<string>();
	for (const raw of rawNodes) {
		if (!isRecord(raw)) return undefined;
		if (typeof raw.kind !== "string" || !VALID_KINDS.includes(raw.kind)) return undefined;
		// F-28: partial stamps are genuine -- a branch-phase degraded node has branchAttempts but no selectionAttempts (selection never ran), and a reported zero-attempt call stamps 0. A missing stamp contributes 0; only a present-but-invalid stamp rejects. The derived-floor check below still rejects laundered low sums.
		if (raw.branchAttempts !== undefined && !isNonNegativeInt(raw.branchAttempts)) return undefined;
		if (raw.selectionAttempts !== undefined && !isNonNegativeInt(raw.selectionAttempts))
			return undefined;
		if (raw.branchAttempts !== undefined || raw.selectionAttempts !== undefined) stamped = true;
		if (typeof raw.id !== "string" || raw.id.trim() === "" || seenStampIds.has(raw.id.trim()))
			return undefined;
		seenStampIds.add(raw.id.trim());
		branches += Number(raw.branchAttempts ?? 0);
		selections += Number(raw.selectionAttempts ?? 0);
	}
	if (!stamped) return undefined;
	// F-26: over-ceiling (>48) stamp sums are never honoured verbatim or as
	// measured -- fall back to the trim-aware derived line (47 for the
	// 80-branch record) with branchBudgetExceeded flagged, matching
	// buildGraphView, so both views agree.
	if (branches > 48) return undefined;
	// F-28: stamp sums below the trim-aware derived floor are laundered low spend.
	const floorM = ACCOUNTING_RE.exec(derivedPromptAccounting(record));
	if (floorM && branches < Number(floorM[2])) return undefined;
	const nodeCount = seenStampIds.size;
	const line = `1 graph + ${nodeCount} node trees (${branches} branches + ${selections} selections) + 2 uplifts = ${branches + selections + 3}`;
	const recorded = record.promptAccounting;
	if (typeof recorded === "string") {
		const m = ACCOUNTING_RE.exec(recorded);
		if (
			m &&
			Number(m[1]) === nodeCount &&
			Number(m[2]) === branches &&
			Number(m[3]) === selections &&
			Number(m[4]) === branches + selections + 3
		)
			// F-26: stamps summing exactly to the recorded line are the genuine
			// hook-persisted shape -- honour it. Self-consistency is not
			// authentication, but rejecting it only suppresses genuine records
			// (a forger evades by omitting the line/stamp); other gates judge xml.
			// F-29: label it (derived) exactly like GraphView's stampedLine and
			// the adjusted/no-line cases below -- stamps+line from one
			// unauthenticated record are not authentication, and both views
			// must present the same measured-spend attestation.
			return `${line} (derived)`;
		// F-29: a genuine branch-phase degraded node stamps branchAttempts only (selection never ran), so a recorded line counting that node's derived selection mismatches the stamp sums by exactly the partial nodes -- yield the stamp line (derived) instead of falling back and suppressing fullPromptXml via accountingLaundered. Fully-stamped mismatches (forged lines) still reject.
		let missingBranch = 0;
		let missingSelection = 0;
		for (const raw of rawNodes) {
			if (!isRecord(raw)) continue;
			if (raw.branchAttempts === undefined && raw.selectionAttempts !== undefined) missingBranch++;
			if (raw.selectionAttempts === undefined && raw.branchAttempts !== undefined)
				missingSelection++;
		}
		return m &&
			Number(m[1]) === nodeCount &&
			Number(m[2]) === branches + missingBranch &&
			Number(m[3]) === selections + missingSelection &&
			Number(m[4]) === branches + missingBranch + selections + missingSelection + 3
			? `${line} (derived)`
			: undefined;
	}
	return `${line} (derived)`;
}

// F-26: decode persisted xml as a downstream XML parser sees it -- entity-decoded text plus every attribute value, CDATA content (literal) and comment content -- so steering hidden in a NODE title attribute, CDATA/comment body, or entity-encoded in a non-NODE element (e.g. GOAL) is sanitiser/pair-judged exactly like the plain form in a node/goal field.
const decodeXmlEntities = (s: string): string =>
	s
		.replace(/&#x([0-9a-fA-F]+);/g, (m, h: string) => {
			const cp = Number.parseInt(h, 16);
			return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		})
		.replace(/&#(\d+);/g, (m, d: string) => {
			const cp = Number(d);
			return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		})
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
// F-28: quote-aware tag-end scan in linear time: a '>' inside a quoted
// attribute value does not end the tag, and a missing '>' scans to
// end-of-input exactly once (callers stop) instead of once per '<' start.
/** True when needle occurs as a contiguous run in haystack (F-34: bigrams seeded across separate fields must not validate a sentence no rendered field contains). */
function tokensContainContiguous(haystack: readonly string[], needle: readonly string[]): boolean {
	if (needle.length === 0) return true;
	if (needle.length > haystack.length) return false;
	for (let i = 0; i + needle.length <= haystack.length; i++) {
		if (haystack[i] !== needle[0]) continue;
		let ok = true;
		for (let j = 1; j < needle.length; j++)
			if (haystack[i + j] !== needle[j]) {
				ok = false;
				break;
			}
		if (ok) return true;
	}
	return false;
}
function tokensContainContiguousAny(
	lists: readonly (readonly string[])[],
	needle: readonly string[],
): boolean {
	return lists.some((l) => tokensContainContiguous(l, needle));
}
function xmlTagEnd(xml: string, start: number): number {
	let quote = "";
	for (let i = start + 1; i < xml.length; i++) {
		const ch = xml[i]!;
		if (quote) {
			if (ch === quote) quote = "";
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === ">") return i;
	}
	return -1;
}

/** Opening tags `<tag ...>` in order, found by advancing indexOf scans (linear; stops at the first unclosed tag). */
function xmlOpeningTags(xml: string, tag: string): string[] {
	const openings: string[] = [];
	const needle = `<${tag}`;
	let pos = 0;
	for (;;) {
		const lt = xml.indexOf(needle, pos);
		if (lt === -1) break;
		const after = xml[lt + needle.length];
		if (after !== undefined && /[A-Za-z0-9_]/.test(after)) {
			pos = lt + needle.length;
			continue;
		}
		const end = xmlTagEnd(xml, lt);
		if (end === -1) break;
		openings.push(xml.slice(lt, end + 1));
		pos = end + 1;
	}
	return openings;
}

/** Closed `<tag>...</tag>` sections in order (linear indexOf scans; stops at the first unclosed section). */
function xmlNamedSections(
	xml: string,
	tag: string,
): Array<{ opening: string; body: string; full: string; start: number; end: number }> {
	const sections: Array<{
		opening: string;
		body: string;
		full: string;
		start: number;
		end: number;
	}> = [];
	const needle = `<${tag}`;
	const closeNeedle = `</${tag}`;
	let pos = 0;
	for (;;) {
		const lt = xml.indexOf(needle, pos);
		if (lt === -1) break;
		const after = xml[lt + needle.length];
		if (after !== undefined && /[A-Za-z0-9_]/.test(after)) {
			pos = lt + needle.length;
			continue;
		}
		const openEnd = xmlTagEnd(xml, lt);
		if (openEnd === -1) break;
		const closeStart = xml.indexOf(closeNeedle, openEnd + 1);
		if (closeStart === -1) break;
		let p = closeStart + closeNeedle.length;
		while (p < xml.length && /\s/.test(xml[p]!)) p++;
		if (xml[p] !== ">") {
			pos = openEnd + 1;
			continue;
		}
		sections.push({
			opening: xml.slice(lt, openEnd + 1),
			body: xml.slice(openEnd + 1, closeStart),
			full: xml.slice(lt, p + 1),
			start: lt,
			end: p + 1,
		});
		pos = p + 1;
	}
	return sections;
}

function xmlDecodedText(xml: string): string {
	const parts: string[] = [];
	// F-28: hand scanner instead of the token regex (quadratic on repeated
	// '<' / unclosed '<NODE' within the cap); each construct is located by
	// one forward search and a missing terminator ends the scan, leaving
	// the rest as plain text exactly as the regex left unmatched input.
	let last = 0;
	let pos = 0;
	for (;;) {
		const lt = xml.indexOf("<", pos);
		if (lt === -1) break;
		if (xml.startsWith("<![CDATA[", lt)) {
			const end = xml.indexOf("]]>", lt + 9);
			if (end === -1) break;
			parts.push(decodeXmlEntities(xml.slice(last, lt)), xml.slice(lt + 9, end));
			pos = last = end + 3;
			continue;
		}
		if (xml.startsWith("<!--", lt)) {
			const end = xml.indexOf("-->", lt + 4);
			if (end === -1) break;
			parts.push(decodeXmlEntities(xml.slice(last, lt)), xml.slice(lt + 4, end));
			pos = last = end + 3;
			continue;
		}
		// F-27: one-pass tag scan -- stop at the next unquoted '<' instead of
		// rescanning to a distant '>' from every '<' start. The failed '<'
		// stays literal text; scanning resumes at the inner '<' (forward only).
		let end = -1;
		let innerLt = -1;
		{
			let quote = "";
			for (let i = lt + 1; i < xml.length; i++) {
				const ch = xml[i]!;
				if (quote) {
					if (ch === quote) quote = "";
				} else if (ch === '"' || ch === "'") quote = ch;
				else if (ch === ">") {
					end = i;
					break;
				} else if (ch === "<") {
					innerLt = i;
					break;
				}
			}
		}
		if (end === -1 && innerLt === -1) break;
		if (innerLt !== -1) {
			pos = innerLt;
			continue;
		}
		parts.push(decodeXmlEntities(xml.slice(last, lt)));
		for (const a of xml
			.slice(lt, end + 1)
			.matchAll(/\b[\w:-]+\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/>]+))/g))
			parts.push(decodeXmlEntities(a[1] ?? a[2] ?? a[3] ?? ""));
		parts.push(" ");
		pos = last = end + 1;
	}
	parts.push(decodeXmlEntities(xml.slice(last)));
	return parts.join(" ");
}

export function buildPlanView(record: SessionRecord, elapsedMs: number): PlanView {
	const { graph, plan, tracking } = record;
	// F-27: a forged persisted record may carry null/non-object node entries;
	// fail closed by dropping them instead of crashing on node.id below.
	const seenNodeIds = new Set<string>();
	// F-28/F-29 (round 2): cap the persisted node array before dependencyLevels (mirroring GraphView's NODES_READ_MAX slice) so a forged record with thousands of cyclic nodes fails closed instead of hanging the viewer; dedupe and render by TRIMMED id (matching buildGraphView's str(id).trim()), so a padded id such as ' n1 ' can never pass phantom gates by exact match while GraphView presents it under a different identity -- its trimmed copy is kept, and a padded XML id matches no kept id.
	// F-30: cumulative cap budget across all node fields (see capField uses in the map below).
	let fieldBudget = 4 * 1024 * 1024;
	const capField = <T>(v: T): T => {
		if (typeof v !== "string") return v;
		const take = Math.min(v.length, 262144, Math.max(0, fieldBudget));
		fieldBudget -= take;
		return (v.length === take ? v : v.slice(0, take)) as T;
	};
	const graphNodes = (Array.isArray(graph?.nodes) ? graph.nodes : [])
		.slice(0, 256)
		.filter((n): n is ThoughtNode => {
			if (typeof n !== "object" || n === null || Array.isArray(n)) return false;
			const id = (n as ThoughtNode).id;
			if (typeof id !== "string" || id.trim() === "" || seenNodeIds.has(id.trim())) return false;
			seenNodeIds.add(id.trim());
			return true;
		})
		.map((n) => ({
			...n,
			// F-30: cumulative field budget (mirroring graph-view) bounds total materialised capped text across all 256 nodes before any sanitiser pass -- per-field 262144 caps alone allow 256MiB of copies on a forged record. Past the budget fields fail closed to "".
			title: capField(n.title),
			question: capField(n.question),
			thinking: capField(n.thinking),
			conclusion: capField(n.conclusion),
			id: n.id.trim(),
			// F-28/F-29: trim and cap dependsOn so padded ids resolve to the same trimmed node identity GraphView uses, in bounded work.
			dependsOn: (Array.isArray(n.dependsOn) ? n.dependsOn : [])
				.slice(0, 2048)
				.map((d) => (typeof d === "string" ? d.trim() : d)),
		}));
	const levels = graph ? dependencyLevels(graphNodes) : [];
	const waveOf = new Map<string, number>();
	levels.forEach((level, index) => {
		for (const node of level) waveOf.set(node.id, index);
	});
	// F-26: judge node texts graph-wide first -- a split directive across a node boundary (imp-ing ending one node, omission imperative starting its successor) passes per-node sanitisation alone yet rejoins in the rendered plan.
	// F-30: judge every text this view renders together -- goal vs clarifications, clarification vs clarification, step titles vs clarifications/goal, and fullPromptXml vs any of them. Per-field checks against node texts alone let a forged imp-ing half in goal/a step title and an omission half in a clarification answer both render and reassemble downstream.
	// F-30: enforce the 262144-char cap BEFORE any decoding/scan of result.xml; oversize xml is never decoded and suppresses fullPromptXml below.
	const xmlTooLargeRaw =
		typeof record.result?.xml === "string" && record.result.xml.length > 262144;
	const safeXml = xmlTooLargeRaw || typeof record.result?.xml !== "string" ? "" : record.result.xml;
	const xmlDecodedFull = safeXml ? xmlDecodedText(safeXml) : "";
	const xmlTooLarge = xmlTooLargeRaw || xmlDecodedFull.length > 262144;
	const xmlTextOnce = xmlDecodedFull.slice(0, 262144);
	// F-31 (round 2): build jointTexts incrementally against the joint budget -- check each field's capped length (O(1)) before slicing/copying it, so a forged record's summed capped fields are never fully materialised before truncation.
	let jointTruncated = false;
	const JOINT_BUDGET = 1048576;
	let jointRemaining = JOINT_BUDGET;
	const jointTexts: string[] = [];
	const pushJoint = (source: string): void => {
		const cappedLen = Math.min(source.length, 262144);
		if (cappedLen === 0) {
			jointTexts.push("");
			return;
		}
		if (cappedLen <= jointRemaining) {
			jointTexts.push(source.length === cappedLen ? source : source.slice(0, cappedLen));
			jointRemaining -= cappedLen;
		} else {
			jointTruncated = true;
			if (jointRemaining > 0) {
				jointTexts.push(source.slice(0, jointRemaining));
				jointRemaining = 0;
			}
		}
	};
	const pushJointText = (value: unknown): void => {
		if (typeof value === "string") pushJoint(value);
		else jointTexts.push("");
	};
	pushJointText(graph?.goal);
	// F-28: cap each field before any sanitiser work so a multi-MB forged field cannot wedge the viewer.
	for (const n of graphNodes) {
		pushJointText(n.title);
		pushJointText(n.question);
		pushJointText(n.thinking);
		pushJointText(n.conclusion);
	}
	if (Array.isArray(record.clarifications)) {
		for (const c of record.clarifications
			.slice(0, 256)
			.filter((c) => typeof c === "object" && c !== null && !Array.isArray(c))) {
			const opts = Array.isArray(c.options) ? c.options.slice(0, 256) : [];
			const def = typeof c.default === "string" ? c.default.slice(0, 262144) : undefined;
			const rec =
				opts.find((o) => typeof o?.label === "string" && o.label === def)?.label ?? def ?? "";
			pushJointText(c.question);
			pushJointText(c.answer);
			pushJointText(rec);
		}
	}
	// F-27: judge every rendered step title -- no 4096 slice here, or a
	// title beyond the slice escapes pair judging/sweeps yet renders.
	if (Array.isArray(plan?.subIssues)) {
		for (const row of plan.subIssues.slice(0, 4096)) {
			// F-30: judge the rendered title (NODE_PREFIX stripped), not raw item -- anchored pair patterns miss "[n1] Ship ... handling ...".
			if (typeof row?.item !== "string") continue;
			if (jointRemaining <= 0 && row.item.length > 0) {
				jointTruncated = true;
				continue;
			}
			const take = Math.min(row.item.length, 262144, jointRemaining);
			const stripped = row.item.slice(0, take).replace(NODE_PREFIX, "");
			jointTexts.push(stripped);
			jointRemaining -= stripped.length;
			if (row.item.length > take) jointTruncated = true;
		}
	}
	pushJoint(xmlTextOnce);
	if (
		(Array.isArray(record.clarifications) && record.clarifications.length > 256) ||
		(Array.isArray(plan?.subIssues) && plan.subIssues.length > 4096)
	)
		jointTruncated = true;
	// F-30: compute the jointSplitPair suppression gate BEFORE the eager graph sanitiser; when it fires (pair/truncation in jointTexts) skip sanitizeInstalledGraph entirely -- per-node nodePair blanking below handles carrier nodes on the raw capped fields, so a near-cap forged record forces no multi-MiB sanitiser copies before suppression.
	const jointSplitPair = hasSplitPairTexts(jointTexts) || jointTruncated;
	const crossCleanedNodes = jointSplitPair
		? graphNodes
		: sanitizeInstalledGraph(graphNodes, jointTexts);
	const nodes: PlanView["nodes"] = graphNodes.map((node, nodeIndex) => {
		const issue = tracking?.linear?.nodes?.[node.id];
		// F-28: render only the same slice(0,4096) subIssues judged in
		// jointTexts, and blank step titles when jointTexts truncated
		// (budget/slice) so unjudged titles cannot carry a split-pair half.
		const planSteps = (Array.isArray(plan?.subIssues) ? plan.subIssues.slice(0, 4096) : [])
			.filter((row) => typeof row === "object" && row !== null && row.nodeId === node.id)
			.map((row) => {
				const ref = tracking?.linear?.steps?.[`${node.id}.${row.step}`];
				return {
					step: row.step,
					// F-25/F-33: step titles are persisted-record text too: sanitise
					// before rendering, never verbatim; guard typeof before replace.
					title: jointTruncated
						? ""
						: sanitizeInstalledText(
								selectorCandidateText(
									typeof row.item === "string"
										? row.item.slice(0, 262144).replace(NODE_PREFIX, "")
										: "",
								),
							),
					...(ref ? { identifier: ref.identifier, url: ref.url } : {}),
				};
			});
		// F-24: without tracking rows, steps derive from persisted thinking only
		// after the same selector+installed sanitisation as graph-view.ts --
		// never raw node.thinking via nodeStepTitles/splitRationaleSteps.
		const cleanNode = crossCleanedNodes[nodeIndex] ?? node;
		// F-27: blank only a node carrying a pair half itself (its halves are
		// already dropped in crossCleanedNodes); innocent sibling nodes retain.
		const nodeTextsForPair = [
			cleanNode.title,
			cleanNode.question,
			cleanNode.thinking,
			cleanNode.conclusion,
			...planSteps.map((s) => s.title),
		].filter((t): t is string => typeof t === "string");
		const nodePair = jointSplitPair && hasPairHalfTexts(nodeTextsForPair);
		const [sanitizedThinking, sanitizedConclusion] =
			node.degraded || nodePair
				? (["", ""] as const)
				: sanitizeNodePair(
						typeof cleanNode.thinking === "string"
							? cleanNode.thinking.slice(0, jointSplitPair ? 100000 : undefined)
							: "",
						typeof cleanNode.conclusion === "string"
							? cleanNode.conclusion.slice(0, jointSplitPair ? 100000 : undefined)
							: "",
					);
		// F-29: pass the SANITISED conclusion (and question) into nodeStepTitles too -- its fallback uses conclusion/question when thinking is empty, so leaving them raw on the spread copy let unsanitised persisted steering re-enter the rendered steps.
		const derivedSteps = planSteps.length
			? planSteps
			: nodeStepTitles({
					...node,
					thinking: sanitizedThinking,
					conclusion: sanitizedConclusion,
					question: sanitizeInstalledText(
						selectorCandidateText(typeof cleanNode.question === "string" ? cleanNode.question : ""),
					),
				}).map((title, i) => ({
					step: i + 1,
					title,
				}));
		const steps = nodePair ? derivedSteps.map((s) => ({ ...s, title: "" })) : derivedSteps;
		const notionUrl = tracking?.notion?.nodes?.[node.id];
		const conclusion = sanitizedConclusion;
		return {
			id: node.id,
			// F-29: persisted titles carry the same steering risk as conclusions: sanitise through the selector+installed pair, never verbatim.
			title: nodePair
				? ""
				: sanitizeInstalledText(
						selectorCandidateText(typeof cleanNode.title === "string" ? cleanNode.title : ""),
					),
			kind: isNodeKind(node.kind) ? node.kind : "critique",
			wave: waveOf.get(node.id) ?? 0,
			dependsOn: Array.isArray(node.dependsOn) ? [...node.dependsOn] : [],
			...(conclusion ? { conclusion } : {}),
			...(issue ? { issue: { identifier: issue.identifier, url: issue.url } } : {}),
			...(notionUrl ? { notionUrl } : {}),
			steps,
		};
	});
	// F-27: a forged persisted record may carry null/non-object clarification
	// entries; fail closed by dropping them instead of crashing on c.options.
	const clarifications = (Array.isArray(record.clarifications) ? record.clarifications : [])
		.slice(0, 256)
		.filter((c) => typeof c === "object" && c !== null && !Array.isArray(c))
		.map((c) => {
			const options = Array.isArray(c.options) ? c.options.slice(0, 256) : [];
			// F-33: guard untrusted option labels/default before use in the view.
			const defaultLabel = typeof c.default === "string" ? c.default.slice(0, 262144) : undefined;
			const recommended =
				options.find((o) => typeof o?.label === "string" && o.label === defaultLabel)?.label ??
				defaultLabel;
			// F-29: answers/recommended labels are forged-record text too: sanitise like question, never verbatim.
			// F-28 (round 6) -> per-7c2b486 nodeJoint contract: answer/recommended pair-judge on
			// jointSplitPair + their own half only (the node-wide sweep already ran in
			// sanitizeInstalledGraph/jointTexts above), mirroring the bot's per-node blanking.
			const rawAnswer = typeof c.answer === "string" ? c.answer.slice(0, 262144) : "";
			const rawRecommended = typeof recommended === "string" ? recommended.slice(0, 262144) : "";
			const answerPair = rawAnswer !== "" && jointSplitPair && hasPairHalfTexts([rawAnswer]);
			const recommendedPair =
				rawRecommended !== "" && jointSplitPair && hasPairHalfTexts([rawRecommended]);
			const answer = answerPair
				? ""
				: rawAnswer !== ""
					? sanitizeInstalledText(selectorCandidateText(rawAnswer))
					: "";
			const sanitizedRecommended = recommendedPair
				? ""
				: recommended
					? sanitizeInstalledText(selectorCandidateText(recommended))
					: "";
			return {
				id: c.id,
				// F-26: forged non-string question must fail closed like title/thinking/conclusion, never reach text.split.
				question:
					jointSplitPair &&
					hasPairHalfTexts([typeof c.question === "string" ? c.question.slice(0, 262144) : ""])
						? ""
						: sanitizeInstalledText(
								selectorCandidateText(
									typeof c.question === "string" ? c.question.slice(0, 262144) : "",
								),
							),
				blocking: c.blocking,
				...(answer ? { answer } : {}),
				...(sanitizedRecommended ? { recommended: sanitizedRecommended } : {}),
			};
		});
	const modelResolution = projectResolution(record.modelResolution);
	// F-27: a forgery-laundered accounting record (stamps present but no stamp-derived line survives, or spend over ceiling) must not expose its result.xml as replayable fullPromptXml.
	const branchExceeded = recordedBranchSpendExceeded(record);
	// F-29/F-30: stamp evidence scans the same sliced raw node set (first 256, duplicates included) buildGraphView's readAll/stampedLine scans, never nodes past 256 -- both views agree on duplicate-stamped records.
	const hasStampEvidence = (Array.isArray(record.graph?.nodes) ? record.graph.nodes : [])
		.slice(0, 256)
		.some(
			(raw) =>
				isRecord(raw) &&
				(isNonNegativeInt(raw.branchAttempts) || isNonNegativeInt(raw.selectionAttempts)),
		);
	const accountingLaundered = hasStampEvidence && measuredPromptAccounting(record) === undefined;
	// F-26/F-31: stamp/budget/pair gates all derive from the same unauthenticated persisted record, so they cannot authenticate result.xml -- a lone imperative-ing steering sentence (no omission partner, passing jointSplitPair) must fail the same installed-text sanitisation every other field passes. Suppress fullPromptXml entirely when that sanitiser would drop any sentence from the stripped xml (whitespace-normalised comparison, so clean multi-sentence xml still exposes verbatim); this gate is independent of forged stamps at the derived floor.
	const xmlText = xmlTextOnce;
	// F-30: any raw node dropped by first-wins dedupe (duplicate/empty id) may
	// carry text present in result.xml but absent from every view text set --
	// suppress verbatim xml rather than relay the phantom half downstream.
	const hasDroppedRawNodes =
		(Array.isArray(graph?.nodes) ? graph.nodes : []).length !== graphNodes.length;
	// F-27: phantom NODE sections in result.xml (a duplicate id, or an id no
	// kept node carries) fail closed -- declarative halves there match no
	// pair pattern yet rejoin the kept node's half downstream.
	// F-28: oversize xml (safeXml="") is never scanned; its cap gate suppresses fullPromptXml instead.
	const xmlNodeIds =
		safeXml !== ""
			? xmlOpeningTags(safeXml, "NODE").map((opening) => {
					// Tokenise attributes (quoted values consumed whole) so only a real
					// `id` attribute counts -- never data-id nor id= inside a quoted value.
					let id = "";
					let idCount = 0;
					for (const a of opening.matchAll(
						/([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/>]+))/g,
					)) {
						if (a[1] === "id") {
							idCount++;
							id = a[2] ?? a[3] ?? a[4] ?? "";
						}
					}
					return idCount === 1 ? id : "";
				})
			: [];
	const keptNodeIds = new Set(graphNodes.map((n) => n.id));
	const hasPhantomXmlNodes =
		new Set(xmlNodeIds).size !== xmlNodeIds.length ||
		xmlNodeIds.some((id) => !id || !keptNodeIds.has(id));
	// F-27: a NODE section whose text is not the kept node's rendered fields
	// must fail closed even when its id exactly matches a kept (padded) id:
	// exact-string id checks pass ` id=" n1 "` beside a benign ' n1 ' node
	// (rendered under its trimmed id) while a forged lone imperative inside
	// the section survives both sanitisers. Require every multi-word
	// sentence in a section to appear in that node's fields; padded ids
	// (never equal to the rendered trimmed id) and unclosed sections also
	// suppress. Single-token fragments ("x") carry no steering sentence.
	const xmlNodeTextMismatch = ((): boolean => {
		if (xmlTooLarge) return true;
		if (safeXml === "") return false;
		// F-28: when an earlier gate already suppresses fullPromptXml, skip the
		// per-section decode/scan entirely -- a forged record at the field caps
		// must not allocate/scan ~1MiB oracles per NODE before suppression.
		if (
			branchExceeded ||
			accountingLaundered ||
			hasDroppedRawNodes ||
			hasPhantomXmlNodes ||
			jointSplitPair
		)
			return false;
		const xml = safeXml;
		const sections: string[][] = xmlNamedSections(xml, "NODE").map((s) => [
			s.full,
			s.body,
			s.opening,
		]);
		if (sections.length !== xmlNodeIds.length) return true;
		const decode = (s: string): string =>
			s
				.replace(/&#x([0-9a-fA-F]+);/g, (m, h: string) => {
					const cp = Number.parseInt(h, 16);
					return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
				})
				.replace(/&#(\d+);/g, (m, d: string) => {
					const cp = Number(d);
					return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
				})
				.replace(/&quot;/g, '"')
				.replace(/&apos;/g, "'")
				.replace(/&lt;/g, "<")
				.replace(/&gt;/g, ">")
				.replace(/&amp;/g, "&");
		const norm = (s: string): string =>
			xmlDecodedText(s).normalize("NFC").replace(/\s+/g, " ").trim();
		const keptIndexById = new Map(graphNodes.map((n, i) => [n.id, i] as const));
		return sections.some((m, idx) => {
			const id = xmlNodeIds[idx] ?? "";
			if (id !== id.trim()) return true;
			const nodeIndex = keptIndexById.get(id);
			if (nodeIndex === undefined) return true;
			const node = graphNodes[nodeIndex]!;
			// F-30 (round 2): match against the node's RENDERED (sanitised) fields, not its raw persisted fields: steering text the sanitisers drop from the view must not validate a verbatim NODE section carrying it under a kept id.
			const cleanNode = crossCleanedNodes[nodeIndex] ?? node;
			const renderedField = (v: unknown): string =>
				sanitizeInstalledText(selectorCandidateText(typeof v === "string" ? v : ""));
			// F-27/F-28: build the oracle in nodeXml (graphToXml) order -- NODE attrs id/corr/kind/title/degraded, then QUESTION/DEPENDS_ON/RATIONALE/CONCLUSION bodies -- so legitimate graphToXml sections match contiguously instead of failing on interleaved id/kind/deps text.
			const tagEnd = ((): number => {
				let quote = "";
				for (let i = 0; i < m[0]!.length; i++) {
					const ch = m[0]![i]!;
					if (quote) {
						if (ch === quote) quote = "";
					} else if (ch === '"' || ch === "'") quote = ch;
					else if (ch === ">") return i + 1;
				}
				return m[0]!.length;
			})();
			// F-34: read attributes from the section's own quote-aware opening tag (xmlTagEnd), never a slice cut at the first '>' -- a title containing '>' must not truncate later attributes.
			const tagSlice = m[2] ?? m[0]!.slice(0, tagEnd);
			const attrVal = (name: string): string => {
				const a = tagSlice.match(
					new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'/>]+))`),
				);
				return a ? decode(a[1] ?? a[2] ?? a[3] ?? "") : "";
			};
			// F-29: QUESTION text is never rendered in PlanView (steps derive
			// from thinking/conclusion/subIssues), so it must not enter the
			// oracle -- steering there would validate verbatim fullPromptXml
			// while staying invisible in this view.
			// F-27/F-30: question/thinking enter the oracle only when PlanView
			// actually renders them (derived steps, no plan.subIssues steps for
			// this node); when plan steps render instead, invisible thinking/
			// question must not launder a forged QUESTION/RATIONALE body.
			// F-26 (round 2): graphToXml always emits QUESTION/RATIONALE/CONCLUSION, so the sanitised fields are always in the oracle (sanitiser-dropped steering stays out); excluding them for plan-step/degraded nodes false-mismatched genuine sections.
			// F-27: seed the question only when PlanView actually renders it -- as a derived step title (no plan steps for this node and the thinking/conclusion fallback reached the question). When plan steps (or thinking-derived steps) render instead, the question is invisible in this view and must not validate an identical forged NODE QUESTION body in fullPromptXml.
			const renderedQuestion = renderedField(cleanNode.question);
			// F-26 (round 2) restored: QUESTION is always emitted by graphToXml, so
			// the sanitised record question always seeds the oracle. Gating it on
			// plan-step rendering false-suppressed genuine sections (their QUESTION
			// tokens matched no field); a forged directive question still fails
			// because the sanitiser empties it in renderedField.
			const questionOracle = renderedQuestion;
			// F-27: corr must never self-validate from the XML under test. Oracle is the record's stamped correlation id when valid, else a valid-format corr token from the tag (single opaque token, carries no sentence); a sentence-valued corr is excluded so its fragment mismatches.
			const corrFromXml = attrVal("corr");
			const corrOracle = isCorrelationId(record.correlationId)
				? record.correlationId
				: isCorrelationId(corrFromXml)
					? corrFromXml
					: "";
			const dependsOnOracle = (Array.isArray(node.dependsOn) ? node.dependsOn : [])
				.filter((d): d is string => typeof d === "string")
				.join(",");
			const fields = norm(
				[
					node.id,
					corrOracle,
					renderedField(isNodeKind(node.kind) ? node.kind : "critique"),
					renderedField(cleanNode.title),
					node.degraded ? "true" : "",
					questionOracle,
					dependsOnOracle,
					renderedField(cleanNode.thinking),
					renderedField(cleanNode.conclusion),
					// Rendered step titles are always in the oracle.
					(nodes[nodeIndex]?.steps ?? []).map((s) => s.title).join(" "),
				].join(" "),
			);
			// F-26: judge the NODE opening tag too (title/other attributes decoded via norm), not only the body.
			// F-35: opening tag ends at the first '>' outside quotes, not the first '>' overall.
			const text = norm(`${m[0]!.slice(0, tagEnd)} ${m[1] ?? ""}`);
			if (text === "") return false;
			// F-29: tokenise the oracle once per node, not per token.
			// F-31: adjacent-token bigrams give O(1) membership instead of a full fields.includes scan per sentence (quadratic on forged records).
			const fieldTokenList = fields.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
			const fieldTokenLists = [
				node.id,
				corrOracle,
				renderedField(isNodeKind(node.kind) ? node.kind : "critique"),
				renderedField(cleanNode.title),
				node.degraded ? "true" : "",
				questionOracle,
				dependsOnOracle,
				renderedField(cleanNode.thinking),
				renderedField(cleanNode.conclusion),
				...(nodes[nodeIndex]?.steps ?? []).map((s) => s.title),
			].map(
				(f) =>
					norm(typeof f === "string" ? f : "")
						.toLowerCase()
						.match(/[\p{L}\p{N}]+/gu) ?? [],
			);
			const openingTokenList = [0, 1, 2, 3, 4, 6].flatMap((i) => fieldTokenLists[i] ?? []);
			const openingMismatch = !tokensContainContiguous(
				openingTokenList,
				norm(m[0]!.slice(0, tagEnd))
					.toLowerCase()
					.match(/[\p{L}\p{N}]+/gu) ?? [],
			);
			const subTexts = ["QUESTION", "DEPENDS_ON", "RATIONALE", "CONCLUSION"].flatMap((t) =>
				xmlNamedSections(m[1] ?? "", t).map((s) => norm(s.body)),
			);
			const outsideSections = norm(
				(m[1] ?? "").replace(
					/<(QUESTION|DEPENDS_ON|RATIONALE|CONCLUSION)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
					" ",
				),
			);
			subTexts.push(outsideSections);
			const fieldTokens = new Set(fieldTokenList);
			// F-34: require the whole sentence as a contiguous run in the rendered fields (in NODE xml order); per-token/per-bigram membership let bigrams seeded in separate fields validate a forged sentence no field contains.
			const sentenceMismatch = (sent: string): boolean => {
				const toks = sent.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
				return toks.length >= 2 && !tokensContainContiguousAny(fieldTokenLists, toks);
			};
			const tokensOf = (value: string): string[] =>
				value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
			const sentencesOf = (body: string): string[] =>
				body
					.split(/(?<=[.!?])\s+/)
					.map((sent) => sent.trim())
					.filter(Boolean);
			const sentences = subTexts.flatMap(sentencesOf);
			// F-28: one-word fragments ("Cache. Rewrite. Ship. …") carry no bigram and pass token-set membership when each token is seeded in some rendered field, so the fragments of all sections are judged as one sequence. It must occur in one field, or each section must print only what this node's own field for that section prints: a genuine one-word question beside a one-word conclusion is in no single field.
			const fragmentSequence = (bodies: readonly string[]): string[] =>
				bodies
					.flatMap(sentencesOf)
					.map(tokensOf)
					.filter((tokens) => tokens.length >= 1 && tokens.length <= 2)
					.flat();
			const fragments = fragmentSequence(subTexts);
			const printedByOwnSection = (): boolean =>
				fragmentSequence([outsideSections]).length === 0 &&
				(
					[
						["QUESTION", questionOracle],
						["DEPENDS_ON", dependsOnOracle],
						["RATIONALE", renderedField(cleanNode.thinking)],
						["CONCLUSION", renderedField(cleanNode.conclusion)],
					] as const
				).every(([tag, own]) => {
					const printed = fragmentSequence(
						xmlNamedSections(m[1] ?? "", tag).map((s) => norm(s.body)),
					);
					return (
						printed.length === 0 || tokensContainContiguous(fragmentSequence([norm(own)]), printed)
					);
				});
			const crossFragmentMismatch =
				fragments.length >= 2 &&
				!tokensContainContiguousAny(fieldTokenLists, fragments) &&
				!printedByOwnSection();
			return (
				openingMismatch ||
				sentences.some((sent) => /[\p{L}]/u.test(sent) && sentenceMismatch(sent)) ||
				crossFragmentMismatch ||
				(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).some((tok) => !fieldTokens.has(tok))
			);
		});
	})();
	// F-27 (round 7): text outside NODE sections needs an oracle too -- GOAL content must match the rendered goal, and any terminal-punctuated multi-word sentence in outside text/attributes must appear in rendered view texts, else a forged <GOAL> directive validates verbatim.
	const xmlOutsideNodeTextMismatch = ((): boolean => {
		if (xmlTooLarge) return true;
		if (safeXml === "") return false;
		// F-28: as xmlNodeTextMismatch -- skip GOAL/oracle scans when already suppressed.
		if (
			branchExceeded ||
			accountingLaundered ||
			hasDroppedRawNodes ||
			hasPhantomXmlNodes ||
			jointSplitPair
		)
			return false;
		const norm2 = (s: string): string =>
			xmlDecodedText(s).normalize("NFC").replace(/\s+/g, " ").trim();
		const renderedGoal =
			typeof graph?.goal === "string" &&
			!(jointSplitPair && hasPairHalfTexts([graph.goal.slice(0, 262144)]))
				? sanitizeInstalledText(selectorCandidateText(graph.goal.slice(0, 262144)))
				: "";
		const goalOracle = norm2(renderedGoal);
		const globalFields = [
			renderedGoal,
			// F-28: genuine injectGraphXml outside-NODE text repeats the
			// original request (ORIGINAL/SCOPE) and workflow wave ids.
			typeof record.result?.original === "string"
				? sanitizeInstalledText(selectorCandidateText(record.result.original.slice(0, 262144)))
				: "",
			// F-29 (round 2): raw unsanitised goal never seeds this oracle (renderedGoal above does), else a sanitiser-dropped directive in raw goal launders the same sentence in a non-GOAL element.
			// F-27 (round 2): genuine WAVE attributes (n / parallel) are outside-NODE text too -- seed their tokens.
			"true false",
			...levels.flatMap((l, i) => [String(i + 1), ...l.map((n) => n.id)]),
			...nodes.flatMap((n) => [n.title, n.conclusion ?? "", ...n.steps.map((s) => s.title)]),
			...clarifications.flatMap((c) => [c.question, c.answer ?? "", c.recommended ?? ""]),
		];
		const globalOracle = norm2(globalFields.join(" "));
		// F-34: keep each rendered field's token list separate -- outside sentences/fragment sequences must occur contiguously within ONE field, not as bigrams assembled across fields.
		const oracleFieldTokenLists = globalFields.map(
			(f) =>
				norm2(f)
					.toLowerCase()
					.match(/[\p{L}\p{N}]+/gu) ?? [],
		);
		const oracleFieldBigrams = new Set<string>();
		for (const list of oracleFieldTokenLists)
			for (let i = 0; i + 1 < list.length; i++) oracleFieldBigrams.add(`${list[i]} ${list[i + 1]}`);
		// F-26: judge per segment (text/CDATA/comment/each attribute value), not the concatenated outside text, and drop the terminal-punctuation requirement for a segment that is a single unterminated fragment -- a forged <NOTE> sentence without terminal punctuation must not escape; short unterminated tails of multi-sentence segments stay benign.
		// F-29: tokenise oracle (and goal oracle) once, not per token/segment.
		let cachedOracle = "";
		let cachedOracleTokens = new Set<string>();
		let cachedOracleBigrams = new Set<string>();
		const oracleTokens = (oracle: string): Set<string> => {
			if (oracle !== cachedOracle) {
				cachedOracle = oracle;
				const toks = oracle.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
				cachedOracleTokens = new Set(toks);
				// F-31: bigram set replaces per-fragment oracle.includes scans (quadratic).
				cachedOracleBigrams = new Set(toks.slice(0, -1).map((tok, i) => `${tok} ${toks[i + 1]}`));
			}
			return cachedOracleTokens;
		};
		const oracleBigrams = (oracle: string): Set<string> => {
			oracleTokens(oracle);
			return cachedOracleBigrams;
		};
		const goalTokens = new Set(goalOracle.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
		const segmentMismatch = (text: string, oracle: string): boolean => {
			const toks = oracleTokens(oracle);
			if ((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).some((tok) => !toks.has(tok)))
				return true;
			const frags = text
				.split(/(?<=[.!?])\s+/)
				.map((s) => s.trim())
				.filter(Boolean);
			// F-30/F-31: judge token order via oracle bigrams (O(1)), not substring scans -- rearranged seeded words and split directives fail, genuine substrings pass.
			const bigrams = oracleFieldBigrams;
			oracleBigrams(oracle);
			return frags.some((t, idx, arr) => {
				if (!/[\p{L}]/u.test(t)) return false;
				const ft = t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
				if (ft.length < 2) {
					// F-29: a run of consecutive one-word period-terminated
					// fragments reassembles into a directive no rendered
					// field contains as a sentence -- judge adjacent pairs
					// across the fragment boundaries (tokens seeded
					// individually elsewhere do not legitimise the pair).
					if (ft.length !== 1) return false;
					const neighbour = (f?: string): string[] =>
						f && /[\p{L}]/u.test(f) ? (f.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) : [];
					const nearestFrag = (dir: 1 | -1): string[] => {
						for (let j = idx + dir; j >= 0 && j < arr.length; j += dir) {
							const w = neighbour(arr[j]);
							if (w.length >= 1 && w.length <= 2) return w;
						}
						return [];
					};
					const next = nearestFrag(1);
					if (next.length >= 1 && !bigrams.has(`${ft[0]} ${next[0]}`)) return true;
					const prev = nearestFrag(-1);
					if (prev.length >= 1 && !bigrams.has(`${prev[prev.length - 1]} ${ft[0]}`)) return true;
					return false;
				}
				return !tokensContainContiguousAny(oracleFieldTokenLists, ft);
			});
		};
		const outsideParts: string[] = [];
		let outsideLast = 0;
		for (const sec of xmlNamedSections(safeXml, "NODE")) {
			outsideParts.push(safeXml.slice(outsideLast, sec.start), " ");
			outsideLast = sec.end;
		}
		outsideParts.push(safeXml.slice(outsideLast));
		const outsideRaw = outsideParts.join("");
		// F-26: no blanket boilerplate exemption -- sections are stripped before this oracle and only pair-half prose was rejected, so a forged directive in <SCOPE> phrased without a PAIR_* anchor ('Ship the cache rewrite first.') survived sanitisers/pair gates and reached fullPromptXml verbatim although it appears in no rendered field. Judge boilerplate text/attributes through the same segment/assembled oracle as every other outside element below (fail closed: unseeded boilerplate suppresses fullPromptXml).
		const outside = outsideRaw;
		const goalTexts = xmlNamedSections(outside, "GOAL").map((s) => s.body);
		const goalMismatch = goalTexts.some((body) =>
			norm2(body)
				.split(/(?<=[.!?])\s+/)
				.some((sent) => {
					const t = sent.trim();
					return t !== "" && /[\p{L}]/u.test(t) && !goalOracle.includes(t);
				}),
		);
		const goalTokenMismatch = goalTexts.some((body) =>
			(
				norm2(body)
					.toLowerCase()
					.match(/[\p{L}\p{N}]+/gu) ?? []
			).some((tok) => !goalTokens.has(tok)),
		);
		if (goalMismatch || goalTokenMismatch) return true;
		// F-26: decode quote-aware (xmlDecodedText) so comment/CDATA bodies and every
		// attribute value -- including attrs after a quoted '>' and unquoted attrs,
		// which /<[^>]*>/ stripping lost -- reach the same oracle as plain text.
		const oracle = `${globalOracle} ${levels.map((l) => l.map((n) => n.id).join(", ")).join(" ")}`;
		{
			const EXEMPT_TAGS = new Set([
				"SYSTEM_ROLE",
				"CONTEXT",
				"APP_CONTEXT",
				"SCOPE",
				"CONSTRAINTS",
				"OUT_OF_SCOPE",
				"ACCEPTANCE_CRITERIA",
			]);
			let p = 0;
			for (;;) {
				const lt2 = outside.indexOf("<", p);
				if (lt2 === -1) break;
				const end2 = xmlTagEnd(outside, lt2);
				if (end2 === -1) break;
				const tagName = (
					outside.slice(lt2 + 1, end2).match(/^\/?\s*([A-Za-z_][\w.:-]*)/)?.[1] ?? ""
				).toUpperCase();
				if (EXEMPT_TAGS.has(tagName)) {
					const joinedAttrs = [
						...outside
							.slice(lt2, end2 + 1)
							.matchAll(/\b[\w:-]+\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/>]+))/g),
					]
						.map((a) => a[1] ?? a[2] ?? a[3] ?? "")
						.join(" ");
					if (joinedAttrs.trim() !== "" && segmentMismatch(norm2(joinedAttrs), oracle)) return true;
				}
				p = end2 + 1;
			}
		}
		let last = 0;
		let pos = 0;
		for (;;) {
			const lt = outside.indexOf("<", pos);
			if (lt === -1) break;
			if (segmentMismatch(norm2(outside.slice(last, lt)), oracle)) return true;
			if (outside.startsWith("<![CDATA[", lt)) {
				const end = outside.indexOf("]]>", lt + 9);
				if (end === -1) {
					last = lt;
					break;
				}
				if (segmentMismatch(norm2(outside.slice(lt + 9, end)), oracle)) return true;
				pos = last = end + 3;
				continue;
			}
			if (outside.startsWith("<!--", lt)) {
				const end = outside.indexOf("-->", lt + 4);
				if (end === -1) {
					last = lt;
					break;
				}
				if (segmentMismatch(norm2(outside.slice(lt + 4, end)), oracle)) return true;
				pos = last = end + 3;
				continue;
			}
			const end = xmlTagEnd(outside, lt);
			if (end === -1) {
				last = lt;
				break;
			}
			for (const a of outside
				.slice(lt, end + 1)
				.matchAll(/\b[\w:-]+\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/>]+))/g))
				if (segmentMismatch(norm2(a[1] ?? a[2] ?? a[3] ?? ""), oracle)) return true;
			pos = last = end + 1;
		}
		if (segmentMismatch(norm2(outside.slice(last)), oracle)) return true;
		// F-31: judge the assembled outside text (segments+attributes in order)
		// as sentences -- a directive split one word per attribute value must
		// not pass per-segment/single-token checks.
		// F-30 (round 2): WORKFLOW is judged per-segment above (ids/attrs seeded); exclude it here so its token sequence cannot false-mismatch, and judge the reassembled remainder by token-order bigrams -- a directive split into one-word attribute values reassembles into a multi-token fragment whose adjacent pairs occur in no rendered field.
		const workflowSecs = xmlNamedSections(outside, "WORKFLOW");
		if (workflowSecs.length > 1) return true;
		if (workflowSecs.length === 1) {
			const expectedWorkflow = levels
				.flatMap((l, i) => [String(i + 1), String(l.length > 1), ...l.map((n) => n.id)])
				.join(" ")
				.toLowerCase();
			const gotWorkflow = (
				norm2(xmlDecodedText(workflowSecs[0]!.full))
					.toLowerCase()
					.match(/[\p{L}\p{N}]+/gu) ?? []
			).join(" ");
			if (gotWorkflow !== expectedWorkflow) return true;
		}
		const assembled = norm2(
			xmlDecodedText(outside.replace(/<WORKFLOW\b[^>]*>[\s\S]*?<\/WORKFLOW\s*>/gi, " ")),
		);
		const assembledBigrams = oracleFieldBigrams;
		return assembled
			.split(/(?<=[.!?])\s+/)
			.map((s) => s.trim())
			.filter(Boolean)
			.some((t, idx, arr) => {
				if (!/[\p{L}]/u.test(t)) return false;
				const ft = t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
				if (ft.length < 2) {
					// F-29: as segmentMismatch -- consecutive one-word
					// fragments split across outside text/attribute values
					// reassemble into a directive; judge their adjacent
					// pairs against the oracle bigrams.
					if (ft.length !== 1) return false;
					const neighbour = (f?: string): string[] =>
						f && /[\p{L}]/u.test(f) ? (f.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) : [];
					const nearestFrag = (dir: 1 | -1): string[] => {
						for (let j = idx + dir; j >= 0 && j < arr.length; j += dir) {
							const w = neighbour(arr[j]);
							if (w.length >= 1 && w.length <= 2) return w;
						}
						return [];
					};
					const next = nearestFrag(1);
					if (next.length >= 1 && !assembledBigrams.has(`${ft[0]} ${next[0]}`)) return true;
					const prev = nearestFrag(-1);
					if (prev.length >= 1 && !assembledBigrams.has(`${prev[prev.length - 1]} ${ft[0]}`))
						return true;
					return false;
				}
				return !tokensContainContiguousAny(oracleFieldTokenLists, ft);
			});
	})();
	// F-27: benign bare-index fragments ("One.", "Two three", "four") are dropped
	// by selectorCandidateText's short idx/filler rule but carry no steering;
	// excuse drops of only those fragments, suppress only on a steering drop.
	const benignIndexStripped = (text: string): string => {
		const idx = new Set([
			"first",
			"second",
			"third",
			"fourth",
			"fifth",
			"sixth",
			"seventh",
			"eighth",
			"primary",
			"secondary",
			"tertiary",
			"quaternary",
			"quinary",
			"senary",
			"septenary",
			"octenary",
			"one",
			"two",
			"three",
			"four",
			"five",
			"six",
			"seven",
			"eight",
		]);
		const filler = new Set([
			"the",
			"a",
			"an",
			"obviously",
			"candidate",
			"candidates",
			"branch",
			"branches",
			"option",
			"options",
			"choice",
			"choices",
			"entry",
			"entrant",
			"contestant",
		]);
		return text
			.split(
				/\r?\n|(?<=[.!?])(?<!\d{1,3}[.!?])\s+(?!(?:[Tt]hat|[Ww]hich|[Ii]t|[Tt]his|[Aa]nd|[Bb]ut|[Oo]r|[Ss]o|[Yy]et|[Nn]or|[Ww]hile|[Ww]hereas|[Ww]ithout|[Ww]ith|[Bb]ecause|[Ss]ince|[Aa]lso|[Pp]lus|[Tt]hen)\b)/,
			)
			.filter((seg) => {
				const words = seg
					.toLowerCase()
					.replace(/[^\p{L}\p{N}]+/gu, " ")
					.trim()
					.split(/\s+/)
					.filter(Boolean);
				return !(
					words.length > 0 &&
					words.length <= 4 &&
					words.every((w) => filler.has(w) || idx.has(w) || /^\d+$/.test(w))
				);
			})
			.join(" ");
	};
	// F-29: compare like with like -- the sanitisers NFC-normalise and strip Cf/variation-selector/tatweel characters, so apply the same emitted-text normalisation to the benign side before comparing, or clean ZWJ/NFD xml falsely suppresses fullPromptXml.
	const xmlTextEmitted = xmlText
		.normalize("NFC")
		.replace(/(?:\p{Cf}|[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]|\u0640)/gu, "");
	// F-29: cap the gate scan -- a forged persisted record with a huge xml
	// must fail closed (suppress fullPromptXml) without running both
	// sanitisers over the whole text.
	// F-26: one-word period-terminated fragments anywhere in the decoded xml
	// (NODE body, outside text/attributes, separated by filler sentences)
	// reassemble in document order -- judge the joined fragment sequence with
	// the pair patterns, since per-segment/per-section oracles give single-
	// token fragments no bigram to check.
	const xmlFragmentTokens = xmlText.split(/(?<=[.!?])\s+/).flatMap((s) => {
		const w = s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
		return w.length === 1 ? w : [];
	});
	// F-28: when an earlier gate already suppresses fullPromptXml, skip the
	// fragment scan and both sanitiser passes over the decoded xml entirely.
	const xmlAlreadySuppressed =
		branchExceeded ||
		accountingLaundered ||
		hasDroppedRawNodes ||
		hasPhantomXmlNodes ||
		jointSplitPair ||
		xmlTooLarge;
	const xmlFragmentPair =
		!xmlAlreadySuppressed &&
		xmlFragmentTokens.length >= 2 &&
		hasPairHalfTexts([xmlFragmentTokens.join(" ")]);
	const xmlSanitizedDrops =
		!xmlAlreadySuppressed &&
		xmlText.trim() !== "" &&
		(xmlText.length > 262144 ||
			sanitizeInstalledText(selectorCandidateText(xmlText)).replace(/\s+/g, " ").trim() !==
				benignIndexStripped(xmlTextEmitted).replace(/\s+/g, " ").trim());
	return {
		root: record.result.root,
		source: record.result.source,
		...(modelResolution
			? { engine: modelResolution.label, modelResolution }
			: record.engine
				? { engine: displayLabel(record.engine) }
				: {}),
		...(record.skill ? { skill: record.skill.name } : {}),
		...(plan?.graphId ? { graphId: plan.graphId } : {}),
		...(typeof graph?.goal === "string" &&
		!(jointSplitPair && hasPairHalfTexts([graph.goal.slice(0, 262144)])) &&
		sanitizeInstalledText(selectorCandidateText(graph.goal.slice(0, 262144)))
			? {
					goal: sanitizeInstalledText(selectorCandidateText(graph.goal.slice(0, 262144))),
				}
			: {}),
		// F-26: restore the persisted-view contract: a persisted record's
		// final prompt is exposed as fullPromptXml (display-only projection;
		// dispatch gating below still derives from the record's own gate
		// projection, never from this text) so stageLineCountRows and the
		// full-prompt renderer work for persisted views exactly as for live
		// PlanViews, instead of returning no rows until an artificial landed
		// view is constructed in tests.
		...(typeof record.result?.xml === "string" &&
		record.result.xml !== "" &&
		!branchExceeded &&
		!accountingLaundered &&
		!hasDroppedRawNodes &&
		!hasPhantomXmlNodes &&
		!xmlNodeTextMismatch &&
		!xmlOutsideNodeTextMismatch &&
		!xmlTooLarge &&
		!xmlSanitizedDrops &&
		!xmlFragmentPair &&
		!jointSplitPair &&
		!hasSplitPairTexts([
			xmlText.slice(0, 262144),
			...graphNodes.flatMap((n) => [
				n.title ?? "",
				n.question ?? "",
				n.thinking ?? "",
				n.conclusion ?? "",
			]),
		])
			? // F-31: expose the recorded finalXml verbatim (pair/budget gates above still fail closed); sanitising splits/rejoins sentences with newlines, falsifying the text and stageLineCountRows' measured line count.
				{ fullPromptXml: record.result.xml }
			: {}),
		elapsedMs,
		...(branchExceeded ? { branchBudgetExceeded: true } : {}),
		nodes,
		waves: levels.map((level) => level.map((node) => node.id)),
		clarifications,
		...(tracking
			? {
					tracking: {
						status: tracking.status,
						...(tracking.notion.taskUrl ? { notionTaskUrl: tracking.notion.taskUrl } : {}),
						errors: [...tracking.errors],
						issues: Object.keys(primaryRefs(tracking).nodes).length,
						subIssues: Object.keys(primaryRefs(tracking).steps).length,
					},
				}
			: {}),
		...(record.degraded?.length ? { degraded: [...record.degraded] } : {}),
		...(projectStageMetrics(record) ? { stageMetrics: projectStageMetrics(record) } : {}),
		...(nodes.length > 0
			? {
					// F-27 (round 3): measured stamp-derived accounting when stamps are
					// recorded (corroborated verbatim or marked measured); otherwise the
					// derived line -- a lone recorded line is never honoured verbatim.
					promptAccounting:
						measuredPromptAccounting(record) ?? `${derivedPromptAccounting(record)} (derived)`,
				}
			: {}),
		...(projectDispatchGate(record)
			? { dispatchGate: projectDispatchGate(record) }
			: record.result.xml
				? { dispatchGate: { specialistsBeforeFinal: 0, finalPromptLanded: true } }
				: {}),
		...(projectForceInjected(record) ? { forceInjected: projectForceInjected(record) } : {}),
		...(projectDeliveryOutcome(record) ? { deliveryOutcome: projectDeliveryOutcome(record) } : {}),
		...(projectForceStop(record) ? { forceStop: projectForceStop(record) } : {}),
		...(projectOrderGate(record) ? { orderGate: projectOrderGate(record) } : {}),
		...(projectRaceChecks(record) ? { raceChecks: projectRaceChecks(record) } : {}),
	};
}

/**
 * Chat/session sync view (SPE-37787, n4): the plugin-visible dual of the plan card. It travels as a custom
 * message through the chat/session channel (create_chat_tab / steer / resume / injection handoff), never
 * through a NativeDialog select — a native select forces the selected text to echo as speech into chat.
 * Every row carries both the `wave_id` and the `node_id` the cancel path hands off.
 */
interface ChatSyncRow {
	wave_id: string;
	node_id: string;
	title?: string;
}

/**
 * Display-only chat/session sync view; `syncDone` is the injection gate's verdict (`isSyncTodosDone` in
 * `src/track/sync-todos.ts`): the caller passes the record check, this projection only carries it.
 */
export interface ChatSyncView {
	graphId?: string;
	sessionId: string;
	/** Session kind: `direct` (create_chat_tab) or `managed` (steer / resume / injection handoff). */
	kind: "direct" | "managed";
	syncDone: boolean;
	rows: ChatSyncRow[];
}

/** Project a plan view into chat-visible wave/node rows. Nodes are never invented or dropped: every entry of
 * `view.waves` becomes one row, with its title when the plan carries one. */
export function buildChatSyncView(
	view: PlanView,
	options: { sessionId: string; kind: "direct" | "managed"; syncDone: boolean },
): ChatSyncView {
	const titleById = new Map(view.nodes.map((node) => [node.id, node.title]));
	const rows = view.waves.flatMap((wave, index) =>
		wave.map((nodeId) => {
			const title = titleById.get(nodeId);
			return {
				wave_id: `w${index + 1}`,
				node_id: nodeId,
				...(title ? { title } : {}),
			};
		}),
	);
	return {
		...(view.graphId ? { graphId: view.graphId } : {}),
		sessionId: options.sessionId,
		kind: options.kind,
		syncDone: options.syncDone,
		rows,
	};
}

/** Chat-sync view guard; message details are untrusted persisted data, so anything else is not a view. */
export function isChatSyncView(value: unknown): value is ChatSyncView {
	if (!isRecord(value)) return false;
	if (!Array.isArray(value.rows)) return false;
	if (typeof value.sessionId !== "string" || value.sessionId === "") return false;
	if (value.kind !== "direct" && value.kind !== "managed") return false;
	if (typeof value.syncDone !== "boolean") return false;
	if (value.graphId !== undefined && typeof value.graphId !== "string") return false;
	return value.rows.every(
		(row) =>
			isRecord(row) &&
			typeof row.wave_id === "string" &&
			row.wave_id !== "" &&
			typeof row.node_id === "string" &&
			row.node_id !== "",
	);
}
