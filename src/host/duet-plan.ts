// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Works one duet run: `planPrompt` with the host's own model route behind the write-through journal. Nothing about
 * planning changes; what differs from a prompt hook is where the state lives (the run's directory) and what a dead
 * model means. A hook has to hand something back and falls back to a thinner plan. A run is held instead, and the next
 * worker asks again only what was never answered.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../claude/atomic.ts";
import { type ControlState, readControl, type SessionRecord } from "../claude/state.ts";
import { claudeConfigPaths, loadConfig, type UltrathinkConfig } from "../config.ts";
import { redactSecrets } from "../redact.ts";
import { errorMessage } from "../shared.ts";
import { runUplift } from "../uplift/run.ts";
import type { Checkout } from "./duet-checkout.ts";
import { createWriteThroughJournal, maskTokens } from "./duet-journal.ts";
import {
	appendEvent,
	claimRun,
	DuetError,
	type DuetRun,
	finishRun,
	planPath,
	readRequest,
	readRun,
	runDir,
	stillHeldBy,
} from "./duet-run.ts";
import { selectEngine } from "./engine.ts";
import { checkRecord, decisionsJournalFetch, thinkingOff } from "./grokbot.ts";
import { resolveStateDir } from "./paths.ts";
import { type PlanResponse, planPrompt } from "./plan.ts";

type Outcome = Pick<DuetRun, "status" | "reason" | "plan">;

/**
 * The host's saved planner controls (engine, thinking, questions), with two overrides: a run is started on purpose, so
 * planning is on; and tracking is off, because a run that is resumed must not create tracker rows twice.
 */
function runControl(hostStateDir: string): ControlState {
	return { ...readControl(hostStateDir), enabled: true, trackEnabled: false };
}

/** The project's config without the Jev plan point: whether to plan was settled by whoever started the run. */
function runConfig(cwd: string, env: Record<string, string | undefined>): UltrathinkConfig {
	const config = loadConfig(claudeConfigPaths(cwd, env));
	const points = config.decisions.points.filter((point) => point !== "plan");
	return { ...config, decisions: { ...config.decisions, points } };
}

/** The outcome of a run that produced no plan record. */
function withoutPlan(response: PlanResponse, failures: readonly string[]): Outcome {
	const reason = response.skipped ?? "the planner saved no record";
	// A rule that turns the prompt away does so before an engine is selected, and it would do so again. Every other cause
	// (no login, an engine error, a cancelled call) can be gone by the next resume.
	if (!response.modelResolution && reason !== "engine-error") return { status: "skipped", reason };
	if (failures.length > 0)
		return { status: "held", reason: `no usable answer from the model: ${failures.at(-1)}` };
	return { status: "held", reason: response.summary ?? reason };
}

/**
 * Holds an uplift reply to the planner's own gate before it is stored. The planner would turn a reply it cannot use into
 * the fallback spec and go on to plan every node, and that run could only end as failed.
 */
async function unusableUplift(original: string, answer: string): Promise<string | undefined> {
	const checked = await runUplift({ original, complete: async () => answer });
	return checked.source === "llm" ? undefined : (checked.fallbackReason ?? checked.source);
}

/** Judges the saved record. A shortfall that a missing model answer explains holds the run; any other is final. */
function withPlan(
	statePath: string,
	specPath: string,
	thinkOff: boolean,
	failures: readonly string[],
): Outcome {
	const record = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
	const check = checkRecord(record, { thinkOff });
	if (failures.length > 0 && check.degraded.length > 0)
		return {
			status: "held",
			reason: `model calls without an answer (${check.degraded.join(", ")}): ${failures[0]}`,
		};
	if (!check.ok) return { status: "failed", reason: check.errors.join("; ") };
	return { status: "planned", plan: { statePath, specPath, warnings: check.warnings } };
}

interface WorkOptions {
	checkout: Checkout;
	env?: Record<string, string | undefined>;
	/** Called once this process holds the run and before the first model call. */
	onClaimed?: (run: DuetRun) => void | Promise<void>;
	/** Engine selection seam for tests; defaults to the host's real route. */
	selectEngine?: typeof selectEngine;
}

async function planRun(root: string, run: DuetRun, options: WorkOptions): Promise<Outcome> {
	const { runId } = run;
	const dir = runDir(root, runId);
	const env = { ...(options.env ?? process.env), ULTRATHINK_HOST: run.host };
	const hostStateDir = resolveStateDir(env);
	const controller = new AbortController();
	let failures: () => readonly string[] = () => [];
	const request = readRequest(root, runId);
	const select: typeof selectEngine = async (...args) => {
		const engine = await (options.selectEngine ?? selectEngine)(...args);
		if ("skipped" in engine) return engine;
		appendEvent(root, runId, { type: "engine", label: engine.label });
		const journal = createWriteThroughJournal({
			dir,
			complete: engine.complete,
			reject: async (stage, answer) =>
				stage === "uplift" ? await unusableUplift(request, answer) : undefined,
			beforeCall: () => {
				let ours = false;
				try {
					ours = stillHeldBy(readRun(root, runId), run);
				} finally {
					// A run whose folder was deleted ends like a cancelled one.
					if (!ours) controller.abort();
				}
				if (!ours) throw new DuetError("the run was cancelled");
			},
			onDown: () => controller.abort(),
			onEvent: (event) => appendEvent(root, runId, event),
		});
		failures = journal.failures;
		return { ...engine, complete: journal.complete };
	};
	const response = await planPrompt(
		{
			host: run.host,
			session_id: runId,
			prompt: request,
			cwd: run.project.path,
		},
		env,
		{
			config: runConfig(run.project.path, env),
			control: runControl(hostStateDir),
			stateDir: join(dir, "state"),
			signal: controller.signal,
			fetch: decisionsJournalFetch(dir),
			selectEngine: select,
			createTracker: () => undefined,
		},
	);
	const { statePath, specPath } = response;
	if (response.skipped || !statePath || !specPath) return withoutPlan(response, failures());
	const thinkOff = thinkingOff(hostStateDir, run.project.path, env);
	const outcome = withPlan(statePath, specPath, thinkOff, failures());
	if (outcome.status === "planned")
		writeFileAtomic(planPath(root, runId), `${maskTokens(response.context).trimEnd()}\n`);
	return outcome;
}

/** Claims the run, plans it, and records how it ended. A fault in between holds the run rather than losing it. */
export async function workRun(root: string, runId: string, options: WorkOptions): Promise<DuetRun> {
	const run = claimRun(root, runId, options.checkout);
	let outcome: Outcome;
	try {
		await options.onClaimed?.(run);
		outcome = await planRun(root, run, options);
	} catch (error) {
		outcome = { status: "held", reason: redactSecrets(errorMessage(error)) };
	}
	return finishRun(root, run, outcome);
}
