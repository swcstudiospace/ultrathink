// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * `/ultrathink-<verb>` commands, shared by every host: parsing, the tracking gates,
 * and the control actions behind the hooks, `bin/ultrathink`, and `hooks/uplift.ts --ctl`.
 * Control state lives in the host state dir, so each host toggles independently.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { claudeConfigPaths, loadConfig, type UltrathinkConfig, userConfigPath } from "../config.ts";
import {
	defaultOnboardDeps,
	defaultOptions as onboardDefaultOptions,
	onboard,
	renderOnboardJson,
	renderReport,
	renderVerify,
} from "../../scripts/onboard.ts";
import { displayId, formatModelSelection, OPAQUE_MODEL } from "../claude/output.ts";
import { LockTimeoutError, type LockOptions, writeFileAtomic } from "../claude/atomic.ts";
import { runSkillsPrompt } from "../claude/hook.ts";
import {
	armSkipOnce,
	type ControlState,
	readControl,
	readLast,
	readSkipOnce,
	writeControl,
} from "../claude/state.ts";
import { DECISIONS_URL_IGNORED, resolveDecisionsUrl } from "../decisions/client.ts";
import { runDecisionsCommand } from "../decisions/cli.ts";
import { runReviewCommand } from "../review/artifact-cli.ts";
import { runDoctorCommand } from "../doctor/cli.ts";
import { describeJevHealth } from "../decisions/health.ts";
import { decisionsKilled, resolveOpenRouterKey } from "../decisions/gate.ts";
import { grokAuthStatusFresh } from "../grok/auth.ts";
import { type GrokCheckOptions, runGrokCheck } from "../grok/check.ts";
import { type GrokLoginOptions, runGrokLogin } from "../grok/login.ts";
import { grokWireEffort } from "../grok/types.ts";
import { redactSecrets } from "../redact.ts";
import { isOpenRouterModelId, resolveReviewModels } from "../muse/types.ts";
import { formatHitlEcho } from "../hitl/format.ts";
import { detectHost } from "../host/detect.ts";
import { engineLabel, type ModelResolution } from "../host/engine.ts";
import type { HostId } from "../host/types.ts";
import { projectResolution } from "../host/view.ts";
import { THINK_ENGINES, type ThinkEngine } from "../think/types.ts";
import { resolveStateDir } from "../host/paths.ts";
import { hindsightStatusLine } from "../hindsight/settings.ts";
import { runHindsightCommand } from "../hindsight/cli.ts";
import { resolveKnowledgeDir } from "../kb/local-knowledge.ts";
import { storePath } from "../mcp/store.ts";
import { runRagflowCommand } from "../ragflow/cli.ts";
import { runPruneCommand } from "../retention/cli.ts";
import { ragflowStatusLine } from "../ragflow/settings.ts";
import { gatewayStatus, resolveGateway, serviceBackend } from "../gateway/settings.ts";
import { SUBSTRATE_BACKEND_ENV } from "../gateway/types.ts";
import { dispatchStack } from "../stack/cli.ts";
import { stackSummaryLine } from "../stack/summary.ts";
import { resolveSubstrate } from "../substrate/brief.ts";
import { runDataplaneCommand } from "../substrate/dataplane-cli.ts";
import { runTeachCommand } from "../teach/cli.ts";
import { teachStatusLine } from "../teach/status.ts";
import { graphSketch } from "../think/graph.ts";
import { lastSkipLine } from "./skip.ts";
import { grokUserQuery, parseSlashCommand } from "./skill.ts";
import {
	appendLabel,
	eligibility,
	parseReviewLabelArgs,
	readLedger,
} from "../review/calibration.ts";
import { nextEvents, type PhaseLifecycle, type PhaseLoopStatus } from "../workflow/phase-loop.ts";

export type UltrathinkVerb = "quick" | "skip" | "off" | "on" | "track" | "status" | "skills";

export const ULTRATHINK_VERBS: readonly UltrathinkVerb[] = [
	"quick",
	"skip",
	"off",
	"on",
	"track",
	"status",
	"skills",
];

export interface UltrathinkCommand {
	verb: UltrathinkVerb;
	args: string;
}

const USAGE = [
	"Usage: ultrathink <command>",
	"  install [onboard flags]  first-run install: setup, optional logins, MCP choice (same flags as scripts/onboard.ts)",
	"  status                 planning, tracking and engine state",
	"  track off|on|status    keep planning; stop/start creating Linear/Notion rows",
	"  last                   the last uplifted spec",
	"  think on|off|last      Graph of Thought",
	"  hitl on|off|last       HITL clarifications",
	"  grok [status | engine auto|claude|grok|muse | login | check]",
	"  decisions check        one live Jev decision: resolved model, latency, cost",
	"  decisions probe <plan|ship|knowledge|blocking|teachable|skillworthy> <cases.json>",
	"  hindsight check        Hindsight memory server: readiness, health, optional round trip",
	'  ragflow check|datasets|search "<query>"   RAGFlow document search',
	"  review label <headSha> <accepted|rejected|patched> [--finding <id>] [--by <login>] [--author <login>]   append a human outcome label (append-only per finding)",
	"  review model [<vendor/model[:variant]>]   show or set the hierarchy reviewer's OpenRouter model (user config only; ULTRATHINK_REVIEW_MODEL still overrides)",
	"  teach status|list|show|capture|recall|confirm|forget|sync|observe|promote|export   Teachable Moments",
	"In an agent: /ultrathink-status, /ultrathink-off, /ultrathink-on, /ultrathink-skip, /ultrathink-track off|on,",
	"and /ultrathink-quick <message> sends one message as typed (no planning, no Linear/Notion rows).",
	"  dataplane <verb> --graph <id>   report acknowledgements, verdicts and approvals to Substrate's data plane (ULTRATHINK_DATAPLANE=1)",
	"  doctor [--json]        check config files, credentials, state and environment",
	"  stack [--live] [--json] [--strict] [--only <member>] [--timeout <ms>]   five stack links with reason and fix",
	"  prune [--older-than <days>] [--dry-run]   remove session records older than that many days (nothing is removed by default)",
].join("\n");

