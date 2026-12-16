// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Posts the Muse review verdict as a GitHub check run, so the PR shows the
 * review next to CI. The check is named `MUSE_CHECK_NAME`; its conclusion is
 * "success" only for a score of 5 and "failure" otherwise, and its summary
 * embeds the score (`x/5`) and the finding count. `parseMuseScore` reads a
 * Muse review body back into a score with the same `d / 5` shape as Greptile's
 * `parseScore`; anything unparseable is null, never a guess. A failing review
 * with findings carries the Fix with Muse check-run action
 * (MUSE_FIX_ACTION_ID): GitHub renders it as a button on the check, and
 * clicking it delivers `check_run.requested_action` to the App webhook.
 *
 * `buildMuseCheckPayload` is exported separately for tests and the driver's
 * in-memory retry; it is NEVER logged - a complete re-postable verdict body
 * (score, findings, work-order/KB text) in CI logs would hand anyone with
 * log access a forgery/replay kit for the same head_sha.
 */
import { defaultRun } from "./run.ts";
import { GREPTILE_MAX_SCORE, type ReviewResult, type Run } from "./types.ts";

/** Check-run name for the Muse review verdict. */
export const MUSE_CHECK_NAME = "Ultrathink Muse Review";

/** Identifier of the Fix with Muse action offered on a failing check run. */
export const MUSE_FIX_ACTION_ID = "fix-with-muse";

/** Everything a verdict check-run POST carries, head included. */
export interface MuseCheckPostInput {
	cwd: string;
	/** owner/repo */
	repo: string;
	headSha: string;
	review: Pick<ReviewResult, "score" | "comments">;
	/**
	 * Session Lane escalation text (DESIGN §7): when the driver marks a work
	 * order on this verdict, the text rides in the check output - the surface
	 * the review host receives as check_run webhooks and turns into the
	 * queued order. Absent for an ordinary verdict.
	 */
	workOrderText?: string;
	/**
	 * KB context request text (Greptile-Parity Phase 3): the
	 * `muse:kb-request:v1` marker line rides in the same check output as
	 * the work-order text - the surface the review host receives as
	 * check_run webhooks and assembles the Substrate context pack from.
	 * Absent when the run could not list the PR's files.
	 */
	kbRequestText?: string;
	timeoutMs?: number;
}

/** Outcome of a verdict check-run POST. `authFailure` marks a credential rejection. */
export type MuseCheckResult = { ok: true } | { ok: false; error: string; authFailure?: boolean };

/**
 * Matches GitHub's credential-rejection replies: the 401 "Bad credentials" a
 * lapsed/expired App installation token returns mid-run (runs #49576356261 /
 * #49576528801), plus the neighbouring shapes of a revoked or unusable
 * credential. Used to label a posting failure as an auth loss so the driver
 * can mint a fresh token and retry, and so the orchestrator can tell a
 * re-runnable posting loss from a genuine review failure.
 */
// F-12: narrowed to gh's exact credential-rejection shapes only (see
// isCheckAuthFailure). Broad "401 … unauthorized" shapes, and the phrase
// appearing anywhere later in a line/body, matched echoed/PR-controlled
// bodies and forced token remints/replays.

/**
 * True when a failed `gh` reply reads as the posting credential being
 * rejected. F-11: no line counts on a bare phrase alone - not even the
 * first (a long crafted prefix before "Bad credentials" on that line
 * must not force a token remint/replay). Only gh's own structured shapes
 * count, on any line: a `gh:`/`GraphQL:`-anchored line, a JSON
 * `"message": "Bad credentials"` body, or a `{`-anchored JSON line.
 * Bare echoed text may echo PR-controlled content and must never drive
 * credential remint/retry.
 */
