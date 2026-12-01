// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Planning model selection shared by every host entry (UT-Planning-ModelSelection 1.0.0). `selectEngine` makes one
 * explicit engine decision, then returns one completer with its safe resolution record, or a visible skip carrying that
 * record. Omp planning under `think.engine: auto` is native: the in-process selector the host supplies decides from the
 * live model and never maps session-model families; without one it is `unresolved: native-unavailable`, never Claude.
 * Other hosts, named engines and auxiliary helpers run a legacy CLI route (Claude, Muse, Grok HTTP/CLI) whose wire
 * model is a file pin, a host wire override, or the route default from `ROUTE_DEFAULT_MODELS`. Claude replaces a selected
 * Grok route only through the two explicit, labeled user switches `grok.fallbackToClaude: true` (login missing or
 * expired) and `grok.enabled: false`; otherwise a missing or expired Grok login skips with `GROK_LOGIN_REQUIRED`.
 * Failover exists at call time and is opt-in: with
 * `claude.fallbackToGrok` a failed Claude call (plan limit, auth, billing, overload, ...) continues on the Grok models
 * and a selected Grok route walks `grok.model` then
 * `grok.fallbackModels` (`createFailoverCompleter`); the resolution record and label stay those of the first candidate,
 * `SelectedEngine.failover` reports the switch. `selectJudgeEngine` picks the ship judge's route from the session's
 * provider: a Grok session tries Grok first and Claude last. The `memory` purpose (memory-bank distill) is a fixed chain
 * in `memory-chain.ts`: Claude Haiku 5.5, then Grok Build under
 * the same consent, whatever any model setting says.
 */
import { grokAuthStatusFresh } from "../grok/auth.ts";
import { createFailoverCompleter, type FailoverCandidate } from "../failover/chain.ts";
import { createGrokCompleter } from "../grok/complete.ts";
import { grokEngineLabel } from "../grok/label.ts";
import type { GrokTransport } from "../grok/types.ts";
import { type ClaudeCompleter, createClaudeCompleter } from "../claude/complete.ts";
import type { FlightThrottle } from "../resilience/throttle.ts";
import { displayId, displayLabel } from "../claude/output.ts";
import { createMuseCompleter } from "../muse/complete.ts";
import { hasControlCharacter } from "../config/fields.ts";
import type { HostModelOverride, UltrathinkConfig } from "../config.ts";
import type { ControlState } from "../claude/state.ts";
import { type LegacyRoute, ROUTE_DEFAULT_MODELS } from "../route-defaults.ts";
import { redactSecrets } from "../redact.ts";
import { redactLine } from "../teach/redact.ts";
import { detectHost } from "./detect.ts";
import type { HostId } from "./types.ts";
import { assertMemoryChain, MEMORY_CHAIN, memoryChainFor } from "./memory-chain.ts";
import { MAX_ENGINE_ERROR_CHARS } from "./display-limits.ts";
import { unwrapRetryError } from "../resilience/retry.ts";
import { type CompletionReport, readReport } from "../completion-report.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { resolveStateDir } from "./paths.ts";

type ModelResolutionState = "override" | "detected" | "default" | "unresolved";
type PlanningTransport = "omp-native" | "claude-cli" | "muse-cli" | "grok-http" | "grok-cli";
type ModelResolutionSource =
	| "host-override"
	| "provider-override"
	| "engine-model"
	| "ctx.model"
	| "ctx.models.current"
	| "configured-default"
	| "host-catalog"
	| "cli-default"
	| "none"
	| "route-default"
	| "configured-fallback"
	| "memory-chain";
type ModelResolutionReason =
	| "explicit-model"
	| "explicit-provider"
	| "live-model"
	| "active-unavailable"
	| "cli-delegation"
	| "provider-unknown"
	| "mapping-missing"
	| "selector-invalid"
	| "selector-unresolved"
	| "provider-mismatch"
	| "transport-incompatible"
	| "native-unavailable"
	| "concrete-model-required"
	| "provider-disabled"
	| "unsupported-model"
	| "unsupported-host"
	| "route-default-model"
	| "grok-unavailable";

/** The engine request and where it came from, independent of the model resolution state. */
interface EngineSelectionProvenance {
	/** Effective request (`state.engine ?? config.think.engine`), never a detected family. */
	engine: "auto" | "claude" | "grok" | "muse";
	/** "control" iff `state.engine` is present, explicit `auto` included. */
	source: "control" | "config";
	/** `host === "omp" && engine !== "auto"`: a named engine opted out of native planning. */
	nativeOptOut: boolean;
}

/** The only selection projection that may cross storage, process or UI boundaries: allowlisted and display-safe. */
export interface ModelResolution {
	version: "1.0.0";
	state: ModelResolutionState;
	/** "unknown" is a diagnostic, not a runtime HostId. */
	host: HostId | "unknown";
	transport?: PlanningTransport;
	source: ModelResolutionSource;
	reason: ModelResolutionReason;
	engineSelection: EngineSelectionProvenance;
	/** The default tier behind a native `provider-override` selection. */
	defaultSource?: "configured-default" | "host-catalog";
	/** Native only; never credential-provider evidence. */
	api?: string;
	/** Native only; never credential-provider evidence. */
	providerType?: string;
	provider?: string;
	/** Absent for a CLI default or an unresolved target. */
	modelId?: string;
	/** A selected native Model or a known legacy wire id (pin or route default); not proof of the upstream model. */
	modelKnown: boolean;
	/** Bounded, one line, generated from this record. */
	label: string;
}

