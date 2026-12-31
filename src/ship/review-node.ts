// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The review continuum node (ULTRATHINK-50/51/52/55): one node per PR head,
 * its life recorded as an append-only transition log instead of living in
 * the driver's process memory. Phases are the estate continuum phases
 * (proposed / active / gated / held / landed); legality of every phase
 * change is decided by the vendored kernel machine
 * (`src/continuum/kernel/driver.ts`) replayed over the recorded history -
 * this module never forks the transition table.
 *
 * The record travels the two durable routes the driver already has:
 *
 *   - serialised into the verdict comment (marker `muse-review-node`,
 *     base64 JSON like the findings ledger), so any reader of the PR can
 *     reconstruct every reviewed head's phase history from the comment
 *     alone, and a later run restores it before recording its own events;
 *   - marked on the verdict check output (`muse:review-node:v1`), so the
 *     review host scans it into the review store's node tables
 *     (services/review-app), the same mark-and-scan pattern as work orders
 *     and KB requests - the driver cannot reach the host from a runner.
 *
 * Shadow posture (ULTRATHINK-55): the node is recorded and rendered; it
 * never raises a score and never opens or closes the merge gate. The gate
 * stays `mergeGate` over the driver score, exactly as before.
 */
import { createPhaseNode, type PhaseNode, type PhaseState } from "../continuum/kernel/driver.ts";
import type { PhaseEvent } from "../continuum/kernel/phase-state.machine.ts";

export type ReviewNodePhase = PhaseState;

/** Why a node was held: the named stop kinds of the review continuum (ULTRATHINK-52). */
export type ReviewHeldReason =
	"converge_stop" | "cycling" | "silent_round" | "degraded" | "blocked" | "failed";

export const REVIEW_HELD_REASONS: readonly ReviewHeldReason[] = [
	"converge_stop",
	"cycling",
	"silent_round",
	"degraded",
	"blocked",
	"failed",
];

/** One appended entry in a node's history: a kernel phase transition, or a domain event inside a phase. */
export interface ReviewNodeTransition {
	/** ISO timestamp of the event. */
	at: string;
	/** Who recorded it: "driver", "fix-loop", "escalation", "owner", "watchdog". */
	actor: string;
	/** Kernel event type for a phase transition (ACTIVATE, LAND, ...), else the domain event name. */
	event: string;
	/** Phase before the transition; present only on phase transitions. */
	from?: ReviewNodePhase;
	/** Phase after the transition; present only on phase transitions. */
	to?: ReviewNodePhase;
	/** The kernel record's note (gate question, hold reason), when the machine carried one. */
	note?: string;
	/** Evidence text: scores, match keys, commit SHAs, the waiver text - whatever the event cites. */
	evidence?: string;
}

/** One PR head's review node: identity, current tier, and its full transition history. */
export interface ReviewNode {
	/** `repo#pr@head` - the store key. */
	key: string;
	repo: string;
	pr: number;
	headSha: string;
	/** Current escalation tier (ULTRATHINK-54); 0 is the default review tier. */
	tier: number;
	transitions: ReviewNodeTransition[];
}

/** Every node of one PR, in creation order; the serialised form that rides the verdict comment. */
export interface ReviewNodeLog {
	repo: string;
	pr: number;
	nodes: ReviewNode[];
}

/** The node's store key: `repo#pr@head`. */
export function reviewNodeKey(repo: string, pr: number, headSha: string): string {
	return `${repo}#${pr}@${headSha}`;
}

const PHASES: readonly string[] = ["proposed", "active", "gated", "held", "landed"];

/** The node for one head, or undefined when this log has never seen it. */
export function nodeForHead(log: ReviewNodeLog, headSha: string): ReviewNode | undefined {
	return log.nodes.find((node) => node.headSha === headSha);
}

/** The most recently created node (the head the latest run worked), or undefined. */
export function latestNode(log: ReviewNodeLog): ReviewNode | undefined {
	return log.nodes.at(-1);
}

