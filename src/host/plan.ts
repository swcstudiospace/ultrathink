// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * One planning entry for every host. Hooks that already speak Claude JSON
 * call `runPromptSubmit` themselves; Hermes, Muse, and Omp call this.
 * Always fail-open: a skip, a cancellation or a throw becomes `{ context: "" }`.
 * Deterministic skips run before an engine is selected; one selected engine
 * then serves every stage, and its safe resolution record travels with the plan.
 */
import { redactSecrets } from "../redact.ts";
import { claudeConfigPaths, loadConfig, type UltrathinkConfig } from "../config.ts";
import { isChildInvocation } from "../claude/complete.ts";
import type { LockOptions } from "../claude/atomic.ts";
import type { AnswerStore } from "../claude/resumable-planning.ts";
import { type HookDeps, type PromptSubmitResult, runPromptSubmit } from "../claude/hook.ts";
import {
	clearSkipOnce,
	hostSessionId,
	newTurnSessionId,
	type ControlState,
	readControl,
	readSession,
	readSkipOnceStamp,
	sessionPath,
	type SkipOnceStamp,
} from "../claude/state.ts";
import { recentConversationFromTranscript } from "../claude/transcript.ts";
import { parseUltrathinkCommand, trackingEnabled, trackingOff } from "../uplift/commands.ts";
import { recordLastSkip } from "../uplift/skip.ts";
import { decideUplift, isTrivial, overMaxCharsNotice } from "../uplift/detect.ts";
import { planningTarget, type SkillInvocation } from "../uplift/skill.ts";
import { fetchBrief } from "../substrate/brief.ts";
import type { DecisionsFetch } from "../decisions/client.ts";
import { clearPlanCarrier, writePlanCarrier } from "./carrier.ts";
import { createMcpClientIfCredentialed } from "../mcp/client.ts";
import { storePath as defaultStorePath } from "../mcp/store.ts";
import {
	createGatewayTracker,
	createSubIssueCloser,
	trackCommand,
	type Tracker,
} from "../track/gateway.ts";
import { detectHost } from "./detect.ts";
import {
	type ModelResolution,
	type NativeEngineSelector,
	type SelectedEngine,
	selectEngine,
} from "./engine.ts";
import { resolveStateDir } from "./paths.ts";
import type { ProgressSink } from "./progress.ts";
import type { HostId } from "./types.ts";
import type { UpliftState } from "../types.ts";
import {
	type AbortSource,
	abortSourceOf,
	isAbortError,
	PLANNING_CANCELLED_MESSAGE,
	type PlanningAbortRecord,
	planningAbortOf,
} from "../shared.ts";
import { buildPlanView, type PlanView } from "./view.ts";
import { isCorrelationId, mintCorrelationId } from "../workflow/correlation.ts";

export interface PlanRequest {
	host?: HostId;
	session_id?: string;
	prompt?: string;
	cwd?: string;
	transcript_path?: string;
	parent_session_id?: string;
	platform?: string;
	/** Legacy session model evidence (Hermes forwards its hook payload's): a route hint for Hermes `auto` only, never a wire model, native target or credential binding. */
	model?: string;
	/** Optional opaque legacy provider declaration; never auth, endpoint or credential-binding proof. */
	provider?: string;
	/** Parser-generated: the entry was handed a host it does not recognize. Planning returns unresolved / unsupported-host. */
	invalidHost?: true;
}

export interface PlanResponse {
	context: string;
	specPath?: string;
	statePath?: string;
	graphId?: string;
	skipped?: string;
	carrierPath?: string;
	/** Graph-level correlation id of this uplift (ADR-0018), minted once per session and reused by later prompts; absent on skips. */
	correlationId?: string;
	summary?: string;
	/**
	 * Abort provenance (ULTRATHINK-69): present exactly when `skipped` is `aborted`. Only a `user-cancel` source is a
	 * deliberate skip; every other source is a planning failure whose record is held/superseded, never the plan of record.
	 */
	abort?: PlanningAbortRecord;
	/** Display-only projection for host UIs; the model reads `context`. */
	view?: PlanView;
	/**
	 * Safe selection record (§6) on a planned prompt, a selection skip (unresolved, with the notice as `summary`) and any
	 * skip, cancellation or error after selection; absent on deterministic skips decided before an engine was selected.
	 */
	modelResolution?: ModelResolution;
}