export interface SelectedEngine {
	label: string;
	complete: ClaudeCompleter;
	error: () => string | undefined;
	/** The completer's report for its most recent call (attempts, HTTP status); absent when the route reports nothing. */
	report?: () => CompletionReport | undefined;
	/** `<first> → <answering> (<class>)` once a later candidate answered; absent on single-candidate routes. */
	failover?: () => string | undefined;
	/** Label of the candidate that produced the most recent successful completion; absent on routes without a chain. */
	answering?: () => string | undefined;
	/** The flight's one limiter when the route's completer owns it (Omp's native binding takes a slot per call); the planner then builds none. */
	throttle?: FlightThrottle;
	resolution: ModelResolution;
}

export interface EngineSkip {
	/** Stable reason code (the unchanged `GROK_LOGIN_REQUIRED` notice for an unavailable Grok route); no raw provider error. */
	skipped: string;
	resolution: ModelResolution;
	/** Safe human explanation; the original prompt continues. */
	notice?: string;
}

export type EngineSelection = SelectedEngine | EngineSkip;

/** The shared policy's request to the native binding, which materializes whole Models. */
export interface ModelIntent {
	host: HostId;
	/** An absent host entry is two empty strings. */
	override: HostModelOverride;
	providerDefaults: Readonly<Record<string, string>>;
	engineSelection: EngineSelectionProvenance;
}

export type NativeEngineSelector = (
	intent: ModelIntent,
	signal?: AbortSignal,
) => Promise<EngineSelection>;

export interface EngineSelectionContext {
	host?: HostId;
	/** The legacy hook's session model string: route evidence for Hermes auto only, never a native Model or a wire model. */
	sessionModel?: unknown;
	/** Optional legacy provider declaration; never credential-binding proof. */
	provider?: string;
	sessionId?: string;
	signal?: AbortSignal;
	/** In-process native selector; consulted only for Omp planning under `auto`. */
	native?: NativeEngineSelector;
	/**
	 * Default "planning". Auxiliary helpers (ship judge, lesson distiller) never inherit a native session target.
	 * `memory` (memory-bank distill) always runs the pinned `MEMORY_CHAIN`, whatever engine or model is configured.
	 */
	purpose?: "planning" | "auxiliary" | "memory";
}

export const GROK_LOGIN_REQUIRED = "Prompt Uplift skipped · Grok login required (run `grok login`)";

/**
 * Legacy route per host under `think.engine: auto`. Omp planning resolves natively and never reads this; the Omp entry
 * only routes the auxiliary helpers, which run without a live Omp model.
 */
export const HOST_DEFAULT_ENGINES: Record<HostId, LegacyRoute> = {
	"claude-code": "claude",
	"grok-build": "grok",
	hermes: "claude",
	muse: "muse",
	omp: "claude",
	// Prime Agent's session model never leaves its kernel, so planning runs on the Claude CLI route unless configured.
	"prime-agent": "claude",
	// Cursor has no planning CLI of its own. The beforeSubmitPrompt hook plans on the Claude CLI, same as Hermes.
	cursor: "claude",
	// Codex has no planning CLI of its own. The UserPromptSubmit hook plans on the Claude CLI, same as Cursor.
	codex: "claude",
};

const MAX_REPORT_CAUSE_CHARS = 200;

function statusOf(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	for (const key of ["apiErrorStatus", "status"]) {
		const value: unknown = Reflect.get(error, key);
		if (typeof value === "number" && Number.isInteger(value)) return value;
	}
	return undefined;
}

/** Where failover cooldowns live between hook processes. */
function cooldownPersist(): { path: string } {
	return { path: join(resolveStateDir(), "failover-cooldowns.json") };
}

/**
 * A short, secret-free identity of the access path a candidate calls: the same model name behind another transport,
 * endpoint, binary or login home must not share a persisted cooldown with it. The parts (URLs, paths) are hashed, never
 * stored.
 */
function routeIdentity(kind: string, ...parts: readonly string[]): string {
	return `${kind}:${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12)}`;
}

function claudeRouteIdentity(config: UltrathinkConfig): string {
	return routeIdentity("cli", config.claude.bin, config.claude.auth);
}

function grokRouteIdentity(config: UltrathinkConfig): string {
	const { transport, baseUrl, bin, home } = config.grok;
	return routeIdentity(transport, baseUrl, bin, home);
}

