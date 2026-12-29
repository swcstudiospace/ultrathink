// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Five-bot review hierarchy (hubot chain: Muse > Claude > Qwen > DeepSeek > OpenRouter):
 * each bot REPLACES the previous one on any failure: never a parallel vote.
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
	createOmpOpenRouterCompleter,
	OMP_OPENROUTER_DEFAULT_MODEL,
} from "../review/omp-openrouter.ts";
import {
	CLAUDE_API_KEY_ENV,
	DEEPSEEK_API_KEY_ENV,
	createClaudeReviewCompleter,
	createDeepseekReviewCompleter,
	resolveClaudeReviewModel,
	resolveDeepseekReviewModel,
} from "../review/api-providers.ts";
import {
	providerRegistryEntry,
	type ReviewProviderId,
	reviewHierarchyOrder,
} from "../review/provider-registry.ts";
import { balancedObjectEnd, lastScoredJsonObject } from "../review/json-object.ts";
import { QWEN_REVIEW_EFFORT, createQwenCompleter, resolveQwenReviewModel } from "../review/qwen.ts";
import {
	baseBranch,
	claudeReviewPrompt,
	fenceDiff,
	MAX_DIFF_BYTES,
	parseReview,
} from "./claude-review.ts";
import { SAFE_DIFF_FLAGS } from "./git-safe-diff.ts";
import { MUSE_REVIEW_MODEL, reviewWithMuse } from "./muse-review.ts";
import { defaultRun } from "./run.ts";
import { GREPTILE_MAX_SCORE, type ReviewResult, type Run, type ShipConfig } from "./types.ts";

/**
 * The chain, in replacement order: each leg runs only when every earlier leg failed or was skipped.
 * Derived from the provider registry (W3, ULTRATHINK-163) — the registry is the single source for
 * which providers exist and in what order they replace each other.
 */
const REVIEW_HIERARCHY_LEGS = reviewHierarchyOrder();

/** Env switch for the CI driver's hierarchy default: anything but "off" (case-insensitive, trimmed) keeps it on. */
const REVIEW_HIERARCHY_ENV = "ULTRATHINK_REVIEW_HIERARCHY";

/** One bot in the chain: a provider registry id. */
export type HierarchyLeg = ReviewProviderId;

/** Signal source stamped on a result each leg produces when it wins: the registry's, per leg. */
const LEG_SIGNAL_SOURCE: Record<HierarchyLeg, string> = Object.fromEntries(
	REVIEW_HIERARCHY_LEGS.map((leg) => [leg, providerRegistryEntry(leg).hierarchy.signalSource]),
) as Record<HierarchyLeg, string>;

/**
 * Sticky per-run session: once a leg wins, later calls in the same session
 * try that leg first (a bot that just answered is likelier to answer again,
 * and a dead bot is not retried first every round). Stateless when absent:
 * every call starts the chain from Muse.
 */
