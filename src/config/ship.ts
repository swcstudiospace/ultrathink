// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { isOpenRouterModelId } from "../muse/types.ts";
import {
	GREPTILE_MAX_SCORE,
	JUDGE_MODES,
	type JudgeMode,
	MERGE_METHODS,
	REVIEWERS,
	type ShipConfig,
} from "../ship/types.ts";
import { parseShipStageToggles, SHIP_STAGE_KEYS } from "../ship/stage-toggles.ts";
import { positiveInt } from "./fields.ts";

/** Absent keeps the lower layer's reviewer; any value outside REVIEWERS is a config error, not a silent fallback. */
function reviewerField(value: unknown, fallback: ShipConfig["reviewer"]): ShipConfig["reviewer"] {
	if (value === undefined) return fallback;
	if ((REVIEWERS as readonly string[]).includes(value as string))
		return value as ShipConfig["reviewer"];
	throw new Error(
		`ship.reviewer must be one of ${REVIEWERS.map((r) => JSON.stringify(r)).join(", ")}, got ${JSON.stringify(value)}`,
	);
}

/** Absent keeps the lower layer's driver-score gate mode; any other value is a config error, not a silent fallback. */
function driverScoreGateField(
	value: unknown,
	fallback: ShipConfig["driverScoreGate"],
): ShipConfig["driverScoreGate"] {
	if (value === undefined) return fallback;
	if (value === "gate" || value === "shadow") return value;
	throw new Error(`ship.driverScoreGate must be "gate" or "shadow", got ${JSON.stringify(value)}`);
}

/** Absent keeps the lower layer's OpenRouter model; a value outside the OpenRouter id grammar is a config error, not a silent fallback. */
function openrouterModelField(value: unknown, fallback: string): string {
	if (value === undefined) return fallback;
	const trimmed = typeof value === "string" ? value.trim() : "";
	if (isOpenRouterModelId(trimmed)) return trimmed;
	throw new Error(
		`ship.openrouterModel must be an OpenRouter model id (<vendor/model>[:variant]), got ${JSON.stringify(value)}`,
	);
}

/** Absent keeps the lower layer's budget; a value that is not a non-negative integer is a config error, not a silent fallback - a spend cap must never be typo'd into existence or away. */
function claudeApiBudgetTokensField(value: unknown, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
	throw new Error(
		`ship.claudeApiBudgetTokens must be a non-negative integer (0 = the Claude API leg is inert), got ${JSON.stringify(value)}`,
	);
}