export interface PlanOptions {
	progress?: ProgressSink;
	/** Receives the uplift-only context once the uplift and brief are final, before the graph (see hook.ts onUplift). */
	onUplift?: (handoff: { context: string }) => void;
	/** Test seam for completer selection; defaults to `selectEngine`. An injected selector stays authoritative. */
	selectEngine?: typeof selectEngine;
	/** In-process native selector (Omp); selection consults it only for Omp planning under `auto`. Never crosses a process boundary. */
	native?: NativeEngineSelector;
	/** The whole planning lifetime: selection, every stage, tracking and delivery stop once it aborts. */
	signal?: AbortSignal;
	/**
	 * Why `signal` aborts, when the host knows it (ULTRATHINK-69): an Omp flight cancelled because its session was
	 * superseded passes `turn-lifecycle`, a host shutdown passes `host-lifecycle`, and only an explicit user cancel
	 * passes `user-cancel`. Absent, an abort's source is read from the error itself, else `unknown` — never assumed
	 * to be the user's intent.
	 */
	abortSource?: AbortSource;
	/** Captured config for this flight, used as given; defaults to the layered config files for the request's cwd. */
	config?: UltrathinkConfig;
	/** Captured control state, used as given; defaults to the host's control file. Skip-once consumption still writes control. */
	control?: ControlState;
	/** State directory for control, sessions, specs and the carrier; defaults to the host's resolved state directory. */
	stateDir?: string;
	/** Where the model answers of an unfinished plan are kept (see HookDeps); defaults to the state directory's own runs. */
	answers?: AnswerStore;
	/** Lock policy of the plan save and tracker checkpoints. Absent: `runPromptSubmit` uses `HOOK_LOCK` (a hook process); Omp passes `OMP_LOCK`. */
	stateLock?: LockOptions;
	/** Test seam for the hook-side tracker; defaults to `createGatewayTracker`. `deps.log` receives credential and setup errors. */
	createTracker?: (
		config: UltrathinkConfig,
		deps?: { log?: (message: string) => void; correlationId?: string },
	) => Tracker | undefined;
	/** Test seam for the Sub-Issue closeout (see HookDeps); defaults to the gateway closer bound to the credentialed tracker callers. */
	closeSubIssue?: HookDeps["closeSubIssue"];
	/** Test seams for the lessons and RAGFlow lookups (see HookDeps); default to the configured Teachable Moments and RAGFlow. */
	recall?: HookDeps["recall"];
	ground?: HookDeps["ground"];
	/** Test seam for the Realm probe (see HookDeps); defaults to the real, free, read-only probe. */
	realmProbe?: HookDeps["realmProbe"];
	/** Test seam for the Graph of Thought (see HookDeps); defaults to `runThink`. */
	think?: HookDeps["think"];
	/** Test seam and host seam for the Decisions client's fetch (see DecisionsDeps); defaults to `globalThis.fetch` at call time. */
	fetch?: DecisionsFetch;
}

/** One diagnostic line on stderr when `ULTRATHINK_DEBUG=1`, like the hook entries' own log. */
function debugLog(env: Record<string, string | undefined>): (message: string) => void {
	return (message) => {
		if (env.ULTRATHINK_DEBUG === "1")
			process.stderr.write(`[ultrathink] ${redactSecrets(message)}\n`);
	};
}

function skipReason(
	request: PlanRequest,
	env: Record<string, string | undefined>,
): string | undefined {
	if (env.ULTRATHINK_UPLIFT === "0" || env.ULTRATHINK_CHILD === "1" || isChildInvocation())
		return "child-or-disabled";
	if (request.parent_session_id?.trim()) return "parent-session";
	if (request.platform?.trim() === "cron") return "cron";
	const prompt = request.prompt ?? "";
	if (!prompt.trim()) return "empty";
	return undefined;
}

/**
 * Whether `planPrompt` would skip this prompt on its stateless prechecks (a command, an ack, a trivial or
 * already-uplifted prompt, planning turned off). Read-only: it consumes nothing, and an armed skip counts as
 * plannable so the real run still consumes it. A host uses it to keep a running plan alive when the follow-up
 * would not plan anyway. Any failure reads as "would plan" (fail-open: the caller keeps its normal path).
 */
