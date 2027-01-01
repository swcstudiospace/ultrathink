// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Candidate B's absolute check (VEYRA W4 pilot, adopted as the estate review
 * policy of record 2027-01-01): when the fix loop reaches a quiet round - a
 * completed round raising no new blocker or major finding - discriminating
 * rounds stop and the remaining verification is ONE absolute check at the
 * final revision: the CI check-runs at the final head must show no FAILURE
 * outside the task's baseline-red set and the evidenced carry-overs, with
 * review checks excluded by name.
 *
 * The baseline-red procedure is the corrected section 5 (pilot DESIGN-3
 * section 3, replacing DESIGN-2 section 5 in full): the set is computed PER
 * TASK from the 6 surveyed same-repo merge commits nearest in time to the
 * task's merge moment (for a live PR, the evaluation time - the moment it
 * would merge); a check name qualifies when it concludes FAILURE in at
 * least max(1, round(2n/3)) of the samples, observed at each sample's
 * merge-commit check-runs. A frame of fewer than 3 merges leaves the set
 * empty by declaration. The procedure is outcome-independent: it reads only
 * the repo's merge history and the samples' check-runs, never the PR's own
 * findings.
 *
 * The evaluator fails closed by absence: any gh or parse failure returns
 * undefined ("unavailable"), and the caller falls back to the baseline loop
 * - no acceptance is ever taken from a check that did not run.
 *
 * One strengthening beyond the pilot text, taken on review (PR #757 F-3):
 * the samples' baseline-red qualification counts FAILURE conclusions
 * exactly as section 5 adjudicates, but at the JUDGED HEAD every terminal
 * non-success conclusion counts (timed_out, cancelled, action_required,
 * startup_failure - not only failure). The verdict replaces the driver's
 * plain CI rollup under a Candidate B acceptance, and that rollup treats
 * those conclusions as failing; the check that replaces it is at least as
 * strict as what it replaces. A timed-out leg is red CI, not a pass.
 *
 * The head observation must also be COMPLETE (PR #757 F-22/F-24): a
 * verdict is unavailable when the head has no judged check-runs at all,
 * or when any judged run is still in progress. The driver's own rollup
 * reads "failing" the moment one leg fails, even with others pending,
 * so a settle on the rollup alone could judge a half-run head - and a
 * head with no runs would pass vacuously. Review checks are not judged
 * runs here (excluded by name in any case); every other run must have
 * concluded before its head can be judged.
 */
import { defaultRun } from "./run.ts";
import type { Run } from "./types.ts";

/** One surveyed merge of the task's repo: a frame member for the baseline-red sample. */
export interface MergeSample {
	pr: number;
	/** ISO timestamp of the merge. */
	mergedAt: string;
	mergeCommitSha: string;
}

/** What one sampled merge's check-runs showed. */
export interface SampleObservation {
	pr: number;
	mergedAt: string;
	mergeCommitSha: string;
	/** Check names concluding FAILURE at the sample's merge commit. */
	failing: string[];
	/** Total check-runs seen at the sample's merge commit. */
	checkRuns: number;
}

/** The absolute check's verdict for one head, with the evidence it was computed from. */
export interface AbsoluteCheckVerdict {
	headSha: string;
	/** True when no check-run at the head concludes red (see HEAD_FAILING_CONCLUSIONS) outside the excluded sets. */
	passed: boolean;
	/** Red names at the head outside baseline-red, carry-overs and review checks. */
	failingChecks: string[];
	/** Every red name at the head, before exclusions. */
	headFailing: string[];
	/** Check-runs seen at the head. */
	headCheckRuns: number;
	/** The per-task baseline-red set (corrected section 5), sorted. */
	baselineRed: string[];
	/** The evidenced carry-over names in force for this repo and moment, sorted. */
	carryOvers: string[];
	/** The samples the baseline-red set was computed from, in selection order. */
	samples: SampleObservation[];
	/** The qualification threshold applied: max(1, round(2n/3)); null when the frame held fewer than 3 merges. */
	qualifyAt: number | null;
	/** ISO evaluation time - the live task's merge moment. */
	evaluatedAt: string;
}

/** How many contemporaneous merges the corrected section 5 samples. */
export const BASELINE_RED_SAMPLE_SIZE = 6;

/** Below this many frame members the baseline-red set is empty by declaration (section 5(3)). */
export const BASELINE_RED_MIN_FRAME = 3;

/**
 * Review checks are excluded from the absolute check by name (DESIGN-2
 * section 4): a name containing "Muse Review", or equal to "Review". The
 * review's own verdict is what the quiet round already judged; counting it
 * here would make the check judge itself.
 */
export function isReviewCheckName(name: string): boolean {
	return name.includes("Muse Review") || name === "Review";
}

/** Ultrathink carry-over legs (pass-1 evidenced: red on main throughout the era). */
export const ULTRATHINK_CARRY_OVER_CHECKS: readonly string[] = [
	"Check and test (Bun latest)",
	"Check and test (Bun 1.2.x)",
	"Build and test with Bazel",
];

/** Agent-substrate Typecheck legs inside the evidenced broken-tree window. */
export const SUBSTRATE_CARRY_OVER_CHECKS: readonly string[] = [
	"Typecheck",
	"Typecheck, lint, tests and repo locks",
];

/** The substrate broken-tree window's bounds (ISO, inclusive/exclusive as in DESIGN-3 section 3(6)). */
export const SUBSTRATE_BROKEN_WINDOW = {
	from: "2026-12-30T17:24:07Z",
	until: "2026-12-31T01:11:00Z",
} as const;

/**
 * The evidenced carry-overs in force for `repo` at `atIso`, exactly as the
 * pilot applied them: the ultrathink legs for a repo whose slug ends in
 * "ultrathink", and the substrate Typecheck legs for "agent-substrate" when
 * the task's merge moment falls inside the broken-tree window.
 */
export function carryOverChecks(repo: string, atIso: string): string[] {
	const out: string[] = [];
	if (repo.endsWith("ultrathink")) out.push(...ULTRATHINK_CARRY_OVER_CHECKS);
	if (repo.endsWith("agent-substrate")) {
		// Parsed instants, never string order (PR #757 F-5): toISOString()
		// carries milliseconds ('...01:11:00.000Z'), the window bounds do
		// not, and '.' sorts before 'Z' - a string compare would hand the
		// carry-overs to instants at and past the exclusive until.
		const at = Date.parse(atIso);
		if (
			Date.parse(SUBSTRATE_BROKEN_WINDOW.from) <= at &&
			at < Date.parse(SUBSTRATE_BROKEN_WINDOW.until)
		) {
			out.push(...SUBSTRATE_CARRY_OVER_CHECKS);
		}
	}
	return out;
}

/**
 * Selects the sample for one task (section 5(2)-(3)): the frame is the
 * repo's merged PRs excluding the task itself; the sample is the
 * `size` members nearest in time to `atIso`, ties breaking toward the
 * earlier merge, then toward the lower PR number.
 */
export function selectSamples(
	frame: readonly MergeSample[],
	selfPr: number,
	atIso: string,
	size: number = BASELINE_RED_SAMPLE_SIZE,
): MergeSample[] {
	const at = Date.parse(atIso);
	return frame
		.filter((member) => member.pr !== selfPr)
		.slice()
		.sort((a, b) => {
			const byDistance =
				Math.abs(Date.parse(a.mergedAt) - at) - Math.abs(Date.parse(b.mergedAt) - at);
			if (byDistance !== 0) return byDistance;
			const byTime = Date.parse(a.mergedAt) - Date.parse(b.mergedAt);
			if (byTime !== 0) return byTime;
			return a.pr - b.pr;
		})
		.slice(0, size);
}

/** The qualification threshold for n samples: max(1, round(2n/3)) (section 5(5)). */
export function qualifyAt(n: number): number {
	return Math.max(1, Math.round((2 * n) / 3));
}

/**
 * The baseline-red set from the samples' failing names (section 5(3),(5)):
 * empty by declaration when fewer than {@link BASELINE_RED_MIN_FRAME}
 * samples were taken; otherwise the names failing in at least
 * {@link qualifyAt} of them.
 */
export function computeBaselineRed(samplesFailing: readonly (readonly string[])[]): Set<string> {
	const n = samplesFailing.length;
	if (n < BASELINE_RED_MIN_FRAME) return new Set();
	const need = qualifyAt(n);
	const counts = new Map<string, number>();
	for (const failing of samplesFailing) {
		for (const name of new Set(failing)) counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const red = new Set<string>();
	for (const [name, count] of counts) if (count >= need) red.add(name);
	return red;
}

/**
 * Judges the absolute check at one head: the FAILURE names at the head that
 * survive every exclusion - the baseline-red set, the carry-overs, and the
 * review checks by name. An empty result is a pass.
 */
export function judgeAbsoluteCheck(
	headFailing: readonly string[],
	baselineRed: ReadonlySet<string>,
	carryOvers: readonly string[],
): string[] {
	const carry = new Set(carryOvers);
	return [...new Set(headFailing)].filter(
		(name) => !baselineRed.has(name) && !carry.has(name) && !isReviewCheckName(name),
	);
}

/** One gh read: parsed JSON, or undefined when the call or the parse failed. */
function ghJson(
	run: Run,
	cwd: string,
	path: string,
	timeoutMs: number,
): Record<string, unknown> | unknown[] | undefined {
	const result = run(["gh", "api", path], { cwd, timeoutMs });
	if (result.exitCode !== 0) return undefined;
	try {
		return JSON.parse(result.stdout) as Record<string, unknown> | unknown[];
	} catch {
		return undefined;
	}
}

/** Conclusions that qualify a sample name toward baseline-red: FAILURE only, as section 5 adjudicates. */
const SAMPLE_FAILING_CONCLUSIONS: ReadonlySet<string> = new Set(["failure"]);

/**
 * Conclusions that make a check-run red at the judged head: every terminal
 * non-success state. `skipped` and `neutral` are not red - the plain rollup
 * does not fail on them either.
 */
export const HEAD_FAILING_CONCLUSIONS: ReadonlySet<string> = new Set([
	"failure",
	"timed_out",
	"cancelled",
	"action_required",
	"startup_failure",
	// "stale" is terminal non-success (a superseded run): the plain
	// rollup does not fail on it, but as the sole CI judgement the check
	// fails closed on it rather than passing a head whose leg went
	// stale (PR #757 F-28).
	"stale",
]);

/** Pages of check-runs read per commit before the read fails closed (100 runs a page). */
const CHECK_RUNS_MAX_PAGES = 10;

/**
 * Every check-run at one commit, paginated to the API's total_count
 * (PR #757 F-4): a failure beyond the first page is still a failure.
 * More pages than the cap reads as unavailable - the caller falls back
 * rather than judging from a partial enumeration.
 */
function checkRunsAt(
	run: Run,
	cwd: string,
	repo: string,
	sha: string,
	timeoutMs: number,
): { name: string; conclusion: string | null; status: string | null }[] | undefined {
	const all: { name: string; conclusion: string | null; status: string | null }[] = [];
	for (let page = 1; page <= CHECK_RUNS_MAX_PAGES; page++) {
		const body = ghJson(
			run,
			cwd,
			`repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`,
			timeoutMs,
		);
		if (!body || Array.isArray(body)) return undefined;
		const runs = body.check_runs;
		const total = body.total_count;
		if (!Array.isArray(runs) || typeof total !== "number") return undefined;
		for (const entry of runs) {
			if (typeof entry !== "object" || entry === null) return undefined;
			const { name, conclusion, status } = entry as {
				name?: unknown;
				conclusion?: unknown;
				status?: unknown;
			};
			if (typeof name !== "string") return undefined;
			all.push({
				name,
				conclusion: typeof conclusion === "string" ? conclusion : null,
				status: typeof status === "string" ? status : null,
			});
		}
		if (all.length >= total) return all;
		// An empty page before the total is reached is a racing or
		// truncated read, not the end of the enumeration (PR #757
		// F-29): fail closed rather than judge a partial list.
		if (runs.length === 0) return undefined;
	}
	return undefined;
}

/** Check names concluding in `conclusions` at one commit, plus how many check-runs were seen. */
function failingAt(
	run: Run,
	cwd: string,
	repo: string,
	sha: string,
	timeoutMs: number,
	conclusions: ReadonlySet<string>,
): { failing: string[]; total: number } | undefined {
	const runs = checkRunsAt(run, cwd, repo, sha, timeoutMs);
	if (!runs) return undefined;
	return {
		failing: runs
			.filter((entry) => entry.conclusion !== null && conclusions.has(entry.conclusion))
			.map((entry) => entry.name),
		total: runs.length,
	};
}

/**
 * Evaluates the absolute check for a live PR: builds the frame from the
 * repo's closed PRs (the 100 most recently updated - ample for the 6
 * nearest merges on any estate repo), samples the merges nearest to the
 * evaluation time, computes the per-task baseline-red set under the
 * corrected section 5, and judges the head's check-runs against it.
 * Returns undefined when any read fails: unavailable, never a pass.
 */
export function evaluateAbsoluteCheck(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	/** The task's own PR number, excluded from its frame. */
	prNumber: number;
	headSha: string;
	/** Evaluation time (the live task's merge moment); defaults to now. */
	now?: () => number;
	timeoutMs?: number;
}): AbsoluteCheckVerdict | undefined {
	const run = input.run ?? defaultRun;
	const timeoutMs = input.timeoutMs ?? 120_000;
	const evaluatedAt = new Date(input.now?.() ?? Date.now()).toISOString();
	const pulls = ghJson(
		run,
		input.cwd,
		`repos/${input.repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
		timeoutMs,
	);
	if (!Array.isArray(pulls)) return undefined;
	const frame: MergeSample[] = [];
	for (const entry of pulls) {
		if (typeof entry !== "object" || entry === null) return undefined;
		const { number, merged_at, merge_commit_sha } = entry as {
			number?: unknown;
			merged_at?: unknown;
			merge_commit_sha?: unknown;
		};
		if (typeof number !== "number") return undefined;
		if (typeof merged_at !== "string" || typeof merge_commit_sha !== "string") continue;
		frame.push({ pr: number, mergedAt: merged_at, mergeCommitSha: merge_commit_sha });
	}
	const picked = selectSamples(frame, input.prNumber, evaluatedAt);
	const samples: SampleObservation[] = [];
	for (const sample of picked) {
		const observed = failingAt(
			run,
			input.cwd,
			input.repo,
			sample.mergeCommitSha,
			timeoutMs,
			SAMPLE_FAILING_CONCLUSIONS,
		);
		if (!observed) return undefined;
		samples.push({ ...sample, failing: observed.failing, checkRuns: observed.total });
	}
	const baselineRed = computeBaselineRed(samples.map((sample) => sample.failing));
	const carryOvers = carryOverChecks(input.repo, evaluatedAt);
	const headRuns = checkRunsAt(run, input.cwd, input.repo, input.headSha, timeoutMs);
	if (!headRuns) return undefined;
	// The judged runs are the head's check-runs minus the review checks
	// (excluded by name in any case - and the review's own run is still
	// in progress whenever the driver itself asks). The observation is
	// complete only when at least one judged run exists and every one
	// of them has concluded (the completeness rule in the module doc).
	const judged = headRuns.filter((entry) => !isReviewCheckName(entry.name));
	if (judged.length === 0) return undefined;
	if (judged.some((entry) => entry.status !== "completed")) return undefined;
	const headFailing = judged
		.filter((entry) => entry.conclusion !== null && HEAD_FAILING_CONCLUSIONS.has(entry.conclusion))
		.map((entry) => entry.name);
	const failingChecks = judgeAbsoluteCheck(headFailing, baselineRed, carryOvers);
	return {
		headSha: input.headSha,
		passed: failingChecks.length === 0,
		failingChecks,
		headFailing: [...new Set(headFailing)],
		headCheckRuns: headRuns.length,
		baselineRed: [...baselineRed].sort(),
		carryOvers: [...carryOvers].sort(),
		samples,
		qualifyAt: samples.length >= BASELINE_RED_MIN_FRAME ? qualifyAt(samples.length) : null,
		evaluatedAt,
	};
}
