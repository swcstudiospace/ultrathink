// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The record of a fix loop that is still running. A CI runner's disk goes with the job, so the record travels in the
 * verdict comment, next to the findings ledger it points into. The driver writes it after every round and again just
 * before each push; the final verdict carries none. A run that finds one knows the run before it was killed, and
 * {@link resumePoint} says where to go on.
 *
 * Anyone who can edit the comment can edit the record. So it holds no finding text of its own, only ids of findings
 * in the ledger, and it can never pass a PR: a round is restored only to be fixed further, and a round that would
 * pass is reviewed again (muse-ci.ts).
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

interface SavedRound {
	headSha: string;
	status: ReviewResult["status"];
	score: number | null;
	driverScore?: DriverScore;
	at: number;
	model?: string;
	signalSource?: string;
	/** Ledger ids of the findings the round raised. */
	findings: string[];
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
			findings: result.comments.flatMap(({ findingId }) => findingId ?? []),
		})),
		stages: input.stages.map(({ stage, status }) => ({ stage, status })),
		push: input.push,
	};
	// Older rounds only serve the report, so they go first. They are still counted.
	while (encode(loop).length > BLOCK_LIMIT && loop.rounds.length > 1) {
		loop = { ...loop, before: loop.before + 1, rounds: loop.rounds.slice(1) };
	}
	return `<!-- ${FIX_LOOP_RECORD_MARKER}v${VERSION} ${encode(loop)} -->`;
}

const isCount = (value: unknown): value is number =>
	Number.isSafeInteger(value) && Number(value) >= 0;
const isSha = (value: unknown): value is string => typeof value === "string" && SHA.test(value);
const isScore = (value: unknown): value is number =>
	typeof value === "number" && value >= 0 && value <= 5;
const isOptionalText = (value: unknown): boolean =>
	value === undefined || typeof value === "string";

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

function isRound(value: unknown): value is SavedRound {
	return (
		isRecord(value) &&
		isSha(value.headSha) &&
		STATUSES.has(value.status) &&
		(value.score === null || isScore(value.score)) &&
		(value.driverScore === undefined || isDriverScore(value.driverScore)) &&
		isCount(value.at) &&
		isOptionalText(value.model) &&
		isOptionalText(value.signalSource) &&
		Array.isArray(value.findings) &&
		value.findings.every((id) => typeof id === "string")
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

function commentOf(id: string, findings: ReadonlyMap<string, Finding>): ReviewComment {
	const finding = findings.get(id);
	if (!finding) throw new Error(`the ledger has no finding ${id}`);
	const { body, severity, kind, location } = finding;
	return {
		body,
		severity,
		kind,
		findingId: id,
		// Named by its id, so reconciling the round again finds this record and raises no second one.
		priorId: id,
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
			// Field by field: a field the driver never writes must not reach the merge gate's rules.
			rounds: loop.rounds.map((round) => ({
				headSha: round.headSha,
				result: {
					source: "cli",
					status: round.status,
					score: round.score,
					headSha: round.headSha,
					at: round.at,
					comments: round.findings.map((id) => commentOf(id, findings)),
					...(round.driverScore ? { driverScore: round.driverScore } : {}),
					...(round.model ? { model: round.model } : {}),
					...(round.signalSource ? { signalSource: round.signalSource } : {}),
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
