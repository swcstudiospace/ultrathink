// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * scripts/reconcile-filing.ts — files a non-empty nightly reconcile report
 * as exactly ONE Linear issue (SPE-42725). The pure core
 * (`fileReconcileIssue`) takes an injected Linear `ToolCaller`, so tests
 * drive it with a mocked client: empty drift makes zero calls, non-empty
 * drift makes exactly one `save_issue` call, and a missing caller files
 * nothing with a named reason. The CLI main builds the production caller
 * through the credentialed MCP client (`src/mcp`) and the configured
 * Linear team (`src/config`), mirroring the tracking gateway.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { claudeConfigPaths, loadConfig } from "../src/config.ts";
import { createMcpClientIfCredentialed } from "../src/mcp/client.ts";
import { storePath } from "../src/mcp/store.ts";
import type { ToolCaller } from "../src/track/create.ts";
import {
	formatDriftReport,
	type DriftFinding,
	type ReconcileReport,
} from "../src/workflow/reconcile.ts";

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
	const config = loadConfig(claudeConfigPaths(process.cwd()));
	const linear = createMcpClientIfCredentialed("linear", { storePath: storePath() });
	try {
		const result = await fileReconcileIssue(report, {
			...(linear ? { linear } : {}),
			team: config.linear.team,
		});
		if (result.filed) {
			console.log(`reconcile-filing: filed one Linear issue: ${result.title}`);
		} else {
			console.error(`reconcile-filing: ${result.reason}`);
			process.exit(2);
		}
	} finally {
		linear?.close();
	}
}
