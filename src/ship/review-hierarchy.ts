// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Four-bot review hierarchy (hubot chain: Muse > Claude API > Qwen > OpenRouter-via-omp):
 * each bot REPLACES the previous one on any failure: never a parallel vote.
 * The Claude API leg is the metered backup (P-SPE-21): it spends the
 * Anthropic API (pinned Haiku) only when a per-run token budget literal
 * enables it, classifies its failures (exhausted / auth / transient /
 * failure), and charges every billed token to that budget; at budget 0
 * it is skipped as inert, exactly as if the leg did not exist.
 * The first bot to return a completed, score-consistent review wins; its
 * model id and signal source stamp the result so the gate record always
 * names which bot actually reviewed. Any transport failure (spawn error,
 * non-zero exit, unparseable reply, score/findings mismatch, missing
 * credentials) falls through to the next bot; only when every leg fails or
 * is skipped does the round fail, naming each leg's short redacted error.
 * A score is never fabricated: a leg either parses a real reply or fails.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveOpenRouterKey } from "../decisions/gate.ts";
import { storePath } from "../mcp/store.ts";
import {
	MUSE_OAUTH_TOKEN_ENV,
	resolveMuseOAuthToken,
	type MuseCompleter,
} from "../muse/complete.ts";
import { OPENROUTER_REVIEW_PREFIX, isOpenRouterModelId } from "../muse/types.ts";
import { redactSecrets } from "../redact.ts";
import {
	ANTHROPIC_API_KEY_ENV,
	AnthropicApiError,
	type AnthropicCompleter,
	type AnthropicCompletion,
	type AnthropicUsage,
	CLAUDE_API_REVIEW_MODEL,
	createAnthropicApiCompleter,
	resolveAnthropicApiKey,
} from "../review/anthropic-api.ts";
import {
	createOmpOpenRouterCompleter,
	OMP_OPENROUTER_DEFAULT_MODEL,
} from "../review/omp-openrouter.ts";
import { QWEN_REVIEW_EFFORT, QWEN_REVIEW_MODEL, createQwenCompleter } from "../review/qwen.ts";
import {
	baseBranch,
	claudeReviewPrompt,
	fenceDiff,
	MAX_DIFF_BYTES,
	parseReview,
} from "./claude-review.ts";
import { MUSE_REVIEW_MODEL, reviewWithMuse } from "./muse-review.ts";
import { defaultRun } from "./run.ts";
import { GREPTILE_MAX_SCORE, type ReviewResult, type Run, type ShipConfig } from "./types.ts";

/** The chain, in replacement order: each leg runs only when every earlier leg failed or was skipped. */
const REVIEW_HIERARCHY_LEGS = ["muse", "claude-api", "qwen", "openrouter"] as const;

/** Env switch for the CI driver's hierarchy default: anything but "off" (case-insensitive, trimmed) keeps it on. */
const REVIEW_HIERARCHY_ENV = "ULTRATHINK_REVIEW_HIERARCHY";

/** One bot in the chain. */
export type HierarchyLeg = (typeof REVIEW_HIERARCHY_LEGS)[number];

/** Signal source stamped on a result each leg produces when it wins. */
const LEG_SIGNAL_SOURCE: Record<HierarchyLeg, string> = {
	muse: "muse-ember",
	"claude-api": "claude-api",
	qwen: "qwen-code",
	openrouter: "omp-openrouter",
};

/**
 * Sticky per-run session: once a leg wins, later calls in the same session
 * try that leg first (a bot that just answered is likelier to answer again,
 * and a dead bot is not retried first every round). Stateless when absent:
 * every call starts the chain from Muse.
 */
export interface HierarchySession {
	leg?: HierarchyLeg;
	/**
	 * Claude API tokens billed to this run so far, across every round and
	 * every attempt (P-SPE-21 budget accounting): the API leg reads it
	 * before each call and adds each call's billed usage, so the per-run
	 * budget holds across the whole run, not per round.
	 */
	claudeApiTokensUsed?: number;
}

