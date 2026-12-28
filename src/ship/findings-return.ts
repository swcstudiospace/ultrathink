// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The findings-return bundle (owner review-flow ruling, 2026-12-29): when
 * the fix loop reaches the round cap, the driver posts the outstanding
 * findings on the PR as one comment addressed to the session that
 * authored the PR, and records the return in the review ledger
 * (`FindingsReturnRecord` in findings.ts). The originating session fixes
 * the findings in its own pass; the next push is scored once more, the
 * score is recorded exactly as achieved, and the PR merges on green CI
 * regardless of that score. This module is the bundle's rendering, the
 * addressee resolution, and the comment's `gh` posting - the driver
 * (muse-ci.ts) owns the state transitions.
 */
import { redactSecrets } from "../redact.ts";
import type { Finding } from "./findings.ts";
import { defaultRun } from "./run.ts";
import type { Run } from "./types.ts";

/** Marker line opening the bundle comment, so the return is findable on the PR. */
const FINDINGS_RETURN_MARKER = "muse:findings-returned:v1";

/**
 * Sanitises a git author name for the bundle's addressee line: the same
 * character discipline the fix loop's head fingerprint applies (an author
 * name is untrusted text that reaches a public comment), plus two
 * tightenings for a text that is rendered, not fingerprinted: "@" is
 * stripped, so a name like "@everyone" cannot become a mention in the
 * bot's comment; and single-repeated-character strings are rejected,
 * which are fixture filler, never a name (compared by code point, so a
 * repeated astral character is caught too). Undefined when nothing
 * usable remains.
 */
export function sanitiseCommitAuthor(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const cleaned = raw.replace(/[^\p{L}\p{N} .[\]-]/gu, "").trim();
	// The bound is in code points, not UTF-16 units: a unit slice can
	// split a surrogate pair and leave a lone half in the rendered name.
	const chars = [...cleaned].slice(0, 60);
	if (chars.length === 0) return undefined;
	if (chars.every((ch) => ch === chars[0])) return undefined;
	return chars.join("");
}

/** GitHub login shape: alphanumerics and single hyphens, no leading or trailing hyphen, at most 39 chars. */
const LOGIN_SHAPE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/**
 * Who the bundle is addressed to. First the originating session, identified
 * by the commit author of the head the PR opened with (the fix loop's own
 * commits are bot-authored, so the opening head's author is the session's
 * commit identity) when that author is not one of the driver identities;
 * otherwise the PR author login, which the driver already reads with the
 * PR status. The bundle posts either way - an unidentified origin falls
 * back, never blocks.
 */
export function resolveReturnAddressee(input: {
	commitAuthor: string | undefined;
	prAuthor: string | undefined;
	botNames: readonly string[];
}): { addressedTo: string; addressedVia: "session" | "pr-author" } {
	const author = sanitiseCommitAuthor(input.commitAuthor);
	// A bot identity is recognised by the platform's "[bot]" suffix as
	// well as by the configured names appearing anywhere in the string,
	// so a decorated bot author ("name[bot] via CI") never poses as the
	// originating session.
	const isBot =
		author !== undefined &&
		(author.toLowerCase().endsWith("[bot]") ||
			input.botNames.some((bot) => author.toLowerCase().includes(bot.toLowerCase())));
	if (author !== undefined && !isBot) return { addressedTo: author, addressedVia: "session" };
	const login = input.prAuthor?.trim();
	if (login !== undefined && LOGIN_SHAPE.test(login))
		return { addressedTo: login, addressedVia: "pr-author" };
	return { addressedTo: "the PR author", addressedVia: "pr-author" };
}

/** One finding's bundle entry: identity, severity, location, title, and a bounded excerpt of the full text. */
function bundleFindingLine(finding: Finding): string {
	const location = finding.location
		? ` \`${finding.location.path}${finding.location.lineStart ? `:${finding.location.lineStart}` : ""}\``
		: "";
	const excerpt = redactSecrets(finding.body).replace(/\s+/g, " ").trim();
	const bounded = excerpt.length > 400 ? `${excerpt.slice(0, 400)}…` : excerpt;
	return `- **${finding.id}** - ${finding.severity} · ${finding.kind}${location}\n  ${bounded}`;
}

