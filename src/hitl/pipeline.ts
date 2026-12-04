// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import type { DecisionOutcome, Decisions } from "../decisions/gate.ts";
import {
	buildBlockingState,
	buildKnowledgeState,
	extractDigestDocument,
	formatDefaultOption,
} from "../decisions/questions.ts";
import { DEFAULT_DECISIONS_CONFIG, type DecisionRecord } from "../decisions/types.ts";
import { clip, clipHeadTail, FIELD_CAPS } from "../resilience/limits.ts";
import { redactLine } from "../teach/redact.ts";
import { extractJsonObject } from "../think/graph.ts";
import type { ThoughtGraph } from "../think/types.ts";
import type { UpliftResult } from "../types.ts";
import { collapseWhitespace, isAbortError } from "../shared.ts";
import { clarifySystemPrompt } from "./prompts.ts";
import { proposeInheritance, shapeFingerprint } from "./shape.ts";
import {
	type Clarification,
	type ClarificationOption,
	MAX_HEADER_CHARS,
	MAX_QUESTIONS,
	MAX_SETTLED,
} from "./types.ts";

/** Same shape as `Completer` in src/grok/complete.ts and `ClaudeCompleter` in src/claude/complete.ts. */
type Completer = (system: string, user: string, signal?: AbortSignal) => Promise<string>;

export interface RunClarifyOptions {
	uplift: UpliftResult;
	graph?: ThoughtGraph;
	conversation?: string;
	answered?: Clarification[];
	complete: Completer;
	signal?: AbortSignal;
	maxQuestions?: number;
	onProgress?: (message: string) => void;
	/** Greptile knowledge-base digest (untrusted evidence) and the document paths it holds; a question it settles is asked unless the knowledge check verifies it. */
	knowledge?: { digest: string; docs: string[] };
	/** Jev runtime for the knowledge and blocking points; absent = no checks, so every question the digest settles is asked. */
	decisions?: Decisions;
	/** Receives every DecisionRecord of this clarify pass: round-1 knowledge, round-1 blocking, then round-2 blocking. */
	onDecision?: (record: DecisionRecord) => void;
}

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const MAX_KNOWLEDGE_ANSWER_CHARS = 500;
/** Longest claimed answer shown as the "As stated" option description of a rejected knowledge claim. */
const MAX_CLAIMED_DESCRIPTION_CHARS = 200;
/** A question shown to the user, and an answer or claim echoed back: short by design, apart from a graph node's question cap. */
const MAX_QUESTION_CHARS = 600;
const MAX_LABEL_CHARS = 120;
const MAX_OPTION_DESCRIPTION_CHARS = 400;
/** Longest `failed` cause returned by runClarify. */
const MAX_FAILED_CHARS = 200;
const ID_NUMBER = /^[qk](\d+)$/;

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export function normalizeQuestion(question: string): string {
	return question
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[?.!:;,\s]+$/, "");
}

function normalizeOption(raw: unknown): ClarificationOption | undefined {
	if (typeof raw === "string") {
		const label = clip(collapseWhitespace(raw), MAX_LABEL_CHARS).text;
		return label ? { label } : undefined;
	}
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	const label = clip(
		collapseWhitespace(asString(obj.label) || asString(obj.name) || asString(obj.value)),
		MAX_LABEL_CHARS,
	).text;
	if (!label) return undefined;
	const description = clip(
		collapseWhitespace(asString(obj.description)),
		MAX_OPTION_DESCRIPTION_CHARS,
	).text;
	return description ? { label, description } : { label };
}

function normalizeOptions(raw: unknown): ClarificationOption[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const options: ClarificationOption[] = [];
	for (const item of raw) {
		const option = normalizeOption(item);
		if (!option) continue;
		const key = option.label.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		options.push(option);
		if (options.length === MAX_OPTIONS) break;
	}
	return options;
}

function normalizeHeader(raw: unknown, fallback: string): string {
	const header = asString(raw).replace(/\s+/g, " ").slice(0, MAX_HEADER_CHARS).trim();
	return header || fallback;
}

