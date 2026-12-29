// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The record of a fix loop that is still running. A CI runner's disk goes with the job, so the record travels in the
 * verdict comment, next to the findings ledger it points into. The driver writes it after every round and again just
 * before each push; the final verdict carries none. A run that finds one knows the run before it was killed, and
 * {@link resumePoint} says where to go on.
 *
 * Anyone who can edit the comment can edit the record, so it can never pass a PR: a round is restored only to be
 * fixed further, and a round that would pass is reviewed again (muse-ci.ts).
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { isRecord } from "../shared.ts";
import type { DriverScore, Finding, FindingLedger, StageRun } from "./findings.ts";
import type { ReviewedRound } from "./fix-loop-rules.ts";
import type { ReviewComment, ReviewResult } from "./types.ts";

export const FIX_LOOP_RECORD_MARKER = "muse-fix-loop-record:";

const VERSION = 1;
/** Encoded size, so that the comment still has room for the ledger, the trace and the verdict. */
const BLOCK_LIMIT = 8_000;
const INFLATE_LIMIT = 1_000_000;
const INLINE_BODY_LIMIT = 300;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BLOCK_PATTERN = new RegExp(
	`<!-- ${FIX_LOOP_RECORD_MARKER}v${VERSION} ([A-Za-z0-9+/=]+) -->`,
	"g",
);
const STATUSES: ReadonlySet<unknown> = new Set<ReviewResult["status"]>([
	"completed",
	"pending",
	"unverified",
	"timeout",
	"failed",
	"blocked",
]);
const STAGE_STATUSES: ReadonlySet<unknown> = new Set<StageRun["status"]>([
	"ran",
	"skipped",
	"failed",
]);

/** A finding's ledger id, or the comment itself when no finding holds it. */
type SavedComment = string | Pick<ReviewComment, "body" | "path" | "line" | "severity" | "kind">;

interface SavedRound {
	headSha: string;
	status: ReviewResult["status"];
	score: number | null;
	driverScore?: DriverScore;
	at: number;
	model?: string;
	signalSource?: string;
	comments: SavedComment[];
}

interface SavedLoop {
	repo: string;
	pr: number;
	/** Rounds this PR spent before the first one listed. */
	before: number;
	rounds: SavedRound[];
	/** The latest round's security stages. */
	stages: StageRun[];
	/** The commit about to be pushed on top of the latest round's head. */
	push?: string;
}

export interface FixLoopRecord {
	before: number;
	rounds: readonly ReviewedRound[];
	stages: StageRun[];
	push?: string;
}

function encode(loop: SavedLoop): string {
	return gzipSync(JSON.stringify(loop)).toString("base64");
}

function saveComment(comment: ReviewComment): SavedComment {
	if (comment.findingId) return comment.findingId;
	const { path, line, severity, kind } = comment;
	return { body: comment.body.slice(0, INLINE_BODY_LIMIT), path, line, severity, kind };
}

/** The hidden block that carries the record. */
export function fixLoopRecordBlock(input: { repo: string; pr: number } & FixLoopRecord): string {
	let loop: SavedLoop = {
		repo: input.repo,
		pr: input.pr,
		before: input.before,
		rounds: input.rounds.map(({ headSha, result }) => ({
			headSha,
			status: result.status,
			score: result.score,
			driverScore: result.driverScore,
			at: result.at,
			model: result.model,
			signalSource: result.signalSource,
			comments: result.comments.map(saveComment),
		})),
		stages: input.stages.map(({ stage, status }) => ({ stage, status })),
		push: input.push,
	};
	// Older rounds only serve the report, so they go first and are still counted. A latest round that is too big by
	// itself keeps its place but not its findings, and is reviewed again.
	while (encode(loop).length > BLOCK_LIMIT && loop.rounds.length > 1) {
		loop = { ...loop, before: loop.before + 1, rounds: loop.rounds.slice(1) };
	}
	if (encode(loop).length > BLOCK_LIMIT) {
		loop = { ...loop, rounds: loop.rounds.map((round) => ({ ...round, comments: [] })) };
	}
	return `<!-- ${FIX_LOOP_RECORD_MARKER}v${VERSION} ${encode(loop)} -->`;
}

const isCount = (value: unknown): value is number =>
	Number.isSafeInteger(value) && Number(value) >= 0;
const isSha = (value: unknown): value is string => typeof value === "string" && SHA.test(value);
const isScore = (value: unknown): value is number =>
	typeof value === "number" && value >= 0 && value <= 5;
const isOptional = (value: unknown, type: "string" | "number"): boolean =>
	value === undefined || typeof value === type;

