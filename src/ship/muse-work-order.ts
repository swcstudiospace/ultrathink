// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Session Lane work orders (Muse Code Actions DESIGN §7): the order shape
 * the CI driver marks on its verdict check run when an escalation trigger
 * fires, which the review host on the VPS then turns into a queued order in
 * Substrate (or the labelled-issue fallback). The driver runs on a GitHub
 * runner and cannot reach the VPS, so it only MARKS: the marker is one HTML
 * comment carrying one JSON object, embedded in the check run's output text,
 * a surface the host already receives as `check_run` webhooks:
 *
 *   <!-- muse:work-order:v1 { ... } -->
 *
 * The contract is deliberately tiny and is pinned on both sides: this module
 * builds it, `services/review-app/work-orders.ts` parses it, and both carry
 * the same test vector. Marking never blocks or fails the review - the host
 * fails open to the fallback issue, and a marker that never lands simply
 * leaves the loop's stop comment as the record, exactly as before.
 */
import type { ReviewComment, ReviewResult } from "./types.ts";

/** The escalation triggers: DESIGN §7.2's four, then the two review-continuum ones. */
export type WorkOrderTriggerKind =
	| "converge_stop"
	| "cycling"
	| "workflow_files"
	| "summons"
	| "silent_round"
	| "non_converge";

/**
 * Capability tokens a `silent_round` or `non_converge` order carries in
 * `trigger.evidence.requires`: a more capable seat than the one that failed.
 */
export const ESCALATION_REQUIRES: readonly string[] = ["frontier-reasoning"];

/** The §7.3 work order as the driver emits it (the host adds transport ids). */
export interface WorkOrder {
	engine: "wonder";
	/** owner/repo */
	repo: string;
	ref: { kind: "pull_request" | "issue"; number: number };
	/** Head SHA at emission; the drainer re-validates before working. */
	head_sha?: string;
	task: string;
	trigger: { kind: WorkOrderTriggerKind; evidence?: Record<string, unknown> };
	/** GitHub login for a summons; `system` for automatic triggers. */
	requester: string;
}

/** Marker framing: one HTML comment, prefix + JSON + ` -->`. */
const MUSE_WORK_ORDER_MARKER_PREFIX = "<!-- muse:work-order:v1 ";
const MUSE_WORK_ORDER_MARKER_SUFFIX = " -->";

/** Renders the marker line for one order. The JSON is compact and key-ordered by construction. */
export function buildWorkOrderMarker(order: WorkOrder): string {
	// Escape `-->` as `--\u003e` so a task containing " -->" cannot
	// early-terminate the marker. JSON.parse decodes `\u003e` back to `>`,
	// so the round-trip is lossless and payloads without `-->` are unchanged.
	return `${MUSE_WORK_ORDER_MARKER_PREFIX}${JSON.stringify(order).replace(/-->/g, "--\\u003e")}${MUSE_WORK_ORDER_MARKER_SUFFIX}`;
}

const TRIGGER_KINDS: readonly string[] = [
	"converge_stop",
	"cycling",
	"workflow_files",
	"summons",
	"silent_round",
	"non_converge",
];

/**
 * Parses the first well-formed marker out of a text (check output, comment,
 * issue body). Malformed or foreign text is undefined, never a guess: every
 * field the drainer acts on is type-checked before the order is returned.
 */