function normalizeQuestionText(raw: unknown): string {
	const question = clip(collapseWhitespace(asString(raw)), MAX_QUESTION_CHARS).text;
	if (!question) return "";
	return /[?]$/.test(question) ? question : `${question.replace(/[.!:;,]+$/, "")}?`;
}

/**
 * Options for a question whose knowledge claim was rejected and that came without two options of its own:
 * accept the claimed answer ("As stated") or give another. An empty claim offers the default instead.
 */
function claimedOptions(claimed: string): ClarificationOption[] {
	const first: ClarificationOption = claimed
		? { label: "As stated", description: claimed }
		: { label: "Proceed with the default" };
	return [first, { label: "Something else" }];
}

/** `why` text: single-lined and capped like a question. */
function normalizeWhy(raw: unknown): string {
	return clip(collapseWhitespace(asString(raw)), MAX_QUESTION_CHARS).text;
}

/**
 * An open question (id `q{index+1}`), or undefined when it has no question text or fewer than two options.
 * `claimed` is the collapsed answer of a rejected knowledge claim: when given, an item short of two options
 * is asked with {@link claimedOptions} instead of being dropped.
 */
function normalizeItem(raw: unknown, index: number, claimed?: string): Clarification | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	const question = normalizeQuestionText(obj.question);
	if (!question) return undefined;

	let options = normalizeOptions(obj.options);
	let wanted = clip(collapseWhitespace(asString(obj.default)), MAX_LABEL_CHARS).text.toLowerCase();
	if (options.length < MIN_OPTIONS) {
		if (claimed === undefined) return undefined;
		options = claimedOptions(claimed);
		wanted = "";
	}

	const match = wanted
		? options.find((option) => option.label.toLowerCase() === wanted)
		: undefined;
	const fallbackDefault = options[0]!.label;

	return {
		id: `q${index + 1}`,
		question,
		header: normalizeHeader(obj.header, `Q${index + 1}`),
		why: normalizeWhy(obj.why),
		options,
		default: match?.label ?? fallbackDefault,
		blocking: obj.blocking === true,
	};
}

/** The verified `{answer, source}` of an item's knowledge object, or undefined when invalid or citing a document not read. */
function knowledgeClaim(
	knowledge: Record<string, unknown>,
	docs: ReadonlySet<string>,
): { answer: string; source: string } | undefined {
	const answer = asString(knowledge.answer).replace(/\s+/g, " ");
	if (!answer || answer.length > MAX_KNOWLEDGE_ANSWER_CHARS) return undefined;
	const source = asString(knowledge.source);
	if (!source || !docs.has(source)) return undefined;
	return { answer, source };
}

/** The collapsed claimed answer shown as the "As stated" description of a rejected knowledge claim. */
function claimedAnswer(knowledge: Record<string, unknown>): string {
	return asString(knowledge.answer)
		.replace(/\s+/g, " ")
		.slice(0, MAX_CLAIMED_DESCRIPTION_CHARS)
		.trim();
}

/** The clarifier's raw items: a bare array or the `questions` array of an object; [] otherwise. */
function clarifierItems(raw: unknown): unknown[] {
	if (Array.isArray(raw)) return raw;
	if (raw && typeof raw === "object" && "questions" in raw && Array.isArray(raw.questions))
		return raw.questions;
	return [];
}

function normalizeSettledItem(
	raw: Record<string, unknown>,
	index: number,
	claim: { answer: string; source: string },
): Clarification | undefined {
	const question = normalizeQuestionText(raw.question);
	if (!question) return undefined;

	const options = normalizeOptions(raw.options);
	const wanted = clip(
		collapseWhitespace(asString(raw.default)),
		MAX_LABEL_CHARS,
	).text.toLowerCase();
	const match = wanted
		? options.find((option) => option.label.toLowerCase() === wanted)
		: undefined;

	const settled: Clarification = {
		id: `k${index + 1}`,
		question,
		header: normalizeHeader(raw.header, "KB"),
		why: normalizeWhy(raw.why),
		options,
		blocking: false,
		answer: claim.answer,
		source: "knowledge",
		evidence: claim.source,
	};
	if (match) settled.default = match.label;
	return settled;
}