export function captureFirstError(
	label: string,
	complete: ClaudeCompleter,
	resolution: ModelResolution,
	failover?: () => string | undefined,
	answering?: () => string | undefined,
): SelectedEngine {
	let first: string | undefined;
	let lastReport: CompletionReport | undefined;
	return {
		label,
		complete: async (system, user, signal) => {
			lastReport = undefined;
			try {
				return await complete(system, user, signal);
			} catch (error) {
				// redactLine keeps short Bearer [REDACTED] as prose; engine stderr is diagnostics, not prose,
				// so mask every remaining Bearer [REDACTED] too before the error is persisted and shown.
				first ??= redactSecrets(
					redactLine(
						error instanceof Error ? error.message : String(error),
						MAX_ENGINE_ERROR_CHARS,
					),
				);
				const root = unwrapRetryError(error);
				const status = statusOf(root);
				lastReport = readReport(root) ?? {
					attempts: 1,
					...(status === undefined ? {} : { httpStatus: status }),
					cause: redactSecrets(
						redactLine(root instanceof Error ? root.message : String(root), MAX_REPORT_CAUSE_CHARS),
					)
						.replace(/\s+/g, " ")
						.slice(0, MAX_REPORT_CAUSE_CHARS),
				};
				throw error;
			}
		},
		error: () => first,
		report: () => lastReport,
		resolution,
		...(failover ? { failover } : {}),
		...(answering ? { answering } : {}),
	};
}

/**
 * The chain reports only its failed attempts, so the candidate that answered is recorded here: each candidate notes its
 * own label when it returns a completion. The wrapper changes nothing else; the chain sees the same candidates.
 */
function trackAnswering(candidates: readonly FailoverCandidate[]): {
	candidates: FailoverCandidate[];
	answering: () => string | undefined;
} {
	let answered: string | undefined;
	return {
		candidates: candidates.map(
			(candidate): FailoverCandidate => ({
				...candidate,
				complete: async (system, user, signal) => {
					const text = await candidate.complete(system, user, signal);
					answered = candidate.label;
					return text;
				},
			}),
		),
		answering: () => answered,
	};
}

/**
 * Chains `candidates` behind one engine when there are at least `minCandidates`; below that the route answers through
 * `alone`. The chain records which candidate answered and persists cooldowns between hook processes.
 */
function failoverRoute(
	label: string,
	candidates: readonly FailoverCandidate[],
	resolution: ModelResolution,
	minCandidates: number,
	alone: () => SelectedEngine,
): SelectedEngine {
	if (candidates.length < minCandidates) return alone();
	const tracked = trackAnswering(candidates);
	const chain = createFailoverCompleter(tracked.candidates, { persist: cooldownPersist() });
	return captureFirstError(label, chain.complete, resolution, chain.failover, tracked.answering);
}

const TRANSPORT_ROUTE: Record<PlanningTransport, string> = {
	"omp-native": "omp-native",
	"claude-cli": "claude",
	"muse-cli": "muse",
	"grok-http": "grok",
	"grok-cli": "grok",
};

const GROK_TRANSPORT: Record<GrokTransport, PlanningTransport> = {
	http: "grok-http",
	cli: "grok-cli",
};

/** Bracket tag of a `default` label per source; a CLI default names itself instead. */
const DEFAULT_TAG: Partial<Record<ModelResolutionSource, string>> = {
	"route-default": "route default",
	"configured-default": "configured default",
	"host-catalog": "host-catalog default",
	"cli-default": "",
	"memory-chain": "memory chain",
};

interface ResolutionFields {
	host: HostId | "unknown";
	transport: PlanningTransport;
	state: ModelResolutionState;
	source: ModelResolutionSource;
	reason: ModelResolutionReason;
	engineSelection: EngineSelectionProvenance;
	defaultSource?: "configured-default" | "host-catalog";
	provider?: string;
	modelId?: string;
	api?: string;
	providerType?: string;
}

/** The allowlisted record (§9): fixed vocabulary, display-safe ids (none on an unresolved target), and a generated label. */
function resolutionRecord(fields: ResolutionFields): ModelResolution {
	const selected = fields.state !== "unresolved";
	const modelId =
		selected && fields.modelId ? displayId(fields.modelId, "<opaque-model>") : undefined;
	const provider = fields.provider ? displayId(fields.provider, "<opaque-provider>") : undefined;
	const api = selected && fields.api ? displayId(fields.api, "<opaque-provider>") : undefined;
	const providerType =
		selected && fields.providerType
			? displayId(fields.providerType, "<opaque-provider>")
			: undefined;
	const route = TRANSPORT_ROUTE[fields.transport];
	let label: string;
	if (!selected) label = `${route}:unresolved [${fields.reason}]`;
	else {
		const target =
			modelId === undefined
				? "CLI default (model unobserved)"
				: fields.transport === "omp-native" && provider
					? `${provider}/${modelId}`
					: modelId;
		const tag =
			fields.source === "configured-fallback"
				? "configured fallback · grok unavailable"
				: fields.state === "default"
					? (DEFAULT_TAG[fields.source] ?? "default")
					: fields.state;
		label = tag ? `${route}:${target} [${tag}]` : `${route}:${target}`;
	}
	return {
		version: "1.0.0",
		state: fields.state,
		host: fields.host,
		transport: fields.transport,
		source: fields.source,
		reason: fields.reason,
		engineSelection: { ...fields.engineSelection },
		...(fields.defaultSource ? { defaultSource: fields.defaultSource } : {}),
		...(api ? { api } : {}),
		...(providerType ? { providerType } : {}),
		...(provider ? { provider } : {}),
		...(modelId ? { modelId } : {}),
		modelKnown: modelId !== undefined,
		label,
	};
}

