// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Sidecar Omp adapter, the single touchpoint between the pstack skill tree
 * (`adapters/pstack/`) and Omp's native planning surface (`src/host/omp.ts`).
 *
 * Contract: `docs/pstack-omp-adapter.md` §A. Lanes/pool never call Omp
 * directly; all pstack traffic flows through `invoke`, which validates first,
 * enforces a timeout always, retries bounded, and surfaces failures as data
 * (`AdapterResult`), never thrown host state.
 *
 * Failure-domain separation (§B): this module holds no `ctx.models`
 * reference and never imports Omp core, the native call arrives as an
 * injected `run` seam. The default runner fails closed (`ok: false`).
 */
import { statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { redactSecrets } from "../redact.ts";
import { isTransientFailure, unwrapRetryError, withRetry } from "../resilience/retry.ts";
import { abortableSleep } from "../resilience/sleep.ts";
import { isAbortError } from "../shared.ts";
import { resolveVendoredSkillsDir } from "./pool.ts";
import { wireStartupLine } from "./contract.ts";

/** One adapter call: the resolved skill file plus the kickoff-first prompt. */
export interface OmpAdapterCall {
	skillPath: string;
	prompt: string;
	/** Per-task deadline in ms; clamped to the hard ceiling, defaults to the swarm run cap. */
	timeoutMs?: number;
}

type AdapterResult = { ok: true; text: string } | { ok: false; reason: string };

export interface OmpAdapter {
	invoke(call: OmpAdapterCall, signal: AbortSignal): Promise<AdapterResult>;
}

/** The single native call behind the sidecar; injected so the adapter never imports Omp core. */
export type OmpAdapterRunner = (
	input: { skillPath: string; prompt: string },
	signal: AbortSignal,
) => Promise<string>;

export interface OmpAdapterDeps {
	/** Skill tree root; defaults to the vendored `adapters/pstack/skills` dir. */
	skillsDir?: string;
	/** Native runner; absent means unbound and every invoke fails closed. */
	run?: OmpAdapterRunner;
	sleep?: typeof abortableSleep;
	random?: () => number;
	now?: () => number;
	/** `SKILL.md` presence check; defaults to a real `statSync` file probe. */
	isSkillFile?: (skillPath: string) => boolean;
	/** Peer-offered Swarm wire version; resolved once at startup (unknown major throws typed). */
	wireVersion?: string;
}

/**
 * Adapter startup output: names the negotiated Swarm wire version. Callers
 * print it once at process startup; a peer on an unknown major version
 * throws the typed wire refusal here, before any shape traffic.
 */
/** Same retry bounds as native (`src/host/omp.ts` RETRY_POLICY): 3 attempts, 2s→8s with jitter. */
const ADAPTER_RETRY_POLICY = { maxAttempts: 3, baseMs: 2000, capMs: 8000 } as const;
/** Fallback deadline when neither the call nor the env cap names one. */
export const ADAPTER_DEFAULT_TIMEOUT_MS = 300_000;
/** Hard ceiling for any per-task deadline: no opt-out. */
export const ADAPTER_HARD_CEILING_MS = 1_800_000;
/** Redacted failure text is capped before it reaches model-facing text. */
const ADAPTER_MAX_REASON_CHARS = 300;
/** Run cap in seconds, passed through from the swarm lane env. */
const SWARM_RUN_CAP_ENV = "SWARM_AUTONOMOUS_RUN_CAP_S";

/**
 * Poteto kickoff first-line rule per the SKILL.md trigger spec
 * (`potetoWorkerFirstLine`, `src/swarm/teams.ts`). Inlined, rather than
 * importing the lane planner, so the sidecar keeps its own failure domain.
 */
function hasKickoffFirstLine(text: string): boolean {
	return /^Read .*\/worker\.md before anything else\.\s*$/.test(text.split("\n")[0] ?? "");
}

function defaultIsSkillFile(skillPath: string): boolean {
	try {
		return statSync(skillPath).isFile();
	} catch {
		return false;
	}
}

function unboundRunner(): Promise<string> {
	return Promise.reject(new Error("omp adapter unbound: no native runner configured"));
}

/** The invalid reason, or `undefined` when the call may be invoked. */
function validateCall(
	call: OmpAdapterCall,
	skillsDir: string,
	isSkillFile: (skillPath: string) => boolean,
): string | undefined {
	if (typeof call.skillPath !== "string" || !isAbsolute(call.skillPath))
		return "skillPath must be absolute";
	if (skillsDir === "") return "skills dir unavailable";
	const root = resolve(skillsDir);
	const target = resolve(call.skillPath);
	if (target !== root && !target.startsWith(root + sep)) return "skillPath escapes skills dir";
	const file = target.endsWith(`${sep}SKILL.md`) ? target : join(target, "SKILL.md");
	if (!isSkillFile(file)) return "SKILL.md missing";
	if (typeof call.prompt !== "string" || call.prompt.trim() === "")
		return "prompt must be non-empty";
	if (!hasKickoffFirstLine(call.prompt)) return "prompt missing poteto kickoff first line";
	return undefined;
}

/**
 * Per-task deadline: the explicit call timeout wins, else the swarm run cap
 * (`SWARM_AUTONOMOUS_RUN_CAP_S`, seconds), else the default. Always clamped
 * to the hard ceiling, a deadline applies to every invoke, no opt-out.
 */
export function resolveTimeoutMs(explicit: unknown): number {
	if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0)
		return Math.min(Math.floor(explicit), ADAPTER_HARD_CEILING_MS);
	const raw = process.env[SWARM_RUN_CAP_ENV]?.trim();
	const secs = raw === undefined || raw === "" ? Number.NaN : Number(raw);
	if (Number.isFinite(secs) && secs > 0)
		return Math.min(Math.floor(secs * 1000), ADAPTER_HARD_CEILING_MS);
	return ADAPTER_DEFAULT_TIMEOUT_MS;
}

