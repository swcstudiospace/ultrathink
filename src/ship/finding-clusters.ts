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
 * reported cluster lists every open member id, so the full volume
 * stays one click away in the ledger. It only changes how a round is
 * *summarised*: N findings that share one cause read as one cause
 * with N variants.
 *
 * Two kinds of group, labelled as what they are:
 *  - `text` clusters are root causes: model- and human-raised findings
 *    sharing kind plus a normalised title signature — lowercased,
 *    whitespace-collapsed, with volatile tokens (hex ids containing a
 *    digit, digit runs) masked. Location is never part of the key:
 *    variants of one cause live at different locations by definition.
 *    Two findings whose titles differ in wording do NOT cluster; the
 *    cost of a missed cluster is a longer report, never a hidden
 *    finding, so the signature errs toward splitting.
 *  - `rule` clusters are same-rule groups, NOT proven root causes:
 *    rule-raised findings (provenance `opengrep:<rule-id>` or
 *    `sca:<advisory-id>`) grouped by rule plus kind. One advisory can
 *    fire on different packages with different fixes, so these groups
 *    are reported as same-rule groups and never dressed up as a
 *    single root cause.
 *
 * Openness always means scoring openness (`isOpenForScoring`): the
 * summary counts and lists open members only, computed here from the
 * findings themselves — never trusted from a caller's filter.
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
 * Numeric-aware finding-id order (F-2 before F-10), falling back to a
 * plain string compare for ids outside the `F-<n>` shape. The one id
 * comparator for the reporting modules, so every list in a comment
 * orders the same way.
 */
export function compareFindingIds(a: string, b: string): number {
	const rank = (id: string): number => {
		const match = /^F-(\d+)$/.exec(id);
		return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
	};
	return rank(a) - rank(b) || a.localeCompare(b);
}

/**
 * Neutralises untrusted text for interpolation into a bot-authored
 * markdown comment, following the codebase's `evidenceToken` pattern:
 * control characters collapse to spaces, HTML comment/tag brackets
 * and markdown-significant characters (` * _ [ ] < > \ | # ~ ")
 * become `_`, and `@` gains a zero-width space so a crafted title can
 * neither ping a user or team nor render as a link, image or tag.
 * Parentheses are deliberately kept: link and image syntax is
 * bracket-led, so with `[` and `]` neutralised a parenthesised URL
 * is inert text, and prose like "(5/5)" stays readable. Bare URLs
 * are de-linked separately: GitHub autolinks a bare `https://…` or
 * `www.…` even inside quotes, so the scheme separator and the
 * `www.` prefix are broken with a zero-width space — readable, but
 * not clickable. Applied to every title, provenance and path the
 * reporting modules render.
 */