/** `ultrathink-quick`, Claude's plugin-qualified `ultrathink:ultrathink-quick`, and the older `ultrathink:quick`. */
const VERB_NAME_RE = /^ultrathink(?::ultrathink-|[:-])(.+)$/;

/**
 * "/ultrathink-quick fix the typo", "/ultrathink-track off", Claude's plugin-qualified
 * "/ultrathink:ultrathink-quick …" and its expansion
 * "<command-name>/ultrathink:ultrathink-quick</command-name>…<command-args>fix the typo</command-args>",
 * plus the older "/ultrathink:quick …" and "/ultrathink quick …", also inside Grok's `<user_query>`
 * wrapper. Case-insensitive, args trimmed; undefined for anything else, including unknown verbs.
 */
export function parseUltrathinkCommand(text: string): UltrathinkCommand | undefined {
	const command = parseSlashCommand(grokUserQuery(text) ?? text);
	if (!command) return undefined;
	const name = command.name.toLowerCase();
	const named = VERB_NAME_RE.exec(name);
	let verb = named?.[1];
	let args = command.args ?? "";
	if (!named) {
		if (name !== "ultrathink") return undefined;
		const split = /^(\S+)([\s\S]*)$/.exec(args);
		verb = split?.[1]?.toLowerCase();
		args = split?.[2] ?? "";
	}
	const known = ULTRATHINK_VERBS.find((candidate) => candidate === verb);
	return known ? { verb: known, args: args.trim() } : undefined;
}

/** The planner's own tracker: the control toggle beats config; `ULTRATHINK_TRACK=0` beats both. */
export function trackingEnabled(
	config: UltrathinkConfig,
	control: ControlState,
	env: Record<string, string | undefined> = process.env,
): boolean {
	return (control.trackEnabled ?? config.track.enabled) && env.ULTRATHINK_TRACK !== "0";
}

/** Rows are not wanted at all: tracking turned off, or neither Notion nor Linear configured. Kickoff must not create them either. */
export function trackingOff(config: UltrathinkConfig, control: ControlState): boolean {
	return (
		control.trackEnabled === false ||
		(!config.notion.dataSourceUrl.trim() && !config.linear.team.trim())
	);
}

function flag(value: boolean | undefined, fallback: boolean): string {
	return (value ?? fallback) ? "on" : "off";
}

/** `off` only when no rows are wanted; `kickoff` when config or ULTRATHINK_TRACK=0 stops just the planner's own tracker. */
function trackingLines(config: UltrathinkConfig, state: ControlState): string[] {
	let line = "Tracking: on (Linear/Notion rows)";
	if (state.trackEnabled === false) line = "Tracking: off (Linear/Notion rows)";
	else if (trackingOff(config, state))
		line = "Tracking: on (not configured: set notion.dataSourceUrl / linear.team)";
	else if (!trackingEnabled(config, state))
		line =
			"Tracking: kickoff (planner-side row creation off; /ultrathink-track off stops all rows)";
	return [
		line,
		`Notion: ${config.notion.dataSourceUrl.trim() || "not configured"}`,
		`Linear team: ${config.linear.team.trim() || "not configured"}`,
	];
}

/** `Claude: <model> · auth <auth> · fallback to Grok <on|off>`. */
function claudeStatusLine(config: UltrathinkConfig): string {
	const { claude } = config;
	return `Claude: ${displayId(claude.model, OPAQUE_MODEL)} · auth ${claude.auth} · fallback to Grok ${claude.fallbackToGrok ? "on" : "off"}`;
}

/** `Grok: <model> [@ <effort>] · transport <t> [· home <dir>] [· then <fallbacks>]`. */
function grokTransportLine(config: UltrathinkConfig): string {
	const { grok } = config;
	const effort = grokWireEffort(grok.model, grok.reasoningEffort);
	const then =
		grok.fallbackModels.length > 0
			? ` · then ${grok.fallbackModels.map((model) => displayId(model, OPAQUE_MODEL)).join(", ")}`
			: "";
	// grok.home is user-config only; a path is not a model id, so displayId would mask every absolute path.
	const home = grok.home.trim()
		? ` · home ${redactSecrets(grok.home.trim().replace(/\s+/g, " "))}`
		: "";
	return `Grok: ${displayId(grok.model, OPAQUE_MODEL)}${effort ? ` @ ${effort}` : ""} · transport ${grok.transport}${home}${then}`;
}

