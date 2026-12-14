// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { redactSecrets } from "../redact.ts";
import { clip } from "../resilience/limits.ts";
import {
	isTransientFailure,
	type RetryPolicy,
	unwrapRetryError,
	withRetry,
} from "../resilience/retry.ts";
import { abortableSleep } from "../resilience/sleep.ts";
import type { FlightThrottle } from "../resilience/throttle.ts";
import { isAbortError } from "../shared.ts";
import { nodeStepTitles } from "../track/plan.ts";
import {
	buildStageMetrics,
	promptAccounting as accountingLine,
	type StageMetrics,
} from "./double-uplift.ts";
import { readReport } from "../completion-report.ts";
import { TRUNCATED_REPLY, type UpliftResult } from "../types.ts";
import { escapeXml } from "../uplift/xml.ts";
import {
	dependencyLevels,
	extractJsonObject,
	graphSketch,
	injectGraphXml,
	isFallbackGraph,
	type NodeFill,
	normalizeGraph,
	parseNodeFill,
	parseSelectionReply,
	topoSort,
} from "./graph.ts";
import {
	GRAPH_SYSTEM_PROMPT,
	TOT_BRANCH_SYSTEM_PROMPT,
	TOT_SELECTOR_SYSTEM_PROMPT,
	TOT_WAVE_SELECTOR_SYSTEM_PROMPT,
} from "./prompts.ts";
import {
	allocateBranches,
	buildShapeBlock,
	buildTotEvidence,
	defaultBranchesForKind,
	derivedTopLevelCalls,
	parseWaveSelections,
	TOT_LENSES,
	type ShapeBlock,
} from "./shape.ts";
import {
	MAX_NODES,
	MAX_STEPS,
	MIN_NODES,
	MIN_STEPS,
	type SelectorMode,
	type ThoughtGraph,
	type ThoughtNode,
} from "./types.ts";

export interface ThinkResult extends UpliftResult {
	stageMetrics?: StageMetrics;
	/** Shape block (SHAPE §7.2): node/branch counts, dependency levels and record-only shape flags. */
	shape?: ShapeBlock;
	promptAccounting?: string;
	graph: ThoughtGraph;
	/** True when the graph fell back to boilerplate or any node fill is still failed after the repair pass. */
	partial?: boolean;
	/**
	 * Think stages that fell back to boilerplate: the graph structure, and node fills by id (graph order).
	 * `causes` holds one redacted single-line reason per failed fill; `repaired` the ids the repair pass refilled.
	 */
	degraded: {
		graph: boolean;
		fills: string[];
		causes?: Record<string, string>;
		repaired?: string[];
		/**
		 * Present only when the graph call itself failed with a completer report (it already classified and retried the
		 * failure): a redacted single-line cause. The provider is unavailable, so a later stage need not try it again.
		 */
		graphFailure?: string;
		/**
		 * Present when the graph fell back without a provider failure: the reply held no usable graph JSON, or it was cut
		 * off at its token limit. A redacted single-line cause. The node fills still ran.
		 */
		graphCause?: string;
	};
}

export interface RunThinkOptions {
	uplift: UpliftResult;
	complete: (system: string, user: string, signal?: AbortSignal) => Promise<string>;
	signal?: AbortSignal;
	minNodes?: number;
	maxNodes?: number;
	onProgress?: (message: string) => void;
	/** Fill independent nodes concurrently, level by level. Default 1 (sequential). */
	concurrency?: number;
	/** Structured progress, called synchronously (graph once, then node start/done pairs). */
	onEvent?: (event: ThinkEvent) => void;
	/** Extra attempts per node fill after the first, same model, kernel backoff between them. Default 2. */
	fillRetries?: number;
	/** One dependency-ordered repair pass over failed fills and the successors that read them. Default true. */
	repair?: boolean;
	/** Per-flight limiter every fill attempt acquires before it calls the model. */
	throttle?: FlightThrottle;
	/** Test seams for the retry backoff. */
	sleep?: typeof abortableSleep;
	random?: () => number;
}

type ThinkEvent =
	| {
			type: "graph";
			total: number;
			nodes: Array<{ id: string; title: string; kind: string; dependsOn: string[] }>;
	  }
	| {
			type: "node";
			phase: "start" | "done";
			id: string;
			title: string;
			kind: string;
			index: number;
			total: number;
			fallback?: boolean;
			steps?: string[];
	  };

const DEFAULT_FILL_RETRIES = 2;
const FILL_RETRY_BASE_MS = 500;
const FILL_RETRY_CAP_MS = 8000;
const CAUSE_MAX_CHARS = 200;
const GRAPH_REPLY_UNUSABLE = "graph reply held no usable graph JSON";

/** A completion that is not a closed 5-8 step rationale plus a closed conclusion. It retries like a transient failure. */
class FillRejectedError extends Error {
	constructor() {
		super(
			`node fill was not a closed rationale of ${MIN_STEPS}-${MAX_STEPS} steps plus a closed conclusion`,
		);
		this.name = "FillRejectedError";
	}
}

/**
 * The selector reply was unusable after retries, but branches survived: carry them so the node
 * falls back to the highest-priority surviving lens instead of degrading. Retries like any
 * FillRejectedError (each attempt refreshes the surviving branches).
 */
class SelectorFailedError extends FillRejectedError {
	readonly branches: BranchFill[];
	readonly failedBranches: FailedBranch[];
	constructor(branches: BranchFill[], failedBranches: FailedBranch[] = []) {
		super();
		this.name = "SelectorFailedError";
		this.branches = branches;
		this.failedBranches = failedBranches;
	}
}

