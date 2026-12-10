// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * ultrathink-review: advisory Ember review of a pull request diff.
 *
 * Fetches the PR diff via `gh` (best-effort), runs the Phase 158 Ember review
 * core, and prints score + confidence + comments. Advisory by default: the
 * exit code is 0 on every model/infra outcome (missing `gh`, missing core,
 * provider failure, timeout, malformed output). `--strict` is an explicit
 * opt-in that exits 1 when the score is below 5; it is never the default and
 * it never turns an infra failure into a failing exit.
 *
 * Usage:
 *   ultrathink-review [--pr <n>] [--repo <owner/repo>] [--head-sha <sha>]
 *     [--base <ref>] [--diff-file <path>] [--strict] [--json]
 *     [--summary-file <path>]
 *
 * The Phase 158 core (`src/review/muse-ember.ts`, `runEmberReview`) is loaded
 * defensively: when it is absent or its result does not match the expected
 * shape, this CLI prints a neutral skip and exits 0 instead of inventing a
 * score. The local types below mirror the Phase 158 plan only; they do not
 * import the merged core so this file keeps working against any core that
 * honours the same shape.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultRun, type Run } from "../mcp/redirect.ts";
import { resolveReviewModels, UnknownReviewModelError } from "../muse/types.ts";
import { completerForReviewSelection } from "./openrouter.ts";

const USAGE =
	"usage: ultrathink-review [--pr <n>] [--repo <owner/repo>] [--head-sha <sha>] [--base <ref>] [--diff-file <path>] [--strict] [--json] [--summary-file <path>]";

/** Stable marker in the PR comment body so updates edit the same comment. */
export const REVIEW_COMMENT_MARKER = "<!-- ultrathink-review -->";

/** Check-run / summary title used by the CI workflow. */
const REVIEW_TITLE = "Muse Ember review (advisory)";

/** Minimal input the Phase 158 plan promises the core. */
interface EmberReviewInput {
	diff: string;
	repo?: string;
	headSha?: string;
	base?: string;
}

/** One review comment, as the Phase 158 plan describes it; fields are read defensively. */
export interface EmberReviewComment {
	severity?: string;
	message?: string;
	text?: string;
	body?: string;
	file?: string;
	path?: string;
	line?: number;
}

/**
 * Minimal output the Phase 158 plan promises the core: `score 0-5 int`,
 * `confidence 0-1`, `comments[]`, `model`, `headSha`. `confidence` and
 * `model` are optional here so a core that omits them is reported as
 * not-applicable instead of being read as 0.
 */
export interface EmberReviewResult {
	status?: string;
	score: number;
	confidence?: number;
	comments: EmberReviewComment[];
	model?: string;
	headSha: string;
	error?: string;
}

/** The Phase 158 core function, as this CLI expects it. */
export type EmberReviewFn = (input: EmberReviewInput) => Promise<EmberReviewResult>;

interface ReviewArgs {
	prNumber?: number;
	repo?: string;
	headSha?: string;
	baseRef?: string;
	diffFile?: string;
	strict: boolean;
	json: boolean;
	summaryFile?: string;
}

export interface ReviewCliDeps {
	run: Run;
	loadCore?: () => Promise<EmberReviewFn | undefined>;
	readFile?: (path: string) => string;
	writeFile?: (path: string, content: string) => void;
	/** Env the default core resolves review models from; ignored when `loadCore` is injected. Default `process.env`. */
	env?: Record<string, string | undefined>;
}

export interface ReviewCliOutcome {
	code: number;
	stdout: string;
	stderr: string;
}

type ParseResult = { ok: true; args: ReviewArgs } | { ok: false; error: string };

/** Parses CLI arguments; unknown flags and bad values are usage errors. */
export function parseArgs(argv: readonly string[]): ParseResult {
	const args: ReviewArgs = { strict: false, json: false };
	let index = 0;
	const value = (): string | undefined => {
		const eq = argv[index]?.indexOf("=");
		if (eq !== undefined && eq >= 0) return argv[index]?.slice(eq + 1);
		index += 1;
		return argv[index];
	};
	while (index < argv.length) {
		const token = argv[index] ?? "";
		const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
		if (flag === "--strict") {
			args.strict = true;
		} else if (flag === "--json") {
			args.json = true;
		} else if (flag === "--pr") {
			const raw = value();
			const prNumber = raw === undefined ? Number.NaN : Number(raw);
			if (raw === undefined || !Number.isInteger(prNumber) || prNumber <= 0) {
				return { ok: false, error: `--pr needs a positive integer, got: ${raw ?? "(none)"}` };
			}
			args.prNumber = prNumber;
		} else if (
			flag === "--repo" ||
			flag === "--head-sha" ||
			flag === "--base" ||
			flag === "--diff-file"
		) {
			const raw = value();
			if (!raw) return { ok: false, error: `${flag} needs a value` };
			if (flag === "--repo") args.repo = raw;
			else if (flag === "--head-sha") args.headSha = raw;
			else if (flag === "--base") args.baseRef = raw;
			else args.diffFile = raw;
		} else if (flag === "--summary-file") {
			const raw = value();
			if (!raw) return { ok: false, error: "--summary-file needs a value" };
			args.summaryFile = raw;
		} else {
			return { ok: false, error: `unknown argument: ${token}` };
		}
		index += 1;
	}
	return { ok: true, args };
}

