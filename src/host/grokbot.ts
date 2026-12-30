// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Grok Bot (Desk Lead) native host adapter.
 *
 * The planner's orchestration (`planPrompt` → `runPromptSubmit`) runs unchanged. The one thing swapped is the completer:
 * instead of shelling out to a CLI model, every completion request is written to a journal as a *pending request*
 * (the plugin's own system prompt verbatim + the user payload) and the run is cancelled cleanly at the next stage
 * boundary through the flight's AbortSignal (no fallback, no degraded output, no state write). The host model (Desk Lead)
 * answers the request by following that system prompt exactly; the answer is validated with the plugin's own parsers
 * plus strict desk checks, stored, and the run is resumed. Answered requests replay from the journal, so a resume
 * reaches the next unanswered request. Jev (OpenRouter Decisions) responses are journalled too, so resumes are
 * deterministic and never pay twice.
 *
 * Additive only: no HostId is added (the discovery contract pins `grok-bot` as an external integration); the adapter
 * plans under the no-hook `prime-agent` engine family with its own state directory, and labels its resolution
 * `host:grok-bot`.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CLARIFY_SYSTEM_PROMPT } from "../hitl/prompts.ts";
import { normalizeClarifications } from "../hitl/pipeline.ts";
import { getSecurityLogger } from "../../services/ultrathink/security/events.ts";
import { type LockOptions, withFileLock, writeFileAtomic } from "../claude/atomic.ts";
import { CLI_LOCK, readControl, sessionRecordPath, type SessionRecord } from "../claude/state.ts";
import { claudeConfigPaths, loadConfig } from "../config.ts";
import type { DecisionsFetch } from "../decisions/client.ts";
import { FlightThrottle } from "../resilience/throttle.ts";
import { processIdentity } from "../swarm/lane.ts";
import { DISTILL_SYSTEM } from "../teach/observe.ts";
import {
	extractJsonObject,
	isFallbackGraph,
	normalizeGraph,
	readNodeText,
} from "../think/graph.ts";
import {
	GRAPH_SYSTEM_PROMPT,
	TOT_BRANCH_SYSTEM_PROMPT,
	TOT_SELECTOR_SYSTEM_PROMPT,
} from "../think/prompts.ts";
import {
	MAX_BRANCHES,
	MAX_NODES,
	MAX_STEPS,
	MIN_NODES,
	MIN_STEPS,
	type ThoughtNode,
} from "../think/types.ts";
import { nodeStepTitles, splitRationaleSteps } from "../track/plan.ts";
import { UPLIFT_SYSTEM_PROMPT } from "../uplift/prompt.ts";
import { checkUpliftXml, escapeXml } from "../uplift/xml.ts";
import type { ModelResolution, SelectedEngine } from "./engine.ts";
import { type PlanResponse, planPrompt } from "./plan.ts";
import { appendSessionTransition } from "./session-transitions.ts";

export const GROKBOT_LABEL = "host:grok-bot";
/** The no-hook engine family the adapter plans under (state dir is always explicit). */
export const GROKBOT_ENGINE_HOST = "prime-agent" as const;
const DENSITY_BAND: Readonly<Record<string, readonly [number, number]>> = {
	BUILD_PROMPT: [40, 64],
	CHANGE_PROMPT: [40, 64],
};
const MAX_ANSWER_CHARS = 200_000;
const ROOTS = ["BUILD_PROMPT", "FIX_PROMPT", "RESEARCH_PROMPT", "CHANGE_PROMPT", "UPLIFTED_PROMPT"];
const REQUIRED_SECTIONS = [
	["SYSTEM_ROLE"],
	["CONTEXT", "APP_CONTEXT"],
	["SCOPE"],
	["CONSTRAINTS"],
	["ACCEPTANCE_CRITERIA"],
	["OUT_OF_SCOPE"],
];

export function grokbotStateDir(env: Record<string, string | undefined> = process.env): string {
	const override = env.ULTRATHINK_STATE_DIR?.trim();
	if (override) return override;
	const base = env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "state");
	return join(base, "ultrathink-grokbot");
}

/** The resolution record every grok-bot plan carries: the host model, never a CLI or wire model. */
export function hostResolution(): ModelResolution {
	return {
		version: "1.0.0",
		state: "override",
		host: GROKBOT_ENGINE_HOST,
		source: "host-override",
		reason: "explicit-model",
		engineSelection: { engine: "auto", source: "config", nativeOptOut: false },
		modelKnown: false,
		label: GROKBOT_LABEL,
	};
}

// ---------------------------------------------------------------------------------------------------------------------
// Journal

export type Stage = "uplift" | "graph" | "tot" | "tot-select" | "clarify" | "distill" | "other";

/** Who wrote a pending request. A request whose owner is still running belongs to a run in progress. */
export interface PendingOwner {
	pid: number;
	startTime: string;
	/** The run that wrote the request: unique per run, so a finished run owns nothing. */
	run: string;
}

export interface PendingRequest {
	key: string;
	stage: Stage;
	nodeId?: string;
	nodeKind?: string;
	nodeTitle?: string;
	/** Structured candidate count for tot-select requests, stamped at journal time (F-27). */
	candidateCount?: number;
	/** Presented candidate index attributes (allocated branch indexes, gaps allowed), stamped at journal time (F-23). */
	candidateIndices?: number[];
	system: string;
	user: string;
	createdAt: number;
	owner?: PendingOwner;
}

export interface JournalMeta {
	sessionId: string;
	original?: string;
	cwd?: string;
	transcriptPath?: string;
	status?: "needs-model" | "planned" | "skipped" | "invalid" | "abandoned";
	/** checkRecord's itemised errors for an invalid verdict, so the client result view names the failure instead of only the generic invalid_plan line. */
	checkErrors?: string[];
	/** Per-node counted steps from the same check, kept beside checkErrors for diagnosis. */
	checkStepsPerNode?: Record<string, number>;
	deepened?: boolean;
	updatedAt?: number;
	/** Principal of the hosted service request that started the session; absent for sessions started without one. */
	principal?: string;
}