/** Where the Agent Substrate brief comes from, if anywhere; the same rule the hooks use. */
function substrateLine(config: UltrathinkConfig, env: Record<string, string | undefined>): string {
	if (env.SUBSTRATE_DISABLED === "1") return "Substrate: off (SUBSTRATE_DISABLED=1)";
	if (serviceBackend(config.substrate.backend, env, SUBSTRATE_BACKEND_ENV) === "gateway") {
		const resolved = resolveGateway(config.gateway, env, { storePath: storePath(env) });
		return `Substrate: gateway · ${gatewayStatus(resolved)}`;
	}
	const target = resolveSubstrate(env, config.substrate.url);
	return target
		? `Substrate: ${target.url} (${target.source})`
		: "Substrate: off (optional: set substrate.url or SUBSTRATE_URL)";
}

/** Ship is opt-in; `ULTRATHINK_SHIP=0` turns it off for this shell whatever the config says. */
function shipLine(config: UltrathinkConfig, env: Record<string, string | undefined>): string {
	const { ship } = config;
	if (!ship.enabled) return "Ship: off (opt-in: set ship.enabled)";
	if (env.ULTRATHINK_SHIP === "0") return "Ship: off (ULTRATHINK_SHIP=0)";
	return `Ship: on · auto-merge ${ship.autoMerge ? "on" : "off"} · delete branch ${ship.deleteBranch ? "on" : "off"}`;
}

/** The knowledge-base prefetch is opt-in and runs only with HITL on; it reads the local KB directory only. */
function knowledgeLine(
	config: UltrathinkConfig,
	state: ControlState,
	env: Record<string, string | undefined>,
	cwd: string,
): string {
	if (!config.hitl.knowledgeBase) return "Knowledge base: off (opt-in: set hitl.knowledgeBase)";
	if (!(state.hitlEnabled ?? config.hitl.enabled))
		return "Knowledge base: on · not read while HITL is off";
	const dir = resolveKnowledgeDir(config, { cwd, env });
	return existsSync(dir)
		? `Knowledge base: on · local · ${dir}`
		: `Knowledge base: on · local · ${dir} (not synced; run bin/ultrathink-kb sync)`;
}

/** Jev Decisions are always on and need a key; the key's source is shown, never the key. `ULTRATHINK_DECISIONS=0`
 *  turns them off for this shell whatever the config says. */
function decisionsLine(
	config: UltrathinkConfig,
	env: Record<string, string | undefined>,
	stateDir: string,
): string {
	const { decisions } = config;
	if (decisionsKilled(env)) return "Decisions: off (ULTRATHINK_DECISIONS=0)";
	const key = resolveOpenRouterKey(storePath(env), env);
	if (!key) {
		return "Decisions: on · no Jev key (bin/ultrathink-mcp auth set-key openrouter --stdin or ULTRATHINK_OPENROUTER_KEY)";
	}
	const points = decisions.points.length ? decisions.points.join(", ") : "no points";
	const endpoint = resolveDecisionsUrl(env);
	const url =
		endpoint.source === "ULTRATHINK_DECISIONS_URL"
			? ` · url ${endpoint.url}`
			: endpoint.ignored
				? DECISIONS_URL_IGNORED
				: "";
	const breaker = describeJevHealth(stateDir, Date.now());
	const zdr = decisions.zdr ? "on" : "off";
	return `Decisions: on · ${decisions.model} · ${points} · provider openrouter · key from ${key.source} · zdr ${zdr}${url}${breaker ? ` · ${breaker}` : ""}`;
}

async function grokOauthLine(config: UltrathinkConfig): Promise<string> {
	const auth = await grokAuthStatusFresh({
		home: config.grok.home || undefined,
		bin: config.grok.bin,
	});
	if (!auth.loggedIn) return "SuperGrok OAuth: not logged in (run grok login)";
	if (auth.expired) return "SuperGrok OAuth: expired (run grok login)";
	return `SuperGrok OAuth: ${auth.email ?? "logged in"}${auth.expiresAt ? ` · expires ${auth.expiresAt}` : ""}`;
}

/**
 * The configured engine request, where it comes from and Omp's native opt-out, kept apart from model state: the Engine
 * line is the current model label and `Last planned resolution` the saved plan's (§9 path 6).
 */
function engineRequestLine(config: UltrathinkConfig, state: ControlState, host: HostId): string {
	const engine = state.engine ?? config.think.engine;
	const optOut = host === "omp" && engine !== "auto" ? ", native opt-out" : "";
	return `Engine request: ${engine} (${state.engine === undefined ? "config" : "control"}${optOut}) · concurrency ${config.claude.concurrency}`;
}

/** Whether a phase-loop status carries an FSM section worth showing: present and (counts nonzero or refusals exist). */
function hasFsmSection(status: PhaseLoopStatus): boolean {
	const fsm = status.fsm;
	return (
		fsm !== undefined &&
		(fsm.attempts > 0 || fsm.accepted > 0 || fsm.refused > 0 || fsm.recentRefusals.length > 0)
	);
}

/**
 * One compact FSM line for the ultrathink status output: attempt/accepted/refused
 * counts plus the latest refusal, capped to a single line. `undefined` when the
 * status carries no FSM section or every count is zero with no refusals.
 */