/**
 * Validate the clarifier's JSON: open questions (ids q1.., at most `maxQuestions`) followed by questions a
 * knowledge-base document settled (ids k1.., at most MAX_SETTLED). With `knowledgeDocs`, an item is settled only
 * when it is not blocking (a blocking question is the user's decision) and its `knowledge` object has a non-empty
 * answer of at most 500 chars citing one of `knowledgeDocs`, while fewer than MAX_SETTLED items are settled. A
 * rejected claim is never dropped: it becomes an open question (subject to `maxQuestions`, keeping `blocking`) with
 * its own options, or, short of two, "As stated" (the claimed answer) / "Something else".
 * Items without a knowledge object, and every item without `knowledgeDocs`, need two options or are dropped.
 * `idOffset` is the highest numeric id already used in the conversation: ids continue after it (q{offset+1}..).
 */
export function normalizeClarifications(
	raw: unknown,
	maxQuestions: number,
	knowledgeDocs?: string[],
	idOffset = 0,
): Clarification[] {
	const max = Math.max(0, Math.floor(Number.isFinite(maxQuestions) ? maxQuestions : MAX_QUESTIONS));
	const items = clarifierItems(raw);
	const docs = new Set((knowledgeDocs ?? []).map((path) => path.trim()).filter(Boolean));

	const seen = new Set<string>();
	const open: Clarification[] = [];
	const settled: Clarification[] = [];
	for (const item of items) {
		if (open.length >= max && (docs.size === 0 || settled.length >= MAX_SETTLED)) break;
		const obj =
			docs.size > 0 && item && typeof item === "object"
				? (item as Record<string, unknown>)
				: undefined;
		const knowledge =
			obj?.knowledge && typeof obj.knowledge === "object"
				? (obj.knowledge as Record<string, unknown>)
				: undefined;
		const claim =
			obj && knowledge && obj.blocking !== true && settled.length < MAX_SETTLED
				? knowledgeClaim(knowledge, docs)
				: undefined;
		let clarification: Clarification | undefined;
		if (obj && claim) clarification = normalizeSettledItem(obj, idOffset + settled.length, claim);
		else if (open.length < max)
			clarification = normalizeItem(
				item,
				idOffset + open.length,
				knowledge ? claimedAnswer(knowledge) : undefined,
			);
		if (!clarification) continue;
		const key = normalizeQuestion(clarification.question);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		(claim ? settled : open).push(clarification);
	}
	return [...open, ...settled];
}

/**
 * Pass 2: the pass-1 `list` with the claims Jev `rejected` taken out of the settled items and asked instead. Every
 * pass-1 open question keeps its place and content; a rejected claim is appended after them, in the clarifier's
 * order, only while fewer than `max` questions are open, so a rejection never displaces a clarifier question.
 * Open ids continue after `idOffset` in final order; settled ids are re-numbered after it.
 */
function reopenRejected(
	parsed: unknown,
	list: Clarification[],
	rejected: ReadonlySet<string>,
	max: number,
	knowledgeDocs: string[],
	idOffset: number,
): Clarification[] {
	const docs = new Set(knowledgeDocs.map((path) => path.trim()).filter(Boolean));
	const open = list.filter((item) => item.source !== "knowledge");
	const settled = list
		.filter(
			(item) => item.source === "knowledge" && !rejected.has(normalizeQuestion(item.question)),
		)
		.map((item, index) => ({ ...item, id: `k${idOffset + index + 1}` }));
	const pending = new Set(rejected);
	for (const item of clarifierItems(parsed)) {
		if (open.length >= max || pending.size === 0) break;
		if (!item || typeof item !== "object") continue;
		const obj = item as Record<string, unknown>;
		const knowledge =
			obj.knowledge && typeof obj.knowledge === "object"
				? (obj.knowledge as Record<string, unknown>)
				: undefined;
		// The item pass 1 settled: the first non-blocking one with this question and a valid claim.
		const key = normalizeQuestion(normalizeQuestionText(obj.question));
		if (
			!knowledge ||
			obj.blocking === true ||
			!pending.has(key) ||
			!knowledgeClaim(knowledge, docs)
		)
			continue;
		pending.delete(key);
		const reopened = normalizeItem(obj, idOffset + open.length, claimedAnswer(knowledge));
		if (reopened) open.push(reopened);
	}
	return [...open, ...settled];
}