export function wouldSkipPlanning(
	request: PlanRequest,
	options: {
		env?: Record<string, string | undefined>;
		config?: UltrathinkConfig;
		control?: ControlState;
		stateDir?: string;
	} = {},
): boolean {
	try {
		// An invalid host is refused by planPrompt before any precheck, so it skips here too.
		if (request.invalidHost) return true;
		const env = options.env ?? process.env;
		if (skipReason(request, env)) return true;
		const cwd = request.cwd?.trim() || process.cwd();
		const host = request.host ?? detectHost(env);
		// The armed flag is not read here: the preamble check runs unarmed, which is planPrompt's answer whether or not a skip is armed.
		const target = precheckTarget(request.prompt ?? "", cwd, host, false);
		if ("skip" in target) return true;
		const stateDir = options.stateDir ?? resolveStateDir({ ...env, ULTRATHINK_HOST: host });
		const control = options.control ?? readControl(stateDir);
		const config = options.config ?? loadConfig(claudeConfigPaths(cwd, env));
		// An armed skip counts as plannable here, so skipOnce stays false.
		const decision = decideUplift(
			{ text: target.text, source: "user", idle: true },
			upliftState(config, control, false),
		);
		return decision.action !== "uplift";
	} catch {
		// reason: fail-open: an unreadable precheck input plans the prompt as it always did
		return false;
	}
}

/** A redacted, single-line, bounded label of why planning failed: the error's name (or string code), never its message. */
function causeOf(error: unknown): string {
	let label = "error";
	if (error instanceof Error) {
		label = error.name || "Error";
		if ("code" in error && typeof error.code === "string" && error.code)
			label = `${label}/${error.code}`;
	}
	return redactSecrets(label).replace(/\s+/g, " ").trim().slice(0, 200);
}

/** The uplift state a planning turn decides on: control's planning switch over config's, and the armed skip. */
function upliftState(
	config: UltrathinkConfig,
	control: ControlState,
	skipOnce: boolean,
): UpliftState {
	return {
		enabled: control.enabled ?? config.uplift.enabled,
		skipOnce,
		skipTrivial: config.uplift.skipTrivial,
		maxChars: config.uplift.maxChars,
	};
}

/**
 * The stateless prechecks `planPrompt` and `wouldSkipPlanning` share, in planPrompt's order: a `/ultrathink-*` command or a
 * target the planner does not plan skips, and so does a Hermes skill loaded with no task (or only an ack) unless `skipArmed`:
 * an armed skip is spent by the real run, not here. Pure: nothing is read from or written to disk.
 */
function precheckTarget(
	prompt: string,
	cwd: string,
	host: HostId,
	skipArmed: boolean,
): { skip: string } | { text: string; skill?: SkillInvocation } {
	// `/ultrathink-<verb>` (and the older `/ultrathink:<verb>` / `/ultrathink <verb>`) is a control command, never a request to plan.
	if (parseUltrathinkCommand(prompt)) return { skip: "ultrathink-command" };
	const target = planningTarget(prompt, { cwd, host });
	if ("skip" in target) return { skip: target.skip };
	const { skill } = target;
	// A Hermes skill loaded with no task (or only an ack) is a preamble, not a request to plan. An armed
	// /ultrathink-skip must still be consumed by runPromptSubmit, as a trivial prompt consumes it on Claude.
	if (
		!skipArmed &&
		host === "hermes" &&
		skill &&
		(!skill.instruction || isTrivial(skill.instruction))
	)
		return { skip: "skill-preamble" };
	return target;
}

/**
 * The `runPromptSubmit` deps of one planned turn: the captured config, control and state directory, the selected engine
 * and its resolution, and the host's seams. The trackers are built here, after selection.
 */