export function fsmStatusLine(status: PhaseLoopStatus): string | undefined {
	if (!hasFsmSection(status)) return undefined;
	const fsm = status.fsm;
	if (fsm === undefined) return undefined;
	const line = `FSM attempts=${fsm.attempts} accepted=${fsm.accepted} refused=${fsm.refused}`;
	const latest = fsm.recentRefusals.at(-1);
	const refusal = latest?.refusals[0];
	if (latest === undefined || refusal === undefined) return line;
	const text = `${latest.event}: ${refusal}`.replace(/\s+/g, " ").trim();
	return `${line} · latest ${text}`;
}

/**
 * The FSM section for `--json` status output, from the same status object: the
 * `fsm` section itself (additive only - callers spread it into their own object,
 * leaving every existing key untouched). `undefined` under the same empty rule
 * as the text line.
 */
export function fsmStatusJson(status: PhaseLoopStatus): PhaseLoopStatus["fsm"] | undefined {
	return hasFsmSection(status) ? status.fsm : undefined;
}

/** Lifecycle states in table order for the `--fsm` doctor view. */
export const PHASE_LIFECYCLES: readonly PhaseLifecycle[] = [
	"ready",
	"discussing",
	"planning",
	"executing",
	"verifying",
	"awaiting-decision",
	"blocked",
	"paused",
	"failed",
	"completed",
	"cleaned-up",
];

/** One legal-transition table row: a lifecycle state and its allowed events. */
export interface FsmTableRow {
	state: PhaseLifecycle;
	events: readonly string[];
}

/** Legal-transition table rows for every lifecycle state, via phase-loop's `nextEvents`. */
export function fsmTableRows(): readonly FsmTableRow[] {
	return PHASE_LIFECYCLES.map((state) => ({ state, events: nextEvents(state) }));
}

/** The full FSM observability view as text lines: counts (or zeros without a loop), a header, one row per state. */
export function fsmDetailText(status?: PhaseLoopStatus): string[] {
	const counts = status === undefined ? undefined : fsmStatusLine(status);
	const lines = [counts ?? "FSM attempts=0 accepted=0 refused=0", "FSM transitions:"];
	for (const row of fsmTableRows()) {
		lines.push(`${row.state} -> ${row.events.length > 0 ? row.events.join(", ") : "(none)"}`);
	}
	return lines;
}

/** The full FSM observability view as JSON data: the `fsm` section (zeros without a loop) plus additive `fsmTable`. */
export function fsmDetailJson(status?: PhaseLoopStatus): {
	fsm: NonNullable<PhaseLoopStatus["fsm"]>;
	fsmTable: readonly FsmTableRow[];
} {
	return {
		fsm: (status === undefined ? undefined : fsmStatusJson(status)) ?? {
			attempts: 0,
			accepted: 0,
			refused: 0,
			recentRefusals: [],
		},
		fsmTable: fsmTableRows(),
	};
}

/**
 * `live` is the host's in-memory projection of its latest observed resolution (Omp), shown as the current Engine label;
 * nothing here looks a model up or authenticates for it. The saved successful plan's record shows as `Last planned
 * resolution`, never as current detection (§9 path 6); together they replace the universal `Model: <claude.model>` line.
 */
async function statusText(
	config: UltrathinkConfig,
	state: ControlState,
	stateDir: string,
	host: HostId,
	cwd: string,
	live?: ModelResolution,
	skipArmed = false,
	phaseLoopStatus?: PhaseLoopStatus,
): Promise<string> {
	const last = readLast(stateDir);
	const lines = [
		`Prompt Uplift ${flag(state.enabled, config.uplift.enabled)}${skipArmed ? " (skipping next prompt)" : ""}`,
		`Engine: ${engineLabel(config, state, host, live)}`,
		claudeStatusLine(config),
		grokTransportLine(config),
		await grokOauthLine(config),
		`Graph of Thought ${flag(state.thinkEnabled, config.think.enabled)}`,
		`HITL clarifications ${flag(state.hitlEnabled, config.hitl.enabled)} · max ${config.hitl.maxQuestions}`,
		...trackingLines(config, state),
		substrateLine(config, process.env),
		shipLine(config, process.env),
		knowledgeLine(config, state, process.env, cwd),
		decisionsLine(config, process.env, stateDir),
		hindsightStatusLine(config.hindsight, process.env, storePath(process.env), config.gateway),
		ragflowStatusLine(config.ragflow, process.env, storePath(process.env), config.gateway),
		teachStatusLine(
			{ teach: config.teach, hindsight: config.hindsight, gateway: config.gateway },
			process.env,
			storePath(process.env),
			stateDir,
		),
		stackSummaryLine(config, process.env),
		engineRequestLine(config, state, host),
		`State: ${stateDir}`,
	];
	if (last)
		lines.push(
			`Last: ${last.result.root} · ${last.result.source}${last.graph ? ` · ${last.graph.nodes.length} nodes` : ""}`,
		);
	const planned = projectResolution(last?.modelResolution);
	if (planned) lines.push(`Last planned resolution: ${formatModelSelection(planned)}`);
	const skipped = lastSkipLine(stateDir);
	if (skipped) lines.push(skipped);
	const fsm = phaseLoopStatus === undefined ? undefined : fsmStatusLine(phaseLoopStatus);
	if (fsm) lines.push(fsm);
	return lines.join("\n");
}

const REVIEW_MODEL_USAGE = "Usage: review model [<vendor/model[:variant]>]";

