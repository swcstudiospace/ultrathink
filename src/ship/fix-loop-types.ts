// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** The shapes the fix loop, its rules and its drivers share. Types only, so imports stay one-way. */
import type { CollapseMode, CollapseRecord } from "./fix-collapse.ts";
import type { ReviewComment, ReviewResult, Run, ShipAttempt } from "./types.ts";

/** Who a fix commit is authored as. */
export interface MuseFixAuthor {
	name: string;
	email: string;
}

/** Which fixer transport applied (or attempted) the round's fixes. */
export type MuseFixer = "muse" | "omp" | "qwen";

export type MuseFixResult =
	| {
			ok: true;
			headSha: string;
			committed: boolean;
			fixer?: MuseFixer;
			/**
			 * Paths the fixer changed outside the round's findings that the
			 * verified-code freeze reverted before commit (fix-loop-overtake
			 * DESIGN §2.2); present only when non-empty.
			 */
			revertedPaths?: string[];
	  }
	| { ok: false; error: string };

/** Applies findings and commits; the loop's default is the headless `muse exec` fixer. */
export type MuseFix = (
	findings: ReviewComment[],
	headSha: string,
	round: number,
) => Promise<MuseFixResult>;

export interface MuseFixLoopInput {
	run?: Run;
	cwd: string;
	/** First review, already run by the review step: round 1, never re-run. */
	initial: ReviewResult;
	/** Head `initial` reviewed. */
	headSha: string;
	/** Commit identity; defaults to the CI bot. */
	author?: MuseFixAuthor;
	/** Bound on each child process (muse exec, git). */
	timeoutMs?: number;
	now?: () => number;
	/** Reviews one head (round 2+): the same reviewer the first round used. */
	review: (headSha: string) => Promise<ReviewResult>;
	/** Applies findings and commits; defaults to the headless `muse exec` fixer. */
	fix?: MuseFix;
	/** The merge gate's review side: true when the review passes. */
	passes: (result: ReviewResult) => boolean;
	/** One-line audit detail per round; defaults to the review's error. */
	detail?: (result: ReviewResult) => string | undefined;
	/**
	 * Asked before each fix: a reason why another automated round would not be a
	 * meaningful attempt stops the loop (the caller hands the PR to a surface).
	 * This is a convergence bound like the cycle checks, never a round cap.
	 */
	stop?: () => string | undefined;
	/** Drives the steps; defaults to the dependency-free loop. The CI driver passes the statechart. */
	drive?: FixLoopDriver;
	/** The progress collapse asked before each fix, after `stop`. Off unless given. */
	collapse?: { mode: CollapseMode; onCollapse?: (record: CollapseRecord) => void };
}

export interface MuseFixLoopOutcome {
	/** Every review round in order, starting with `initial`. */
	rounds: ReviewResult[];
	/** One audit attempt per round, aligned with `rounds`. */
	attempts: ShipAttempt[];
	/** Head the last round reviewed. */
	headSha: string;
	/** "passed": a round passed; "blocked": the review itself blocked; "needs-fixes": the loop converged without passing. */
	status: "passed" | "blocked" | "needs-fixes";
	/** Why a non-passing loop stopped. */
	reason?: string;
}

export interface FixRequest {
	findings: ReviewComment[];
	headSha: string;
	/** 1-based round, named in the fix commit. */
	round: number;
}

export type Settled = { done: MuseFixLoopOutcome };

export interface FixLoop {
	/** What follows the latest review. */
	next(): Settled | { fix: FixRequest };
	fix(request: FixRequest): Promise<MuseFixResult>;
	/** Whether the fixer's result is a new head worth reviewing. */
	accept(fixed: MuseFixResult): Settled | { review: string };
	/** Reviews a head and records the round. */
	review(headSha: string): Promise<void>;
}

export type FixLoopDriver = (loop: FixLoop) => Promise<MuseFixLoopOutcome>;