/** A fresh sticky session, optionally seeded with a leg already known to win. */
export function createHierarchySession(leg?: HierarchyLeg): HierarchySession {
	return leg ? { leg } : {};
}

/** True only for `reviewer: "hierarchy"`. */
export function usesHierarchyReviewer(config: Pick<ShipConfig, "reviewer">): boolean {
	return config.reviewer === "hierarchy";
}

/** Whether the hierarchy runs under `env`: on unless ULTRATHINK_REVIEW_HIERARCHY says "off". */
export function hierarchyEnabled(env: Record<string, string | undefined> = process.env): boolean {
	return env[REVIEW_HIERARCHY_ENV]?.trim().toLowerCase() !== "off";
}

type EnvMap = Record<string, string | undefined>;

/** Qwen runs on its own stored login (`~/.qwen/settings.json`) or a credential env var the child would inherit. */
function qwenCredentialed(env: EnvMap): boolean {
	for (const [key, value] of Object.entries(env)) {
		if (!value?.trim()) continue;
		if (key.startsWith("QWEN_") || key.startsWith("OPENAI_") || key === "OPENROUTER_API_KEY") {
			return true;
		}
	}
	const home = env.HOME?.trim() || homedir();
	return existsSync(join(home, ".qwen", "settings.json"));
}

/** OpenRouter runs on the key the omp bot itself accepts: `OPENROUTER_API_KEY`, else the shared resolver (stored key, else `ULTRATHINK_OPENROUTER_KEY`). */
function openrouterCredentialed(env: EnvMap): boolean {
	if (env.OPENROUTER_API_KEY?.trim()) return true;
	return resolveOpenRouterKey(storePath(env), env) !== undefined;
}

/** Env literal naming the Claude API leg's per-run token budget (a GitHub Actions variable in CI). */
const CLAUDE_API_BUDGET_ENV = "ULTRATHINK_CLAUDE_API_BUDGET_TOKENS";

/** Env literal overriding the Claude API leg's model for a run. */
const CLAUDE_API_MODEL_ENV = "ULTRATHINK_CLAUDE_API_MODEL";

/**
 * The Claude API leg's per-run token budget: the env literal wins when
 * present (it is the CI operator surface - the workflow sets it from
 * the repo/org Actions variable), then the configured
 * `ship.claudeApiBudgetTokens`; absent, invalid or negative resolves
 * to 0. The leg is inert at 0, so a bad literal can never silently
 * enable metered spend (fail-closed).
 */
export function resolveClaudeApiBudgetTokens(env: EnvMap, configured?: number): number {
	const raw = env[CLAUDE_API_BUDGET_ENV]?.trim();
	if (raw) {
		const parsed = Number(raw);
		return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
	}
	if (typeof configured === "number" && Number.isFinite(configured) && configured >= 0) {
		return Math.floor(configured);
	}
	return 0;
}

/** The Claude API leg's model: env override, then the configured value, then the pinned Haiku literal. */
export function resolveClaudeApiModel(env: EnvMap, configured?: string): string {
	const raw = env[CLAUDE_API_MODEL_ENV]?.trim();
	if (raw) return raw;
	return configured?.trim() || CLAUDE_API_REVIEW_MODEL;
}

/** The Claude API leg can run only with its secret present AND a positive budget; either missing leaves it inert. */
function claudeApiCredentialed(env: EnvMap): boolean {
	return resolveAnthropicApiKey(env) !== undefined && resolveClaudeApiBudgetTokens(env) > 0;
}

/**
 * Whether any leg could run under `env`. The CI driver refuses to start only
 * when this is false: one credentialed bot is enough to attempt a review.
 */
export function anyHierarchyLegCredentialed(env: EnvMap = process.env): boolean {
	return (
		resolveMuseOAuthToken(env) !== undefined ||
		claudeApiCredentialed(env) ||
		qwenCredentialed(env) ||
		openrouterCredentialed(env)
	);
}

