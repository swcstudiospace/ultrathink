// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * The Muse config default model.
 *
 * There is no pinned default (Phase 168, owner HITL 2026-12-10): empty means
 * the completer omits `--model`, so the Muse CLI session itself answers — on
 * a Muse host that draws the Muse provider-pool (Wonder) usage, and the
 * legacy muse route under Omp likewise follows the CLI session instead of a
 * hard-coded Spark pin. An explicit `muse.model` config value still wins.
 * `ROUTE_DEFAULT_MODELS.muse` (Spark) remains only the legacy headless
 * inference-route/tier source in `src/route-defaults.ts`.
 */
export const MUSE_MODEL_DEFAULT = "";

/**
 * Recommended OpenRouter review option while the Muse subscription has no
 * usage (Phase 168). This is an explicit selection only — never a default:
 * select it with `ULTRATHINK_REVIEW_MODEL=openrouter:meta/muse-ember-1.1:free`
 * (the bare id `meta/muse-ember-1.1:free` also resolves to the OpenRouter
 * provider). Runs go through `src/review/openrouter.ts`, never the muse CLI.
 */
export const OPENROUTER_REVIEW_MODEL = "meta/muse-ember-1.1:free";

/** Transport a resolved review selection runs on. */
export type ReviewProvider = "muse" | "openrouter";

/** Prefix that selects the OpenRouter review transport explicitly. */
export const OPENROUTER_REVIEW_PREFIX = "openrouter:";

/** Allowlist of Muse model ids a review run may select; anything else fails closed in `resolveReviewModels` (OpenRouter ids resolve separately, see below). */
const REVIEW_MODELS = [
	"muse-wonder-1.0",
	"muse-wonder-full-1.0",
	"muse-ember-1.1",
	"muse-ember-1.0",
	"muse-spark-1.3",
	"muse-spark-1.3-contributor",
	"muse-spark-1.2",
] as const;

type ReviewModel = (typeof REVIEW_MODELS)[number];

/** Whether `value` is an allowed Muse review model id; the check is exact, so callers trim first. */
export function isReviewModel(value: unknown): boolean {
	return typeof value === "string" && (REVIEW_MODELS as readonly string[]).includes(value);
}

/**
 * OpenRouter model id shape: slash-separated vendor/model segments (the
 * `:free` variant suffix rides on the last segment). Anything else under the
 * `openrouter:` prefix — or bare, see `parseReviewModelValue` — fails closed.
 */
