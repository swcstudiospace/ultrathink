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

/** Disposition lifecycle: open -> addressed / disputed / waived / false-positive. */
export type FindingDispositionStatus =
	| "open"
	| "addressed"
	| "disputed"
	| "waived"
	| "false-positive";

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
}

export interface FindingLocation {
	path: string;
	lineStart?: number;
	lineEnd?: number;
	side?: "LEFT" | "RIGHT";
}

/**
 * One changed hunk's line span in a per-head diff, covering both the old-side
 * and new-side ranges of the hunk (so a flagged old line deleted by the fix
 * still overlaps). High-stakes findings (blocker/major/security) clear only
 * when such a range overlaps the flagged line(s) - a same-file touch elsewhere
 * (e.g. a comment-only edit far from the flagged code) is not evidence.
 */
export interface TouchedRange {
	lineStart: number;
	lineEnd: number;
	/**
	 * Side of the inter-head patch that produced the range: "LEFT" = '-'
	 * lines (raised-head coordinates), "RIGHT" = '+' lines (current-head
	 * coordinates). Untagged ranges supplied directly by a caller are
	 * treated as raised-head coordinates. A RIGHT-side finding line lives
	 * in raised-head coordinates, so only LEFT/untagged ranges are
	 * comparable to it; RIGHT ('+') ranges are in shifted current-head
	 * coordinates and must never overlap a stale line numerically.
	 */
	side?: "LEFT" | "RIGHT";
	/**
	 * Insertion anchor emitted for a '+' block (see touchedRangesFromPatch):
	 * proves only proximity to the flagged line, not that the flagged code
	 * changed. Never sufficient evidence for high-stakes findings
	 * (blocker/major/security) in any round, nor for any finding in the
	 * synthetic verification refold; both require an actual '-' overlap.
	 * It never counts for any finding in any round (F-12/F-14):
	 * an insertion cannot prove the flagged code changed.
	 */
	anchor?: boolean;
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
	return false; // addressed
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
	return `${input.path ?? ""}|${input.kind}|${body}`;
}

/** The per-PR ledger of finding records. */
export interface FindingLedger {
	/** owner/repo */
	repo: string;
	pr: number;
	rubricVersion: string;
	/** Next id number to allocate; ids are never reused within the PR. */
	nextId: number;
	findings: Finding[];
}

export function createLedger(repo: string, pr: number): FindingLedger {
	return { repo, pr, rubricVersion: RUBRIC_VERSION, nextId: 1, findings: [] };
}

export interface ReconcileResult {
	/** Findings this round raised (new records plus re-raised open ones), in round order. */
	raised: Finding[];
	/** Findings this round resolved (open before, absent now), in ledger order. */
	addressed: Finding[];
}

/**
 * Folds one round's raw findings into the ledger. A raw finding matching an
 * open ledger finding (same match key) re-raises it: location and head move
 * to the new round's values, identity and disposition stay. An unmatched
 * raw finding becomes a new record with the next id. An open finding this
 * round does not raise counts as addressed when the fold carries evidence
 * that the finding no longer reproduces:
 * - the fold reviews a LATER round of this ledger (`roundRaised < round`)
 *   at a DIFFERENT head with touched-path evidence for the finding's
 *   file (a fold over the same head clears nothing), or
 * - the fold is at the SAME round but a DIFFERENT head, AND the caller
 *   supplies `touchedPaths` evidence that the diff since the finding was
 *   raised touched the finding's file. This is the cross-run case: a fresh
 *   driver run seeds its ledger from the prior verdict comment and folds
 *   its first round at round 1, where the same-round rule alone could
 *   never address anything - stale already-fixed findings would latch the
 *   driver score down forever (the 0/5 latch, SPE-47514).
 * Anti-gaming: a head change ALONE is never evidence - a
 * trivial/cosmetic commit that moves `headSha` without touching the
 * finding's file, followed by a reviewer who stochastically misses the
 * unchanged code, must not clear it at any severity. A located finding
 * clears only on a moved head whose per-head diff touched its file
 * plus non-reproduction, and any fold over the same head clears
 * nothing. Every located finding at every severity also requires a
 * later round: a same-round cross-run fold never clears
 * on touched-path evidence alone, because a cosmetic touch plus a
 * stochastic reviewer miss is not a semantic fix (a misclassified
 * security defect must not launder to 5/5 either). Callers supplying
 * touched-path evidence fail
 * closed for located findings when it does not show their file touched;
 * callers supplying NO evidence (neither field) fail closed unless they
 * explicitly opt into the legacy later-round rule
 * (`allowLegacyLaterRoundWithoutEvidence`).
 * Unlocated findings never auto-address by disappearance when any
 * evidence channel is supplied, at every severity (later round + moved
 * head alone is never evidence); the legacy disappearance rule applies
 * only on explicit opt-in with no evidence supplied.
 * Disputed
 * findings are exempt from the auto-transition either way: a dispute is a
 * human stance, and disappearance alone does not settle it.
 */