/**
 * Opens the node for `headSha` in `proposed`, creating the log's entry on
 * first sight. A still-open node for a DIFFERENT head is superseded: it is
 * held with the supersession as its evidence (a landed node is final and
 * is left exactly as it landed). The kernel holds only from active/gated,
 * so a proposed node is activated first - the two records are its path to
 * the same hold; an already-held node keeps its original hold reason (the
 * kernel offers no reason rewrite) and gains the supersession as a
 * recorded event. Supersession is recorded once per node, never stacked.
 * Returns the head's node.
 */
export function ensureReviewNode(
	log: ReviewNodeLog,
	input: { headSha: string; at: string; actor?: string },
): ReviewNode {
	const existing = nodeForHead(log, input.headSha);
	if (existing) return existing;
	const actor = input.actor ?? "driver";
	for (const node of log.nodes) {
		const phase = reviewNodePhase(node);
		if (phase === "landed") continue;
		if (node.transitions.some((t) => t.event === "superseded")) continue;
		appendNodeEvent(node, {
			event: "superseded",
			actor,
			at: input.at,
			evidence: `superseded by head ${input.headSha}`,
		});
		if (phase === "proposed") {
			applyPhaseEvent(node, { type: "ACTIVATE", at: input.at }, { actor });
			applyPhaseEvent(node, { type: "HOLD", at: input.at, reason: "superseded" }, { actor });
		} else if (phase === "active" || phase === "gated") {
			applyPhaseEvent(node, { type: "HOLD", at: input.at, reason: "superseded" }, { actor });
		}
	}
	const node: ReviewNode = {
		key: reviewNodeKey(log.repo, log.pr, input.headSha),
		repo: log.repo,
		pr: log.pr,
		headSha: input.headSha,
		tier: 0,
		transitions: [],
	};
	node.transitions.push({
		at: input.at,
		actor,
		event: "proposed",
		to: "proposed",
		evidence: `head ${input.headSha} seen`,
	});
	log.nodes.push(node);
	return node;
}

/** Replays the node's phase transitions through the kernel machine - the one source of phase truth. */
function replayActor(node: ReviewNode): PhaseNode {
	const actor = createPhaseNode({
		nodeId: node.key,
		title: `review of ${node.key}`,
		owner: "muse-review",
	});
	for (const t of node.transitions) {
		const event = kernelEventFor(t);
		if (!event) continue;
		const record = actor.send(event);
		// A refused event, or one whose folded endpoints differ from the
		// recorded ones, means the history diverges from the kernel's legal
		// fold: stop there. Folding later events against a state the record
		// never reached would mask the divergence behind an unrelated phase.
		// (decodeLog rejects such histories at the boundary; this keeps an
		// in-memory fold honest too - it folds the legal prefix, no more.)
		if (!record) break;
		if (t.from !== undefined && record.from !== t.from) break;
		if (t.to !== undefined && record.to !== t.to) break;
	}
	return actor;
}

/**
 * True when the node's recorded phase transitions fold through the kernel
 * machine exactly as recorded: every kernel event is legal in sequence and
 * the machine reproduces its recorded from/to. A history that fails this
 * was not produced by this module's writers, whatever its shape claims.
 */
function foldsAsRecorded(node: ReviewNode): boolean {
	const actor = createPhaseNode({
		nodeId: node.key,
		title: `review of ${node.key}`,
		owner: "muse-review",
	});
	for (const t of node.transitions) {
		const event = kernelEventFor(t);
		if (!event) continue;
		// A phase transition stands on its recorded endpoints: both are
		// always written by applyPhaseEvent, so both must be present.
		if (t.from === undefined || t.to === undefined) return false;
		const record = actor.send(event);
		if (!record || record.from !== t.from || record.to !== t.to) return false;
	}
	return true;
}

