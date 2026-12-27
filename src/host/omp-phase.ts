// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Omp host side of the GSD phase record. The record is one JSON file per session under `<stateDir>/phase-loop/`,
 * written store-direct: the store serializes writers per record (CAS plus a record-keyed guard), so a held
 * directory lock never blocks a prompt. Any store failure yields one notice and writes nothing. Only a GSD-skill
 * prompt records a phase; plain prompts write nothing. The Omp refusal is advisory; the merge gate enforces the record.
 * Only the restore path still takes the directory lock, to report a quarantined record.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { type LockOptions, withFileLock } from "../claude/atomic.ts";
import { OMP_LOCK } from "../claude/state.ts";
import { redactSecrets } from "../redact.ts";
import { verificationFileName } from "../ship/signals.ts";
import { parseSkillScaffold, parseSlashCommand } from "../uplift/skill.ts";
import type { PhaseLoopStore } from "../workflow/phase-loop-store.ts";
import { type CheckpointReason, fileStore } from "../workflow/phase-loop-store.ts";
import { InvalidTransitionError } from "../workflow/fsm-strict.ts";
import {
	attemptPhase,
	checkpointPhaseLoop,
	open as openHtilEntry,
	type OpenHtilOptions,
	PhaseLoopCorruptError,
	type PhaseAttemptInput,
	type PhaseLoopStatus,
	type PhaseName,
	phaseLoopStatus,
	restorePhaseLoop,
	setActiveGraphContext,
	type TransitionOptions,
} from "../workflow/phase-loop.ts";
import type { PlanView } from "./view.ts";
import { isCorrelationId } from "../workflow/correlation.ts";

export type PhaseReport =
	| { kind: "none"; status?: PhaseLoopStatus }
	| { kind: "message"; text: string; status?: PhaseLoopStatus }
	| { kind: "notice"; text: string; status?: PhaseLoopStatus };

/** The planner result the phase attempt reads: the uplift text and the plan view it came with. */
export interface PhasePlan {
	context: string;
	view?: PlanView;
	/** Graph-level correlation id of the uplift that produced this plan (ADR-0018); stamped on the loop record. */
	correlationId?: string;
}

/** The session whose record is read: the session id is the record key (Q1). */
export interface PhaseSession {
	stateDir: string;
	sessionId: string;
	/** Pinned expansion graph id, when the caller has one at session start. */
	graphId?: string;
	/** Expansion directory the graph pointer is pinned into. */
	outDir?: string;
	/** Graph digest pinned alongside the id; absent pins without a digest check. */
	graphDigest?: string;
}

/** Input for {@link wireAmbiguousGraphContext}: a runtime plus, when known, its pinned expansion identity. */
export interface AmbiguousGraphSessionInput {
	runtimeId: string;
	graphId?: string;
	outDir?: string;
	graphDigest?: string;
}

/**
 * Wires the ambient (ambiguous) graph context for one Omp session: sets it
 * when a pinned expansion identity (`graphId` + `outDir`) is present, clears
 * it otherwise: session start sets and session end clears through the
 * same helper. Never throws; a blank runtime or no graph identity is a no-op
 * (clearing an unset context changes nothing).
 */
export function wireAmbiguousGraphContext(sessionInput: AmbiguousGraphSessionInput): void {
	try {
		const runtimeId = sessionInput?.runtimeId;
		if (typeof runtimeId !== "string" || runtimeId.trim() === "") return;
		const { graphId, outDir, graphDigest } = sessionInput;
		if (
			typeof graphId !== "string" ||
			graphId.trim() === "" ||
			typeof outDir !== "string" ||
			outDir.trim() === "" ||
			(graphDigest !== undefined && (typeof graphDigest !== "string" || graphDigest.trim() === ""))
		) {
			setActiveGraphContext(runtimeId, undefined);
			return;
		}
		setActiveGraphContext(runtimeId, {
			graphId,
			outDir,
			...(graphDigest === undefined ? {} : { graphDigest }),
		});
	} catch {
		// reason: graph context is advisory wiring; a failure must never break session lifecycle
	}
}

