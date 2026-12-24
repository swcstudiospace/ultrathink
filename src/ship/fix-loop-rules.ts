// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The rules of the review -> fix -> review cycle, apart from whatever drives it. A driver only moves
 * between four steps: judge the latest review, run the fixer, accept or refuse its result, review the
 * new head. `runLoop` here drives them with a plain loop and needs no dependency; the XState statechart
 * in muse-fix-machine.ts drives the same steps with actors.
 */
import { decideNextRound, describeCollapse, type RoundSignal } from "./fix-collapse.ts";
import type { MuseFixLoopInput, MuseFixLoopOutcome, MuseFixResult } from "./muse-fix-loop.ts";
import type { ReviewComment, ReviewResult, Run, ShipAttempt } from "./types.ts";

/** Deadline for the two cheap git reads that fingerprint a head. */
const FINGERPRINT_TIMEOUT_MS = 30_000;

export interface FixRequest {
	findings: ReviewComment[];
	headSha: string;
	/** 1-based round, named in the fix commit. */
	round: number;
}

type Settled = { done: MuseFixLoopOutcome };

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

export const runLoop: FixLoopDriver = async (loop) => {
	for (;;) {
		const step = loop.next();
		if ("done" in step) return step.done;
		const accepted = loop.accept(await loop.fix(step.fix));
		if ("done" in accepted) return accepted.done;
		await loop.review(accepted.review);
	}
};

/**
 * A reviewed head's content fingerprint: its tree (what the files hold, whatever commit carries them)
 * and its author, sanitised because it is untrusted text that reaches the verdict. Undefined when git
 * cannot answer, so the guard fails open to the commit-SHA check instead of stopping a healthy loop.
 */
function headFingerprint(
	run: Run,
	cwd: string,
	sha: string,
): { tree: string; author: string } | undefined {
	const shown = run(["git", "show", "-s", "--format=%T%n%an", sha], {
		cwd,
		timeoutMs: FINGERPRINT_TIMEOUT_MS,
	});
	if (shown.exitCode !== 0) return undefined;
	const [tree = "", name = ""] = shown.stdout.split("\n");
	if (!/^[0-9a-f]{40,64}$/.test(tree.trim())) return undefined;
	const author = name
		.replace(/[^\p{L}\p{N} ._@[\]-]/gu, "")
		.trim()
		.slice(0, 60);
	return { tree: tree.trim(), author: author || "unknown" };
}

/**
 * The first passing round settles the cycle. A fixer that fails, commits nothing, or returns to an
 * already-reviewed head settles it with needs-fixes (convergence: nothing left to iterate on). A head
 * is "already reviewed" by commit SHA or by tree: two actors alternating the same change produce a new
 * commit every round but repeat a tree, and that is cycling too, reported with both authors. Failed or
 * timed-out reviews carry no findings, so the fixer never runs on them. Every round records one
 * ShipAttempt for the audit trail.
 */
export function createFixLoop(
	input: MuseFixLoopInput,
	deps: {
		run: Run;
		now: () => number;
		fix: (findings: ReviewComment[], headSha: string, round: number) => Promise<MuseFixResult>;
	},
): FixLoop {
	const rounds: ReviewResult[] = [];
	const attempts: ShipAttempt[] = [];
	const signals: RoundSignal[] = [];
	let head = input.headSha;
	let current = input.initial;
	const record = (result: ReviewResult): void => {
		current = result;
		rounds.push(result);
		signals.push({ score: result.score, open: result.comments.length });
		const detail = input.detail === undefined ? result.error : input.detail(result);
		attempts.push({
			at: deps.now(),
			step: "review",
			headSha: head,
			outcome:
				result.status === "failed" || result.status === "timeout"
					? result.status
					: input.passes(result)
						? "passed"
						: "needs-fixes",
			score: result.score,
			...(detail === undefined ? {} : { detail }),
		});
	};
	record(input.initial);
	const seenHeads = new Set<string>([head]);
	const seenTrees = new Map<string, { head: string; author: string }>();
	// Reviewed heads in order, so a repeated tree can name every actor in the cycle, not just its endpoints.
	const lineage: { head: string; author: string }[] = [];
	const first = headFingerprint(deps.run, input.cwd, head);
	if (first) {
		seenTrees.set(first.tree, { head, author: first.author });
		lineage.push({ head, author: first.author });
	}

	const settle = (status: MuseFixLoopOutcome["status"], reason?: string): Settled => ({
		done: {
			rounds,
			attempts,
			headSha: head,
			status,
			...(reason === undefined ? {} : { reason }),
		},
	});

	/** The progress collapse: a reason to stop only when it is enforced and picks the hand-off. */
	const handOff = (): string | undefined => {
		const mode = input.collapse?.mode ?? "off";
		if (mode === "off") return undefined;
		const decision = decideNextRound({ history: signals, mode });
		input.collapse?.onCollapse?.(decision);
		return mode === "enforce" && decision.chosen === "hand_off"
			? `no meaningful progress: ${describeCollapse(decision)}`
			: undefined;
	};

	return {
		next() {
			if (current.status === "completed" && input.passes(current)) return settle("passed");
			if (current.status === "blocked") {
				return settle("blocked", current.error ?? "review blocked");
			}
			if (current.status !== "completed") {
				return settle("needs-fixes", current.error ?? `review ${current.status}`);
			}
			if (current.comments.length === 0) {
				return settle("needs-fixes", "review did not list a finding to fix");
			}
			const stopped = input.stop?.() ?? handOff();
			if (stopped !== undefined) return settle("needs-fixes", stopped);
			return { fix: { findings: current.comments, headSha: head, round: rounds.length } };
		},
		fix: (request) => deps.fix(request.findings, request.headSha, request.round),
		accept(fixed) {
			if (!fixed.ok) return settle("needs-fixes", fixed.error);
			if (!fixed.committed || fixed.headSha === head) {
				return settle("needs-fixes", `fixer committed no changes for round ${rounds.length}`);
			}
			if (seenHeads.has(fixed.headSha)) {
				return settle(
					"needs-fixes",
					`fixer returned to already-reviewed head ${fixed.headSha}: the loop is cycling without converging`,
				);
			}
			const fingerprint = headFingerprint(deps.run, input.cwd, fixed.headSha);
			const repeated = fingerprint ? seenTrees.get(fingerprint.tree) : undefined;
			if (fingerprint && repeated) {
				const from = lineage.findIndex((entry) => entry.head === repeated.head);
				const actors = [
					...new Set([
						...lineage.slice(Math.max(from, 0)).map((entry) => entry.author),
						fingerprint.author,
					]),
				];
				return settle(
					"needs-fixes",
					`head ${fixed.headSha.slice(0, 8)} has the same tree as already-reviewed head ${repeated.head.slice(0, 8)}: the loop is cycling without converging; actors in the cycle: ${actors.join(", ")}`,
				);
			}
			if (fingerprint) {
				seenTrees.set(fingerprint.tree, { head: fixed.headSha, author: fingerprint.author });
				lineage.push({ head: fixed.headSha, author: fingerprint.author });
			}
			seenHeads.add(fixed.headSha);
			head = fixed.headSha;
			return { review: head };
		},
		async review(headSha) {
			record(await input.review(headSha));
		},
	};
}