/** A branch allocated but not surviving, carried so evidence can record it survived:false (F-16). */
interface FailedBranch {
	branchIndex: number;
	lens: string;
}

/** All branches of an attempt failed: carries the failed lenses so retries/fallback keep the full record. */
class BranchPhaseError extends FillRejectedError {
	readonly failedBranches: FailedBranch[];
	constructor(failedBranches: FailedBranch[], cause: unknown) {
		super();
		this.name = "BranchPhaseError";
		this.failedBranches = failedBranches;
		this.cause = cause;
	}
}

interface FillContext {
	opts: RunThinkOptions;
	policy: RetryPolicy;
	emit: (event: ThinkEvent) => void;
	progress: (message: string) => void;
	/** Ids of nodes whose fill is currently failed. */
	failed: Set<string>;
	selectionCalls: number;
	branchCalls: number;
	causes: Map<string, string>;
	/** The failed nodes whose failure carried a completer report: the provider failed, not the reply. */
	providerFailed: Set<string>;
}

/** Progress sinks are the caller's: one that throws must never fail the plan. */
function safely(call: () => void): void {
	try {
		call();
	} catch {
		// reason: a broken progress sink must not cost the user the plan
	}
}

async function ensureLive(signal: AbortSignal | undefined): Promise<void> {
	// An aborted signal makes the kernel's one abort-raising sleep reject with its AbortError and arms no timer.
	if (signal?.aborted) await abortableSleep(0, signal);
}

function predecessorBlock(graph: ThoughtGraph, node: ThoughtNode): string {
	const byId = new Map(graph.nodes.map((item) => [item.id, item]));
	const preds = node.dependsOn
		.map((id) => byId.get(id))
		.filter((item): item is ThoughtNode => Boolean(item));
	if (preds.length === 0) return "(no predecessors)";
	return preds
		.map((pred) => {
			const conclusion = pred.conclusion?.trim();
			const body =
				pred.degraded || !conclusion ? "(predecessor unavailable)" : escapeXml(conclusion);
			return `<predecessor id="${escapeXml(pred.id)}" title="${escapeXml(pred.title)}">\n${body}\n</predecessor>`;
		})
		.join("\n\n");
}

/** The uplift XML without its ORIGINAL element: each payload carries the prompt once, as the caller's own copy. */
function xmlWithoutOriginal(xml: string): string {
	return xml.replace(/<ORIGINAL>[\s\S]*?<\/ORIGINAL>\n?/g, "");
}

function graphUserPayload(uplift: UpliftResult): string {
	return `<original>${escapeXml(uplift.original)}</original>\n\n${xmlWithoutOriginal(uplift.xml)}`;
}

/** The branch lenses live in shape.ts (SHAPE §3.1): five base lenses plus second-pass variants, in branch order. */

/** One successful branch of a node's tree: the fill plus the lens that produced it. */
interface BranchFill {
	fill: NodeFill;
	lens: string;
	branchIndex: number;
}

/** The selected branch's fill, with every successful branch and the selected index into them. */
interface TreeFill extends NodeFill {
	branches: BranchFill[];
	failedBranches: FailedBranch[];
	selectedBranch: number;
	/** How the selection was produced (SHAPE §5.4); recorded in the node's totEvidence. */
	selectorMode: SelectorMode;
	/** The selector's reason, verbatim; a fixed literal for skip/fallback modes. */
	selectorReason: string;
}

/** Branches allocated to a node: its stamped allocation, else the S4.1 default for its kind. */
function branchCountFor(node: ThoughtNode): number {
	return node.allocatedBranches ?? defaultBranchesForKind(node.kind);
}

function totBranchUserPayload(
	uplift: UpliftResult,
	graph: ThoughtGraph,
	node: ThoughtNode,
	branchIndex: number,
): string {
	const lens = TOT_LENSES[branchIndex]!;
	return [
		`<original>${escapeXml(uplift.original)}</original>`,
		"",
		xmlWithoutOriginal(uplift.xml),
		"",
		`<graph_goal>${escapeXml(graph.goal)}</graph_goal>`,
		"<graph>",
		escapeXml(graphSketch(graph)),
		"</graph>",
		"",
		"<predecessors>",
		predecessorBlock(graph, node),
		"</predecessors>",
		"",
		`<current_node id="${escapeXml(node.id)}" kind="${escapeXml(node.kind)}" title="${escapeXml(node.title)}">`,
		escapeXml(node.question),
		"</current_node>",
		"",
		`<branch index="${branchIndex + 1}" of="${branchCountFor(node)}" lens="${escapeXml(lens.name)}">${escapeXml(lens.instruction)}</branch>`,
	].join("\n");
}

function selectorUserPayload(
	uplift: UpliftResult,
	graph: ThoughtGraph,
	node: ThoughtNode,
	branches: BranchFill[],
): string {
	return [
		`<original>${escapeXml(uplift.original)}</original>`,
		"",
		xmlWithoutOriginal(uplift.xml),
		"",
		`<graph_goal>${escapeXml(graph.goal)}</graph_goal>`,
		"",
		"<predecessors>",
		predecessorBlock(graph, node),
		"</predecessors>",
		"",
		`<current_node id="${escapeXml(node.id)}" kind="${escapeXml(node.kind)}" title="${escapeXml(node.title)}">`,
		escapeXml(node.question),
		"</current_node>",
		"",
		"<candidates>",
		...branches.map(
			(branch, index) =>
				`<candidate index="${index + 1}" lens="${escapeXml(branch.lens)}"><rationale>${escapeXml(branch.fill.thinking)}</rationale><conclusion>${escapeXml(branch.fill.conclusion)}</conclusion></candidate>`,
		),
		"</candidates>",
	].join("\n");
}