/** Why a leg cannot run under `env`, or undefined when it can. A credential-absent leg is skipped, never spawned. */
function skipReason(leg: HierarchyLeg, env: EnvMap, claudeApiBudget: number): string | undefined {
	if (leg === "muse") {
		return resolveMuseOAuthToken(env)
			? undefined
			: `no ${MUSE_OAUTH_TOKEN_ENV} for headless muse exec`;
	}
	if (leg === "claude-api") {
		if (!resolveAnthropicApiKey(env)) return `no ${ANTHROPIC_API_KEY_ENV} for the Claude API leg`;
		return claudeApiBudget > 0
			? undefined
			: `Claude API leg inert: per-run token budget is 0 (${CLAUDE_API_BUDGET_ENV} unset or 0)`;
	}
	if (leg === "qwen") {
		return qwenCredentialed(env)
			? undefined
			: "no qwen auth (no QWEN_/OPENAI_ env credential and no ~/.qwen/settings.json)";
	}
	return openrouterCredentialed(env)
		? undefined
		: "no OpenRouter key (resolveOpenRouterKey found none and OPENROUTER_API_KEY is unset)";
}

/**
 * The OpenRouter model the omp leg pins: a valid `ULTRATHINK_REVIEW_MODEL`
 * OpenRouter selection in the env wins (bare id or `openrouter:`-prefixed),
 * then the configured `ship.openrouterModel`, then the omp default. An
 * invalid configured id is passed through so the leg fails naming it.
 */
export function resolveHierarchyOpenRouterModel(env: EnvMap, configured?: string): string {
	const raw = env.ULTRATHINK_REVIEW_MODEL?.trim();
	if (raw) {
		const bare = raw.startsWith(OPENROUTER_REVIEW_PREFIX)
			? raw.slice(OPENROUTER_REVIEW_PREFIX.length)
			: raw;
		if (isOpenRouterModelId(bare)) return bare;
	}
	return configured?.trim() || OMP_OPENROUTER_DEFAULT_MODEL;
}

/** One line of a failure message, secrets redacted, at most `max` chars. */
function shortError(text: string, max = 200): string {
	const line = redactSecrets(text).replace(/\s+/g, " ").trim();
	if (!line) return "unknown error";
	return line.length <= max ? line : `…${line.slice(-(max - 1))}`;
}

export interface HierarchyReviewInput {
	run?: Run;
	/** Test seam: replace the whole muse leg (defaults to `reviewWithMuse`). */
	museReview?: typeof reviewWithMuse;
	/**
	 * Test seam: completers for the qwen/openrouter legs; an entry replaces
	 * the lane-A completer for that leg. Credential gating still applies.
	 */
	providers?: {
		qwen?: MuseCompleter;
		openrouter?: MuseCompleter;
		/** Test seam: replaces the Claude API leg's completer. Credential and budget gating still apply. */
		claudeApi?: AnthropicCompleter;
	};
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	headSha: string;
	/** Bound on each child process (gh, git, and the leg's model call). */
	timeoutMs: number;
	/** Env credentials and settings resolve from; defaults to `process.env`. */
	env?: EnvMap;
	/** Configured `ship.openrouterModel`; the env selection still overrides it. */
	openrouterModel?: string;
	/** Configured `ship.claudeApiBudgetTokens`; the env literal still overrides it. 0/absent = the API leg is inert. */
	claudeApiBudgetTokens?: number;
	/** Configured Claude API leg model; the env override still wins. Absent = the pinned Haiku literal. */
	claudeApiModel?: string;
	/** Sticky session shared across rounds of one run; absent = stateless per call. */
	session?: HierarchySession;
	now?: () => number;
	/** CI uplift prefix (trusted, our own text) prepended to every leg's prompt; absent = unchanged. */
	promptPrefix?: string;
}

type LegOutcome =
	| { leg: HierarchyLeg; ok: true; result: ReviewResult }
	| { leg: HierarchyLeg; ok: false; error: string };

/**
 * Judges one leg's reply text exactly as every completer leg is judged:
 * parse the verdict, then demand score/findings consistency. A reply
 * that fails either check is a leg failure, never a verdict.
 */