export function parseWorkOrderMarker(text: string): WorkOrder | undefined {
	const start = text.indexOf(MUSE_WORK_ORDER_MARKER_PREFIX);
	if (start < 0) return undefined;
	const jsonStart = start + MUSE_WORK_ORDER_MARKER_PREFIX.length;
	let parsed: unknown;
	let searchFrom = jsonStart;
	while (true) {
		const end = text.indexOf(MUSE_WORK_ORDER_MARKER_SUFFIX, searchFrom);
		if (end < 0) return undefined;
		try {
			parsed = JSON.parse(text.slice(jsonStart, end));
			break;
		} catch {
			// The suffix occurred inside the JSON payload (e.g. a legacy
			// unescaped " -->" in the task): try the next occurrence.
			searchFrom = end + MUSE_WORK_ORDER_MARKER_SUFFIX.length;
		}
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	const ref = record.ref as Record<string, unknown> | undefined;
	const trigger = record.trigger as Record<string, unknown> | undefined;
	if (record.engine !== "wonder") return undefined;
	if (typeof record.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(record.repo)) return undefined;
	if (
		!ref ||
		(ref.kind !== "pull_request" && ref.kind !== "issue") ||
		typeof ref.number !== "number" ||
		!Number.isInteger(ref.number) ||
		ref.number <= 0
	) {
		return undefined;
	}
	if (typeof record.task !== "string" || record.task.length === 0) return undefined;
	if (!trigger || typeof trigger.kind !== "string" || !TRIGGER_KINDS.includes(trigger.kind)) {
		return undefined;
	}
	if (typeof record.requester !== "string" || record.requester.length === 0) return undefined;
	if (
		record.head_sha !== undefined &&
		(typeof record.head_sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(record.head_sha))
	) {
		return undefined;
	}
	const evidence =
		trigger.evidence && typeof trigger.evidence === "object" && !Array.isArray(trigger.evidence)
			? (trigger.evidence as Record<string, unknown>)
			: undefined;
	return {
		engine: "wonder",
		repo: record.repo,
		ref: { kind: ref.kind, number: ref.number },
		...(typeof record.head_sha === "string" ? { head_sha: record.head_sha } : {}),
		task: record.task,
		trigger: {
			kind: trigger.kind as WorkOrderTriggerKind,
			...(evidence ? { evidence } : {}),
		},
		requester: record.requester,
	};
}

/** The check-run output text for an escalation: one human line, then the marker. */
export function buildWorkOrderCheckText(order: WorkOrder): string {
	return [
		`Escalated to the Session Lane (Wonder) - trigger: ${order.trigger.kind}. A work order is marked below for the queue; a Muse session picks it up from there.`,
		"",
		buildWorkOrderMarker(order),
	].join("\n");
}

/** True for a path inside `.github/workflows/` (the App token can never push fixes there). */
export function isWorkflowFile(path: string): boolean {
	return path.startsWith(".github/workflows/") && /\.ya?ml$/i.test(path);
}

/** The workflow files in a PR file list, in the order given. */
export function workflowFilesIn(files: readonly string[]): string[] {
	return files.filter(isWorkflowFile);
}

/** A finding's identity across rounds: where it is and what it says first (the verdict comment's key). */
function findingKey(comment: ReviewComment): string {
	const body = comment.body.replace(/\s+/g, " ").trim().slice(0, 120);
	return `${comment.path ?? ""}:${comment.line ?? ""}:${body}`;
}

/**
 * Cycling evidence (DESIGN §7.2b): a finding that recurs in two or more
 * rounds after a fix attempt. Round 1 is the pre-fix baseline; every later
 * round follows a fix attempt, so a finding appearing in two or more of
 * those later rounds has survived at least two fix attempts without
 * converging. Returns the worst offender (most recurrences), if any.
 */
export function detectCycling(
	rounds: readonly ReviewResult[],
): { finding: string; recurrences: number } | undefined {
	const recurrences = new Map<string, number>();
	for (const round of rounds.slice(1)) {
		const seenThisRound = new Set<string>();
		for (const comment of round.comments) {
			const key = findingKey(comment);
			if (seenThisRound.has(key)) continue;
			seenThisRound.add(key);
			recurrences.set(key, (recurrences.get(key) ?? 0) + 1);
		}
	}
	let worst: { finding: string; recurrences: number } | undefined;
	for (const [key, count] of recurrences) {
		if (count >= 2 && (worst === undefined || count > worst.recurrences)) {
			worst = { finding: key, recurrences: count };
		}
	}
	return worst;
}

/**
 * The task text an escalation order carries, generated from loop state (the
 * §7.3 contract): final score, rounds taken, the stop reason, and the open
 * findings' first lines. Bounded so the marker stays small.
 */
export function buildEscalationTask(input: {
	repo: string;
	prNumber: number;
	rounds: readonly ReviewResult[];
	reason: string;
	triggerKind: WorkOrderTriggerKind;
}): string {
	const last = input.rounds.at(-1);
	const score =
		!last || last.score === null || last.score === undefined ? "no score" : `${last.score}/5`;
	const findings = (last?.comments ?? []).slice(0, 5).map((comment) => {
		const where = comment.path ? `${comment.path}${comment.line ? `:${comment.line}` : ""} - ` : "";
		return `- ${where}${comment.body.replace(/\s+/g, " ").trim().slice(0, 140)}`;
	});
	const lines = [
		`Session Lane escalation (${input.triggerKind}) for ${input.repo} PR #${input.prNumber}: the Muse review fix loop stopped at ${score} after ${input.rounds.length} round(s) without reaching 5/5.`,
		`Stop reason: ${input.reason}`,
		...(findings.length > 0 ? ["Open findings:", ...findings] : []),
		"Work the PR from its current head; the review gate re-reviews every push, and the PR merges only on a genuine 5/5 with green CI.",
	];
	return lines.join("\n").slice(0, 2000);
}