export function isCheckAuthFailure(text: string): boolean {
	// F-10/F-11: gh's first output unit counts. That is: a `gh:`/`GraphQL:`-
	// anchored Bad-credentials line among the first non-empty lines (gh may
	// prefix a warning line), a first-line `"message"` fragment, or a JSON
	// error object that is the first unit - single-line or pretty-printed
	// across lines (line 1 alone may be just `{`). A JSON object starting
	// later (echoed/PR-controlled bodies quote one on line 2+) never counts.
	const nonEmpty = text.split("\n").filter((l) => l.trim().length > 0);
	if (nonEmpty.length === 0) return false;
	// F-20/F-21: only gh's FIRST output unit counts - the first 3
	// non-empty lines (gh may prefix a few warning/context lines, the
	// same window postMuseCheck's display extraction uses). Anchored
	// shapes or line-start JSON objects appearing later are echoed /
	// PR-controlled content and must never drive a credential remint.
	// A bare phrase anywhere never counts.
	// F-20: the anchored shape requires the "(HTTP 401)" qualifier real
	// GitHub credential rejections carry; a bare anchored phrase may be
	// echoed/PR-controlled text and must never drive a remint/replay.
	const anchoredGh = /^(?:gh|GraphQL):\s*Bad credentials\s*\(HTTP\s*401\)\.?\s*$/i;
	if (nonEmpty.slice(0, 3).some((l) => anchoredGh.test(l.trim()))) return true;
	// JSON shape: the first balanced object beginning at a line start
	// within the first 3 non-empty lines; trailing gh lines ignored.
	let trimmed = "";
	{
		const lines = text.split("\n");
		let seen = 0;
		for (let li = 0; li < lines.length; li++) {
			const raw = lines[li] as string;
			if (raw.trim().length === 0) continue;
			seen++;
			if (seen > 3) break;
			if (raw.trimStart().startsWith("{")) {
				trimmed = lines.slice(li).join("\n").trim();
				break;
			}
		}
	}
	if (trimmed.startsWith("{")) {
		// Extract the first balanced top-level object (string-aware) and
		// parse it: covers pretty-printed multi-line bodies whose `{`
		// sits alone on line 1, with or without trailing gh lines.
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = 0; i < trimmed.length; i++) {
			const ch = trimmed[i] as string;
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === "{") depth++;
			else if (ch === "}" && --depth === 0) {
				// F-11: trailing gh diagnostic lines after the object are ignored.
				try {
					const parsed: unknown = JSON.parse(trimmed.slice(0, i + 1));
					if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
						const msg = (parsed as { message?: unknown }).message;
						if (
							typeof msg === "string" &&
							/^Bad credentials\s*(?:\(HTTP\s*401\))?\.?$/i.test(msg.trim())
						)
							return true;
					}
				} catch {
					// Garbled span: no evidence.
				}
				break;
			}
		}
	}
	return false;
}

/**
 * Matches git's HTTPS credential-failure wording on a push ("Authentication
 * failed", "Invalid username or password"), which carries no HTTP status -
 * the gh-oriented pattern above misses the common expired-token push case.
 */
const GIT_AUTH_FAILURE_PATTERN = /(?:authentication failed|invalid username or password)/i;

/**
 * F-12: only git's own `fatal:` lines count - a line ANCHORED (after trim)
 * at `fatal:` carrying the auth phrase ("fatal: Authentication failed
 * for 'https://…'"). `remote:` lines never count: git prefixes hook
 * output with `remote:`, so a PR-controlled repository hook could emit
 * "remote: Authentication failed" during push and force a credential
 * rotation/replay loop. A marker or auth phrase appearing mid-line, a
 * bare auth phrase, or a username/password prompt line is likewise
 * echoed/PR-controlled content and must never drive a remint/re-push.
 */
export function isGitAuthFailure(text: string): boolean {
	return text.split("\n").some((line) => {
		if (!GIT_AUTH_FAILURE_PATTERN.test(line)) return false;
		return /^fatal:/i.test(line.trim());
	});
}

const MUSE_SCORE_PATTERN = new RegExp(
	String.raw`score\s*:?\s*(?:<[^>]*>\s*)*(\d+)\s*\/\s*${GREPTILE_MAX_SCORE}\b`,
	"i",
);

/**
 * Parses a Muse review body into a score 0..5. Accepts `score: 4/5`,
 * `Score 4/5`, or bold/HTML-wrapped variants; malformed bodies are null.
 */
export function parseMuseScore(body: string): number | null {
	const match = MUSE_SCORE_PATTERN.exec(body.replace(/\*\*/g, ""));
	if (!match) return null;
	const n = Number(match[1]);
	return n >= 0 && n <= GREPTILE_MAX_SCORE ? n : null;
}

/** Check conclusion for a score: success only for a full 5, failure otherwise (including null). */
export function museCheckConclusion(score: number | null): "success" | "failure" {
	return score === GREPTILE_MAX_SCORE ? "success" : "failure";
}

/** One-line summary embedding the score (`x/5`) and the finding count. */
export function museCheckSummary(review: Pick<ReviewResult, "score" | "comments">): string {
	const score = review.score === null ? "no score" : `${review.score}/${GREPTILE_MAX_SCORE}`;
	const n = review.comments.length;
	return `Muse review: ${score}, ${n} finding${n === 1 ? "" : "s"}`;
}