/** A visible unresolved skip: stable reason code, safe notice and the record; the original prompt continues. */
function unresolvedSkip(resolution: ModelResolution): EngineSkip {
	return {
		skipped: resolution.reason,
		resolution,
		notice: `Prompt Uplift skipped · ${resolution.label}`,
	};
}

/** A legacy route's wire choice before any availability check; `model: ""` omits `--model` (Claude/Muse CLI default). */
interface WireChoice {
	model: string;
	source: "host-override" | "engine-model" | "route-default" | "cli-default";
}

/** The effective engine model: a file pin, or any value that is not the route default, overrides; the unpinned map value is a default. */
function engineModel(config: UltrathinkConfig, route: LegacyRoute): WireChoice {
	const model = config[route].model;
	if (!model.trim()) return { model: "", source: "cli-default" };
	const pinned =
		config.modelProvenance[route] === "file-pin" || model !== ROUTE_DEFAULT_MODELS[route];
	return { model, source: pinned ? "engine-model" : "route-default" };
}

/** State, source, reason and wire id a selected legacy choice records. */
function legacyFields(
	choice: WireChoice,
): Pick<ResolutionFields, "state" | "source" | "reason" | "modelId"> {
	if (choice.source === "route-default")
		return {
			state: "default",
			source: "route-default",
			reason: "route-default-model",
			modelId: choice.model,
		};
	if (choice.source === "cli-default")
		return { state: "default", source: "cli-default", reason: "cli-delegation" };
	return {
		state: "override",
		source: choice.source,
		reason: "explicit-model",
		modelId: choice.model,
	};
}

type SelectionBase = Pick<ResolutionFields, "host" | "engineSelection">;

/**
 * The Claude CLI route for one wire choice. `fallback` marks Claude standing in for an unavailable Grok route by explicit
 * user configuration (`grok.enabled: false` or `grok.fallbackToClaude: true`, AD-2a): the choice is then Claude's own
 * effective model, never the Grok or host wire selector, and the record says configured fallback.
 */
async function claudeRoute(
	config: UltrathinkConfig,
	cwd: string,
	base: SelectionBase,
	choice: WireChoice,
	suffix: string,
	fallback: boolean,
): Promise<EngineSelection> {
	if (hasControlCharacter(choice.model))
		return unresolvedSkip(
			resolutionRecord({
				...base,
				transport: "claude-cli",
				state: "unresolved",
				source: choice.source,
				reason: "selector-invalid",
			}),
		);
	const fields = legacyFields(choice);
	const resolution = resolutionRecord({
		...base,
		transport: "claude-cli",
		...fields,
		...(fallback ? ({ source: "configured-fallback", reason: "grok-unavailable" } as const) : {}),
	});
	const label = `claude:${resolution.modelId ?? "session default"}${suffix}`;
	const claude = claudeCli(config, cwd, choice.model);
	// Claude standing in for an unavailable Grok route has nothing to fail over to.
	const failoverToGrok = !fallback && config.claude.fallbackToGrok && config.grok.enabled;
	const alone = () => captureFirstError(label, claude, resolution);
	if (!failoverToGrok) return alone();
	const models = unique([config.grok.model, ...config.grok.fallbackModels]);
	const grok = (await grokUsable(config)) ? grokCandidates(config, cwd, models) : [];
	// Claude answers alone when no Grok candidate is usable.
	return failoverRoute(
		label,
		[{ id: label, label, complete: claude, route: claudeRouteIdentity(config) }, ...grok],
		resolution,
		2,
		alone,
	);
}

/**
 * Order-preserving distinct nonblank ids, deduplicated by their trimmed value. The first spelling is kept, so a
 * control character still reaches the candidate check unchanged.
 */
function unique(values: readonly string[]): string[] {
	const byWire = new Map<string, string>();
	for (const value of values) {
		const wire = value.trim();
		if (wire !== "" && !byWire.has(wire)) byWire.set(wire, value);
	}
	return [...byWire.values()];
}

/** Whether a Grok call could start now: the `grok login` session is present and fresh. */
async function grokUsable(config: UltrathinkConfig): Promise<boolean> {
	const auth = await grokAuthStatusFresh({
		home: config.grok.home || undefined,
		bin: config.grok.bin,
	});
	return auth.loggedIn && !auth.expired;
}

/**
 * One failover candidate per usable Grok model. A selector with a control character never reaches a header or argv:
 * it is skipped.
 */
function grokCandidates(
	config: UltrathinkConfig,
	cwd: string,
	models: readonly string[],
): FailoverCandidate[] {
	return models.flatMap((model) => {
		const wire = model.trim();
		if (!wire || hasControlCharacter(model)) return [];
		const label = `grok:${displayId(wire, "<opaque-model>")}`;
		return [
			{
				id: label,
				label,
				route: grokRouteIdentity(config),
				complete: createGrokCompleter({
					baseUrl: config.grok.baseUrl,
					model: wire,
					reasoningEffort: config.grok.reasoningEffort,
					timeoutMs: config.grok.callTimeoutMs,
					home: config.grok.home || undefined,
					transport: config.grok.transport,
					bin: config.grok.bin,
					cwd,
				}),
			},
		];
	});
}