const NONE: PhaseReport = { kind: "none" };

/** The CLI's phase-record lock policy: the host's 2 s bound, and the lock's parent directory created on first use. */
const PHASE_LOCK: LockOptions = { ...OMP_LOCK, onTimeout: "throw", createParent: true };

/**
 * GSD commands that record a phase: the stage table in `cursor/pstack.ts`, mapped stage to phase (discuss, plan,
 * execute, review as Verify). `gsd-ship` is left out, since Ship starts only at the merge confirmation, and
 * `gsd-autonomous` is left out, since it runs several phases.
 */
const GSD_PHASE: Record<string, PhaseName> = {
	"gsd-discuss-phase": "Discuss",
	"gsd-plan-phase": "Plan",
	"gsd-ultraplan-phase": "Plan",
	"gsd-spec-phase": "Plan",
	"gsd-execute-phase": "Execute",
	"gsd-fast": "Execute",
	"gsd-quick": "Execute",
	"gsd-quick-batch": "Execute",
	"gsd-verify-work": "Verify",
	"gsd-code-review": "Verify",
	"gsd-ui-review": "Verify",
	"gsd-audit-uat": "Verify",
	"gsd-audit-fix": "Verify",
	"gsd-audit-milestone": "Verify",
};

const LOCK_NOTICE =
	"Ultrathink could not take the phase record lock, so nothing was recorded for this prompt. The plan is delivered as usual.";

const quarantineText = (path: string): string =>
	`Ultrathink's phase record for this session is corrupt and was set aside at ${path}. Nothing was recorded; the phase loop stays blocked until that copy is removed or a valid record replaces it.`;

/** The failure as one redacted line; a corrupt record names the copy it was set aside to. */
function failureText(error: unknown): string {
	if (error instanceof PhaseLoopCorruptError) return quarantineText(error.quarantinedAs);
	const detail = redactSecrets(error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 200);
	return `Ultrathink could not update the phase record (${detail}); nothing was recorded for this prompt. The plan is delivered as usual.`;
}

/**
 * Runs `fn` under the phase-record lock. A lock that cannot be taken runs no `fn`: it yields the lock notice. Any
 * failure, including a lock timeout or a corrupt record, becomes a notice, so the caller never throws.
 */
function underPhaseLock(dir: string, fn: () => PhaseReport): PhaseReport {
	let notTaken = false;
	try {
		return withFileLock(
			dir,
			(): PhaseReport => (notTaken ? { kind: "notice", text: LOCK_NOTICE } : fn()),
			{
				...PHASE_LOCK,
				log: () => {
					notTaken = true;
				},
			},
		);
	} catch (error) {
		return { kind: "notice", text: failureText(error) };
	}
}

/** The phase a GSD-skill prompt records, or undefined for any other prompt. */
function phaseForPrompt(prompt: string): PhaseName | undefined {
	const name = parseSkillScaffold(prompt)?.name ?? parseSlashCommand(prompt)?.name;
	if (name === undefined) return undefined;
	const bare = name.slice(name.lastIndexOf(":") + 1).toLowerCase();
	return Object.hasOwn(GSD_PHASE, bare) ? GSD_PHASE[bare] : undefined;
}

/**
 * The attempt's counts, from the plan view: a complete uplift is the model's own plan text (the fallback template does
 * not count), and an unanswered clarification is a blocking one with no answer.
 */
function attemptInputOf(phase: PhaseName, plan: PhasePlan): PhaseAttemptInput {
	return {
		phase,
		completeUpliftCount: plan.context.trim() !== "" && plan.view?.source === "llm" ? 1 : 0,
		unansweredBlockingClarifications: (plan.view?.clarifications ?? []).filter(
			(item) => item.blocking && (item.answer ?? "").trim() === "",
		).length,
		// Recording layer carries no evidence; gates still refuse blank or mismatched evidence.
		...(phase === "Execute" ? { allowAbsentVerificationCommand: true } : {}),
		...(phase === "Verify" ? { allowAbsentTestRunId: true } : {}),
	};
}

