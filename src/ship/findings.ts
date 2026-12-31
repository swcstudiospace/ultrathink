// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * First-class review findings and driver-computed scoring (Greptile-Parity
 * Phase 2, SPE-46282/SPE-46284). Until now a review finding was a prose
 * string inside a ReviewResult: no stable identity, no severity the driver
 * could read, and the score was the review child's self-assessment. This
 * module is the replacement record: a finding is a located, severity-typed
 * record with a stable per-PR id and a disposition lifecycle, kept in a
 * per-PR ledger; the score is computed HERE, by the driver, from the open
 * findings under rubric v1 (docs/review-rubric.md) - never asserted by the
 * reviewer. The reviewer's own number survives as recorded data
 * (ReviewResult.score); since the Wave 2 flip (SPE-47511) the computed
 * DriverScore is what the merge gate judges by default, with shadow mode
 * (MUSE_DRIVER_SCORE_SHADOW=on) as the one-release rollback.
 *
 * The ledger's durable home is the PR itself: it serialises into the one
 * living verdict comment (base64 JSON in an HTML comment), so it survives
 * across driver runs and rounds with no new store. Within a run the driver
 * reconciles each round's raw findings against the ledger: fix rounds bind
 * to finding ids, and a finding counts as addressed only when a later
 * round, reviewing the fixed head, no longer raises it.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { addedCodeLine, type ChangedRanges, locationChanged } from "./finding-evidence.ts";
import { GREPTILE_MAX_SCORE } from "./types.ts";

/** Rubric version stamped on every finding and computed score. Changes are owner-only. */
export const RUBRIC_VERSION = "v2";