/** The `claude -p` completer for one wire model; `""` omits `--model`. */
function claudeCli(config: UltrathinkConfig, cwd: string, model: string): ClaudeCompleter {
	return createClaudeCompleter({
		bin: config.claude.bin,
		auth: config.claude.auth,
		model: model || undefined,
		settingSources: config.claude.settingSources,
		thinking: config.claude.thinking,
		cwd,
		timeoutMs: config.claude.callTimeoutMs,
	});
}

/**
 * Fails closed unless the candidates (ids are `<vendor>:<model>`) are exactly the memory chain, so a future routing bug
 * raises `MemoryChainError` instead of reaching another model.
 */
export function assertMemoryCandidates(candidates: readonly FailoverCandidate[]): void {
	assertMemoryChain(
		candidates.map((candidate) => {
			const split = candidate.id.indexOf(":");
			return { vendor: candidate.id.slice(0, split), model: candidate.id.slice(split + 1) };
		}),
	);
}

/**
 * Memory-bank inference: Claude on `MEMORY_CHAIN.primary` always (no `claude.model`, file pin, host override or engine
 * choice applies), then Grok Build exactly as `memoryChainFor` allows (same consent and login rules as the planning
 * failover; never `grok.model` or `grok.fallbackModels`).
 */
async function memoryRoute(
	config: UltrathinkConfig,
	cwd: string,
	base: SelectionBase,
): Promise<EngineSelection> {
	const model = MEMORY_CHAIN.primary.model;
	const resolution = resolutionRecord({
		...base,
		transport: "claude-cli",
		state: "default",
		source: "memory-chain",
		reason: "route-default-model",
		modelId: model,
	});
	const label = `${MEMORY_CHAIN.primary.vendor}:${model}`;
	const claude = claudeCli(config, cwd, model);
	const candidates: FailoverCandidate[] = [
		{ id: label, label, complete: claude, route: claudeRouteIdentity(config) },
	];
	if (memoryChainFor(config).length > 1 && (await grokUsable(config)))
		candidates.push(...grokCandidates(config, cwd, [MEMORY_CHAIN.fallback.model]));
	assertMemoryCandidates(candidates);
	return failoverRoute(label, candidates, resolution, 2, () =>
		captureFirstError(label, claude, resolution),
	);
}

/**
 * Map a session model id to a planning route for Hermes under `auto` (AD-3): Hermes sessions run an array of models, so
 * its route follows the model in use instead of the host default. Matching is case-insensitive over the whole id,
 * provider segment included, so "xai-oauth/<grok id>" and a bare grok id both route to Grok. Unknown families (Kimi
 * included) return undefined and the caller keeps the host default. This chooses a route only: the string is never a
 * wire model, a native target or a credential binding, and Omp never calls it.
 */
export function engineForSessionModel(model: unknown): LegacyRoute | undefined {
	if (typeof model !== "string") return undefined;
	const matchFamily = (text: string): LegacyRoute | undefined => {
		if (text.includes("claude") || text.includes("anthropic")) return "claude";
		if (text.includes("grok") || text.includes("xai")) return "grok";
		if (text.includes("muse") || text.includes("spark")) return "muse";
		return undefined;
	};
	const id = model.toLowerCase();
	const segments = id.split("/").filter((segment) => segment !== "");
	// The model segment wins over the provider: "anthropic/grok-…" is Grok, not Claude.
	return matchFamily(segments[segments.length - 1] ?? "") ?? matchFamily(id);
}

/** The Muse CLI route for one wire choice. */
function routeMuse(
	config: UltrathinkConfig,
	cwd: string,
	base: SelectionBase,
	transport: PlanningTransport,
	choice: WireChoice,
): EngineSelection {
	const resolution = resolutionRecord({ ...base, transport, ...legacyFields(choice) });
	return captureFirstError(
		`muse:${resolution.modelId ?? "session default"}`,
		createMuseCompleter({
			bin: config.muse.bin,
			model: choice.model || undefined,
			reasoningEffort: config.muse.reasoningEffort,
			cwd,
			timeoutMs: config.muse.callTimeoutMs,
		}),
		resolution,
	);
}

/**
 * The Grok route for one wire choice. `hostModel` is the host wire override: it names one exact model, so it never
 * chains. A missing or expired login falls back to Claude when configured, else it is a visible skip.
 */