function buildHookDeps(turn: {
	host: HostId;
	env: Record<string, string | undefined>;
	config: UltrathinkConfig;
	control: ControlState;
	engine: SelectedEngine;
	resolution: ModelResolution;
	stateDir: string;
	armedSkip: SkipOnceStamp | false;
	options: PlanOptions;
	correlationId: string;
}): HookDeps {
	const { host, env, config, control, engine, resolution, stateDir, armedSkip, options } = turn;
	const log = debugLog(env);
	// The Sub-Issue closeout writes through the same trackers as the rows: an injected tracker (a test) keeps the
	// gateway closer off, so a test never opens real credentialed clients.
	const closeoutEnabled =
		host !== "hermes" && !options.createTracker && trackingEnabled(config, control, env);
	// One idempotency set for the session: a Sub Issue closes at most once per host process.
	const closedSubIssues = new Set<string>();
	const gatewayCloseSubIssue: HookDeps["closeSubIssue"] = closeoutEnabled
		? async (input) => {
				const clientDeps = { storePath: defaultStorePath() };
				const linear = config.linear.team.trim()
					? createMcpClientIfCredentialed("linear", clientDeps)
					: undefined;
				const notion = config.notion.dataSourceUrl.trim()
					? createMcpClientIfCredentialed("notion", clientDeps)
					: undefined;
				try {
					return await createSubIssueCloser({
						...(linear ? { linear } : {}),
						...(notion ? { notion } : {}),
						closed: closedSubIssues,
						log,
					})(input);
				} finally {
					try {
						linear?.close();
					} catch {
						// reason: closing a tracker client is cleanup; it must not turn a finished closeout into a failure
					}
					try {
						notion?.close();
					} catch {
						// reason: closing a tracker client is cleanup; it must not turn a finished closeout into a failure
					}
				}
			}
		: undefined;
	const closeSubIssue = options.closeSubIssue ?? gatewayCloseSubIssue;
	return {
		config,
		control,
		complete: engine.complete,
		engine: engine.label,
		engineError: engine.error,
		engineFailover: engine.failover,
		engineReport: engine.report,
		// One limiter per flight: the engine route's own (Omp's native binding feeds it), reused by the think stage.
		...(engine.throttle ? { throttle: engine.throttle } : {}),
		modelResolution: resolution,
		stateDir,
		...(options.stateLock ? { stateLock: options.stateLock } : {}),
		...(options.answers ? { answers: options.answers } : {}),
		armedSkip,
		surface: host,
		conversation: recentConversationFromTranscript,
		brief: (input) =>
			fetchBrief(input, env, config.substrate.url, {
				backend: config.substrate.backend,
				gateway: config.gateway,
			}),
		// On Hermes the kickoff skill creates rows through `track complete`, so an abandoned or killed hook never leaves orphan rows.
		track:
			host !== "hermes" && trackingEnabled(config, control, env)
				? (options.createTracker ?? createGatewayTracker)(config, {
						log,
						correlationId: turn.correlationId,
					})
				: undefined,
		correlationId: turn.correlationId,
		...(closeSubIssue ? { closeSubIssue } : {}),
		trackingOff: trackingOff(config, control),
		trackCommand: trackCommand(),
		progress: options.progress,
		// The plan gate itself runs in runPromptSubmit (AD-P1); the host's env holds its key and URL override.
		decisionsDeps: { env, ...(options.fetch ? { fetch: options.fetch } : {}) },
		...(options.recall ? { recall: options.recall } : {}),
		...(options.ground ? { ground: options.ground } : {}),
		...(options.realmProbe ? { realmProbe: options.realmProbe } : {}),
		...(options.think ? { think: options.think } : {}),
		...(options.onUplift ? { onUplift: options.onUplift } : {}),
		signal: options.signal,
	};
}

/**
 * The caller's response for a planned turn: the context, the plan's paths and carrier, and the record's view.
 * The carrier is written here: a pointer for hosts that drop the context, fail-open.
 */
function projectPlanResponse(
	host: HostId,
	stateDir: string,
	sessionId: string,
	result: PromptSubmitResult & { output: NonNullable<PromptSubmitResult["output"]> },
	resolution: ModelResolution,
	started: number,
	correlationId: string,
): PlanResponse {
	const context = result.output.hookSpecificOutput.additionalContext;
	const specPath = sessionPath(stateDir, sessionId).replace(/\.json$/, ".xml");
	const statePath = sessionPath(stateDir, sessionId);
	const graphId = result.record?.plan?.graphId;
	let carrier: string | undefined;
	try {
		carrier = writePlanCarrier({
			host,
			stateDir,
			sessionId,
			specPath,
			statePath,
			graphId,
			context,
		});
	} catch {
		// reason: fail-open: the carrier is a pointer for hosts that drop context; the plan still stands
	}
	return {
		context,
		specPath,
		statePath,
		graphId,
		carrierPath: carrier,
		correlationId,
		summary: result.output.systemMessage,
		modelResolution: resolution,
		...(result.record
			? {
					view: {
						...buildPlanView(result.record, Date.now() - started),
						...(result.panels ? { panels: result.panels } : {}),
					},
				}
			: {}),
	};
}