export const FINDING_SEVERITIES = ["blocker", "major", "minor", "nit"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const FINDING_KINDS = [
	"correctness",
	"security",
	"runtime",
	"optimisation",
	"simplification",
	"pattern-consistency",
	"test-quality",
] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/**
 * Severity for a finding whose producer supplied none (or an unusable one):
 * "major", the middle of the scale. The incumbent reviewer is prompted for
 * a severity on every finding, so this default is a fallback, not the norm;
 * it is part of rubric v1 and recorded in docs/review-rubric.md.
 */
export const DEFAULT_FINDING_SEVERITY: FindingSeverity = "major";

/** Kind for a finding whose producer supplied none: the review prompt's primary lens. */
export const DEFAULT_FINDING_KIND: FindingKind = "correctness";

/** Provenance of the incumbent single-reviewer stage (the only stage in Phase 2). */
export const INCUMBENT_PROVENANCE = "incumbent";

/** Disposition lifecycle: open -> addressed / superseded / disputed / waived / false-positive / decided. */
export type FindingDispositionStatus =
	"open" | "addressed" | "superseded" | "disputed" | "waived" | "false-positive" | "decided";

export interface FindingDisposition {
	status: FindingDispositionStatus;
	/** Round the disposition was recorded in, when a round recorded it. */
	round?: number;
	/** Fix commit that addressed the finding, when known. */
	fixSha?: string;
	/** Who recorded a waived / false-positive disposition. */
	by?: string;
	/** Why; a waived or false-positive disposition without a reason does not resolve the finding for scoring. */
	reason?: string;
	/** Machine-written closure evidence (re-adjudication) or marker provenance (comment id/author). */
	evidence?: string;
	/** Head against which the closure was decided. */
	headSha?: string;
}

export interface FindingLocation {
	path: string;
	lineStart?: number;
	lineEnd?: number;
	side?: "LEFT" | "RIGHT";
}

/** One located, first-class finding record. The full text lives in `body`; nothing truncates it. */
export interface Finding {
	/** Stable per PR ("F-1", "F-2", ...), never reused within the PR. */
	id: string;
	/** owner/repo */
	repo: string;
	pr: number;
	/** Head the finding was most recently raised against. */
	headSha: string;
	kind: FindingKind;
	severity: FindingSeverity;
	/** Which stage produced it: "incumbent", "panel:<lens>", "opengrep:<rule-id>", "sca:<advisory-id>", "ai-security", "trex", "human". */
	provenance: string;
	location?: FindingLocation;
	/** First line of the body, for summary rendering. */
	title: string;
	/** The full finding text. */
	body: string;
	/** Code citation, rule match, advisory, reproduction or reasoning chain, when the producer has one. */
	evidence?: string;
	disposition: FindingDisposition;
	roundRaised: number;
	roundResolved?: number;
	rubricVersion: string;
	/** GitHub line-comment id once the finding has been posted at its location. */
	lineCommentId?: number;
	/**
	 * True when a Substrate KB context pack was on record for the PR in the
	 * round that (re)raised this finding (Greptile-Parity Phase 3). In
	 * Phase 3 the pack is recorded, never fed to the reviewer, so this
	 * marks co-presence, not causation; it exists so the Phase 7 feeding
	 * ablation can compare rounds with and without a pack on record.
	 */
	kbPackPresent?: boolean;
	/**
	 * Earlier location paths this finding was retargeted from (confirmed
	 * rename, or a re-raise at a new path), kept so reconcile can still
	 * match a re-raise at any of those paths instead of allocating a
	 * duplicate id. Newest last; never contains the current location path.
	 */
	priorPaths?: string[];
	/**
	 * The fix a reviewer pointed at when this note was closed. Imported closures
	 * reopen on every run; this lets the closure be checked again against the
	 * live diff instead of depending on the model listing it a second time.
	 */
	resolution?: { path: string; line: string };
	/**
	 * Disposition markers already applied to this finding, keyed by the
	 * comment that carried them and the status they set. A later marker
	 * overwrites `disposition.evidence`, so without this record a replay
	 * of an un-burned mixed comment (F-4) cannot tell that its marker was
	 * already applied and would undo the intervening marker.
	 */
	appliedDispositionMarkers?: Array<{
		commentId: number;
		status: "false-positive" | "waived" | "disputed" | "decided" | "reopen";
	}>;
}

/** A raw finding as one review round produces it, before ledger reconciliation assigns identity. */
export interface RawFinding {
	body: string;
	path?: string;
	line?: number;
	severity: FindingSeverity;
	kind: FindingKind;
	provenance: string;
	evidence?: string;
	/** Ledger id the reviewer says this repeats. */
	priorId?: string;
}

/** A reviewer's claim that an open note is fixed, with the added line that fixes it. */
export interface ResolvedClaim {
	id: string;
	path: string;
	line: string;
}

/** One review stage's run record, for the rubric's stage-completeness condition. */
export interface StageRun {
	stage: string;
	status: "ran" | "skipped" | "failed";
	detail?: string;
}

/**
 * Rubric v2, as published in docs/review-rubric.md. The arithmetic is
 * v1's, unchanged: start at the maximum; each open major deducts 1; each
 * open minor deducts 0.5 with the total minor deduction capped at 2 (the
 * volume cap); any open blocker caps the result at 2; a required stage
 * that did not run caps the result at 4 and is disclosed; nits are
 * counted, never scored. It follows that 5/5 requires zero open findings
 * at minor-or-above AND every required stage run. The v2 amendment
 * (Greptile-Parity Phase 4) extends the required-stage roster with the
 * three security stages now running in the driver - sca, opengrep,
 * ai-security - so a degraded security stage caps the driver score like
 * any other missing stage. Owner-only: changing any value here is a
 * rubric change.
 */
export const RUBRIC_V2 = {
	version: RUBRIC_VERSION,
	base: GREPTILE_MAX_SCORE,
	blockerCap: 2,
	majorDeduction: 1,
	minorDeduction: 0.5,
	minorDeductionCap: 2,
	missingStageCap: 4,
	requiredStages: ["incumbent", "sca", "opengrep", "ai-security"] as readonly string[],
} as const;

/** The driver's computed score for one PR state, with the arithmetic exposed for recomputation. */
export interface DriverScore {
	score: number;
	rubricVersion: string;
	openBlockers: number;
	openMajors: number;
	openMinors: number;
	openNits: number;
	/** The minor deduction actually applied, after the volume cap. */
	minorDeduction: number;
	/** Human-readable cap explanations, in application order; empty when no cap applied. */
	caps: string[];
	/** Required stages with no "ran" record. */
	missingStages: string[];
	stagesComplete: boolean;
}

/** True when the disposition leaves the finding counting against the score. */
export function isOpenForScoring(finding: Finding): boolean {
	const d = finding.disposition;
	if (d.status === "open" || d.status === "disputed") return true;
	// A waived / false-positive disposition resolves the finding only with a
	// recorded reason; without one it is an assertion, not a disposition.
	if (d.status === "waived" || d.status === "false-positive")
		return !(d.reason && d.reason.trim().length > 0);
	return false; // addressed / superseded / decided resolve the finding
}

/**
 * Computes the score from the ledger's findings and the stages that ran.
 * Pure arithmetic over the records: any reader can recompute the result
 * from the verdict's finding list, which is the point of the exercise.
 */
export function computeDriverScore(
	findings: readonly Finding[],
	stageRuns: readonly StageRun[],
): DriverScore {
	const open = findings.filter(isOpenForScoring);
	const openBlockers = open.filter((f) => f.severity === "blocker").length;
	const openMajors = open.filter((f) => f.severity === "major").length;
	const openMinors = open.filter((f) => f.severity === "minor").length;
	const openNits = open.filter((f) => f.severity === "nit").length;
	const minorDeduction = Math.min(
		openMinors * RUBRIC_V2.minorDeduction,
		RUBRIC_V2.minorDeductionCap,
	);
	let score = RUBRIC_V2.base - openMajors * RUBRIC_V2.majorDeduction - minorDeduction;
	const caps: string[] = [];
	if (openBlockers > 0 && score > RUBRIC_V2.blockerCap) {
		score = RUBRIC_V2.blockerCap;
		caps.push(
			`${openBlockers} open blocker(s): capped at ${RUBRIC_V2.blockerCap}/${RUBRIC_V2.base}`,
		);
	}
	const ranStages = new Set(stageRuns.filter((s) => s.status === "ran").map((s) => s.stage));
	const missingStages = RUBRIC_V2.requiredStages.filter((stage) => !ranStages.has(stage));
	if (missingStages.length > 0 && score > RUBRIC_V2.missingStageCap) {
		score = RUBRIC_V2.missingStageCap;
		caps.push(
			`required stage(s) did not run (${missingStages.join(", ")}): capped at ${RUBRIC_V2.missingStageCap}/${RUBRIC_V2.base} until run or owner-waived`,
		);
	}
	score = Math.max(0, Math.round(score * 2) / 2);
	return {
		score,
		rubricVersion: RUBRIC_V2.version,
		openBlockers,
		openMajors,
		openMinors,
		openNits,
		minorDeduction,
		caps,
		missingStages: [...missingStages],
		stagesComplete: missingStages.length === 0,
	};
}

/** A producer-supplied severity, or the rubric default when absent/unusable. */
export function normaliseSeverity(value: unknown): FindingSeverity {
	return typeof value === "string" && (FINDING_SEVERITIES as readonly string[]).includes(value)
		? (value as FindingSeverity)
		: DEFAULT_FINDING_SEVERITY;
}

/** A producer-supplied kind, or the rubric default when absent/unusable. */
export function normaliseKind(value: unknown): FindingKind {
	return typeof value === "string" && (FINDING_KINDS as readonly string[]).includes(value)
		? (value as FindingKind)
		: DEFAULT_FINDING_KIND;
}

/** Display title for a finding body: its first non-empty line. */
export function findingTitle(body: string): string {
	const line = body
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	return (line ?? "untitled finding").slice(0, 200);
}

/**
 * A finding's identity across rounds: where it is (path), what lens raised
 * it (kind) and what it says first. The line number is deliberately NOT
 * part of the key - a fix round shifts lines, and the same finding
 * re-raised at a moved line is the same finding. This replaces the old
 * fuzzy key (path:line + body prefix) used by the verdict comment.
 */
export function findingMatchKey(input: { path?: string; kind: FindingKind; body: string }): string {
	const body = input.body.replace(/\s+/g, " ").trim().slice(0, 120);
	const path = input.path ? normaliseFindingPath(input.path).toLowerCase() : "";
	return `${path}|${input.kind}|${body}`;
}

/**
 * The findings-return record of the review-flow ruling (owner, 2026-12-29):
 * when the fix loop reaches the round cap, the outstanding findings are
 * returned to the session that authored the PR for its own fix-up pass,
 * instead of the PR being held on a Session Lane handoff. The record is
 * the ledger's `findings-returned` event: it names the round and head of
 * the return, the findings that were open for scoring, and who the bundle
 * comment was addressed to. A later push the originating session makes is
 * the final scoring pass: its driver score is recorded here exactly as
 * achieved (`finalScore`), and that recorded score never gates the merge
 * (green CI does). Legacy ledgers lack the record.
 */
export interface FindingsReturnRecord {
	/** Round in which the cap returned the findings. */
	round: number;
	/** Head the findings were returned against; a different head is the fix-up push. */
	headSha: string;
	/** Ids of the findings open for scoring at the return, in ledger order. */
	findingIds: string[];
	/** Who the bundle comment was addressed to: the originating session's identity, or the PR author login. */
	addressedTo: string;
	/** How the addressee was identified: the originating head's commit author (\"session\"), or the PR author fallback. */
	addressedVia: "session" | "pr-author";
	/**
	 * Whether the bundle comment actually posted. A false record is not a
	 * completed return - the session never saw its fix-up order - so a
	 * later run on the same head retries the post instead of treating the
	 * return as standing. Absent on records written before the field.
	 */
	bundlePosted?: boolean;
	/** The final scoring pass's record, once a post-return push has been scored. */
	finalScore?: {
		/** The driver-computed score of the final pass, exactly as achieved. */
		score: number;
		/** Head the final pass scored. */
		headSha: string;
		/** Round the final pass ran in. */
		round: number;
	};
}

/** The per-PR ledger of finding records. */
export interface FindingLedger {
	/** owner/repo */
	repo: string;
	pr: number;
	rubricVersion: string;
	/** Next id number to allocate; ids are never reused within the PR. */
	nextId: number;
	/** Highest round ever reconciled into this ledger, across all runs (DESIGN §5). Legacy ledgers lack it; treated as 0. */
	lastRound: number;
	/** Comment ids whose disposition markers have already been applied; replaying them must not rewrite history. Legacy ledgers lack it. */
	appliedDispositionCommentIds?: number[];
	/** The findings-return record (owner review-flow ruling, 2026-12-29). Legacy ledgers lack it. */
	findingsReturn?: FindingsReturnRecord;
	findings: Finding[];
}

export function createLedger(repo: string, pr: number): FindingLedger {
	return {
		repo,
		pr,
		rubricVersion: RUBRIC_VERSION,
		nextId: 1,
		lastRound: 0,
		appliedDispositionCommentIds: [],
		findings: [],
	};
}

const SEVERITY_RANK: Record<FindingSeverity, number> = { nit: 0, minor: 1, major: 2, blocker: 3 };

/** The path two findings are compared on; unlocated findings share the empty path. */
function comparablePath(path: string | undefined): string {
	return path ? normaliseFindingPath(path).toLowerCase() : "";
}

/** How far a re-raise may sit from a note's line and still be taken as the same point. */
const SAME_POINT_LINES = 20;

/** Whether a re-raise points near the note's line; an unlinked note only matches an unlinked re-raise. */
function nearNote(raw: RawFinding, record: Finding): boolean {
	const line = record.location?.lineStart;
	return line === undefined
		? raw.line === undefined
		: raw.line !== undefined && Math.abs(raw.line - line) <= SAME_POINT_LINES;
}

/**
 * Whether a raw finding may be folded into a record because the reviewer named
 * its id. Same file, near the same line, same kind, same producer, and never a
 * step up in severity: a worse or different problem must stand as its own
 * finding.
 */
function namesRecord(raw: RawFinding, record: Finding): boolean {
	return (
		raw.priorId === record.id &&
		raw.provenance === record.provenance &&
		raw.kind === record.kind &&
		comparablePath(raw.path) === comparablePath(record.location?.path) &&
		nearNote(raw, record) &&
		SEVERITY_RANK[raw.severity] <= SEVERITY_RANK[record.severity]
	);
}

/** Blockers and security findings are decided again whenever the cited file has changed. */
function isDecidedAgain(record: Finding): boolean {
	return record.severity === "blocker" || record.kind === "security";
}

/**
 * Whether naming a maintainer-closed note is enough to drop a re-raise. This
 * hides a comment, so it is stricter than folding into an open note: never a
 * blocker or a security finding.
 */
function repeatsClosedNote(raw: RawFinding, record: Finding): boolean {
	return namesRecord(raw, record) && !isDecidedAgain(record);
}

/**
 * Whether the reviewer's own word can close this record. Only minor findings
 * and nits: a major or blocker is a defect, so it keeps the stricter rule (the
 * cited line has to change, or a maintainer disposes of it). Security findings
 * and the deterministic stages never close this way.
 */
function closableByReviewer(finding: Finding): boolean {
	return (
		finding.disposition.status === "open" &&
		finding.provenance === INCUMBENT_PROVENANCE &&
		(finding.severity === "minor" || finding.severity === "nit") &&
		finding.kind !== "security" &&
		finding.location !== undefined &&
		finding.disposition.evidence?.includes("unverified relocation candidate") !== true
	);
}

export interface ReconcileResult {
	/** Findings this round raised (new records plus re-raised open ones), in round order. */
	raised: Finding[];
	/** Re-raises of notes a maintainer already closed, on unchanged code: nothing new is recorded. */
	repeats: Array<{ raw: RawFinding; finding: Finding }>;
	/** Findings this round resolved (open before, absent now), in ledger order. */
	addressed: Finding[];
}

/**
 * Folds one round's raw findings into the ledger. A raw finding matching an
 * open ledger finding (same match key) re-raises it: location and head move
 * to the new round's values, identity and disposition stay. An unmatched
 * raw finding becomes a new record with the next id.
 *
 * An open finding this round does not raise is addressed only on evidence,
 * never on disappearance alone (a reviewer miss must not launder a finding):
 * the reviewed head differs from the head that raised it and its cited line
 * is in the diff between the two heads (`changedSince`; absent evidence keeps
 * a located finding open). A finding citing a file but no line, or no file at
 * all, has nothing to check and is never auto-addressed: a change elsewhere in
 * the file is not evidence the flagged construct changed.
 *
 * A path-only finding re-raised with a line takes that line as its location
 * (above), so from then on a change to that line settles it.
 *
 * Migration: a path-only finding already open in an existing ledger, which a
 * change anywhere in its file used to clear, takes the same rule. The ledger
 * blob is unauthenticated, so no stored flag may select a looser rule. Each
 * clears when a re-raise cites a line (a later change to that line then
 * settles it) or when a `muse-disposition: F-<n> false-positive|waived
 * <reason>` marker (`applyDispositionMarkers`) disposes of it.
 *
 * Rounds restart at 1 on every CI run, so the head, not the round number, is
 * what separates a fresh review from a repeat. Disputed findings are exempt:
 * a dispute is a human stance.
 */
export function reconcileRound(
	ledger: FindingLedger,
	raws: readonly RawFinding[],
	input: {
		round: number;
		headSha: string;
		/** Raised-head line ranges changed between `raisedHead` and this round's head, when a diff is available. */
		changedSince?: (raisedHead: string) => ChangedRanges | undefined;
		/** Lines added between `raisedHead` and this round's head, when a diff is available. */
		addedSince?: (raisedHead: string) => ReadonlyMap<string, ReadonlySet<string>> | undefined;
		/** This round's claims that open notes are fixed. */
		resolved?: readonly ResolvedClaim[];
	},
): ReconcileResult {
	const openByKey = new Map<string, Finding>();
	const aliasByKey = new Map<string, Finding>();
	for (const finding of ledger.findings) {
		if (finding.disposition.status === "open" || finding.disposition.status === "disputed") {
			openByKey.set(
				findingMatchKey({
					path: finding.location?.path,
					kind: finding.kind,
					body: finding.body,
				}),
				finding,
			);
			// A finding retargeted to a new path (re-adjudication rename, or
			// an earlier re-raise at a moved path) must still match a later
			// re-raise at any prior path, or the round allocates a duplicate
			// id and leaves the retargeted copy open at the new path.
			for (const priorPath of finding.priorPaths ?? []) {
				const aliasKey = findingMatchKey({
					path: priorPath,
					kind: finding.kind,
					body: finding.body,
				});
				if (!aliasByKey.has(aliasKey)) aliasByKey.set(aliasKey, finding);
			}
		}
	}
	// Findings the owner has DECIDED (ULTRATHINK-57): a recorded ruling on a
	// match key closes the finding for every later round and head of this PR,
	// unconditionally - the code changing underneath is the loop re-litigating
	// the ruling, not new evidence (substrate PR #585). Only an owner's
	// reopen marker (applyDispositionMarkers) restores it.
	const decidedByOwner = ledger.findings.filter((f) => f.disposition.status === "decided");
	const decidedByKey = new Map<string, Finding>();
	for (const record of decidedByOwner) {
		decidedByKey.set(
			findingMatchKey({ path: record.location?.path, kind: record.kind, body: record.body }),
			record,
		);
		for (const priorPath of record.priorPaths ?? []) {
			const aliasKey = findingMatchKey({ path: priorPath, kind: record.kind, body: record.body });
			if (!decidedByKey.has(aliasKey)) decidedByKey.set(aliasKey, record);
		}
	}
	// Notes a maintainer closed as waived or mistaken. Without these, the next
	// run's reviewer raises the same point under a new id and it counts again.
	const closedByHuman = ledger.findings.filter(
		(f) => f.disposition.status === "waived" || f.disposition.status === "false-positive",
	);
	// The closure stands only while the code it was about is unchanged: the
	// cited line (or, with no line, the file) as it was when last raised.
	const stillSameCode = (finding: Finding): boolean => {
		if (finding.headSha === input.headSha) return true;
		const location = finding.location;
		if (!location) return false;
		const ranges = input.changedSince?.(finding.headSha);
		if (!ranges) return false;
		const path = comparablePath(location.path);
		const fileRanges = [...ranges].find(([p]) => comparablePath(p) === path)?.[1];
		if (!fileRanges) return true;
		const line = location.lineStart;
		return line !== undefined && !fileRanges.some(([a, b]) => line >= a && line <= b);
	};
	// Changed ranges hold removed and rewritten lines only, so a pure insertion
	// (a fresh copy of the problem) shows up in the added lines instead.
	const fileUntouched = (finding: Finding): boolean => {
		if (finding.headSha === input.headSha) return true;
		const path = comparablePath(finding.location?.path);
		// A note that cites no file has nothing to show as untouched.
		if (!path) return false;
		const added = input.addedSince?.(finding.headSha);
		const ranges = input.changedSince?.(finding.headSha);
		if (!added || !ranges) return false;
		return ![...added.keys(), ...ranges.keys()].some((p) => comparablePath(p) === path);
	};
	const raised: Finding[] = [];
	const repeats: ReconcileResult["repeats"] = [];
	const seen = new Set<string>();
	for (const raw of raws) {
		const key = findingMatchKey(raw);
		const ownerDecided =
			decidedByKey.get(key) ?? decidedByOwner.find((record) => namesRecord(raw, record));
		if (ownerDecided) {
			repeats.push({ raw, finding: ownerDecided });
			continue;
		}
		const existing =
			openByKey.get(key) ??
			aliasByKey.get(key) ??
			[...openByKey.values()].find((record) => namesRecord(raw, record));
		if (!existing) {
			// Identical wording needs the cited line unchanged, and in a changed
			// file the re-raise must still point near it, or it may be a copy of
			// the problem. A reworded repeat needs the whole file unchanged.
			const decided = closedByHuman.find((record) => {
				const identical =
					record.provenance === raw.provenance &&
					SEVERITY_RANK[raw.severity] <= SEVERITY_RANK[record.severity] &&
					findingMatchKey({
						path: record.location?.path,
						kind: record.kind,
						body: record.body,
					}) === key;
				if (identical) {
					// A blocker or security note gets no benefit of a near line.
					const near = !isDecidedAgain(record) && nearNote(raw, record);
					return stillSameCode(record) && (fileUntouched(record) || near);
				}
				return repeatsClosedNote(raw, record) && fileUntouched(record);
			});
			if (decided) {
				repeats.push({ raw, finding: decided });
				continue;
			}
		}
		if (existing) {
			if (seen.has(existing.id)) continue; // the round raised it twice; one record stands
			const prevPath = existing.location?.path;
			// F-28: a re-raise bound only via a relocation alias must not move
			// the anchor of a finding whose relocation is still unverified:
			// stamping the candidate path/head here let a later supersession
			// or silence check anchor on the decoy while the defect lived at
			// the original (or a differently-named) path. The id binds; the
			// location, headSha and alias set stay exactly as readjudication
			// left them until the relocation is verified or a human disposes.
			const anchorPinned =
				existing.disposition.evidence?.includes("unverified relocation candidate") === true &&
				raw.path !== undefined &&
				prevPath !== undefined &&
				normaliseFindingPath(prevPath).toLowerCase() !==
					normaliseFindingPath(raw.path).toLowerCase();
			if (!anchorPinned) existing.headSha = input.headSha;
			// Raised again: any earlier claim that it was fixed is spent.
			delete existing.resolution;
			// A reworded repeat shows its latest wording, so the ledger never
			// hides what the reviewer now says behind the old text.
			if (namesRecord(raw, existing)) {
				existing.body = raw.body;
				existing.title = findingTitle(raw.body);
			}
			if (
				raw.path &&
				prevPath &&
				normaliseFindingPath(prevPath).toLowerCase() !==
					normaliseFindingPath(raw.path).toLowerCase()
			) {
				// F-7: store the canonical spelling so alias matching never
				// depends on the variant (case/./slash) a round happened to
				// use; dedupe under the same normalisation.
				const prevNorm = normaliseFindingPath(prevPath);
				existing.priorPaths ??= [];
				if (
					!existing.priorPaths.some(
						(p) => normaliseFindingPath(p).toLowerCase() === prevNorm.toLowerCase(),
					)
				)
					existing.priorPaths.push(prevNorm);
				// F-6: a re-raise at a different path must NOT clear
				// unverified-relocation evidence. Such a re-raise binds only
				// via a priorPaths alias, and every same-basename relocation
				// candidate is aliased - so clearing here let a benign decoy
				// candidate (re-raised there) then silence-address the
				// finding on a decoy-line touch while the defect lived at a
				// differently-named path unflagged. The evidence persists
				// (fail-closed: the finding scores open) until a human
				// disposition or a confirmed-delete supersession resolves it.
			}
			if (raw.path && !anchorPinned) {
				if (existing.priorPaths) {
					const cur = normaliseFindingPath(raw.path).toLowerCase();
					existing.priorPaths = existing.priorPaths.filter(
						(p) => normaliseFindingPath(p).toLowerCase() !== cur,
					);
				}
				existing.location = {
					path: normaliseFindingPath(raw.path),
					...(raw.line ? { lineStart: raw.line, side: "RIGHT" as const } : {}),
				};
			}
			raised.push(existing);
			seen.add(existing.id);
			continue;
		}
		const finding: Finding = {
			id: `F-${ledger.nextId++}`,
			repo: ledger.repo,
			pr: ledger.pr,
			headSha: input.headSha,
			kind: raw.kind,
			severity: raw.severity,
			provenance: raw.provenance,
			...(raw.path
				? {
						location: {
							path: normaliseFindingPath(raw.path),
							...(raw.line ? { lineStart: raw.line, side: "RIGHT" as const } : {}),
						},
					}
				: {}),
			title: findingTitle(raw.body),
			body: raw.body,
			...(raw.evidence ? { evidence: raw.evidence } : {}),
			disposition: { status: "open", round: input.round },
			roundRaised: input.round,
			rubricVersion: ledger.rubricVersion,
		};
		ledger.findings.push(finding);
		openByKey.set(key, finding);
		raised.push(finding);
		seen.add(finding.id);
	}
	const addressed: Finding[] = [];
	// One diff lookup per distinct raised head per round, however many open
	// findings share it; unlocated and path-only findings never look one up.
	const rangesByHead = new Map<string, ChangedRanges | undefined>();
	const rangesFor = (raisedHead: string): ChangedRanges | undefined => {
		if (!rangesByHead.has(raisedHead))
			rangesByHead.set(raisedHead, input.changedSince?.(raisedHead));
		return rangesByHead.get(raisedHead);
	};
	// F-7: diff paths are canonical git spellings; index them normalised +
	// lowercased so a stored variant path (case/./slashes) still matches.
	const rangesIndexByHead = new Map<string, ChangedRanges | undefined>();
	const rangesIndexFor = (raisedHead: string): ChangedRanges | undefined => {
		if (!rangesIndexByHead.has(raisedHead)) {
			const ranges = rangesFor(raisedHead);
			rangesIndexByHead.set(
				raisedHead,
				ranges
					? new Map(
							[...ranges].map(([p, r]) => [normaliseFindingPath(p).toLowerCase(), r] as const),
						)
					: undefined,
			);
		}
		return rangesIndexByHead.get(raisedHead);
	};
	const claims = new Map((input.resolved ?? []).map((claim) => [claim.id, claim]));
	for (const finding of ledger.findings) {
		if (
			finding.disposition.status !== "open" ||
			seen.has(finding.id) ||
			finding.headSha === input.headSha ||
			// Unverified delete+add relocation: deletion churn at the old path
			// must never address the finding on silence while the defect may
			// live at a candidate new path (F-5/F-7).
			finding.disposition.evidence?.includes("unverified relocation candidate") === true
		) {
			continue;
		}
		// A fix elsewhere than the cited line: the reviewer names the note and
		// quotes the fixing line, and the driver checks that the diff since the
		// note really added that line. Silence alone never closes anything.
		const claim = claims.get(finding.id) ?? finding.resolution;
		// The fix must be in the file the note cites: a line added anywhere
		// else says nothing about this note.
		if (
			claim &&
			closableByReviewer(finding) &&
			// Compared by exact case: the diff's paths are case-sensitive, so a
			// look-alike file must never stand in for the cited one.
			normaliseFindingPath(claim.path) === normaliseFindingPath(finding.location?.path ?? "")
		) {
			const path = normaliseFindingPath(claim.path);
			if (addedCodeLine(input.addedSince?.(finding.headSha), path, claim.line)) {
				finding.resolution = { path, line: claim.line.trim() };
				finding.disposition = {
					status: "addressed",
					round: input.round,
					headSha: input.headSha,
					evidence: `addressed: location ${evidenceToken(path)} changed between ${evidenceToken(finding.headSha)} and ${evidenceToken(input.headSha)}`,
				};
				finding.roundResolved = input.round;
				addressed.push(finding);
				continue;
			}
		}
		const location = finding.location;
		// A cited line must itself have changed. A finding citing no line has no
		// flagged construct to check: a change elsewhere in its file is not
		// evidence, so it never settles on silence.
		if (location?.lineStart === undefined) continue;
		const ranges = rangesIndexFor(finding.headSha);
		const locationKey = normaliseFindingPath(location.path).toLowerCase();
		if (!locationChanged(ranges, locationKey, location.lineStart)) continue;
		finding.disposition = {
			status: "addressed",
			round: input.round,
			headSha: input.headSha,
			evidence: `addressed: location ${evidenceToken(location.path)} changed between ${evidenceToken(finding.headSha)} and ${evidenceToken(input.headSha)}`,
		};
		finding.roundResolved = input.round;
		addressed.push(finding);
	}
	ledger.lastRound = Math.max(ledger.lastRound ?? 0, input.round);
	return { raised, addressed, repeats };
}

/**
 * Canonical repo-relative path: forward slashes, no leading `/` or `./`,
 * no empty or `.` segments, `..` resolved against prior segments
 * (reviewer paths may use any of these variants; git tree paths use none).
 * Case is preserved here; case-insensitive matching is done by callers.
 */
export function normaliseFindingPath(path: string): string {
	const parts: string[] = [];
	for (const seg of path.replace(/\\/g, "/").trim().split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
			else parts.push(seg);
			continue;
		}
		parts.push(seg);
	}
	return parts.join("/");
}

