// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * reingest.ts - the all-English re-ingestion driver (ULTRATHINK-165, Wave 5).
 *
 * Regenerates the whole knowledge base through the fixed-English
 * OpenDeepWiki build and swaps the result in only when every project
 * passes the language gate. The flow, per run:
 *
 *   1. Resolve the ingest generation provider (PR-A,
 *      `generation-provider.ts`). Resolution is fail-closed and excludes
 *      the paid api route, so a misconfigured run stops before any
 *      generation spend.
 *   2. For every project in the manifest - review-feeding projects first
 *      (substrate, then ultrathink, the two the reviewer reads), the rest
 *      in manifest order - make sure generation is running on the
 *      generator instance under the en-AU pin (a fresh submission, or a
 *      regeneration request for a repository the instance already holds),
 *      then poll the repository processing status until it completes or
 *      fails.
 *   3. Sync every completed project from the instance into a BESIDE
 *      store (`<store>.next` by default) with the lifecycle sync, so the
 *      live store is never written during generation.
 *   4. Run the language gate over the beside store, per project.
 *   5. Swap only on a FULL pass: the current store is renamed to the
 *      retained previous directory and the beside store takes its place,
 *      with the run manifest written into it. Any failure - a failed
 *      generation, a failed sync, a gate miss - leaves the live store
 *      byte-untouched and reports the failures by name.
 *
 * Every effect (instance HTTP, sync, gate, filesystem swap, sleeping) is
 * injected, so the driver is testable end to end with fakes; the CLI
 * wires the real implementations.
 */