function graphConclusions(graph: ThoughtGraph): string {
	return graph.nodes
		.filter((node) => (node.conclusion ?? "").trim())
		.map(
			(node) =>
				`[${node.id}] ${clip(collapseWhitespace(node.title), FIELD_CAPS.title).text}\n${
					// Head and tail: the closing Open questions: list of a critique is what the clarifier needs most.
					clipHeadTail(
						(node.conclusion ?? "").trim(),
						FIELD_CAPS.predecessor,
						FIELD_CAPS.predecessorHead,
						FIELD_CAPS.predecessorTail,
					).text
				}`,
		)
		.join("\n\n");
}

/** The knowledge to use: only when a non-empty digest is given. */
function activeKnowledge(opts: RunClarifyOptions): { digest: string; docs: string[] } | undefined {
	const digest = opts.knowledge?.digest.trim() ?? "";
	return digest ? { digest, docs: opts.knowledge!.docs } : undefined;
}

function clarifyUserPayload(opts: RunClarifyOptions, maxQuestions: number): string {
	const parts = ["<spec>", opts.uplift.xml.trim(), "</spec>"];

	const conclusions = opts.graph ? graphConclusions(opts.graph) : "";
	if (conclusions) parts.push("", "<graph_conclusions>", conclusions, "</graph_conclusions>");

	const knowledge = activeKnowledge(opts);
	if (knowledge) parts.push("", "<knowledge_base>", knowledge.digest, "</knowledge_base>");

	const conversation = opts.conversation?.trim() ?? "";
	if (conversation) parts.push("", "<conversation>", conversation, "</conversation>");

	const answered = (opts.answered ?? []).filter((item) => (item.answer ?? "").trim());
	if (answered.length > 0) {
		parts.push(
			"",
			"<answered>",
			...answered.map(
				(item) =>
					`${clip(collapseWhitespace(item.question), MAX_QUESTION_CHARS).text} → ${clip(collapseWhitespace(item.answer ?? ""), MAX_QUESTION_CHARS).text}`,
			),
			"</answered>",
		);
	}

	parts.push("", `<max_questions>${maxQuestions}</max_questions>`);
	return parts.join("\n");
}

/** One Jev check, keyed by normalizeQuestion(question): results map back by key, never by id (pass 2 renumbers settled ids). */
interface Checked {
	key: string;
	outcome: DecisionOutcome;
}

/**
 * DP-KNOWLEDGE and DP-BLOCKING on the pass-1 `list` (contract §6.3). Round 1 checks, concurrently, every settled claim
 * against its cited digest section and the default of every open question the clarifier left non-blocking. A claim Jev
 * finds unsupported is asked instead (pass 2, {@link reopenRejected}) when an open slot is left; round 2 then checks
 * the default of each one admitted. A risky default makes its question blocking; nothing is demoted. A settled claim no
 * grounding check verified (no Jev, no active knowledge point, or no digest section) is asked the same way.
 * Errors change nothing; only a caller abort rejects.
 */
