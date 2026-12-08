// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Line-level review comments for findings (Greptile-Parity Phase 2,
 * SPE-46283). A located finding is posted once, at its location, as a PR
 * review comment carrying its ledger id; the ledger records the comment id
 * (`Finding.lineCommentId`) so later rounds and later runs never post it
 * again. Posting is best-effort by design: GitHub rejects a comment whose
 * line is not in the PR diff, and a finding whose line has moved on is a
 * rendering loss, never a gate event - the ledger in the verdict comment
 * stays the canonical record. The caller logs the failure count.
 */
import { isOpenForScoring, type Finding } from "./findings.ts";
import { defaultRun } from "./run.ts";
import type { Run } from "./types.ts";

/** The comment body posted at a finding's location: id first, then the full text (never truncated). */
export function findingCommentBody(finding: Finding): string {
	const where = finding.location?.path
		? ` · \`${finding.location.path}${finding.location.lineStart ? `:${finding.location.lineStart}` : ""}\``
		: "";
	return [
		`**[${finding.id}] ${finding.severity} · ${finding.kind}**${where}`,
		"",
		finding.body,
		"",
		`<sub>Finding ${finding.id} from the Muse Code Review ledger (provenance: ${finding.provenance}). The living verdict comment carries the full ledger.</sub>`,
	].join("\n");
}

export interface PostFindingCommentsResult {
	/** Findings newly posted by this call. */
	posted: number;
	/** Findings that should have posted but whose `gh api` call failed (e.g. line not in the diff). */
	failed: number;
}

/**
 * Posts every open, located, not-yet-posted finding as a line comment on
 * the PR head. Mutates the findings it posts (sets `lineCommentId`), so the
 * caller serialises the ledger after this call. Never throws: a `gh`
 * failure is counted, not raised.
 */
export function postFindingLineComments(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	/** Commit the comments anchor to (the PR head the findings were raised against). */
	headSha: string;
	findings: readonly Finding[];
	timeoutMs?: number;
}): PostFindingCommentsResult {
	const run = input.run ?? defaultRun;
	const opts = { cwd: input.cwd, timeoutMs: input.timeoutMs };
	let posted = 0;
	let failed = 0;
	for (const finding of input.findings) {
		if (!isOpenForScoring(finding)) continue;
		if (finding.lineCommentId) continue;
		const location = finding.location;
		if (!location?.path || !location.lineStart) continue;
		const payload = JSON.stringify({
			body: findingCommentBody(finding),
			commit_id: input.headSha,
			path: location.path,
			line: location.lineStart,
			side: location.side ?? "RIGHT",
		});
		const reply = run(
			[
				"gh",
				"api",
				`repos/${input.repo}/pulls/${input.prNumber}/comments`,
				"--method",
				"POST",
				"--input",
				"-",
				"--jq",
				".id",
			],
			{ ...opts, stdin: payload },
		);
		const id = Number(reply.stdout.trim());
		if (reply.exitCode !== 0 || !Number.isInteger(id) || id <= 0) {
			failed++;
			continue;
		}
		finding.lineCommentId = id;
		posted++;
	}
	return { posted, failed };
}