import { existsSync, lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "../ship/types.ts";
import {
	type IngestGenerationProvider,
	resolveIngestGenerationProvider,
} from "./generation-provider.ts";
import { evaluateGate, scanStore } from "./language-gate.ts";
import { type KbFetch, type SyncAllKbResult, kbRepoSubdir, syncAllKb } from "./lifecycle.ts";

/** The en-AU language code every submission pins (matches the fixed-English build). */
const REINGEST_LANGUAGE_CODE = "en-au";

/** Projects the reviewer reads, regenerated first, in this order. */
const REVIEW_FEEDING_PROJECTS = ["substrate", "ultrathink"] as const;

/** Processing states on the instance (RepositoryStatus). */
export type GenerationStatus =
	"pending" | "processing" | "completed" | "failed" | "cancelled" | "unknown";

/**
 * One repository as the instance's list endpoint reports it. The list
 * item carries the repository-level processing status only (the
 * instance's processing worker flips it pending, processing, completed,
 * failed as it works through the repository's branches); there is no
 * per-branch status on the list surface.
 */
export interface InstanceRepository {
	org: string;
	name: string;
	status: GenerationStatus;
}

/** The repository submission the instance accepts (RepositorySubmitRequest). */
export interface RepositorySubmission {
	gitUrl: string;
	branchName: string;
	orgName: string;
	repoName: string;
	languageCode: string;
	isPublic: boolean;
}

/** The generator-instance seam: list, submit, regenerate. Everything else is polling the list. */
export interface InstanceClient {
	listRepositories(): Promise<InstanceRepository[]>;
	submitRepository(submission: RepositorySubmission): Promise<void>;
	/** Ask the instance to regenerate a repository it already holds (only valid from completed/failed). */
	regenerateRepository(orgName: string, repoName: string): Promise<void>;
}

/** A fetch wide enough for POST bodies (the lifecycle KbFetch is GET-shaped). */
export type ReingestFetch = (
	url: string,
	init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; text: () => Promise<string> }>;

/** Map a raw status (numeric enum or name, either casing) to the driver's states. */
export function parseGenerationStatus(raw: unknown): GenerationStatus {
	if (typeof raw === "number") {
		switch (raw) {
			case 0:
				return "pending";
			case 1:
				return "processing";
			case 2:
				return "completed";
			case 3:
				return "failed";
			case 4:
				return "cancelled";
			default:
				return "unknown";
		}
	}
	if (typeof raw === "string") {
		const lowered = raw.trim().toLowerCase();
		if (
			lowered === "pending" ||
			lowered === "processing" ||
			lowered === "completed" ||
			lowered === "failed" ||
			lowered === "cancelled" ||
			lowered === "canceled"
		) {
			return lowered === "canceled" ? "cancelled" : lowered;
		}
	}
	return "unknown";
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function pick(record: Record<string, unknown>, ...keys: string[]): unknown {
	for (const key of keys) {
		if (record[key] !== undefined) return record[key];
	}
	return undefined;
}

function pickString(record: Record<string, unknown>, ...keys: string[]): string {
	const value = pick(record, ...keys);
	return typeof value === "string" ? value : "";
}

/** Parse one list-endpoint item defensively (the instance's casing has varied by build). */
export function parseInstanceRepository(raw: unknown): InstanceRepository | null {
	const record = asRecord(raw);
	if (record === null) return null;
	const org = pickString(record, "orgName", "OrgName", "org", "Org");
	const name = pickString(record, "repoName", "RepoName", "name", "Name");
	if (org === "" || name === "") return null;
	// The item's StatusName (a string) wins when present; otherwise the
	// numeric Status enum is read.
	const named = pick(record, "statusName", "StatusName");
	const status = parseGenerationStatus(
		typeof named === "string" ? named : pick(record, "status", "Status"),
	);
	return { org, name, status };
}

/**
 * The real instance client over the instance's HTTP API. Reads go to
 * `GET /api/v1/repositories/list` (paged: the bare route 400s on this
 * build, the page parameters are required in practice); submissions to
 * `POST /api/v1/repositories/submit`; regeneration of a held repository
 * to `POST /api/v1/repositories/regenerate`. A bearer token is sent
 * only when one is configured (the W5 test instance runs without one).
 */
export function createInstanceClient(deps: {
	fetch: ReingestFetch;
	baseUrl: string;
	token?: string;
}): InstanceClient {
	const base = deps.baseUrl.replace(/\/+$/, "");
	const headers = (): Record<string, string> =>
		deps.token !== undefined && deps.token !== "" ? { authorization: `Bearer ${deps.token}` } : {};
	return {
		async listRepositories(): Promise<InstanceRepository[]> {
			const response = await deps.fetch(`${base}/api/v1/repositories/list?page=1&pageSize=200`, {
				headers: headers(),
			});
			const text = await response.text();
			if (response.status < 200 || response.status >= 300) {
				throw new Error(`repository list failed (HTTP ${response.status}): ${text.slice(0, 200)}`);
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(text) as unknown;
			} catch {
				throw new Error(`repository list returned non-JSON: ${text.slice(0, 200)}`);
			}
			const items = Array.isArray(parsed)
				? parsed
				: ((asRecord(parsed)?.items as unknown[] | undefined) ??
					(asRecord(parsed)?.repositories as unknown[] | undefined) ??
					[]);
			const repos: InstanceRepository[] = [];
			for (const item of items) {
				const repo = parseInstanceRepository(item);
				if (repo !== null) repos.push(repo);
			}
			return repos;
		},
		async submitRepository(submission: RepositorySubmission): Promise<void> {
			const response = await deps.fetch(`${base}/api/v1/repositories/submit`, {
				method: "POST",
				headers: { ...headers(), "content-type": "application/json" },
				body: JSON.stringify({
					GitUrl: submission.gitUrl,
					BranchName: submission.branchName,
					OrgName: submission.orgName,
					RepoName: submission.repoName,
					LanguageCode: submission.languageCode,
					IsPublic: submission.isPublic,
				}),
			});
			const text = await response.text();
			if (response.status < 200 || response.status >= 300) {
				throw new Error(
					`repository submit failed for ${submission.orgName}/${submission.repoName} (HTTP ${response.status}): ${text.slice(0, 200)}`,
				);
			}
		},
		async regenerateRepository(orgName: string, repoName: string): Promise<void> {
			const response = await deps.fetch(`${base}/api/v1/repositories/regenerate`, {
				method: "POST",
				headers: { ...headers(), "content-type": "application/json" },
				body: JSON.stringify({ Owner: orgName, Repo: repoName }),
			});
			const text = await response.text();
			if (response.status < 200 || response.status >= 300) {
				throw new Error(
					`repository regenerate failed for ${orgName}/${repoName} (HTTP ${response.status}): ${text.slice(0, 200)}`,
				);
			}
		},
	};
}

/** One manifest project, as the driver needs it: repo, branch, and the git URL to submit. */
export interface ReingestProject {
	repo: string;
	branch?: string;
	gitUrl: string;
	/** Visibility recorded on the instance at submission; defaults to public (the estate manifest lists public repos only). */
	isPublic?: boolean;
}

/** The language gate's verdict for one project inside a store. */
export interface ProjectGateDecision {
	pass: boolean;
	/** CJK characters in generated prose across the project's pages; the bar is zero. */
	proseCjk: number;
	/** Pages carrying at least one prose CJK character. */
	failingFiles: number;
	/** Pages scanned for the project. */
	pages: number;
}

/** Split a `org/name` project repo into its parts; null when malformed. */
function splitRepo(repo: string): { org: string; name: string } | null {
	const parts = repo.split("/");
	if (parts.length !== 2 || parts[0] === "" || parts[1] === undefined || parts[1] === "")
		return null;
	return { org: parts[0] as string, name: parts[1] as string };
}

/**
 * Order projects for regeneration: the review-feeding projects first
 * (substrate, then ultrathink), then the rest in manifest order. A
 * review-feeding project absent from the manifest is simply not ordered.
 */
export function orderProjects(projects: ReingestProject[]): ReingestProject[] {
	const rank = (project: ReingestProject): number => {
		const name = splitRepo(project.repo)?.name ?? "";
		const index = (REVIEW_FEEDING_PROJECTS as readonly string[]).indexOf(name);
		return index === -1 ? REVIEW_FEEDING_PROJECTS.length : index;
	};
	return projects
		.map((project, index) => ({ project, index }))
		.sort((a, b) => rank(a.project) - rank(b.project) || a.index - b.index)
		.map((entry) => entry.project);
}

/** Per-project outcome recorded in the run manifest. */
interface ReingestProjectResult {
	repo: string;
	generation: GenerationStatus | "not-submitted";
	syncedDocs?: number;
	gate?: ProjectGateDecision;
	error?: string;
}

/** The run manifest: written into the swapped store, and returned either way. */
export interface ReingestManifest {
	version: "1.0.0";
	startedAt: string;
	finishedAt: string;
	provider: { kind: IngestGenerationProvider["kind"]; endpoint: string; model: string };
	language: string;
	storeDir: string;
	besideDir: string;
	previousDir: string;
	swapped: boolean;
	projects: ReingestProjectResult[];
	failures: string[];
}

/** The driver's injectable effects. The CLI supplies the real ones. */
export interface ReingestDeps {
	env: Record<string, string | undefined>;
	instance: InstanceClient;
	/** Fetch for the default lifecycle sync (the CLI passes its own seam). */
	fetch?: ReingestFetch;
	/** Git runner + cwd for the default lifecycle sync (the CLI passes its own). */
	run?: Run;
	cwd?: string;
	/** Sync every repo into the beside store (defaults to the lifecycle sync). */
	syncAll?: (args: {
		dir: string;
		baseUrl: string;
		repos: { repo: string; branch?: string }[];
	}) => Promise<SyncAllKbResult>;
	/** Gate one store directory for the given repos (defaults to scanStore + evaluateGate). */
	gateStore?: (storeDir: string, repos: string[]) => Map<string, ProjectGateDecision>;
	/** Filesystem seam for the swap. */
	fs?: {
		exists(path: string): boolean;
		isSymlink(path: string): boolean;
		rename(from: string, to: string): void;
		remove(path: string): void;
		writeFile(path: string, content: string): void;
	};
	sleep?: (ms: number) => Promise<void>;
	now?: () => Date;
	log?: (line: string) => void;
}

export interface ReingestOptions {
	projects: ReingestProject[];
	baseUrl: string;
	storeDir: string;
	besideDir: string;
	previousDir: string;
	/** Poll interval while generations run. */
	pollMs?: number;
	/** Overall per-project generation timeout. */
	timeoutMs?: number;
}

const DEFAULT_POLL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 3 * 60 * 60 * 1000;

const defaultFs: NonNullable<ReingestDeps["fs"]> = {
	exists: (path) => existsSync(path),
	isSymlink: (path) => {
		try {
			return lstatSync(path).isSymbolicLink();
		} catch {
			return false;
		}
	},
	rename: (from, to) => renameSync(from, to),
	remove: (path) => rmSync(path, { recursive: true, force: true }),
	writeFile: (path, content) => writeFileSync(path, content, "utf8"),
};

const defaultSleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run the full re-ingestion. Never throws for a per-project failure -
 * failures land in the manifest and `swapped` stays false. Throws only
 * for run-level misconfiguration (provider resolution, malformed
 * manifest entries), before any generation is triggered.
 */
export async function runReingest(
	deps: ReingestDeps,
	options: ReingestOptions,
): Promise<ReingestManifest> {
	const log = deps.log ?? (() => undefined);
	const now = deps.now ?? (() => new Date());
	const sleep = deps.sleep ?? defaultSleep;
	const fs = deps.fs ?? defaultFs;
	const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	// 1. Provider first: fail closed before any generation spend.
	const provider = resolveIngestGenerationProvider(deps.env);
	log(
		`reingest: provider ${provider.kind} at ${provider.endpoint} (model ${provider.catalogModel}), language ${REINGEST_LANGUAGE_CODE}`,
	);

	const ordered = orderProjects(options.projects);
	const seenRepos = new Set<string>();
	for (const project of ordered) {
		if (splitRepo(project.repo) === null) {
			throw new Error(
				`reingest: manifest repo ${JSON.stringify(project.repo)} is not in org/name form`,
			);
		}
		if (project.gitUrl === "") {
			throw new Error(`reingest: manifest repo ${project.repo} carries no gitUrl to submit`);
		}
		// Results are keyed by repo string; a duplicate would silently
		// merge two projects' outcomes into one record.
		if (seenRepos.has(project.repo)) {
			throw new Error(`reingest: manifest repo ${project.repo} appears more than once`);
		}
		seenRepos.add(project.repo);
	}

	const startedAt = now().toISOString();
	const results = new Map<string, ReingestProjectResult>();
	const failures: string[] = [];
	const record = (repo: string, patch: Partial<ReingestProjectResult>): void => {
		results.set(repo, { repo, generation: "not-submitted", ...results.get(repo), ...patch });
	};

	// 2. Trigger generation where it is not already running, then poll
	// each repository to a terminal state.
	const listed = await deps.instance.listRepositories();
	const findRepo = (repos: InstanceRepository[], repo: string): InstanceRepository | undefined => {
		const parts = splitRepo(repo);
		if (parts === null) return undefined;
		return repos.find(
			(candidate) =>
				candidate.org.toLowerCase() === parts.org.toLowerCase() &&
				candidate.name.toLowerCase() === parts.name.toLowerCase(),
		);
	};
	const repoStatus = (repo: InstanceRepository | undefined): GenerationStatus =>
		repo?.status ?? "unknown";

	// Trigger generation for every project that is not already
	// generating. A repository the instance does not hold is submitted
	// fresh; one it already holds - completed under an older language
	// pin, failed, or cancelled - is regenerated through the regenerate
	// endpoint (a duplicate submission is an error on the instance), so
	// this run's en-AU configuration is what actually generates.
	const triggered = new Set<string>();
	const submitFailed = new Set<string>();
	for (const project of ordered) {
		const parts = splitRepo(project.repo) as { org: string; name: string };
		const branch = project.branch ?? "main";
		const existing = findRepo(listed, project.repo);
		const current = repoStatus(existing);
		if (current === "pending" || current === "processing") {
			log(`reingest: ${project.repo} generation already ${current}; polling it`);
			continue;
		}
		try {
			if (existing === undefined) {
				await deps.instance.submitRepository({
					gitUrl: project.gitUrl,
					branchName: branch,
					orgName: parts.org,
					repoName: parts.name,
					languageCode: REINGEST_LANGUAGE_CODE,
					isPublic: project.isPublic ?? true,
				});
				log(`reingest: submitted ${project.repo} (${REINGEST_LANGUAGE_CODE})`);
			} else {
				await deps.instance.regenerateRepository(parts.org, parts.name);
				log(`reingest: regeneration requested for ${project.repo}`);
			}
			triggered.add(project.repo);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			submitFailed.add(project.repo);
			record(project.repo, { generation: "not-submitted", error: `submission failed: ${message}` });
			failures.push(`${project.repo}: submission failed: ${message}`);
			log(`reingest: ${project.repo} submission failed: ${message}`);
		}
	}

	for (const project of ordered) {
		if (submitFailed.has(project.repo)) continue;
		const deadline = Date.now() + timeoutMs;
		// A project this run triggered must show completion on two
		// consecutive polls: the first read can still be the previous
		// generation's completed status before the new task registers.
		const requiredCompletedReads = triggered.has(project.repo) ? 2 : 1;
		let completedReads = 0;
		let status: GenerationStatus = "unknown";
		for (;;) {
			const repos = await deps.instance.listRepositories();
			status = repoStatus(findRepo(repos, project.repo));
			if (status === "failed" || status === "cancelled") break;
			if (status === "completed") {
				completedReads += 1;
				if (completedReads >= requiredCompletedReads) break;
			} else {
				completedReads = 0;
			}
			if (Date.now() >= deadline) {
				record(project.repo, {
					error: `generation timed out after ${timeoutMs}ms (last status ${status})`,
				});
				status = "failed";
				break;
			}
			await sleep(pollMs);
		}
		record(project.repo, { generation: status });
		if (status !== "completed") {
			failures.push(`${project.repo}: generation ${status}`);
			log(`reingest: ${project.repo} generation ${status}`);
		} else {
			log(`reingest: ${project.repo} generation completed`);
		}
	}

	// 3. Sync the completed projects into the beside store. The beside
	// store starts empty: leftovers from an earlier run must never
	// satisfy this run's gate.
	const completed = ordered.filter(
		(project) => results.get(project.repo)?.generation === "completed",
	);
	let syncFailed = false;
	if (completed.length > 0 && fs.exists(options.besideDir)) {
		fs.remove(options.besideDir);
		log(`reingest: cleared the previous beside store at ${options.besideDir}`);
	}
	if (completed.length > 0) {
		const syncFetch = deps.fetch;
		const syncAll =
			deps.syncAll ??
			(async (args) => {
				if (syncFetch === undefined) {
					throw new Error(
						"reingest: no sync injected and no fetch wired for the default lifecycle sync",
					);
				}
				return syncAllKb({
					fetch: syncFetch as KbFetch,
					run: deps.run,
					dir: args.dir,
					baseUrl: args.baseUrl,
					repos: args.repos,
					cwd: deps.cwd,
					env: deps.env,
					now: deps.now,
				});
			});
		const syncResult = await syncAll({
			dir: options.besideDir,
			baseUrl: options.baseUrl,
			repos: completed.map((project) => ({ repo: project.repo, branch: project.branch })),
		});
		for (const synced of syncResult.synced) {
			record(synced.repo, { syncedDocs: synced.docCount });
		}
		for (const failed of syncResult.failed) {
			syncFailed = true;
			record(failed.repo, { error: failed.error });
			failures.push(`${failed.repo}: sync failed: ${failed.error}`);
		}
	}

	// 4. Gate the beside store per project.
	const gateStore =
		deps.gateStore ??
		((storeDir: string, repos: string[]) => {
			const result = evaluateGate(scanStore(storeDir));
			const decisions = new Map<string, ProjectGateDecision>();
			for (const repo of repos) {
				const subdir = kbRepoSubdir(repo);
				const aggregate = result.byProject.get(subdir);
				if (aggregate === undefined) continue;
				decisions.set(repo, {
					pass: aggregate.cjkProse === 0,
					proseCjk: aggregate.cjkProse,
					failingFiles: result.failing.filter((scan) => scan.project === subdir).length,
					pages: aggregate.pages,
				});
			}
			return decisions;
		});
	let gateDecisions: Map<string, ProjectGateDecision> | undefined;
	if (!syncFailed && completed.length > 0) {
		const decisions = gateStore(
			options.besideDir,
			completed.map((project) => project.repo),
		);
		gateDecisions = decisions;
		for (const project of completed) {
			const decision = decisions.get(project.repo);
			if (decision === undefined) {
				record(project.repo, { error: "no gate decision (project missing from the beside store)" });
				failures.push(`${project.repo}: missing from the beside store at gate time`);
				continue;
			}
			record(project.repo, { gate: decision });
			if (!decision.pass) {
				failures.push(
					`${project.repo}: language gate failed (${decision.proseCjk} prose CJK characters in ${decision.failingFiles} files)`,
				);
			}
		}
	}

	// 5. Swap only on a full pass.
	const manifest: ReingestManifest = {
		version: "1.0.0",
		startedAt,
		finishedAt: now().toISOString(),
		provider: { kind: provider.kind, endpoint: provider.endpoint, model: provider.catalogModel },
		language: REINGEST_LANGUAGE_CODE,
		storeDir: options.storeDir,
		besideDir: options.besideDir,
		previousDir: options.previousDir,
		swapped: false,
		projects: ordered.map((project) => results.get(project.repo) as ReingestProjectResult),
		failures,
	};
	if (failures.length === 0 && completed.length === ordered.length) {
		// Re-gate immediately before the swap: the verdict must still
		// hold for the exact tree being swapped in, not just for the
		// tree as it stood when first gated.
		if (gateDecisions !== undefined) {
			const recheck = gateStore(
				options.besideDir,
				completed.map((project) => project.repo),
			);
			for (const project of completed) {
				const before = gateDecisions.get(project.repo);
				const after = recheck.get(project.repo);
				if (
					after === undefined ||
					!after.pass ||
					before === undefined ||
					after.proseCjk !== before.proseCjk ||
					after.pages !== before.pages
				) {
					failures.push(
						`${project.repo}: beside store changed between the gate and the swap; refusing to swap`,
					);
				}
			}
		}
		// A symlinked store path would redirect the renames outside the
		// KB; refuse rather than follow one.
		if (
			fs.isSymlink(options.storeDir) ||
			fs.isSymlink(options.besideDir) ||
			fs.isSymlink(options.previousDir)
		) {
			failures.push(
				"reingest: store, beside and previous paths must not be symlinks; refusing to swap",
			);
		}
	}
	if (failures.length === 0 && completed.length === ordered.length) {
		let movedToPrevious = false;
		try {
			fs.writeFile(
				join(options.besideDir, "reingest-manifest.json"),
				`${JSON.stringify(manifest, null, 2)}\n`,
			);
			if (fs.exists(options.previousDir)) {
				const archived = `${options.previousDir}-${startedAt.replace(/[:.]/g, "-")}`;
				fs.rename(options.previousDir, archived);
				log(`reingest: earlier previous store retained at ${archived}`);
			}
			if (fs.exists(options.storeDir)) {
				fs.rename(options.storeDir, options.previousDir);
				movedToPrevious = true;
			}
			fs.rename(options.besideDir, options.storeDir);
			manifest.swapped = true;
			// Rewrite the manifest inside the swapped store with the final verdict.
			fs.writeFile(
				join(options.storeDir, "reingest-manifest.json"),
				`${JSON.stringify(manifest, null, 2)}\n`,
			);
			log(`reingest: swapped - the regenerated store is live at ${options.storeDir}`);
		} catch (err) {
			// Roll back: a failed swap must never leave the store path
			// missing while the previous store sits beside it.
			manifest.swapped = false;
			if (movedToPrevious && !fs.exists(options.storeDir) && fs.exists(options.previousDir)) {
				try {
					fs.rename(options.previousDir, options.storeDir);
					log("reingest: swap failed; the previous store was restored to the store path");
				} catch {
					log("reingest: swap failed and the rollback rename also failed; see the manifest");
				}
			}
			failures.push(`reingest: swap failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	} else {
		log(`reingest: no swap - ${failures.length} failure(s); the live store is untouched`);
	}
	return manifest;
}