async function checkClarifications(
	opts: RunClarifyOptions,
	decisions: Decisions | undefined,
	parsed: unknown,
	max: number,
	knowledge: { digest: string; docs: string[] } | undefined,
	list: Clarification[],
	idOffset: number,
): Promise<Clarification[]> {
	const knowledgeDecisions = knowledge && decisions?.active("knowledge") ? decisions : undefined;
	const blockingDecisions = decisions?.active("blocking") ? decisions : undefined;
	const settled = list.filter((item) => item.source === "knowledge");
	if (!knowledgeDecisions && !blockingDecisions && settled.length === 0) return list;
	const { groundedAt, blockingAt } = decisions?.config ?? DEFAULT_DECISIONS_CONFIG;

	// LLM-blocking questions are never sent: Jev may only promote.
	const checkBlocking = (open: Clarification[]): Promise<Checked>[] =>
		blockingDecisions
			? open
					.filter((item) => !item.blocking)
					.map(async (item) => ({
						key: normalizeQuestion(item.question),
						outcome: await blockingDecisions.run(
							"blocking",
							buildBlockingState({
								task: opts.uplift.original,
								question: item.question,
								defaultText: formatDefaultOption(item.default, item.options),
							}),
							{
								signal: opts.signal,
								threshold: blockingAt,
								action: (p) => (p >= blockingAt ? "promote" : "keep"),
							},
						),
					}))
			: [];

	const knowledgeChecks: Promise<Checked>[] = [];
	// A settled claim is settled only by a grounding check. Without one, or when its cited document has no digest
	// section to check against, it joins the rejected claims and is asked instead.
	const ungrounded = new Set<string>();
	for (const claim of settled) {
		const key = normalizeQuestion(claim.question);
		const document =
			knowledgeDecisions && knowledge
				? extractDigestDocument(knowledge.digest, claim.evidence ?? "", knowledge.docs)
				: undefined;
		if (!document || !knowledgeDecisions) {
			ungrounded.add(key);
			continue;
		}
		knowledgeChecks.push(
			knowledgeDecisions
				.run(
					"knowledge",
					buildKnowledgeState({ question: claim.question, answer: claim.answer ?? "", document }),
					{
						signal: opts.signal,
						threshold: groundedAt,
						action: (p) => (p >= groundedAt ? "keep" : "reject-claim"),
					},
				)
				.then((outcome) => ({ key, outcome })),
		);
	}
	const [known, risky] = await Promise.all([
		Promise.all(knowledgeChecks),
		Promise.all(checkBlocking(list.filter((item) => item.source !== "knowledge"))),
	]);
	for (const { outcome } of [...known, ...risky])
		if (outcome.status !== "inactive") opts.onDecision?.(outcome.record);

	const rejected = new Set([
		...ungrounded,
		...known.flatMap(({ key, outcome }) =>
			outcome.status === "ok" && outcome.p < groundedAt ? [key] : [],
		),
	]);
	let checked = list;
	let second: Checked[] = [];
	if (rejected.size > 0) {
		checked = reopenRejected(parsed, list, rejected, max, knowledge?.docs ?? [], idOffset);
		second = await Promise.all(
			checkBlocking(
				checked.filter(
					(item) => item.source !== "knowledge" && rejected.has(normalizeQuestion(item.question)),
				),
			),
		);
		for (const { outcome } of second)
			if (outcome.status !== "inactive") opts.onDecision?.(outcome.record);
	}

	const promote = new Set(
		[...risky, ...second].flatMap(({ key, outcome }) =>
			outcome.status === "ok" && outcome.p >= blockingAt ? [key] : [],
		),
	);
	return checked.map((item) =>
		item.source !== "knowledge" && !item.blocking && promote.has(normalizeQuestion(item.question))
			? { ...item, blocking: true }
			: item,
	);
}

/** Highest numeric part of the `q`/`k` ids in `answered`; 0 when none. */
function maxAnsweredId(answered: Clarification[] | undefined): number {
	let max = 0;
	for (const item of answered ?? []) {
		const match = ID_NUMBER.exec(item.id);
		if (match) max = Math.max(max, Number(match[1]));
	}
	return max;
}

/**
 * The top-level `{...}` objects of the clarifier's questions array (or a bare array) in `text`, in order, up to the
 * first one that does not parse: a brace-depth walk that honours strings, so a reply cut off mid-array still yields
 * its complete leading objects.
 */
function leadingObjects(text: string): unknown[] {
	const key = text.indexOf('"questions"');
	const open = text.indexOf("[", Math.max(key, 0));
	if (open < 0) return [];
	const found: unknown[] = [];
	let depth = 0;
	let start = -1;
	let inString = false;
	let escaped = false;
	for (let i = open + 1; i < text.length; i++) {
		const char = text[i]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === "{" || char === "[") {
			if (depth === 0) start = i;
			depth++;
		} else if (char === "}" || char === "]") {
			if (depth === 0) break;
			depth--;
			if (depth === 0 && char === "}") {
				try {
					found.push(JSON.parse(text.slice(start, i + 1)));
				} catch {
					// reason: a candidate that does not parse ends the leading run; nothing after it is trusted
					break;
				}
			}
		}
	}
	return found;
}