export interface HierarchySession {
	leg?: HierarchyLeg;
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

/** Claude runs on the Anthropic API key (`ANTHROPIC_API_KEY`). */
function claudeCredentialed(env: EnvMap): boolean {
	return Boolean(env[CLAUDE_API_KEY_ENV]?.trim());
}

/** DeepSeek runs on the DeepSeek API key (`DEEPSEEK_API_KEY`). */
function deepseekCredentialed(env: EnvMap): boolean {
	return Boolean(env[DEEPSEEK_API_KEY_ENV]?.trim());
}

/** OpenRouter runs on the key the omp bot itself accepts: `OPENROUTER_API_KEY`, else the shared resolver (stored key, else `ULTRATHINK_OPENROUTER_KEY`). */
function openrouterCredentialed(env: EnvMap): boolean {
	if (env.OPENROUTER_API_KEY?.trim()) return true;
	return resolveOpenRouterKey(storePath(env), env) !== undefined;
}

/**
 * Whether any leg could run under `env`. The CI driver refuses to start only
 * when this is false: one credentialed bot is enough to attempt a review.
 */
export function anyHierarchyLegCredentialed(env: EnvMap = process.env): boolean {
	return (
		resolveMuseOAuthToken(env) !== undefined ||
		claudeCredentialed(env) ||
		deepseekCredentialed(env) ||
		qwenCredentialed(env) ||
		openrouterCredentialed(env)
	);
}

/** Why a leg cannot run under `env`, or undefined when it can. A credential-absent leg is skipped, never spawned. */
function skipReason(leg: HierarchyLeg, env: EnvMap): string | undefined {
	if (leg === "muse") {
		return resolveMuseOAuthToken(env)
			? undefined
			: `no ${MUSE_OAUTH_TOKEN_ENV} for headless muse exec`;
	}
	if (leg === "claude") {
		return claudeCredentialed(env)
			? undefined
			: `no ${CLAUDE_API_KEY_ENV} for the Claude API review leg`;
	}
	if (leg === "deepseek") {
		return deepseekCredentialed(env)
			? undefined
			: `no ${DEEPSEEK_API_KEY_ENV} for the DeepSeek API review leg`;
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

/** Test seams for the completer legs: an entry replaces the real API or CLI completer, credential gating still applies. */
export interface HierarchyProviderSeams {
	claude?: MuseCompleter;
	deepseek?: MuseCompleter;
	qwen?: MuseCompleter;
	openrouter?: MuseCompleter;
}

/** Narrow context the completer legs read, shared by the review and completion entry points. */
type CompleterLegContext = {
	cwd: string;
	timeoutMs: number;
	providers?: HierarchyProviderSeams;
	openrouterModel?: string;
};

export interface HierarchyReviewInput {
	run?: Run;
	/** Test seam: replace the whole muse leg (defaults to `reviewWithMuse`). */
	museReview?: typeof reviewWithMuse;
	/**
	 * Test seam: completers for the qwen/openrouter legs; an entry replaces
	 * the lane-A completer for that leg. Credential gating still applies.
	 */
	providers?: HierarchyProviderSeams;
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
	/** Sticky session shared across rounds of one run; absent = stateless per call. */
	session?: HierarchySession;
	now?: () => number;
	/** CI uplift prefix (trusted, our own text) prepended to every leg's prompt; absent = unchanged. */
	promptPrefix?: string;
	/** Untrusted background, already fenced, appended after the diff for every leg. */
	reference?: string;
}

/** Outcome of one generic completion through the hierarchy: the winning leg's stamp and raw reply, or the per-leg failures. */
export interface HierarchyCompletionOutcome {
	ok: boolean;
	leg?: HierarchyLeg;
	model?: string;
	signalSource?: string;
	text?: string;
	error?: string;
}

/** Input for one generic completion through the same chain and credential rules as the review hierarchy. */
export interface HierarchyCompletionInput {
	/** Builds the Muse leg's completer for the leg's remaining stage budget (ms); the caller owns its exec/prompt-file shape. */
	muse: (timeoutMs: number) => MuseCompleter;
	system: string;
	user: string;
	cwd: string;
	/** Stage-level bound (ms) shared by every leg: each leg gets only what is left, and legs reached after it is spent are skipped. */
	timeoutMs: number;
	env?: Record<string, string | undefined>;
	run?: Run;
	session?: HierarchySession;
	/** Configured ship.openrouterModel; the env selection still overrides it. */
	openrouterModel?: string;
	providers?: HierarchyProviderSeams;
	/** Pins Muse for this call regardless of ULTRATHINK_REVIEW_HIERARCHY (a caller's own egress opt-out). */
	museOnly?: boolean;
	/** Per-leg acceptance: return an error string to treat the reply as a leg failure and fall through to the next leg. */
	validate?: (text: string) => string | undefined;
}

type LegOutcome =
	| { leg: HierarchyLeg; ok: true; result: ReviewResult }
	| { leg: HierarchyLeg; ok: false; error: string };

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
	const diff = run(["git", "diff", ...SAFE_DIFF_FLAGS, `origin/${base}...${input.headSha}`], {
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

/** First balanced JSON object in `text`; `text` unchanged when none exists. */
function extractFirstJsonObject(text: string): string {
	const start = text.indexOf("{");
	if (start === -1) return text;
	const end = balancedObjectEnd(text, start);
	return end === -1 ? text : text.slice(start, end + 1);
}

/**
 * Drops an optional markdown code fence, then returns the reply's answer: the last balanced object
 * that parses with a numeric `score` (a reasoning reply restates the schema or quotes code before it
 * answers), else the first balanced object, so the parser reports why a reply is unusable.
 */
export function extractJsonObjectReply(text: string): string {
	const body = stripCodeFence(text);
	return lastScoredJsonObject(body) ?? extractFirstJsonObject(body);
}

/** The model one completer leg runs: Claude, DeepSeek and Qwen resolve from env+default, OpenRouter follows its selection chain. */
function modelForLeg(
	leg: Exclude<HierarchyLeg, "muse">,
	input: CompleterLegContext,
	env: EnvMap,
): string {
	if (leg === "claude") return resolveClaudeReviewModel(env);
	if (leg === "deepseek") return resolveDeepseekReviewModel(env);
	if (leg === "qwen") return resolveQwenReviewModel(env);
	return resolveHierarchyOpenRouterModel(env, input.openrouterModel);
}

/** The completer for one leg: the test seam when supplied, else the real API or CLI completer. */
function completerForLeg(
	leg: Exclude<HierarchyLeg, "muse">,
	model: string,
	input: CompleterLegContext,
	run: Run,
	env: EnvMap,
): MuseCompleter {
	const seam = input.providers?.[leg];
	if (seam) return seam;
	if (leg === "claude") return createClaudeReviewCompleter({ model, env });
	if (leg === "deepseek") return createDeepseekReviewCompleter({ model, env });
	if (leg === "qwen") {
		return createQwenCompleter({
			model,
			reasoningEffort: QWEN_REVIEW_EFFORT,
			env,
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
			run,
		});
	}
	return createOmpOpenRouterCompleter({
		model,
		thinking: "max",
		env,
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
		run,
	});
}

/** One completer leg (claude/deepseek/qwen/openrouter): acquire the diff, fence it with a fresh nonce, complete, then judge the reply exactly as the muse leg does. */
async function runCompleterLeg(
	leg: Exclude<HierarchyLeg, "muse">,
	input: HierarchyReviewInput,
	run: Run,
	env: EnvMap,
): Promise<LegOutcome> {
	const acquired = acquireDiff(input, run);
	if (!acquired.ok) return { leg, ok: false, error: acquired.error };
	let model = "";
	let text: string;
	try {
		model = modelForLeg(leg, input, env);
		const completer = completerForLeg(leg, model, input, run, env);
		const nonce = randomBytes(16).toString("hex");
		const baseSystem = input.promptPrefix
			? `${input.promptPrefix}\n\n${claudeReviewPrompt(nonce)}`
			: claudeReviewPrompt(nonce);
		const system = `${baseSystem}\n\nReply with ONLY a single JSON object and nothing else: no markdown code fences, no commentary before or after it.`;
		const user = fenceDiff(acquired.diff, nonce);
		text = await completer(system, input.reference ? `${user}\n\n${input.reference}` : user);
	} catch (error) {
		return { leg, ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	const parsed = parseReview(extractJsonObjectReply(text));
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
				...(comment.priorId ? { priorId: comment.priorId } : {}),
			})),
			model,
			signalSource: LEG_SIGNAL_SOURCE[leg],
			...(parsed.resolved ? { resolved: parsed.resolved } : {}),
			headSha: input.headSha,
			at: (input.now ?? Date.now)(),
		},
	};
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
		...(input.reference ? { reference: input.reference } : {}),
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
 * Reviews the PR diff with the first bot that completes: Muse, then Claude,
 * then Qwen, then DeepSeek, then OpenRouter (via omp), each replacing the
 * previous on ANY failure.
 * A sticky `session` tries its winning leg first on later calls. When every
 * leg fails or is credential-skipped, the failed result names each leg.
 */
export async function reviewWithHierarchy(input: HierarchyReviewInput): Promise<ReviewResult> {
	const run = input.run ?? defaultRun;
	const env = input.env ?? process.env;
	const now = input.now ?? Date.now;
	const sticky = input.session?.leg;
	const order: HierarchyLeg[] = sticky
		? [sticky, ...REVIEW_HIERARCHY_LEGS.filter((leg) => leg !== sticky)]
		: [...REVIEW_HIERARCHY_LEGS];
	const failures: string[] = [];
	for (const leg of order) {
		const skipped = skipReason(leg, env);
		if (skipped) {
			failures.push(`${leg}: skipped (${skipped})`);
			continue;
		}
		const outcome =
			leg === "muse" ? await runMuseLeg(input, env) : await runCompleterLeg(leg, input, run, env);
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

/**
 * Generic completion through the same five-bot hierarchy and credential
 * rules as `reviewWithHierarchy`: the first leg whose reply passes validation
 * wins, a sticky session tries its winning leg first, and a failed round
 * names every leg. `ULTRATHINK_REVIEW_HIERARCHY=off` or `museOnly` pins Muse.
 * `timeoutMs` bounds the whole chain, not each leg: every leg runs under the
 * budget still left, and once it is spent the remaining legs are skipped.
 */
export async function completeWithHierarchy(
	input: HierarchyCompletionInput,
): Promise<HierarchyCompletionOutcome> {
	const run = input.run ?? defaultRun;
	const env = input.env ?? process.env;
	const allLegs: readonly HierarchyLeg[] =
		hierarchyEnabled(env) && !input.museOnly ? REVIEW_HIERARCHY_LEGS : ["muse"];
	const sticky = input.session?.leg;
	const order: readonly HierarchyLeg[] =
		sticky && allLegs.includes(sticky)
			? [sticky, ...allLegs.filter((leg) => leg !== sticky)]
			: allLegs;
	const deadline = Date.now() + input.timeoutMs;
	const failures: string[] = [];
	for (const leg of order) {
		const skipped = skipReason(leg, env);
		if (skipped) {
			failures.push(`${leg}: skipped (${skipped})`);
			continue;
		}
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			failures.push(`${leg}: skipped (stage timeout of ${input.timeoutMs}ms spent)`);
			continue;
		}
		const signal = AbortSignal.timeout(remainingMs);
		try {
			let model: string;
			let signalSource: string;
			let text: string;
			if (leg === "muse") {
				text = await input.muse(remainingMs)(input.system, input.user, signal);
				model = MUSE_REVIEW_MODEL;
				signalSource = LEG_SIGNAL_SOURCE.muse;
			} else {
				model = modelForLeg(leg, input, env);
				const legContext = { ...input, timeoutMs: remainingMs };
				const completer = completerForLeg(leg, model, legContext, run, env);
				text = await completer(input.system, input.user, signal);
				signalSource = LEG_SIGNAL_SOURCE[leg];
			}
			const invalid = input.validate?.(text);
			if (invalid !== undefined) throw new Error(invalid);
			if (input.session) input.session.leg = leg;
			return { ok: true, leg, model, signalSource, text };
		} catch (error) {
			failures.push(
				`${leg}: ${shortError(error instanceof Error ? error.message : String(error), 160)}`,
			);
		}
	}
	if (input.session) input.session.leg = undefined;
	return {
		ok: false,
		error: shortError(`all hierarchy legs failed: ${failures.join("; ")}`, 600),
	};
}