function toReason(error: unknown): string {
	const text =
		error instanceof Error
			? `${error.name}: ${error.message}`
			: typeof error === "string"
				? error
				: String(error);
	return redactSecrets(text).slice(0, ADAPTER_MAX_REASON_CHARS) || "unknown";
}

export function createOmpAdapter(deps: OmpAdapterDeps = {}): OmpAdapter {
	// Wire version negotiation happens once, at session start: a peer on an
	// unknown major refuses typed here, never shape-guessing mid-run.
	wireStartupLine(deps.wireVersion);
	const skillsDir = deps.skillsDir ?? resolveVendoredSkillsDir() ?? "";
	const isSkillFile = deps.isSkillFile ?? defaultIsSkillFile;
	const run = deps.run ?? unboundRunner;
	const sleep = deps.sleep ?? abortableSleep;
	const random = deps.random ?? Math.random;
	const now = deps.now ?? Date.now;

	return {
		async invoke(call: OmpAdapterCall, signal: AbortSignal): Promise<AdapterResult> {
			const invalid = validateCall(call, skillsDir, isSkillFile);
			if (invalid !== undefined) return { ok: false, reason: invalid };
			if (signal.aborted) return { ok: false, reason: "aborted" };

			const timeoutMs = resolveTimeoutMs(call.timeoutMs);
			const skillPath = call.skillPath;
			const prompt = call.prompt;
			let timedOut = false;
			const ctrl = new AbortController();
			const forward = (): void => ctrl.abort(signal.reason);
			signal.addEventListener("abort", forward, { once: true });
			const combined = ctrl.signal;

			const work = (async (): Promise<AdapterResult> => {
				try {
					const { value } = await withRetry(
						() => run({ skillPath, prompt }, combined),
						ADAPTER_RETRY_POLICY,
						{ signal: combined, sleep, random, now, classify: isTransientFailure },
					);
					return timedOut
						? { ok: false, reason: `timeout after ${timeoutMs} ms` }
						: { ok: true, text: value };
				} catch (error) {
					if (timedOut) return { ok: false, reason: `timeout after ${timeoutMs} ms` };
					const root = unwrapRetryError(error);
					if (isAbortError(root)) return { ok: false, reason: "aborted" };
					return { ok: false, reason: toReason(root) };
				}
			})();

			const { promise: expiry, resolve: resolveExpiry } = Promise.withResolvers<AdapterResult>();
			const timer = setTimeout(() => {
				timedOut = true;
				ctrl.abort();
				resolveExpiry({ ok: false, reason: `timeout after ${timeoutMs} ms` });
			}, timeoutMs);
			const t = timer as unknown as { unref?: () => void };
			if (typeof t.unref === "function") t.unref();
			void work.finally(() => clearTimeout(timer));

			try {
				return await Promise.race([work, expiry]);
			} finally {
				signal.removeEventListener("abort", forward);
			}
		},
	};
}