const OPENROUTER_ID_PATTERN =
	/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)+(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

/** Whether `value` is a syntactically valid OpenRouter model id (`<vendor>/<model>[:variant]`). */
export function isOpenRouterModelId(value: unknown): boolean {
	return typeof value === "string" && OPENROUTER_ID_PATTERN.test(value);
}

/** A review model env value outside the allowlist / OpenRouter grammar; thrown so an unknown model can never silently run. */
export class UnknownReviewModelError extends Error {
	/** Env variable that carried the rejected value. */
	readonly variable: string;
	/** The rejected (trimmed) value. */
	readonly value: string;

	constructor(variable: string, value: string) {
		super(
			`${variable}: unknown review model ${JSON.stringify(value)} (allowed: ${REVIEW_MODELS.join(", ")}, ${OPENROUTER_REVIEW_PREFIX}<vendor/model>, or a bare <vendor/model> OpenRouter id)`,
		);
		this.name = "UnknownReviewModelError";
		this.variable = variable;
		this.value = value;
	}
}

/** One parsed review-model selection: transport plus the pinned id. */
interface ParsedReviewModel {
	provider: ReviewProvider;
	model: string;
}

/**
 * Parses one raw selection value. Blank/unset returns `undefined` (no pin:
 * the session default answers). `openrouter:<id>` and bare ids containing
 * `/` resolve to the OpenRouter provider; allowlisted `muse-*` ids resolve
 * pinned on the Muse provider; anything else throws (fail closed).
 */
function parseReviewModelValue(
	variable: string,
	raw: string | undefined,
): ParsedReviewModel | undefined {
	const value = raw?.trim();
	if (value === undefined || value === "") return undefined;
	if (value.startsWith(OPENROUTER_REVIEW_PREFIX)) {
		const model = value.slice(OPENROUTER_REVIEW_PREFIX.length).trim();
		if (!isOpenRouterModelId(model)) throw new UnknownReviewModelError(variable, value);
		return { provider: "openrouter", model };
	}
	if (value.includes("/")) {
		if (!isOpenRouterModelId(value)) throw new UnknownReviewModelError(variable, value);
		return { provider: "openrouter", model: value };
	}
	if ((REVIEW_MODELS as readonly string[]).includes(value)) {
		return { provider: "muse", model: value as ReviewModel };
	}
	throw new UnknownReviewModelError(variable, value);
}

export interface ResolvedReviewModels {
	/** Primary review transport. */
	provider: ReviewProvider;
	/**
	 * Primary review model id, with the codebase-wide no-pin sentinel:
	 * `""` on the `muse` provider means the Muse CLI session answers
	 * (session/provider-pool usage, no `--model` pin). On the `openrouter`
	 * provider this is always the OpenRouter model id.
	 */
	model: string;
	/** Fallback review transport, when a distinct fallback is configured. */
	fallbackProvider?: ReviewProvider;
	/** Fallback review model id, when one is configured and differs from the primary. */
	fallbackModel?: string;
}

/**
 * Resolves the review models from `ULTRATHINK_REVIEW_MODEL` /
 * `ULTRATHINK_REVIEW_FALLBACK_MODEL` (trimmed). There is no model default
 * (Phase 168): an unset or blank primary resolves to the Muse transport
 * with `model: ""` — the session model answers. An unset or explicitly
 * blank fallback disables the fallback (selecting no model is the default,
 * so a distinct fallback exists only when one is explicitly configured). A
 * non-allowlisted, non-OpenRouter value in either variable throws
 * `UnknownReviewModelError` (fail closed: callers turn it into a neutral
 * skip, never a run).
 */
export function resolveReviewModels(
	env: Record<string, string | undefined> = process.env,
): ResolvedReviewModels {
	const primary = parseReviewModelValue("ULTRATHINK_REVIEW_MODEL", env.ULTRATHINK_REVIEW_MODEL);
	const provider = primary?.provider ?? "muse";
	const model = primary?.model ?? "";
	const fallback = parseReviewModelValue(
		"ULTRATHINK_REVIEW_FALLBACK_MODEL",
		env.ULTRATHINK_REVIEW_FALLBACK_MODEL,
	);
	if (fallback === undefined || (fallback.provider === provider && fallback.model === model)) {
		return { provider, model };
	}
	return { provider, model, fallbackProvider: fallback.provider, fallbackModel: fallback.model };
}

/**
 * Applies a per-request model selection over the server models from `resolveReviewModels`.
 * A requested primary replaces the server primary and a requested fallback replaces the
 * server fallback; a fallback equal to the effective primary is dropped. A requested value
 * outside the Muse allowlist and the OpenRouter grammar (after trimming; a blank
 * requested value is invalid, not "no pin") throws `UnknownReviewModelError` naming the
 * field, so the request never silently runs on a different model.
 */
export function resolveEffectiveReviewModels(
	server: ResolvedReviewModels,
	requested?: { model?: string; fallbackModel?: string },
): ResolvedReviewModels {
	const requestedSelection = (field: "model" | "fallbackModel", raw: string): ParsedReviewModel => {
		const parsed = parseReviewModelValue(field, raw);
		if (parsed === undefined) throw new UnknownReviewModelError(field, raw.trim());
		return parsed;
	};
	const primary: ParsedReviewModel =
		requested?.model === undefined
			? { provider: server.provider, model: server.model }
			: requestedSelection("model", requested.model);
	const fallback: ParsedReviewModel | undefined =
		requested?.fallbackModel === undefined
			? server.fallbackModel === undefined
				? undefined
				: { provider: server.fallbackProvider ?? "muse", model: server.fallbackModel }
			: requestedSelection("fallbackModel", requested.fallbackModel);
	const base: ResolvedReviewModels = { provider: primary.provider, model: primary.model };
	if (
		fallback === undefined ||
		(fallback.provider === primary.provider && fallback.model === primary.model)
	) {
		return base;
	}
	return { ...base, fallbackProvider: fallback.provider, fallbackModel: fallback.model };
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
	 * Model id for the uplift and thinking calls; empty (the default) omits
	 * `--model` so the CLI session answers — on a Muse host that is the Muse
	 * provider-pool usage, never a hard-coded Spark pin. Any non-empty string
	 * is accepted (Ember-ready, no allowlist) and passed through as `--model`.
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