function judgeReply(
	leg: HierarchyLeg,
	text: string,
	model: string,
	input: HierarchyReviewInput,
	extra?: Partial<ReviewResult>,
): LegOutcome {
	const parsed = parseReview(extractFirstJsonObject(stripCodeFence(text)));
	if (!parsed.ok) return { leg, ok: false, error: parsed.error };
	if (parsed.score === GREPTILE_MAX_SCORE && parsed.comments.length > 0) {
		return {
			leg,
			ok: false,
			error: `review scored ${GREPTILE_MAX_SCORE}/${GREPTILE_MAX_SCORE} but listed issues`,
		};
	}
	if (parsed.score < GREPTILE_MAX_SCORE && parsed.comments.length === 0) {
		return {
			leg,
			ok: false,
			error: `review scored ${parsed.score}/${GREPTILE_MAX_SCORE} but listed no issue`,
		};
	}
	return {
		leg,
		ok: true,
		result: {
			source: "cli",
			status: "completed",
			score: parsed.score,
			comments: parsed.comments.map((comment) => ({
				body: comment.body,
				...(comment.path ? { path: comment.path } : {}),
				...(comment.line ? { line: comment.line } : {}),
				severity: comment.severity,
				kind: comment.kind,
			})),
			model,
			signalSource: LEG_SIGNAL_SOURCE[leg],
			headSha: input.headSha,
			at: (input.now ?? Date.now)(),
			...extra,
		},
	};
}

/** Charges billed API usage to the run session's budget accounting (no session = stateless, nothing to charge). */
function chargeClaudeApiUsage(input: HierarchyReviewInput, usage?: AnthropicUsage): void {
	if (!input.session || !usage) return;
	input.session.claudeApiTokensUsed =
		(input.session.claudeApiTokensUsed ?? 0) + usage.inputTokens + usage.outputTokens;
}

/**
 * Formats a classified Claude API failure for the chain's failure trail:
 * the class is named first, so the run record shows WHY the leg fell
 * through - and an auth failure (a dead secret) reads loudly, not as
 * one more quiet skip.
 */
function anthropicLegError(error: AnthropicApiError): string {
	const signals = [
		error.status !== undefined ? `http ${error.status}` : undefined,
		error.errorType,
	]
		.filter((part) => part !== undefined)
		.join(", ");
	const where = signals ? ` (${signals})` : "";
	switch (error.classification) {
		case "exhausted":
			return `leg-exhausted${where}: ${shortError(error.message, 100)}`;
		case "auth":
			return `auth failure${where}: ${ANTHROPIC_API_KEY_ENV} rejected - leg down until the secret is fixed`;
		case "transient":
			return `transient failure after bounded retries${where}: ${shortError(error.message, 90)}`;
		case "failure":
			return `leg failure${where}: ${shortError(error.message, 100)}`;
	}
}

/**
 * The Claude API leg: acquire the diff, complete on the Anthropic API,
 * judge the reply as every leg is judged - and hold the run's token
 * budget exactly: usage is charged before the verdict is judged, and a
 * call that crosses the budget loses its verdict (leg-exhausted), so
 * there is no silent overage.
 */