/**
 * Renders the bundle comment: the cap that stopped the loop, the ask (a
 * fix-up push), the contract for what happens on that push, and every
 * finding open for scoring at the return.
 */
export function buildFindingsReturnBundle(input: {
	repo: string;
	prNumber: number;
	addressedTo: string;
	addressedVia: "session" | "pr-author";
	roundsUsed: number;
	maxRounds: number;
	headSha: string;
	/** The driver-computed score at the return; null when the last round produced none. */
	score: number | null;
	/** The driver score's cap explanations at the return, when any applied. */
	caps?: readonly string[];
	findings: readonly Finding[];
}): string {
	// The PR-author form mentions the login; the generic fallback text is
	// not a login and is rendered without the "@", which would read as a
	// mention of nobody.
	const addressee =
		input.addressedVia === "session"
			? `the originating session (${input.addressedTo})`
			: LOGIN_SHAPE.test(input.addressedTo)
				? `the originating session - addressed to the PR author (@${input.addressedTo})`
				: `the originating session - addressed to ${input.addressedTo}`;
	const lines: string[] = [
		`<!-- ${FINDINGS_RETURN_MARKER} -->`,
		`## Findings returned for fix-up - for ${addressee}`,
		"",
		`The review fix loop reached its round cap (${input.roundsUsed}/${input.maxRounds} rounds used across all runs of this PR) and stopped, under the owner's review-flow ruling (2026-12-29). The outstanding findings below are returned to you for your own fix-up pass; no Session Lane handoff was opened for this PR.`,
		"",
		`**What happens next:** push your fixes to this branch. The next push gets one final scoring pass; the score it achieves is recorded on this PR and in the review ledger exactly as achieved, and the PR then merges on green CI regardless of that score. Green CI remains required.`,
		"",
		`Driver score at the return: ${input.score === null ? "no score" : `${input.score}/5`} against head \`${input.headSha.slice(0, 12)}\`.`,
	];
	if (input.caps && input.caps.length > 0)
		lines.push(`Score caps in force: ${input.caps.join("; ")}.`);
	lines.push("", `### Outstanding findings (${input.findings.length})`, "");
	if (input.findings.length === 0)
		lines.push(
			"None open for scoring - the return was driven by the score's caps, not by an open finding.",
		);
	else lines.push(...input.findings.map(bundleFindingLine));
	lines.push("", "Full finding text lives in the review ledger on the verdict comment.");
	return lines.join("\n");
}

/** One line of a failure message, at most 200 chars (mirrors the verdict comment's posting discipline). */
function short(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/**
 * Posts the bundle as a standalone PR comment via `gh api`. Fails closed
 * in the postMuseCheck sense: a non-zero exit returns ok:false with a
 * one-line error; the caller logs it and continues (the ledger record on
 * the verdict comment is the durable half of the return).
 */
export function postFindingsReturnComment(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	body: string;
	timeoutMs?: number;
}): { ok: true; id: number } | { ok: false; error: string } {
	// The repo and PR number are interpolated into the API path; both are
	// driver-supplied, and are still shape-checked before they reach it.
	if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repo))
		return { ok: false, error: `unusable repo shape: ${input.repo}` };
	if (!Number.isInteger(input.prNumber) || input.prNumber <= 0)
		return { ok: false, error: `unusable PR number: ${input.prNumber}` };
	const run = input.run ?? defaultRun;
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
		{
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
			stdin: JSON.stringify({ body: input.body }),
		},
	);
	if (created.exitCode !== 0) {
		return { ok: false, error: short(created.stderr || created.stdout) };
	}
	const id = Number(created.stdout.trim());
	if (!Number.isInteger(id) || id <= 0) {
		return { ok: false, error: short(created.stdout || created.stderr) };
	}
	return { ok: true, id };
}