export function mergeShip(
	ship: Record<string, unknown> | undefined,
	defaults: ShipConfig,
): ShipConfig {
	if (!ship) return defaults;
	const skills =
		Array.isArray(ship.skills) && ship.skills.every((s) => typeof s === "string" && s.trim())
			? (ship.skills as string[]).map((s) => s.trim())
			: defaults.skills;
	const owners = Array.isArray(ship.owners)
		? [
				...new Set(
					ship.owners
						.filter((owner): owner is string => typeof owner === "string")
						.map((owner) => owner.trim())
						.filter((owner) => owner !== ""),
				),
			]
		: defaults.owners;
	const parsedStages = parseShipStageToggles(ship.stages, defaults.stages);
	return {
		enabled: typeof ship.enabled === "boolean" ? ship.enabled : defaults.enabled,
		autoMerge: typeof ship.autoMerge === "boolean" ? ship.autoMerge : defaults.autoMerge,
		skills,
		owners,
		minScore:
			typeof ship.minScore === "number" &&
			Number.isFinite(ship.minScore) &&
			ship.minScore >= 1 &&
			ship.minScore <= GREPTILE_MAX_SCORE
				? ship.minScore
				: defaults.minScore,
		requireNoComments:
			typeof ship.requireNoComments === "boolean"
				? ship.requireNoComments
				: defaults.requireNoComments,
		maxRounds: positiveInt(ship.maxRounds, defaults.maxRounds),
		mergeMethod: MERGE_METHODS.includes(ship.mergeMethod as ShipConfig["mergeMethod"])
			? (ship.mergeMethod as ShipConfig["mergeMethod"])
			: defaults.mergeMethod,
		deleteBranch:
			typeof ship.deleteBranch === "boolean" ? ship.deleteBranch : defaults.deleteBranch,
		greptileOrganization:
			typeof ship.greptileOrganization === "string"
				? ship.greptileOrganization.trim()
				: defaults.greptileOrganization,
		reviewTimeoutMs: positiveInt(ship.reviewTimeoutMs, defaults.reviewTimeoutMs),
		pollMs: positiveInt(ship.pollMs, defaults.pollMs),
		waitMs: positiveInt(ship.waitMs, defaults.waitMs),
		reviewRetries:
			typeof ship.reviewRetries === "number" &&
			Number.isFinite(ship.reviewRetries) &&
			ship.reviewRetries >= 0
				? Math.floor(ship.reviewRetries)
				: defaults.reviewRetries,
		mergeTimeoutMs: positiveInt(ship.mergeTimeoutMs, defaults.mergeTimeoutMs),
		judge: JUDGE_MODES.includes(ship.judge as JudgeMode)
			? (ship.judge as JudgeMode)
			: defaults.judge,
		reviewer: reviewerField(ship.reviewer, defaults.reviewer),
		openrouterModel: openrouterModelField(ship.openrouterModel, defaults.openrouterModel),
		claudeApiBudgetTokens: claudeApiBudgetTokensField(
			ship.claudeApiBudgetTokens,
			defaults.claudeApiBudgetTokens,
		),
		driverScoreGate: driverScoreGateField(ship.driverScoreGate, defaults.driverScoreGate),
		stages: Object.keys(parsedStages).length > 0 ? parsedStages : defaults.stages,
	};
}

/**
 * Project layers are repository-controlled, so they may only tighten these sections (default-deny, K5). Each helper
 * lets a project move a key toward the safer side and nothing else. `ship.greptileOrganization` is the one other key a
 * project file fills: only where no earlier file sets it. It names an organization the user's own Greptile account
 * already belongs to, and the repository's code goes to Greptile for review either way. Notion and Linear are user-only
 * (see `mergeConfig`). Think is user-only. `ship.owners` and `ship.openrouterModel` are user-only, so the base value
 * passes through unchanged: a repository must never redirect the hierarchy reviewer's OpenRouter bot to its own model.
 * `ship.driverScoreGate` is likewise user-only: a project layer must never demote the merge gate back to
 * shadow mode (judging the reviewer's self-assessed score), so the base value passes through unchanged here too.
 */
export function tightenShip(
	ship: Record<string, unknown> | undefined,
	base: ShipConfig,
): ShipConfig {
	if (!ship) return base;
	const minScore = ship.minScore;
	const projectStages = parseShipStageToggles(ship.stages, base.stages);
	const tightenedStages = { ...(base.stages ?? {}) };
	let stagesChanged = false;
	for (const stageKey of SHIP_STAGE_KEYS) {
		if (projectStages[stageKey] === false && tightenedStages[stageKey] !== false) {
			tightenedStages[stageKey] = false;
			stagesChanged = true;
		}
	}
	return {
		...base,
		// User-only, named explicitly (not just via the spread): a project
		// layer must never demote the gate to shadow mode.
		driverScoreGate: base.driverScoreGate,
		// User-only, like the OpenRouter model: a project layer must never
		// raise (or invent) the metered Claude API leg's spend cap.
		claudeApiBudgetTokens: base.claudeApiBudgetTokens,
		enabled: ship.enabled === false ? false : base.enabled,
		autoMerge: ship.autoMerge === false ? false : base.autoMerge,
		deleteBranch: ship.deleteBranch === false ? false : base.deleteBranch,
		greptileOrganization:
			base.greptileOrganization || typeof ship.greptileOrganization !== "string"
				? base.greptileOrganization
				: ship.greptileOrganization.trim(),
		minScore:
			typeof minScore === "number" &&
			Number.isFinite(minScore) &&
			minScore > base.minScore &&
			minScore <= GREPTILE_MAX_SCORE
				? minScore
				: base.minScore,
		stages: stagesChanged ? tightenedStages : base.stages,
	};
}
