// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Per-repository review config (`.ultrathink/review.json`), read from the *base* branch only - a PR
 * head can never weaken its own gate by editing config in the change under review. A repo config may
 * only lower bounds or opt out: `maxRounds` is capped at the server ceiling and `modeCeiling` can
 * only hold the ladder down, never raise it past the server mode.
 */
import { isReviewModel } from "../../src/muse/types.ts";
import { REVIEW_MODES, type ReviewMode } from "./types.ts";

/** Config key for the per-repository review file; always read at the PR base ref, never at head. */
export const REPO_CONFIG_PATH = ".ultrathink/review.json";

/**
 * Server budget ceilings (Phase 178 defaults). The control plane loads them from
 * `ULTRATHINK_REVIEW_MAX_ROUNDS` (10), `ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR` (100) and
 * `ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_DAY` (500) in `config.ts`; a repo config may only
 * tighten below them, never loosen above them.
 */
export interface ServerBudgets {
	maxRounds: number;
	maxInvocationsPerPr: number;
	maxInvocationsPerDay: number;
}

export const SERVER_BUDGET_DEFAULTS: ServerBudgets = {
	maxRounds: 10,
	maxInvocationsPerPr: 100,
	maxInvocationsPerDay: 500,
};

/** Legacy round bound kept for the no-file default; the live ceiling comes from `ceilings`. */
const MAX_ROUNDS_CEILING = 3;
const MAX_SENSITIVE_GLOBS = 50;
const MAX_REQUIRED_CHECKS = 50;

export class RepoConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RepoConfigError";
	}
}

export interface RepoReviewConfig {
	enabled: boolean;
	maxRounds: number;
	/** Caps review/fix invocations for one PR; never above the server ceiling. */
	maxInvocationsPerPr: number;
	/** Caps review/fix invocations for one day; never above the server ceiling. */
	maxInvocationsPerDay: number;
	sensitiveGlobs: string[];
	modeCeiling?: ReviewMode;
	/**
	 * Primary review model id. Model keys select among server-allowed models only and cannot
	 * introduce a model, so the tighten-only direction is preserved; absent lets server
	 * resolution decide.
	 */
	model?: string;
	/** Fallback review model id, from the same allowlist; dropped when equal to `model`. */
	fallbackModel?: string;
	/** Argv (never a shell string) run in the sandbox after a patch; from the base branch only. */
	testCommand?: string[];
	/** Check runs that must be green; from the base branch only. Empty means none required. */
	requiredChecks: string[];
}

/**
 * The config an unconfigured repository gets: review on, legacy round bound, server-ceiling
 * invocation budgets (no extra tightening), no sensitive globs, no required checks. Every bound
 * sits at or below `SERVER_BUDGET_DEFAULTS`, so the tighten-only direction holds by default.
 */
export const DEFAULT_REPO_CONFIG: RepoReviewConfig = {
	enabled: true,
	maxRounds: MAX_ROUNDS_CEILING,
	maxInvocationsPerPr: SERVER_BUDGET_DEFAULTS.maxInvocationsPerPr,
	maxInvocationsPerDay: SERVER_BUDGET_DEFAULTS.maxInvocationsPerDay,
	sensitiveGlobs: [],
	requiredChecks: [],
};

const REPO_CONFIG_KEYS: Record<string, true> = {
	enabled: true,
	maxRounds: true,
	maxInvocationsPerPr: true,
	maxInvocationsPerDay: true,
	sensitiveGlobs: true,
	modeCeiling: true,
	model: true,
	fallbackModel: true,
	testCommand: true,
	requiredChecks: true,
};
/**
 * Strictly parses one repo config file. `null` (no file at the base ref) is the default config.
 * Unknown keys, wrong types, and over-ceiling bounds throw - a malformed base config is a human
 * problem to surface, never a reason to silently review with invented settings.
 *
 * `ceilings` is the live server budget (defaults to `SERVER_BUDGET_DEFAULTS`, the same values
 * `config.ts` loads from the environment). Every numeric repo bound must sit at or below its
 * ceiling: the repo may only tighten, never loosen. Callers holding live server budgets run
 * `assertRepoBudgetsTighten` against the operator-configured values.
 */
