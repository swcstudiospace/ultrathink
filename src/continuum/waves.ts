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
 *   <!-- review-continuum:release wave-1 duet -->  (reason on the following lines)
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
	// The highest number seen, not the count: old nodes can be dropped from a long log.
	const highest = Math.max(
		0,
		...nodesOf(continuum, kind).map((node) => Number(node.id.slice(kind.length + 1))),
	);
	return `${kind}-${highest + 1}`;
}

/** The wave currently holding the PR, if any. */
export function openWave(continuum: ReviewContinuum): NodeView | undefined {
	return nodesOf(continuum, "wave")
		.filter((node) => node.state !== "landed" && node.state !== "held")
		.at(-1);
}

function triedAssignees(continuum: ReviewContinuum): Set<WaveAssignee> {
	const tried = new Set<WaveAssignee>(continuum.tried);
	for (const node of nodesOf(continuum, "wave")) {
		if (!node.assignee) continue;
		// An owner cancel ends the wave without burning the surface: it may be
		// offered the PR again. A release keeps the progression to the next surface.
		const last = node.entries.at(-1);
		if (node.state === "held" && last?.cancelled) continue;
		tried.add(node.assignee);
	}
	return tried;
}

/** Opens a node after whatever the log grew last. */
function open(
	continuum: ReviewContinuum,
	node: string,
	at: string,
	extra: { head?: string; assignee?: WaveAssignee; note?: string; ref?: number },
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
	/**
	 * True when no surface may take this PR: its branch is in another repository, so
	 * someone without write access chose the code a surface would be running. Undefined
	 * when that could not be looked up, and then no wave opens.
	 */
	ownerOnly?: () => boolean | undefined;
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
	const forked = proposal.ownerOnly ? proposal.ownerOnly() : false;
	if (forked === undefined) return undefined;
	const assignee = forked ? "owner" : nextAssignee(proposal.order, triedAssignees(continuum));
	const node = nextNodeId(continuum, "wave");
	open(continuum, node, proposal.at, {
		// A preview may not know the head: leave it off rather than record an empty one.
		...(proposal.head ? { head: proposal.head } : {}),
		...(continuum.seen === undefined ? {} : { ref: continuum.seen }),
		assignee,
		note: `${proposal.trigger}: ${proposal.reason}`,
	});
	if (assignee === "owner") {
		const base = { node, at: proposal.at, actor: DRIVER };
		appendEntry(continuum, { ...base, type: "ACTIVATE" });
		appendEntry(continuum, {
			...base,
			type: "GATE",
			note: forked
				? "This branch is in a fork, so no surface runs it. How should it get to 5/5?"
				: "No surface could resolve this PR. How should it get to 5/5?",
		});
	}
	return openWave(continuum);
}

/** Ends an open wave without a merge. */
function holdWave(
	continuum: ReviewContinuum,
	wave: NodeView,
	entry: { at: string; actor: string; note: string; ref?: number; cancelled?: true },
): boolean {
	const base = { node: wave.id, at: entry.at, actor: entry.actor };
	if (wave.state === "proposed") appendEntry(continuum, { ...base, type: "ACTIVATE" });
	return appendEntry(continuum, {
		...base,
		type: "HOLD",
		note: entry.note,
		...(entry.ref === undefined ? {} : { ref: entry.ref }),
		...(entry.cancelled ? { cancelled: entry.cancelled } : {}),
	});
}

/**
 * Switching waves off is the owner taking the PR back. The open wave ends at the newest
 * comment seen, so what was posted while the surface held it stays held, and the
 * surface is not used up.
 */
