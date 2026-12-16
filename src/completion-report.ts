// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import type { EvidenceAnchorState, EvidenceStatus, EvidenceVerdict } from "./gateway/evidence.ts";
import { assessTrainProof, type Closeout, type TrainCitation } from "./workflow/train-proof.ts";

/** What a completer reports about its most recent call: attempts, HTTP status, the server's retry hint and a redacted cause, never the reply text. */
export interface CompletionReport {
	attempts: number;
	httpStatus?: number;
	/** Milliseconds the provider asked us to wait (Retry-After), clamped by the retry kernel. */
	retryAfterMs?: number;
	/** Redacted, single-line cause of the last failure, at most 200 characters. */
	cause?: string;
	/** Evidence section (U6): the anchored-ledger position read at report time. Absent when none was fetched. */
	evidence?: EvidenceReport;
	/** Train section (UT-8): this project's closeout in the F5 train format. Absent when none was built. */
	train?: TrainReport;
	/** Live CI receipts read at report time, one per shipped PR. */
	ciReceipts?: CiReceipt[];
}

const REPORT_KEY = Symbol.for("ultrathink.completionReport");

/** F-23: success-side attempt channel. A completer that retried internally before succeeding reports its billed attempts here (per-call AsyncLocalStorage context installed by the pipeline); `successAttemptCount` reads it back, falling back to a report attached to a boxed-string result, else 1. */
import { AsyncLocalStorage } from "node:async_hooks";
const successAttemptsStore = new AsyncLocalStorage<{ attempts?: number; settled?: boolean }>();
/** F-24: a tracked completion carries the attempts its completer reported, snapshotted inside the ALS run (registered there, so it sees the store) onto the promise itself -- continuations the caller registers after `await` run outside the store and cannot read it back themselves. */
export interface AttemptTrackedPromise<T> extends Promise<T> {
	reportedAttempts?: number;
}
const ATTEMPT_STORE_KEY = Symbol.for("ultrathink.attemptStore");
export function runWithAttemptReporting<T>(fn: () => Promise<T>): AttemptTrackedPromise<T> {
	const store: { attempts?: number; settled?: boolean } = {};
	let tracked: AttemptTrackedPromise<T>;
	tracked = successAttemptsStore.run(store, () =>
		fn().then(
			(value) => {
				// F-28: freeze at settlement; late reports after settlement never mutate the tracked promise.
				store.settled = true;
				if (store.attempts !== undefined) tracked.reportedAttempts = store.attempts;
				return value;
			},
			(error: unknown) => {
				store.settled = true;
				// F-28: snapshot attempts on the tracked promise only. Attaching a bare
				// {attempts} report here would make classifyFill treat an unclassified
				// (e.g. transient) rejection as completer-classified and non-retryable.
				if (store.attempts !== undefined) tracked.reportedAttempts = store.attempts;
				throw error;
			},
		),
	) as AttemptTrackedPromise<T>;
	// F-24: keep a live reference to the store so reportedAttemptsOf can read
	// attempts reported after settlement (late handlers) even when the
	// settlement snapshot raced/missed the report.
	try {
		Object.defineProperty(tracked, ATTEMPT_STORE_KEY, { value: store, enumerable: false });
	} catch {
		// reason: a frozen promise cannot carry the store; the snapshot above still applies
	}
	return tracked;
}
/** Attempts snapshotted onto a tracked completion at settlement, if its completer reported any. */
export function reportedAttemptsOf(promise: unknown): number | undefined {
	if (typeof promise !== "object" || promise === null) return undefined;
	const value = (promise as { reportedAttempts?: unknown }).reportedAttempts;
	const snapshot =
		typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
	// F-29: settlement snapshot only (no live-store re-read, so late cumulative reports cannot permanently inflate a settled tracked promise); uncapped -- a single logical call reporting >48 billed attempts must attest the full count, never stamped as exactly at the ceiling.
	void ATTEMPT_STORE_KEY;
	return snapshot;
}
export function reportedSuccessAttempts(): number | undefined {
	return successAttemptsStore.getStore()?.attempts;
}
/** F-28: report billed attempted calls for a success-path completer that retried internally; inside `runWithAttemptReporting` this is what the settlement snapshot (`reportedAttemptsOf`) and the rejection-handler attach copy. Outside that ALS context (or for a non-positive/non-integer count) it is a no-op. */
/** F-26: per-call reported attempts are stored uncapped: the billed attempts already happened inside the completer, so capping the report at 48 would attest less spend than was incurred and hide the ceiling breach. Settlement (chargeCalls) likewise charges the full count; the 48 ceiling then blocks every new launch. */
export function reportSuccessAttempts(attempts: number): void {
	const store = successAttemptsStore.getStore();
	// F-31: each report charges the attempts that one internal try/report
	// billed (a completer calling reportSuccessAttempts(1) per attempt
	// attests 3 after three tries, never 1): reports SUM, uncapped, so
	// per-attempt deltas cannot understate measured spend past
	// chargeCalls/stamps/shape. Overstating (a cumulative-total reporter)
	// fails closed toward the ceiling, never hides a breach.
	// F-29: ignore post-settlement reports; store uncapped so a >48 single-call report attests the real breach (the 48 ceiling then blocks new launches at settlement, it never rewrites incurred spend).
	if (store !== undefined && !store.settled && Number.isInteger(attempts) && attempts >= 1)
		store.attempts = (store.attempts ?? 0) + attempts;
}