function isRecordValue(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The `review model` status lines: the configured model, plus the env override when one is set. */
function reviewModelStatusText(
	config: UltrathinkConfig,
	env: Record<string, string | undefined>,
): string[] {
	const configured = config.ship.openrouterModel;
	const lines = [`Review OpenRouter model (config): ${configured}`];
	const raw = env.ULTRATHINK_REVIEW_MODEL?.trim();
	if (!raw) {
		lines.push(`Effective: ${configured}`);
		return lines;
	}
	try {
		const resolved = resolveReviewModels(env);
		if (resolved.provider === "openrouter") {
			lines.push(
				`Effective: ${resolved.model} (ULTRATHINK_REVIEW_MODEL overrides the config value)`,
			);
		} else {
			lines.push(
				`ULTRATHINK_REVIEW_MODEL is set (${raw}) and overrides the configured OpenRouter model for review runs`,
			);
		}
	} catch (error) {
		lines.push(
			`ULTRATHINK_REVIEW_MODEL is set but invalid (${error instanceof Error ? error.message : String(error)}); review runs fail closed until it is fixed`,
		);
	}
	return lines;
}

/**
 * Sets `ship.openrouterModel` in the user config file and nothing else: other
 * keys, file mode and the trailing newline survive, and the write is atomic.
 * Never writes a project config. Throws (without writing) when the file is not
 * a JSON object or `ship` is not an object.
 */
function writeUserOpenRouterModel(model: string): string {
	const path = userConfigPath(process.env);
	let root: Record<string, unknown> = {};
	let mode = 0o600;
	let trailingNewline = true;
	if (existsSync(path)) {
		const raw = readFileSync(path, "utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new Error(`${path} is not valid JSON; fix or remove it, then retry`);
		}
		if (!isRecordValue(parsed)) throw new Error(`${path} is not a JSON object; fix it, then retry`);
		root = parsed;
		mode = statSync(path).mode & 0o777;
		trailingNewline = raw.endsWith("\n");
	}
	const ship = root.ship;
	if (ship !== undefined && !isRecordValue(ship))
		throw new Error(`${path}: "ship" is not an object; fix it, then retry`);
	root.ship = { ...(ship ?? {}), openrouterModel: model };
	mkdirSync(dirname(path), { recursive: true });
	writeFileAtomic(path, `${JSON.stringify(root, null, 2)}${trailingNewline ? "\n" : ""}`, { mode });
	return path;
}

/** `review model`: no argument shows the model; one valid argument persists it to the user config. */
function reviewModelText(
	config: UltrathinkConfig,
	env: Record<string, string | undefined>,
	modelArg: string | undefined,
	extraArgs: readonly string[],
): string {
	if (extraArgs.length > 0) return REVIEW_MODEL_USAGE;
	if (modelArg === undefined) return reviewModelStatusText(config, env).join("\n");
	if (!isOpenRouterModelId(modelArg)) {
		return `${REVIEW_MODEL_USAGE}\n${JSON.stringify(modelArg)} is not an OpenRouter model id (<vendor/model>[:variant]); nothing was changed`;
	}
	const previous = config.ship.openrouterModel;
	const path = writeUserOpenRouterModel(modelArg);
	const lines = [`Review OpenRouter model: ${previous} -> ${modelArg} (saved to ${path})`];
	if (env.ULTRATHINK_REVIEW_MODEL?.trim()) {
		lines.push("ULTRATHINK_REVIEW_MODEL is still set and overrides this value for review runs");
	}
	return lines.join("\n");
}

/** What `runControl` needs: the state and working directories, the host, and the session the command is for. */
interface ControlInput {
	stateDir: string;
	cwd: string;
	host?: HostId;
	modelResolution?: ModelResolution;
	sessionId?: string;
	/** Lock options for the control.json writes (tests inject a clock; callers leave it unset). */
	controlLock?: LockOptions;
	/** Phase loop status for the status output's FSM section (callers that have a loop pass it; absent renders nothing). */
	phaseLoopStatus?: PhaseLoopStatus;
}

async function controlText(args: string[], input: ControlInput): Promise<string> {
	const { stateDir, cwd } = input;
	const host = input.host ?? detectHost();
	const live = projectResolution(input.modelResolution);
	// The armed skip belongs to one session. Without its id there is no session to arm or to show as armed.
	const sessionId = input.sessionId?.trim() || undefined;
	const [command = "status", verb = "status", value] = args
		.map((arg) => arg.trim().toLowerCase())
		.filter(Boolean);
	const config = loadConfig(claudeConfigPaths(cwd));
	const state = readControl(stateDir);
	switch (command) {
		case "status": {
			// `--fsm` prints the full FSM observability view (counts plus the
			// legal-transition table); `--fsm --json` prints it as JSON. Plain
			// `status` renders exactly as before.
			const flags = args
				.map((arg) => arg.trim().toLowerCase())
				.filter(Boolean)
				.slice(1);
			if (flags.includes("--fsm")) {
				if (flags.includes("--json")) return JSON.stringify(fsmDetailJson(input.phaseLoopStatus));
				return fsmDetailText(input.phaseLoopStatus).join("\n");
			}
			return await statusText(
				config,
				state,
				stateDir,
				host,
				cwd,
				live,
				sessionId !== undefined && readSkipOnce(stateDir, sessionId),
				input.phaseLoopStatus,
			);
		}
		case "on":
		case "off":
			writeControl(stateDir, { enabled: command === "on" }, input.controlLock);
			return `Prompt Uplift ${command}`;
		case "skip":
			if (sessionId === undefined)
				return "Prompt Uplift skip needs a session id (--session <id>); none was given, so nothing was armed.";
			armSkipOnce(stateDir, sessionId);
			return "Prompt Uplift will skip the next prompt in this session";
		case "last": {
			const last = readLast(stateDir);
			return last
				? `${last.result.root} · ${last.result.source}\n\n${last.result.xml}`
				: "No uplift recorded yet";
		}
		case "track":
			switch (verb) {
				case "on":
				case "off":
					return trackingLines(
						config,
						writeControl(stateDir, { trackEnabled: verb === "on" }, input.controlLock),
					).join("\n");
				case "status":
					return trackingLines(config, state).join("\n");
				default:
					return "Usage: track on|off|status";
			}
		case "think":
			switch (verb) {
				case "on":
				case "off":
					writeControl(stateDir, { thinkEnabled: verb === "on" }, input.controlLock);
					return `Graph of Thought ${verb}`;
				case "last": {
					const last = readLast(stateDir);
					return last?.graph
						? `${last.graph.goal}\n\n${graphSketch(last.graph)}`
						: "No thought graph recorded yet";
				}
				case "status":
					return `Graph of Thought ${flag(state.thinkEnabled, config.think.enabled)}`;
				default:
					return "Usage: think on|off|last|status";
			}
		case "hitl":
			switch (verb) {
				case "on":
				case "off":
					writeControl(stateDir, { hitlEnabled: verb === "on" }, input.controlLock);
					return `HITL clarifications ${verb}`;
				case "last":
					return formatHitlEcho(readLast(stateDir)?.clarifications ?? []);
				case "status":
					return `HITL clarifications ${flag(state.hitlEnabled, config.hitl.enabled)} · max ${config.hitl.maxQuestions}`;
				default:
					return "Usage: hitl on|off|last|status";
			}
		case "grok":
			switch (verb) {
				case "engine": {
					if (!THINK_ENGINES.includes(value as ThinkEngine))
						return "Usage: grok engine auto|claude|grok|muse";
					writeControl(stateDir, { engine: value as ThinkEngine }, input.controlLock);
					return `Thinking engine set to ${engineLabel(config, { ...state, engine: value as ThinkEngine }, host, live)}`;
				}
				case "status":
					return [
						`Engine: ${engineLabel(config, state, host, live)}`,
						claudeStatusLine(config),
						grokTransportLine(config),
						await grokOauthLine(config),
					].join("\n");
				case "login":
				case "check":
					// `args` still holds the caller's case; `verb` above is lower-cased.
					return (
						await runGrokCommand(args.filter((arg) => arg.trim()).slice(1), {
							cwd,
							env: process.env,
						})
					).text;
				default:
					return "Usage: grok [status | engine auto|claude|grok|muse | login | check]";
			}
		case "skills": {
			// Generated skills live in Claude's state dir; the reply is runSkillsPrompt's text.
			if (host !== "claude-code") return "/ultrathink-skills runs on Claude Code only.";
			const rest = args
				.filter((arg) => arg.trim())
				.slice(1)
				.join(" ");
			return (await runSkillsPrompt(`/ultrathink-skills ${rest}`, { config, stateDir })) ?? USAGE;
		}
		case "review": {
			// Raw args keep the model id's case; `verb`/`value` above are lower-cased.
			const rawTokens = args.map((arg) => arg.trim()).filter(Boolean);
			if (verb === "model") {
				return reviewModelText(config, process.env, rawTokens[2], rawTokens.slice(3));
			}
			if (verb !== "label")
				return "Usage: ultrathink review label <headSha> <accepted|rejected|patched> [--finding <id>] [--category <name>] [--by <login>] [--author <login>] | ultrathink review model [<vendor/model[:variant]>]";
			const parsed = parseReviewLabelArgs(args.slice(2));
			if ("error" in parsed) return parsed.error;
			const ledgerPath = join(stateDir, "review-calibration.jsonl");
			const existing = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
			const updated = appendLabel(existing, {
				headSha: parsed.headSha,
				...(parsed.findingId !== undefined ? { findingId: parsed.findingId } : {}),
				...(parsed.category !== undefined ? { category: parsed.category } : {}),
				outcome: parsed.outcome,
				source: "muse",
				model: "muse",
				...(parsed.labelledBy !== undefined ? { labelledBy: parsed.labelledBy } : {}),
				...(parsed.prAuthor !== undefined ? { prAuthor: parsed.prAuthor } : {}),
				labelKind: "human",
				labelledAt: new Date().toISOString(),
			});
			writeFileSync(ledgerPath, updated, "utf8");
			const check = eligibility(readLedger(updated));
			return `Labelled ${parsed.headSha} as ${parsed.outcome}. Confidence gate: ${check.eligible ? "blocking" : "advisory"} (${check.labelledSamples} labelled samples).`;
		}
		default:
			return USAGE;
	}
}

/** One line for a failed control command, secrets redacted; a held control.json lock gets its own wording. */
function controlFailureText(error: unknown): string {
	if (error instanceof LockTimeoutError)
		return "ultrathink: control.json is locked by another process; nothing was changed, try again in a moment";
	const message = redactSecrets(error instanceof Error ? error.message : String(error));
	return `ultrathink: ${message.split("\n")[0]}`;
}

/** `runControl` with the failure kept apart from the text: the CLI exits non-zero on `failed`. Never throws. */
export async function runControlResult(
	args: string[],
	input: ControlInput,
): Promise<{ text: string; failed: boolean }> {
	try {
		return { text: await controlText(args, input), failed: false };
	} catch (error) {
		return { text: controlFailureText(error), failed: true };
	}
}

/**
 * Runs skip|off|on|track on|track off|status plus the legacy --ctl scopes
 * (think/hitl/grok/last) against stateDir and returns the user-facing text.
 * `host` defaults to the detected host. `modelResolution` is the host's live
 * projection of its latest observed resolution (Omp keeps it in extension
 * memory); status shows it without any native lookup or auth.
 * Never throws: an error becomes a one-line message.
 */
export async function runControl(args: string[], input: ControlInput): Promise<string> {
	return (await runControlResult(args, input)).text;
}

/**
 * Splits `--session <id>` out of control args. The id is kept exactly as given (host session ids are case-sensitive), so
 * it is read here, before runControl lower-cases its args. A flag with no value yields no id, which the skip refuses.
 */
export function takeSessionFlag(args: readonly string[]): { sessionId?: string; args: string[] } {
	const at = args.indexOf("--session");
	if (at === -1) return { args: [...args] };
	return {
		sessionId: args[at + 1]?.trim() || undefined,
		args: [...args.slice(0, at), ...args.slice(at + 2)],
	};
}

const GROK_LOGIN_USAGE = "Usage: grok login [--home <dir>] [--write-config]";
const GROK_CHECK_USAGE = "Usage: grok check [--model <id>] [--transport http|cli] [--json]";

/** `login` and `check` need the caller's raw args and an exit code, so they bypass the lower-casing control path. */
function isGrokLaneVerb(verb: string | undefined): boolean {
	const name = verb?.trim().toLowerCase();
	return name === "login" || name === "check";
}

/** A flag's value, or undefined when the flag is last or its value looks like another flag. */
function flagValue(args: readonly string[], at: number): string | undefined {
	const value = args[at + 1];
	return value === undefined || value.startsWith("--") || !value.trim() ? undefined : value;
}

/** `grok login` flags; undefined on any unknown flag, stray argument, repeat or missing value. */
function parseGrokLoginArgs(args: readonly string[]): GrokLoginOptions | undefined {
	const opts: GrokLoginOptions = {};
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--write-config" && opts.writeConfig === undefined) {
			opts.writeConfig = true;
		} else if (args[i] === "--home" && opts.home === undefined) {
			const value = flagValue(args, i);
			if (value === undefined) return undefined;
			opts.home = value;
			i++;
		} else {
			return undefined;
		}
	}
	return opts;
}

