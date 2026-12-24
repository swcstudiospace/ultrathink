// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB ping consumer (DESIGN.md §3): drains `.kb-pings` inside the daemon's
 * existing single-flight funnel, one coalesced `applyGeneration` per repo -
 * the changed-only publish that satisfies KB-42-02 without ever calling
 * bootstrap or a full ingestion (SC3).
 *
 * The publish itself is `applyGeneration` from `./generations.ts`;
 * `drainPings` takes it through the `PingGenerationStack` seam so tests can
 * drive failures, and `drainPingsIfWired` - the daemon's single call site -
 * binds the real module.
 *
 * Failure semantics (§5): a failed apply leaves the queue record `queued` for
 * retry (first failure), writes the incident JSON via `ping-alert.ts`, and on
 * the second consecutive failure raises the env-gated Linear sub-issue. The
 * live generation keeps serving by construction - this module never swaps the
 * pointer itself, only `applyGeneration` does.
 *
 * Phase 191, KB-42-02.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createEmbedClient, resolveEmbedConfig, type EmbedClient } from "./embed.ts";
import { applyGeneration, readGenerationPointer } from "./generations.ts";
import type { PingChangedPath } from "./ping-envelope.ts";
import {
	loadQueue,
	markRecords,
	planDrain,
	pingQueuePaths,
	recordLastApplied,
} from "./ping-queue.ts";
import { recordApplyFailure, writeIncident } from "./ping-alert.ts";

/** One changed file for `applyGeneration`. */
export interface PingChangedFile {
	path: string;
	status: "A" | "M" | "D" | "R";
	oldPath?: string;
}

/** `ApplyGenerationOptions`, the subset driven here. */
export interface PingApplyOptions {
	repo: string;
	repoRoot: string;
	baseSha: string;
	headSha: string;
	/** Omitted = `applyGeneration` derives from the git range (§3.3 default). */
	changedSet?: PingChangedFile[];
}

/** What a successful apply reports (manifest subset the ledger stores). */
export interface PingApplyResult {
	generation: number;
	dbSha256?: string;
	counts?: Record<string, number>;
	/** Surfaced as an incident EXCEPTION, never routine (§3.5, SC3). */
	escalatedToFullBuild?: boolean;
}

/** Pointer fields this module reads (never writes outside `applyGeneration`). */
export interface PingPointer {
	/** `org/name` the generation chain belongs to; pings for other repos are skipped. */
	repo: string;
	currentGeneration: number;
	headSha: string;
}

/** Injectable generation stack; `drainPingsIfWired` binds `./generations.ts`. */
export interface PingGenerationStack {
	applyGeneration: (dir: string, opts: PingApplyOptions) => Promise<PingApplyResult>;
	readGenerationPointer: (dir: string) => PingPointer | null;
}

/** Git plumbing seam so tests can use real fixture repos on tmp dirs. */
export interface PingGitRunner {
	/** Run git in `cwd`, return stdout; throw with stderr on failure. */
	run(cwd: string, args: string[]): string;
}

export interface DrainDeps {
	log: (event: { event: "ping-apply-fail" | "ping-incident"; repo: string; error: string }) => void;
	now?: () => Date;
	/** Env for the Linear alert path (§5); defaults to `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Overrides the mirror location for a repo (tests); default: the managed mirror below. */
	repoRootFor?: (repo: string) => string | null;
	git?: PingGitRunner;
	/** Clone source for the managed mirror (`<dir>/.kb-pings/mirrors/<slug>`); default from the manifest. */
	repoUrlFor?: (repo: string) => string | null;
	/** Repos manifest holding clone URLs; defaults to `kb/repos.json` under the KB dir. */
	manifestPath?: string;
	/** Embed client for the real generation stack; default built from `env`. */
	embed?: EmbedClient;
}