/** SHA-256 of the reviewed diff; shown in the summary so runs are comparable. */
export function diffHash(diff: string): string {
	return createHash("sha256").update(diff).digest("hex");
}

/** Comment text from whichever field the core used. */
function commentText(comment: EmberReviewComment): string {
	return comment.message ?? comment.text ?? comment.body ?? "(no message)";
}

/** Normalized severity key; a missing severity counts as unspecified, never as a guess. */
function commentSeverity(comment: EmberReviewComment): string {
	const severity = comment.severity?.trim().toLowerCase();
	return severity ? severity : "unspecified";
}

/** Comment counts by normalized severity, in first-seen order. */
export function severityCounts(comments: readonly EmberReviewComment[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const comment of comments) {
		const severity = commentSeverity(comment);
		counts[severity] = (counts[severity] ?? 0) + 1;
	}
	return counts;
}

/** Validates a raw core result against the expected shape; undefined when it does not match. */
export function normalizeResult(
	raw: unknown,
	headShaFallback: string,
): EmberReviewResult | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const candidate = raw as Record<string, unknown>;
	const score = candidate.score;
	if (typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > 5)
		return undefined;
	const confidence = candidate.confidence;
	if (
		confidence !== undefined &&
		(typeof confidence !== "number" ||
			!Number.isFinite(confidence) ||
			confidence < 0 ||
			confidence > 1)
	) {
		return undefined;
	}
	const rawComments = candidate.comments;
	const comments: EmberReviewComment[] = [];
	if (rawComments !== undefined) {
		if (!Array.isArray(rawComments)) return undefined;
		for (const entry of rawComments) {
			if (typeof entry !== "object" || entry === null) continue;
			const comment = entry as Record<string, unknown>;
			const file = typeof comment.file === "string" ? comment.file : undefined;
			const path = typeof comment.path === "string" ? comment.path : undefined;
			const line = typeof comment.line === "number" ? comment.line : undefined;
			comments.push({
				severity: typeof comment.severity === "string" ? comment.severity : undefined,
				message: typeof comment.message === "string" ? comment.message : undefined,
				text: typeof comment.text === "string" ? comment.text : undefined,
				body: typeof comment.body === "string" ? comment.body : undefined,
				file,
				path,
				line,
			});
		}
	}
	const headSha =
		typeof candidate.headSha === "string" && candidate.headSha
			? candidate.headSha
			: headShaFallback;
	return {
		status: typeof candidate.status === "string" ? candidate.status : undefined,
		score,
		confidence: typeof confidence === "number" ? confidence : undefined,
		comments,
		model: typeof candidate.model === "string" && candidate.model ? candidate.model : undefined,
		headSha,
		error: typeof candidate.error === "string" ? candidate.error : undefined,
	};
}