export function withdrawWave(continuum: ReviewContinuum, at: string): void {
	const wave = openWave(continuum);
	if (!wave) return;
	holdWave(continuum, wave, {
		at,
		actor: DRIVER,
		note: "waves turned off",
		ref: continuum.seen ?? 0,
		cancelled: true,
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
	return appendEntry(continuum, {
		...base,
		type: "LAND",
		evidence: `verdict:${head}`,
		...(continuum.seen === undefined ? {} : { ref: continuum.seen }),
	});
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

/**
 * What an account may do to a wave. `writer` has write access and can work one;
 * `maintainer` has admin or maintain and can also answer or cancel it; `none` can
 * do neither.
 */
export type WaveAccess = "none" | "writer" | "maintainer";

/** A repository permission, as the collaborators endpoint names it, in wave terms. */
export function waveAccess(permission: string | undefined): WaveAccess | undefined {
	const role = permission?.trim().toLowerCase();
	if (!role) return undefined;
	if (role === "admin" || role === "maintain") return "maintainer";
	return role === "write" ? "writer" : "none";
}

export interface FoldOptions {
	order: readonly SurfaceId[];
	/**
	 * The author's access, or undefined when it could not be looked up. Surfaces work
	 * through people's accounts, so a login never says which surface is speaking: the
	 * claim marker does, and access decides whether the account may say it.
	 */
	access: (author: string) => WaveAccess | undefined;
	head: string;
	at: string;
	/** Asked only when a wave is about to open: see {@link WaveProposal.ownerOnly}. */
	ownerOnly?: () => boolean | undefined;
}

/**
 * Whether a release counts: it names the surface the wave is for and, once that wave
 * is claimed, comes from the account that claimed it or from a maintainer. The
 * owner's wave is never released, it ends by cancel: releasing it would open another.
 */
export function mayRelease(
	wave: NodeView,
	surface: SurfaceId | undefined,
	author: string,
	access: WaveAccess,
): boolean {
	if (!surface || surface !== wave.assignee) return false;
	const claim = wave.entries.find((entry) => entry.type === "ACTIVATE");
	return access === "maintainer" || !claim || claim.actor === author;
}

/**
 * Applies one marker against the state as of its place in the comment stream. False
 * only when the author's access could not be looked up, so it is worth another try;
 * a marker that does not fit that state is spent and never applies later.
 */
function applyMarker(
	continuum: ReviewContinuum,
	marker: WaveMarker,
	comment: WaveComment,
	options: FoldOptions,
): boolean {
	const wave = openWave(continuum);
	if (!wave || wave.id !== marker.wave) return true;
	const access = options.access(comment.author);
	if (!access) return false;
	if (access === "none") return true;
	// Answering a surface's question and ending a wave are the owner's decisions.
	if ((marker.verb === "answer" || marker.verb === "cancel") && access !== "maintainer") {
		return true;
	}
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
			return true;
		case "ask":
			appendEntry(continuum, { ...base, type: "GATE", note: marker.text || "(no question)" });
			return true;
		case "answer":
			appendEntry(continuum, { ...base, type: "GATE_APPROVE", note: marker.text });
			return true;
		case "release": {
			if (!mayRelease(wave, marker.surface, comment.author, access)) return true;
			// Who is next depends on where the branch lives: wait until that is known.
			if (options.order.length > 0 && options.ownerOnly && options.ownerOnly() === undefined) {
				return false;
			}
			holdWave(continuum, wave, { ...base, note: marker.text || "released" });
			proposeWave(continuum, {
				order: options.order,
				trigger: "released",
				reason: `${assigneeName(wave.assignee ?? "owner")} released the PR.`,
				head: options.head,
				at: options.at,
				...(options.ownerOnly ? { ownerOnly: options.ownerOnly } : {}),
			});
			return true;
		}
		case "cancel":
			holdWave(continuum, wave, {
				...base,
				note: marker.text || "cancelled by the owner",
				cancelled: true,
			});
			return true;
	}
}

/** Folds the marker comments not yet decided, oldest first. */
export function foldWaveComments(
	continuum: ReviewContinuum,
	comments: readonly WaveComment[],
	options: FoldOptions,
): void {
	const ordered = [...comments].sort((a, b) => a.id - b.id);
	for (const comment of ordered) {
		continuum.seen = Math.max(continuum.seen ?? 0, comment.id);
		if (comment.id <= (continuum.read ?? 0)) continue;
		const marker = parseWaveMarker(comment.body);
		if (!marker) continue;
		// Markers apply in order: one that cannot be decided yet holds back the rest,
		// so a later one can never spend it.
		if (!applyMarker(continuum, marker, comment, options)) break;
		continuum.read = comment.id;
	}
	const newest = ordered.at(-1)?.id;
	if (newest !== undefined) continuum.seen = Math.max(continuum.seen ?? 0, newest);
}

/** The `gh` query for whether a PR's branch is in another repository. */
export function crossRepositoryQuery(repo: string, pr: number): string[] {
	return ["pr", "view", String(pr), "-R", repo, "--json", "isCrossRepository"].concat(
		"--jq",
		".isCrossRepository",
	);
}

/** What that query answered; undefined when it did not answer. */
export function forkAnswer(done: { exitCode: number; stdout: string }): boolean | undefined {
	const answer = done.exitCode === 0 ? done.stdout.trim() : "";
	return answer === "true" || answer === "false" ? answer === "true" : undefined;
}
