// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB ping failure semantics (DESIGN.md §5): incident file, alert hook, and the
 * env-gated Linear sub-issue raised on the SECOND consecutive apply failure for
 * the same repo (first failure only retries next tick).
 *
 * - Incident: `.kb-pings/incidents/<org__repo>-<sha7>.json` carrying
 *   {failedAt, stage, error, baseSha, headSha, changedFiles[],
 *   lastGoodGeneration, consecutiveFailures} - the last-good baseline vs the
 *   pinged HEAD diff, kept human- and machine-readable.
 * - Linear: REST API search-before-create dedupe - never re-opens while an open
 *   sub-issue names the same repo+sha. Env `ULTRATHINK_LINEAR_API_KEY` +
 *   `ULTRATHINK_LINEAR_KB_PARENT_ID`; when unset the path degrades to
 *   {raised:false, degraded:"linear-env-unset"} and NEVER throws (an alert
 *   channel must not take the daemon down).
 *
 * The last-known generation keeps serving automatically: `applyGeneration`
 * swaps the pointer only on success, so this module writes sidecar files only.
 *
 * Phase 191, KB-42-02.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadQueue, pingQueuePaths } from "./ping-queue.ts";
import type { PingChangedFile, PingGitRunner } from "./ping-consumer.ts";

export interface IncidentInput {
	repo: string;
	mergeSha: string;
	baseSha: string;
	stage: string;
	error: string;
	git?: PingGitRunner;
	failedAt: string;
	/** Live pointer generation (the consumer knows it; falls back to ledger). */
	lastGoodGeneration?: number | null;
	mirrorRoot?: string | null;
}

interface IncidentRecord {
	failedAt: string;
	repo: string;
	stage: string;
	error: string;
	baseSha: string;
	headSha: string;
	changedFiles: PingChangedFile[];
	lastGoodGeneration: number | null;
	consecutiveFailures: number;
}

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
const INCIDENT_ERROR_CAP = 2000;
const INCIDENT_CHANGED_FILES_CAP = 500;

function linearEnv(env: NodeJS.ProcessEnv): {
	apiKey: string | null;
	parentId: string | null;
	url: string;
} {
	return {
		apiKey: env.ULTRATHINK_LINEAR_API_KEY?.trim() || null,
		parentId: env.ULTRATHINK_LINEAR_KB_PARENT_ID?.trim() || null,
		url: env.ULTRATHINK_LINEAR_GRAPHQL_URL?.trim() || LINEAR_GRAPHQL_URL,
	};
}

/** The reconcile diff for an incident: git range on success, envelope-only on failure. */
function incidentChangedFiles(
	git: PingGitRunner | undefined,
	baseSha: string,
	headSha: string,
	mirrorRoot: string | null,
): PingChangedFile[] {
	if (git === undefined || mirrorRoot === null) return [];
	try {
		const out = git.run(mirrorRoot, ["diff", "--name-status", "-M", `${baseSha}..${headSha}`]);
		const files: PingChangedFile[] = [];
		for (const line of out.split("\n")) {
			const trimmed = line.trim();
			if (trimmed === "") continue;
			const parts = trimmed.split("\t");
			const status = parts[0] ?? "";
			if (status.startsWith("R"))
				files.push({ path: parts[2] as string, status: "R", oldPath: parts[1] });
			else if (status === "A" || status === "M" || status === "D")
				files.push({ path: parts[1] as string, status });
			if (files.length >= INCIDENT_CHANGED_FILES_CAP) break;
		}
		return files;
	} catch {
		return [];
	}
}

/**
 * Write the incident JSON; returns the path. Mirrors the tmp+rename discipline
 * via the queue module's writer semantics (incidents are new files; a torn
 * write only ever loses the incident, never live state).
 */
export function writeIncident(dir: string, input: IncidentInput): string {
	const incidentsDir = pingQueuePaths(dir).incidentsDir;
	mkdirSync(incidentsDir, { recursive: true });
	const queue = loadQueue(dir);
	const existing = queue.find(input.repo, input.mergeSha);
	const lastApplied = queue.lastApplied(input.repo);
	const failures = countConsecutiveFailures(dir, input.repo) + 1;
	const record: IncidentRecord = {
		failedAt: input.failedAt,
		repo: input.repo,
		stage: input.stage,
		error: input.error.slice(0, INCIDENT_ERROR_CAP),
		baseSha: input.baseSha,
		headSha: input.mergeSha,
		changedFiles: incidentChangedFiles(
			input.git,
			input.baseSha,
			input.mergeSha,
			input.mirrorRoot ?? null,
		),
		lastGoodGeneration:
			input.lastGoodGeneration ?? lastApplied?.generation ?? existing?.acceptedGeneration ?? null,
		consecutiveFailures: failures,
	};
	const slug = input.repo.replace("/", "__");
	const path = join(incidentsDir, `${slug}-${input.mergeSha.slice(0, 7)}.json`);
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
	return path;
}

/** Consecutive-failure counter as the consumer persists it (`failures.json`). */
function countConsecutiveFailures(dir: string, repo: string): number {
	try {
		const raw = JSON.parse(
			readFileSync(join(pingQueuePaths(dir).pingDir, "failures.json"), "utf8"),
		) as { [key: string]: { count?: number } | undefined };
		return raw?.[repo]?.count ?? 0;
	} catch {
		return 0;
	}
}

export interface LinearAlertResult {
	raised: boolean;
	degraded: string | null;
	issueId: string | null;
	deduped: boolean;
}