async function routeGrok(
	config: UltrathinkConfig,
	cwd: string,
	base: SelectionBase,
	transport: PlanningTransport,
	choice: WireChoice,
	hostModel: string,
): Promise<EngineSelection> {
	// Grok has no omitted-model contract on any transport: a concrete wire model is required.
	if (!choice.model)
		return unresolvedSkip(
			resolutionRecord({
				...base,
				transport,
				state: "unresolved",
				source: "none",
				reason: "concrete-model-required",
			}),
		);
	const auth = await grokAuthStatusFresh({
		home: config.grok.home || undefined,
		bin: config.grok.bin,
	});
	if (!auth.loggedIn || auth.expired) {
		if (config.grok.fallbackToClaude)
			return claudeRoute(
				config,
				cwd,
				base,
				engineModel(config, "claude"),
				" (grok fallback)",
				true,
			);
		// Auto and named Grok alike: the visible skip, with zero Claude and native calls (AD-2, AD-2a).
		return {
			skipped: GROK_LOGIN_REQUIRED,
			notice: GROK_LOGIN_REQUIRED,
			resolution: resolutionRecord({
				...base,
				transport,
				state: "unresolved",
				source: choice.source,
				reason: "grok-unavailable",
			}),
		};
	}
	const resolution = resolutionRecord({ ...base, transport, ...legacyFields(choice) });
	const label = grokEngineLabel({
		model: resolution.modelId ?? "<opaque-model>",
		reasoningEffort: config.grok.reasoningEffort,
	});
	const model = hostModel || config.grok.model;
	const alone = () =>
		captureFirstError(
			label,
			createGrokCompleter({
				baseUrl: config.grok.baseUrl,
				model,
				reasoningEffort: config.grok.reasoningEffort,
				timeoutMs: config.grok.callTimeoutMs,
				home: config.grok.home || undefined,
				transport: config.grok.transport,
				bin: config.grok.bin,
				cwd,
			}),
			resolution,
		);
	if (hostModel) return alone();
	return failoverRoute(
		label,
		grokCandidates(config, cwd, unique([choice.model, ...config.grok.fallbackModels])),
		resolution,
		2,
		alone,
	);
}

/** Where the engine request came from, and whether an Omp host opted out of native planning. */
function selectionProvenance(
	config: UltrathinkConfig,
	state: ControlState,
	host: HostId,
): EngineSelectionProvenance {
	const requested = state.engine ?? config.think.engine;
	return {
		engine: requested,
		source: state.engine === undefined ? "config" : "control",
		nativeOptOut: host === "omp" && requested !== "auto",
	};
}

export async function selectEngine(
	config: UltrathinkConfig,
	state: ControlState,
	cwd: string,
	context: EngineSelectionContext = {},
): Promise<EngineSelection> {
	const requested = state.engine ?? config.think.engine;
	const host = context.host ?? detectHost();
	const engineSelection = selectionProvenance(config, state, host);
	const base: SelectionBase = { host, engineSelection };
	if (context.purpose === "memory") return memoryRoute(config, cwd, base);
	const ompAuto = host === "omp" && requested === "auto";
	if (ompAuto && (context.purpose ?? "planning") === "planning") {
		// Native: the live model decides. Neither family mapping nor the route-default map is consulted (D-06, D-09).
		if (!context.native)
			return unresolvedSkip(
				resolutionRecord({
					...base,
					transport: "omp-native",
					state: "unresolved",
					source: "none",
					reason: "native-unavailable",
				}),
			);
		const intent: ModelIntent = {
			host,
			override: config.models.hosts.omp ?? { provider: "", model: "" },
			providerDefaults: config.models.providerDefaults,
			engineSelection,
		};
		return context.native(intent, context.signal);
	}
	// Legacy routes. Hermes alone keeps its session-model family -> route choice (AD-3); nothing here is ever `detected`.
	const route: LegacyRoute =
		requested !== "auto"
			? requested
			: host === "hermes"
				? (engineForSessionModel(context.sessionModel) ?? HOST_DEFAULT_ENGINES.hermes)
				: HOST_DEFAULT_ENGINES[host];
	// The Omp override names a native target; an auxiliary helper on the Omp auto route never hands it to a CLI.
	const override = (ompAuto ? undefined : config.models.hosts[host]) ?? { provider: "", model: "" };
	const transport: PlanningTransport =
		route === "claude"
			? "claude-cli"
			: route === "muse"
				? "muse-cli"
				: GROK_TRANSPORT[config.grok.transport];
	if (override.provider) {
		// No current legacy route binds an exact credential provider (§5.2): the constraint is visible, never ignored.
		const invalid = hasControlCharacter(override.provider) || hasControlCharacter(override.model);
		return unresolvedSkip(
			resolutionRecord({
				...base,
				transport,
				state: "unresolved",
				source: override.model ? "host-override" : "provider-override",
				reason: invalid ? "selector-invalid" : "transport-incompatible",
			}),
		);
	}
	// `grok.enabled: false` is the documented switch that forces Claude even when Grok is selected (AD-2a).
	if (route === "grok" && !config.grok.enabled)
		return claudeRoute(config, cwd, base, engineModel(config, "claude"), "", true);
	// Wire precedence: the host wire override, then the engine model.
	const choice: WireChoice = override.model
		? { model: override.model, source: "host-override" }
		: engineModel(config, route);
	if (hasControlCharacter(choice.model))
		return unresolvedSkip(
			resolutionRecord({
				...base,
				transport,
				state: "unresolved",
				source: choice.source,
				reason: "selector-invalid",
			}),
		);
	if (route === "claude") return claudeRoute(config, cwd, base, choice, "", false);
	if (route === "muse") return routeMuse(config, cwd, base, transport, choice);
	return routeGrok(config, cwd, base, transport, choice, override.model);
}

