// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB ping consumer (DESIGN.md §3): drains `.kb-pings` inside the daemon's
 * existing single-flight funnel, one coalesced `applyGeneration` per repo —
 * the changed-only publish that satisfies KB-42-02 without ever calling
 * bootstrap or a full ingestion (SC3).
 *
 * T4 gate: the atomic generation publish lives in `src/kb/generations.ts`
 * (`applyGeneration` / `readGenerationPointer` / `ChangedFile`), which is open
 * PR #508 — NOT on main yet. This module therefore consumes that API through
 * the injectable seam below (mirroring #508's frozen contract exactly), and
 * `drainPingsIfWired` — the daemon's single call site — is a deliberate no-op
 * until `generations.ts` exists on the host. Nothing here fakes a publish: an
 * unwired drain leaves the queue untouched so the ping is consumed the moment
 * #508 lands and the daemon ticks again. The T1 tracer test injects a stub
 * apply through the same seam (flagged in its header).
 *
 * Failure semantics (§5): a failed apply leaves the queue record `queued` for
 * retry (first failure), writes the incident JSON via `ping-alert.ts`, and on
 * the second consecutive failure raises the env-gated Linear sub-issue. The
 * live generation keeps serving by construction — this module never swaps the
 * pointer itself, only `applyGeneration` does.
 *
 * Phase 191, KB-42-02.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PingChangedPath } from "./ping-envelope.ts";
import {
	loadQueue,
	markRecords,
	planDrain,
	pingQueuePaths,
	recordLastApplied,
} from "./ping-queue.ts";
import { recordApplyFailure, writeIncident } from "./ping-alert.ts";

/** #508 frozen contract mirror: one changed file for `applyGeneration`. */
export interface PingChangedFile {
	path: string;
	status: "A" | "M" | "D" | "R";
	oldPath?: string;
}

/** #508 frozen contract mirror: `ApplyGenerationOptions` (the subset driven here). */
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

/** #508's typed "chain diverged" error, mirrored for the seam. */
export class PingWrongBaseError extends Error {
	constructor(
		readonly expectedBaseSha: string,
		readonly actualHeadSha: string,
	) {
		super(
			`generation base ${expectedBaseSha.slice(0, 7)} diverged (pointer at ${actualHeadSha.slice(0, 7)})`,
		);
		this.name = "WrongBaseError";
	}
}

/** Pointer shape this phase reads (never writes outside `applyGeneration`). */
export interface PingPointer {
	generation: number;
	headSha: string;
}

/** Injectable generation stack (stub in the tracer; real module post-#508). */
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
	/** Clone source for the managed mirror (`<dir>/.kb-pings/mirrors/<slug>`); default from `kb/repos.json`. */
	repoUrlFor?: (repo: string) => string | null;
}