/**
 * Ranges-aware eligibility shared by reconcileRound's later-round rule and
 * the driver's verification-fold candidate filter (F-8): the flagged lines
 * must overlap a LEFT/untagged range from the finding's own head entry.
 * A missing per-head ranges entry fails closed - it must never downgrade
 * to touched-path evidence alone (the driver sets a present-but-empty
 * entry on patch-fetch failure, so absence means ranges were skipped or
 * unavailable for that head, bypassing the hunk-overlap gate).
 * Ledger paths are matched trimmed as well as exactly, so surrounding
 * whitespace in a seeded ledger path cannot silently miss exact
 * JSON-parsed filenames.
 *
 * LEFT-side findings: a finding anchored to the base (LEFT) side carries
 * its line in base coordinates, which are not comparable to the
 * raised-head coordinates of inter-head '-' ranges without mapping the
 * line through the PR diff, and no such mapping is supplied here. A
 * LEFT finding WITH a line therefore fails closed unconditionally and
 * never auto-addresses short of a manual waived/false-positive
 * disposition - this permanent latch is deliberate fail-closed
 * behaviour, not an oversight, and is pinned by tests. (A path-only
 * LEFT finding has no base line to map and follows the path-only rule.)
 * Insertion anchors never suffice here (see findingEvidenceEligible's
 * comparable filter), matching the high-stakes '-' requirement in
 * reconcileRound.
 *
 * Severity: the synthetic refold carries NO new review, so content-blind
 * '-' overlap alone (a cosmetic edit can yield one) must never clear a
 * blocker/major/security finding - those require a real later round that
 * re-reviews the moved head. Only minor/nit non-security located
 * findings qualify here, on moved head + own-head touched path +
 * overlapping '-' hunk. Unlocated findings have no file evidence to fold
 * on and fail closed at every severity; only an explicit human
 * disposition (or the legacy no-evidence opt-in in reconcileRound)
 * resolves them.
 */
