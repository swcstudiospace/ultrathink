// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { ROUTE_DEFAULT_MODELS } from "../route-defaults.ts";

/** The Muse route default (`ROUTE_DEFAULT_MODELS.muse`); `DEFAULT_MUSE_CONFIG.model` references it. */
export const MUSE_MODEL_DEFAULT = ROUTE_DEFAULT_MODELS.muse;

/** Review-route default model (Spark 1.3 Contributor, owner directive 2026-12-08: the review voice is Spark only). Review-only: the planning default `MUSE_MODEL_DEFAULT` above is untouched. */
export const REVIEW_MODEL_DEFAULT = "muse-spark-1.3-contributor";

/** Review-route fallback model used only after the primary's transport retries are exhausted. */
export const REVIEW_MODEL_FALLBACK = "muse-spark-1.3-contributor";

/** Allowlist of Muse model ids a review run may select; anything else fails closed in `resolveReviewModels`. */
const REVIEW_MODELS = [
	"muse-wonder-1.0",
	"muse-wonder-full-1.0",
	"muse-ember-1.0",
	"muse-spark-1.3",
	"muse-spark-1.3-contributor",
	"muse-spark-1.2",
] as const;

type ReviewModel = (typeof REVIEW_MODELS)[number];

/** Whether `value` is an allowed review model id; the check is exact, so callers trim first. */
export function isReviewModel(value: unknown): boolean {
	return typeof value === "string" && (REVIEW_MODELS as readonly string[]).includes(value);
}

/** A review model env value outside `REVIEW_MODELS`; thrown so an unknown model can never silently run. */
export class UnknownReviewModelError extends Error {
	/** Env variable that carried the rejected value. */
	readonly variable: string;
	/** The rejected (trimmed) value. */
	readonly value: string;

	constructor(variable: string, value: string) {
		super(
			`${variable}: unknown review model ${JSON.stringify(value)} (allowed: ${REVIEW_MODELS.join(", ")})`,
		);
		this.name = "UnknownReviewModelError";
		this.variable = variable;
		this.value = value;
	}
}

export interface ResolvedReviewModels {
	/** Primary review model id (allowlisted). */
	model: ReviewModel;
	/** Fallback review model id, when one is configured and differs from the primary. */
	fallbackModel?: ReviewModel;
}

function reviewModelFrom(variable: string, raw: string | undefined): ReviewModel | undefined {
	const value = raw?.trim();
	if (value === undefined || value === "") return undefined;
	if (!(REVIEW_MODELS as readonly string[]).includes(value)) {
		throw new UnknownReviewModelError(variable, value);
	}
	return value as ReviewModel;
}

/**
 * Resolves the review models from `ULTRATHINK_REVIEW_MODEL` / `ULTRATHINK_REVIEW_FALLBACK_MODEL`
 * (trimmed). An unset or blank primary defaults to `REVIEW_MODEL_DEFAULT`; an explicitly blank
 * fallback disables the fallback, an unset fallback defaults to `REVIEW_MODEL_FALLBACK`, and a
 * fallback equal to the primary is dropped. A non-allowlisted value in either variable throws
 * `UnknownReviewModelError` (fail closed: callers turn it into a neutral skip, never a run).
 */
export function resolveReviewModels(
	env: Record<string, string | undefined> = process.env,
): ResolvedReviewModels {
	const model =
		reviewModelFrom("ULTRATHINK_REVIEW_MODEL", env.ULTRATHINK_REVIEW_MODEL) ?? REVIEW_MODEL_DEFAULT;
	const fallbackRaw = env.ULTRATHINK_REVIEW_FALLBACK_MODEL;
	const fallback =
		fallbackRaw !== undefined && fallbackRaw.trim() === ""
			? undefined
			: (reviewModelFrom("ULTRATHINK_REVIEW_FALLBACK_MODEL", fallbackRaw) ?? REVIEW_MODEL_FALLBACK);
	return fallback === undefined || fallback === model
		? { model }
		: { model, fallbackModel: fallback };
}

/**
 * Applies a per-request model selection over the server models from `resolveReviewModels`.
 * A requested primary replaces the server primary and a requested fallback replaces the
 * server fallback; a fallback equal to the effective primary is dropped. A requested value
 * outside `REVIEW_MODELS` (after trimming) throws `UnknownReviewModelError` naming the
 * field, so the request never silently runs on a different model.
 */
export function resolveEffectiveReviewModels(
	server: ResolvedReviewModels,
	requested?: { model?: string; fallbackModel?: string },
): ResolvedReviewModels {
	const requestedModel = (field: "model" | "fallbackModel", raw: string): ReviewModel => {
		const value = raw.trim();
		if (!isReviewModel(value)) throw new UnknownReviewModelError(field, value);
		return value as ReviewModel;
	};
	const requestedPrimary = requested?.model;
	const model =
		requestedPrimary === undefined ? server.model : requestedModel("model", requestedPrimary);
	const requestedFallback = requested?.fallbackModel;
	const fallback =
		requestedFallback === undefined
			? server.fallbackModel
			: requestedModel("fallbackModel", requestedFallback);
	return fallback === undefined || fallback === model
		? { model }
		: { model, fallbackModel: fallback };
}

export const MUSE_EFFORTS = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
] as const;

export type MuseEffort = (typeof MUSE_EFFORTS)[number];

export interface MuseConfig {
	/** `muse` binary used for headless completions. */
	bin: string;
	/**
	 * Model id for the uplift and thinking calls; defaults to `ROUTE_DEFAULT_MODELS.muse`
	 * (`muse-spark-1.3-contributor`). Any non-empty string is accepted (Ember-ready, no
	 * allowlist); empty inherits the CLI session default (the completer omits `--model`).
	 */
	model: string;
	/** Meta reasoning effort for child calls. */
	reasoningEffort: MuseEffort;
	/** Per-call timeout for one headless completion. Default 300000 ms, matching the Claude route; 0 = no timer (explicit opt-out). */
	callTimeoutMs: number;
}

export const DEFAULT_MUSE_CONFIG: MuseConfig = {
	bin: "muse",
	model: MUSE_MODEL_DEFAULT,
	reasoningEffort: "high",
	callTimeoutMs: 300_000,
};
