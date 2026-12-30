// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The CI driver's handle on one PR's review continuum for one run: it restores the log
 * from the verdict comment, records what this run does, and says when to wave out.
 * The driver owns every side effect; this holds state and decisions only.
 */
import {
	type ContinuumEntry,
	CONTINUUM_MARKER,
	continuumBlock,
	createContinuum,
	foldContinuum,
	isSurfaceId,
	type NodeView,
	parseContinuum,
	type ReviewContinuum,
	type WaveAssignee,
} from "./log.ts";
import {
	type RaisedFinding,
	type RoundScore,
	type StallSignal,
	stallSignal,
	waveLimits,
	waveSurfaces,
	type WaveTrigger,
} from "./policy.ts";
import { continuumSection } from "./render.ts";
import {
	foldWaveComments,
	landWave,
	openWave,
	proposeWave,
	recordFix,
	recordRound,
	type WaveAccess,
	type WaveComment,
	type WaveProposal,
	withdrawWave,
} from "./waves.ts";

export const WAVE_LABEL_PREFIX = "wave:";

interface ReviewRecord {
	head: string;
	passed: boolean;
	/** Ledger round number. */
	round: number;
	score: number;
	open: number;
	raised: readonly RaisedFinding[];
	history: readonly RaisedFinding[];
}

export interface ContinuumSession {
	readonly continuum: ReviewContinuum;
	/** The wave holding the PR: while set, the CI fixer stands down. */
	wave(): NodeView | undefined;
	review(record: ReviewRecord): void;
	/** The latest review again, after a killed run that had already recorded it. */
	resume(record: ReviewRecord): void;
	/** Why another automated fix is not worth trying, from the latest review. */
	stall(): StallSignal | undefined;
	fix(head: string, outcome: { commit?: string; reason?: string }): void;
	/** Opens a wave; undefined when waves are off or one is already open. */
	waveOut(trigger: WaveTrigger, reason: string, head: string): NodeView | undefined;
	/**
	 * Whether a comment was posted while a surface held the PR. Waivers from that
	 * window do not count: a surface reads untrusted text through a person's account.
	 */
	heldByWave(commentId: number): boolean;
	/** The gate passed: the open wave, if any, lands. */
	land(head: string): void;
	/** Wave labels the PR should and should not carry now. */
	labels(): { add: string[]; remove: string[] };
	/** Verdict comment lines: the visible trace, then the hidden log. */
	render(): string[];
}

export interface ContinuumSessionInput {
	repo: string;
	pr: number;
	/** The bot's existing verdict comment, the log's durable home. */
	priorBody?: string;
	/** PR comments, for claims and releases by surfaces and the owner. */
	comments?: readonly WaveComment[];
	/** The access of a comment author, for wave markers. */
	access: (author: string) => WaveAccess | undefined;
	env: Record<string, string | undefined>;
	head: string;
	now: () => number;
	/** See {@link WaveProposal.ownerOnly}. */
	ownerOnly?: () => boolean | undefined;
}

export function continuumEnabled(env: Record<string, string | undefined>): boolean {
	return env.ULTRATHINK_REVIEW_CONTINUUM?.trim().toLowerCase() !== "off";
}

const endsWave = (entry: ContinuumEntry) =>
	entry.node.startsWith("wave-") && (entry.type === "HOLD" || entry.type === "LAND");

/** Scores of finished reviews since a surface last finished with the PR. */
function scoresSinceWave(entries: readonly ContinuumEntry[]): RoundScore[] {
	// A cancel is the owner sending the PR back, not an attempt: the evidence stays.
	const from = entries.findLastIndex((entry) => endsWave(entry) && !entry.cancelled);
	return entries
		.slice(from + 1)
		.flatMap((entry) =>
			entry.node.startsWith("round-") && entry.score !== undefined && entry.open !== undefined
				? [{ score: entry.score, open: entry.open }]
				: [],
		);
}

/** After a cancel the CI fixer gets one more attempt before the loop can hand off again. */
function owedAnAttempt(entries: readonly ContinuumEntry[]): boolean {
	const cancel = entries.findLastIndex((entry) => entry.cancelled);
	return cancel >= 0 && !entries.slice(cancel + 1).some((entry) => entry.node.startsWith("fix-"));
}