/** Clone source lookup in the `kb/repos.json` manifest shape (§3.1). */
function repoUrlFromManifest(manifestPath: string, repo: string): string | null {
	try {
		const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			repos?: unknown;
		};
		const entries = Array.isArray(raw?.repos) ? raw.repos : Array.isArray(raw) ? raw : [];
		for (const entry of entries) {
			if (entry === null || typeof entry !== "object") continue;
			const item = entry as Record<string, unknown>;
			const name = item.repo ?? item.name ?? item.full_name;
			if (name === repo && typeof item.url === "string") return item.url;
			if (name === repo && typeof item.cloneUrl === "string") return item.cloneUrl;
		}
		return null;
	} catch {
		return null;
	}
}

export type DrainOutcome =
	| { status: "empty" }
	| { status: "failed" }
	| {
			status: "drained";
			applied: { repo: string; mergeSha: string; generation: number }[];
			skipped: string[];
	  };

const GIT_TIMEOUT_MS = 120_000;

/** Default git runner: real `git` via Bun.spawnSync (never a shell). */
export const defaultGitRunner: PingGitRunner = {
	run(cwd, args) {
		const proc = Bun.spawnSync({
			cmd: ["git", "-C", cwd, ...args],
			stdout: "pipe",
			stderr: "pipe",
			// A stalled clone or fetch would freeze the daemon, heartbeat included.
			timeout: GIT_TIMEOUT_MS,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		if (proc.exitCode === null) {
			throw new Error(`git ${args.join(" ")} timed out after ${GIT_TIMEOUT_MS}ms`);
		}
		if (proc.exitCode !== 0) {
			const detail = proc.stderr.toString().trim();
			throw new Error(
				`git ${args.join(" ")} failed (exit ${proc.exitCode})${detail ? `: ${detail}` : ""}`,
			);
		}
		return proc.stdout.toString();
	},
};

/**
 * Ensure the per-repo bare mirror + worktree under `.kb-pings/mirrors/`
 * (§3.1): clone-on-first-use, fetch, checkout at `mergeSha` so the generation
 * stack's `assertCheckoutAtHead` holds. Returns the worktree root.
 */
function ensureRepoMirror(
	dir: string,
	repo: string,
	repoUrl: string,
	mergeSha: string,
	git: PingGitRunner = defaultGitRunner,
): string {
	const slug = repo.replace("/", "--");
	const mirrorDir = join(pingQueuePaths(dir).pingDir, "mirrors");
	const bare = join(mirrorDir, `${slug}.git`);
	const worktree = join(mirrorDir, slug);
	mkdirSync(mirrorDir, { recursive: true });
	if (!existsSync(bare)) {
		try {
			git.run(mirrorDir, ["clone", "--bare", "--", repoUrl, bare]);
		} catch (error) {
			// A failed/timed-out clone leaves a partial mirror; remove it so the
			// next tick clones fresh instead of treating it as existing.
			rmSync(bare, { recursive: true, force: true });
			throw error;
		}
	}
	git.run(bare, ["fetch", "--quiet", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
	if (!existsSync(worktree)) {
		git.run(bare, ["worktree", "add", "--detach", "--force", worktree, mergeSha]);
	} else {
		git.run(worktree, ["checkout", "--quiet", "--detach", "--force", mergeSha]);
	}
	return worktree;
}

/** `git merge-base --is-ancestor` probe (cheap; used for stale detection). */
function isAncestor(
	git: PingGitRunner,
	repoRoot: string,
	maybeAncestor: string,
	head: string,
): boolean {
	try {
		git.run(repoRoot, ["merge-base", "--is-ancestor", maybeAncestor, head]);
		return true;
	} catch {
		return false;
	}
}

/**
 * Cross-check the ping's changedPaths against the mirror's git range (§3.3).
 * Returns the ping list when it matches path-for-path; `undefined` (derive
 * from the git range inside `applyGeneration`) otherwise - a null/truncated or
 * mismatching list is never trusted for correctness, only for thinness.
 */
function resolveChangedSet(
	git: PingGitRunner,
	repoRoot: string,
	baseSha: string,
	headSha: string,
	changedPaths: PingChangedPath[] | null,
	truncated: boolean | undefined,
): PingChangedFile[] | undefined {
	const range = gitRangeChanges(git, repoRoot, baseSha, headSha);
	if (!changedPaths || truncated === true || range === null) return undefined;
	const pingPaths = new Set(changedPaths.map((entry) => entry.path));
	const rangePaths = new Set(range.map((entry) => entry.path));
	if (pingPaths.size !== rangePaths.size) return undefined;
	for (const path of pingPaths) if (!rangePaths.has(path)) return undefined;
	return range;
}

/** `git diff --name-status base..head`, renames reconstructed as R (§1 note). */
export function gitRangeChanges(
	git: PingGitRunner,
	repoRoot: string,
	baseSha: string,
	headSha: string,
): PingChangedFile[] | null {
	try {
		const out = git.run(repoRoot, ["diff", "--name-status", "-M", `${baseSha}..${headSha}`]);
		const files: PingChangedFile[] = [];
		for (const line of out.split("\n")) {
			const trimmed = line.trim();
			if (trimmed === "") continue;
			const parts = trimmed.split("\t");
			const status = parts[0] ?? "";
			if (status.startsWith("R")) {
				files.push({ path: parts[2] as string, status: "R", oldPath: parts[1] });
			} else if (status === "A" || status === "M" || status === "D") {
				files.push({ path: parts[1] as string, status });
			}
		}
		return files;
	} catch {
		return null;
	}
}

/** Consecutive-failure counters, persisted under `.kb-pings/failures.json`. */
interface FailureCounters {
	[repo: string]: { count: number; lastSha: string; lastError: string; lastAt: string };
}

function readCounters(dir: string): FailureCounters {
	try {
		const raw = JSON.parse(
			readFileSync(join(pingQueuePaths(dir).pingDir, "failures.json"), "utf8"),
		);
		return raw !== null && typeof raw === "object" ? (raw as FailureCounters) : {};
	} catch {
		return {};
	}
}

function writeCounters(dir: string, counters: FailureCounters): void {
	const file = join(pingQueuePaths(dir).pingDir, "failures.json");
	mkdirSync(pingQueuePaths(dir).pingDir, { recursive: true });
	writeFileSync(file, `${JSON.stringify(counters, null, 2)}\n`, "utf8");
}

/**
 * Drain the queue for every repo with a single coalesced apply each (§2/§3).
 */
export async function drainPings(
	dir: string,
	stack: PingGenerationStack,
	deps: DrainDeps = { log: () => undefined },
): Promise<DrainOutcome> {
	const queue = loadQueue(dir);
	const repos = [
		...new Set(
			queue
				.all()
				.filter((record) => record.status === "queued")
				.map((record) => record.repo),
		),
	];
	if (repos.length === 0) return { status: "empty" };
	const now = deps.now ?? (() => new Date());
	const git = deps.git ?? defaultGitRunner;
	const applied: { repo: string; mergeSha: string; generation: number }[] = [];
	const skipped: string[] = [];
	const counters = readCounters(dir);
	for (const repo of repos) {
		const plan = planDrain(queue, repo);
		if (plan === null) continue;
		// Base chain FIRST, mirror second: a repo with no generation chain, a
		// live pointer naming a different repo, or a target already at the
		// pointer is a cheap skip/no-op and must never pay a mirror
		// clone/fetch (120s timeout, failure logs) on every tick. The
		// lastApplied fallback applies only when NO live pointer exists - it
		// must not bypass the live-pointer repo check (generations.ts has one
		// pointer per KB dir; chaining another repo's SHA onto it is refused
		// there as WrongRepoError and skipped here). Neither → no chain;
		// bootstrapping is out of scope (SC3); leave queued.
		const livePointer = stack.readGenerationPointer(dir);
		if (livePointer !== null && livePointer.repo !== repo) {
			skipped.push(repo);
			continue;
		}
		const fallback = livePointer === null ? queue.lastApplied(repo) : null;
		const pointer: PingPointer | null =
			livePointer ??
			(fallback !== null
				? { repo, currentGeneration: fallback.generation, headSha: fallback.lastAppliedSha }
				: null);
		if (pointer === null) {
			skipped.push(repo);
			continue;
		}
		const base = pointer.headSha;
		if (base === plan.target.mergeSha) {
			// Pointer already at target (manual apply / earlier success): terminal no-op.
			markRecords(dir, [
				{
					repo,
					mergeSha: plan.target.mergeSha,
					status: "applied",
					acceptedGeneration: pointer.currentGeneration,
				},
				...plan.coalesce.map((record) => ({
					repo,
					mergeSha: record.mergeSha,
					status: "coalesced" as const,
				})),
			]);
			applied.push({ repo, mergeSha: plan.target.mergeSha, generation: pointer.currentGeneration });
			continue;
		}
		// Only repos that may actually apply pay for the mirror (§3.1 managed
		// bare mirror + worktree, clone-on-first-use, checkout at mergeSha).
		// No manifest URL (private repo not wired) → leave queued.
		let repoRoot = deps.repoRootFor?.(repo) ?? null;
		if (repoRoot === null || !existsSync(repoRoot)) {
			const url =
				deps.repoUrlFor?.(repo) ??
				repoUrlFromManifest(deps.manifestPath ?? join(dir, "kb", "repos.json"), repo);
			if (url === null) {
				skipped.push(repo);
				continue;
			}
			try {
				repoRoot = ensureRepoMirror(dir, repo, url, plan.target.mergeSha, git);
			} catch (error) {
				deps.log({
					event: "ping-apply-fail",
					repo,
					error: error instanceof Error ? error.message : String(error),
				});
				skipped.push(repo);
				continue;
			}
		}
		if (isAncestor(git, repoRoot, plan.target.mergeSha, base)) {
			// Ping is BEHIND the live pointer: stale, no-op (§3.5).
			markRecords(dir, [
				{ repo, mergeSha: plan.target.mergeSha, status: "stale" },
				...plan.coalesce.map((record) => ({
					repo,
					mergeSha: record.mergeSha,
					status: "stale" as const,
				})),
			]);
			continue;
		}
		const changedSet = resolveChangedSet(
			git,
			repoRoot,
			base,
			plan.target.mergeSha,
			plan.target.changedPaths ?? null,
			plan.target.truncated,
		);
		try {
			const result = await stack.applyGeneration(dir, {
				repo,
				repoRoot,
				baseSha: base,
				headSha: plan.target.mergeSha,
				...(changedSet ? { changedSet } : {}),
			});
			markRecords(dir, [
				{
					repo,
					mergeSha: plan.target.mergeSha,
					status: "applied",
					acceptedGeneration: result.generation,
					manifest: { dbSha256: result.dbSha256, counts: result.counts },
				},
				...plan.coalesce.map((record) => ({
					repo,
					mergeSha: record.mergeSha,
					status: "coalesced" as const,
				})),
			]);
			recordLastApplied(dir, {
				repo,
				lastAppliedSha: plan.target.mergeSha,
				generation: result.generation,
				appliedAt: now().toISOString(),
				result: "applied",
			});
			delete counters[repo];
			if (result.escalatedToFullBuild === true) {
				const incidentPath = writeIncident(dir, {
					repo,
					mergeSha: plan.target.mergeSha,
					baseSha: base,
					stage: "escalated-to-full-build",
					error:
						"applyGeneration recorded an oversize escalation - surfaced as an exception, not routine",
					git,
					failedAt: now().toISOString(),
					mirrorRoot: repoRoot,
					lastGoodGeneration: pointer.currentGeneration,
				});
				deps.log({ event: "ping-incident", repo, error: incidentPath });
			}
			applied.push({ repo, mergeSha: plan.target.mergeSha, generation: result.generation });
		} catch (error) {
			if (
				error instanceof Error &&
				(error.name === "PingEmbedUnwiredError" || error.name === "EmbedConfigError")
			) {
				// Embed unwired/unconfigured at apply time - whether thrown by the
				// wrapper's ensureEmbed or lazily by the embed client at its first
				// embedBatch inside applyGeneration (a ping enqueued after the
				// snapshot may reach apply before any pre-invoke): unwired-safe
				// skip - record stays queued, no incident/counter/log failure.
				skipped.push(repo);
				continue;
			}
			if (
				error instanceof Error &&
				(error.name === "WrongBaseError" || error.name === "WrongRepoError")
			) {
				// Chain diverged: re-drain next tick against the live pointer - the
				// newest-queued target still ahead covers the missed commits (§3.5).
				skipped.push(repo);
				continue;
			}
			const message = error instanceof Error ? error.message : String(error);
			const incidentPath = writeIncident(dir, {
				repo,
				mergeSha: plan.target.mergeSha,
				baseSha: base,
				stage: "apply-generation",
				error: message,
				git,
				failedAt: now().toISOString(),
				mirrorRoot: repoRoot,
				lastGoodGeneration: pointer.currentGeneration,
			});
			deps.log({ event: "ping-apply-fail", repo, error: message });
			const previous = counters[repo];
			const count = (previous?.count ?? 0) + 1;
			counters[repo] = {
				count,
				lastSha: plan.target.mergeSha,
				lastError: message,
				lastAt: now().toISOString(),
			};
			writeCounters(dir, counters);
			if (count >= 2) {
				// Second consecutive failure: env-gated Linear sub-issue (§5).
				const alert = await recordApplyFailure(
					{ repo, mergeSha: plan.target.mergeSha, incidentFile: incidentPath },
					deps.env ?? process.env,
				);
				if (alert.degraded !== null && alert.degraded !== "linear-env-unset") {
					deps.log({
						event: "ping-incident",
						repo,
						error: `linear alert not raised: ${alert.degraded}`,
					});
				}
			}
			// Record stays `queued` - first failure retries next tick (§5).
		}
	}
	writeCounters(dir, counters);
	return { status: "drained", applied, skipped };
}

/**
 * The daemon's single call site: drain with the real generation stack. Never
 * throws - ping consumption must not take the build loop down.
 */
export async function drainPingsIfWired(
	dir: string,
	deps: DrainDeps = { log: () => undefined },
): Promise<DrainOutcome> {
	try {
		// Build the embed client once, only when queued work exists, so an idle
		// queue never needs one. A config failure here is an unwired-safe skip
		// (log + failed, records stay queued) - never a per-repo apply failure
		// that would write incidents/counters.
		let embed = deps.embed ?? null;
		let embedFailure: string | null = null;
		const ensureEmbed = (): EmbedClient => {
			if (embed !== null) return embed;
			if (embedFailure !== null) {
				const error = new Error(embedFailure);
				error.name = "PingEmbedUnwiredError";
				throw error;
			}
			try {
				embed = createEmbedClient(resolveEmbedConfig(deps.env ?? process.env));
				return embed;
			} catch (error) {
				embedFailure =
					error instanceof Error ? error.message : String(error);
				// No ping-apply-fail log here: an unwired embed is not an apply
				// failure (monitors keyed on that event would incident on it).
				// The {status:"failed"} outcome is the signal; records stay queued.
				const unwired = new Error(embedFailure);
				unwired.name = "PingEmbedUnwiredError";
				throw unwired;
			}
		};
		if (embed === null && loadQueue(dir).all().some((record) => record.status === "queued")) {
			try {
				ensureEmbed();
			} catch {
				return { status: "failed" };
			}
		}
		return await drainPings(
			dir,
			{
				readGenerationPointer,
				applyGeneration: async (target, opts) =>
					applyGeneration(target, opts, { embed: ensureEmbed() }),
			},
			deps,
		);
	} catch (error) {
		deps.log({
			event: "ping-apply-fail",
			repo: "*",
			error: error instanceof Error ? error.message : String(error),
		});
		return { status: "failed" };
	}
}