function sanitizeId(value: string): string {
	return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";
}

export function journalDir(stateDir: string, sessionId: string): string {
	return join(stateDir, "journal", sanitizeId(sessionId));
}

/** The request key `requestKey` produces: 32 lowercase hex characters, the only shape a key may take on disk. */
const REQUEST_KEY_RE = /^[0-9a-f]{32}$/;

function requestKey(system: string, user: string): string {
	return createHash("sha256")
		.update(system)
		.update("\u0000")
		.update(user)
		.digest("hex")
		.slice(0, 32);
}

/** The journal's meta: undefined only when there is none. A meta that exists but cannot be read or parsed throws. */
export function readMeta(dir: string): JournalMeta | undefined {
	try {
		return JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as JournalMeta;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export function writeMeta(dir: string, meta: JournalMeta): void {
	writeFileAtomic(
		join(dir, "meta.json"),
		`${JSON.stringify({ ...meta, updatedAt: Date.now() }, null, 2)}\n`,
	);
}

export function stageOf(system: string): Stage {
	if (system === UPLIFT_SYSTEM_PROMPT) return "uplift";
	if (system === GRAPH_SYSTEM_PROMPT) return "graph";
	if (system === TOT_BRANCH_SYSTEM_PROMPT) return "tot";
	if (system === TOT_SELECTOR_SYSTEM_PROMPT) return "tot-select";
	if (system.startsWith(CLARIFY_SYSTEM_PROMPT.slice(0, 48))) return "clarify";
	if (system === DISTILL_SYSTEM) return "distill";
	return "other";
}

const CURRENT_NODE_RE = /<current_node id="([^"]+)" kind="([^"]+)" title="([^"]*)">/;

export function describeRequest(system: string, user: string, now = Date.now()): PendingRequest {
	const stage = stageOf(system);
	const request: PendingRequest = {
		key: requestKey(system, user),
		stage,
		system,
		user,
		createdAt: now,
	};
	if (stage === "tot" || stage === "tot-select") {
		const match = user.match(CURRENT_NODE_RE);
		if (match) {
			request.nodeId = match[1];
			request.nodeKind = match[2];
			request.nodeTitle = match[3];
		}
	}
	if (stage === "tot-select") {
		request.candidateIndices = presentedCandidateIndices(user);
		request.candidateCount = request.candidateIndices.length;
	}
	return request;
}

export function listPending(dir: string): PendingRequest[] {
	const folder = join(dir, "pending");
	if (!existsSync(folder)) return [];
	const pending: PendingRequest[] = [];
	for (const name of readdirSync(folder)) {
		if (!name.endsWith(".json")) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(join(folder, name), "utf8"));
		} catch {
			parsed = undefined;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			getSecurityLogger().logValidationFailure({
				source: "grokbot",
				resource: "pending",
				details: { field: "file", code: "PARSE_ERROR" },
			});
			continue;
		}
		pending.push(parsed as PendingRequest);
	}
	return pending.sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key));
}

function readAnswer(dir: string, key: string): string | undefined {
	const path = join(dir, "answers", `${key}.txt`);
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** The request a pending or replaced file holds; undefined when the file is unreadable or holds no JSON object. */
function readRequestFile(path: string): PendingRequest | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as PendingRequest)
			: undefined;
	} catch {
		return undefined;
	}
}

export interface JournalCompleter {
	complete: (system: string, user: string, signal?: AbortSignal) => Promise<string>;
	/** Requests that were missing an answer in this run. */
	missed: () => PendingRequest[];
	/** Requests answered from the journal in this run. */
	replayed: () => number;
	/** Clears the debounce timer, if one is pending; call when the run that owns the completer ends. */
	dispose: () => void;
}

function abortError(): Error {
	const error = new Error("ultrathink: waiting for the host model");
	error.name = "AbortError";
	return error;
}

/** Minimal timer port: the platform `setTimeout`/`clearTimeout` by default, or a test double. */
type TimerPort = {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
};

/**
 * On a journal hit returns the stored answer. On a miss writes the pending request, schedules `controller.abort()`
 * after `debounceMs` (so sibling requests of the same dependency level are collected in one pass) and rejects with an
 * AbortError once the flight is cancelled.
 */
export function createJournalCompleter(opts: {
	dir: string;
	controller?: AbortController;
	debounceMs?: number;
	/** Timer port for the debounce; defaults to the platform timers. */
	timers?: TimerPort;
	now?: () => number;
	/** Stamped on every pending request this completer writes; absent for a writer with no run behind it. */
	owner?: PendingOwner;
}): JournalCompleter {
	const missed: PendingRequest[] = [];
	const timers: TimerPort = opts.timers ?? { setTimeout, clearTimeout };
	let replayed = 0;
	let timer: { handle: unknown } | undefined;
	const complete = async (system: string, user: string, signal?: AbortSignal): Promise<string> => {
		const key = requestKey(system, user);
		// A stored answer is replayed only for a stage with a known shape, never for an unrecognised request.
		const answer = stageOf(system) === "other" ? undefined : readAnswer(opts.dir, key);
		if (answer !== undefined) {
			replayed++;
			return answer;
		}
		const described = describeRequest(system, user, (opts.now ?? Date.now)());
		const request = opts.owner ? { ...described, owner: opts.owner } : described;
		writeFileAtomic(
			join(opts.dir, "pending", `${key}.json`),
			`${JSON.stringify(request, null, 2)}\n`,
		);
		missed.push(request);
		const controller = opts.controller;
		if (!controller) throw abortError();
		if (!timer) {
			timer = { handle: timers.setTimeout(() => controller.abort(), opts.debounceMs ?? 250) };
		}
		const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		if (lifetime.aborted) throw abortError();
		await new Promise<void>((resolve) =>
			lifetime.addEventListener("abort", () => resolve(), { once: true }),
		);
		throw abortError();
	};
	const dispose = (): void => {
		if (timer) timers.clearTimeout(timer.handle);
		timer = undefined;
	};
	return { complete, missed: () => [...missed], replayed: () => replayed, dispose };
}

