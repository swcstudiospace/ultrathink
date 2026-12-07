// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The one living verdict comment on a PR (Greptile-style; owner request,
 * 2026-12-08). After every completed review the driver upserts a single
 * marker-tagged comment carrying the score, the rounds taken, the findings
 * addressed vs outstanding, and the outcome (merged / armed / stopped and
 * why). Later rounds update the same comment in place - never a new comment
 * per round, never comment spam. The gating artifact remains the
 * `Ultrathink Muse Review` check run; this comment is the human-readable
 * summary next to it.
 */
import { defaultRun } from "./run.ts";
import { GREPTILE_MAX_SCORE, type ReviewComment, type ReviewResult, type Run } from "./types.ts";

/** Stable marker keying the one verdict comment per PR. */
export const MUSE_VERDICT_MARKER = "<!-- muse-code-review-verdict -->";

export interface VerdictOutcome {
	status: "merged" | "armed" | "blocked" | "failed";
	reason?: string;
}

/** A finding's identity across rounds: where it is and what it says first. */
function findingKey(comment: ReviewComment): string {
	const body = comment.body.replace(/\s+/g, " ").trim().slice(0, 120);
	return `${comment.path ?? ""}:${comment.line ?? ""}:${body}`;
}

function outcomeLine(outcome: VerdictOutcome): string {
	switch (outcome.status) {
		case "merged":
			return "merged by GitHub auto-merge.";
		case "armed":
			return "passed - GitHub auto-merge is armed; the PR merges when its checks conclude.";
		case "blocked":
			return `not merged - ${outcome.reason ?? "the merge gate refused"}.`;
		case "failed":
			return `the review run failed - ${outcome.reason ?? "unknown error"}.`;
	}
}

/**
 * Builds the verdict comment body from the review rounds and the terminal
 * outcome. Findings raised in earlier rounds and absent from the final round
 * count as addressed; the final round's findings are the outstanding ones.
 * `confidence` renders only when a caller actually has one to report (the
 * muse lane's ReviewResult carries none today) - never a fabricated number.
 */
export function buildVerdictComment(input: {
	rounds: readonly ReviewResult[];
	outcome: VerdictOutcome;
	/** Why the fix loop stopped, when it stopped short of passing. */
	stopNote?: string;
	confidence?: number;
}): string {
	const rounds = input.rounds;
	const last = rounds.at(-1);
	const score = !last || last.score === null ? "no score" : `${last.score}/${GREPTILE_MAX_SCORE}`;
	const finalFindings = last?.comments ?? [];
	const finalKeys = new Set(finalFindings.map(findingKey));
	const addressed = new Set(
		rounds
			.slice(0, -1)
			.flatMap((round) => round.comments)
			.map(findingKey)
			.filter((key) => !finalKeys.has(key)),
	).size;
	const lines = [
		MUSE_VERDICT_MARKER,
		`## Muse Code Review: ${score}`,
		"",
		[
			`**Score:** ${score}`,
			...(input.confidence === undefined ? [] : [`**Confidence:** ${input.confidence.toFixed(2)}`]),
			`**Rounds:** ${rounds.length}`,
			`**Findings:** ${addressed} addressed, ${finalFindings.length} outstanding`,
		].join(" · "),
	];
	if (finalFindings.length > 0) {
		lines.push("", "Outstanding findings:");
		for (const finding of finalFindings.slice(0, 10)) {
			const where = finding.path
				? `\`${finding.path}${finding.line ? `:${finding.line}` : ""}\` - `
				: "";
			const firstLine = finding.body.replace(/\s+/g, " ").trim().slice(0, 140);
			lines.push(`- ${where}${firstLine}`);
		}
	}
	if (input.stopNote) lines.push("", `**Fix loop:** ${input.stopNote}`);
	lines.push(
		"",
		`**Outcome:** ${outcomeLine(input.outcome)}`,
		"",
		"<sub>One living comment, updated in place after every review by Muse Code Review. The gating artifact is the `Ultrathink Muse Review` check run.</sub>",
	);
	return lines.join("\n");
}

/** One line of a failure message, at most 200 chars. */
function short(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/**
 * Creates the verdict comment, or updates the existing marker comment in
 * place. Fails closed in the postMuseCheck sense: a non-zero `gh api` exit
 * returns ok:false with a one-line error; callers log it and continue (the
 * check run, not this comment, is the gating artifact).
 */
export function upsertVerdictComment(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	body: string;
	timeoutMs?: number;
}): { ok: true; action: "created" | "updated"; id: number } | { ok: false; error: string } {
	const run = input.run ?? defaultRun;
	const opts = { cwd: input.cwd, timeoutMs: input.timeoutMs };
	const found = run(
		[
			"gh",
			"api",
			`repos/${input.repo}/issues/${input.prNumber}/comments`,
			"--paginate",
			"--jq",
			`.[] | select(.body | contains("${MUSE_VERDICT_MARKER}")) | .id`,
		],
		opts,
	);
	if (found.exitCode !== 0) {
		return { ok: false, error: short(found.stderr || found.stdout) };
	}
	const existingId = Number(found.stdout.trim().split("\n")[0]);
	const payload = JSON.stringify({ body: input.body });
	if (Number.isInteger(existingId) && existingId > 0) {
		const updated = run(
			[
				"gh",
				"api",
				`repos/${input.repo}/issues/comments/${existingId}`,
				"--method",
				"PATCH",
				"--input",
				"-",
			],
			{ ...opts, stdin: payload },
		);
		if (updated.exitCode !== 0) {
			return { ok: false, error: short(updated.stderr || updated.stdout) };
		}
		return { ok: true, action: "updated", id: existingId };
	}
	const created = run(
		[
			"gh",
			"api",
			`repos/${input.repo}/issues/${input.prNumber}/comments`,
			"--method",
			"POST",
			"--input",
			"-",
			"--jq",
			".id",
		],
		{ ...opts, stdin: payload },
	);
	if (created.exitCode !== 0) {
		return { ok: false, error: short(created.stderr || created.stdout) };
	}
	const createdId = Number(created.stdout.trim());
	if (!Number.isInteger(createdId) || createdId <= 0) {
		return { ok: false, error: short(created.stdout || created.stderr) };
	}
	return { ok: true, action: "created", id: createdId };
}