async function runClaudeApiLeg(
	input: HierarchyReviewInput,
	run: Run,
	env: EnvMap,
	budget: number,
): Promise<LegOutcome> {
	const leg = "claude-api" as const;
	const usedBefore = input.session?.claudeApiTokensUsed ?? 0;
	if (usedBefore >= budget) {
		return {
			leg,
			ok: false,
			error: `leg-exhausted: per-run token budget already consumed (${usedBefore}/${budget} tokens)`,
		};
	}
	const acquired = acquireDiff(input, run);
	if (!acquired.ok) return { leg, ok: false, error: acquired.error };
	const model = resolveClaudeApiModel(env, input.claudeApiModel);
	const completer =
		input.providers?.claudeApi ??
		createAnthropicApiCompleter({ model, env, timeoutMs: input.timeoutMs });
	let reply: AnthropicCompletion;
	try {
		const nonce = randomBytes(16).toString("hex");
		const baseSystem = input.promptPrefix
			? `${input.promptPrefix}\n\n${claudeReviewPrompt(nonce)}`
			: claudeReviewPrompt(nonce);
		const system = `${baseSystem}\n\nReply with ONLY a single JSON object and nothing else: no markdown code fences, no commentary before or after it.`;
		reply = await completer(system, fenceDiff(acquired.diff, nonce));
	} catch (error) {
		if (error instanceof AnthropicApiError) {
			chargeClaudeApiUsage(input, error.usage);
			return { leg, ok: false, error: anthropicLegError(error) };
		}
		return { leg, ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	chargeClaudeApiUsage(input, reply.usage);
	const usedAfter = usedBefore + (reply.usage?.inputTokens ?? 0) + (reply.usage?.outputTokens ?? 0);
	if (usedAfter > budget) {
		return {
			leg,
			ok: false,
			error: `leg-exhausted: per-run token budget exceeded (${usedAfter}/${budget} tokens); the over-budget verdict was discarded`,
		};
	}
	return judgeReply(leg, reply.text, model, input, {
		...(reply.usage
			? {
					tokenUsage: {
						inputTokens: reply.usage.inputTokens,
						outputTokens: reply.usage.outputTokens,
						budgetTokens: budget,
						usedTokens: usedAfter,
					},
				}
			: {}),
	});
}

/** The PR diff exactly as `reviewWithMuse` acquires it, or the short failure that blocked it. */
function acquireDiff(
	input: HierarchyReviewInput,
	run: Run,
): { ok: true; diff: string } | { ok: false; error: string } {
	const view = run(
		["gh", "pr", "view", String(input.prNumber), "--repo", input.repo, "--json", "baseRefName"],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (view.exitCode !== 0) return { ok: false, error: `gh pr view failed: ${view.stderr}` };
	const base = baseBranch(view.stdout);
	if (!base) return { ok: false, error: "gh pr view returned no usable base branch" };
	const fetched = run(["git", "fetch", "--quiet", "origin", "--", base], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (fetched.exitCode !== 0) return { ok: false, error: `git fetch failed: ${fetched.stderr}` };
	// The reviewed commit, not the live PR head: the diff is exactly origin/base...headSha.
	const diff = run(["git", "diff", `origin/${base}...${input.headSha}`], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (diff.exitCode !== 0) return { ok: false, error: `git diff failed: ${diff.stderr}` };
	if (!diff.stdout.trim()) return { ok: false, error: "git diff returned an empty diff" };
	const diffBytes = Buffer.byteLength(diff.stdout);
	if (diffBytes > MAX_DIFF_BYTES) {
		return { ok: false, error: `diff is ${diffBytes} bytes, over ${MAX_DIFF_BYTES}` };
	}
	return { ok: true, diff: diff.stdout };
}

/** Drops a leading markdown fence line and a trailing fence line, if present, from a completer reply. */
function stripCodeFence(text: string): string {
	const fence = String.fromCharCode(96).repeat(3);
	const trimmed = text.trim();
	const lines = trimmed.split("\n");
	const first = (lines[0] ?? "").trim();
	if (!first.startsWith(fence) || /[^a-z0-9_-]/i.test(first.slice(fence.length))) return trimmed;
	lines.shift();
	if ((lines[lines.length - 1] ?? "").trim() === fence) lines.pop();
	return lines.join("\n").trim();
}

/** First balanced JSON object in `text`, honouring string literals and backslash escapes; `text` unchanged when none exists. */
function extractFirstJsonObject(text: string): string {
	const start = text.indexOf("{");
	if (start === -1) return text;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i] as string;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return text;
}

/** One completer leg (qwen/openrouter): acquire the diff, fence it with a fresh nonce, complete, then judge the reply exactly as the muse leg does. */
async function runCompleterLeg(
	leg: Exclude<HierarchyLeg, "muse" | "claude-api">,
	input: HierarchyReviewInput,
	run: Run,
	env: EnvMap,
): Promise<LegOutcome> {
	const acquired = acquireDiff(input, run);
	if (!acquired.ok) return { leg, ok: false, error: acquired.error };
	const model =
		leg === "openrouter"
			? resolveHierarchyOpenRouterModel(env, input.openrouterModel)
			: QWEN_REVIEW_MODEL;
	const completer =
		input.providers?.[leg] ??
		(leg === "qwen"
			? createQwenCompleter({
					model: QWEN_REVIEW_MODEL,
					reasoningEffort: QWEN_REVIEW_EFFORT,
					env,
					cwd: input.cwd,
					timeoutMs: input.timeoutMs,
					run,
				})
			: createOmpOpenRouterCompleter({
					model,
					thinking: "max",
					env,
					cwd: input.cwd,
					timeoutMs: input.timeoutMs,
					run,
				}));
	let text: string;
	try {
		const nonce = randomBytes(16).toString("hex");
		const baseSystem = input.promptPrefix
			? `${input.promptPrefix}\n\n${claudeReviewPrompt(nonce)}`
			: claudeReviewPrompt(nonce);
		const system = `${baseSystem}\n\nReply with ONLY a single JSON object and nothing else: no markdown code fences, no commentary before or after it.`;
		text = await completer(system, fenceDiff(acquired.diff, nonce));
	} catch (error) {
		return { leg, ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	return judgeReply(leg, text, model, input);
}

/** The muse leg: the pinned `reviewWithMuse`, its completed result stamped with the pin it ran. */
async function runMuseLeg(input: HierarchyReviewInput, env: EnvMap): Promise<LegOutcome> {
	const review = input.museReview ?? reviewWithMuse;
	const result = await review({
		...(input.run ? { run: input.run } : {}),
		cwd: input.cwd,
		repo: input.repo,
		prNumber: input.prNumber,
		headSha: input.headSha,
		timeoutMs: input.timeoutMs,
		env,
		...(input.now ? { now: input.now } : {}),
		...(input.promptPrefix ? { promptPrefix: input.promptPrefix } : {}),
	});
	if (result.status !== "completed" || result.score === null) {
		return {
			leg: "muse",
			ok: false,
			error: result.error ?? `muse review did not complete (status ${result.status})`,
		};
	}
	return {
		leg: "muse",
		ok: true,
		result: {
			...result,
			model: MUSE_REVIEW_MODEL,
			signalSource: LEG_SIGNAL_SOURCE.muse,
		},
	};
}

/**
 * Reviews the PR diff with the first bot that completes: Muse, then the
 * Claude API leg, then Qwen, then OpenRouter (via omp), each replacing
 * the previous on ANY failure. A sticky `session` tries its winning leg
 * first on later calls. When every leg fails or is credential-skipped,
 * the failed result names each leg.
 */
export async function reviewWithHierarchy(input: HierarchyReviewInput): Promise<ReviewResult> {
	const run = input.run ?? defaultRun;
	const env = input.env ?? process.env;
	const now = input.now ?? Date.now;
	const sticky = input.session?.leg;
	const order: HierarchyLeg[] = sticky
		? [sticky, ...REVIEW_HIERARCHY_LEGS.filter((leg) => leg !== sticky)]
		: [...REVIEW_HIERARCHY_LEGS];
	const claudeApiBudget = resolveClaudeApiBudgetTokens(env, input.claudeApiBudgetTokens);
	const failures: string[] = [];
	for (const leg of order) {
		const skipped = skipReason(leg, env, claudeApiBudget);
		if (skipped) {
			failures.push(`${leg}: skipped (${skipped})`);
			continue;
		}
		const outcome =
			leg === "muse"
				? await runMuseLeg(input, env)
				: leg === "claude-api"
					? await runClaudeApiLeg(input, run, env, claudeApiBudget)
					: await runCompleterLeg(leg, input, run, env);
		if (outcome.ok) {
			if (input.session) input.session.leg = leg;
			return outcome.result;
		}
		failures.push(`${leg}: ${shortError(outcome.error, 160)}`);
	}
	if (input.session) input.session.leg = undefined;
	return {
		source: "cli",
		status: "failed",
		score: null,
		comments: [],
		headSha: input.headSha,
		// Each leg segment is already capped; the composed error may run longer so every leg stays named.
		error: shortError(`all hierarchy review legs failed: ${failures.join("; ")}`, 600),
		at: now(),
	};
}