/** Rebuilds the kernel event a recorded phase transition stands for, or undefined for a domain event. */
function kernelEventFor(t: ReviewNodeTransition): PhaseEvent | undefined {
	switch (t.event) {
		case "ACTIVATE":
			return { type: "ACTIVATE", at: t.at };
		case "GATE":
			return { type: "GATE", at: t.at, question: t.note ?? t.evidence ?? "" };
		case "GATE_APPROVE":
			return { type: "GATE_APPROVE", at: t.at, ...(t.note ? { note: t.note } : {}) };
		case "GATE_REJECT":
			return { type: "GATE_REJECT", at: t.at, reason: t.note ?? t.evidence ?? "" };
		case "LAND":
			// The machine record carries the evidence reference as its note
			// (recordLand), so the note is the faithful source; the
			// transition's evidence field is the same text when present.
			return { type: "LAND", at: t.at, evidenceRef: t.note ?? t.evidence ?? "" };
		case "HOLD":
			return { type: "HOLD", at: t.at, reason: t.note ?? t.evidence ?? "" };
		case "BLOCK":
			return { type: "BLOCK", at: t.at, reason: t.note ?? t.evidence ?? "" };
		case "RESUME":
			return { type: "RESUME", at: t.at };
		case "REPROPOSE":
			return { type: "REPROPOSE", at: t.at, ...(t.note ? { note: t.note } : {}) };
		default:
			return undefined;
	}
}

/** The node's current phase, folded from its recorded transitions by the kernel machine. */
export function reviewNodePhase(node: ReviewNode): ReviewNodePhase {
	return replayActor(node).state();
}

/** Why the node is held (the kernel's recorded hold reason), or undefined outside `held`. */
export function reviewNodeHoldReason(node: ReviewNode): string | undefined {
	return replayActor(node).holdReason();
}

/** The question the node is gated on, or undefined outside `gated`. */
export function reviewNodeGateQuestion(node: ReviewNode): string | undefined {
	return replayActor(node).gateQuestion();
}

/**
 * Applies one kernel phase event to the node and appends the record the
 * machine produced. Throws when the machine refuses the event (an illegal
 * transition changes nothing) - callers in the driver wrap node recording
 * fail-open, like every other continuum use there.
 */
export function applyPhaseEvent(
	node: ReviewNode,
	event: PhaseEvent,
	input: { actor: string; evidence?: string },
): ReviewNodeTransition {
	const actor = replayActor(node);
	const record = actor.send(event);
	if (!record) {
		throw new Error(`review node ${node.key}: ${event.type} refused in phase ${actor.state()}`);
	}
	const transition: ReviewNodeTransition = {
		at: event.at,
		actor: input.actor,
		event: record.event,
		from: record.from as ReviewNodePhase,
		to: record.to as ReviewNodePhase,
		...(record.note ? { note: record.note } : {}),
		...(input.evidence ? { evidence: input.evidence } : {}),
	};
	node.transitions.push(transition);
	return transition;
}

/** Appends a domain event inside the node's current phase (a round, a fix, an escalation). */
export function appendNodeEvent(
	node: ReviewNode,
	input: { event: string; actor: string; at: string; evidence?: string },
): ReviewNodeTransition {
	const transition: ReviewNodeTransition = {
		at: input.at,
		actor: input.actor,
		event: input.event,
		...(input.evidence ? { evidence: input.evidence } : {}),
	};
	node.transitions.push(transition);
	return transition;
}

/**
 * Lands the node (ULTRATHINK-52): the kernel refuses a LAND without an
 * evidence reference, so a landed node always names its evidence - the
 * merge commit / armed head and the final driver score.
 */
export function landReviewNode(
	node: ReviewNode,
	input: { at: string; actor?: string; evidence: string },
): ReviewNodeTransition {
	return applyPhaseEvent(
		node,
		{ type: "LAND", at: input.at, evidenceRef: input.evidence },
		{ actor: input.actor ?? "driver", evidence: input.evidence },
	);
}