/** The complete leading questions of a reply that is not valid JSON as a whole, as a parsed reply; none when none survive. */
function salvageTruncated(
	text: string,
	max: number,
	docs: string[] | undefined,
	idOffset: number,
): { questions: unknown[] } | undefined {
	const run: unknown[] = [];
	for (const candidate of leadingObjects(text)) {
		if (normalizeClarifications([candidate], max, docs, idOffset).length === 0) break;
		run.push(candidate);
	}
	return normalizeClarifications(run, max, docs, idOffset).length > 0
		? { questions: run }
		: undefined;
}

/**
 * Annotate repeat shapes with a proposed inheritance from `answered` (earlier nodes of the graph): the
 * human sees the prior answer and confirms or overrides — never a silent apply, never for high-impact
 * classes. Answered items themselves are left alone.
 */
function annotateInheritance(list: Clarification[], answered: Clarification[] | undefined): void {
	if (!answered?.length) return;
	const priors = answered
		.filter((item) => item.answer !== undefined)
		.map((item) => ({
			nodeId: item.id,
			answer: item.answer ?? "",
			question: item.question,
			options: item.options,
			impactClass: item.impactClass,
			blocking: item.blocking,
			provenance: item.decisionProvenance,
		}));
	for (const item of list) {
		if (item.answer !== undefined || item.inheritance !== undefined) continue;
		const proposal = proposeInheritance(item, priors);
		if (!proposal.inherit || proposal.priorAnswer === undefined) continue;
		item.inheritance = {
			priorNodeId: proposal.priorNodeId,
			priorAnswer: proposal.priorAnswer,
			shapeFingerprint: shapeFingerprint(item),
		};
	}
}
function failedCause(error: unknown): string {
	return redactLine(error instanceof Error ? error.message : String(error), MAX_FAILED_CHARS);
}

/**
 * Fail-open but never silent: a provider error, timeout, empty or unparseable reply returns `{ items: [], failed }`
 * with the redacted single-line cause (never the reply text); a reply cut off mid-array returns its complete leading
 * items with `failed` set. `failed` is absent when the clarifier answered, even with no questions. An abort is rethrown.
 * Ids continue after the highest numeric id in `opts.answered`.
 */
export async function runClarify(
	opts: RunClarifyOptions,
): Promise<{ items: Clarification[]; failed?: string }> {
	const max = Math.max(0, Math.floor(opts.maxQuestions ?? MAX_QUESTIONS));
	if (max === 0) return { items: [] };
	const knowledge = activeKnowledge(opts);
	const idOffset = maxAnsweredId(opts.answered);
	try {
		opts.onProgress?.("Clarifications…");
		const system = clarifySystemPrompt(max, knowledge ? { knowledge: true } : {});
		const text = await opts.complete(system, clarifyUserPayload(opts, max), opts.signal);
		let parsed: unknown = extractJsonObject(text);
		let failed: string | undefined;
		if (!parsed || typeof parsed !== "object") {
			// A reply cut off mid-array: its complete leading items go through the same checks as a whole reply.
			parsed = salvageTruncated(text, max, knowledge?.docs, idOffset);
			if (!parsed) throw new Error("unparsable JSON");
			const kept = normalizeClarifications(parsed, max, knowledge?.docs, idOffset).length;
			failed = `reply truncated: kept ${kept} complete question${kept === 1 ? "" : "s"}`;
			opts.onProgress?.(`clarify failed: ${failed}`);
		}
		const normalized = normalizeClarifications(parsed, max, knowledge?.docs, idOffset);
		const list = await checkClarifications(
			opts,
			opts.decisions,
			parsed,
			max,
			knowledge,
			normalized,
			idOffset,
		);
		annotateInheritance(list, opts.answered);
		const settled = list.filter((item) => item.source === "knowledge").length;
		const settledBit = settled > 0 ? ` (+${settled} settled)` : "";
		if (!failed) opts.onProgress?.(`Clarifications → ${list.length - settled}${settledBit}`);
		return failed ? { items: list, failed } : { items: list };
	} catch (error) {
		if (isAbortError(error)) throw error;
		const failed = failedCause(error);
		opts.onProgress?.(`clarify failed: ${failed}`);
		return { items: [], failed };
	}
}