/**
 * The exact `gh api POST /repos/<repo>/check-runs` body for one verdict.
 * Exported so the driver's resilience path can re-send or surface it after a
 * posting failure; byte-identical to what postMuseCheck sends.
 */
export function buildMuseCheckPayload(input: MuseCheckPostInput): string {
	const conclusion = museCheckConclusion(input.review.score);
	const summary = museCheckSummary(input.review);
	const title =
		input.review.score === null
			? "Muse review failed"
			: `Muse review ${input.review.score}/${GREPTILE_MAX_SCORE}`;
	const checkText = [input.workOrderText, input.kbRequestText]
		.filter((text) => text !== undefined && text.length > 0)
		.join("\n");
	return JSON.stringify({
		name: MUSE_CHECK_NAME,
		head_sha: input.headSha,
		status: "completed",
		conclusion,
		output: {
			title,
			summary,
			...(checkText.length > 0 ? { text: checkText } : {}),
		},
		...(conclusion === "failure" && input.review.comments.length > 0
			? {
					actions: [
						{
							label: "Fix with Muse",
							description: "Run the Muse fix loop on this PR",
							identifier: MUSE_FIX_ACTION_ID,
						},
					],
				}
			: {}),
	});
}

/**
 * Posts the review verdict as a completed check run on `headSha`. Fails closed:
 * a non-zero `gh api` exit returns ok:false with the first line of stderr, and
 * `authFailure: true` when that reply is a credential rejection - the driver's
 * retry path (muse-ci.ts) mints a fresh installation token and re-posts on
 * that signal; callers who cannot retry surface it as a re-runnable loss.
 */
export function postMuseCheck(input: MuseCheckPostInput & { run?: Run }): MuseCheckResult {
	const run = input.run ?? defaultRun;
	const payload = buildMuseCheckPayload(input);
	const result = run(
		["gh", "api", `repos/${input.repo}/check-runs`, "--method", "POST", "--input", "-"],
		{
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
			stdin: payload,
		},
	);
	if (result.exitCode !== 0) {
		// F-11: classify for auth ONLY on stderr (gh's own error stream).
		// Stdout may echo PR-controlled/API-body content; its first line
		// must never drive a token remint/replay when stderr is empty.
		// F-17: display ONLY from stderr (gh's own error stream). Stdout may
		// echo PR-controlled/API-body text; when stderr is empty the error is
		// the generic label, never attacker-controlled stdout (and never its
		// JSON "message"), so classification and display stay consistent.
		// F-11: display is stderr-only; stdout may echo PR-controlled
		// text and must never surface as the error string.
		const displaySource = result.stderr;
		let jsonMessage: string | null = null;
		{
			const lines = displaySource.split("\n");
			let seen = 0;
			for (let li = 0; li < lines.length && seen <= 3; li++) {
				const raw = lines[li] as string;
				if (raw.trim().length === 0) continue;
				seen++;
				if (seen > 3) break;
				if (!raw.trimStart().startsWith("{")) continue;
				const span = lines.slice(li).join("\n").trim();
				let depth = 0;
				let inStr = false;
				let esc = false;
				for (let i = 0; i < span.length; i++) {
					const ch = span[i] as string;
					if (inStr) {
						if (esc) esc = false;
						else if (ch === "\\") esc = true;
						else if (ch === '"') inStr = false;
						continue;
					}
					if (ch === '"') inStr = true;
					else if (ch === "{") depth++;
					else if (ch === "}" && --depth === 0) {
						try {
							const p = JSON.parse(span.slice(0, i + 1)) as { message?: unknown };
							if (typeof p.message === "string") jsonMessage = p.message;
						} catch {
							// garbled: no display message
						}
						break;
					}
				}
				// F-21: a garbled/no-message first object does not stop the
				// scan - a later valid object within the same first-3-
				// non-empty-line window (matching isCheckAuthFailure) wins.
				if (jsonMessage !== null) break;
			}
		}
		const firstLine = displaySource.split("\n").find((l) => l.trim().length > 0) ?? "";
		const error =
			(jsonMessage ?? firstLine).replace(/\s+/g, " ").trim().replace(/^::\S+\s*/, "").slice(0, 200) ||
			"gh api check-runs failed";
		return {
			ok: false,
			error,
			...(isCheckAuthFailure(result.stderr) ? { authFailure: true } : {}),
		};
	}
	return { ok: true };
}