export function createContinuumSession(input: ContinuumSessionInput): ContinuumSession {
	const restored = input.priorBody ? parseContinuum(input.priorBody) : undefined;
	const continuum =
		restored && restored.repo === input.repo && restored.pr === input.pr
			? restored
			: createContinuum(input.repo, input.pr);
	// A record that is there but cannot be read says nothing about who held the PR.
	const unreadable = !restored && (input.priorBody?.includes(`<!-- ${CONTINUUM_MARKER}`) ?? false);
	const order = waveSurfaces(input.env);
	const limits = waveLimits(input.env);
	const at = () => new Date(input.now()).toISOString();
	const fork: Pick<WaveProposal, "ownerOnly"> = input.ownerOnly
		? { ownerOnly: input.ownerOnly }
		: {};
	foldWaveComments(continuum, input.comments ?? [], {
		order,
		access: input.access,
		head: input.head,
		at: at(),
		...fork,
	});
	// A fresh log replaces the unreadable one, so it has to remember what is refused now.
	if (unreadable) continuum.heldUpTo = continuum.seen ?? 0;
	// Waves off means nobody holds the PR, including through a wave opened earlier.
	if (order.length === 0) withdrawWave(continuum, at());
	let latest: ReviewRecord | undefined;
	return {
		continuum,
		wave: () => openWave(continuum),
		review(record) {
			latest = record;
			recordRound(continuum, {
				head: record.head,
				at: at(),
				passed: record.passed,
				score: record.score,
				open: record.open,
			});
		},
		resume(record) {
			latest = record;
		},
		stall() {
			// The loop only stops early to hand off: with waves off there is nobody
			// to take the PR, so it keeps going until it converges. A passed latest
			// review never stalls, and evidence must be the latest review's own.
			if (!latest || latest.passed || order.length === 0) return undefined;
			if (owedAnAttempt(continuum.entries)) return undefined;
			return stallSignal(
				{
					scores: scoresSinceWave(continuum.entries),
					latest: { round: latest.round, raised: latest.raised },
					history: latest.history,
				},
				limits,
			);
		},
		fix(head, outcome) {
			recordFix(continuum, { head, at: at(), ...outcome });
		},
		waveOut(trigger, reason, head) {
			return proposeWave(continuum, { order, trigger, reason, head, at: at(), ...fork });
		},
		heldByWave(commentId) {
			if (unreadable || commentId <= (continuum.heldUpTo ?? 0)) return true;
			return foldContinuum(continuum).some(({ assignee, entries }) => {
				if (!isSurfaceId(assignee)) return false;
				const from = entries[0]?.ref ?? 0;
				const end = entries.find(endsWave)?.ref ?? Number.POSITIVE_INFINITY;
				// The marker that ends a wave was itself written while the surface held it.
				return commentId > from && commentId <= end;
			});
		},
		land(head) {
			landWave(continuum, head, at());
		},
		labels() {
			const current = openWave(continuum)?.assignee;
			const waved =
				(continuum.tried?.length ?? 0) > 0 || continuum.entries.some((entry) => entry.assignee);
			// Once a PR has been waved, clear every other wave label: the CLI moves labels
			// ahead of the driver, so one can name a wave this log never opened.
			const others: WaveAssignee[] = waved ? ["muse", "duet", "owner"] : [];
			return {
				add: current ? [`${WAVE_LABEL_PREFIX}${current}`] : [],
				remove: others
					.filter((assignee) => assignee !== current)
					.map((assignee) => `${WAVE_LABEL_PREFIX}${assignee}`),
			};
		},
		render() {
			// With the comments unread there is nothing to bound the refusal with, so
			// the record stays unreadable and the next run refuses again.
			if (unreadable && !input.comments) return [`<!-- ${CONTINUUM_MARKER} -->`];
			if (continuum.entries.length === 0) {
				// What was refused is remembered even before anything is traced.
				return continuum.heldUpTo === undefined ? [] : [continuumBlock(continuum)];
			}
			const section = continuumSection(continuum, order.length > 0);
			return [...section, "", continuumBlock(continuum)];
		},
	};
}