/**
 * Holds the node with a named reason kind (ULTRATHINK-52): the kind and the
 * detail (last driver score, the cycling finding's match key, the silence
 * window) ride the transition, so a held node always says why and on what
 * evidence.
 */
export function holdReviewNode(
	node: ReviewNode,
	input: { at: string; actor?: string; reason: ReviewHeldReason; detail: string },
): ReviewNodeTransition {
	return applyPhaseEvent(
		node,
		{ type: "HOLD", at: input.at, reason: input.reason },
		{
			actor: input.actor ?? "driver",
			evidence: `${input.reason}: ${input.detail}`,
		},
	);
}

/**
 * Gates the node on a named question the automation may not answer - an
 * owner disposition or waiver (ULTRATHINK-52). The question is the gate's
 * evidence until an approve/reject transition answers it.
 */
export function gateReviewNode(
	node: ReviewNode,
	input: { at: string; actor?: string; question: string },
): ReviewNodeTransition {
	return applyPhaseEvent(
		node,
		{ type: "GATE", at: input.at, question: input.question },
		{ actor: input.actor ?? "driver", evidence: input.question },
	);
}

/**
 * Records an owner waiver approving a gate (ULTRATHINK-52): gated -> active
 * with the waiver as the transition's note, after which the node may land.
 */
export function approveReviewGate(
	node: ReviewNode,
	input: { at: string; actor?: string; waiver: string },
): ReviewNodeTransition {
	return applyPhaseEvent(
		node,
		{ type: "GATE_APPROVE", at: input.at, note: input.waiver },
		{ actor: input.actor ?? "owner", evidence: input.waiver },
	);
}

/**
 * Records a tier escalation (ULTRATHINK-54): the node stays in its phase;
 * the transition names the tier moved to and the trigger that fired, and
 * the node's current tier moves with it.
 */
export function escalateReviewNode(
	node: ReviewNode,
	input: { at: string; actor?: string; toTier: number; evidence: string },
): ReviewNodeTransition {
	node.tier = input.toTier;
	return appendNodeEvent(node, {
		event: "escalate",
		actor: input.actor ?? "escalation",
		at: input.at,
		evidence: `tier ${input.toTier}: ${input.evidence}`,
	});
}

/** HTML-comment marker carrying the serialised node log inside the verdict comment. */
export const REVIEW_NODE_MARKER = "muse-review-node";

/** Serialises the log for the verdict comment: base64 JSON, so node text can never break out of the comment. */
export function serialiseReviewNodeLog(log: ReviewNodeLog): string {
	return `<!-- ${REVIEW_NODE_MARKER}:v1 ${Buffer.from(JSON.stringify(log), "utf8").toString("base64")} -->`;
}

/** Check-output marker prefix: the review host scans verdict checks for this line (see buildReviewNodeCheckText). */
export const REVIEW_NODE_CHECK_PREFIX = "muse:review-node:v1 ";

/**
 * The one-line check-output text carrying the log to the review host, the
 * twin of the work-order and KB-request markers: the driver cannot reach
 * the host from a runner, so the record rides the verdict check.
 */
export function buildReviewNodeCheckText(log: ReviewNodeLog): string {
	return `${REVIEW_NODE_CHECK_PREFIX}${Buffer.from(JSON.stringify(log), "utf8").toString("base64")}`;
}

/** Parses a node log out of check-output text; undefined when no (valid) marker line is present. */
export function parseReviewNodeCheckText(text: string): ReviewNodeLog | undefined {
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith(REVIEW_NODE_CHECK_PREFIX)) continue;
		const parsed = decodeLog(trimmed.slice(REVIEW_NODE_CHECK_PREFIX.length).trim());
		if (parsed) return parsed;
	}
	return undefined;
}