/** `grok check` flags; undefined on any unknown flag, stray argument, repeat, missing value or transport other than http|cli. */
function parseGrokCheckArgs(args: readonly string[]): GrokCheckOptions | undefined {
	const opts: GrokCheckOptions = {};
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--json" && opts.json === undefined) {
			opts.json = true;
		} else if (args[i] === "--model" && opts.model === undefined) {
			const value = flagValue(args, i);
			if (value === undefined) return undefined;
			opts.model = value.trim();
			i++;
		} else if (args[i] === "--transport" && opts.transport === undefined) {
			const value = flagValue(args, i);
			if (value !== "http" && value !== "cli") return undefined;
			opts.transport = value;
			i++;
		} else {
			return undefined;
		}
	}
	return opts;
}

/**
 * `grok login|check` with the caller's raw args (case and paths intact). Exit codes come from the modules; a usage
 * error is 2. The module seams exist for tests. Never throws: an error becomes a message with exit 1.
 */
export async function runGrokCommand(
	args: readonly string[],
	input: {
		cwd: string;
		env?: Record<string, string | undefined>;
		check?: typeof runGrokCheck;
		login?: typeof runGrokLogin;
	},
): Promise<{ code: number; text: string }> {
	try {
		const [verb, ...rest] = args;
		const grok = loadConfig(claudeConfigPaths(input.cwd)).grok;
		if (verb?.trim().toLowerCase() === "login") {
			const opts = parseGrokLoginArgs(rest);
			if (!opts) return { code: 2, text: GROK_LOGIN_USAGE };
			const result = await (input.login ?? runGrokLogin)({ grok, env: input.env }, opts);
			return { code: result.exitCode, text: result.text };
		}
		if (verb?.trim().toLowerCase() === "check") {
			const opts = parseGrokCheckArgs(rest);
			if (!opts) return { code: 2, text: GROK_CHECK_USAGE };
			const result = await (input.check ?? runGrokCheck)({ grok }, opts);
			return { code: result.exitCode, text: opts.json ? JSON.stringify(result.json) : result.text };
		}
		return { code: 2, text: `${GROK_LOGIN_USAGE}\n${GROK_CHECK_USAGE}` };
	} catch (error) {
		return {
			code: 1,
			text: `ultrathink: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
		};
	}
}

/** `ULTRATHINK_PRUNE_NOW_MS`: a fixed epoch-ms clock for `prune` (tests); unset or not an integer means the wall clock. */
/**
 * `install` with the caller's raw args: runs the onboarding chain from
 * scripts/onboard.ts (install check → setup → features/MCP choice → MCP
 * probe → optional logins → agents → verify). `--check` and `--repair` are forwarded like
 * every other flag: `--check` runs verify only and no mutating step; `--repair`
 * runs setup + verify, prompts for a remedy for each missing piece that has one,
 * then verifies again.
 * Exit 0 only when verify is green, 1 otherwise, 2 on a usage error. The
 * `chain` seam exists for tests. Never throws.
 */
export async function runInstallCommand(
	args: readonly string[],
	input: {
		env?: Record<string, string | undefined>;
		isTTY?: boolean;
		chain?: (argv: readonly string[]) => Promise<{ code: number; text: string }>;
	} = {},
): Promise<{ code: number; text: string }> {
	try {
		// `--json` is stripped before `defaultOptions`/the chain (which would
		// reject it as unknown). Caveat: this naively steals a `--json` that
		// is actually the value of a preceding flag (e.g. `--notion-title --json`).
		// The `chain` test seam receives the stripped argv and its stub result
		// passes through verbatim (exit codes unchanged).
		const json = args.includes("--json");
		const argv = args.filter((arg) => arg !== "--json");
		if (input.chain) return await input.chain(argv);
		const parsed = onboardDefaultOptions(argv);
		if (typeof parsed === "string") return { code: 2, text: parsed };
		const repoRoot = join(import.meta.dir, "..", "..");
		const env = input.env ?? process.env;
		const nonInteractive = parsed.nonInteractive || !(input.isTTY ?? process.stdin.isTTY);
		const deps = defaultOnboardDeps(repoRoot, env, nonInteractive);
		const result = await onboard({ ...parsed, nonInteractive }, deps);
		if (json) return { code: result.green ? 0 : 1, text: renderOnboardJson(result) };
		const lines = [
			...result.reports.map((report) => renderReport(report)),
			...renderVerify(result.verifyPieces),
			result.green
				? "onboard: green - every piece is in place"
				: "onboard: some pieces are missing - see SKIP/missing lines above",
		];
		return { code: result.green ? 0 : 1, text: lines.join("\n") };
	} catch (error) {
		return {
			code: 1,
			text: `ultrathink: install: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
		};
	}
}