/** Whether a graph-call failure says the provider is down: a completer report, unless it reports a reply cut off at its token limit. */
function isProviderFailure(error: unknown): boolean {
	const report = readReport(unwrapRetryError(error));
	return report !== undefined && report.cause !== TRUNCATED_REPLY;
}

async function buildGraph(
	opts: RunThinkOptions,
	minNodes: number,
	maxNodes: number,
): Promise<{ graph: ThoughtGraph; fallback: boolean; failure?: string; cause?: string }> {
	const once = async () => {
		const raw = await opts.complete(
			GRAPH_SYSTEM_PROMPT,
			graphUserPayload(opts.uplift),
			opts.signal,
		);
		const graph = normalizeGraph(extractJsonObject(raw), opts.uplift.original, minNodes, maxNodes);
		// An unusable reply throws like any content failure: the shared catch retries it once, then
		// falls back to the boilerplate graph with GRAPH_REPLY_UNUSABLE as the cause.
		if (isFallbackGraph(graph)) throw new Error(GRAPH_REPLY_UNUSABLE);
		return { graph, fallback: false };
	};
	try {
		return await once();
	} catch (error) {
		if (isAbortError(error)) throw error;
		await ensureLive(opts.signal);
		// One retry when the reply (not the provider) failed: a malformed graph JSON or an
		// unusable reply is worth a second call, but a down provider would only repeat the failure.
		let failure = error;
		if (!isProviderFailure(error)) {
			try {
				return await once();
			} catch (retryError) {
				if (isAbortError(retryError)) throw retryError;
				await ensureLive(opts.signal);
				failure = retryError;
			}
		}
		const reason = describeCause(failure);
		return {
			graph: normalizeGraph(null, opts.uplift.original, minNodes, maxNodes),
			fallback: true,
			// A report means the completer judged and retried the failure itself: the provider, not the reply, failed.
			// A reply cut off at its token limit is the reply that failed, so the node fills still run and it is a cause.
			...(isProviderFailure(failure) ? { failure: reason } : { cause: reason }),
		};
	}
}

/** One raw model call under the flight throttle when given. Parsing (and noteSuccess) is the caller's, after a parseable result. */
async function rawCompletion(opts: RunThinkOptions, system: string, user: string): Promise<string> {
	const release = await opts.throttle?.acquire(opts.signal);
	try {
		return await opts.complete(system, user, opts.signal);
	} catch (error) {
		// Only a transient provider failure slows the flight; parse failures happen outside this call and never reach here.
		if (opts.throttle && !isAbortError(error)) {
			const verdict = isTransientFailure(error);
			if (verdict.transient) {
				opts.throttle.noteFailure(
					verdict.retryAfterMs === undefined ? undefined : { retryAfterMs: verdict.retryAfterMs },
				);
			}
		}
		throw error;
	} finally {
		release?.();
	}
}

/** One branch of a node's tree: one throttled call through one lens. Throws the raw failure; never writes the node. */
async function attemptBranch(
	opts: RunThinkOptions,
	graph: ThoughtGraph,
	node: ThoughtNode,
	branchIndex: number,
	noteBranch?: () => void,
): Promise<BranchFill> {
	noteBranch?.();
	const raw = await rawCompletion(
		opts,
		TOT_BRANCH_SYSTEM_PROMPT,
		totBranchUserPayload(opts.uplift, graph, node, branchIndex),
	);
	const fill = parseNodeFill(raw);
	if (!fill.ok) throw new FillRejectedError();
	opts.throttle?.noteSuccess();
	return { fill, lens: TOT_LENSES[branchIndex]!.name, branchIndex };
}

/** The selector call over the surviving branches; returns the presented-order index of the chosen branch and its reason. */
async function attemptSelection(
	opts: RunThinkOptions,
	graph: ThoughtGraph,
	node: ThoughtNode,
	branches: BranchFill[],
): Promise<{ selected: number; reason: string }> {
	const raw = await rawCompletion(
		opts,
		TOT_SELECTOR_SYSTEM_PROMPT,
		selectorUserPayload(opts.uplift, graph, node, branches),
	);
	const verdict = parseSelectionReply(raw, branches.length);
	if (verdict === undefined) throw new FillRejectedError();
	opts.throttle?.noteSuccess();
	return verdict;
}

/** Wave payload (SHAPE §5.2): every needing node with its candidates, one selector call for the wave. */
function waveSelectorUserPayload(
	uplift: UpliftResult,
	graph: ThoughtGraph,
	needing: Array<{ node: ThoughtNode; branches: BranchFill[] }>,
): string {
	const sections = needing.map(({ node, branches }) =>
		[
			`<node_to_select id="${escapeXml(node.id)}" kind="${escapeXml(node.kind)}" title="${escapeXml(node.title)}">`,
			escapeXml(node.question),
			"<candidates>",
			...branches.map(
				(branch, index) =>
					`<candidate index="${index + 1}" lens="${escapeXml(branch.lens)}"><rationale>${escapeXml(branch.fill.thinking)}</rationale><conclusion>${escapeXml(branch.fill.conclusion)}</conclusion></candidate>`,
			),
			"</candidates>",
			"</node_to_select>",
		].join("\n"),
	);
	return [
		`<original>${escapeXml(uplift.original)}</original>`,
		"",
		xmlWithoutOriginal(uplift.xml),
		"",
		`<graph_goal>${escapeXml(graph.goal)}</graph_goal>`,
		"",
		...sections,
	].join("\n");
}