/**
 * The engine a ship judge runs on, chosen by the session's provider rather than the host default. A Grok session tries
 * its Grok candidates (login-based models), then Claude; any other session, or a Grok session
 * with no Grok candidate, takes the auxiliary route unchanged. The record and label are those of the first candidate;
 * `answering` names the candidate that actually answered.
 */
export async function selectJudgeEngine(
	config: UltrathinkConfig,
	state: ControlState,
	cwd: string,
	sessionModel: string | undefined,
): Promise<EngineSelection> {
	if (engineForSessionModel(sessionModel) !== "grok" || !config.grok.enabled)
		return selectEngine(config, state, cwd, { purpose: "auxiliary" });
	const models = unique([config.grok.model, ...config.grok.fallbackModels]);
	const grok = (await grokUsable(config)) ? grokCandidates(config, cwd, models) : [];
	const [first] = grok;
	if (first === undefined) return selectEngine(config, state, cwd, { purpose: "auxiliary" });
	const host = detectHost();
	const base: SelectionBase = { host, engineSelection: selectionProvenance(config, state, host) };
	const choice = engineModel(config, "grok");
	const transport: PlanningTransport = GROK_TRANSPORT[config.grok.transport];
	const resolution = resolutionRecord({ ...base, transport, ...legacyFields(choice) });
	const claude = engineModel(config, "claude");
	const claudeName = claude.model ? displayId(claude.model, "<opaque-model>") : "session default";
	const claudeLabel = `claude:${claudeName}`;
	const claudeCandidate: FailoverCandidate = {
		id: claudeLabel,
		label: claudeLabel,
		complete: claudeCli(config, cwd, claude.model),
		route: claudeRouteIdentity(config),
	};
	// As in claudeRoute, a Claude model with a control character is never sent: the Grok candidates answer alone.
	const candidates = hasControlCharacter(claude.model) ? grok : [...grok, claudeCandidate];
	return failoverRoute(first.label, candidates, resolution, 1, () =>
		captureFirstError(first.label, first.complete, resolution),
	);
}

/** The identity the shared native policy reads from a host Model; the binding keeps and binds the whole Model (D-01). */
export interface NativeModelIdentity {
	/** Exact credential-bearing provider id. */
	provider: string;
	id: string;
	api?: string;
	providerType?: string;
}

/**
 * What the Omp binding answers for the shared native policy (§3.2). It only observes and resolves; it never chooses, so
 * there is no listing, first-available, family or providerType selection anywhere.
 */
export interface NativeModelQuery<M extends NativeModelIdentity> {
	/** The observed live Model: `ctx.model`, else `ctx.models.current()`, never blended (D-01). */
	live?: { model: M; source: "ctx.model" | "ctx.models.current" };
	/** Whether a Model can serve isolated chat/text planning now; "unavailable" covers missing auth or a disabled model. */
	check(model: M): "usable" | "unavailable" | "unsupported";
	/** `ctx.models.resolve` through authenticated availability; `provider` qualifies a bare id at the host boundary. */
	resolve(selector: string, provider?: string): Promise<M | undefined>;
	/** Own-property `DEFAULT_MODEL_PER_PROVIDER[provider]`; undefined without an entry or without the catalog export. */
	catalogDefault(provider: string): string | undefined;
}

type DefaultTier = "configured-default" | "host-catalog";

/**
 * Provider P's default tier: its nonblank configured selector, else the host catalog id. The result must be a usable
 * Model of exactly P (and, for the catalog, exactly that id); a failed configured selector never falls through to the catalog.
 */
async function nativeDefault<M extends NativeModelIdentity>(
	intent: ModelIntent,
	query: NativeModelQuery<M>,
	provider: string,
): Promise<{ tier: DefaultTier; model: M } | { tier: DefaultTier; reason: ModelResolutionReason }> {
	const configured = Object.hasOwn(intent.providerDefaults, provider)
		? intent.providerDefaults[provider]
		: undefined;
	const tier: DefaultTier = configured?.trim() ? "configured-default" : "host-catalog";
	const selector =
		tier === "configured-default"
			? (configured ?? "")
			: (query.catalogDefault(provider)?.trim() ?? "");
	if (!selector) return { tier, reason: "mapping-missing" };
	if (hasControlCharacter(selector)) return { tier, reason: "selector-invalid" };
	const model = await query.resolve(selector, provider);
	if (!model) return { tier, reason: "selector-unresolved" };
	if (model.provider !== provider) return { tier, reason: "provider-mismatch" };
	if (tier === "host-catalog" && model.id !== selector)
		return { tier, reason: "selector-unresolved" };
	const usable = query.check(model);
	if (usable !== "usable")
		return { tier, reason: usable === "unsupported" ? "unsupported-model" : "selector-unresolved" };
	return { tier, model };
}

/**
 * Native precedence (D-06) for the Omp binding's `NativeEngineSelector`: a nonblank `models.hosts.omp.model` (resolved
 * with the provider constraint when one is set), then the usable live Model, then the same provider's validated default,
 * else a visible unresolved skip. A provider-only constraint keeps a matching usable live Model `detected`; otherwise it
 * selects that provider's default as `override`. A failed explicit or configured selector never falls through. `bind`
 * turns the one chosen whole Model into the completer every stage of the flight uses.
 */
