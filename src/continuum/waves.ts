// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Waves. A wave hands a pull request from the CI fix loop to an AI surface, which
 * picks up the existing branch and fixes the code by hand; the merge gate does not
 * change, so the PR still lands only at 5/5 with green CI. One wave is open at a time.
 *
 * The driver opens and lands waves. Surfaces and the owner speak through PR comments
 * whose first line is a marker, which the driver folds into the log:
 *
 *   <!-- review-continuum:claim wave-1 duet -->
 *   <!-- review-continuum:ask wave-1 -->      (question on the following lines)
 *   <!-- review-continuum:answer wave-1 -->   (answer on the following lines)
 *   <!-- review-continuum:release wave-1 -->  (reason on the following lines)
 *   <!-- review-continuum:cancel wave-1 -->   (reason on the following lines)
 */
import {
	appendEntry,
	assigneeName,
	foldContinuum,
	isSurfaceId,
	type NodeView,
	type ReviewContinuum,
	type SurfaceId,
	type WaveAssignee,
} from "./log.ts";
import { nextAssignee, type WaveTrigger } from "./policy.ts";

const DRIVER = "driver";

function nodesOf(continuum: ReviewContinuum, kind: "round" | "fix" | "wave"): NodeView[] {
	return foldContinuum(continuum).filter((node) => node.id.startsWith(`${kind}-`));
}

function nextNodeId(continuum: ReviewContinuum, kind: "round" | "fix" | "wave"): string {
	return `${kind}-${nodesOf(continuum, kind).length + 1}`;
}

/** The wave currently holding the PR, if any. */
export function openWave(continuum: ReviewContinuum): NodeView | undefined {
	return nodesOf(continuum, "wave")
		.filter((node) => node.state !== "landed" && node.state !== "held")
		.at(-1);
}

function triedAssignees(continuum: ReviewContinuum): Set<WaveAssignee> {
	return new Set(
		nodesOf(continuum, "wave").flatMap((node) => (node.assignee ? [node.assignee] : [])),
	);
}

/** Opens a node after whatever the log grew last. */
function open(
	continuum: ReviewContinuum,
	node: string,
	at: string,
	extra: { head?: string; assignee?: WaveAssignee; note?: string },
): boolean {
	const after = continuum.entries.findLast((entry) => entry.type === "OPEN")?.node;
	return appendEntry(continuum, {
		node,
		type: "OPEN",
		at,
		actor: DRIVER,
		...(after ? { after } : {}),
		...extra,
	});
}

export interface RoundRecord {
	head: string;
	at: string;
	passed: boolean;
	score?: number;
	open?: number;
	note?: string;
}

/** Records one finished review: landed at 5/5, held otherwise. */
export function recordRound(continuum: ReviewContinuum, round: RoundRecord): string {
	const node = nextNodeId(continuum, "round");
	open(continuum, node, round.at, { head: round.head });
	const base = { node, at: round.at, actor: DRIVER, head: round.head };
	appendEntry(continuum, { ...base, type: "ACTIVATE" });
	const facts = {
		...(round.score === undefined ? {} : { score: round.score }),
		...(round.open === undefined ? {} : { open: round.open }),
		...(round.note === undefined ? {} : { note: round.note }),
	};
	if (round.passed) {
		appendEntry(continuum, {
			...base,
			...facts,
			type: "LAND",
			evidence: `review:${round.head}`,
		});
	} else {
		appendEntry(continuum, { ...base, ...facts, type: "HOLD" });
	}
	return node;
}

/** Records one CI fix attempt: landed with its commit, held when it produced none. */
export function recordFix(
	continuum: ReviewContinuum,
	fix: { head: string; at: string; commit?: string; reason?: string },
): string {
	const node = nextNodeId(continuum, "fix");
	open(continuum, node, fix.at, { head: fix.head });
	const base = { node, at: fix.at, actor: DRIVER, head: fix.head };
	appendEntry(continuum, { ...base, type: "ACTIVATE" });
	if (fix.commit) {
		appendEntry(continuum, { ...base, type: "LAND", evidence: `commit:${fix.commit}` });
	} else {
		appendEntry(continuum, { ...base, type: "HOLD", note: fix.reason ?? "no fix was produced" });
	}
	return node;
}

export interface WaveProposal {
	order: readonly SurfaceId[];
	trigger: WaveTrigger;
	reason: string;
	head: string;
	at: string;
}

/**
 * Opens the next wave: the first surface that has not had one, else the owner. A wave
 * for the owner is gated at once, because it waits on a person. Returns undefined when
 * waves are off or one is already open.
 */
export function proposeWave(
	continuum: ReviewContinuum,
	proposal: WaveProposal,
): NodeView | undefined {
	if (proposal.order.length === 0 || openWave(continuum)) return undefined;
	const assignee = nextAssignee(proposal.order, triedAssignees(continuum));
	const node = nextNodeId(continuum, "wave");
	open(continuum, node, proposal.at, {
		head: proposal.head,
		assignee,
		note: `${proposal.trigger}: ${proposal.reason}`,
	});
	if (assignee === "owner") {
		const base = { node, at: proposal.at, actor: DRIVER };
		appendEntry(continuum, { ...base, type: "ACTIVATE" });
		appendEntry(continuum, {
			...base,
			type: "GATE",
			note: "No surface could resolve this PR. How should it get to 5/5?",
		});
	}
	return openWave(continuum);
}