/** ONE wave-bundled selector call over all needing nodes; missing/out-of-range verdicts stay absent. */
async function attemptWaveSelection(
	opts: RunThinkOptions,
	graph: ThoughtGraph,
	needing: Array<{ node: ThoughtNode; branches: BranchFill[] }>,
): Promise<Map<string, { selected: number; reason: string }>> {
	const raw = await rawCompletion(
		opts,
		TOT_WAVE_SELECTOR_SYSTEM_PROMPT,
		waveSelectorUserPayload(opts.uplift, graph, needing),
	);
	const counts = new Map(needing.map(({ node, branches }) => [node.id, branches.length] as const));
	const verdicts = parseWaveSelections(raw, counts);
	if (verdicts.size === 0) throw new FillRejectedError();
	opts.throttle?.noteSuccess();
	return verdicts;
}

/**
 * The branch phase of one fill attempt: a depth-1 tree of the node's allocated branches in parallel
 * (SHAPE §4), returning every surviving branch in lens order. An abort in any branch wins over every
 * other outcome and short-circuits the tree without waiting for sibling branches to settle; with no
 * survivors the lowest-index branch failure is the attempt's failure.
 */
async function attemptBranches(
	opts: RunThinkOptions,
	graph: ThoughtGraph,
	node: ThoughtNode,
	noteBranch?: () => void,
): Promise<{ branches: BranchFill[]; failed: FailedBranch[] }> {
	const count = branchCountFor(node);
	const branches = Array.from({ length: count }, (_, branchIndex) =>
		attemptBranch(opts, graph, node, branchIndex, noteBranch),
	);
	// The first abort rejection settles the race at once: a hanging sibling may only settle on a signal that fires
	// after this attempt returns, so waiting for allSettled could wait forever. Non-abort rejections never settle
	// the watcher. allSettled attaches a handler to every branch (and never rejects itself), so branches abandoned
	// by an abort win can never surface as unhandled rejections.
	const { promise: abortWatcher, reject: rejectOnAbort } = Promise.withResolvers<never>();
	for (const branch of branches) {
		void branch.then(undefined, (reason: unknown) => {
			const root = unwrapRetryError(reason);
			if (isAbortError(root)) rejectOnAbort(root);
		});
	}
	const settled = await Promise.race([Promise.allSettled(branches), abortWatcher]);
	for (const result of settled) {
		if (result.status !== "rejected") continue;
		const root = unwrapRetryError(result.reason);
		if (isAbortError(root)) throw root;
	}
	const successes = settled
		.filter((result): result is PromiseFulfilledResult<BranchFill> => result.status === "fulfilled")
		.map((result) => result.value)
		.sort((a, b) => a.branchIndex - b.branchIndex);
	const failed: FailedBranch[] = settled.flatMap((result, i) =>
		result.status === "rejected"
			? [{ branchIndex: i, lens: TOT_LENSES[i]!.name }]
			: [],
	);
	if (successes.length === 0) {
		const first = settled.find(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		)!;
		throw new BranchPhaseError(failed, first.reason);
	}
	return { branches: successes, failed };
}

/** Merges survivors by branch index (new wins), preserving cross-attempt survivors on retry (F-17). */
function mergeBranches(prior: BranchFill[], next: BranchFill[]): BranchFill[] {
	const byIndex = new Map(prior.map((b) => [b.branchIndex, b] as const));
	for (const b of next) byIndex.set(b.branchIndex, b);
	return [...byIndex.values()].sort((a, b) => a.branchIndex - b.branchIndex);
}

function mergeFailed(prior: FailedBranch[], next: FailedBranch[], survivors: BranchFill[]): FailedBranch[] {
	const alive = new Set(survivors.map((b) => b.branchIndex));
	const byIndex = new Map<number, FailedBranch>();
	for (const f of [...prior, ...next]) if (!alive.has(f.branchIndex)) byIndex.set(f.branchIndex, f);
	return [...byIndex.values()].sort((a, b) => a.branchIndex - b.branchIndex);
}

/** Assembles a TreeFill from surviving branches and a selection verdict. */
function treeFillFrom(
	successes: BranchFill[],
	selectedBranch: number,
	selectorMode: SelectorMode,
	selectorReason: string,
	failedBranches: FailedBranch[] = [],
): TreeFill {
	const selected = successes[selectedBranch]!;
	return { ...selected.fill, branches: successes, failedBranches, selectedBranch, selectorMode, selectorReason };
}

/**
 * One fill attempt for one node: the branch phase, then selection. A single survivor is selected
 * with no selector call; otherwise the per-node selector runs (this is the wave-of-one case of the
 * S5.2 wave-bundled selector, and the repair pass's path). An unusable selector reply carries the
 * survivors upward so the node can fall back after retries.
 */