const frontmatterStatus = (text: string): string | undefined => {
	const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
	return block?.match(/^status:\s*["']?([^"'\r\n]+?)["']?\s*$/m)?.[1];
};

/** GSD verification statuses that open an HTIL entry for their phase directory. */
const HTIL_STATUSES: Record<string, true> = { human_needed: true };

/** The names of the subdirectories directly under `dir`, sorted. A missing or unreadable `dir` has none. */
function subdirectories(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		// reason: a missing or unreadable directory has no subdirectories, so there is no phase or verification to read
		return [];
	}
}

/**
 * Phase directories whose verification status opens an HTIL entry: `human_needed`, the human item ADR 0001 defines. Every phase directory
 * is considered. Each phase's verification is its bare `VERIFICATION.md`, else its last `*-VERIFICATION.md`. A passed
 * status, a missing or unreadable file, or no status opens none. Returns the directory names, sorted.
 */
function htilPhases(cwd: string): string[] {
	const phasesDir = join(cwd, ".planning", "phases");
	return subdirectories(phasesDir).filter((phase) => {
		try {
			const file = verificationFileName(readdirSync(join(phasesDir, phase)));
			if (file === undefined) return false;
			const status = frontmatterStatus(readFileSync(join(phasesDir, phase, file), "utf8"));
			return status !== undefined && HTIL_STATUSES[status] === true;
		} catch {
			// reason: an unreadable phase directory or verification file opens no entry
			return false;
		}
	});
}

/** The HTIL entry id of a phase directory's verification (LIFE-05): `verification:<directory name>`. */
export function verificationEntryId(directoryName: string): string {
	return `verification:${directoryName}`;
}

/**
 * Opens an HTIL entry for every `human_needed` phase directory on disk under `cwd` (LIFE-05). The disk is read at each
 * call, so a verification written after the phase's settle-time record is opened before a merge checks the entries. An
 * entry that already exists, open or resolved, is refused by `open`, without a write unless `opts.recordRefusals` is set.
 * A caller that runs this repeatedly leaves it unset: recording the duplicates would evict the accepted transitions from
 * the bounded history. `options.afterShip` is passed only by the merge gate's reconcile, so a Ship-closed loop accepts
 * the entry there and nowhere else.
 */
export function openHtilEntries(
	cwd: string,
	sessionId: string,
	store: PhaseLoopStore,
	options: OpenHtilOptions = {},
	opts?: TransitionOptions,
	strict = false,
): void {
	for (const directory of htilPhases(cwd))
		openHtilEntry(
			sessionId,
			{ id: verificationEntryId(directory), owner: "human" },
			store,
			options,
			{ ...opts, strict: strict || opts?.strict === true },
		);
}

/**
 * The phase directory a phase argument names under `phasesDir`: a full directory name, or a bare phase number such as
 * `110` or `1` (compared by integer value, so `1` names `01-core`). A number that matches no directory, or more than
 * one, names none. Returns the directory name, or null.
 */
export function findPhaseDirectory(phaseArg: string, phasesDir: string): string | null {
	const names = subdirectories(phasesDir);
	if (names.includes(phaseArg)) return phaseArg;
	if (!/^\d+$/.test(phaseArg)) return null;
	const matches = names.filter((name) => {
		const prefix = name.split("-", 1)[0] ?? "";
		return /^\d+$/.test(prefix) && Number(prefix) === Number(phaseArg);
	});
	return matches.length === 1 ? (matches[0] ?? null) : null;
}

/**
 * Attempts the GSD phase a skill prompt names, once its plan has settled. Returns undefined for a prompt that records no
 * phase. An accepted attempt is silent; a refused one is a transcript message; a failure is a notice. The write goes
 * store-direct (the store serializes per record), so a held directory lock never blocks it.
 */