/** Ends an open wave without a merge. */
function holdWave(
	continuum: ReviewContinuum,
	wave: NodeView,
	entry: { at: string; actor: string; note: string; ref?: number },
): boolean {
	const base = { node: wave.id, at: entry.at, actor: entry.actor };
	if (wave.state === "proposed") appendEntry(continuum, { ...base, type: "ACTIVATE" });
	return appendEntry(continuum, {
		...base,
		type: "HOLD",
		note: entry.note,
		...(entry.ref === undefined ? {} : { ref: entry.ref }),
	});
}

/** Lands the open wave: the gate passed, so the PR is merging. */
export function landWave(continuum: ReviewContinuum, head: string, at: string): boolean {
	let wave = openWave(continuum);
	if (!wave) return false;
	const base = { node: wave.id, at, actor: DRIVER, head };
	if (wave.state === "proposed") appendEntry(continuum, { ...base, type: "ACTIVATE" });
	if (wave.state === "gated") appendEntry(continuum, { ...base, type: "GATE_APPROVE" });
	wave = openWave(continuum);
	if (!wave) return false;
	return appendEntry(continuum, { ...base, type: "LAND", evidence: `verdict:${head}` });
}

export type MarkerVerb = "claim" | "ask" | "answer" | "release" | "cancel";

export interface WaveMarker {
	verb: MarkerVerb;
	wave: string;
	surface?: SurfaceId;
	text: string;
}

const MARKER_PATTERN =
	/^<!-- review-continuum:(claim|ask|answer|release|cancel) (wave-\d{1,6})(?: ([a-z]+))? -->$/;

export function buildWaveMarker(marker: {
	verb: MarkerVerb;
	wave: string;
	surface?: SurfaceId;
	text?: string;
}): string {
	const head = `<!-- review-continuum:${marker.verb} ${marker.wave}${marker.surface ? ` ${marker.surface}` : ""} -->`;
	return marker.text ? `${head}\n${marker.text}` : head;
}

/** A marker counts only as the first line of a comment, so quoting one does nothing. */
export function parseWaveMarker(body: string): WaveMarker | undefined {
	const [first = "", ...rest] = body.split("\n");
	const match = MARKER_PATTERN.exec(first.trimEnd());
	if (!match) return undefined;
	const [, verb, wave, surface] = match;
	return {
		verb: verb as MarkerVerb,
		wave: wave as string,
		...(isSurfaceId(surface) ? { surface } : {}),
		text: rest.join(" ").replace(/\s+/g, " ").trim().slice(0, 240),
	};
}

export interface WaveComment {
	id: number;
	author: string;
	body: string;
}

export interface FoldOptions {
	order: readonly SurfaceId[];
	/** True for an author allowed to move waves (write access or above). */
	authorised: (author: string) => boolean;
	head: string;
	at: string;
}

function applyMarker(
	continuum: ReviewContinuum,
	marker: WaveMarker,
	comment: WaveComment,
	options: FoldOptions,
): void {
	const wave = openWave(continuum);
	if (!wave || wave.id !== marker.wave) return;
	const base = { node: wave.id, at: options.at, actor: comment.author, ref: comment.id };
	switch (marker.verb) {
		case "claim":
			if (wave.state === "proposed" && marker.surface === wave.assignee) {
				appendEntry(continuum, {
					...base,
					type: "ACTIVATE",
					note: `claimed by ${assigneeName(marker.surface as SurfaceId)}`,
				});
			}
			return;
		case "ask":
			appendEntry(continuum, { ...base, type: "GATE", note: marker.text });
			return;
		case "answer":
			appendEntry(continuum, { ...base, type: "GATE_APPROVE", note: marker.text });
			return;
		case "release": {
			holdWave(continuum, wave, { ...base, note: marker.text || "released" });
			proposeWave(continuum, {
				order: options.order,
				trigger: "released",
				reason: `${assigneeName(wave.assignee ?? "owner")} released the PR.`,
				head: options.head,
				at: options.at,
			});
			return;
		}
		case "cancel":
			holdWave(continuum, wave, { ...base, note: marker.text || "cancelled" });
			return;
	}
}

/** Folds the marker comments not yet in the log, oldest first. */
export function foldWaveComments(
	continuum: ReviewContinuum,
	comments: readonly WaveComment[],
	options: FoldOptions,
): void {
	const applied = new Set(continuum.entries.flatMap((e) => (e.ref === undefined ? [] : [e.ref])));
	for (const comment of [...comments].sort((a, b) => a.id - b.id)) {
		if (applied.has(comment.id)) continue;
		const marker = parseWaveMarker(comment.body);
		if (!marker || !options.authorised(comment.author)) continue;
		applyMarker(continuum, marker, comment, options);
	}
}