export function findingEvidenceEligible(
	finding: Finding,
	touchedPathsByHead: Readonly<Record<string, readonly string[]>>,
	touchedRangesByHead: Readonly<Record<string, Readonly<Record<string, readonly TouchedRange[]>>>>,
	currentHeadSha?: string,
	round?: number,
): boolean {
	// F-13: mirror reconcileRound's predicate for the refold round: only an
	// OPEN finding, strictly earlier than the fold round, on a moved head.
	// SPE-47514 arbitration: the laterRound guard binds every severity,
	// including blockers; there is NO blanket high-stakes ban - located
	// findings clear on exactly the main fold's evidence (moved head +
	// own-head touched path + overlapping '-' hunk, no anchors), which is
	// what distinguishes a patched defect from a merely-missed one.
	if (finding.disposition.status !== "open") return false;
	if (round !== undefined && round <= finding.roundRaised) return false;
	// F-16: no blanket high-stakes ban. The refold re-folds the round-1
	// raws of a fresh run (a real review of the moved head that did not
	// reproduce the finding); with moved head + own-head touched path +
	// overlapping '-' hunk (anchors excluded below) a seeded fixed
	// blocker/major/security clears instead of latching forever.
	if (!finding.headSha) return false;
	const rawPath = finding.location?.path;
	const path = typeof rawPath === "string" ? rawPath.trim() : "";
	if (path.length === 0) {
		// F-21: unlocated findings have no file evidence to fold on, so a
		// moved head alone (laterRound && headMoved) is never evidence -
		// an unrelated commit plus a reviewer miss must not launder them.
		// Fail closed at every severity; only an explicit human
		// waived/false-positive disposition (or the legacy no-evidence
		// opt-in in reconcileRound) resolves them.
		return false;
	}
	if (typeof rawPath !== "string") return false;
	// F-8: the candidate predicate must match reconcileRound's eligible
	// predicate: the finding's own head must appear in the per-head touched
	// paths (exact or trimmed) and, when a current head is supplied, it must
	// differ from the raised head. Ranges presence alone is not enough.
	if (currentHeadSha !== undefined && finding.headSha === currentHeadSha) return false;
	const own = (o: unknown, k: string): boolean =>
		typeof o === "object" && o !== null && Object.prototype.hasOwnProperty.call(o, k);
	// F-18: own-property + Array guard - a plain-object record keyed by an
	// attacker-controlled headSha ("toString", "__proto__", ...) must never
	// surface an inherited Object.prototype member here.
	const touchedForHead = own(touchedPathsByHead, finding.headSha)
		? touchedPathsByHead[finding.headSha]
		: undefined;
	if (
		!Array.isArray(touchedForHead) ||
		!(touchedForHead.includes(rawPath) || touchedForHead.includes(path))
	)
		return false;
	const rangesForHead = own(touchedRangesByHead, finding.headSha)
		? touchedRangesByHead[finding.headSha]
		: undefined;
	if (typeof rangesForHead === "object" && rangesForHead !== null) {
		const ownRanges = own(rangesForHead, rawPath)
			? rangesForHead[rawPath]
			: own(rangesForHead, path)
				? rangesForHead[path]
				: undefined;
		const ranges = Array.isArray(ownRanges) ? ownRanges : [];
		// F-12: insertion anchors never suffice for the verification fold.
		const comparable = ranges.filter(
			(r) =>
				Number.isFinite(r.lineStart) &&
				Number.isFinite(r.lineEnd) &&
				r.lineStart >= 1 &&
				r.lineEnd >= r.lineStart &&
				(r.side === undefined || r.side === "LEFT") &&
				!r.anchor,
		);
		const fStart = finding.location?.lineStart ?? finding.location?.lineEnd;
		const fEnd = finding.location?.lineEnd ?? finding.location?.lineStart;
		// F-9: a path-only finding has no flagged line to overlap, so any
		// comparable hunk anywhere in its file is unrelated-edit evidence;
		// the refold filter fails closed for path-only findings entirely
		// (a real later round still governs minor/nit path-only clears).
		if (fStart === undefined || fEnd === undefined) return false;
		if (finding.location?.side === "LEFT") return false;
		return comparable.some((r) => r.lineStart <= fEnd && fStart <= r.lineEnd);
	}
	// F-8: no ranges entry for this head - fail closed, never fall back
	// to touched-path evidence alone (see doc above).
	return false;
}