/** Markdown summary for the check-run and the PR comment; confidence is labeled advisory. */
export function buildSummary(result: EmberReviewResult, hash: string): string {
	const counts = severityCounts(result.comments);
	const countText = Object.entries(counts)
		.map(([severity, count]) => `${severity}: ${count}`)
		.join(", ");
	const confidence =
		result.confidence === undefined
			? "n/a (advisory)"
			: `${result.confidence.toFixed(2)} (advisory)`;
	const lines = [
		`## ${REVIEW_TITLE}`,
		"",
		`- Score: ${result.score}/5`,
		`- Confidence (advisory): ${confidence}`,
		`- Comments: ${result.comments.length}${countText ? ` (${countText})` : ""}`,
		`- Diff hash: \`${hash.slice(0, 12)}\``,
		`- Model: ${result.model ?? "unknown"}`,
		`- Head: \`${result.headSha || "unknown"}\``,
		"",
		"> Advisory only - this check never gates merge.",
	];
	if (result.comments.length > 0) {
		lines.push("", "### Comments");
		for (const comment of result.comments) {
			const location = comment.file ?? comment.path;
			const where = location ? `${location}${comment.line ? `:${comment.line}` : ""} - ` : "";
			lines.push(`- [${commentSeverity(comment)}] ${where}${commentText(comment)}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

/** PR comment body: the same summary under the stable marker so updates stay in place. */
export function buildCommentBody(result: EmberReviewResult, hash: string): string {
	return `${REVIEW_COMMENT_MARKER}\n\n${buildSummary(result, hash)}`;
}

const GH_TIMEOUT_MS = 30_000;

interface GhDiff {
	diff: string;
	headSha?: string;
	baseRef?: string;
}

/** Fetches head/base metadata and diff for a PR via `gh`; undefined when `gh` cannot provide them. */
export function fetchViaGh(
	run: Run,
	prNumber: number | undefined,
	repo: string | undefined,
): GhDiff | undefined {
	const repoFlag = repo ? ["--repo", repo] : [];
	const view = run(
		[
			"gh",
			"pr",
			"view",
			...(prNumber === undefined ? [] : [String(prNumber)]),
			...repoFlag,
			"--json",
			"headRefOid,baseRefName",
		],
		GH_TIMEOUT_MS,
	);
	let headSha: string | undefined;
	let baseRef: string | undefined;
	if (view.exitCode === 0) {
		try {
			const parsed: unknown = JSON.parse(view.stdout);
			if (typeof parsed === "object" && parsed !== null) {
				const headRefOid = "headRefOid" in parsed ? parsed.headRefOid : undefined;
				const baseRefName = "baseRefName" in parsed ? parsed.baseRefName : undefined;
				if (typeof headRefOid === "string" && headRefOid) headSha = headRefOid;
				if (typeof baseRefName === "string" && baseRefName) baseRef = baseRefName;
			}
		} catch {
			// Metadata is best-effort; the diff below is what the review needs.
		}
	}
	const diffResult = run(
		["gh", "pr", "diff", ...(prNumber === undefined ? [] : [String(prNumber)]), ...repoFlag],
		GH_TIMEOUT_MS,
	);
	if (diffResult.exitCode !== 0 || !diffResult.stdout.trim()) return undefined;
	return { diff: diffResult.stdout, headSha, baseRef };
}

/**
 * Loads the Phase 158 core from `./muse-ember.ts` next to this file. The shipped
 * core exports `runEmberReview` (which needs a caller-supplied completer); the
 * earlier plan names (`reviewWithMuse`, `review`) are accepted too when they
 * expose a usable function. Returns undefined when the module is absent or
 * exposes no usable function.
 *
 * A static import cannot work here: muse-ember.ts only exists once Phase 158
 * lands on a branch, and this CLI must stay defensive (neutral skip) against a
 * core that is absent or shaped differently, so the specifier is computed at
 * runtime and the module is loaded only when the file is present.
 */
async function defaultLoadCore(
	env: Record<string, string | undefined> = process.env,
): Promise<EmberReviewFn | undefined> {
	// Resolve first and let UnknownReviewModelError propagate: an unknown model
	// must fail closed as a neutral skip naming the variable, never silently run.
	// No env selection means no pin (model ""): the Muse session answers, and an
	// explicit openrouter: selection runs on OpenRouter (Phase 168).
	const resolved = resolveReviewModels(env);
	const path = fileURLToPath(new URL("./muse-ember.ts", import.meta.url));
	if (!existsSync(path)) return undefined;
	try {
		const loaded: unknown = await import(path);
		if (typeof loaded !== "object" || loaded === null) return undefined;
		const runEmberReview: unknown =
			"runEmberReview" in loaded && loaded.runEmberReview != null
				? loaded.runEmberReview
				: undefined;
		if (typeof runEmberReview === "function") {
			const call = runEmberReview as (
				input: EmberReviewInput & {
					completer: unknown;
					model?: string;
					fallbackCompleter?: unknown;
					fallbackModel?: string;
				},
			) => Promise<unknown>;
			return async (input: EmberReviewInput) => {
				const output = (await call({
					...input,
					completer: completerForReviewSelection(
						{ provider: resolved.provider, model: resolved.model },
						{ maxModelSteps: 25, env },
					),
					model: resolved.model,
					...(resolved.fallbackModel === undefined
						? {}
						: {
								fallbackCompleter: completerForReviewSelection(
									{
										provider: resolved.fallbackProvider ?? "muse",
										model: resolved.fallbackModel,
									},
									{ maxModelSteps: 25, env },
								),
								fallbackModel: resolved.fallbackModel,
							}),
				})) as {
					score: number;
					confidence?: number;
					comments: string[];
					model?: string;
					headSha?: string;
				};
				return {
					score: output.score,
					confidence: output.confidence,
					comments: output.comments.map((text) => ({ text })),
					model: output.model,
					headSha: output.headSha ?? input.headSha ?? "",
				};
			};
		}
		const candidate: unknown =
			"reviewWithMuse" in loaded && loaded.reviewWithMuse != null
				? loaded.reviewWithMuse
				: "review" in loaded && loaded.review != null
					? loaded.review
					: "default" in loaded
						? loaded.default
						: undefined;
		// The result shape is validated by normalizeResult at the call site.
		if (typeof candidate !== "function") return undefined;
		return candidate as EmberReviewFn;
	} catch {
		return undefined;
	}
}

function skipOutcome(args: ReviewArgs, reason: string): ReviewCliOutcome {
	const stdout = args.json
		? `${JSON.stringify({ advisory: true, skipped: true, conclusion: "neutral", reason })}\n`
		: `skipped (neutral): ${reason}\nAdvisory only - nothing here gates merge.\n`;
	return { code: 0, stdout, stderr: "" };
}

async function runReview(args: ReviewArgs, deps: ReviewCliDeps): Promise<ReviewCliOutcome> {
	let diff: string | undefined;
	let headSha = args.headSha;
	let baseRef = args.baseRef;
	if (args.diffFile !== undefined) {
		const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));
		try {
			diff = readFile(args.diffFile);
		} catch {
			return skipOutcome(args, `diff file unreadable: ${args.diffFile}`);
		}
	} else {
		const fetched = fetchViaGh(deps.run, args.prNumber, args.repo);
		if (fetched === undefined) {
			return skipOutcome(
				args,
				args.prNumber === undefined && args.repo === undefined
					? "no PR/diff source: gh unavailable or no PR for this branch (missing gh is a neutral skip)"
					: `gh unavailable or PR diff not fetchable (missing gh is a neutral skip)`,
			);
		}
		diff = fetched.diff;
		// The fetched diff defines the reviewed commit: an explicitly passed
		// --head-sha (e.g. github.sha on workflow_dispatch) names a different
		// commit and the core's headSha binding would reject the reply.
		if (fetched.headSha) headSha = fetched.headSha;
		if (fetched.baseRef) baseRef = fetched.baseRef;
	}
	if (!diff.trim()) return skipOutcome(args, "empty diff: nothing to review");

	const loadCore = deps.loadCore ?? (() => defaultLoadCore(deps.env));
	let core: EmberReviewFn | undefined;
	try {
		core = await loadCore();
	} catch (error) {
		if (error instanceof UnknownReviewModelError) return skipOutcome(args, error.message);
		core = undefined;
	}
	if (core === undefined) return skipOutcome(args, "Phase 158 Ember core unavailable");

	let result: EmberReviewResult | undefined;
	try {
		result = normalizeResult(
			await core({ diff, repo: args.repo, headSha, base: baseRef }),
			headSha ?? "",
		);
	} catch {
		return skipOutcome(args, "Ember core failed (model/infra problems never fail this check)");
	}
	if (result === undefined) return skipOutcome(args, "Ember core returned an unusable result");
	if (result.status === "failed") {
		return skipOutcome(
			args,
			`Ember core failed${result.error ? `: ${result.error}` : ""} (model/infra problems never fail this check)`,
		);
	}

	const hash = diffHash(diff);
	const summary = buildSummary(result, hash);
	if (args.summaryFile !== undefined) {
		const writeFile =
			deps.writeFile ?? ((path: string, content: string) => writeFileSync(path, content));
		try {
			writeFile(args.summaryFile, summary);
		} catch {
			return skipOutcome(args, `summary file unwritable: ${args.summaryFile}`);
		}
	}
	const counts = severityCounts(result.comments);
	const stdout = args.json
		? `${JSON.stringify({
				advisory: true,
				conclusion: "neutral",
				score: result.score,
				confidence: result.confidence ?? null,
				counts,
				diffHash: hash,
				model: result.model ?? "unknown",
				headSha: result.headSha,
				comments: result.comments.map((comment) => ({
					severity: commentSeverity(comment),
					text: commentText(comment),
					file: comment.file ?? comment.path,
					line: comment.line,
				})),
			})}\n`
		: summary;
	if (args.strict && result.score < 5) return { code: 1, stdout, stderr: "" };
	return { code: 0, stdout, stderr: "" };
}

/** Runs the review CLI; exported so tests drive it without a binary. */
export async function runReviewCli(
	argv: readonly string[],
	deps: ReviewCliDeps,
): Promise<ReviewCliOutcome> {
	const parsed = parseArgs(argv);
	if (!parsed.ok) return { code: 2, stdout: "", stderr: `${parsed.error}\n${USAGE}\n` };
	return runReview(parsed.args, deps);
}

async function main(): Promise<number> {
	const { code, stdout, stderr } = await runReviewCli(process.argv.slice(2), { run: defaultRun });
	process.stdout.write(stdout);
	process.stderr.write(stderr);
	return code;
}

if (import.meta.main) {
	process.exit(await main());
}