export function recordGsdPhase(options: {
	stateDir: string;
	cwd: string;
	sessionId: string;
	prompt: string;
	plan: PhasePlan;
	now?: string;
	/** Strict FSM opt-in (default false/record): an FSM-illegal transition throws `InvalidTransitionError` to the caller instead of returning a refusal report. */
	strict?: boolean;
}): PhaseReport | undefined {
	const phase = phaseForPrompt(options.prompt);
	if (phase === undefined) return undefined;
	const dir = join(options.stateDir, "phase-loop");
	const at = options.now ?? new Date().toISOString();
	const correlationId = isCorrelationId(options.plan.correlationId)
		? options.plan.correlationId
		: undefined;
	try {
		const store = fileStore(dir);
		// A phase whose verification needs a human opens a high-severity HTIL entry (Q8); an entry already open is refused without a write.
		openHtilEntries(
			options.cwd,
			options.sessionId,
			store,
			{ severity: "high" },
			{
				at,
				source: "omp",
				traceId: `${options.sessionId}:open(HTIL)`,
				...(correlationId ? { correlationId } : {}),
			},
			options.strict ?? false,
		);
		// This host records only for its own session, so the connection check holds for that session.
		const outcome = attemptPhase(
			options.sessionId,
			attemptInputOf(phase, options.plan),
			(runtimeId) => runtimeId === options.sessionId,
			store,
			{
				at,
				source: "omp",
				traceId: `${options.sessionId}:attempt(${phase})`,
				recordRefusals: true,
				strict: options.strict ?? false,
				...(correlationId ? { correlationId } : {}),
			},
		);
		const status = phaseLoopStatus(outcome.state, undefined, at);
		if (outcome.accepted) return { kind: "none", status };
		const refusals = outcome.refusals.join("; ");
		return {
			kind: "message",
			text: `${phase} was not recorded: ${refusals}. The plan is unchanged. This is advisory: the merge gate refuses to merge until the phase record shows the phases in order.`,
			status,
		};
	} catch (error) {
		// Strict callers receive the FSM rejection itself, not a notice.
		if (options.strict === true && error instanceof InvalidTransitionError) throw error;
		return { kind: "notice", text: failureText(error) };
	}
}

/**
 * Restores the session's stored phase record at session start or switch. A restored record is reported as a message; a
 * quarantined one as a notice naming its copy. No record means nothing to report and nothing is locked.
 */
export function restoreSessionPhases(session: PhaseSession): PhaseReport {
	wireAmbiguousGraphContext({
		runtimeId: session.sessionId,
		graphId: session.graphId,
		outDir: session.outDir,
		graphDigest: session.graphDigest,
	});
	const dir = join(session.stateDir, "phase-loop");
	if (session.sessionId === "" || !existsSync(dir)) return NONE;
	return underPhaseLock(dir, (): PhaseReport => {
		const report = restorePhaseLoop(fileStore(dir), session.sessionId);
		if (report.quarantined)
			return { kind: "notice", text: quarantineText(report.quarantinedAs ?? "") };
		if (!report.restored) return NONE;
		const phases = report.state.phaseOrder.join(", ") || "no phases yet";
		const pause = report.checkpoint
			? ` The record holds a ${report.checkpoint.reason} checkpoint from ${report.checkpoint.at}.`
			: "";
		const status = phaseLoopStatus(report.state, report.checkpoint, new Date().toISOString());
		// Read-only enrichment from the derived status signals: an overdue HTIL count
		// and the quorum-short decision ids, appended only when present.
		const overdueCount = status.signals.overdue?.length ?? 0;
		const quorumShort = (status.signals.decisions ?? [])
			.filter((decision) => decision.quorumHave < decision.quorumRequired)
			.map((decision) => decision.decisionId);
		const overdueText =
			overdueCount > 0
				? ` ${overdueCount} HTIL ${overdueCount === 1 ? "entry is" : "entries are"} overdue.`
				: "";
		const quorumText =
			quorumShort.length > 0 ? ` Decisions short of quorum: ${quorumShort.join(", ")}.` : "";
		return {
			kind: "message",
			text: `Ultrathink restored this session's phase loop: ${phases}.${pause}${overdueText}${quorumText}`,
			status,
		};
	});
}

/**
 * Checkpoints the session's stored phase record with `reason`, store-direct (the store serializes per record), so a
 * held directory lock never blocks it. A session with no record, or a completed or cleaned-up loop, has nothing to
 * checkpoint and writes nothing; any
 * store failure is a notice.
 */