async function attemptFill(
	opts: RunThinkOptions,
	graph: ThoughtGraph,
	node: ThoughtNode,
	prior: BranchFill[] = [],
	priorFailed: FailedBranch[] = [],
	noteSelection?: () => void,
	noteBranch?: () => void,
): Promise<TreeFill> {
	let successes: BranchFill[];
	let failed: FailedBranch[];
	try {
		const outcome = await attemptBranches(opts, graph, node, noteBranch);
		successes = mergeBranches(prior, outcome.branches);
		failed = mergeFailed(priorFailed, outcome.failed, successes);
	} catch (error) {
		// A branch phase with no new survivors still presents the carried survivors to selection.
		if (!(error instanceof BranchPhaseError) || prior.length === 0) throw error;
		successes = prior;
		failed = mergeFailed(priorFailed, error.failedBranches, successes);
	}
	if (successes.length === 1) {
		return treeFillFrom(
			successes,
			0,
			"single-survivor-skip",
			"single surviving branch; selector skipped",
			failed,
		);
	}
	try {
		noteSelection?.();
		const verdict = await attemptSelection(opts, graph, node, successes);
		// Per-node selector (wave-of-one / repair path): never labelled wave-bundled (F-18).
		return treeFillFrom(successes, verdict.selected, "per-node", verdict.reason, failed);
	} catch (error) {
		// A provider failure still propagates (and still retries); only an unusable selector
		// reply carries the survivors upward so the node can fall back after retries.
		if (error instanceof FillRejectedError && !(error instanceof SelectorFailedError)) {
			throw new SelectorFailedError(successes, failed);
		}
		throw error;
	}
}

/**
 * What the fill-level retry retries. Only a content failure (a refusal, a truncated or malformed fill) and a provider
 * failure nobody classified (an error with no completion report) are retried here. Every real completer classifies its
 * failures and retries the transient ones itself (three attempts with backoff and Retry-After), then attaches a report
 * to the error, directly or on a wrapper's `cause` (`PlanCompleterError`, `FailoverError`): an error that carries a
 * report is final, whatever its attempt count (a 400, a timeout, a login failure, a stopped deadline), and another
 * round here would multiply the completer's calls. The repair pass gives a failed node one more go after the other
 * fills, which spreads the load in time.
 */
const classifyFill: typeof isTransientFailure = (error, now) => {
	const root = unwrapRetryError(error);
	if (root instanceof FillRejectedError) return { transient: true, reason: "fill rejected" };
	if (isAbortError(root)) return { transient: false, reason: "aborted" };
	if (readReport(root) !== undefined)
		return { transient: false, reason: "the completer already classified it" };
	return isTransientFailure(root, now);
};

function describeCause(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	const oneLine = redactSecrets(text).replace(/\s+/g, " ").trim();
	return clip(oneLine || "unknown failure", CAUSE_MAX_CHARS).text;
}

function applyFill(ctx: FillContext, node: ThoughtNode, fill: TreeFill): void {
	node.thinking = fill.thinking;
	node.conclusion = fill.conclusion;
	node.branches = fill.branches.map((branch) => ({
		thinking: branch.fill.thinking,
		conclusion: branch.fill.conclusion,
	}));
	node.selectedBranch = fill.selectedBranch;
	// The F5 fix (SHAPE §5.4): the plan record keeps EVERY allocated branch (failed ones
	// survived:false) and the verdict, so a partial failure is not evidence-missing (F-16).
	const allocated = branchCountFor(node);
	const byIndex = new Map(fill.branches.map((b) => [b.branchIndex, b] as const));
	node.totEvidence = buildTotEvidence({
		allocatedBranches: allocated,
		branches: Array.from({ length: allocated }, (_, i) => {
			const branch = byIndex.get(i);
			return branch
				? {
						index: i + 1,
						lens: branch.lens,
						steps: branch.fill.steps.length,
						conclusion: branch.fill.conclusion,
						survived: true,
					}
				: {
						index: i + 1,
						lens: TOT_LENSES[i]?.name ?? "",
						steps: 0,
						conclusion: "",
						survived: false,
					};
		}),
		selectedBranch: {
			index: fill.branches[fill.selectedBranch]!.branchIndex,
			lens: fill.branches[fill.selectedBranch]!.lens,
			reason: fill.selectorReason,
			selectorMode: fill.selectorMode,
		},
	});
	node.degraded = undefined;
	ctx.failed.delete(node.id);
	ctx.causes.delete(node.id);
	ctx.providerFailed.delete(node.id);
}

/** A failed fill stays empty: the question is never passed off as a conclusion. */
function degradeNode(ctx: FillContext, node: ThoughtNode, error: unknown): void {
	node.thinking = "";
	node.conclusion = "";
	node.branches = undefined;
	node.selectedBranch = undefined;
	node.totEvidence = undefined;
	node.degraded = true;
	ctx.failed.add(node.id);
	ctx.causes.set(node.id, describeCause(error));
	if (readReport(unwrapRetryError(error)) === undefined) ctx.providerFailed.delete(node.id);
	else ctx.providerFailed.add(node.id);
}

/** Counts branch calls for measured prompt accounting only. The 48 ceiling bounds summed
 * allocated branches per plan (shape.ts allocateBranches), not attempts: retries and
 * repair must never starve later nodes whose allocation already fits the budget. */
function noteBranchCall(ctx: FillContext): void {
	ctx.branchCalls++;
}

const SELECTOR_FALLBACK_PRIORITY = ["evidence", "robust", "complete", "direct", "contrarian", "evidence-2", "robust-2", "complete-2"];