export function parseRepoConfig(
	text: string | null,
	ceilings: ServerBudgets = SERVER_BUDGET_DEFAULTS,
): RepoReviewConfig {
	if (text === null) return { ...DEFAULT_REPO_CONFIG, sensitiveGlobs: [], requiredChecks: [] };
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new RepoConfigError("repo review config is not JSON");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new RepoConfigError("repo review config is not a JSON object");
	}
	const record = value as Record<string, unknown>;
	const unknownKey = Object.keys(record).find((key) => !REPO_CONFIG_KEYS[key]);
	if (unknownKey !== undefined) {
		throw new RepoConfigError(`repo review config has unknown key "${unknownKey}"`);
	}
	if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
		throw new RepoConfigError("repo review config enabled is not a boolean");
	}
	if (
		record.maxRounds !== undefined &&
		(typeof record.maxRounds !== "number" ||
			!Number.isInteger(record.maxRounds) ||
			record.maxRounds < 0 ||
			record.maxRounds > ceilings.maxRounds)
	) {
		throw new RepoConfigError(
			`repo review config maxRounds must be an integer from 0 to ${ceilings.maxRounds}`,
		);
	}
	if (
		record.maxInvocationsPerPr !== undefined &&
		(typeof record.maxInvocationsPerPr !== "number" ||
			!Number.isInteger(record.maxInvocationsPerPr) ||
			record.maxInvocationsPerPr < 0 ||
			record.maxInvocationsPerPr > ceilings.maxInvocationsPerPr)
	) {
		throw new RepoConfigError(
			`repo review config maxInvocationsPerPr must be an integer from 0 to ${ceilings.maxInvocationsPerPr}`,
		);
	}
	if (
		record.maxInvocationsPerDay !== undefined &&
		(typeof record.maxInvocationsPerDay !== "number" ||
			!Number.isInteger(record.maxInvocationsPerDay) ||
			record.maxInvocationsPerDay < 0 ||
			record.maxInvocationsPerDay > ceilings.maxInvocationsPerDay)
	) {
		throw new RepoConfigError(
			`repo review config maxInvocationsPerDay must be an integer from 0 to ${ceilings.maxInvocationsPerDay}`,
		);
	}
	if (
		record.sensitiveGlobs !== undefined &&
		(!Array.isArray(record.sensitiveGlobs) ||
			record.sensitiveGlobs.length > MAX_SENSITIVE_GLOBS ||
			!record.sensitiveGlobs.every((glob) => typeof glob === "string" && glob.trim().length > 0))
	) {
		throw new RepoConfigError(
			`repo review config sensitiveGlobs must be at most ${MAX_SENSITIVE_GLOBS} non-empty strings`,
		);
	}
	if (
		record.modeCeiling !== undefined &&
		!(REVIEW_MODES as readonly string[]).includes(record.modeCeiling as string)
	) {
		throw new RepoConfigError(
			`repo review config modeCeiling must be one of ${REVIEW_MODES.join("|")}`,
		);
	}
	if (
		record.model !== undefined &&
		(typeof record.model !== "string" || !isReviewModel(record.model.trim()))
	) {
		throw new RepoConfigError("repo review config model must be an allowed review model");
	}
	if (
		record.fallbackModel !== undefined &&
		(typeof record.fallbackModel !== "string" || !isReviewModel(record.fallbackModel.trim()))
	) {
		throw new RepoConfigError("repo review config fallbackModel must be an allowed review model");
	}
	if (
		record.testCommand !== undefined &&
		(!Array.isArray(record.testCommand) ||
			record.testCommand.length === 0 ||
			record.testCommand.length > 16 ||
			!record.testCommand.every((part) => typeof part === "string" && part.length > 0))
	) {
		throw new RepoConfigError("repo review config testCommand must be 1 to 16 non-empty strings");
	}
	if (
		record.requiredChecks !== undefined &&
		(!Array.isArray(record.requiredChecks) ||
			record.requiredChecks.length > MAX_REQUIRED_CHECKS ||
			!record.requiredChecks.every(
				(check) => typeof check === "string" && check.trim().length > 0 && check.length <= 255,
			))
	) {
		throw new RepoConfigError(
			`repo review config requiredChecks must be at most ${MAX_REQUIRED_CHECKS} non-empty strings`,
		);
	}
	const model = record.model === undefined ? undefined : (record.model as string).trim();
	const fallbackModel =
		record.fallbackModel === undefined ? undefined : (record.fallbackModel as string).trim();
	const parsed: RepoReviewConfig = {
		enabled: record.enabled ?? DEFAULT_REPO_CONFIG.enabled,
		maxRounds: record.maxRounds ?? DEFAULT_REPO_CONFIG.maxRounds,
		maxInvocationsPerPr:
			(record.maxInvocationsPerPr as number | undefined) ?? DEFAULT_REPO_CONFIG.maxInvocationsPerPr,
		maxInvocationsPerDay:
			(record.maxInvocationsPerDay as number | undefined) ??
			DEFAULT_REPO_CONFIG.maxInvocationsPerDay,
		sensitiveGlobs: [...((record.sensitiveGlobs as string[] | undefined) ?? [])],
		requiredChecks: [...((record.requiredChecks as string[] | undefined) ?? [])],
		...(record.testCommand !== undefined
			? { testCommand: [...(record.testCommand as string[])] }
			: {}),
		...(record.modeCeiling !== undefined ? { modeCeiling: record.modeCeiling as ReviewMode } : {}),
		...(model !== undefined ? { model } : {}),
		...(fallbackModel !== undefined && fallbackModel !== model ? { fallbackModel } : {}),
	};
	assertRepoBudgetsTighten(parsed, ceilings);
	return parsed;
}

