// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Prover + gauntlet (Program VI, Phase 165): the hermetic half of the Refutation
 * gauntlet. Every finding goes Adversary -> Prover: a claim that survived the
 * adversary gets a hermetic re-execution of its witness — test runs via
 * `bun test <file>` in a pinned runner, type obligations via `tsc --noEmit`.
 * A refuted finding scores 0 and is shown as refuted; an unproven finding is
 * labeled as such and is never treated as clean.
 *
 * Per-PR cost/latency caps (time, adversary calls, diff slice) degrade along a
 * visible ladder — speculative first, then advisory, then minor; a blocker is
 * never dropped. Degradation is recorded on the coverage line and in the
 * artifact, never a silent pass. All transcripts ride the Phase 162 artifact
 * shape as an extra `gauntlet` field (the validator ignores unknown fields).
 */
import { spawn } from "node:child_process";
import {
	type AdversaryCompleter,
	type AdversaryFinding,
	type AdversaryResult,
	type AdversaryTranscript,
	type FindingTier,
	runAdversary,
} from "./adversary.ts";

/** The witness a drafter cited for a claim: a test file to re-run, or a type obligation to re-check. */
export type ProverWitness = { kind: "test"; file: string } | { kind: "type"; file?: string };

/** A finding entering the gauntlet. */
export interface GauntletFinding {
	id: string;
	claim: string;
	tier: FindingTier;
	score: number;
	path?: string;
	line?: number;
	witness?: ProverWitness;
}

/** What the pinned runner ran and saw: the full transcript of the hermetic re-execution. */
export interface ProverTranscript {
	command: string[];
	exitCode: number | null;
	stdout: string;
	stderr: string;
	durationMs: number;
	timedOut: boolean;
}

export interface ProverResult {
	/** True only when the witness re-executed clean (exit 0). Never true for a missing or failed witness. */
	proven: boolean;
	transcript: ProverTranscript;
	reason?: string;
}

/** What the pinned runner observed: an exit code (null when never spawned) plus captured output. */
export interface ProverOutcome {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut?: boolean;
}

/** Hermetic runner seam: production spawns a pinned child; tests inject a fake. */
export type ProverRunner = (
	command: string[],
	opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<ProverOutcome>;

/** Per-PR caps: adversary calls, wall time, and diff-slice bytes (prompt bytes) consumed so far. */
export interface GauntletBudget {
	maxAdversaryCalls: number;
	maxWallTimeMs: number;
	maxDiffSliceBytes: number;
}

export const DEFAULT_GAUNTLET_BUDGET: GauntletBudget = {
	maxAdversaryCalls: 50,
	maxWallTimeMs: 600_000,
	maxDiffSliceBytes: 512 * 1024,
};

/** Proven: survived the adversary and the witness re-executed clean. Refuted: adversary produced a counterexample. Unproven: no clean re-execution. Degraded: dropped by the budget ladder, never a silent pass. */
export type GauntletStatus = "proven" | "refuted" | "unproven" | "degraded";

export interface GauntletedFinding {
	id: string;
	claim: string;
	tier: FindingTier;
	/** Original score, or 0 when refuted. Unproven/degraded keep theirs and stay labeled. */
	score: number;
	status: GauntletStatus;
	reason?: string;
	adversary?: AdversaryResult;
	prover?: ProverResult;
}

export interface GauntletCoverage {
	total: number;
	proven: number;
	refuted: number;
	unproven: number;
	degraded: number;
	/** Set exactly when coverage was degraded by the budget ladder; names the cap. */
	degradedReason?: string;
}

export interface GauntletResult {
	findings: GauntletedFinding[];
	coverage: GauntletCoverage;
	/** Min original score over non-refuted findings; 100 when every finding was refuted (or there were none). */
	score: number;
	degraded: boolean;
	transcripts: {
		adversary: AdversaryTranscript[];
		prover: ProverTranscript[];
	};
}

/** Ladder priority: blockers first, speculative last (dropped first under budget pressure). */
const TIER_PRIORITY: Record<FindingTier, number> = {
	blocker: 0,
	minor: 1,
	advisory: 2,
	speculative: 3,
};

const DEFAULT_PROVER_TIMEOUT_MS = 300_000;
const OUTPUT_CAP_BYTES = 64 * 1024;

/** Env allowlist for the hermetic child: toolchain plus locale only, never secrets. */
const HERMETIC_ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "CI"] as const;

function hermeticEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {};
	for (const key of HERMETIC_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	env.CI = "1";
	return env;
}