/** A reviewer-supplied token safe to embed in evidence/verdict markdown: single line, no markdown/HTML metacharacters. */
export function evidenceToken(value: string): string {
	return value
		.replace(/[\0-\x1f\x7f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[`*_[\]<>\\|#~]/g, "_")
		.slice(0, 200);
}

/** Snapshot of the current head used by re-adjudication (DESIGN §3). */
export interface ReAdjudicationSnapshot {
	changedFiles: readonly string[];
	/** Files present in the head tree; undefined = listing unavailable (fail-open: no §3 closures). */
	treeFiles?: ReadonlySet<string>;
	/**
	 * Confirmed deletions in the PR diff (status `removed`, excluding rename
	 * sources). When present, §3.1 closes only a path listed here; when
	 * absent, no path counts as confirmed deleted (there is no
	 * `changedFiles` fallback: absence alone never supersedes, since the
	 * path may have been renamed/moved), so §3.1 closes nothing.
	 */
	deletedFiles?: readonly string[];
	/** Confirmed renames in the PR diff, old path -> new path. A renamed finding is retargeted, never superseded. */
	renames?: ReadonlyMap<string, string>;
	/**
	 * Files added in the PR diff (status `added`). Only a same-basename
	 * added file is a plausible delete+add relocation candidate for a
	 * confirmed-deleted path (the PR files API reports it as removed+added,
	 * never renamed) and defers supersession; unrelated added files do not
	 * block confirmed-deletion closure (F-4).
	 */
	addedFiles?: readonly string[];
	/** Lazy content read from the local checkout. Retained for callers; length alone never closes a finding (see §3.2 note). */
	fileContent?: (path: string) => string | undefined;
}

export interface ReAdjudicationResult {
	closed: Finding[];
}

/**
 * Re-adjudicates incumbent open findings against the current head (DESIGN §3),
 * before reconcile/score on every round. Pure function of (ledger, snapshot).
 * §3.1: anchor path absent from the head tree AND confirmed deleted in
 * the PR diff (`deletedFiles`) -> superseded (a confirmed rename, or a
 * delete+add relocation with exactly one same-basename added file,
 * instead retargets the finding and leaves it open).
 * §3.2: never closes on length alone - a cited line past EOF of a shrunk
 * file stays open, since compaction may have shifted the defect up
 * intact; `fileContent` is retained for callers and never closes one.
 * Disputed and already-closed findings are exempt; unlocated findings skip.
 * Every closure records evidence + headSha + roundResolved; records are never deleted.
 */
export function readjudicateLedger(
	ledger: FindingLedger,
	snapshot: ReAdjudicationSnapshot,
	input: { round: number; headSha: string },
): ReAdjudicationResult {
	const closed: Finding[] = [];
	if (!snapshot.treeFiles) return { closed };
	const headToken = evidenceToken(input.headSha);
	// Canonical tree/deleted paths are exact-case, but reviewer paths may
	// differ in case: index by lowercase and match case-insensitively,
	// keeping the canonical (tree) spelling for any retarget.
	const treeNorm = new Set([...snapshot.treeFiles].map(normaliseFindingPath));
	const treeByLower = new Map([...treeNorm].map((p) => [p.toLowerCase(), p]));
	const deletedByLower = snapshot.deletedFiles
		? new Set(snapshot.deletedFiles.map((p) => normaliseFindingPath(p).toLowerCase()))
		: undefined;
	const renamesByLower = snapshot.renames
		? new Map(
				[...snapshot.renames].map(([from, to]) => [
					normaliseFindingPath(from).toLowerCase(),
					normaliseFindingPath(to),
				]),
			)
		: undefined;
	// No basename retarget: a same-basename added file is name evidence
	// only - an attacker can plant a benign decoy there while the defect
	// moves to a differently-named path. Only a same-basename added file
	// therefore defers a deletion closure below (instead of retargeting or
	// superseding); unrelated added files must not block it forever (F-4).
	for (const finding of ledger.findings) {
		if (finding.disposition.status !== "open") continue;
		const rawPath = finding.location?.path;
		if (!rawPath) continue;
		const path = normaliseFindingPath(rawPath);
		const shownPath = evidenceToken(path);
		if (!treeByLower.has(path.toLowerCase())) {
			// Absence alone never supersedes: the code may have moved/renamed.
			// A confirmed rename retargets the finding (stays open/scored);
			// only a confirmed deletion in the diff closes it. No
			// changedFiles fallback: a PR-touched path absent from the head
			// tree may have been renamed/moved rather than deleted.
			const renameTarget = renamesByLower?.get(path.toLowerCase());
			if (
				renameTarget &&
				finding.disposition.evidence?.includes("unverified relocation candidate") === true
			) {
				// F-41: a finding already pinned by an unverified delete+add
				// relocation must not be retargeted by a later similarity-
				// detected rename to one of the candidates: that is the same
				// decoy shape arriving through the rename branch, and
				// overwriting the evidence + stamping the head here defeated
				// the F-28 anchor pin. Alias the target like any other
				// candidate and keep the anchor, the head and the evidence.
				finding.priorPaths ??= [];
				const n = normaliseFindingPath(renameTarget);
				if (
					n.toLowerCase() !== path.toLowerCase() &&
					!finding.priorPaths.some((p) => normaliseFindingPath(p).toLowerCase() === n.toLowerCase())
				)
					finding.priorPaths.push(n);
				continue;
			}
			if (renameTarget) {
				// Confirmed rename (similarity-detected by the PR API): retarget,
				// stay open, and record the move - prior path alias + evidence -
				// so the audit trail survives and reconcile still matches a
				// re-raise at either path. Stamping this head also stops this
				// round's reconcile from addressing it on silence alone.
				if (finding.location) {
					const prevNorm = normaliseFindingPath(finding.location.path);
					if (prevNorm.toLowerCase() !== renameTarget.toLowerCase()) {
						finding.priorPaths ??= [];
						if (
							!finding.priorPaths.some(
								(p) => normaliseFindingPath(p).toLowerCase() === prevNorm.toLowerCase(),
							)
						)
							finding.priorPaths.push(prevNorm);
					}
					finding.location = { ...finding.location, path: renameTarget };
				}
				finding.headSha = input.headSha;
				finding.disposition = {
					...finding.disposition,
					headSha: input.headSha,
					evidence: `readjudicated: path ${shownPath} retargeted to ${evidenceToken(renameTarget)} via confirmed rename in PR diff at ${headToken}`,
				};
				continue;
			}
			const confirmedDeleted = deletedByLower?.has(path.toLowerCase()) ?? false;
			if (!confirmedDeleted) continue;
			// F-3: only a same-basename added file is a plausible
			// delete+add relocation candidate (see the snapshot interface).
			// Any added file at all would defer virtually every real PR
			// and make this closure unreachable; unrelated added files
			// must not block a confirmed deletion.
			const basename = path.split("/").at(-1)?.toLowerCase() ?? "";
			const relocationCandidates = (snapshot.addedFiles ?? []).filter((p) => {
				const n = normaliseFindingPath(p);
				return (
					basename.length > 0 &&
					n.toLowerCase() !== path.toLowerCase() &&
					(n.split("/").at(-1)?.toLowerCase() ?? "") === basename
				);
			});
			if (relocationCandidates.length >= 1) {
				// Unverified delete+add relocation (exactly one candidate or
				// several): never supersede and never guess/retarget the
				// target - a same-basename added file may be a benign decoy
				// while the defect moved elsewhere, so retargeting there (and
				// stamping this head) would let a later silence+change at the
				// decoy close the original finding (F-4). Stay open at the
				// original path, alias every candidate path so a re-raise at
				// any of them binds this id instead of allocating a duplicate
				// (findingMatchKey includes path), and do NOT stamp
				// finding.headSha: the raised-head baseline must survive
				// across runs while candidates persist; the relocation
				// evidence blocks churn addressing in reconcile until a
				// re-raise at a candidate path confirms the location.
				finding.priorPaths ??= [];
				for (const cand of relocationCandidates) {
					const n = normaliseFindingPath(cand);
					if (
						n.toLowerCase() !== path.toLowerCase() &&
						!finding.priorPaths.some(
							(p) => normaliseFindingPath(p).toLowerCase() === n.toLowerCase(),
						)
					)
						finding.priorPaths.push(n);
				}
				finding.disposition = {
					...finding.disposition,
					evidence: `readjudicated: path ${shownPath} absent from head tree and confirmed deleted, but ${relocationCandidates.length} added file(s) are unverified relocation candidates; stays open at ${headToken}`,
				};
				continue;
			}
			finding.disposition = {
				status: "superseded",
				round: input.round,
				headSha: input.headSha,
				evidence: `readjudicated: path ${shownPath} absent from head tree (git ls-tree) and confirmed deleted in PR diff (${snapshot.changedFiles.length} files) at ${headToken}`,
			};
			finding.roundResolved = input.round;
			closed.push(finding);
		}
		// §3.2: no length-only closure. lineEnd > lineCount also happens when
		// blank/comment/padding lines are removed and the defect shifts up
		// intact; only reconcile evidence (changed lines + reviewer drop)
		// may close such a finding. `shownPath`/`headToken` unused here by design.
	}
	return { closed };
}

/**
 * A cited construct shorter than this (ignoring spaces) is a brace or a
 * keyword, not a mechanically checkable claim (mirrors the quoted-line bar
 * in finding-evidence.ts).
 */
const MIN_CONSTRUCT_CHARS = 12;
const CONSTRUCT_COMMENT_ONLY = /^(?:\/\/|\/\*|\*|#|<!--|--\s|;)/;

/** Whitespace-collapsed form for construct matching: re-indentation, line-wrapping and line-splitting (routine formatter output) must not read as absence (F-2). */
function normaliseConstructText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Extracts the mechanically checkable cited constructs from a finding.
 * Fenced code blocks (``` or ~~~) in `evidence` / `body` are the citation
 * of record: when any fenced construct exists, ONLY fenced constructs are
 * used - inline `code` spans in free prose are mentions, not citations,
 * and a renamed/reworded prose mention must never close a finding (F-1,
 * F-3). Inline spans are the fallback only when no fenced construct
 * exists. Each fenced block yields its substantive lines plus the whole
 * block as one construct; matching is whitespace-normalised, so a
 * construct survives reflow in either direction (F-4). Prose, short
 * fragments and comment-only lines yield nothing - a semantic or design
 * claim has no construct to verify and is never settled by this pass.
 */
function citedConstructs(finding: Finding): string[] {
	const fenced: string[] = [];
	const inline: string[] = [];
	const push = (list: string[], raw: string) => {
		const line = normaliseConstructText(raw);
		if (line.replace(/\s/g, "").length < MIN_CONSTRUCT_CHARS) return;
		if (CONSTRUCT_COMMENT_ONLY.test(line)) return;
		if (!list.includes(line)) list.push(line);
	};
	for (const text of [finding.evidence, finding.body]) {
		if (!text) continue;
		for (const block of text.matchAll(/(?:```|~~~)[^\n]*\n([\s\S]*?)(?:```|~~~)/g)) {
			const blockText = block[1] ?? "";
			for (const line of blockText.split("\n")) push(fenced, line);
			push(fenced, blockText);
		}
		for (const span of text.matchAll(/`([^`\n]+)`/g)) push(inline, span[1] ?? "");
	}
	return fenced.length > 0 ? fenced : inline;
}

export function reverifyLedger(
	ledger: FindingLedger,
	snapshot: ReAdjudicationSnapshot,
	input: { round: number; headSha: string },
): ReAdjudicationResult {
	const closed: Finding[] = [];
	if (!snapshot.fileContent) return { closed };
	const headToken = evidenceToken(input.headSha);
	for (const finding of ledger.findings) {
		if (finding.disposition.status !== "open") continue;
		const rawPath = finding.location?.path;
		if (!rawPath) continue;
		// No-line findings are never settled on silence (acceptance 4).
		if (finding.location?.lineStart === undefined) continue;
		const content = snapshot.fileContent(normaliseFindingPath(rawPath));
		if (content === undefined) continue;
		const constructs = citedConstructs(finding);
		if (constructs.length === 0) continue;
		// Whitespace-normalised comparison (F-2): cosmetic reformatting -
		// re-indent, wrap, spacing - keeps the construct "present", so only
		// a construct that is gone in substance, not just in layout, can
		// settle the finding. Residual, recorded honestly: a semantics-
		// preserving rewrite (rename, helper extraction) is indistinguishable
		// from removal by ANY content check; the per-round fresh review is
		// the layer that can re-raise those in later rounds. The design
		// accepts that trade (handoff §2): the alternative - never settling
		// on content absence - is the carry-over defect itself.
		const normalisedContent = normaliseConstructText(content);
		if (constructs.some((c) => normalisedContent.includes(c))) continue;
		finding.disposition = {
			status: "superseded",
			round: input.round,
			headSha: input.headSha,
			evidence: `stale-verified: cited construct absent at ${headToken}`,
		};
		finding.roundResolved = input.round;
		closed.push(finding);
	}
	return { closed };
}

/** One PR issue comment as consumed for disposition markers (DESIGN §4). */
export interface DispositionComment {
	id: number;
	author: string;
	body: string;
}

export interface IgnoredMarker {
	findingId: string;
	reason: string;
	commentId: number;
	author: string;
}

const MARKER_PATTERN =
	/^muse-disposition:\s+(F-\d+)\s+(false-positive|waived|disputed|decided|reopen)(?:\s+(.*))?$/;

/**
 * Lines outside fenced code blocks (``` / ~~~): a marker line inside a
 * fence is documentation (an example), not a disposition, so it is
 * excluded. A closing fence must use the opening character and be at
 * least as long; an unclosed fence swallows the rest of the comment.
 */
function linesOutsideFences(body: string): string[] {
	const lines: string[] = [];
	let fenceChar = "";
	let fenceLen = 0;
	let inHtmlComment = false;
	let inBlockquote = false;
	let inHtmlBlock = false;
	// Visible text of one line with HTML-comment spans removed (F-6):
	// text before `<!--` and after `-->` on the same line stays visible,
	// so a marker after `-->` is honoured and one inside is not.
	const stripHtmlComments = (raw: string): string => {
		let visible = "";
		let rest = raw;
		for (;;) {
			if (inHtmlComment) {
				const end = rest.indexOf("-->");
				if (end === -1) return visible;
				inHtmlComment = false;
				rest = rest.slice(end + 3);
				continue;
			}
			const start = rest.indexOf("<!--");
			if (start === -1) return visible + rest;
			visible += rest.slice(0, start);
			inHtmlComment = true;
			rest = rest.slice(start + 4);
		}
	};
	// Strip blockquote/list container prefixes so a fence GitHub renders as
	// code inside a container ("- ```", "> ```", "1. ```") still opens fence
	// mode here (F-6); fail-closed over-detection only skips quoted markers.
	// F-29: the stripping follows CommonMark's container arithmetic instead
	// of eating all leading whitespace: at most 3 spaces may precede a
	// container marker (4+ is an indented code block, not a container), and
	// a list marker followed by 5+ spaces has a content indent of marker+1
	// space - the remaining spaces are indented-code content, preserved so
	// the fence checks below measure them. The old unbounded \s* / \s+
	// let a "marker + 5 spaces + fence" line (indented code on GitHub)
	// register as a fence, flipping fence mode and exposing a following
	// quoted marker as visible.
	const stripContainers = (value: string): string => {
		let rest = value;
		for (let i = 0; i < 8; i++) {
			const m = /^ {0,3}(>|[-*+]|\d{1,9}[.)])( +)?/.exec(rest);
			if (!m) break;
			const marker = m[1] as string;
			const spaces = (m[2] ?? "").length;
			if (marker === ">") {
				// Blockquote: the marker plus at most one following space.
				rest = rest.slice(m[0].length - Math.max(0, spaces - 1));
			} else if (spaces >= 5) {
				// List item whose content is an indented code block: only
				// marker + 1 space is container offset; the rest is content.
				rest = rest.slice(m[0].length - (spaces - 1));
			} else {
				rest = rest.slice(m[0].length);
			}
		}
		return rest;
	};
	for (const rawLine of body.split("\n")) {
		if (fenceChar) {
			// F-5: a closing fence is indented at most 3 spaces (CommonMark,
			// after container prefixes are stripped); 4+ spaces or a tab is
			// indented-code content, not a closing fence, so the block stays
			// open exactly as GitHub renders it. The run must still be blank
			// after the fence characters.
			const closeLine = stripContainers(rawLine);
			const close = /^ {0,3}(`{3,}|~{3,})/.exec(closeLine);
			const run = close?.[1];
			if (
				close &&
				run &&
				run.startsWith(fenceChar) &&
				run.length >= fenceLen &&
				/^\s*$/.test(closeLine.slice(close[0].length))
			) {
				fenceChar = "";
				fenceLen = 0;
			}
			continue;
		}
		if (inHtmlBlock) {
			if (rawLine.includes("-->")) inHtmlBlock = false;
			continue;
		}
		const htmlProbe = stripContainers(rawLine);
		if (/^ {0,3}<!--/.test(htmlProbe)) {
			// HTML block (CommonMark type 2): GitHub renders the whole line(s)
			// through --> as raw HTML, including any text after --> on the
			// closing line, so no marker there is visible (F-5). Inline
			// comments mid-paragraph keep span stripping below.
			if (!htmlProbe.slice(htmlProbe.indexOf("<!--") + 4).includes("-->")) inHtmlBlock = true;
			continue;
		}
		const line = stripHtmlComments(rawLine);
		if (line.trim() === "") {
			inBlockquote = false;
			lines.push(line);
			continue;
		}
		const strippedLine = stripContainers(line);
		// F-5: a fence opens at most 3 spaces of indentation (CommonMark,
		// after container prefixes); 4+ spaces/tab is an indented code
		// block, handled by the indented-code skip below, so a marker
		// after that block ends is visible exactly as GitHub renders it.
		const fence = /^ {0,3}(`{3,}|~{3,})/.exec(strippedLine);
		if (fence) {
			const run = fence[1] as string;
			// A backtick fence whose info string contains a backtick is
			// inline code on a paragraph line, not a fence (CommonMark).
			if (run.startsWith("`") && strippedLine.slice(fence[0].length).includes("`")) {
				lines.push(line);
				continue;
			}
			fenceChar = run[0] as string;
			fenceLen = run.length;
			inBlockquote = false;
			continue;
		}
		// Blockquotes, including lazy continuation lines with no `>`: a
		// marker there is quoted text. But a heading/thematic break cannot
		// be a lazy paragraph continuation (F-6) - it ends the blockquote.
		if (/^\s*>/.test(line)) {
			inBlockquote = true;
			continue;
		}
		if (
			inBlockquote &&
			(/^ {0,3}#{1,6}(\s|$)/.test(line) || /^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(line))
		)
			inBlockquote = false;
		if (inBlockquote) continue;
		// Indented code blocks (4+ spaces / tab).
		if (/^(\t| {4,})/.test(line)) continue;
		lines.push(line);
	}
	return lines;
}

/**
 * Applies `muse-disposition:` markers from PR comments to the ledger (DESIGN §4).
 * Only allowlisted authors are honoured; waived/false-positive require a reason.
 * Latest marker wins per finding. Disputed stays scored-open until a later
 * waived/false-positive marker resolves it.
 */
/** Default verdict-comment marker; comments carrying it are the bot's own output, never disposition sources. */
const VERDICT_COMMENT_MARKER = "<!-- muse-code-review-verdict -->";

/** A waiving reason must say something: at least 10 chars across at least two words ("accepted risk" qualifies; a single word does not). */
function isSufficientDispositionReason(reason: string): boolean {
	const trimmed = reason.trim();
	return trimmed.length >= 10 && trimmed.split(/\s+/).filter(Boolean).length >= 2;
}

/**
 * True when a comment body carries a marker-shaped line outside code
 * fences - the same visibility the applier below uses. Lets callers
 * (muse-ci's authorisation step) skip work for authors who cannot
 * possibly have a marker applied (F-13). A superset of the applier's
 * candidate set is safe here: it never decides application, only
 * whether an author's permission is worth resolving.
 */
export function commentHasVisibleDispositionMarker(body: string): boolean {
	return linesOutsideFences(body).some((line) => MARKER_PATTERN.test(line.trim()));
}

type AppliedMarkerStatus = "false-positive" | "waived" | "disputed" | "decided" | "reopen";

/** Records a marker as applied to a finding (once), so its replay is recognised even after a later marker overwrote the disposition evidence (F-4). */
function recordAppliedDispositionMarker(
	finding: Finding,
	commentId: number,
	status: AppliedMarkerStatus,
): void {
	finding.appliedDispositionMarkers ??= [];
	if (
		!finding.appliedDispositionMarkers.some((r) => r.commentId === commentId && r.status === status)
	)
		finding.appliedDispositionMarkers.push({ commentId, status });
}

function hasAppliedDispositionMarker(
	finding: Finding,
	commentId: number,
	status: AppliedMarkerStatus,
): boolean {
	return (
		finding.appliedDispositionMarkers?.some(
			(r) => r.commentId === commentId && r.status === status,
		) === true
	);
}

export function applyDispositionMarkers(
	ledger: FindingLedger,
	comments: readonly DispositionComment[],
	input: {
		round: number;
		headSha: string;
		allowedAuthors: readonly string[];
		/** Body substring marking the bot's own verdict comments, which are skipped entirely. */
		verdictMarker?: string;
		/** Why a waiver or false-positive in this comment must not count, when it must not. */
		blocked?: (commentId: number) => string | undefined;
	},
): { applied: Finding[]; ignored: IgnoredMarker[] } {
	const applied: Finding[] = [];
	const ignored: IgnoredMarker[] = [];
	const allowed = new Set(input.allowedAuthors.map((a) => a.trim().toLowerCase()).filter(Boolean));
	const verdictMarker = input.verdictMarker ?? VERDICT_COMMENT_MARKER;
	ledger.appliedDispositionCommentIds ??= [];
	const appliedIds = new Set(ledger.appliedDispositionCommentIds);
	for (const comment of comments) {
		if (appliedIds.has(comment.id)) continue;
		// One-shot semantics (issue #543, owner ruling 2026-12-18): a
		// comment id is recorded ONLY when one of its markers was actually
		// applied (see the end of this loop). An ignored marker - author
		// gate, reason gate, unknown finding id, already machine-resolved -
		// never burns its id, so the same comment is re-judged on a later
		// run and a corrected or newly-applicable marker in it can still
		// be consumed. The previous record-on-ignore behaviour burned the
		// one-shot of markers the driver itself had refused (e.g. every
		// human marker while the allowlist derived the org slug).
		// Per-marker independence (F-12): consumption is judged per marker,
		// not per comment - if ANY marker in this comment was ignored, the
		// comment id is NOT recorded even when a sibling marker applied,
		// so the ignored marker stays consumable on a later run. The
		// applied sibling simply re-judges to its existing disposition.
		let appliedFromComment = false;
		let satisfiedFromComment = false;
		const ignoredBefore = ignored.length;
		const visibleLines = linesOutsideFences(comment.body);
		// The bot's own verdict comments render finding text verbatim; a
		// marker-shaped line inside one is quoted evidence, not a disposition.
		// Anchored to a whole line (a quoted substring does not exempt a
		// comment), and both the default and any caller-supplied marker
		// count, so a mismatched marker cannot slip a verdict past.
		const verdictMarkers = [VERDICT_COMMENT_MARKER, verdictMarker].filter(Boolean);
		const isVerdictComment = comment.body
			.split("\n")
			.some((l) =>
				verdictMarkers.some((marker) => l.trim() === marker || l.trim().startsWith(marker)),
			);
		if (isVerdictComment) continue;
		const authorLower = comment.author.trim().toLowerCase();
		for (const line of visibleLines) {
			const m = MARKER_PATTERN.exec(line.trim());
			if (!m) continue;
			const findingId = m[1] as string;
			const status = m[2] as "false-positive" | "waived" | "disputed" | "decided" | "reopen";
			const reason = (m[3] ?? "").trim();
			if (!allowed.has(authorLower)) {
				ignored.push({
					findingId,
					reason: "author not allowlisted",
					commentId: comment.id,
					author: comment.author,
				});
				continue;
			}
			// A dispute leaves the finding open, so only closures can be refused.
			// A reopen leaves it open too, so it takes the same exemption.
			const blocked =
				status === "disputed" || status === "reopen" ? undefined : input.blocked?.(comment.id);
			if (blocked) {
				ignored.push({ findingId, reason: blocked, commentId: comment.id, author: comment.author });
				continue;
			}
			if (
				(status === "waived" ||
					status === "false-positive" ||
					status === "decided" ||
					status === "reopen") &&
				reason.length === 0
			) {
				ignored.push({
					findingId,
					reason: "no reason",
					commentId: comment.id,
					author: comment.author,
				});
				continue;
			}
			if (
				(status === "waived" ||
					status === "false-positive" ||
					status === "decided" ||
					status === "reopen") &&
				!isSufficientDispositionReason(reason)
			) {
				ignored.push({
					findingId,
					reason: "reason too short",
					commentId: comment.id,
					author: comment.author,
				});
				continue;
			}
			const finding = ledger.findings.find((f) => f.id === findingId);
			if (!finding) {
				ignored.push({
					findingId,
					reason: "unknown finding id",
					commentId: comment.id,
					author: comment.author,
				});
				continue;
			}
			if (finding.disposition.status === "addressed" || finding.disposition.status === "superseded")
				continue;
			// Idempotence for replayed mixed comments (F-15): a marker that
			// already produced this finding's current disposition - same
			// comment, same status - is satisfied, not re-applied, so the
			// disposition keeps its original round/head provenance instead
			// of being re-stamped by every replay of an un-burned comment.
			//
			// Satisfaction is judged together with the terminal-decided and
			// reopen-only-decided guards, never instead of them (F-8): a
			// historical applied-marker record satisfies only the marker it
			// belongs to, in the position the guards allow - the deciding
			// marker on a decided finding, a reopen that already fired
			// (whether the open state it produced still stands or a later
			// decision superseded it), or a marker whose disposition the
			// finding still carries. The author, blocked and reason gates
			// above have already judged this comment as it stands now, so
			// satisfaction never rests on a comment that would fail them.
			const legacyEvidence =
				finding.disposition.status === status &&
				finding.disposition.evidence ===
					`disposition marker in comment ${comment.id} by ${comment.author}`;
			const recorded = hasAppliedDispositionMarker(finding, comment.id, status);
			if (finding.disposition.status === "decided" && status !== "reopen") {
				// Terminal owner ruling (ULTRATHINK-57): a decided finding
				// is closed for every later round and head of this PR. Only
				// the marker that decided it is satisfied; every other
				// marker is refused - a fresh waiver or dispute must not
				// silently un-decide what the owner ruled, and a historical
				// record for one does not satisfy it either (F-8).
				if (status === "decided" && (recorded || legacyEvidence)) {
					recordAppliedDispositionMarker(finding, comment.id, status);
					satisfiedFromComment = true;
					continue;
				}
				ignored.push({
					findingId,
					reason: "finding is decided (terminal owner ruling); only a reopen marker can move it",
					commentId: comment.id,
					author: comment.author,
				});
				continue;
			}
			if (status === "reopen" && finding.disposition.status !== "decided") {
				// A reopen is satisfied only by its own applied record -
				// proof it already fired and produced an open state.
				// Legacy evidence alone never satisfies it, and the
				// satisfied path never mints a record for it (F-9): an
				// imported open finding can carry evidence text claiming a
				// reopen that never happened in this ledger.
				if (recorded) {
					satisfiedFromComment = true;
					continue;
				}
				ignored.push({
					findingId,
					reason: "reopen applies only to a decided finding",
					commentId: comment.id,
					author: comment.author,
				});
				continue;
			}
			if (status !== "reopen" && (recorded || legacyEvidence)) {
				// Record legacy evidence-satisfied markers too, so satisfaction
				// survives any later intervening marker from now on (F-4).
				recordAppliedDispositionMarker(finding, comment.id, status);
				satisfiedFromComment = true;
				continue;
			}
			// A reopen on a decided finding whose record already fired was
			// superseded by the current decision: satisfied, never
			// re-applied (F-4). A reopen with no record falls through and
			// applies - it is the one marker that can move a decision.
			if (status === "reopen" && recorded) {
				satisfiedFromComment = true;
				continue;
			}
			// Latest allowlisted marker wins among open/disputed/waived/
			// false-positive (F-5): a corrective owner marker (e.g. disputed
			// after a waived) must not be ignored forever just because an
			// earlier marker - possibly a quoted/code line misread as a
			// disposition - already resolved the finding. Only
			// machine-closed addressed/superseded stay exempt (above).
			if (applied.includes(finding) && status === "disputed") continue;
			finding.disposition = {
				status: status === "reopen" ? "open" : status,
				round: input.round,
				by: comment.author,
				...(reason ? { reason } : {}),
				headSha: input.headSha,
				evidence: `disposition marker in comment ${comment.id} by ${comment.author}`,
			};
			recordAppliedDispositionMarker(finding, comment.id, status);
			if (status === "disputed" || status === "reopen") delete finding.roundResolved;
			else finding.roundResolved = input.round;
			appliedFromComment = true;
			if (!applied.includes(finding)) applied.push(finding);
		}
		if (
			(appliedFromComment || satisfiedFromComment) &&
			ignored.length === ignoredBefore &&
			!appliedIds.has(comment.id)
		) {
			appliedIds.add(comment.id);
			ledger.appliedDispositionCommentIds?.push(comment.id);
		}
	}
	return { applied, ignored };
}

/**
 * Re-derives imported closures against live evidence (F-3): a parsed ledger
 * blob carries no authenticity, so its waived/false-positive/disputed
 * dispositions are trusted only when the marker comment they cite still
 * exists among `comments`, is allowlisted, has its id recorded applied, and
 * carries the same marker line (id/status/reason). Unverified marker
 * closures reopen; the cited comment id is dropped from the applied list so
 * a genuine marker re-applies (this run when comments were read, else the
 * next successful read). Imported superseded closures reopen unconditionally
 * and must be re-earned by readjudicateLedger against this run's snapshot.
 * When `comments` is undefined (read failed), NO imported closure stands:
 * disputed reopens too (it scores open either way, so keeping it bought
 * nothing and made the failed-read path asymmetric), and the cited ids of
 * every reopened closure drop so their genuine markers can re-apply.
 * Imported applied-marker records drop wholesale on a failed read too
 * (F-7): unverifiable provenance never reaches a later satisfied check.
 *
 * Owner trust-model re-ruling (2026-12-18, PR #538, GATE-538-LANDING6):
 * imported/applied ids ARE a verification input (the membership condition
 * below) - reversing the Landing-3 F-4 call that they must not be. An id
 * feeds verification only; it never closes or carries a finding by itself:
 * the live comment must still match on author, by-line and marker text.
 */
export function rederiveImportedDispositions(
	ledger: FindingLedger,
	input: { comments: readonly DispositionComment[] | undefined; allowedAuthors: readonly string[] },
): Finding[] {
	const reopened: Finding[] = [];
	const allowed = new Set(input.allowedAuthors.map((a) => a.trim().toLowerCase()).filter(Boolean));
	const appliedIds = new Set(ledger.appliedDispositionCommentIds ?? []);
	// The applied-id set arrives already pruned by parseLedgerFromComment
	// to ids a finding's marker evidence cites (owner re-ruling
	// 2026-12-18: prune at parse - the parse point is the single prune
	// point, so there is no second prune here and no preservation rule
	// for this function to contradict). This function only drops ids of
	// closures it reopens, so a genuine marker whose closure could not be
	// verified can re-apply instead of being suppressed by its one-shot
	// record.
	const reopen = (finding: Finding, dropCommentId?: number) => {
		const round = finding.disposition.round;
		const prevStatus = finding.disposition.status;
		finding.disposition = { status: "open", ...(round !== undefined ? { round } : {}) };
		delete finding.roundResolved;
		if (dropCommentId !== undefined) {
			appliedIds.delete(dropCommentId);
			// The reopened closure's marker never verified: drop its applied
			// record too, or the genuine marker would read as satisfied and
			// never re-apply (F-4 records must not pin unrecovered closures).
			finding.appliedDispositionMarkers = finding.appliedDispositionMarkers?.filter(
				(r) => !(r.commentId === dropCommentId && r.status === prevStatus),
			);
		}
		reopened.push(finding);
	};
	for (const finding of ledger.findings) {
		const d = finding.disposition;
		// Imported addressed closures carry no verifiable evidence (a forged
		// blob copies the shape freely): reopen unconditionally like
		// superseded, to be re-earned by this run's reconcile (F-3).
		if (d.status === "superseded" || d.status === "addressed") {
			reopen(finding);
			continue;
		}
		if (
			d.status !== "waived" &&
			d.status !== "false-positive" &&
			d.status !== "disputed" &&
			d.status !== "decided"
		)
			continue;
		const evidence = /^disposition marker in comment (\d+) by (.+)$/.exec(d.evidence ?? "");
		const commentId = evidence ? Number(evidence[1]) : undefined;
		let verified = false;
		if (evidence && commentId !== undefined && input.comments !== undefined) {
			const comment = input.comments.find((c) => c.id === commentId);
			const author = comment?.author.trim().toLowerCase();
			const by = (d.by ?? "").trim().toLowerCase();
			const isVerdict = comment?.body
				.split("\n")
				.some(
					(l) => l.trim() === VERDICT_COMMENT_MARKER || l.trim().startsWith(VERDICT_COMMENT_MARKER),
				);
			if (
				comment &&
				!isVerdict &&
				author !== undefined &&
				allowed.has(author) &&
				by === author &&
				// Owner re-ruling (2026-12-18): imported ids ARE a
				// verification input. The cited id must be in the recorded
				// applied set (parse-pruned to cited ids), so a blob citing
				// a genuine marker the driver never applied gains nothing;
				// the id alone still proves nothing - the live comment
				// must match on author, by-line and marker text below.
				appliedIds.has(commentId)
			) {
				verified = linesOutsideFences(comment.body).some((line) => {
					const m = MARKER_PATTERN.exec(line.trim());
					return (
						!!m &&
						m[1] === finding.id &&
						m[2] === d.status &&
						(d.status === "disputed" ||
							((m[3] ?? "").trim() === (d.reason ?? "").trim() &&
								isSufficientDispositionReason(d.reason ?? "")))
					);
				});
			}
		}
		if (verified) continue;
		// No imported closure stands on an unverifiable read - disputed
		// included (owner re-ruling 2026-12-18; it scores open either way,
		// so reopening loses nothing and the failed-read path is uniform:
		// every imported closure is re-earned against live evidence or not
		// at all). reopen() drops the cited id so the genuine marker can
		// re-apply on the next successful read.
		reopen(finding, commentId);
	}
	// F-4: prune imported applied-marker records that no live allowlisted
	// marker backs, so a forged blob cannot pin a record that suppresses a
	// genuine marker. Records backed by a live marker survive even when an
	// intervening marker overwrote the disposition evidence. On a failed
	// read (comments undefined) NO imported record stands either (F-7):
	// every closure above reopened for unverifiable evidence, and a kept
	// record would let a forged blob pin a suppression that a later
	// satisfied check honours against a genuine marker - a terminal
	// decided closure included (F-10). Genuine markers re-apply and
	// re-record on the next successful read.
	if (input.comments === undefined) {
		for (const finding of ledger.findings) {
			if (finding.appliedDispositionMarkers) finding.appliedDispositionMarkers = undefined;
		}
	}
	if (input.comments !== undefined) {
		for (const finding of ledger.findings) {
			if (!finding.appliedDispositionMarkers) continue;
			finding.appliedDispositionMarkers = finding.appliedDispositionMarkers.filter((rec) => {
				const comment = input.comments?.find((c) => c.id === rec.commentId);
				if (!comment || !allowed.has(comment.author.trim().toLowerCase())) return false;
				const isVerdict = comment.body
					.split("\n")
					.some(
						(l) =>
							l.trim() === VERDICT_COMMENT_MARKER || l.trim().startsWith(VERDICT_COMMENT_MARKER),
					);
				if (isVerdict) return false;
				return linesOutsideFences(comment.body).some((line) => {
					const m = MARKER_PATTERN.exec(line.trim());
					return (
						!!m &&
						m[1] === finding.id &&
						m[2] === rec.status &&
						(rec.status === "disputed" || isSufficientDispositionReason((m[3] ?? "").trim()))
					);
				});
			});
		}
	}
	ledger.appliedDispositionCommentIds = [...appliedIds];
	return reopened;
}

/** Above this many base64 characters the ledger is stored gzipped. */
const LEDGER_PLAIN_MAX_CHARS = 100_000;
const LEDGER_GZIP_PREFIX = "gz:";
/** The compressed block's budget, leaving room for the rest of the comment. */
const LEDGER_PACKED_MAX_CHARS = 200_000;
const BODY_OPENING_CHARS = 300;
const LEDGER_MAX_INFLATED_BYTES = 32 * 1024 * 1024;

/** HTML-comment marker carrying the serialised ledger inside the verdict comment. */
export const FINDINGS_LEDGER_MARKER = "muse-findings-ledger";

/**
 * Serialises the ledger for embedding: base64 JSON, so finding text can
 * never break out of the HTML comment (a body containing "-->" would
 * otherwise end the comment early and corrupt the record).
 */
export function serialiseLedger(ledger: FindingLedger): string {
	// Serialise a sanitised copy: severity/kind pass through the same
	// normalisers the producers use, so a record whose fields carry
	// poisoned text (F-3) still yields a block the strict F-6 parse
	// validation accepts - the genuine ledger stays recoverable instead
	// of being rejected whole for one malformed field.
	const sanitised: FindingLedger = {
		...ledger,
		findings: ledger.findings.map((f) => ({
			...f,
			severity: normaliseSeverity(f.severity),
			kind: normaliseKind(f.kind),
		})),
	};
	const plain = encodePlain(sanitised);
	// GitHub refuses a comment much past 250,000 characters, and a ledger that
	// cannot be written is lost with every id in it. Small ledgers stay in the
	// form older drivers read.
	if (plain.length <= LEDGER_PLAIN_MAX_CHARS) return plain;
	const packed = encodeGzip(sanitised);
	if (packed.length <= LEDGER_PACKED_MAX_CHARS) return packed;
	// Still too big: keep every record and id, but only the opening of the text
	// of notes the machine already closed.
	const trimmed = encodeGzip(trimBodies(sanitised, isMachineClosed));
	if (trimmed.length <= LEDGER_PACKED_MAX_CHARS) return trimmed;
	return encodeGzip(trimBodies(sanitised, () => true));
}

function isMachineClosed(finding: Finding): boolean {
	return finding.disposition.status === "addressed" || finding.disposition.status === "superseded";
}

/** Cuts the chosen records' text to its opening; ids, places and states stay. */
function trimBodies(ledger: FindingLedger, chosen: (f: Finding) => boolean): FindingLedger {
	return {
		...ledger,
		findings: ledger.findings.map((f) =>
			chosen(f) ? { ...f, body: f.body.slice(0, BODY_OPENING_CHARS), evidence: undefined } : f,
		),
	};
}

function encodePlain(ledger: FindingLedger): string {
	return Buffer.from(JSON.stringify(ledger), "utf8").toString("base64");
}

function encodeGzip(ledger: FindingLedger): string {
	return `${LEDGER_GZIP_PREFIX}${gzipSync(JSON.stringify(ledger)).toString("base64")}`;
}

/** Reverses `serialiseLedger`; throws on anything unusable, including an oversized inflate. */
function decodeLedger(payload: string): string {
	if (!payload.startsWith(LEDGER_GZIP_PREFIX))
		return Buffer.from(payload, "base64").toString("utf8");
	const packed = Buffer.from(payload.slice(LEDGER_GZIP_PREFIX.length), "base64");
	return gunzipSync(packed, { maxOutputLength: LEDGER_MAX_INFLATED_BYTES }).toString("utf8");
}

/** The HTML comment block carrying the ledger; appended to the verdict comment body. */
export function ledgerCommentBlock(ledger: FindingLedger): string {
	return `<!-- ${FINDINGS_LEDGER_MARKER}:${ledger.rubricVersion} ${serialiseLedger(ledger)} -->`;
}

const LEDGER_BLOCK_PATTERN = new RegExp(
	`<!--\\s*${FINDINGS_LEDGER_MARKER}:(\\S+)\\s+(\\S+)\\s*-->`,
	"g",
);

/**
 * Reads a ledger back out of a verdict comment body. Returns undefined for
 * anything unusable (no block, bad base64/JSON, wrong shape) - callers
 * start a fresh ledger rather than trusting a corrupt record.
 */
export function parseLedgerFromComment(body: string): FindingLedger | undefined {
	// The real ledger is appended last; attacker text earlier in the
	// comment (a forged block in a rendered path/title) must never win.
	// Trust only the final blob, never fall back to an earlier one.
	const matches = [...body.matchAll(LEDGER_BLOCK_PATTERN)];
	const match = matches[matches.length - 1];
	if (!match) return undefined;
	try {
		const parsed: unknown = JSON.parse(decodeLedger(match[2] as string));
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const ledger = parsed as Partial<FindingLedger>;
		if (
			typeof ledger.repo !== "string" ||
			typeof ledger.pr !== "number" ||
			typeof ledger.nextId !== "number" ||
			!Array.isArray(ledger.findings)
		) {
			return undefined;
		}
		// F-6: never trust the blob verbatim. Validate every finding and
		// recompute nextId/lastRound from the records themselves, so a
		// forged blob cannot inflate them or smuggle malformed records.
		if (typeof ledger.rubricVersion !== "string" || ledger.rubricVersion !== (match[1] as string))
			return undefined;
		// F-8: a present lastRound must be a sane round number. It is
		// validated here but never USED: lastRound is recomputed from
		// the records at the return (owner re-ruling 2026-12-18 dropped
		// the claimed-floor honouring), so a forged value has no effect.
		if (
			ledger.lastRound !== undefined &&
			!(Number.isInteger(ledger.lastRound) && ledger.lastRound >= 0)
		)
			return undefined;
		let maxId = 0;
		let maxRound = 0;
		const seenIds = new Set<string>();
		for (const raw of ledger.findings) {
			if (typeof raw !== "object" || raw === null) return undefined;
			const f = raw as Finding;
			if (
				typeof f.id !== "string" ||
				!/^F-\d+$/.test(f.id) ||
				seenIds.has(f.id) ||
				f.repo !== ledger.repo ||
				f.pr !== ledger.pr ||
				typeof f.headSha !== "string" ||
				!(FINDING_SEVERITIES as readonly string[]).includes(f.severity) ||
				!(FINDING_KINDS as readonly string[]).includes(f.kind) ||
				typeof f.provenance !== "string" ||
				typeof f.title !== "string" ||
				typeof f.body !== "string" ||
				typeof f.roundRaised !== "number" ||
				typeof f.disposition !== "object" ||
				f.disposition === null ||
				![
					"open",
					"addressed",
					"superseded",
					"disputed",
					"waived",
					"false-positive",
					"decided",
				].includes(f.disposition.status)
			)
				return undefined;
			const loc = f.location;
			if (
				loc !== undefined &&
				(typeof loc !== "object" ||
					loc === null ||
					typeof loc.path !== "string" ||
					loc.path.length === 0 ||
					(loc.lineStart !== undefined &&
						!(Number.isInteger(loc.lineStart) && loc.lineStart > 0)) ||
					(loc.lineEnd !== undefined && !(Number.isInteger(loc.lineEnd) && loc.lineEnd > 0)) ||
					(loc.side !== undefined && loc.side !== "LEFT" && loc.side !== "RIGHT"))
			)
				return undefined;
			const d = f.disposition;
			if (
				!Number.isInteger(f.roundRaised) ||
				f.roundRaised < 0 ||
				(f.roundResolved !== undefined &&
					(!Number.isInteger(f.roundResolved) ||
						f.roundResolved < 0 ||
						f.roundResolved < f.roundRaised)) ||
				(d.round !== undefined && !(Number.isInteger(d.round) && d.round >= 0)) ||
				(d.fixSha !== undefined && typeof d.fixSha !== "string") ||
				(d.by !== undefined && typeof d.by !== "string") ||
				(d.reason !== undefined && typeof d.reason !== "string") ||
				(d.evidence !== undefined && typeof d.evidence !== "string") ||
				(d.headSha !== undefined && typeof d.headSha !== "string") ||
				(f.evidence !== undefined && typeof f.evidence !== "string") ||
				(f.kbPackPresent !== undefined && typeof f.kbPackPresent !== "boolean") ||
				(f.resolution !== undefined &&
					(typeof f.resolution !== "object" ||
						f.resolution === null ||
						typeof f.resolution.path !== "string" ||
						typeof f.resolution.line !== "string")) ||
				(f.lineCommentId !== undefined &&
					!(Number.isInteger(f.lineCommentId) && f.lineCommentId > 0)) ||
				(f.priorPaths !== undefined &&
					(!Array.isArray(f.priorPaths) ||
						f.priorPaths.some((p) => typeof p !== "string" || p.length === 0))) ||
				(f.appliedDispositionMarkers !== undefined &&
					(!Array.isArray(f.appliedDispositionMarkers) ||
						f.appliedDispositionMarkers.some(
							(r) =>
								typeof r !== "object" ||
								r === null ||
								!(Number.isInteger(r.commentId) && r.commentId > 0) ||
								!(
									["false-positive", "waived", "disputed", "decided", "reopen"] as readonly string[]
								).includes(r.status),
						)))
			)
				return undefined;
			if (d.status !== "open" && d.status !== "disputed" && d.round === undefined) return undefined;
			// F-8: closures must carry the exact evidence shapes the real
			// writers emit (readjudicateLedger / applyDispositionMarkers),
			// not merely mention them - a forged blob copying the words
			// loosely is rejected whole instead of imported verbatim.
			if (
				d.status === "superseded" &&
				!(
					typeof d.evidence === "string" &&
					/^readjudicated: path \S+ absent from head tree/.test(d.evidence)
				)
			)
				return undefined;
			// F-3: addressed closures must carry the exact evidence/headSha
			// shape reconcileRound emits, not merely a round.
			if (
				d.status === "addressed" &&
				!(
					typeof d.evidence === "string" &&
					/^addressed: location .+ changed between \S+ and \S+$/.test(d.evidence) &&
					typeof d.headSha === "string" &&
					d.headSha.length > 0
				)
			)
				return undefined;
			if (
				(d.status === "waived" || d.status === "false-positive" || d.status === "decided") &&
				!(typeof d.reason === "string" && isSufficientDispositionReason(d.reason))
			)
				return undefined;
			if (
				(d.status === "waived" ||
					d.status === "false-positive" ||
					d.status === "disputed" ||
					d.status === "decided") &&
				!(
					typeof d.by === "string" &&
					d.by.trim().length > 0 &&
					typeof d.evidence === "string" &&
					/^disposition marker in comment \d+ by .+$/.test(d.evidence)
				) &&
				// disputed imported without provenance scores open either
				// way; only waived/false-positive closures are gated here.
				d.status !== "disputed"
			)
				return undefined;
			seenIds.add(f.id);
			maxId = Math.max(maxId, Number(f.id.slice(2)));
			maxRound = Math.max(maxRound, f.roundRaised, f.roundResolved ?? 0, f.disposition.round ?? 0);
		}
		// Applied-id handling is at the return below (owner re-ruling
		// 2026-12-18: prune at parse to cited ids). The Landing-3
		// preservation rationale that stood here is reversed by that
		// ruling; its replay concern is answered there.
		// Owner trust-model re-ruling (2026-12-18, PR #538,
		// GATE-538-LANDING6) - this return is a CLAIM IMPORT, not an
		// adoption of blob state:
		// - lastRound/nextId are recomputed from the records only; a
		//   claimed lastRound is no longer honoured even as a floor (a
		//   forged inflation then has no arithmetic to poison).
		// - applied ids are PRUNED AT PARSE to the ids a finding's marker
		//   evidence cites. Uncited ids are dropped here, at the single
		//   prune point (reversing the Landing-3 preservation call): an
		//   ignored marker's id is re-derivable - applyDispositionMarkers
		//   re-scans any comment not in the applied set and re-applies
		//   its gates deterministically, so replay re-earns the same
		//   ignore; a cited id survives because an imported closure's
		//   verification (rederiveImportedDispositions) consumes it.
		// - priorPaths are NOT imported: relocation aliases are recomputed
		//   in-run by readjudicateLedger from the live PR snapshot, so a
		//   blob cannot seed an alias to an attacker-chosen path.
		// The findings-return record (owner review-flow ruling,
		// 2026-12-29) is a claim like everything else in the blob: it is
		// imported only in its exact written shape, bound to the records
		// this import itself validated - every returned id must name a
		// finding in this ledger, and a recorded final score must be a
		// score the rubric can produce (0..5 in half steps). Two further
		// invariants are ones the genuine flow cannot break, so a record
		// breaking them is not the driver's: the final score is recorded
		// no earlier than the return round (equality is genuine - the
		// imported round count derives from finding evidence and can lag
		// the in-memory count the return was numbered with), and it
		// scores a head the return does not name (a same-head "final
		// pass" never happens - reconcile records one only for a
		// different head). The blob's
		// own reachability is narrow (readVerdictCommentBody accepts
		// only the review bots' comments), and even a well-shaped record
		// takes no effect on its own authority: a later run honours it
		// only after re-earning the merge in-run (its own completed
		// review of the head the record names, plus driver-verified
		// green CI).
		let findingsReturn: FindingsReturnRecord | undefined;
		if (ledger.findingsReturn !== undefined) {
			const fr = ledger.findingsReturn;
			const fin =
				typeof fr === "object" && fr !== null ? (fr as FindingsReturnRecord).finalScore : undefined;
			const shaOk = (v: unknown): v is string =>
				typeof v === "string" && /^[0-9a-f]{7,64}$/i.test(v);
			if (
				typeof fr !== "object" ||
				fr === null ||
				!Number.isInteger(fr.round) ||
				fr.round < 0 ||
				!shaOk(fr.headSha) ||
				!Array.isArray(fr.findingIds) ||
				fr.findingIds.length > ledger.findings.length ||
				fr.findingIds.some((id) => typeof id !== "string" || !seenIds.has(id)) ||
				new Set(fr.findingIds).size !== fr.findingIds.length ||
				typeof fr.addressedTo !== "string" ||
				fr.addressedTo.length === 0 ||
				fr.addressedTo.length > 80 ||
				/[\u0000-\u001f\u007f]/.test(fr.addressedTo) ||
				(fr.addressedVia !== "session" && fr.addressedVia !== "pr-author") ||
				// The addressee is held to what the return path can create
				// (resolveReturnAddressee / sanitiseCommitAuthor in
				// findings-return.ts): a session identity is a sanitised
				// commit-author name - no "@", at most 60 code points; a
				// PR-author addressee is a GitHub login or the generic
				// fallback text. Anything else was not written by it.
				(fr.addressedVia === "session" &&
					([...fr.addressedTo].length > 60 || fr.addressedTo.includes("@"))) ||
				(fr.addressedVia === "pr-author" &&
					fr.addressedTo !== "the PR author" &&
					!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(fr.addressedTo)) ||
				(fr.bundlePosted !== undefined && typeof fr.bundlePosted !== "boolean") ||
				(fin !== undefined &&
					(typeof fin !== "object" ||
						fin === null ||
						typeof fin.score !== "number" ||
						!(fin.score >= 0 && fin.score <= 5) ||
						!Number.isInteger(fin.score * 2) ||
						!shaOk(fin.headSha) ||
						fin.headSha === fr.headSha ||
						!Number.isInteger(fin.round) ||
						fin.round < fr.round))
			)
				return undefined;
			const valid = fr as FindingsReturnRecord;
			findingsReturn = {
				round: valid.round,
				headSha: valid.headSha,
				findingIds: [...valid.findingIds],
				addressedTo: valid.addressedTo,
				addressedVia: valid.addressedVia,
				...(valid.bundlePosted !== undefined ? { bundlePosted: valid.bundlePosted } : {}),
				...(fin !== undefined
					? { finalScore: { score: fin.score, headSha: fin.headSha, round: fin.round } }
					: {}),
			};
		}
		const citedIds = new Set<number>();
		for (const f of ledger.findings as Finding[]) {
			// F-42: only a marker CLOSURE can legitimately cite a marker.
			// An open (or machine-closed) finding carrying marker-shaped
			// evidence is a decoy: its citation must not pin an id in the
			// applied set, where it would suppress a genuine future
			// marker as already-applied.
			if (
				f.disposition.status !== "waived" &&
				f.disposition.status !== "false-positive" &&
				f.disposition.status !== "disputed" &&
				f.disposition.status !== "decided"
			)
				continue;
			const cited = /^disposition marker in comment (\d+) by /.exec(f.disposition.evidence ?? "");
			if (cited) citedIds.add(Number(cited[1]));
		}
		return {
			repo: ledger.repo,
			pr: ledger.pr,
			rubricVersion: ledger.rubricVersion,
			nextId: maxId + 1,
			lastRound: maxRound,
			appliedDispositionCommentIds: Array.isArray(ledger.appliedDispositionCommentIds)
				? [
						...new Set(
							ledger.appliedDispositionCommentIds.filter(
								(id): id is number =>
									typeof id === "number" && Number.isInteger(id) && id > 0 && citedIds.has(id),
							),
						),
					]
				: [],
			...(findingsReturn !== undefined ? { findingsReturn } : {}),
			// F-7: canonicalise stored paths on import so variant
			// spellings in a blob cannot split alias matching later.
			findings: (ledger.findings as Finding[]).map((f) => {
				const location = f.location
					? { ...f.location, path: normaliseFindingPath(f.location.path) }
					: f.location;
				// F-4 applied-marker records survive import (deduped) even when
				// an intervening marker overwrote the evidence a record cites;
				// rederiveImportedDispositions verifies them against live
				// comments before applyDispositionMarkers can consume them.
				const appliedMarkers = f.appliedDispositionMarkers
					? [
							...new Map(
								f.appliedDispositionMarkers.map((r) => [`${r.commentId}:${r.status}`, r]),
							).values(),
						]
					: undefined;
				return {
					...f,
					...(location ? { location } : {}),
					priorPaths: undefined,
					...(appliedMarkers ? { appliedDispositionMarkers: appliedMarkers } : {}),
				};
			}),
		};
	} catch {
		return undefined;
	}
}