function checkpointSessionPhases(
	session: PhaseSession & { at: string },
	reason: CheckpointReason,
): PhaseReport {
	try {
		const dir = join(session.stateDir, "phase-loop");
		if (session.sessionId === "" || !existsSync(dir)) return NONE;
		const store = fileStore(dir);
		const loaded = store.load(session.sessionId);
		if (loaded.status === "absent") return NONE;
		if (loaded.status === "found") {
			// A shipped or cleaned-up loop holds no resumable point, so there is nothing to checkpoint.
			const { lifecycle } = phaseLoopStatus(loaded.record);
			if (lifecycle === "completed" || lifecycle === "cleaned-up") return NONE;
		}
		checkpointPhaseLoop(store, session.sessionId, reason, session.at);
		return NONE;
	} catch (error) {
		return { kind: "notice", text: failureText(error) };
	} finally {
		wireAmbiguousGraphContext({ runtimeId: session.sessionId });
	}
}

/**
 * Checkpoints the session's stored phase record as paused at shutdown. A session with no record has no loop to pause and
 * writes nothing.
 */
export function pauseSessionPhases(session: PhaseSession & { at: string }): PhaseReport {
	return checkpointSessionPhases(session, "pause");
}

/**
 * Checkpoints the session's stored phase record as killed when a host signal ends the process (LIFE-04). The same
 * record, lock and no-record rule as the pause.
 */
export function killSessionPhases(session: PhaseSession & { at: string }): PhaseReport {
	return checkpointSessionPhases(session, "kill");
}

/** The signals the kill hook checkpoints on (LIFE-04): an interrupt and a termination request. */
const KILL_SIGNALS = ["SIGINT", "SIGTERM"] as const;
type KillSignal = (typeof KILL_SIGNALS)[number];

/** Disposes the kill hook registered last. A new install replaces it, so a process holds one hook at a time. */
let activeKillHook: (() => void) | undefined;

/**
 * Checkpoints the live session as killed. The process is ending and has no notice surface, so a failure goes to stderr.
 */
function checkpointOnKill(
	signal: KillSignal,
	live: () => PhaseSession | undefined,
	now: () => number,
): void {
	try {
		const session = live();
		if (session === undefined) return;
		const report = killSessionPhases({ ...session, at: new Date(now()).toISOString() });
		if (report.kind === "notice") process.stderr.write(`[ultrathink] ${signal}: ${report.text}\n`);
	} catch (error) {
		process.stderr.write(`[ultrathink] ${signal}: ${failureText(error)}\n`);
	}
}

/**
 * Installs the host's kill hook (LIFE-04). On SIGINT or SIGTERM the live session's phase record is checkpointed as
 * killed, synchronously and store-direct, before the process ends. When no other listener is registered
 * for the signal, the hook removes its listeners and re-raises the signal, so the exit status is that signal. When
 * another listener is registered, that listener owns termination and the hook only checkpoints. A later install
 * replaces an earlier one. Returns the dispose that removes this registration.
 */
export function installKillCheckpoint(
	live: () => PhaseSession | undefined,
	now: () => number,
): () => void {
	activeKillHook?.();
	const hooks = new Map<KillSignal, () => void>();
	const dispose = (): void => {
		for (const [signal, hook] of hooks) process.removeListener(signal, hook);
		hooks.clear();
		if (activeKillHook === dispose) activeKillHook = undefined;
	};
	for (const signal of KILL_SIGNALS) {
		const hook = (): void => {
			checkpointOnKill(signal, live, now);
			const ours: unknown[] = [...hooks.values()];
			if (process.listeners(signal).some((listener) => !ours.includes(listener))) return;
			dispose();
			process.kill(process.pid, signal);
			// Reached only if the runtime kept a handler for the signal: end with the signal's conventional status.
			process.exit(128 + osConstants.signals[signal]);
		};
		hooks.set(signal, hook);
		process.on(signal, hook);
	}
	activeKillHook = dispose;
	return dispose;
}