// ---------------------------------------------------------------------------------------------------------------------
// Jev (Decisions) fetch journal

const DECISION_HOSTS = ["openrouter.ai"];

function decisionsUrl(input: unknown): string | undefined {
	const raw =
		typeof input === "string"
			? input
			: input instanceof URL
				? input.href
				: input instanceof Request
					? input.url
					: undefined;
	if (!raw) return undefined;
	try {
		const url = new URL(raw);
		return DECISION_HOSTS.includes(url.hostname) && url.pathname.includes("decision")
			? url.href
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * The fetch the Decisions client gets for a plan. It journals Decisions API calls only: a journalled response (keyed by
 * URL + request body, never headers) replays; a fresh one is stored on success. Credentials are never written. It wraps
 * `base` (the real fetch by default) and patches nothing global: the plan hands it to the Decisions client as its fetch.
 */
export function decisionsJournalFetch(
	dir: string,
	base: DecisionsFetch = globalThis.fetch,
): DecisionsFetch {
	const wrapped: DecisionsFetch = async (input, init) => {
		const url = decisionsUrl(input);
		const body = typeof init?.body === "string" ? init.body : undefined;
		if (!url || body === undefined || (init?.method ?? "GET").toUpperCase() !== "POST")
			return base(input, init);
		const key = createHash("sha256")
			.update(url)
			.update("\u0000")
			.update(body)
			.digest("hex")
			.slice(0, 32);
		const path = join(dir, "decisions", `${key}.json`);
		if (existsSync(path)) {
			const saved = JSON.parse(readFileSync(path, "utf8")) as { status: number; body: string };
			return new Response(saved.body, {
				status: saved.status,
				headers: { "content-type": "application/json" },
			});
		}
		const response = await base(input, init);
		const text = await response.text();
		if (response.ok)
			writeFileAtomic(
				path,
				`${JSON.stringify({ status: response.status, body: text, at: Date.now() })}\n`,
			);
		return new Response(text, {
			status: response.status,
			headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
		});
	};
	return wrapped;
}

// ---------------------------------------------------------------------------------------------------------------------
// Validators: the plugin's own parsers, plus strict desk checks. A failed answer is never stored.

export interface Validation {
	ok: boolean;
	errors: string[];
	info?: Record<string, unknown>;
}

function sectionPresent(xml: string, names: string[]): boolean {
	return names.some((name) => new RegExp(`<${name}\\b`, "i").test(xml));
}

export function validateUplift(raw: string, original: string): Validation {
	const errors: string[] = [];
	const checked = checkUpliftXml(raw, original);
	if (!checked.ok) {
		if (checked.reason === "unclosed_root")
			return {
				ok: false,
				errors: [
					"the uplift reply is cut off: its root element is not closed (answer with the whole document)",
				],
			};
		if (checked.reason === "root_spawn")
			return {
				ok: false,
				errors: [
					"the uplift reply carries a root-level MERGE_GATE/SECRETS/SECURITY_REVIEW section, which is only allowed nested under a surface",
				],
			};
		if (checked.reason === "second_root")
			return {
				ok: false,
				errors: [
					"the uplift reply carries more than one root element (answer with a single document)",
				],
			};
		if (checked.reason === "oversize")
			return {
				ok: false,
				errors: ["the uplift reply exceeds the maximum accepted size"],
			};
		if (checked.reason === "missing_child") {
			const missing = checked.missing.map((name) => `missing required section ${name}`);
			// Sections the plugin's own gate does not demand are still part of the desk's contract.
			if (!sectionPresent(raw, ["OUT_OF_SCOPE"]))
				missing.push("missing required section OUT_OF_SCOPE");
			return { ok: false, errors: missing };
		}
		return {
			ok: false,
			errors: ["not an uplift XML document (root must be one of the uplift roots)"],
		};
	}
	const xml = checked.xml;
	const root = xml.match(/^<([A-Za-z_]+)/)?.[1] ?? "";
	if (!ROOTS.includes(root)) errors.push(`root <${root}> is not one of ${ROOTS.join(", ")}`);
	if (!xml.includes(`<ORIGINAL>${escapeXml(original)}</ORIGINAL>`))
		errors.push("ORIGINAL must hold the user's request verbatim (XML-escaped), byte for byte");
	for (const names of REQUIRED_SECTIONS)
		if (!sectionPresent(xml, names)) errors.push(`missing required section ${names.join(" or ")}`);
	return { ok: errors.length === 0, errors, info: { root, chars: xml.length } };
}

export function validateGraph(raw: string, original: string): Validation {
	const errors: string[] = [];
	const parsed = extractJsonObject(raw);
	const nodes = (parsed as { nodes?: unknown } | undefined)?.nodes;
	if (!Array.isArray(nodes)) return { ok: false, errors: ["graph JSON must have a nodes array"] };
	if (nodes.length < MIN_NODES || nodes.length > MAX_NODES)
		errors.push(`graph must have ${MIN_NODES}-${MAX_NODES} nodes (got ${nodes.length})`);
	const graph = normalizeGraph(parsed, original, MIN_NODES, MAX_NODES);
	if (isFallbackGraph(graph)) errors.push("graph normalized to the fallback graph");
	if (graph.nodes.length !== nodes.length)
		errors.push(`normalization changed the node count (${nodes.length} -> ${graph.nodes.length})`);
	const kinds = graph.nodes.map((node) => node.kind);
	if (kinds[0] !== "understand") errors.push("n1 must be kind understand");
	if (kinds[kinds.length - 1] !== "synthesize")
		errors.push("the last node must be kind synthesize");
	if (!kinds.includes("critique")) errors.push("at least one critique node is required");
	return { ok: errors.length === 0, errors, info: { nodes: graph.nodes.length } };
}

export function validateNodeFill(raw: string, kind: string | undefined): Validation {
	const errors: string[] = [];
	// The desk's answer is judged as written, including a long Verify: or Open questions: close.
	const fill = readNodeText(raw);
	const steps = splitRationaleSteps(fill.thinking);
	if (!/<rationale>/i.test(raw) || !/<conclusion>/i.test(raw))
		errors.push("answer must be <node><rationale>…</rationale><conclusion>…</conclusion></node>");
	if (/&(?:lt|gt|amp|quot|apos);/.test(raw))
		errors.push(
			"do not XML-escape node text: parseNodeFill reads it raw, so entities would reach Linear and Notion verbatim",
		);
	if (steps.length < MIN_STEPS || steps.length > MAX_STEPS)
		errors.push(
			`rationale must have ${MIN_STEPS}-${MAX_STEPS} numbered steps (got ${steps.length})`,
		);
	if (kind === "synthesize") {
		if (!/^\s*WORKFLOW\s*$/m.test(fill.conclusion))
			errors.push("synthesize conclusion needs a WORKFLOW section");
		if (!/^\s*Wave \d+/m.test(fill.conclusion)) errors.push("synthesize WORKFLOW needs Wave lines");
		if ((fill.conclusion.match(/^\s*Verify:/gm) ?? []).length !== 1)
			errors.push("synthesize WORKFLOW must end with exactly one Verify: line");
	}
	if (kind === "critique" && !/Open questions:/.test(fill.conclusion))
		errors.push('critique conclusion must end with an "Open questions:" list');
	return {
		ok: errors.length === 0,
		errors,
		info: {
			steps: steps.length,
			rationaleChars: fill.thinking.length,
			conclusionChars: fill.conclusion.length,
		},
	};
}

export function validateClarify(raw: string, maxQuestions = 4): Validation {
	const parsed = extractJsonObject(raw);
	if (!parsed || typeof parsed !== "object")
		return { ok: false, errors: ["clarify answer must be a JSON object"] };
	const questions = normalizeClarifications(parsed, maxQuestions);
	const rawCount = Array.isArray((parsed as { questions?: unknown }).questions)
		? (parsed as { questions: unknown[] }).questions.length
		: -1;
	const errors: string[] = [];
	if (rawCount < 0) errors.push('clarify JSON needs a "questions" array (may be empty)');
	if (rawCount > maxQuestions) errors.push(`at most ${maxQuestions} questions (got ${rawCount})`);
	if (rawCount > 0 && questions.length === 0) errors.push("no question survived normalization");
	return { ok: errors.length === 0, errors, info: { questions: questions.length } };
}

/**
 * Structured presented-candidate count from a selector payload (F-27): only
 * the `<candidates>…</candidates>` section counts, and only sequential
 * `<candidate index="k">` openings, gaps allowed (F-23; branch conclusions
 * are XML-escaped there, so a literal `<candidate` inside one cannot match).
 * Legacy/index-less candidates never count (F-23): without a structured
 * index a regex count is attacker-influenceable, so record zero presented
 * candidates and fail closed. Text outside the section never counts.
 */
/** F-26: the `<candidates>…</candidates>` section (first close after open), or "" when absent. */
function candidateSection(user: string): string {
	const open = user.indexOf("<candidates>");
	const close = user.indexOf("</candidates>", open);
	if (open === -1 || close === -1 || close < open) return "";
	return user.slice(open + "<candidates>".length, close);
}

function presentedCandidateIndices(user: string): number[] {
	const open = user.indexOf("<candidates>");
	// F-31: first close after open, never lastIndexOf -- a nested
	// </candidates> inside candidate text must not extend the section.
	const close = user.indexOf("</candidates>", open);
	if (open === -1 || close === -1 || close < open) return [];
	const section = user.slice(open + "<candidates>".length, close);
	const indices = [...section.matchAll(/<candidate index="(\d+)"/g)].map((m) => Number(m[1]));
	// F-23: gaps are legitimate (survivors by allocated branch index after
	// failures), so the presented index attributes themselves are the allowed
	// set -- selection is a membership test, not a count bound. Duplicates/zero
	// fail closed (empty set presented).
	if (
		indices.length > 0 &&
		indices.every((k) => Number.isInteger(k) && k >= 1 && k <= MAX_BRANCHES) &&
		new Set(indices).size === indices.length
	)
		return indices;
	// F-29: any duplicate or out-of-range index fails closed (empty set) --
	// sanitising [2,2,5] into [2,5] would validate a selection the strict
	// allocated-index parse rejects. Never dedupe/filter into validity.
	// F-32: indexed-but-all-invalid (e.g. only index 9 over MAX_BRANCHES) fails
	// closed with no presented candidates -- never invent a contiguous 1..n
	// candidate that was never presented.
	// F-31: index-less (positional) payloads fail closed -- without allocated
	// index attributes the positional reply cannot be mapped by the resumed
	// pipeline's parseSelectionReply over allocated indexes without laundering.
	return [];
}

export function validateBranchSelection(
	raw: string,
	request?: Pick<PendingRequest, "user" | "candidateCount" | "candidateIndices">,
): Validation {
	// F-23: membership in the presented index attributes governs, not a count
	// bound -- with gapped indexes (2,5,7) replying 7 is correct and 3 is not
	// presented. Prefer indices stamped at journal time; a legacy
	// candidateCount alone (no recoverable indexes) means contiguous 1..count.
	// F-27: structured journal stamps (candidateIndices, then candidateCount)
	// govern over the heuristic parse of untrusted user text -- injected
	// `<candidate` markup in conclusions must never shrink or shift the bound.
	// The text parse is only a legacy fallback for unstamped payloads.
	const presentedIndices: readonly number[] =
		request === undefined
			? []
			: request.candidateIndices !== undefined
				? Array.isArray(request.candidateIndices) &&
					request.candidateIndices.every(
						(k) => Number.isInteger(k) && k >= 1 && k <= MAX_BRANCHES,
					) &&
					new Set(request.candidateIndices).size === request.candidateIndices.length
					? request.candidateIndices
					: []
				: request.candidateCount !== undefined
					? Number.isInteger(request.candidateCount) &&
						request.candidateCount >= 0 &&
						request.candidateCount <= MAX_BRANCHES
						? // F-26/F-27: the structured stamp governs uniformly. A fully
							// indexed payload presents recoverable allocated indices, so
							// those govern whatever the stamp count (gapped survivors
							// 2,5,7: reply 1 was never presented and must reprompt here,
							// not degrade downstream; reply 7 is correct) -- including a
							// contiguous 1..n payload, which presents exactly 1..n.
							// Every other payload (partially indexed/injected openings,
							// index-less, or no recoverable openings in the section) has
							// no recoverable allocated indices, so the stamp's contiguous
							// 1..count bound is the contract, never inflated past it.
							(() => {
								const parsed = presentedCandidateIndices(request.user ?? "");
								const section = candidateSection(request.user ?? "");
								const openings = section ? (section.match(/<candidate(?=[\s>])/g)?.length ?? 0) : 0;
								const indexed = section
									? (section.match(/<candidate index="\d+"/g)?.length ?? 0)
									: 0;
								if (parsed.length > 0 && openings === indexed && indexed === parsed.length)
									return parsed;
								// F-26/F-29: partially indexed payloads (injected/partial
								// openings) have no recoverable allocated set -- fail closed
								// instead of inventing contiguous 1..count, which the
								// pipeline's allocated-index parse would disagree with.
								if (indexed > 0) return [];
								// F-32: index-less count-stamped payloads fail closed like
								// the unstamped path -- a positional reply cannot be mapped
								// over allocated indices (e.g. [2,5,7]) by indexOf, so
								// inventing contiguous 1..count installs the wrong branch.
								return [];
							})()
						: []
					: (() => {
							// F-31: legacy unstamped payloads use parsed presented indices
							// as the membership set whenever present (gapped survivors);
							// only genuinely index-less payloads count raw openings.
							const user = request.user ?? "";
							// F-30: structured parsed indices govern when present (gapped
							// survivors); count fallback only for index-less payloads.
							const parsed = presentedCandidateIndices(user);
							// F-26: an unstamped contiguous 1..n set is positional
							// presentation, indistinguishable from allocated 1..n --
							// the resumed pipeline parses over allocated indexes
							// (e.g. [2,5,7]), so a positional reply would install the
							// wrong branch under its reason. Fail closed; gapped
							// parsed sets (starting above 1) remain governable.
							if (parsed.length > 0 && parsed.every((k, i) => k === i + 1)) return [];
							if (parsed.length > 0) return parsed;
							// F-31: unstamped index-less payloads fail closed (see
							// presentedCandidateIndices) -- never positional 1..n here.
							return [];
						})();
	const presented = presentedIndices.length;
	// F-28: a payload spanning several nodes (wave-style) cannot bound a
	// per-node selection -- the presented count would be the sum across nodes.
	// Fail closed; production selector payloads carry exactly one current_node.
	if (request !== undefined && ((request.user ?? "").match(/<current_node id="/g)?.length ?? 0) > 1)
		return {
			ok: false,
			errors: ["selector payload spans multiple nodes; per-node selection required"],
		};
	// F-16: a supplied request presenting zero candidates fails closed -- an
	// empty/truncated payload must never validate against the global ceiling.
	if (request !== undefined && presented === 0)
		return {
			ok: false,
			errors: ["selector payload presents no candidates to select from"],
		};
	// F-29: with no request (legacy direct callers that took only raw), bound
	// to 1..MAX_BRANCHES (8), matching what the pipeline actually presents
	// (allocations run to 8 by kind); the old 1..TOT_BRANCHES (5) bound
	// rejected valid selections of branches 6-8.
	const allowed: readonly number[] =
		request !== undefined
			? presentedIndices.filter((k) => k >= 1 && k <= MAX_BRANCHES)
			: Array.from({ length: MAX_BRANCHES }, (_, i) => i + 1);
	// F-27: same whole-reply shape as pipeline parseSelectionReply -- the
	// entire reply must be one <selection> block with a non-empty <reason>,
	// so a reply the journal accepts cannot be rejected (and degrade the
	// node) downstream instead of being reprompted here as invalid.
	const match = raw
		.trim()
		.match(
			/^<selection>\s*<selected>(\d+)<\/selected>\s*<reason>([\s\S]*?)<\/reason>\s*<\/selection>$/,
		);
	const chosen =
		match && match[2]!.trim() !== "" && /^\d+$/.test(match[1]!.trim())
			? Number(match[1]!.trim())
			: undefined;
	// F-27: one strict whole-reply contract with or without a request -- a
	// bare/prose-surrounded <selected> or a missing/empty <reason> is rejected
	// here exactly as parseSelectionReply rejects it downstream, never
	// accepted here only to degrade the node later.
	const looseChosen = chosen;
	return looseChosen === undefined || !allowed.includes(looseChosen)
		? {
				ok: false,
				errors: [
					`answer must be <selection><selected>k</selected><reason>…</reason></selection> with k one of ${allowed.join(", ") || "(none presented)"}`,
				],
			}
		: { ok: true, errors: [], info: { selected: looseChosen } };
}

function validateDistill(raw: string): Validation {
	const parsed = extractJsonObject(raw);
	return parsed && typeof parsed === "object"
		? { ok: true, errors: [] }
		: { ok: false, errors: ["distill answer must be JSON"] };
}

function validateAnswer(
	request: PendingRequest,
	raw: string,
	original: string | undefined,
): Validation {
	if (!raw.trim()) return { ok: false, errors: ["empty answer"] };
	if (raw.length > MAX_ANSWER_CHARS) return { ok: false, errors: ["answer too large"] };
	switch (request.stage) {
		case "uplift":
			return original === undefined
				? { ok: false, errors: ["session has no recorded original"] }
				: validateUplift(raw, original);
		case "graph":
			return validateGraph(raw, original ?? "");
		case "tot":
			return validateNodeFill(raw, request.nodeKind);
		case "tot-select":
			return validateBranchSelection(raw, request);
		case "clarify":
			return validateClarify(raw);
		case "distill":
			return validateDistill(raw);
		default:
			// Only the planner's own stages have a known shape; an answer for any other request is refused, never stored.
			return { ok: false, errors: ["answers for an unrecognised request are not accepted"] };
	}
}

/** Validates then stores an answer and removes its pending file. `replace` overwrites an existing answer (deepen). */
export function storeAnswer(
	dir: string,
	key: string,
	raw: string,
	options: { replace?: boolean; lock?: LockOptions } = {},
): Validation {
	if (!REQUEST_KEY_RE.test(key))
		return {
			ok: false,
			errors: ["answer key must be 32 lowercase hex characters (a request key)"],
		};
	// The journal lives at <stateDir>/journal/<session>. The check and the writes run under the session's record lock,
	// the one every other writer of that session takes, so two answers to one request cannot both be recorded.
	const stateDir = dirname(dirname(dir));
	const sessionId = readMeta(dir)?.sessionId ?? basename(dir);
	return withFileLock(
		sessionRecordPath(stateDir, sessionId),
		(): Validation => {
			const pendingPath = join(dir, "pending", `${key}.json`);
			const requestPath = join(dir, "requests", `${key}.json`);
			const answerPath = join(dir, "answers", `${key}.txt`);
			const source = existsSync(pendingPath)
				? pendingPath
				: options.replace && existsSync(requestPath)
					? requestPath
					: undefined;
			if (!source) return { ok: false, errors: [`no pending request ${key}`] };
			const request = readRequestFile(source);
			if (!request) return { ok: false, errors: [`pending request ${key} is unreadable`] };
			if (existsSync(answerPath) && !options.replace)
				return { ok: false, errors: [`request ${key} is already answered (use --replace)`] };
			const result = validateAnswer(request, raw, readMeta(dir)?.original);
			if (!result.ok) return result;
			writeFileAtomic(answerPath, raw);
			writeFileAtomic(
				join(dir, "requests", `${key}.json`),
				`${JSON.stringify(request, null, 2)}\n`,
			);
			rmSync(pendingPath, { force: true });
			return result;
		},
		{ ...CLI_LOCK, createParent: true, ...options.lock },
	);
}

// ---------------------------------------------------------------------------------------------------------------------
// Plan driver

export interface PlanCheck {
	ok: boolean;
	/** Why there is no plan to use; empty exactly when `ok`. */
	errors: string[];
	/** Shortfalls of a usable plan (shape outside the node or step bounds, degraded stages). Never reject. */
	warnings: string[];
	root?: string;
	nodes: number;
	stepsPerNode: Record<string, number>;
	totalSteps: number;
	band?: readonly [number, number];
	belowBand: boolean;
	degraded: string[];
}

/** Thinking is off when the control says so, otherwise when the loaded config says so. */
export function thinkingOff(
	stateDir: string,
	cwd: string,
	env?: Record<string, string | undefined>,
): boolean {
	const control = readControl(stateDir);
	if (typeof control.thinkEnabled === "boolean") return control.thinkEnabled === false;
	try {
		return loadConfig(claudeConfigPaths(cwd, env)).think.enabled === false;
	} catch {
		return false;
	}
}

/**
 * Judges whether a record holds a plan. Only the absence of one rejects: a failed
 * uplift, no graph, the boilerplate fallback graph, or no filled node. A plan that
 * exists is used whatever its shape, with the shortfalls listed as warnings, so
 * wording a planner chose (steering included) can never invalidate it.
 */
export function checkRecord(
	record: SessionRecord,
	options: { thinkOff?: boolean } = {},
): PlanCheck {
	const errors: string[] = [];
	const warnings: string[] = [];
	const nodes: ThoughtNode[] = record.graph?.nodes ?? [];
	const stepsPerNode: Record<string, number> = {};
	for (const node of nodes) stepsPerNode[node.id] = nodeStepTitles(node).length;
	const totalSteps = Object.values(stepsPerNode).reduce((sum, n) => sum + n, 0);
	const degraded = record.degraded ?? [];
	const graphFree = options.thinkOff === true && nodes.length === 0;
	if (record.result.source !== "llm") errors.push(`uplift source is ${record.result.source}`);
	if (!graphFree) {
		if (nodes.length === 0) errors.push("graph has 0 nodes");
		else if (record.graph && isFallbackGraph(record.graph))
			errors.push("graph is the fallback boilerplate");
		else if (nodes.every((node) => node.degraded)) errors.push("no graph node was filled");
	}
	// Degraded stages explain a rejection; on a usable plan they are a warning.
	if (degraded.length > 0)
		(errors.length > 0 ? errors : warnings).push(`degraded stages: ${degraded.join(", ")}`);
	if (!graphFree && nodes.length > 0) {
		if (nodes.length < MIN_NODES || nodes.length > MAX_NODES)
			warnings.push(`graph has ${nodes.length} nodes`);
		for (const [id, n] of Object.entries(stepsPerNode))
			if (n < MIN_STEPS || n > MAX_STEPS) warnings.push(`${id} has ${n} steps`);
	}
	const root = record.result.root;
	const band = DENSITY_BAND[root];
	const belowBand = !!band && totalSteps < band[0];
	return {
		ok: errors.length === 0,
		errors,
		warnings,
		root,
		nodes: nodes.length,
		stepsPerNode,
		totalSteps,
		...(band ? { band } : {}),
		belowBand,
		degraded,
	};
}

export interface TranscriptCopy {
	path: string;
	/** The file exists but could not be read; the copy is then empty. */
	unreadable: boolean;
}

/**
 * Grok Bot keeps recent turns as simple `{"role":"user"|"assistant","content":"..."}` lines; the plugin's transcript
 * reader only takes Claude Code entries (`{"type":"user","message":{"role","content"}}`) and silently ignores anything
 * else. Writes a Claude-shaped copy into the session journal and returns its path; Claude-shaped lines pass through.
 * A missing file yields an empty copy (no conversation context, as the plugin does). A file that exists but cannot be
 * read also yields an empty copy, with `unreadable` set so the caller can report it.
 */
export function normalizeTranscript(source: string, dir: string): TranscriptCopy {
	let text = "";
	let unreadable = false;
	try {
		text = readFileSync(source, "utf8");
	} catch (error) {
		// a missing transcript is no conversation; any other read failure is reported as unreadable
		unreadable = (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
	const out: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(trimmed);
		} catch {
			// reason: a malformed transcript line is skipped; the other lines still count
			continue;
		}
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as { type?: unknown; role?: unknown; content?: unknown; message?: unknown };
		if (
			(rec.type === "user" || rec.type === "assistant") &&
			rec.message &&
			typeof rec.message === "object"
		) {
			out.push(trimmed);
			continue;
		}
		if (
			(rec.role === "user" || rec.role === "assistant") &&
			(typeof rec.content === "string" || Array.isArray(rec.content))
		) {
			out.push(
				JSON.stringify({ type: rec.role, message: { role: rec.role, content: rec.content } }),
			);
		}
	}
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "transcript.claude.jsonl");
	writeFileSync(path, out.length ? `${out.join("\n")}\n` : "");
	return { path, unreadable };
}

export interface GrokbotPlanInput {
	sessionId: string;
	prompt: string;
	cwd: string;
	transcriptPath?: string;
	stateDir?: string;
	env?: Record<string, string | undefined>;
	debounceMs?: number;
	/** Timer port for the debounce; defaults to the platform timers. */
	timers?: TimerPort;
	/** Re-run a planned session (after `answer --replace`); mints a new graph id. Without it a planned session is returned as is. */
	replan?: boolean;
	/** Plugin entry point; defaults to `planPrompt`. A test seam, never a behavior switch. */
	plan?: typeof planPrompt;
	/** The session lock's options; a test seam for a held lock, never a behavior switch. */
	lock?: LockOptions;
}

export interface GrokbotPlanResult {
	status: "needs-model" | "planned" | "invalid" | "skipped";
	sessionId: string;
	journal: string;
	pending: Array<Pick<PendingRequest, "key" | "stage" | "nodeId" | "nodeKind" | "nodeTitle">>;
	replayed: number;
	skipped?: string;
	response?: PlanResponse;
	check?: PlanCheck;
	/** "unreadable" when the transcript file exists but cannot be read; the plan then ran without a conversation. */
	transcript?: "unreadable";
}

/** This process as the owner of the pending requests a run writes: its pid, start identity and the run's own token. */
function runOwner(run: string): PendingOwner {
	return { pid: process.pid, startTime: processIdentity(process.pid) ?? "", run };
}

/** Runs in progress in this process. A run that has finished owns nothing, even in a process that keeps running. */
const runsInProgress = new Set<string>();

/**
 * Whether a pending request's run is still going. A run in this process is alive while it is in `runsInProgress`; a run
 * in another process is alive while that process runs with the same start identity.
 */
function ownerAlive(owner: PendingOwner | undefined): boolean {
	if (owner === undefined || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
	if (owner.pid === process.pid) return runsInProgress.has(owner.run);
	return processAlive(owner);
}

/** Whether the process a record names still runs: its pid exists and, when recorded, its start identity matches. */
export function processAlive(owner: Pick<PendingOwner, "pid" | "startTime">): boolean {
	try {
		process.kill(owner.pid, 0);
	} catch (error) {
		// EPERM: the pid now belongs to another user's process, which the identity check below tells apart.
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	if (isZombie(owner.pid)) return false;
	if (owner.startTime === "") return true;
	const identity = processIdentity(owner.pid);
	return identity === undefined || identity === owner.startTime;
}

/** An exited process its parent has not collected yet still answers signal 0. Told apart on Linux only. */
function isZombie(pid: number): boolean {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// The state follows the command name, which is in parentheses and may hold any character.
		return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
	} catch {
		// reason: no /proc on this platform, or the process went meanwhile; the identity check decides
		return false;
	}
}

/** The owner a pending file names, or undefined when the file is unreadable or names none. */
function pendingOwner(path: string): PendingOwner | undefined {
	try {
		return (JSON.parse(readFileSync(path, "utf8")) as Partial<PendingRequest>).owner;
	} catch {
		return undefined;
	}
}

/**
 * Drops the pending requests no live run owns. Callers hold the session lock: a run still in progress keeps the requests
 * the host has yet to answer, and an answer that lands first is never swept.
 */
function clearAbandonedPending(dir: string): void {
	const folder = join(dir, "pending");
	if (!existsSync(folder)) return;
	for (const name of readdirSync(folder)) {
		const path = join(folder, name);
		if (!ownerAlive(pendingOwner(path))) rmSync(path, { recursive: true, force: true });
	}
}

export async function runGrokbotPlan(input: GrokbotPlanInput): Promise<GrokbotPlanResult> {
	const env = {
		...(input.env ?? process.env),
		ULTRATHINK_SHIP: "0",
		ULTRATHINK_HOST: GROKBOT_ENGINE_HOST,
	};
	const stateDir = input.stateDir ?? grokbotStateDir(env);
	const dir = journalDir(stateDir, input.sessionId);
	// The original check, the planned short-circuit and the meta write share the session lock, so two plans for one
	// session cannot both record their original: the second reads the first one's original and is refused.
	const existing = sessionRecordPath(stateDir, input.sessionId);
	const early = withFileLock(
		existing,
		(): GrokbotPlanResult | undefined => {
			const meta = readMeta(dir);
			if (meta?.original !== undefined && meta.original !== input.prompt)
				throw new Error("session already holds a different original prompt; use a new session id");
			if (meta?.status === "planned" && !input.replan && existsSync(existing)) {
				const record = JSON.parse(readFileSync(existing, "utf8")) as SessionRecord;
				return {
					status: "planned",
					sessionId: input.sessionId,
					journal: dir,
					pending: [],
					replayed: 0,
					check: checkRecord(record, { thinkOff: thinkingOff(stateDir, input.cwd, env) }),
					response: {
						statePath: existing,
						specPath: existing.replace(/\.json$/, ".xml"),
					} as PlanResponse,
				};
			}
			writeMeta(dir, {
				...meta,
				sessionId: input.sessionId,
				original: input.prompt,
				cwd: input.cwd,
				...(input.transcriptPath ? { transcriptPath: input.transcriptPath } : {}),
				status: "needs-model",
			});
			// W4 (ULTRATHINK-59): the transition ledger records the run's
			// start beside the meta write; best-effort, it never fails a plan.
			appendSessionTransition(dir, {
				to: "needs-model",
				event: "run-started",
				evidence: input.replan ? "replan run started" : "run started",
			});
			clearAbandonedPending(dir);
			return undefined;
		},
		{ ...CLI_LOCK, createParent: true, ...input.lock },
	);
	if (early) return early;
	const owner = runOwner(randomUUID());
	const controller = new AbortController();
	const journal = createJournalCompleter({
		dir,
		controller,
		debounceMs: input.debounceMs,
		timers: input.timers,
		owner,
	});
	const journalFetch = decisionsJournalFetch(dir);
	const resolution = hostResolution();
	let response: PlanResponse;
	let transcript: TranscriptCopy | undefined;
	runsInProgress.add(owner.run);
	try {
		transcript = input.transcriptPath ? normalizeTranscript(input.transcriptPath, dir) : undefined;
		response = await (input.plan ?? planPrompt)(
			{
				host: GROKBOT_ENGINE_HOST,
				session_id: input.sessionId,
				prompt: input.prompt,
				cwd: input.cwd,
				...(transcript ? { transcript_path: transcript.path } : {}),
			},
			env,
			{
				stateDir,
				fetch: journalFetch,
				signal: controller.signal,
				selectEngine: async (): Promise<SelectedEngine> => ({
					label: GROKBOT_LABEL,
					complete: journal.complete,
					error: () => undefined,
					// Journal requests are offline pending-file writes whose flow control is the debounce suspension
					// itself, not provider flights. Declaring the limiter here stops the think stage building its
					// 3-slot provider throttle, whose queue would debounce-abort queued branch requests before they
					// reach the journal, splitting one dependency level's collection across passes. Pipeline fan-out
					// stays bounded by fill concurrency x MAX_BRANCHES, and MAX_NODES x MAX_BRANCHES bounds any legal
					// graph's branch fan-out if a consumer ever acquires it.
					throttle: new FlightThrottle({ max: MAX_NODES * MAX_BRANCHES }),
					resolution,
				}),
				createTracker: () => undefined,
			},
		);
	} finally {
		journal.dispose();
		runsInProgress.delete(owner.run);
	}
	const missed = journal.missed();
	const base = {
		sessionId: input.sessionId,
		journal: dir,
		replayed: journal.replayed(),
		pending: missed.map(({ key, stage, nodeId, nodeKind, nodeTitle }) => ({
			key,
			stage,
			nodeId,
			nodeKind,
			nodeTitle,
		})),
		...(transcript?.unreadable ? { transcript: "unreadable" as const } : {}),
	};
	if (missed.length > 0) {
		writeMeta(dir, { ...readMeta(dir), sessionId: input.sessionId, status: "needs-model" });
		// W4 (ULTRATHINK-59): needs-model is the continuum's gated phase;
		// the pending requests are its named questions.
		appendSessionTransition(dir, {
			to: "needs-model",
			event: "model-requested",
			evidence: `${missed.length} pending model request(s)`,
			questions: base.pending,
		});
		return { status: "needs-model", ...base };
	}
	if (response.skipped || !response.statePath) {
		writeMeta(dir, { ...readMeta(dir), sessionId: input.sessionId, status: "skipped" });
		appendSessionTransition(dir, {
			to: "skipped",
			event: "plan-skipped",
			evidence: response.skipped ?? "plan produced no state path",
		});
		return {
			status: "skipped",
			...base,
			...(response.skipped ? { skipped: response.skipped } : {}),
			response,
		};
	}
	const record = JSON.parse(readFileSync(response.statePath, "utf8")) as SessionRecord;
	const check = checkRecord(record, { thinkOff: thinkingOff(stateDir, input.cwd, env) });
	const status = check.ok ? "planned" : "invalid";
	writeMeta(dir, {
		...readMeta(dir),
		sessionId: input.sessionId,
		status,
		// An invalid verdict persists its checkRecord errors so the client
		// result view can name them; a planned verdict clears any errors a
		// previous run of this session recorded.
		...(check.ok
			? { checkErrors: undefined, checkStepsPerNode: undefined }
			: { checkErrors: check.errors, checkStepsPerNode: check.stepsPerNode }),
	});
	appendSessionTransition(dir, {
		to: status,
		event: "plan-checked",
		evidence: check.ok
			? `plan record ${response.statePath}`
			: check.errors.join("; ").slice(0, 2000),
	});
	return { status, ...base, response, check };
}

/** Nodes to deepen when a BUILD/CHANGE plan lands below its density band: fewest steps first. */
export function deepenTargets(check: PlanCheck): string[] {
	if (!check.belowBand || !check.band) return [];
	let missing = check.band[0] - check.totalSteps;
	const targets: string[] = [];
	for (const [id, n] of Object.entries(check.stepsPerNode).sort((a, b) => a[1] - b[1])) {
		if (missing <= 0) break;
		const room = MAX_STEPS - n;
		if (room <= 0) continue;
		targets.push(id);
		missing -= room;
	}
	return targets;
}