export async function selectNativeEngine<M extends NativeModelIdentity>(
	intent: ModelIntent,
	query: NativeModelQuery<M>,
	bind: (model: M) => ClaudeCompleter,
): Promise<EngineSelection> {
	const base: SelectionBase = { host: intent.host, engineSelection: intent.engineSelection };
	const unresolved = (
		source: ModelResolutionSource,
		reason: ModelResolutionReason,
		provider?: string,
	): EngineSkip =>
		unresolvedSkip(
			resolutionRecord({
				...base,
				transport: "omp-native",
				state: "unresolved",
				source,
				reason,
				provider,
			}),
		);
	const selected = (
		model: M,
		fields: Pick<ResolutionFields, "state" | "source" | "reason" | "defaultSource">,
	): SelectedEngine => {
		const resolution = resolutionRecord({
			...base,
			transport: "omp-native",
			...fields,
			provider: model.provider,
			modelId: model.id,
			api: model.api,
			providerType: model.providerType,
		});
		return captureFirstError(resolution.label, bind(model), resolution);
	};
	const { provider: constraint, model: selector } = intent.override;
	if (hasControlCharacter(selector) || hasControlCharacter(constraint))
		return unresolved(selector ? "host-override" : "provider-override", "selector-invalid");
	if (selector) {
		const model = await query.resolve(selector, constraint || undefined);
		if (!model) return unresolved("host-override", "selector-unresolved");
		if (constraint && model.provider !== constraint)
			return unresolved("host-override", "provider-mismatch");
		const usable = query.check(model);
		if (usable !== "usable")
			return unresolved(
				"host-override",
				usable === "unsupported" ? "unsupported-model" : "selector-unresolved",
			);
		return selected(model, {
			state: "override",
			source: "host-override",
			reason: "explicit-model",
		});
	}
	const live = query.live;
	if (
		live &&
		query.check(live.model) === "usable" &&
		(!constraint || live.model.provider === constraint)
	)
		return selected(live.model, { state: "detected", source: live.source, reason: "live-model" });
	// The provider comes only from the constraint or the observed (even unusable) live Model; nothing else establishes it.
	const provider = constraint || live?.model.provider || "";
	if (!provider) return unresolved("none", "provider-unknown");
	const fallback = await nativeDefault(intent, query, provider);
	if (!("model" in fallback))
		return unresolved(constraint ? "provider-override" : fallback.tier, fallback.reason, provider);
	return constraint
		? selected(fallback.model, {
				state: "override",
				source: "provider-override",
				reason: "explicit-provider",
				defaultSource: fallback.tier,
			})
		: selected(fallback.model, {
				state: "default",
				source: fallback.tier,
				reason: "active-unavailable",
			});
}

/**
 * The status label of the current engine request; mirrors selection without auth checks. An `observed` record for the
 * same host and engine request (the live session's latest resolution, which only the host process can pass) shows its
 * generated label. Omp planning under `auto` is native, so without one the label says the live model is not observed
 * instead of guessing a CLI route (§9 path 6). On a legacy route a `models.hosts` wire model replaces the engine model,
 * and a provider constraint, which no legacy route can bind (§5.2), shows unresolved as selection reports it. Hermes
 * routes by session-model family under `auto` (AD-3), which a static label cannot show, so it names the default route.
 */
export function engineLabel(
	config: UltrathinkConfig,
	state: ControlState,
	host?: HostId,
	observed?: ModelResolution,
): string {
	const requested = state.engine ?? config.think.engine;
	const resolvedHost = host ?? detectHost();
	if (observed?.host === resolvedHost && observed.engineSelection?.engine === requested)
		return displayLabel(observed.label);
	if (requested === "auto" && resolvedHost === "omp")
		return "omp-native:auto (live model not observed)";
	const engine = requested === "auto" ? HOST_DEFAULT_ENGINES[resolvedHost] : requested;
	const override = config.models.hosts[resolvedHost] ?? { provider: "", model: "" };
	let label: string;
	if (override.provider) {
		const invalid = hasControlCharacter(override.provider) || hasControlCharacter(override.model);
		label = `${engine}:unresolved [${invalid ? "selector-invalid" : "transport-incompatible"}]`;
	} else {
		// A disabled Grok route runs Claude on Claude's own model, never the host's wire selector.
		const route = engine === "grok" && !config.grok.enabled ? "claude" : engine;
		const model = (route === engine && override.model) || engineModel(config, route).model;
		if (hasControlCharacter(model)) label = `${route}:unresolved [selector-invalid]`;
		else if (route === "grok") {
			label = grokEngineLabel({
				model: model ? displayId(model, "<opaque-model>") : "",
				reasoningEffort: config.grok.reasoningEffort,
			});
		} else {
			label = `${route}:${model ? displayId(model, "<opaque-model>") : "session default"}`;
		}
	}
	if (requested === "auto" && resolvedHost === "hermes") return `${label} (follows session model)`;
	return label;
}