/**
 * Attaches a completion report to the error a completer throws, so the stage that catches it can say why the call failed.
 * Non-enumerable, so message snapshots and JSON stay clean; `Symbol.for` so two loaded copies of this module agree.
 */
export function attachReport(error: unknown, report: CompletionReport): void {
	if (typeof error !== "object" || error === null) return;
	try {
		Object.defineProperty(error, REPORT_KEY, {
			value: report,
			enumerable: false,
			configurable: true,
			writable: true,
		});
	} catch {
		// reason: a frozen or exotic error object cannot carry the report; the caller keeps its own bookkeeping
	}
}

/** How many `cause` links `readReport` follows: a wrapper (`PlanCompleterError`, `FailoverError`, `RetryExhaustedError`) may sit a few levels above the error the completer reported on. */
const REPORT_CAUSE_DEPTH = 4;

function ownReport(error: object): CompletionReport | undefined {
	const value = (error as Record<symbol, unknown>)[REPORT_KEY];
	if (typeof value !== "object" || value === null) return undefined;
	const report = value as Partial<CompletionReport>;
	return typeof report.attempts === "number" && Number.isFinite(report.attempts)
		? (report as CompletionReport)
		: undefined;
}

/**
 * The report attached by `attachReport` to the error or, failing that, to the nearest of its `cause` chain (at most four
 * levels), or `undefined` when there is none or it is not shaped like one. Never throws.
 */
export function readReport(error: unknown): CompletionReport | undefined {
	let current: unknown = error;
	for (let depth = 0; depth <= REPORT_CAUSE_DEPTH; depth++) {
		if (typeof current !== "object" || current === null) return undefined;
		try {
			const report = ownReport(current);
			if (report !== undefined) return report;
			current = Reflect.get(current, "cause");
		} catch {
			// reason: a hostile getter must not turn error reporting into a second failure
			return undefined;
		}
	}
	return undefined;
}

/** A human override with its reason, recorded when a FAILED anchor verification was shipped anyway (summary: never silent). */
interface HtilOverride {
	reason: string;
	at: string;
}

/** The evidence section of a completion report: the ledger position as read, honestly stated. */
export interface EvidenceReport {
	eventsCount: number;
	/** Present only when the fabric reported an hourly root. */
	hourlyRoot?: string;
	anchorState: EvidenceAnchorState;
	/** Present only when the fabric reported a verification. */
	verdict?: EvidenceVerdict;
	fetchFresh: { readAt: string; ageMs: number };
	/** The HTIL override recorded for a FAILED verification, when one was given. */
	htilOverride?: HtilOverride;
	/** True only for a FAILED verification with no recorded override. */
	blocked: boolean;
}