/** Clone source lookup: the `kb/repos.json` manifest shape already on main (§3.1). */
export function repoUrlFromManifest(dir: string, repo: string): string | null {
	try {
		const raw = JSON.parse(readFileSync(join(dir, "kb", "repos.json"), "utf8")) as {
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
	| { status: "unwired"; reposWithQueue: string[] }
	| {
			status: "drained";
			applied: { repo: string; mergeSha: string; generation: number }[];
			skipped: string[];
	  };

/** Default git runner: real `git` via Bun.spawnSync (never a shell). */
export const defaultGitRunner: PingGitRunner = {
	run(cwd, args) {
		const proc = Bun.spawnSync({
			cmd: ["git", "-C", cwd, ...args],
			stdout: "pipe",
			stderr: "pipe",
		});
		if (proc.exitCode !== 0) {
			throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString().trim()}`);
		}
		return proc.stdout.toString();
	},
};

/**
 * Ensure the per-repo bare mirror + worktree under `.kb-pings/mirrors/`
 * (§3.1): clone-on-first-use, fetch, checkout at `mergeSha` so the generation
 * stack's `assertCheckoutAtHead` holds. Returns the worktree root.
 */
export function ensureRepoMirror(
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
		git.run(mirrorDir, ["clone", "--bare", "--", repoUrl, bare]);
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
export function isAncestor(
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
 * from the git range inside `applyGeneration`) otherwise — a null/truncated or
 * mismatching list is never trusted for correctness, only for thinness.
 */
export function resolveChangedSet(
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
 * `stack` absent = T4 gate not open: the ledger stays untouched, no failures
 * recorded (an unwired host is not an apply failure).
 */
export async function drainPings(
	dir: string,
	stack: PingGenerationStack | null,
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
	if (stack === null) return { status: "unwired", reposWithQueue: repos };
	const now = deps.now ?? (() => new Date());
	const git = deps.git ?? defaultGitRunner;
	const applied: { repo: string; mergeSha: string; generation: number }[] = [];
	const skipped: string[] = [];
	const counters = readCounters(dir);
	for (const repo of repos) {
		const plan = planDrain(queue, repo);
		if (plan === null) continue;
		let repoRoot = deps.repoRootFor?.(repo) ?? null;
		if (repoRoot === null || !existsSync(repoRoot)) {
			// §3.1: maintain the managed bare mirror + worktree, clone-on-first-use
			// from the repos manifest. No manifest URL (private repo not wired) →
			// leave queued; pings never force an ingestion path.
			const url = deps.repoUrlFor?.(repo) ?? repoUrlFromManifest(dir, repo);
			if (url === null) {
				skipped.push(repo);
				continue;
			}
			try {
				repoRoot = ensureRepoMirror(dir, repo, url, plan.target.mergeSha, git);
			} catch {
				skipped.push(repo);
				continue;
			}
		}
		const pointer = stack.readGenerationPointer(dir);
		const lastApplied = queue.lastApplied(repo);
		const base = pointer?.headSha ?? lastApplied?.lastAppliedSha ?? null;
		if (base === null) {
			// No generation exists to chain onto. Bootstrapping is out of scope
			// here (SC3 — pings never trigger a first full build); leave queued.
			skipped.push(repo);
			continue;
		}
		if (base === plan.target.mergeSha) {
			// Pointer already at target (manual apply / earlier success): terminal no-op.
			markRecords(dir, [
				{
					repo,
					mergeSha: plan.target.mergeSha,
					status: "applied",
					acceptedGeneration: pointer?.generation ?? lastApplied?.generation ?? 0,
				},
				...plan.coalesce.map((record) => ({
					repo,
					mergeSha: record.mergeSha,
					status: "coalesced" as const,
				})),
			]);
			applied.push({ repo, mergeSha: plan.target.mergeSha, generation: pointer?.generation ?? 0 });
			continue;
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
						"applyGeneration recorded an oversize escalation — surfaced as an exception, not routine",
					git,
					failedAt: now().toISOString(),
					mirrorRoot: repoRoot,
					lastGoodGeneration: pointer?.generation ?? null,
				});
				deps.log({ event: "ping-incident", repo, error: incidentPath });
			}
			applied.push({ repo, mergeSha: plan.target.mergeSha, generation: result.generation });
		} catch (error) {
			if (
				error instanceof PingWrongBaseError ||
				(error instanceof Error && error.name === "WrongBaseError")
			) {
				// Chain diverged: re-drain next tick against the live pointer — the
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
				lastGoodGeneration: pointer?.generation ?? null,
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
				await recordApplyFailure(
					{ repo, mergeSha: plan.target.mergeSha, incidentFile: incidentPath },
					deps.env ?? process.env,
				);
			}
			// Record stays `queued` — first failure retries next tick (§5).
		}
	}
	writeCounters(dir, counters);
	return { status: "drained", applied, skipped };
}

/**
 * The daemon's single call site: dynamic-import the generation stack so the
 * daemon runs unchanged without #508's `generations.ts`; drain only when both
 * the stack and a non-empty queue exist. Never throws — ping consumption must
 * not take the build loop down.
 */
export async function drainPingsIfWired(
	dir: string,
	deps: DrainDeps = { log: () => undefined },
): Promise<DrainOutcome> {
	try {
		// Dynamic import is load-bearing: `./generations.ts` exists only after PR
		// #508 merges (the T4 gate), so a static import would not compile on main.
		// The runtime-selected string specifier is exactly that selection.
		const generationsFile = join(import.meta.dirname, "generations.ts");
		if (!existsSync(generationsFile)) {
			const queue = loadQueue(dir);
			const repos = [
				...new Set(
					queue
						.all()
						.filter((record) => record.status === "queued")
						.map((record) => record.repo),
				),
			];
			return repos.length === 0
				? { status: "empty" }
				: { status: "unwired", reposWithQueue: repos };
		}
		const specifier: string = new URL(generationsFile).href;
		const gen = (await import(specifier)) as unknown as PingGenerationStack;
		return await drainPings(dir, gen, deps);
	} catch (error) {
		deps.log({
			event: "ping-apply-fail",
			repo: "*",
			error: error instanceof Error ? error.message : String(error),
		});
		return { status: "unwired", reposWithQueue: [] };
	}
}