/** Restores the node log embedded in a verdict comment body; undefined when absent or malformed. */
export function parseReviewNodeLog(body: string): ReviewNodeLog | undefined {
	const match = new RegExp(`<!-- ${REVIEW_NODE_MARKER}:v1 ([A-Za-z0-9+/=]+) -->`).exec(body);
	if (!match?.[1]) return undefined;
	return decodeLog(match[1]);
}

/**
 * Bounds for a decoded log. The record rides a PR comment and a check
 * output, both size-limited by GitHub, so a well-formed log is small; the
 * caps below are generous headroom, not a format constraint - they exist
 * so a crafted payload cannot make a reader allocate or fold without end.
 */
const MAX_LOG_NODES = 256;
const MAX_NODE_TRANSITIONS = 1024;
const MAX_IDENTITY_TEXT = 256;
const MAX_NODE_KEY_TEXT = 512;
const MAX_TRANSITION_TEXT = 8192;
/** The escalation ladder's tiers are small integers (ULTRATHINK-54: 0..2 today). */
const MAX_NODE_TIER = 16;

function isBoundedText(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * Validation of a decoded log - the trust boundary for a record that
 * arrives as unsigned comment/check text. Beyond shape, a log is accepted
 * only when it is internally bound and legally folded:
 *
 *   - the log's own identity is sane (non-empty repo, positive integer pr);
 *   - every node belongs to THIS log (node repo/pr equal the log's, the
 *     key recomputes from the node's own fields, no duplicate keys) - a
 *     check carrying one PR's log can never record nodes for another;
 *   - scalar fields are in range (tier a small non-negative integer) and
 *     every free-text field is a bounded string, so nothing unstringlike
 *     flows onward to the store or the renderer;
 *   - every node's phase history folds through the kernel machine exactly
 *     as recorded (foldsAsRecorded) - a tampered or illegal history is
 *     rejected whole, never folded into a phase it did not earn;
 *   - a node's tier is exactly its recorded escalation count, so the
 *     tier cannot be asserted apart from the history that raised it;
 *   - only the latest node may be mid-flight: every earlier node is
 *     landed or carries the supersession the driver records when a new
 *     head opens, so a log cannot smuggle a live node for another head
 *     in under the latest node's binding.
 */
function decodeLog(b64: string): ReviewNodeLog | undefined {
	try {
		const value: unknown = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
		if (typeof value !== "object" || value === null) return undefined;
		const log = value as Partial<ReviewNodeLog>;
		if (!isBoundedText(log.repo, MAX_IDENTITY_TEXT)) return undefined;
		if (!isPositiveInteger(log.pr)) return undefined;
		if (!Array.isArray(log.nodes) || log.nodes.length > MAX_LOG_NODES) return undefined;
		const seenKeys = new Set<string>();
		let index = 0;
		for (const node of log.nodes as Partial<ReviewNode>[]) {
			if (!isBoundedText(node.key, MAX_NODE_KEY_TEXT)) return undefined;
			if (node.repo !== log.repo || node.pr !== log.pr) return undefined;
			if (!isBoundedText(node.headSha, MAX_IDENTITY_TEXT)) return undefined;
			if (
				typeof node.tier !== "number" ||
				!Number.isInteger(node.tier) ||
				node.tier < 0 ||
				node.tier > MAX_NODE_TIER
			)
				return undefined;
			if (!Array.isArray(node.transitions) || node.transitions.length > MAX_NODE_TRANSITIONS)
				return undefined;
			if (node.key !== reviewNodeKey(node.repo, node.pr, node.headSha)) return undefined;
			if (seenKeys.has(node.key)) return undefined;
			seenKeys.add(node.key);
			for (const t of node.transitions as Partial<ReviewNodeTransition>[]) {
				if (!isBoundedText(t.at, MAX_IDENTITY_TEXT)) return undefined;
				if (!isBoundedText(t.actor, MAX_IDENTITY_TEXT)) return undefined;
				if (!isBoundedText(t.event, MAX_IDENTITY_TEXT)) return undefined;
				if (t.from !== undefined && !PHASES.includes(t.from)) return undefined;
				if (t.to !== undefined && !PHASES.includes(t.to)) return undefined;
				if (t.note !== undefined && !isBoundedText(t.note, MAX_TRANSITION_TEXT)) return undefined;
				if (t.evidence !== undefined && !isBoundedText(t.evidence, MAX_TRANSITION_TEXT))
					return undefined;
			}
			if (!foldsAsRecorded(node as ReviewNode)) return undefined;
			// The tier is the escalation history's count, never a free
			// assertion: escalateReviewNode raises it one recorded
			// "escalate" event at a time.
			const escalations = (node.transitions as ReviewNodeTransition[]).filter(
				(t) => t.event === "escalate",
			).length;
			if (node.tier !== escalations) return undefined;
			// Only the latest node may be mid-flight. When a new head
			// opens, the driver lands or supersedes every earlier node;
			// an earlier node that is neither is not a history this log
			// could have produced.
			if (index < log.nodes.length - 1) {
				const phase = reviewNodePhase(node as ReviewNode);
				const superseded = (node.transitions as ReviewNodeTransition[]).some(
					(t) => t.event === "superseded",
				);
				if (phase !== "landed" && !superseded) return undefined;
			}
			index += 1;
		}
		return log as ReviewNodeLog;
	} catch {
		return undefined;
	}
}

/**
 * One-line, markdown-inert rendering of a recorded text field. The log is
 * unsigned comment text republished under the bot's identity, so its
 * fields render as inert data: line breaks collapse (no forged history
 * lines), backslashes are escaped first so a recorded backslash cannot
 * neutralise the escapes applied below (the CodeQL facet carried from
 * PR #632's F-20 follow-up), backticks and link brackets are
 * neutralised and angle brackets are replaced with HTML entities,
 * so no recorded field can open or close an HTML comment or tag in
 * the republished log,
 * and a mention gains a zero-width space so it displays without
 * notifying anyone.
 */
function renderRecordText(value: string): string {
	return value
		.replace(/\s*[\r\n]+\s*/g, " ")
		.replace(/\\/g, "\\\\")
		.replace(/`/g, "'")
		.replace(/\[/g, "(")
		.replace(/\]/g, ")")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/\*/g, "\\*")
		.replace(/_/g, "\\_")
		.replace(/~/g, "\\~")
		.replace(/@/g, "@\u200B")
		.trim();
}

/**
 * Verdict-comment lines for the log: the latest node's full phase history
 * beside the score, one summary line per earlier (superseded/landed) node.
 * The render is a view of the record, never a second record.
 */
export function renderReviewNodeLog(log: ReviewNodeLog): string[] {
	const lines: string[] = [];
	const latest = latestNode(log);
	for (const node of log.nodes) {
		const phase = reviewNodePhase(node);
		if (node !== latest) {
			const held =
				phase === "held" ? ` (${renderRecordText(reviewNodeHoldReason(node) ?? "held")})` : "";
			lines.push(
				`- review node \`${renderRecordText(node.headSha.slice(0, 12))}\` - ${phase}${held}`,
			);
			continue;
		}
		const held =
			phase === "held" ? ` - held: ${renderRecordText(reviewNodeHoldReason(node) ?? "")}` : "";
		const gated =
			phase === "gated"
				? ` - gated on: ${renderRecordText(reviewNodeGateQuestion(node) ?? "")}`
				: "";
		lines.push(
			`- review node \`${renderRecordText(node.headSha.slice(0, 12))}\` - **${phase}** (tier ${node.tier})${held}${gated}`,
		);
		for (const t of node.transitions) {
			const move = t.to ? ` -> ${t.to}` : "";
			const evidence = t.evidence ? ` - ${renderRecordText(t.evidence)}` : "";
			lines.push(`  - ${renderRecordText(t.at)} ${renderRecordText(t.event)}${move}${evidence}`);
		}
	}
	return lines;
}