/** Injectable Linear transport (fetch-like) so tests stub the network. */
export interface LinearTransport {
	fetch: typeof fetch;
}

/**
 * Raise the KB generation apply-failure sub-issue under the KB parent.
 * Search-before-create: an open sub-issue whose title contains the repo and the
 * short SHA means dedupe (no second issue). The title carries repo + sha7,
 * which IS the dedupe identity (§5).
 */
export async function raiseLinearApplyFailure(
	input: {
		repo: string;
		mergeSha: string;
		incidentFile: string;
		error?: string;
		failedAt?: string;
	},
	env: NodeJS.ProcessEnv = process.env,
	transport: LinearTransport = { fetch },
): Promise<LinearAlertResult> {
	const { apiKey, parentId, url } = linearEnv(env);
	if (apiKey === null || parentId === null) {
		return { raised: false, degraded: "linear-env-unset", issueId: null, deduped: false };
	}
	const sha7 = input.mergeSha.slice(0, 7);
	const title = `KB generation apply failed: ${input.repo} @ ${sha7}`;
	const call = async (
		query: string,
		variables: Record<string, unknown>,
	): Promise<Record<string, unknown>> => {
		const response = await transport.fetch(url, {
			method: "POST",
			headers: {
				authorization: apiKey as string,
				"content-type": "application/json",
			},
			body: JSON.stringify({ query, variables }),
		});
		if (!response.ok) throw new Error(`linear http ${response.status}`);
		const payload = (await response.json()) as {
			data?: Record<string, unknown>;
			errors?: unknown[];
		};
		if (payload.errors && payload.errors.length > 0) throw new Error("linear graphql errors");
		if (payload.data === undefined || payload.data === null)
			throw new Error("linear graphql errors: response carries no data");
		return payload.data;
	};
	try {
		// Search-first (never re-open while an open sub-issue with the same
		// repo+sha exists): filter on the parent's children by title text.
		const search = await call(
			`query KbPingDedupe($parentId: ID!, $text: String!) {
				issues(filter: { parent: { id: { eq: $parentId } }, title: { contains: $text }, state: { type: { neq: "completed" } } }, first: 5) {
					nodes { id title }
				}
			}`,
			{ parentId, text: `${sha7}` },
		);
		const issueSearch = search.issues as { nodes?: { id: string; title: string }[] } | undefined;
		const nodes = issueSearch?.nodes ?? [];
		const openMatch = nodes.find(
			(node) => node.title.includes(input.repo) && node.title.includes(sha7),
		);
		if (openMatch !== undefined) {
			return { raised: false, degraded: null, issueId: openMatch.id, deduped: true };
		}
		const parent = await call(`query KbPingTeam($id: String!) { issue(id: $id) { team { id } } }`, {
			id: parentId,
		});
		const parentIssue = parent.issue as { team?: { id?: unknown } } | null | undefined;
		if (parentIssue === null || parentIssue === undefined || typeof parentIssue !== "object") {
			return {
				raised: false,
				degraded: `linear-parent-lookup-failed: parent ${parentId} ${parentIssue === null ? "not found" : "missing from the response"}`,
				issueId: null,
				deduped: false,
			};
		}
		const teamId = parentIssue.team?.id;
		if (typeof teamId !== "string" || teamId === "") {
			// Parent exists but carries no usable team: never attempt create
			// with an undefined teamId, which would mask the real cause.
			return {
				raised: false,
				degraded: `linear-parent-lookup-failed: parent ${parentId} has no team`,
				issueId: null,
				deduped: false,
			};
		}
		const created = await call(
			`mutation KbPingCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id title } } }`,
			{
				input: {
					teamId,
					parentId,
					title,
					description: `KB ping apply failed twice consecutively.\n\n- repo: ${input.repo}\n- mergeSha: ${input.mergeSha}\n- incident: \`${input.incidentFile}\`\n- error: ${(input.error ?? "").slice(0, INCIDENT_ERROR_CAP)}\n- failedAt: ${input.failedAt ?? new Date().toISOString()}\n\nLast-known generation continues serving (Phase 191, KB-42-02).`,
				},
			},
		);
		const issueCreate = created.issueCreate as
			| { success?: boolean; issue?: { id: string } }
			| undefined;
		if (issueCreate?.success !== true || !issueCreate.issue) {
			return { raised: false, degraded: "linear-create-failed", issueId: null, deduped: false };
		}
		return { raised: true, degraded: null, issueId: issueCreate.issue.id, deduped: false };
	} catch {
		// The alert path never throws: degrade to the incident file + log event.
		return { raised: false, degraded: "linear-error", issueId: null, deduped: false };
	}
}

/** Consumer-side entry: read the incident file summary, raise or degrade. */
export async function recordApplyFailure(
	input: { repo: string; mergeSha: string; incidentFile: string },
	env: NodeJS.ProcessEnv = process.env,
	transport: LinearTransport = { fetch },
): Promise<LinearAlertResult> {
	let error: string | undefined;
	let failedAt: string | undefined;
	try {
		const record = JSON.parse(readFileSync(input.incidentFile, "utf8")) as {
			error?: string;
			failedAt?: string;
		};
		error = record.error;
		failedAt = record.failedAt;
	} catch {
		// Incident file unreadable - the alert still carries repo/sha identity.
	}
	return raiseLinearApplyFailure({ ...input, error, failedAt }, env, transport);
}
