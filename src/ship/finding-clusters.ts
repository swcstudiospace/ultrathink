// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Finding clustering (Ultrathink 40 feature 23): variant findings — the
 * same root cause raised as several ledger findings — are grouped so a
 * round reports root causes instead of raw volume.
 *
 * The ledger's match key (`findingMatchKey`) gives a finding identity
 * per (path, kind, body head): the same defect raised at a second path,
 * or by a second lens at the same path with different wording, is a
 * second ledger finding by construction. Clustering is the reporting
 * layer above that identity: it never merges ledger records, never
 * changes a disposition or a score, and never hides a member — every
 * cluster lists every member id, so the full volume stays one click
 * away in the ledger. It only changes how a round is *summarised*:
 * N findings that share one root cause read as one cause with N
 * variants.
 *
 * Root-cause signature, deliberately conservative:
 *  - Rule-raised findings (provenance `opengrep:<rule-id>` or
 *    `sca:<advisory-id>`): the rule/advisory plus the finding kind is
 *    the root cause; every location it fired at is a variant.
 *  - Model- and human-raised findings: kind plus a normalised title
 *    signature — lowercased, whitespace-collapsed, with volatile tokens
 *    (hex ids, digit runs) masked. Location is never part of the key:
 *    variants of one cause live at different locations by definition.
 *    Two findings whose titles differ in wording do NOT cluster; the
 *    cost of a missed cluster is a longer report, never a hidden
 *    finding, so the signature errs toward splitting.
 *
 * Everything here is pure and deterministic: same findings in, same
 * clusters out, regardless of input order.
 */
import {
	FINDING_SEVERITIES,
	type Finding,
	type FindingSeverity,
	isOpenForScoring,
} from "./findings.ts";

/** Provenances that name a deterministic rule: `<source>:<rule-id>`. */
const RULE_PROVENANCE = /^(?:opengrep|sca):.+$/;

/**
 * The normalised title signature two model-raised findings must share
 * (with kind) to count as variants of one root cause. Volatile tokens —
 * `0x…` values, hex strings of 7+ chars (shas, ids), and digit runs
 * (line numbers, counts, sizes) — are masked to `#`, so the same
 * complaint raised against moved or renumbered code still signatures
 * alike. Words are never masked: different wording is a different
 * signature.
 */
export function titleSignature(title: string): string {
	return title
		.toLowerCase()
		.replace(/0x[0-9a-f]+/g, "#")
		.replace(/\b[0-9a-f]{7,40}\b/g, "#")
		.replace(/\d+/g, "#")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
}

/** The root-cause key a finding clusters under. See the module doc. */
export function rootCauseKey(finding: Finding): string {
	if (RULE_PROVENANCE.test(finding.provenance)) {
		return `rule|${finding.provenance}|${finding.kind}`;
	}
	return `text|${finding.kind}|${titleSignature(finding.title)}`;
}

export interface FindingCluster {
	/** The shared root-cause key (see {@link rootCauseKey}). */
	key: string;
	/** Human label: the representative finding's title. */
	label: string;
	/**
	 * The member that stands for the cluster: most severe first, then
	 * earliest raised, then lowest finding id. Deterministic.
	 */
	representative: Finding;
	/** Every member, in (roundRaised, id) order. Never truncated. */
	members: Finding[];
	/** Distinct member location paths, sorted. Empty when unlocated. */
	paths: string[];
	/** Distinct member provenances, sorted. */
	provenances: string[];
	/** Members still open for scoring. */
	openCount: number;
}

function severityRank(severity: FindingSeverity): number {
	return FINDING_SEVERITIES.indexOf(severity);
}

function idRank(id: string): number {
	const match = /^F-(\d+)$/.exec(id);
	return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function compareMembers(a: Finding, b: Finding): number {
	return (
		severityRank(a.severity) - severityRank(b.severity) ||
		a.roundRaised - b.roundRaised ||
		idRank(a.id) - idRank(b.id) ||
		a.id.localeCompare(b.id)
	);
}

/**
 * Groups findings into root-cause clusters. Singletons are clusters
 * of one: callers that only care about variants filter on
 * `members.length > 1`. Output is sorted by cluster key; members are
 * in representative-first order (the representative is `members[0]`).
 */
export function clusterFindings(findings: readonly Finding[]): FindingCluster[] {
	const byKey = new Map<string, Finding[]>();
	for (const finding of findings) {
		const key = rootCauseKey(finding);
		const group = byKey.get(key);
		if (group) group.push(finding);
		else byKey.set(key, [finding]);
	}
	const clusters: FindingCluster[] = [];
	for (const [key, group] of byKey) {
		const members = [...group].sort(compareMembers);
		const representative = members[0] as Finding;
		clusters.push({
			key,
			label: representative.title,
			representative,
			members,
			paths: [
				...new Set(
					members
						.map((member) => member.location?.path)
						.filter((path): path is string => path !== undefined),
				),
			].sort(),
			provenances: [...new Set(members.map((member) => member.provenance))].sort(),
			openCount: members.filter((member) => isOpenForScoring(member)).length,
		});
	}
	return clusters.sort((a, b) => a.key.localeCompare(b.key));
}

/** Clusters with more than one member — the variant groups worth reporting. */
export function variantClusters(clusters: readonly FindingCluster[]): FindingCluster[] {
	return clusters
		.filter((cluster) => cluster.members.length > 1)
		.sort((a, b) => b.members.length - a.members.length || a.key.localeCompare(b.key));
}

/** Strips the characters that would break out of a markdown line or an HTML comment. */
function inlineText(value: string): string {
	return value
		.replace(/<!--|--!?>/g, "_")
		.replace(/[`\r\n]+/g, " ")
		.trim();
}

/**
 * The verdict-comment summary lines for a set of clusters over OPEN
 * findings: one headline (findings → root causes) plus one line per
 * variant cluster, capped so a pathological round stays readable; the
 * cap names how many clusters it left out. Returns no lines when no
 * variant cluster exists — a round with no variants renders exactly
 * as before.
 */
export function clusterSummaryLines(
	clusters: readonly FindingCluster[],
	openFindingCount: number,
	maxClusters = 10,
): string[] {
	const variants = variantClusters(clusters);
	if (variants.length === 0) return [];
	const lines: string[] = [
		"",
		`**Finding clusters:** ${openFindingCount} outstanding finding(s) form ${clusters.length} root cause(s); ${variants.length} cause(s) account for ${variants.reduce((sum, cluster) => sum + cluster.members.length, 0)} of them as variants.`,
	];
	for (const cluster of variants.slice(0, maxClusters)) {
		const where = cluster.paths.length > 0 ? ` across ${cluster.paths.length} file(s)` : "";
		const ids = cluster.members.map((member) => member.id).join(", ");
		lines.push(
			`- "${inlineText(cluster.label)}" — ${cluster.members.length} variants (${inlineText(ids)})${where}; most severe: ${cluster.representative.severity}.`,
		);
	}
	if (variants.length > maxClusters) {
		lines.push(`- … and ${variants.length - maxClusters} more cluster(s)`);
	}
	return lines;
}