/** Selector reply stayed unusable after retries (per-node/repair path only): deliver the
 * highest-priority surviving lens instead of discarding successful branch work. The wave
 * path keeps its per-node degradation on missing verdicts (SHAPE §5.2). */
function applySelectorFallback(ctx: FillContext, node: ThoughtNode, error: SelectorFailedError): void {
	const branches = error.branches;
	let pick = 0;
	let best = Number.POSITIVE_INFINITY;
	for (const [i, branch] of branches.entries()) {
		const rank = SELECTOR_FALLBACK_PRIORITY.indexOf(branch.lens);
		const score = rank === -1 ? SELECTOR_FALLBACK_PRIORITY.length + branch.branchIndex : rank;
		if (score < best) { best = score; pick = i; }
	}
	applyFill(ctx, node, treeFillFrom(branches, pick, "per-node", "selector reply unusable after retries; highest-priority surviving lens delivered (selector fallback)", error.failedBranches));
}

function nodeEventBase(graph: ThoughtGraph, node: ThoughtNode) {
	return {
		id: node.id,
		title: node.title,
		kind: node.kind,
		index: graph.nodes.indexOf(node),
		total: graph.nodes.length,
	};
}

async function fillNode(ctx: FillContext, graph: ThoughtGraph, node: ThoughtNode): Promise<void> {
	const { opts } = ctx;
	await ensureLive(opts.signal);
	const base = nodeEventBase(graph, node);
	ctx.emit({ type: "node", phase: "start", ...base });
	// Cross-attempt survivors are preserved and merged into later attempts (F-17).
	let prior: BranchFill[] = [];
	let priorFailed: FailedBranch[] = [];
	try {
		const { value } = await withRetry(
			async () => {
				try {
					return await attemptFill(
						opts,
						graph,
						node,
						prior,
						priorFailed,
						() => {
							ctx.selectionCalls++;
						},
						() => {
							noteBranchCall(ctx);
						},
					);
				} catch (error) {
					// Carry survivors into the next attempt so they are re-presented to the selector (F-17).
					if (error instanceof SelectorFailedError) {
						prior = mergeBranches(prior, error.branches);
						priorFailed = mergeFailed(priorFailed, error.failedBranches, prior);
					} else if (error instanceof BranchPhaseError) {
						priorFailed = mergeFailed(priorFailed, error.failedBranches, prior);
					}
					throw error;
				}
			},
			ctx.policy,
			{
				classify: classifyFill,
				signal: opts.signal,
				sleep: opts.sleep,
				random: opts.random,
			},
		);
		await ensureLive(opts.signal);
		applyFill(ctx, node, value);
	} catch (error) {
		const root = unwrapRetryError(error);
		if (isAbortError(root)) throw root;
		await ensureLive(opts.signal);
		// Per-node selector failure after retries: deliver the highest-priority survivor.
		if (root instanceof SelectorFailedError && root.branches.length > 0) applySelectorFallback(ctx, node, root);
		else degradeNode(ctx, node, root);
	}
	const steps = nodeStepTitles(node);
	ctx.emit(
		node.degraded
			? { type: "node", phase: "done", ...base, fallback: true, steps }
			: { type: "node", phase: "done", ...base, steps },
	);
}

/**
 * One dependency wave (SHAPE §5.2): the branch phase runs per node (concurrency-limited), then
 * selection is ONE selector call for the whole wave when more than one node needs it - a wave of
 * one node needing selection uses the per-node selector, so its retry/fallback semantics are the
 * legacy ones. A node missing from the wave reply, or named out of range, falls back for that
 * node only; the other nodes' verdicts stand.
 */