function pruneClock(env: Record<string, string | undefined>): (() => number) | undefined {
	const raw = env.ULTRATHINK_PRUNE_NOW_MS?.trim();
	if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
	const fixed = Number(raw);
	// Number() of a long digit string is Infinity, and a value past the Date range is not a clock: both fall back to the wall clock.
	if (!Number.isSafeInteger(fixed) || fixed > 8.64e15) return undefined;
	return () => fixed;
}

// `bin/ultrathink <verb> [args…]`: the host state dir comes from ULTRATHINK_HOST, else the detected host.
// `install`, `decisions`, `hindsight`, `ragflow`, `teach`, `doctor`, `stack`, `prune`, `review` and `grok login|check` bypass runControl, which lower-cases its args (probe takes a file path; login takes a directory; check takes a model id) and returns no exit code.
if (import.meta.main) {
	const argv = process.argv.slice(2);
	// `--pstack-required` is the CLI alias for ULTRATHINK_PSTACK_STRICT=1 (OQ1):
	// fail closed when the pstack fleet cannot be resolved.
	if (argv.includes("--pstack-required")) process.env.ULTRATHINK_PSTACK_STRICT = "1";
	const service = argv[0]?.trim().toLowerCase();
	const command =
		service === "install"
			? runInstallCommand(argv.slice(1))
			: service === "dataplane"
				? runDataplaneCommand(argv.slice(1))
				: service === "decisions"
					? runDecisionsCommand(argv.slice(1), { cwd: process.cwd(), stateDir: resolveStateDir() })
					: service === "hindsight"
						? runHindsightCommand(argv.slice(1), { cwd: process.cwd(), env: process.env })
						: service === "ragflow"
							? runRagflowCommand(argv.slice(1), { cwd: process.cwd(), env: process.env })
							: service === "teach"
								? runTeachCommand(argv.slice(1), { cwd: process.cwd(), env: process.env })
								: service === "doctor"
									? runDoctorCommand(argv.slice(1)).then(({ output, exitCode }) => ({
											code: exitCode,
											text: output,
										}))
									: service === "stack"
										? dispatchStack(argv.slice(1), { cwd: process.cwd(), env: process.env })
										: service === "prune"
											? runPruneCommand(argv.slice(1), {
													cwd: process.cwd(),
													env: process.env,
													now: pruneClock(process.env),
												}).then(({ output, exitCode }) => ({ code: exitCode, text: output }))
											: service === "review"
												? runReviewCommand(argv.slice(1), { cwd: process.cwd() })
												: service === "grok" && isGrokLaneVerb(argv[1])
													? runGrokCommand(argv.slice(1), { cwd: process.cwd(), env: process.env })
													: undefined;
	if (command) {
		command.then(({ code, text }) => {
			process.stdout.write(`${text}\n`, () => process.exit(code));
		});
	} else {
		const { sessionId, args } = takeSessionFlag(argv);
		runControlResult(args, { stateDir: resolveStateDir(), cwd: process.cwd(), sessionId }).then(
			({ text, failed }) => {
				process.stdout.write(`${text}\n`, () => process.exit(failed ? 1 : 0));
			},
		);
	}
}