/** The default pinned runner: a child process in `cwd` with a scrubbed env, capped output, and a hard timeout. */
export function createPinnedRunner(): ProverRunner {
	return (command, opts) => {
		const { promise, resolve } = Promise.withResolvers<ProverOutcome>();
		const startedAt = Date.now();
		const child = spawn(command[0] ?? "", command.slice(1), {
			cwd: opts.cwd,
			env: hermeticEnv(),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let capped = false;
		const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
		const onAbort = (): void => child.kill("SIGKILL");
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => {
			if (!capped) {
				stdout += chunk.toString("utf8");
				if (Buffer.byteLength(stdout) > OUTPUT_CAP_BYTES) {
					stdout = stdout.slice(0, OUTPUT_CAP_BYTES);
					capped = true;
				}
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (!capped) {
				stderr += chunk.toString("utf8");
				if (Buffer.byteLength(stderr) > OUTPUT_CAP_BYTES) {
					stderr = stderr.slice(0, OUTPUT_CAP_BYTES);
					capped = true;
				}
			}
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			resolve({
				exitCode: null,
				stdout,
				stderr: `${stderr}${error.message}`.trim(),
			});
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({
				exitCode: code,
				stdout,
				stderr,
				timedOut: Date.now() - startedAt >= opts.timeoutMs && code !== 0,
			});
		});
		return promise;
	};
}

/** The pinned command for a witness: `bun test <file>`, or `tsc --noEmit` for a type obligation. */
export function proverCommand(witness: ProverWitness): string[] {
	if (witness.kind === "test") return ["bun", "test", witness.file];
	return [
		"bunx",
		"--package",
		"typescript@5.9.3",
		"tsc",
		"--noEmit",
		...(witness.file !== undefined ? [witness.file] : []),
	];
}

/**
 * Hermetically re-executes one witness in the pinned runner. Returns
 * `proven: true` only on exit 0; a failed, timed-out, or un-runnable witness is
 * `proven: false` with a reason — never an exception and never clean.
 */
export async function runProver(
	witness: ProverWitness,
	opts: {
		cwd: string;
		runner?: ProverRunner;
		timeoutMs?: number;
		signal?: AbortSignal;
	},
): Promise<ProverResult> {
	const command = proverCommand(witness);
	const runner = opts.runner ?? createPinnedRunner();
	const startedAt = Date.now();
	let outcome: ProverOutcome;
	try {
		outcome = await runner(command, {
			cwd: opts.cwd,
			timeoutMs: opts.timeoutMs ?? DEFAULT_PROVER_TIMEOUT_MS,
			signal: opts.signal,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			proven: false,
			transcript: {
				command,
				exitCode: null,
				stdout: "",
				stderr: message,
				durationMs: Date.now() - startedAt,
				timedOut: false,
			},
			reason: `witness could not run: ${message}`,
		};
	}
	const transcript: ProverTranscript = {
		command,
		exitCode: outcome.exitCode,
		stdout: outcome.stdout,
		stderr: outcome.stderr,
		durationMs: Date.now() - startedAt,
		timedOut: outcome.timedOut ?? false,
	};
	if (outcome.timedOut) return { proven: false, transcript, reason: "witness timed out" };
	if (outcome.exitCode !== 0) {
		return {
			proven: false,
			transcript,
			reason: `witness failed with exit code ${outcome.exitCode ?? "unknown"}`,
		};
	}
	return { proven: true, transcript };
}

function describeWitness(witness: ProverWitness): string {
	return witness.file === undefined ? "tsc --noEmit" : `${witness.kind} witness: ${witness.file}`;
}

/** Runs the full gauntlet: Adversary -> Prover for every finding, blockers first, budget ladder visible. */
export async function runGauntlet(
	findings: readonly GauntletFinding[],
	opts: {
		completer: AdversaryCompleter;
		cwd: string;
		runner?: ProverRunner;
		budget?: GauntletBudget;
		timeoutMs?: number;
		signal?: AbortSignal;
		now?: () => number;
	},
): Promise<GauntletResult> {
	const budget = opts.budget ?? DEFAULT_GAUNTLET_BUDGET;
	const now = opts.now ?? Date.now;
	const startedAt = now();
	const ordered = findings
		.map((finding, index) => ({ finding, index }))
		.sort((a, b) => TIER_PRIORITY[a.finding.tier] - TIER_PRIORITY[b.finding.tier] || a.index - b.index);

	let adversaryCalls = 0;
	let diffSliceBytes = 0;
	let degradedReason: string | undefined;
	const results = new Map<number, GauntletedFinding>();
	const adversaryTranscripts: AdversaryTranscript[] = [];
	const proverTranscripts: ProverTranscript[] = [];

	const degrades = (finding: GauntletFinding): string | undefined => {
		// A blocker is never dropped by the ladder, only by its own run.
		if (finding.tier === "blocker") return undefined;
		if (adversaryCalls >= budget.maxAdversaryCalls)
			return `budget exhausted: adversary calls ${adversaryCalls}/${budget.maxAdversaryCalls}`;
		if (now() - startedAt > budget.maxWallTimeMs)
			return `budget exhausted: wall time ${now() - startedAt}ms/${budget.maxWallTimeMs}ms`;
		if (diffSliceBytes > budget.maxDiffSliceBytes)
			return `budget exhausted: diff slice ${diffSliceBytes}/${budget.maxDiffSliceBytes} bytes`;
		return undefined;
	};

	for (const { finding, index } of ordered) {
		const degrade = degrades(finding);
		if (degrade !== undefined) {
			degradedReason ??= degrade;
			results.set(index, {
				id: finding.id,
				claim: finding.claim,
				tier: finding.tier,
				score: finding.score,
				status: "degraded",
				reason: degrade,
			});
			continue;
		}
		let adversary: AdversaryResult | undefined;
		try {
			adversary = await runAdversary({
				id: finding.id,
				claim: finding.claim,
				tier: finding.tier,
				path: finding.path,
				line: finding.line,
				score: finding.score,
				witnessDescription: finding.witness ? describeWitness(finding.witness) : undefined,
				completer: opts.completer,
				signal: opts.signal,
			});
		} catch (error) {
			// A transport/parse failure is labeled unproven — never a silent pass.
			results.set(index, {
				id: finding.id,
				claim: finding.claim,
				tier: finding.tier,
				score: finding.score,
				status: "unproven",
				reason: `adversary failed: ${error instanceof Error ? error.message : String(error)}`,
			});
			continue;
		}
		adversaryCalls += 1;
		diffSliceBytes += Buffer.byteLength(adversary.transcript.user);
		adversaryTranscripts.push(adversary.transcript);
		if (adversary.verdict.verdict === "refuted") {
			results.set(index, {
				id: finding.id,
				claim: finding.claim,
				tier: finding.tier,
				score: 0,
				status: "refuted",
				reason: adversary.verdict.counterexample,
				adversary,
			});
			continue;
		}
		if (finding.witness === undefined) {
			results.set(index, {
				id: finding.id,
				claim: finding.claim,
				tier: finding.tier,
				score: finding.score,
				status: "unproven",
				reason: "no witness to re-execute",
				adversary,
			});
			continue;
		}
		const prover = await runProver(finding.witness, {
			cwd: opts.cwd,
			runner: opts.runner,
			timeoutMs: opts.timeoutMs,
			signal: opts.signal,
		});
		proverTranscripts.push(prover.transcript);
		results.set(index, {
			id: finding.id,
			claim: finding.claim,
			tier: finding.tier,
			score: finding.score,
			status: prover.proven ? "proven" : "unproven",
			reason: prover.proven ? undefined : prover.reason,
			adversary,
			prover,
		});
	}

	const gauntleted = findings.map((_, index) => results.get(index) as GauntletedFinding);
	const count = (status: GauntletStatus): number =>
		gauntleted.filter((f) => f.status === status).length;
	const nonRefuted = gauntleted.filter((f) => f.status !== "refuted");
	const score =
		nonRefuted.length === 0 ? 100 : Math.min(...nonRefuted.map((f) => f.score));
	const coverage: GauntletCoverage = {
		total: gauntleted.length,
		proven: count("proven"),
		refuted: count("refuted"),
		unproven: count("unproven"),
		degraded: count("degraded"),
		...(degradedReason !== undefined ? { degradedReason } : {}),
	};
	return {
		findings: gauntleted,
		coverage,
		score,
		degraded: coverage.degraded > 0,
		transcripts: { adversary: adversaryTranscripts, prover: proverTranscripts },
	};
}

/**
 * The Phase 162 artifact extra: everything the gauntlet decided, as a `gauntlet`
 * field to spread onto the artifact. The store validator ignores unknown
 * fields, so this extends the artifact without invalidating it.
 */
export function gauntletArtifactExtra(result: GauntletResult): { gauntlet: unknown } {
	return {
		gauntlet: {
			score: result.score,
			degraded: result.degraded,
			coverage: result.coverage,
			findings: result.findings.map((f) => ({
				id: f.id,
				claim: f.claim,
				tier: f.tier,
				score: f.score,
				status: f.status,
				...(f.reason !== undefined ? { reason: f.reason } : {}),
				...(f.adversary !== undefined
					? {
							adversary:
								f.adversary.verdict.verdict === "refuted"
									? { verdict: "refuted", counterexample: f.adversary.verdict.counterexample }
									: { verdict: "survived", refutationLog: f.adversary.verdict.refutationLog },
						}
					: {}),
				...(f.prover !== undefined
					? {
							prover: {
								proven: f.prover.proven,
								command: f.prover.transcript.command,
								exitCode: f.prover.transcript.exitCode,
								stdout: f.prover.transcript.stdout,
								stderr: f.prover.transcript.stderr,
							},
						}
					: {}),
			})),
			transcripts: result.transcripts,
		},
	};
}

/** The glanceable summary: every finding's status and score, degradation and unproven labeled, never silent. */
export function formatGauntletSummary(result: GauntletResult): string {
	const lines = [
		`Gauntlet: ${result.coverage.proven}/${result.coverage.total} proven, ` +
			`${result.coverage.refuted} refuted, ${result.coverage.unproven} unproven, ` +
			`${result.coverage.degraded} degraded (score ${result.score})`,
	];
	if (result.coverage.degradedReason !== undefined) {
		lines.push(`Coverage degraded: ${result.coverage.degradedReason}`);
	}
	for (const finding of result.findings) {
		const detail =
			finding.reason !== undefined ? ` — ${finding.reason.split("\n")[0]}` : "";
		lines.push(
			`- [${finding.status}] ${finding.id} (${finding.tier}, score ${finding.score})${detail}`,
		);
	}
	return lines.join("\n");
}