export function escapeInlineText(value: string): string {
	return value
		.replace(/[\0-\x1f\x7f]+/g, " ")
		.replace(/<!--|--!?>/g, "_")
		.replace(/[`*_[\]<>\\|#~"]/g, "_")
		.replace(/@/g, "@\u200b")
		.replace(/:\/\//g, ":\u200b//")
		.replace(/\bwww\./gi, "www.\u200b")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * The normalised title signature two model-raised findings must share
 * (with kind) to count as variants of one root cause. Volatile tokens
 * are masked to `#`: `0x…` values, hex tokens of 7+ chars that contain
 * a digit (shas and ids — a pure a–f word like "effaced" is English,
 * not a volatile token, and is never masked), and digit runs (line
 * numbers, counts, sizes). Words are otherwise never masked: different
 * wording is a different signature.
 */
export function titleSignature(title: string): string {
	return title
		.toLowerCase()
		.replace(/0x[0-9a-f]+/g, "#")
		.replace(/\b[0-9a-f]{7,40}\b/g, (token) => (/\d/.test(token) ? "#" : token))
		.replace(/\d+/g, "#")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
}

/** The group key a finding clusters under. See the module doc. */
export function rootCauseKey(finding: Finding): string {
	if (RULE_PROVENANCE.test(finding.provenance)) {
		return `rule|${finding.provenance}|${finding.kind}`;
	}
	return `text|${finding.kind}|${titleSignature(finding.title)}`;
}

export interface FindingCluster {
	/** The shared group key (see {@link rootCauseKey}). */
	key: string;
	/** `text` = a root cause; `rule` = a same-rule group (see the module doc). */
	basis: "rule" | "text";
	/** Human label: the representative finding's title. */
	label: string;
	/**
	 * The member that stands for the cluster: most severe first, then
	 * earliest raised, then lowest finding id. Deterministic.
	 */
	representative: Finding;
	/** Every member, in representative-first order. Never truncated. */
	members: Finding[];
	/** Members open for scoring, in the same order. Reporting uses these. */
	openMembers: Finding[];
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

function compareMembers(a: Finding, b: Finding): number {
	return (
		severityRank(a.severity) - severityRank(b.severity) ||
		a.roundRaised - b.roundRaised ||
		compareFindingIds(a.id, b.id)
	);
}

/**
 * Groups findings into clusters. Singletons are clusters of one:
 * callers that only care about variants filter on open-member counts
 * via {@link variantClusters}. Output is sorted by cluster key;
 * members are in representative-first order (the representative is
 * `members[0]`).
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
		const openMembers = members.filter((member) => isOpenForScoring(member));
		clusters.push({
			key,
			basis: key.startsWith("rule|") ? "rule" : "text",
			label: representative.title,
			representative,
			members,
			openMembers,
			paths: [
				...new Set(
					members
						.map((member) => member.location?.path)
						.filter((path): path is string => path !== undefined),
				),
			].sort(),
			provenances: [...new Set(members.map((member) => member.provenance))].sort(),
			openCount: openMembers.length,
		});
	}
	return clusters.sort((a, b) => a.key.localeCompare(b.key));
}

const SEVERITY_RANK: Readonly<Record<Finding["severity"], number>> = {
	blocker: 4,
	major: 3,
	minor: 2,
	nit: 1,
};

/**
 * Clusters with more than one OPEN member — the variant groups worth
 * reporting. Ordered severity-first (the representative is the
 * cluster's most severe member), then open-variant count, then key:
 * a summary that truncates can therefore never push a blocker
 * cluster behind lower-severity noise, and the renderer names any
 * cluster it still has to omit.
 */
export function variantClusters(clusters: readonly FindingCluster[]): FindingCluster[] {
	return clusters
		.filter((cluster) => cluster.openCount > 1)
		.sort(
			(a, b) =>
				SEVERITY_RANK[b.representative.severity] - SEVERITY_RANK[a.representative.severity] ||
				b.openCount - a.openCount ||
				a.key.localeCompare(b.key),
		);
}

/**
 * The verdict-comment summary lines for a set of clusters: one
 * headline (open findings → root causes and same-rule groups) plus
 * one line per variant cluster. Every variant cluster is rendered by
 * default: a cap could let decoy clusters bury a real one (even
 * severity-first, an attacker can mint decoys at the top severity),
 * so truncation is only available as an explicit caller opt-in — and
 * even then the clusters past the cap render in the same full format
 * under an overflow lead-in, so no cluster's title, severity or
 * paths are ever withheld from the comment. Counts and member lists
 * cover OPEN members only (scoring openness, computed from the
 * findings — never a caller's say-so). Returns no lines when no
 * variant cluster exists: a round with no variants renders exactly
 * as before.
 */
export function clusterSummaryLines(
	clusters: readonly FindingCluster[],
	maxClusters = Number.POSITIVE_INFINITY,
): string[] {
	const variants = variantClusters(clusters);
	if (variants.length === 0) return [];
	const openTotal = clusters.reduce((sum, cluster) => sum + cluster.openCount, 0);
	const rootCauses = clusters.filter(
		(cluster) => cluster.basis === "text" && cluster.openCount > 0,
	).length;
	const ruleGroups = clusters.filter(
		(cluster) => cluster.basis === "rule" && cluster.openCount > 0,
	).length;
	const variantTotal = variants.reduce((sum, cluster) => sum + cluster.openCount, 0);
	const parts = [
		...(rootCauses > 0 ? [`${rootCauses} root cause(s)`] : []),
		...(ruleGroups > 0 ? [`${ruleGroups} same-rule group(s)`] : []),
	];
	const lines: string[] = [
		"",
		`**Finding clusters:** ${openTotal} outstanding finding(s) form ${parts.join(" and ")}; ${variantTotal} of them are variants of a shared cause or rule.`,
	];
	const lineFor = (cluster: FindingCluster): string => {
		const openPaths = [
			...new Set(
				cluster.openMembers
					.map((member) => member.location?.path)
					.filter((path): path is string => path !== undefined),
			),
		].sort();
		const where = openPaths.length > 0 ? ` across ${openPaths.length} file(s)` : "";
		const ids = cluster.openMembers.map((member) => member.id).join(", ");
		const lead = cluster.basis === "rule" ? "Same-rule group" : "Root cause";
		const label = cluster.openMembers[0]?.title ?? cluster.label;
		return `- ${lead}: "${escapeInlineText(label)}" — ${cluster.openCount} open variants (${escapeInlineText(ids)})${where}; most severe: ${cluster.openMembers[0]?.severity ?? cluster.representative.severity}.`;
	};
	for (const cluster of variants.slice(0, maxClusters)) {
		lines.push(lineFor(cluster));
	}
	if (variants.length > maxClusters) {
		lines.push(`- … and ${variants.length - maxClusters} more cluster(s):`);
		for (const cluster of variants.slice(maxClusters)) {
			lines.push(lineFor(cluster));
		}
	}
	return lines;
}