export function reconcileRound(
	ledger: FindingLedger,
	raws: readonly RawFinding[],
	input: {
		round: number;
		headSha: string;
		/**
		 * Paths changed between a finding's raised head and `headSha`.
		 * Required evidence for the same-round head-change address;
		 * absent/empty fails closed. Prefer `touchedPathsByHead` (keyed by
		 * the finding's raised headSha) so one head's diff cannot clear a
		 * finding raised on another head; `touchedPaths` (union) is the
		 * legacy fallback when no per-head map is supplied.
		 */
		touchedPaths?: readonly string[];
		touchedPathsByHead?: Readonly<Record<string, readonly string[]>>;
		/**
		 * Changed-hunk line ranges per path (union fallback, cf. touchedPaths).
		 * Required evidence for high-stakes located findings when a ranges
		 * channel is supplied: the range must overlap the flagged line(s);
		 * a supplied channel with no overlap fails closed. When NO ranges
		 * channel is supplied at all, touched-path evidence suffices.
		 */
		touchedRanges?: Readonly<Record<string, readonly TouchedRange[]>>;
		/** Per-head form of `touchedRanges`, keyed by the finding's raised headSha. */
		touchedRangesByHead?: Readonly<
			Record<string, Readonly<Record<string, readonly TouchedRange[]>>>
		>;
		/**
		 * Explicit opt-in ONLY for the legacy no-evidence rule (later round +
		 * moved head clears a located finding). Default (absent) is fail-closed:
		 * no touched-file evidence clears nothing located. The shipped driver
		 * never sets this.
		 */
		allowLegacyLaterRoundWithoutEvidence?: boolean;
		/** F-12: when true (verification refold), '+' insertion anchors do not count as overlap. */
		excludeInsertionAnchors?: boolean;
	},
): ReconcileResult {
	// F-8: empty/blank entries are not evidence for any file; filtering
	// them out stops an unlocated finding (no path) matching "".
	const nonEmpty = (paths: readonly string[]): string[] =>
		paths.filter((p) => typeof p === "string" && p.trim().length > 0);
	const touchedPaths = new Set(nonEmpty(input.touchedPaths ?? []));
	const touchedPathsByHead = new Map<string, Set<string>>();
	if (input.touchedPathsByHead) {
		for (const [h, paths] of Object.entries(input.touchedPathsByHead))
			touchedPathsByHead.set(h, new Set(nonEmpty(paths)));
	}
	const openByKey = new Map<string, Finding>();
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
		}
	}
	const raised: Finding[] = [];
	const seen = new Set<string>();
	for (const raw of raws) {
		const key = findingMatchKey(raw);
		const existing = openByKey.get(key);
		if (existing) {
			if (seen.has(existing.id)) continue; // the round raised it twice; one record stands
			existing.headSha = input.headSha;
			if (raw.path) {
				existing.location = {
					path: raw.path,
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
							path: raw.path,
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
	// Evidence-channel presence: the driver always supplies per-head touched
	// paths (possibly empty/failed-closed). F-9: when NO evidence is supplied
	// the default is fail-closed (nothing located clears); the legacy
	// later-round rule applies only behind explicit opt-in.
	const evidenceSupplied =
		input.touchedPaths !== undefined ||
		input.touchedPathsByHead !== undefined ||
		input.touchedRanges !== undefined ||
		input.touchedRangesByHead !== undefined;
	const rangesOverlapFinding = (finding: Finding, path: string): boolean => {
		// F-9: union ranges must never supply per-head evidence when a
		// per-head touched-path channel was supplied - another head's union
		// hunk overlapping the flagged line would bypass per-head isolation.
		// F-12: union ranges are used ONLY by a ranges-only caller (no path
		// channel at all). Any supplied path channel (per-head or union)
		// bypasses the union ranges, so another head's ranges can never
		// supply evidence alongside per-head touched paths.
		const ownArr = (
			rec: Readonly<Record<string, readonly TouchedRange[]>> | undefined,
			k: string,
		): readonly TouchedRange[] | undefined => {
			if (rec === undefined || !Object.prototype.hasOwnProperty.call(rec, k)) return undefined;
			const v = rec[k];
			return Array.isArray(v) ? v : undefined;
		};
		const perHeadRangesByHead =
			input.touchedRangesByHead !== undefined &&
			Object.prototype.hasOwnProperty.call(input.touchedRangesByHead, finding.headSha)
				? input.touchedRangesByHead[finding.headSha]
				: undefined;
		// F-18: union ranges are the fallback whenever no per-head ranges
		// channel is supplied and no per-head PATH channel demands
		// isolation. A union touchedPaths caller supplies union ranges
		// too; suppressing them whenever any path channel exists made
		// the documented fallback unusable.
		const perHead =
			input.touchedRangesByHead !== undefined
				? (ownArr(perHeadRangesByHead, path) ?? ownArr(perHeadRangesByHead, path.trim()))
				: input.touchedPathsByHead !== undefined
					? undefined
					: (ownArr(input.touchedRanges, path) ?? ownArr(input.touchedRanges, path.trim()));
		const valid = (perHead ?? []).filter(
			(r) =>
				Number.isFinite(r.lineStart) &&
				Number.isFinite(r.lineEnd) &&
				r.lineStart >= 1 &&
				r.lineEnd >= r.lineStart,
		);
		if (valid.length === 0) return false;
		// F-8: a RIGHT (raised-head) finding line is comparable only to
		// patch '-' ranges (LEFT, raised-head coordinates) or untagged
		// caller ranges (raised-head coordinates by contract). Patch '+'
		// ranges (RIGHT) are in current-head coordinates: padding above
		// the flagged code shifts them, so a numeric overlap with the
		// stale line proves nothing. A LEFT (base-side) finding line is
		// in neither inter-head coordinate system (its line is in base
		// coordinates, unmapped through the PR diff): a LEFT finding
		// with a line never auto-addresses here - manual
		// waived/false-positive disposition only. See the LEFT note on
		// findingEvidenceEligible; the latch is deliberate and tested.
		// (Checked below, after the path-only branch, so a path-only
		// LEFT finding - no base line to map - follows the path-only
		// rule exactly as in findingEvidenceEligible.)
		// F-9: an insertion anchor proves only proximity, not that the
		// flagged code changed - a cosmetic pad / ineffective-guard code
		// insertion immediately before the flagged line must not clear a
		// high-stakes finding (blocker/major/security) in a real later
		// round either. High-stakes clearance requires overlap with an
		// actual '-' range (or an untagged caller range), exactly as the
		// synthetic refold already requires via excludeInsertionAnchors.
		// Anchors may still count for minor/nit non-security findings in
		// a real later round.
		// Anchors count only for minor/nit non-security findings in a real
		// later round (not the refold, via excludeInsertionAnchors), so a
		// pure-insertion fix can clear those instead of latching forever.
		// F-17: insertion anchors count in a real round (review of the
		// moved head no longer reproduces the finding); only the
		// synthetic refold (excludeInsertionAnchors) excludes them, so
		// a pure-insertion guard fix can clear after a real review.
		const comparable = valid.filter(
			(r) =>
				(r.side === undefined || r.side === "LEFT") &&
				(input.excludeInsertionAnchors === true ? !r.anchor : true),
		);
		if (comparable.length === 0) return false;
		const fStart = finding.location?.lineStart ?? finding.location?.lineEnd;
		const fEnd = finding.location?.lineEnd ?? finding.location?.lineStart;
		// F-9: a path-only finding has no flagged line, so any comparable
		// hunk in its file (an unrelated edit plus one reviewer miss) is
		// not evidence the flagged code changed: never overlaps, at any
		// severity (reconcileRound likewise never auto-addresses it).
		if (fStart === undefined || fEnd === undefined) return false;
		if (finding.location?.side === "LEFT") return false;
		return comparable.some((r) => r.lineStart <= fEnd && fStart <= r.lineEnd);
	};
	for (const finding of ledger.findings) {
		const laterRound = finding.roundRaised < input.round;
		// F-8: a missing/blank path is unlocated, never a path of "".
		const locatedPath = finding.location?.path;
		const located = typeof locatedPath === "string" && locatedPath.trim().length > 0;
		// F-8: Set.has returns false (not nullish) on a miss, so the
		// trimmed fallback must be a disjunction, never `??`.
		const perHeadTouched = touchedPathsByHead.get(finding.headSha);
		const touchedForFinding =
			located && typeof locatedPath === "string"
				? input.touchedPathsByHead !== undefined
					? perHeadTouched !== undefined &&
						(perHeadTouched.has(locatedPath) || perHeadTouched.has(locatedPath.trim()))
					: touchedPaths.has(locatedPath) || touchedPaths.has(locatedPath.trim())
				: false;
		const headMoved =
			Boolean(finding.headSha) && Boolean(input.headSha) && finding.headSha !== input.headSha;
		// Severity gate (F-9): every located finding clears only in a
		// later round - a same-round fold never clears on touched-path
		// evidence alone at any severity, so a cosmetic touch plus a
		// reviewer miss cannot launder a defect (even one misclassified
		// minor/correctness) to 5/5 in the round it was raised. Unlocated
		// blocker/major/security findings never auto-address; unlocated
		// minor/nit non-security findings require a later round on a
		// moved head. Any fold over the same head clears nothing.
		const highStakes =
			finding.severity === "blocker" || finding.severity === "major" || finding.kind === "security";
		// F-8/F-9: EVERY located finding requires a later round (same-round
		// never clears on touch alone, any severity). F-10: when a ranges
		// channel is supplied, high-stakes also require a touched hunk
		// overlapping the flagged lines, not just the same path; with
		// no ranges channel at all, touched-path evidence suffices.
		// F-9: no evidence supplied fails closed unless legacy opted in.
		// F-8/F-9 (round 2): ranges evidence NEVER substitutes for a missing
		// per-head touched-path entry. It may satisfy the path part only when
		// NO path channel was supplied at all (ranges-only caller; overlap is
		// then already per-head-keyed). High-stakes with both channels therefore
		// require BOTH the finding's own head's touched path AND an overlapping
		// hunk from that same head's ranges; union ranges cannot clear via a
		// per-head path channel that lacks the finding's head.
		// F-12: ranges presence counts as an evidence channel, and ranges
		// overlap NEVER substitutes for touched-path evidence. A ranges-only
		// caller (union ranges, no per-head path entry) clears nothing.
		const pathChannelSupplied =
			input.touchedPaths !== undefined || input.touchedPathsByHead !== undefined;
		const rangesChannelSupplied =
			input.touchedRanges !== undefined || input.touchedRangesByHead !== undefined;
		const rangesOverlap = located && rangesOverlapFinding(finding, locatedPath);
		// F-17/F-12: touched-path evidence is mandatory from the path
		// channel itself; ranges overlap NEVER substitutes for a missing
		// per-head path entry (ranges-only callers clear nothing).
		// F-18: a ranges-only caller (no path channel at all) proves the
		// touched path through the overlapping ranges record itself.
		const touchedPathOk =
			touchedForFinding ||
			(!pathChannelSupplied && rangesChannelSupplied && rangesOverlap);
		// F-8: ranges are mandatory whenever a ranges channel is supplied.
		// With a per-head map, a missing entry for this head (ranges fetch
		// skipped/unavailable, or recorded only paths) fails closed exactly
		// like a present-but-empty entry: path evidence alone must never
		// bypass the hunk-overlap gate. This matches findingEvidenceEligible.
		// F-17: rangesOverlap is mandatory only when a ranges channel was
		// supplied; with NO ranges channel at all, touched-path evidence
		// suffices (rangesChannelSupplied gates it, not evidenceSupplied).
		// F-10: a LEFT-side finding with a line never auto-addresses in any
		// channel (ranges, touched-path-only, or legacy opt-in): its line
		// is in base coordinates, incomparable to raised-head evidence.
		// F-9: a path-only finding likewise never auto-addresses: with no
		// flagged line there is no hunk whose overlap could evidence a fix.
		const hasLine =
			finding.location?.lineStart !== undefined || finding.location?.lineEnd !== undefined;
		const leftLined = located && finding.location?.side === "LEFT" && hasLine;
		const pathOnlyLocated = located && !hasLine;
		const eligible =
			located &&
			!leftLined &&
			!pathOnlyLocated
				? evidenceSupplied
				? headMoved &&
				  touchedPathOk &&
				  // F-16: cross-run folds (seeded ledger, fresh run's
				  // round numbering) clear on strong ranges-overlap
				  // evidence even when the numeric round is not later;
				  // touch-only evidence still requires a later round.
				  (laterRound || (rangesChannelSupplied && rangesOverlap)) &&
				  (!rangesChannelSupplied || rangesOverlap)
					: input.allowLegacyLaterRoundWithoutEvidence === true && laterRound && headMoved
				: !located &&
				  !highStakes &&
				  laterRound &&
				  headMoved &&
				  // F-21: with any evidence channel supplied, an unlocated
				  // finding clears on NOTHING - there is no file evidence
				  // to consult, so head movement alone never addresses it.
				  // Legacy disappearance rule only on explicit opt-in with
				  // no evidence supplied at all.
				  !evidenceSupplied &&
				  input.allowLegacyLaterRoundWithoutEvidence === true;
		if (finding.disposition.status === "open" && eligible && !seen.has(finding.id)) {
			finding.disposition = { status: "addressed", round: input.round };
			finding.roundResolved = input.round;
			addressed.push(finding);
		}
	}
	return { raised, addressed };
}

/** HTML-comment marker carrying the serialised ledger inside the verdict comment. */
export const FINDINGS_LEDGER_MARKER = "muse-findings-ledger";

/**
 * Serialises the ledger for embedding: base64 JSON, so finding text can
 * never break out of the HTML comment (a body containing "-->" would
 * otherwise end the comment early and corrupt the record).
 */
export function serialiseLedger(ledger: FindingLedger): string {
	return Buffer.from(JSON.stringify(ledger), "utf8").toString("base64");
}

/** The HTML comment block carrying the ledger; appended to the verdict comment body. */
export function ledgerCommentBlock(ledger: FindingLedger): string {
	return `<!-- ${FINDINGS_LEDGER_MARKER}:${ledger.rubricVersion} ${serialiseLedger(ledger)} -->`;
}

const LEDGER_BLOCK_PATTERN = new RegExp(
	`<!--\\s*${FINDINGS_LEDGER_MARKER}:(\\S+)\\s+(\\S+)\\s*-->`,
);

/**
 * Reads a ledger back out of a verdict comment body. Returns undefined for
 * anything unusable (no block, bad base64/JSON, wrong shape) - callers
 * start a fresh ledger rather than trusting a corrupt record.
 */
export function parseLedgerFromComment(body: string): FindingLedger | undefined {
	const match = LEDGER_BLOCK_PATTERN.exec(body);
	if (!match) return undefined;
	try {
		const parsed: unknown = JSON.parse(Buffer.from(match[2] as string, "base64").toString("utf8"));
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
		return {
			repo: ledger.repo,
			pr: ledger.pr,
			rubricVersion:
				typeof ledger.rubricVersion === "string" ? ledger.rubricVersion : RUBRIC_VERSION,
			nextId: ledger.nextId,
			findings: ledger.findings as Finding[],
		};
	} catch {
		return undefined;
	}
}