type CiCheckState = "passing" | "pending" | "failing" | "none";

/** One PR's CI state as read live at report time. The reader returns `undefined` when the PR cannot be read. */
export interface CiPrState {
	checks: CiCheckState;
	state?: string;
	headSha?: string;
	url?: string;
}

export type CiStatusReader = (number: number) => CiPrState | undefined;

/** One PR's CI receipt, stamped when read so a stale receipt is visible as such. */
export interface CiReceipt {
	number: number;
	state?: string;
	headSha?: string;
	url?: string;
	checks: CiCheckState;
	readAt: string;
}

export interface EvidenceSectionOptions {
	/** Epoch milliseconds for freshness; defaults to `Date.now`. */
	now?: number;
	/** The HTIL override recorded for a FAILED verification, if one was given. */
	htilOverride?: HtilOverride;
}

function hasValidOverride(override: HtilOverride | undefined): override is HtilOverride {
	return (
		typeof override?.reason === "string" &&
		override.reason.trim() !== "" &&
		typeof override.at === "string" &&
		override.at.trim() !== ""
	);
}

/**
 * The evidence section for a fetched {@link EvidenceStatus}: the ledger position honestly stated and its
 * freshness measured. `pending` and `not-yet` never block (anchoring is asynchronous, memo-only, never on the
 * critical path); a FAILED verification blocks unless a valid HTIL override is recorded, which is then carried
 * with its reason. The state is passed through untouched: it is never upgraded, downgraded or forgotten into a
 * plainer word.
 */
export function evidenceSection(
	status: EvidenceStatus,
	opts: EvidenceSectionOptions = {},
): EvidenceReport {
	const nowMs = Number.isFinite(opts.now) ? (opts.now as number) : Date.now();
	const readMs = Date.parse(status.readAt ?? "");
	const effectiveMs = Number.isNaN(readMs) ? nowMs : readMs;
	const hourlyRoot = typeof status.hourlyRoot === "string" ? status.hourlyRoot.trim() : "";
	const override = hasValidOverride(opts.htilOverride) ? opts.htilOverride : undefined;
	const verdict = status.verdict;
	return {
		eventsCount:
			Number.isFinite(status.events) && status.events > 0 ? Math.floor(status.events) : 0,
		...(hourlyRoot ? { hourlyRoot } : {}),
		anchorState: status.anchorState,
		...(verdict ? { verdict: { ok: verdict.ok, at: verdict.at } } : {}),
		fetchFresh: {
			readAt: new Date(effectiveMs).toISOString(),
			ageMs: Math.max(0, nowMs - effectiveMs),
		},
		...(override ? { htilOverride: { reason: override.reason, at: override.at } } : {}),
		blocked: verdict !== undefined && verdict.ok === false && override === undefined,
	};
}

/** Whether this evidence section holds a ship-blocking finding: a FAILED verification with no recorded override. */
export function evidenceBlocksShip(report: EvidenceReport | undefined): boolean {
	return report?.blocked === true;
}

/**
 * The train section of a completion report (UT-8): this project's closeout in
 * the Stack Release Train format and, when the train has cited it, its
 * position in the joint root. Beside the evidence section's per-graph anchor,
 * this is the F5 citation: the closeout hash, and for stack milestones the
 * joint root it joins.
 */
export interface TrainReport {
	project: string;
	milestone: string;
	treeHash: string;
	ciVerdictHash: string;
	closeoutHash: string;
	/**
	 * `dry-run`: the closeout was computed and recorded locally and nothing
	 * was submitted anywhere (the anchor's live leg is Substrate's SB-6, and
	 * its first submit is owner-authorised). `cited`: a joint citation was
	 * presented with the closeout.
	 */
	state: "dry-run" | "cited";
	/** Present only in the cited state. */
	jointRoot?: string;
	/** Leaf position of the closeout hash in the joint tree; present only in the cited state. */
	position?: number;
	/** Where a verifier starts from; present only in the cited state. */
	verificationEntryPoint?: string;
	/** Present only when the fabric reported a verification of the joint root. */
	jointVerdict?: EvidenceVerdict;
	/** verified / failed when cited; not-cited in the dry-run state. */
	inclusion: "verified" | "failed" | "not-cited";
	/** The HTIL override recorded for a FAILED train verification, when one was given. */
	htilOverride?: HtilOverride;
	/** True only for a FAILED train verification with no recorded override. A dry run never blocks. */
	blocked: boolean;
}