async function planPromptTurn(
	request: PlanRequest,
	env: Record<string, string | undefined> = process.env,
	options: PlanOptions = {},
): Promise<PlanResponse> {
	const started = Date.now();
	const skip = (
		reason: string | undefined,
		modelResolution?: ModelResolution,
		cause?: string,
	): PlanResponse => {
		const withResolution = modelResolution ? { modelResolution } : {};
		try {
			// The end event may name the cause; the response keeps the bare stable code.
			const detail = reason && cause ? `${reason} (${cause})` : reason;
			options.progress?.({
				type: "end",
				at: Date.now(),
				outcome: "skipped",
				...(detail ? { detail } : {}),
				...withResolution,
			});
		} catch {
			// reason: fail-open: progress is display only
		}
		return { context: "", skipped: reason, ...withResolution };
	};
	/**
	 * A cancelled turn's response (ULTRATHINK-69/70): the stable `aborted` code plus its provenance record. The
	 * source comes from the host's declared `abortSource`, else from the aborting error itself, else `unknown`.
	 */
	const abortSkip = (modelResolution?: ModelResolution, error?: unknown): PlanResponse => {
		const carried = error === undefined ? undefined : planningAbortOf(error);
		const abort: PlanningAbortRecord = carried ?? {
			source: options.abortSource ?? (error === undefined ? "unknown" : abortSourceOf(error)),
			reason: PLANNING_CANCELLED_MESSAGE,
			at: new Date().toISOString(),
		};
		return { ...skip("aborted", modelResolution), abort };
	};
	const log = debugLog(env);
	const host = request.host ?? detectHost(env);
	const skipped = skipReason(request, env);
	if (skipped) return skip(skipped);
	const cwd = request.cwd?.trim() || process.cwd();
	// A host that gives no session id gets a fresh turn id: the same id names the record, spec and carrier this turn writes.
	const sessionId = hostSessionId(request.session_id) ?? newTurnSessionId();
	if (request.invalidHost) {
		// An entry handed a host it does not recognize gets a visible unresolved record, never a detected host's route,
		// control or state. The record uses the §6 vocabulary only: diagnostic host "unknown", no transport, provider or
		// model, and a label generated from these fixed fields; the raw host value never reaches it.
		try {
			const config = options.config ?? loadConfig(claudeConfigPaths(cwd, env));
			const requested = options.control?.engine;
			const unsupported: ModelResolution = {
				version: "1.0.0",
				state: "unresolved",
				host: "unknown",
				source: "none",
				reason: "unsupported-host",
				engineSelection: {
					engine: requested ?? config.think.engine,
					source: requested === undefined ? "config" : "control",
					nativeOptOut: false,
				},
				modelKnown: false,
				label: "unknown:unresolved [unsupported-host]",
			};
			return {
				...skip(unsupported.reason, unsupported),
				summary: `Prompt Uplift skipped · ${unsupported.label}`,
			};
		} catch {
			return skip("engine-error");
		}
	}
	// An Omp subagent never reaches this point: the extension (`isSubagentSession`, O(1)) gates it before it plans, so
	// there is no synchronous session-store scan here.
	let text = request.prompt ?? "";
	let skill: SkillInvocation | undefined;
	// Supplied config, control and stateDir are this flight's captured values, never alternate stores. The armed skip is
	// per session: it is read from, and cleared in, the one state directory planning, carriers and commands share.
	const stateDir = options.stateDir ?? resolveStateDir({ ...env, ULTRATHINK_HOST: host });
	const armedRead = readSkipOnceStamp(stateDir, sessionId);
	const skipArmed = armedRead !== undefined;
	let control: ControlState = options.control ?? {};
	try {
		const target = precheckTarget(text, cwd, host, skipArmed);
		if ("skip" in target) return skip(target.skip);
		text = target.text;
		skill = target.skill;
		control = options.control ?? readControl(stateDir, { log });
	} catch {
		// reason: fail-open: a throwing skill parser plans the prompt as written
	}
	let resolution: ModelResolution | undefined;
	try {
		const config = options.config ?? loadConfig(claudeConfigPaths(cwd, env));
		// Every uplift skip is decided here, before an engine is selected: the stateless ones (raw:, commands, uplifted XML,
		// graph hand-offs, acks), planning turned off, and an armed /ultrathink-skip, which is consumed and saved now, as the
		// Claude hook does, so a failed engine selection can never leave it armed for a later task.
		const state = upliftState(config, control, skipArmed);
		const decision = decideUplift({ text, source: "user", idle: true }, state);
		if (skipArmed && !state.skipOnce) {
			try {
				clearSkipOnce(stateDir, sessionId, armedRead);
			} catch {
				// reason: fail-open: the skip still applies to this prompt
			}
		}
		if (decision.action !== "uplift") {
			// The response names the real reason (`precheck-trivial`, `precheck-graph-reference`, ...), and `ultrathink status` shows it.
			const why = decision.action === "skip" ? decision.reason : decision.action;
			recordLastSkip(stateDir, why);
			const response = skip(`precheck-${why}`);
			// An over-limit prompt runs unplanned: the summary names the limit, as the Claude hook's notice does.
			return decision.action === "skip" && decision.reason === "over-max-chars"
				? { ...response, summary: overMaxCharsNotice(config.uplift.maxChars) }
				: response;
		}
		// Only eligible input reaches selection, so a skipped prompt never meets the native selector or cancellation. A
		// flight cancelled already selects nothing: no native lookup, auth or inference.
		if (options.signal?.aborted) return abortSkip();
		const engine = await (options.selectEngine ?? selectEngine)(config, control, cwd, {
			host,
			sessionModel: request.model,
			provider: request.provider,
			sessionId: hostSessionId(request.session_id),
			signal: options.signal,
			native: options.native,
			purpose: "planning",
		});
		resolution = engine.resolution;
		// A selection skip (unresolved): empty context, the stable reason code, the safe notice and the record.
		if ("skipped" in engine)
			return {
				...skip(engine.skipped, resolution),
				summary: engine.notice ?? `Prompt Uplift skipped · ${resolution.label}`,
			};
		if (options.signal?.aborted) return abortSkip(resolution);
		// Mint exactly once per session uplift (ADR-0018): a session that already carries an id reuses it, so a second prompt or a regeneration never remints.
		const priorCorrelationId = (() => {
			try {
				const prior = readSession(stateDir, sessionId)?.correlationId;
				return isCorrelationId(prior) ? prior : undefined;
			} catch {
				return undefined;
			}
		})();
		const correlationId = priorCorrelationId ?? mintCorrelationId();
		const result = await runPromptSubmit(
			{
				session_id: sessionId,
				prompt: text,
				...(skill ? { skill } : {}),
				cwd,
				transcript_path: request.transcript_path,
			},
			buildHookDeps({
				host,
				env,
				config,
				control,
				engine,
				resolution,
				stateDir,
				armedSkip: armedRead ?? false,
				options,
				correlationId,
			}),
		);
		// A flight cancelled once its plan was built delivers nothing: no carrier, no context.
		if (options.signal?.aborted) return abortSkip(resolution);
		if (result.skipped || !result.output)
			return {
				...skip(result.skipped, resolution),
				...(result.notice ? { summary: result.notice } : {}),
			};
		return projectPlanResponse(
			host,
			stateDir,
			sessionId,
			{ ...result, output: result.output },
			resolution,
			started,
			correlationId,
		);
	} catch (error) {
		// Provider cancellation need not abort the caller's signal. Preserve it here with only the safe selection record.
		if (options.signal?.aborted || isAbortError(error)) return abortSkip(resolution, error);
		return skip("engine-error", resolution, causeOf(error));
	}
}