function isDriverScore(value: unknown): value is DriverScore {
	return (
		isRecord(value) &&
		isScore(value.score) &&
		typeof value.rubricVersion === "string" &&
		[value.openBlockers, value.openMajors, value.openMinors, value.openNits].every(isCount) &&
		typeof value.minorDeduction === "number" &&
		[value.caps, value.missingStages].every(
			(list) => Array.isArray(list) && list.every((item) => typeof item === "string"),
		) &&
		typeof value.stagesComplete === "boolean"
	);
}

function isComment(value: unknown): value is SavedComment {
	return (
		typeof value === "string" ||
		(isRecord(value) &&
			typeof value.body === "string" &&
			isOptional(value.path, "string") &&
			isOptional(value.line, "number") &&
			isOptional(value.severity, "string") &&
			isOptional(value.kind, "string"))
	);
}

function isRound(value: unknown): value is SavedRound {
	return (
		isRecord(value) &&
		isSha(value.headSha) &&
		STATUSES.has(value.status) &&
		(value.score === null || isScore(value.score)) &&
		(value.driverScore === undefined || isDriverScore(value.driverScore)) &&
		isCount(value.at) &&
		isOptional(value.model, "string") &&
		isOptional(value.signalSource, "string") &&
		Array.isArray(value.comments) &&
		value.comments.every(isComment)
	);
}

function isStage(value: unknown): value is StageRun {
	return isRecord(value) && typeof value.stage === "string" && STAGE_STATUSES.has(value.status);
}

function isLoop(value: unknown): value is SavedLoop {
	return (
		isRecord(value) &&
		isCount(value.before) &&
		Array.isArray(value.rounds) &&
		value.rounds.length > 0 &&
		value.rounds.every(isRound) &&
		Array.isArray(value.stages) &&
		value.stages.every(isStage) &&
		(value.push === undefined || isSha(value.push))
	);
}

function restoreComment(saved: SavedComment, findings: ReadonlyMap<string, Finding>) {
	if (typeof saved !== "string") return saved;
	const finding = findings.get(saved);
	if (!finding) throw new Error(`the ledger has no finding ${saved}`);
	const { body, severity, kind, location } = finding;
	return {
		body,
		severity,
		kind,
		findingId: saved,
		// Named by its id, so reconciling the round again finds this record and raises no second one.
		priorId: saved,
		...(location ? { path: location.path } : {}),
		...(location?.lineStart === undefined ? {} : { line: location.lineStart }),
	};
}

/**
 * The record in a verdict comment, with its findings read from that comment's ledger. Undefined when there is none
 * or when any part of it does not hold: the run then starts over, which costs a review and nothing else.
 */
export function parseFixLoopRecord(body: string, ledger: FindingLedger): FixLoopRecord | undefined {
	const block = [...body.matchAll(BLOCK_PATTERN)].at(-1)?.[1];
	if (block === undefined) return undefined;
	try {
		const json = gunzipSync(Buffer.from(block, "base64"), { maxOutputLength: INFLATE_LIMIT });
		const loop: unknown = JSON.parse(json.toString("utf8"));
		if (!isLoop(loop) || loop.repo !== ledger.repo || loop.pr !== ledger.pr) return undefined;
		// A record that counts fewer rounds than the ledger shows would lift the round cap.
		if (loop.before + loop.rounds.length < (ledger.lastRound ?? 0)) return undefined;
		const findings = new Map(ledger.findings.map((finding) => [finding.id, finding]));
		return {
			before: loop.before,
			stages: loop.stages,
			...(loop.push === undefined ? {} : { push: loop.push }),
			rounds: loop.rounds.map(({ headSha, comments, ...round }) => ({
				headSha,
				result: {
					source: "cli",
					...round,
					headSha,
					comments: comments.map((comment) => restoreComment(comment, findings)),
				},
			})),
		};
	} catch {
		return undefined;
	}
}

export interface ResumePoint {
	/** Rounds spent before the ones in `rounds`. */
	before: number;
	/** The killed run's finished rounds that come before the one to do now. */
	rounds: readonly ReviewedRound[];
	/** The round that already reviewed this head. Its fix is what is left to do. */
	standing?: ReviewResult;
	/** The fix that reached the PR although the killed run never got to say so. */
	pushed?: { base: string; commit: string };
}

/** Where a run on `headSha` goes on after a killed one. Someone else's push starts over, with the rounds counted. */
export function resumePoint(record: FixLoopRecord, headSha: string): ResumePoint {
	const { before, rounds, push } = record;
	const latest = rounds.at(-1) as ReviewedRound;
	if (headSha === latest.headSha) {
		return { before, rounds: rounds.slice(0, -1), standing: latest.result };
	}
	if (headSha === push) {
		return { before, rounds, pushed: { base: latest.headSha, commit: push } };
	}
	return { before: before + rounds.length, rounds: [] };
}
