// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Per-repository review config (`.ultrathink/review.json`), read from the *base* branch only - a PR
 * head can never weaken its own gate by editing config in the change under review. A repo config may
 * only lower bounds or opt out: `maxRounds` is capped at the server ceiling and `modeCeiling` can
 * only hold the ladder down, never raise it past the server mode.
 */
import { REVIEW_MODES, type ReviewMode } from "./types.ts";

/** Server ceiling for fix rounds; repo config may lower it, never raise it. */
const MAX_ROUNDS_CEILING = 3;
const MAX_SENSITIVE_GLOBS = 50;

export class RepoConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RepoConfigError";
	}
}

export interface RepoReviewConfig {
	enabled: boolean;
	maxRounds: number;
	sensitiveGlobs: string[];
	modeCeiling?: ReviewMode;
	/** Argv (never a shell string) run in the sandbox after a patch; from the base branch only. */
	testCommand?: string[];
}

/** The config an unconfigured repository gets: review on, default bounds, no sensitive globs. */
export const DEFAULT_REPO_CONFIG: RepoReviewConfig = {
	enabled: true,
	maxRounds: MAX_ROUNDS_CEILING,
	sensitiveGlobs: [],
};

const REPO_CONFIG_KEYS: Record<string, true> = {
	enabled: true,
	maxRounds: true,
	sensitiveGlobs: true,
	modeCeiling: true,
	testCommand: true,
};

/**
 * Strictly parses one repo config file. `null` (no file at the base ref) is the default config.
 * Unknown keys, wrong types, and over-ceiling bounds throw - a malformed base config is a human
 * problem to surface, never a reason to silently review with invented settings.
 */
export function parseRepoConfig(text: string | null): RepoReviewConfig {
	if (text === null) return { ...DEFAULT_REPO_CONFIG, sensitiveGlobs: [] };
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
			record.maxRounds > MAX_ROUNDS_CEILING)
	) {
		throw new RepoConfigError(
			`repo review config maxRounds must be an integer from 0 to ${MAX_ROUNDS_CEILING}`,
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
		record.testCommand !== undefined &&
		(!Array.isArray(record.testCommand) ||
			record.testCommand.length === 0 ||
			record.testCommand.length > 16 ||
			!record.testCommand.every((part) => typeof part === "string" && part.length > 0))
	) {
		throw new RepoConfigError("repo review config testCommand must be 1 to 16 non-empty strings");
	}
	return {
		enabled: record.enabled ?? DEFAULT_REPO_CONFIG.enabled,
		maxRounds: record.maxRounds ?? DEFAULT_REPO_CONFIG.maxRounds,
		sensitiveGlobs: [...((record.sensitiveGlobs as string[] | undefined) ?? [])],
		...(record.testCommand !== undefined
			? { testCommand: [...(record.testCommand as string[])] }
			: {}),
		...(record.modeCeiling !== undefined ? { modeCeiling: record.modeCeiling as ReviewMode } : {}),
	};
}

/** The lower of the server mode and the repo ceiling, by ladder position. */
export function effectiveMode(serverMode: ReviewMode, repoConfig: RepoReviewConfig): ReviewMode {
	if (!repoConfig.enabled) return "off";
	if (repoConfig.modeCeiling === undefined) return serverMode;
	return REVIEW_MODES.indexOf(repoConfig.modeCeiling) < REVIEW_MODES.indexOf(serverMode)
		? repoConfig.modeCeiling
		: serverMode;
}