/**
 * The train section for one built closeout and, when the train has one, its
 * joint citation. The blocking discipline is the evidence section's: a FAILED
 * verification (the inclusion path does not reach the cited root, the
 * closeout hash does not recompute, or the joint verdict failed) blocks
 * unless a valid HTIL override is recorded, which is then carried with its
 * reason. Nothing is upgraded: a dry run reads as a dry run, and an
 * unverified citation never reads as verified.
 */
export function trainSection(
	closeout: Closeout,
	citation?: TrainCitation,
	opts: EvidenceSectionOptions = {},
): TrainReport {
	const base = {
		project: closeout.record.project,
		milestone: closeout.record.milestone,
		treeHash: closeout.record.treeHash,
		ciVerdictHash: closeout.record.ciVerdictHash,
		closeoutHash: closeout.closeoutHash,
	};
	if (citation === undefined) {
		return { ...base, state: "dry-run", inclusion: "not-cited", blocked: false };
	}
	const override = hasValidOverride(opts.htilOverride) ? opts.htilOverride : undefined;
	const assessment = assessTrainProof({ closeout, citation });
	const failed =
		!assessment.closeoutHashValid ||
		assessment.inclusion === "failed" ||
		assessment.jointVerdictFailed;
	return {
		...base,
		state: "cited",
		jointRoot: citation.jointRoot,
		position: citation.position,
		verificationEntryPoint: citation.verificationEntryPoint,
		...(citation.verdict
			? { jointVerdict: { ok: citation.verdict.ok, at: citation.verdict.at } }
			: {}),
		inclusion: assessment.inclusion,
		...(override ? { htilOverride: { reason: override.reason, at: override.at } } : {}),
		blocked: failed && override === undefined,
	};
}

/** Whether this train section holds a ship-blocking finding: a FAILED train verification with no recorded override. */
export function trainBlocksShip(report: TrainReport | undefined): boolean {
	return report?.blocked === true;
}

/** A new completion report with the train section added additively. */
export function withTrain(report: CompletionReport, train: TrainReport): CompletionReport {
	return { ...report, train };
}

/**
 * Live CI receipts for the given PRs, read at report time through `reader` so the report is a verification, not
 * a recollection. A PR the reader cannot read (undefined, or a thrown failure) gets a `checks: "none"` receipt ,
 * never a fabricated passing state. Reader results are stamped with the read time so staleness is visible.
 */
export function ciReceipts(
	prs: readonly number[],
	reader: CiStatusReader,
	opts: { now?: number } = {},
): CiReceipt[] {
	const readAt = new Date(
		Number.isFinite(opts.now) ? (opts.now as number) : Date.now(),
	).toISOString();
	const out: CiReceipt[] = [];
	for (const number of prs) {
		if (!Number.isInteger(number) || number <= 0) continue;
		let state: CiPrState | undefined;
		try {
			state = reader(number);
		} catch {
			// reason: an unreadable PR must not fail or fabricate the receipts for the rest
			state = undefined;
		}
		out.push({
			number,
			...(state?.state ? { state: state.state } : {}),
			...(state?.headSha ? { headSha: state.headSha } : {}),
			...(state?.url ? { url: state.url } : {}),
			checks: state?.checks ?? "none",
			readAt,
		});
	}
	return out;
}

/** A new completion report with the evidence section (and optionally fresh CI receipts) added additively. */
export function withEvidence(
	report: CompletionReport,
	evidence: EvidenceReport,
	receipts?: readonly CiReceipt[],
): CompletionReport {
	const next: CompletionReport = { ...report, evidence };
	if (receipts !== undefined) next.ciReceipts = [...receipts];
	return next;
}