async function fillWave(
	ctx: FillContext,
	graph: ThoughtGraph,
	group: ThoughtNode[],
	limit: number,
): Promise<void> {
	if (group.length === 1) {
		await fillNode(ctx, graph, group[0]!);
		return;
	}
	const { opts } = ctx;
	const survivors = new Map<string, BranchFill[]>();
	const survivorsFailed = new Map<string, FailedBranch[]>();
	const startedNodes = new Set<string>();
	const doneNodes = new Set<string>();
	const emitDone = (node: ThoughtNode): void => {
		if (doneNodes.has(node.id)) return;
		doneNodes.add(node.id);
		const steps = nodeStepTitles(node);
		ctx.emit(node.degraded ? { type: "node", phase: "done", ...nodeEventBase(graph, node), fallback: true, steps } : { type: "node", phase: "done", ...nodeEventBase(graph, node), steps });
	};
	let cursor = 0;
	const worker = async (): Promise<void> => {
		while (cursor < group.length) {
			await ensureLive(opts.signal);
			const node = group[cursor++]!;
			const base = nodeEventBase(graph, node);
			startedNodes.add(node.id);
			ctx.emit({ type: "node", phase: "start", ...base });
			let prior: BranchFill[] = [];
			let priorFailed: FailedBranch[] = [];
			try {
				const { value } = await withRetry(
					async () => {
						try {
							const outcome = await attemptBranches(
								opts,
								graph,
								node,
								() => {
									noteBranchCall(ctx);
								},
							);
							prior = mergeBranches(prior, outcome.branches);
							priorFailed = mergeFailed(priorFailed, outcome.failed, prior);
							return { branches: prior, failed: priorFailed };
						} catch (error) {
							if (error instanceof BranchPhaseError)
								priorFailed = mergeFailed(priorFailed, error.failedBranches, prior);
							if (error instanceof SelectorFailedError) {
								prior = mergeBranches(prior, error.branches);
								priorFailed = mergeFailed(priorFailed, error.failedBranches, prior);
							}
							throw error;
						}
					},
					ctx.policy,
					{
						classify: classifyFill,
						signal: opts.signal,
						sleep: opts.sleep,
						random: opts.random,
					},
				);
				await ensureLive(opts.signal);
				survivors.set(node.id, value.branches);
				survivorsFailed.set(node.id, value.failed);
			} catch (error) {
				const root = unwrapRetryError(error);
				if (isAbortError(root)) throw root;
				await ensureLive(opts.signal);
				degradeNode(ctx, node, root);
				emitDone(node);
			}
		}
	};
	try {
		await Promise.all(Array.from({ length: Math.min(limit, group.length) }, worker));
	} catch (error) {
		for (const node of group) if (startedNodes.has(node.id)) emitDone(node);
		throw error;
	}

	const needing: Array<{ node: ThoughtNode; branches: BranchFill[] }> = [];
	for (const node of group) {
		const branches = survivors.get(node.id);
		if (!branches) continue;
		if (branches.length === 1) {
			applyFill(
				ctx,
				node,
				treeFillFrom(
					branches,
					0,
					"single-survivor-skip",
					"single surviving branch; selector skipped",
					survivorsFailed.get(node.id) ?? [],
				),
			);
			emitDone(node);
		} else {
			needing.push({ node, branches });
		}
	}

	// Wave-bundled selection (SHAPE §5.2): ONE selector call for the whole wave.
	// A node missing/out-of-range in the reply, or any selector failure after
	// retries, degrades that node only — no lens-order fallback fill is delivered.
	if (needing.length > 0) {
		await ensureLive(opts.signal);
		try {
			const { value: verdicts } = await withRetry(
				async () => {
					ctx.selectionCalls++;
					return attemptWaveSelection(opts, graph, needing);
				},
				ctx.policy,
				{
					classify: classifyFill,
					signal: opts.signal,
					sleep: opts.sleep,
					random: opts.random,
				},
			);
			await ensureLive(opts.signal);
			for (const { node, branches } of needing) {
				const verdict = verdicts.get(node.id);
				const failedBranches = survivorsFailed.get(node.id) ?? [];
				if (verdict) {
					applyFill(
						ctx,
						node,
						treeFillFrom(branches, verdict.selected, "wave-bundled", verdict.reason, failedBranches),
					);
				} else {
					degradeNode(ctx, node, new FillRejectedError());
				}
				emitDone(node);
			}
		} catch (error) {
			const root = unwrapRetryError(error);
			if (isAbortError(root)) {
				for (const { node } of needing) emitDone(node);
				throw root;
			}
			await ensureLive(opts.signal);
			for (const { node } of needing) { degradeNode(ctx, node, root); emitDone(node); }
		}
	}

	for (const node of group) emitDone(node);
}

const REPAIR_SKIPPED_NOTE = " · repair skipped: no fill succeeded";
const PROVIDER_UNAVAILABLE_NOTE = `${REPAIR_SKIPPED_NOTE}, provider unavailable`;

/**
 * Every fill failed, so the repair pass is skipped; each node's cause says so (the base cause is clipped to keep the
 * 200-character bound). Only a failure the completer reported (the provider failed) says "provider unavailable": a reply
 * that was not a closed rationale is a content failure and the provider may well be fine.
 */
function noteRepairSkipped(ctx: FillContext): void {
	for (const [id, cause] of ctx.causes) {
		const note = ctx.providerFailed.has(id) ? PROVIDER_UNAVAILABLE_NOTE : REPAIR_SKIPPED_NOTE;
		const base = clip(cause, CAUSE_MAX_CHARS - note.length).text;
		ctx.causes.set(id, `${base}${note}`);
	}
}

/**
 * The graph call failed with a provider report, so the provider is down: a fill per node would only repeat that failure.
 * Every node is failed at once with the cause, and the repair pass is skipped with the other all-failed runs.
 */
function skipFillsAfterGraphFailure(ctx: FillContext, graph: ThoughtGraph, failure: string): void {
	const cause = clip(`graph call failed: ${failure}`, CAUSE_MAX_CHARS).text;
	for (const node of graph.nodes) {
		// F-35: a skipped fill is degraded, not evidence-missing — stamp it like
		// degradeNode does so computeShapeFlags classifies it consistently.
		node.degraded = true;
		node.totEvidence = undefined;
		ctx.failed.add(node.id);
		ctx.providerFailed.add(node.id);
		ctx.causes.set(node.id, cause);
	}
}

/**
 * One more single attempt, in dependency order, for every still-failed node and for every node downstream of a node
 * the pass just repaired (it was filled while that predecessor was unavailable). A successor whose refill fails keeps
 * its earlier real fill.
 */
