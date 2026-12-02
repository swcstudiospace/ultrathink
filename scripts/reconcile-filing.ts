// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * scripts/reconcile-filing.ts - files a non-empty nightly reconcile report
 * as exactly ONE Linear issue (SPE-42725). The pure core
 * (`fileReconcileIssue`) takes an injected Linear `ToolCaller`, so tests
 * drive it with a mocked client: empty drift makes zero calls, non-empty
 * drift makes exactly one `save_issue` call, and a missing caller files
 * nothing with a named reason. The CLI main builds the production caller
 * as a Linear GraphQL client keyed by the `LINEAR_API_KEY` environment
 * variable (see `createLinearGraphQLCaller`); when that key is absent no
 * caller is built, so the helper files nothing and reports the
 * no-credential reason. The team comes from `LINEAR_TEAM` or, failing
 * that, the configured Linear team (`src/config`).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { claudeConfigPaths, loadConfig } from "../src/config.ts";
import type { ToolCaller } from "../src/track/create.ts";
import {
	formatDriftReport,
	type DriftFinding,
	type ReconcileReport,
} from "../src/workflow/reconcile.ts";

/** Linear GraphQL endpoint the production caller posts `issueCreate` to. */
export const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

const ISSUE_CREATE_MUTATION = `
mutation IssueCreate($input: IssueCreateInput!) {
	issueCreate(input: $input) {
		success
		issue {
			id
			identifier
			title
		}
	}
}`;

/**
 * Production Linear caller behind the same `ToolCaller` interface the
 * tests mock: translates the one `save_issue` call into a GraphQL
 * `issueCreate` mutation whose `teamId`, `title`, and body (`description`)
 * come from the drift report filing. The API key is sent verbatim as the
 * `Authorization` header (Linear's personal-API-key scheme) and is never
 * included in errors. Transport/GraphQL failures throw so the workflow
 * step fails loudly instead of pretending an issue exists.
 */
export function createLinearGraphQLCaller(
	apiKey: string,
	fetchFn: typeof fetch = fetch,
): ToolCaller {
	return {
		call: async (name, args) => {
			if (name !== "save_issue") throw new Error(`linear GraphQL caller: unsupported tool ${name}`);
			const team = typeof args.team === "string" ? args.team : "";
			const response = await fetchFn(LINEAR_GRAPHQL_URL, {
				body: JSON.stringify({
					query: ISSUE_CREATE_MUTATION,
					variables: {
						input: {
							...(team !== "" ? { teamId: team } : {}),
							description: String(args.description ?? ""),
							title: String(args.title ?? ""),
						},
					},
				}),
				headers: {
					Authorization: apiKey,
					"Content-Type": "application/json",
				},
				method: "POST",
			});
			const payload = (await response.json().catch(() => null)) as {
				data?: { issueCreate?: unknown };
				errors?: Array<{ message?: string }>;
			} | null;
			if (!response.ok) throw new Error(`linear issueCreate failed: HTTP ${response.status}`);
			const errors = payload?.errors ?? [];
			if (errors.length > 0)
				throw new Error(
					`linear issueCreate failed: ${errors.map((e) => e.message ?? "unknown error").join("; ")}`,
				);
			return payload?.data?.issueCreate ?? {};
		},
	};
}

/**
 * Builds the production caller from the environment: returns `undefined`
 * when `LINEAR_API_KEY` is absent or blank, so `fileReconcileIssue`
 * files nothing and reports its named no-credential reason.
 */
export function createLinearCallerFromEnv(
	env: Record<string, string | undefined> = process.env,
	fetchFn: typeof fetch = fetch,
): ToolCaller | undefined {
	const apiKey = env.LINEAR_API_KEY?.trim() ?? "";
	return apiKey === "" ? undefined : createLinearGraphQLCaller(apiKey, fetchFn);
}

export interface FileReconcileDeps {
	linear?: ToolCaller;
	/** Linear team the issue is filed under; omitted when unconfigured. */
	team?: string;
}

export type FileReconcileResult = { filed: true; title: string } | { filed: false; reason: string };

/** The one issue title for a run: a count, never secret-bearing content. */
export function reconcileIssueTitle(report: ReconcileReport): string {
	return (
		`Nightly reconcile drift: ${report.counts.total} finding(s) ` +
		`(projection ${report.counts.byView.projection}, linear ${report.counts.byView.linear}, ` +
		`notion ${report.counts.byView.notion})`
	);
}

/**
 * Files `report` as exactly one Linear issue when drift is non-empty.
 * Empty drift files nothing; a missing Linear caller files nothing and
 * names why. Never throws on the empty/missing paths; a failed
 * `save_issue` call propagates so the caller (workflow step) fails loudly
 * instead of pretending an issue exists.
 */
export async function fileReconcileIssue(
	report: ReconcileReport,
	deps: FileReconcileDeps = {},
): Promise<FileReconcileResult> {
	if (report.counts.total === 0) return { filed: false, reason: "no drift" };
	if (deps.linear === undefined)
		return { filed: false, reason: "linear: no usable credential (login required)" };
	const title = reconcileIssueTitle(report);
	await deps.linear.call("save_issue", {
		...(deps.team !== undefined && deps.team !== "" ? { team: deps.team } : {}),
		description: formatDriftReport(report),
		title,
	});
	return { filed: true, title };
}

const FINDING_LINE = /^- (\S+) \[(\w+)\.(\w+)\]: fsm=(\S+) view=(.+)$/;

/** Rebuilds a report from `formatDriftReport` text (the workflow's captured stdout). */
export function reportFromDriftText(text: string): ReconcileReport {
	const findings: DriftFinding[] = [];
	for (const line of text.split("\n")) {
		const match = FINDING_LINE.exec(line.trim());
		if (!match) continue;
		findings.push({
			field: match[3] as DriftFinding["field"],
			fsmValue: match[4] as string,
			loopId: match[1] as string,
			view: match[2] as DriftFinding["view"],
			viewValue: match[5] as string,
		});
	}
	const byView: ReconcileReport["counts"]["byView"] = { linear: 0, notion: 0, projection: 0 };
	const byField: ReconcileReport["counts"]["byField"] = {
		checksum: 0,
		status: 0,
		transitionSeq: 0,
	};
	for (const finding of findings) {
		byView[finding.view] += 1;
		byField[finding.field] += 1;
	}
	return { counts: { byField, byView, total: findings.length }, findings };
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	const reportFlag = argv.indexOf("--report");
	if (reportFlag === -1 || argv[reportFlag + 1] === undefined) {
		console.error("usage: bun scripts/reconcile-filing.ts --report <reconcile-report.txt>");
		process.exit(2);
	}
	const report = reportFromDriftText(readFileSync(resolve(argv[reportFlag + 1] as string), "utf8"));
	if (report.counts.total === 0) {
		console.log("reconcile-filing: no drift; no issue filed");
		process.exit(0);
	}
	const linear = createLinearCallerFromEnv();
	// LINEAR_TEAM (from workflow vars) wins; otherwise the configured team.
	const team =
		process.env.LINEAR_TEAM?.trim() || loadConfig(claudeConfigPaths(process.cwd())).linear.team;
	const result = await fileReconcileIssue(report, {
		...(linear ? { linear } : {}),
		team,
	});
	if (result.filed) {
		console.log(`reconcile-filing: filed one Linear issue: ${result.title}`);
	} else {
		console.error(`reconcile-filing: ${result.reason}`);
		process.exit(2);
	}
}