/**
 * A turn that plans nothing leaves no carrier behind. The planPrompt hosts (Omp, Hermes, Prime Agent) come through here,
 * and the readers of the carrier (Prime Agent's spec(), the Grok Build rule) take it as the session's current plan, so a
 * skip, an engine failure or a planning-off turn must not leave the previous prompt's plan readable. A cancelled flight
 * is the exception: a newer prompt may already own the carrier, and this turn must not clear it. The hook hosts clear in
 * hooks/uplift.ts.
 */
export async function planPrompt(
	request: PlanRequest,
	env: Record<string, string | undefined> = process.env,
	options: PlanOptions = {},
): Promise<PlanResponse> {
	const response = await planPromptTurn(request, env, options);
	// A cancelled turn leaves the carrier alone whatever its skip reason: a newer prompt in the session may already own it.
	const cancelled = response.skipped === "aborted" || options.signal?.aborted === true;
	if (response.skipped !== undefined && !cancelled && !request.invalidHost)
		clearTurnCarrier(request, env, options);
	return response;
}

/** Clears the session's carrier in the state directory planning uses. Fail-open; a host with no session id has none. */
function clearTurnCarrier(
	request: PlanRequest,
	env: Record<string, string | undefined>,
	options: PlanOptions,
): void {
	try {
		const sessionId = hostSessionId(request.session_id);
		if (sessionId === undefined) return;
		const stateDir =
			options.stateDir ??
			resolveStateDir({ ...env, ULTRATHINK_HOST: request.host ?? detectHost(env) });
		clearPlanCarrier(stateDir, sessionId);
	} catch {
		// reason: fail-open: a carrier that cannot be cleared must not turn a skip into an error
	}
}