/** The lower of the server mode and the repo ceiling, by ladder position. */
export function effectiveMode(serverMode: ReviewMode, repoConfig: RepoReviewConfig): ReviewMode {
	if (!repoConfig.enabled) return "off";
	if (repoConfig.modeCeiling === undefined) return serverMode;
	return REVIEW_MODES.indexOf(repoConfig.modeCeiling) < REVIEW_MODES.indexOf(serverMode)
		? repoConfig.modeCeiling
		: serverMode;
}

/**
 * Enforces the tighten-only direction against the live server budgets: every numeric repo bound
 * must sit at or below its ceiling. The mode ladder needs no check here - `effectiveMode`
 * clamps it by construction. Throws `RepoConfigError` naming the offending key, never a value.
 */
export function assertRepoBudgetsTighten(repo: RepoReviewConfig, ceilings: ServerBudgets): void {
	if (repo.maxRounds > ceilings.maxRounds) {
		throw new RepoConfigError(
			`repo review config maxRounds loosens the server ceiling of ${ceilings.maxRounds}`,
		);
	}
	if (repo.maxInvocationsPerPr > ceilings.maxInvocationsPerPr) {
		throw new RepoConfigError(
			`repo review config maxInvocationsPerPr loosens the server ceiling of ${ceilings.maxInvocationsPerPr}`,
		);
	}
	if (repo.maxInvocationsPerDay > ceilings.maxInvocationsPerDay) {
		throw new RepoConfigError(
			`repo review config maxInvocationsPerDay loosens the server ceiling of ${ceilings.maxInvocationsPerDay}`,
		);
	}
}

/** Minimal read seam for the base-branch-only loader: a path plus an explicit base ref. */
export interface BaseRefReader {
	readRepoFile(path: string, ref: string): Promise<string | null>;
}

/**
 * Loads the repo config pinned to the PR base ref. The base ref is required and is the only ref
 * ever passed to the reader, so a PR head can never weaken its own gate by editing the config
 * under review. An empty base ref throws instead of guessing. `null` (no file at the base ref)
 * is the default config.
 */
export async function loadRepoConfigFromBase(
	reader: BaseRefReader,
	baseRef: string,
	ceilings: ServerBudgets = SERVER_BUDGET_DEFAULTS,
): Promise<RepoReviewConfig> {
	const ref = baseRef.trim();
	if (!ref) {
		throw new RepoConfigError("repo review config requires a base ref; refusing to read at head");
	}
	const text = await reader.readRepoFile(REPO_CONFIG_PATH, ref);
	return parseRepoConfig(text, ceilings);
}
