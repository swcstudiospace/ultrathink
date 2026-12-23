// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The CI driver's handle on one PR's review continuum for one run: it restores the log
 * from the verdict comment, records what this run does, and says when to wave out.
 * The driver owns every side effect; this holds state and decisions only.
 */
import {
	type ContinuumEntry,
	continuumBlock,
	createContinuum,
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
	type WaveComment,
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
	/** Why another automated fix is not worth trying, from the latest review. */
	stall(): StallSignal | undefined;
	fix(head: string, outcome: { commit?: string; reason?: string }): void;
	/** Opens a wave; undefined when waves are off or one is already open. */
	waveOut(trigger: WaveTrigger, reason: string, head: string): NodeView | undefined;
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
	authorised: (author: string) => boolean;
	env: Record<string, string | undefined>;
	head: string;
	now: () => number;
}

export function continuumEnabled(env: Record<string, string | undefined>): boolean {
	return env.ULTRATHINK_REVIEW_CONTINUUM?.trim().toLowerCase() !== "off";
}

const logins = (value: string | undefined): string[] | undefined => {
	const parts = value?.split(",").map((v) => v.trim()).filter(Boolean);
	return parts && parts.length > 0 ? parts : undefined;
};

/** Scores of finished reviews since the last wave ended (its HOLD/LAND entry). */
function scoresSinceWave(entries: readonly ContinuumEntry[]): RoundScore[] {
	const from = entries.findLastIndex(
		(entry) =>
			entry.node.startsWith("wave-") && (entry.type === "HOLD" || entry.type === "LAND"),
	);
	return entries
		.slice(from + 1)
		.flatMap((entry) =>
			entry.node.startsWith("round-") && entry.score !== undefined && entry.open !== undefined
				? [{ score: entry.score, open: entry.open }]
				: [],
		);
}

export function createContinuumSession(input: ContinuumSessionInput): ContinuumSession {
	const restored = input.priorBody ? parseContinuum(input.priorBody) : undefined;
	const continuum =
		restored && restored.repo === input.repo && restored.pr === input.pr
			? restored
			: createContinuum(input.repo, input.pr);
	const order = waveSurfaces(input.env);
	const limits = waveLimits(input.env);
	const at = () => new Date(input.now()).toISOString();
	const ownerLogins = logins(input.env.ULTRATHINK_WAVE_OWNER_LOGINS);
	const museAuthors = logins(input.env.ULTRATHINK_WAVE_MUSE_AUTHORS);
	const duetAuthors = logins(input.env.ULTRATHINK_WAVE_DUET_AUTHORS);
	foldWaveComments(continuum, input.comments ?? [], {
		order,
		authorised: input.authorised,
		...(ownerLogins ? { ownerLogins } : {}),
		...((museAuthors || duetAuthors)
			? {
					surfaceAuthors: {
						...(museAuthors ? { muse: museAuthors } : {}),
						...(duetAuthors ? { duet: duetAuthors } : {}),
					},
				}
			: {}),
		head: input.head,
		at: at(),
	});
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
		stall() {
			// The loop only stops early to hand off: with waves off there is nobody
			// to take the PR, so it keeps going until it converges. A passed latest
			// review never stalls, and evidence must be the latest review's own.
			if (!latest || latest.passed || order.length === 0) return undefined;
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
			return proposeWave(continuum, { order, trigger, reason, head, at: at() });
		},
		land(head) {
			landWave(continuum, head, at());
		},
		labels() {
			const current = openWave(continuum)?.assignee;
			const used = new Set<WaveAssignee>(
				continuum.entries.flatMap((entry) => (entry.assignee ? [entry.assignee] : [])),
			);
			return {
				add: current ? [`${WAVE_LABEL_PREFIX}${current}`] : [],
				remove: [...used]
					.filter((assignee) => assignee !== current)
					.map((assignee) => `${WAVE_LABEL_PREFIX}${assignee}`),
			};
		},
		render() {
			if (continuum.entries.length === 0) return [];
			return [...continuumSection(continuum), "", continuumBlock(continuum)];
		},
	};
}