async function repairPass(
	ctx: FillContext,
	graph: ThoughtGraph,
	repaired: string[],
): Promise<void> {
	const { opts } = ctx;
	const stale = new Set<string>();
	for (const node of graph.nodes) {
		if (!ctx.failed.has(node.id) && !stale.has(node.id)) continue;
		await ensureLive(opts.signal);
		ctx.progress(`Repairing ${node.id} · ${node.kind}…`);
		try {
			const fill = await attemptFill(
				opts,
				graph,
				node,
				[],
				[],
				() => {
					ctx.selectionCalls++;
				},
				() => {
					noteBranchCall(ctx);
				},
			);
			await ensureLive(opts.signal);
			applyFill(ctx, node, fill);
		} catch (error) {
			if (isAbortError(error)) throw error;
			await ensureLive(opts.signal);
			// The repair pass is already the second chance: a selector failure here falls back at once.
			if (error instanceof SelectorFailedError && error.branches.length > 0) {
				applySelectorFallback(ctx, node, error);
			} else if (error instanceof SelectorFailedError) {
				degradeNode(ctx, node, error);
				continue;
			} else {
				if (ctx.failed.has(node.id)) ctx.causes.set(node.id, describeCause(error));
				continue;
			}
		}
		repaired.push(node.id);
		for (const child of graph.nodes) {
			if (child.dependsOn.includes(node.id)) stale.add(child.id);
		}
		ctx.emit({
			type: "node",
			phase: "done",
			...nodeEventBase(graph, node),
			steps: nodeStepTitles(node),
		});
	}
}

export async function runThink(opts: RunThinkOptions): Promise<ThinkResult> {
	const minNodes = opts.minNodes ?? MIN_NODES;
	const maxNodes = opts.maxNodes ?? MAX_NODES;
	const concurrency = Math.max(1, Math.floor(opts.concurrency ?? 1));
	const fillRetries = Math.max(0, Math.floor(opts.fillRetries ?? DEFAULT_FILL_RETRIES));
	const ctx: FillContext = {
		opts,
		policy: {
			maxAttempts: 1 + fillRetries,
			baseMs: FILL_RETRY_BASE_MS,
			capMs: FILL_RETRY_CAP_MS,
		},
		emit: (event) => safely(() => opts.onEvent?.(event)),
		progress: (message) => safely(() => opts.onProgress?.(message)),
		failed: new Set(),
		selectionCalls: 0,
		branchCalls: 0,
		causes: new Map(),
		providerFailed: new Set(),
	};

	ctx.progress("Graph of Thought…");
	const built = await buildGraph(opts, minNodes, maxNodes);
	const graph = built.graph;
	graph.nodes = topoSort(graph.nodes);
	// Branch allocation by node kind under the 48-branch ceiling (SHAPE §4), stamped before filling.
	allocateBranches(graph.nodes);
	ctx.emit({
		type: "graph",
		total: graph.nodes.length,
		nodes: graph.nodes.map((node) => ({
			id: node.id,
			title: node.title,
			kind: node.kind,
			dependsOn: [...node.dependsOn],
		})),
	});

	const repaired: string[] = [];
	try {
		if (built.failure !== undefined) {
			skipFillsAfterGraphFailure(ctx, graph, built.failure);
		} else {
			// Level by level in both paths, so selection is bundled per wave (SHAPE §5.2);
			// the sequential path is a wave filled with a concurrency limit of 1.
			let done = 0;
			for (const group of dependencyLevels(graph.nodes)) {
				ctx.progress(`Node detail ${done + 1}-${done + group.length}/${graph.nodes.length}…`);
				await fillWave(ctx, graph, group, concurrency);
				done += group.length;
			}
		}
		if (opts.repair !== false && ctx.failed.size > 0) {
			// Nothing was filled: the provider is down, and a repair attempt per node would only repeat the same failures.
			if (ctx.failed.size === graph.nodes.length) noteRepairSkipped(ctx);
			else await repairPass(ctx, graph, repaired);
		}
	} catch (error) {
		// An abort (the hook budget expiring) keeps every fill already made: the consumer reads `error.partial.graph`.
		if (isAbortError(error)) attachPartialGraph(error, graph);
		throw error;
	}

	const fills = graph.nodes.filter((node) => ctx.failed.has(node.id)).map((node) => node.id);
	const causes = Object.fromEntries(
		fills.map((id) => [id, ctx.causes.get(id) ?? "unknown failure"]),
	);
	// Budget is over summed allocated branches, not attempts (retries included in promptAccounting only).
	graph.shape = buildShapeBlock(graph, undefined, undefined);
	const finalXml = injectGraphXml(opts.uplift.xml, graph);
	return {
		...opts.uplift,
		xml: finalXml,
		graph,
		shape: graph.shape,
		stageMetrics: buildStageMetrics({ graph, upliftXml: finalXml, finalXml }),
		promptAccounting: accountingLine(graph.nodes.length, {
			branches: ctx.branchCalls,
			selections: ctx.selectionCalls,
		}),
		source: opts.uplift.source,
		partial: built.fallback || fills.length > 0,
		degraded: {
			graph: built.fallback,
			...(built.failure === undefined ? {} : { graphFailure: built.failure }),
			...(built.cause === undefined ? {} : { graphCause: built.cause }),
			fills,
			...(fills.length > 0 ? { causes } : {}),
			...(repaired.length > 0 ? { repaired } : {}),
		},
	};
}

/** Hand the graph as far as it got to whoever catches the abort; the nodes not filled yet are marked degraded. */
function attachPartialGraph(error: unknown, graph: ThoughtGraph): void {
	if (typeof error !== "object" || error === null) return;
	for (const node of graph.nodes) {
		if (!node.conclusion?.trim()) node.degraded = true;
	}
	try {
		Object.defineProperty(error, "partial", {
			value: { graph },
			enumerable: false,
			configurable: true,
			writable: true,
		});
	} catch {
		// reason: a frozen error cannot carry the graph; the abort itself must still reach the caller unchanged
	}
}
