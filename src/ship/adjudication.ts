// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The adjudication packet (Ultrathink 40 feature 2, completing the
 * convergence guarantee): when the review fix loop halts WITHOUT
 * converging — the round cap reached with findings still open — the
 * driver emits one structured packet that carries everything a human
 * (or the originating session) needs to adjudicate the halt without
 * re-reading the whole run: why it stopped, what each round scored,
 * what is still open grouped by root cause (feature 23 clustering),
 * how the ledger's dispositions stand, and the churn signals that say
 * the loop was treading water rather than closing in.
 *
 * Before this module the halt produced only a prose stop note (the
 * PR #547 halt of 2026-12-18 was adjudicated from a hand-written
 * comment). The packet is the machine-built form of that note: pure
 * and deterministic over the findings ledger, so the same ledger
 * always yields the same packet, and testable without a live run.
 *
 * Honesty bounds: the packet reports only what the ledger records.
 * Churn is the two signals the ledger can actually prove — findings
 * still open after two or more rounds (long-lived), and findings
 * retargeted across paths (`priorPaths`) — named as exactly those,
 * never dressed up as a re-raise count the ledger does not keep.
 * Scores are recorded exactly as achieved, null where a round
 * produced none; nothing in the packet gates anything.
 */
import type { Finding, FindingDispositionStatus, FindingLedger } from "./findings.ts";
import { isOpenForScoring } from "./findings.ts";
import { clusterFindings, variantClusters } from "./finding-clusters.ts";
import { GREPTILE_MAX_SCORE } from "./types.ts";

export interface AdjudicationRoundScore {
	round: number;
	/** The round's driver score, or null when the round produced none. */
	score: number | null;
}

export interface AdjudicationOpenFinding {
	id: string;
	title: string;
	severity: Finding["severity"];
	kind: Finding["kind"];
	provenance: string;
	path?: string;
	roundRaised: number;
	/** Rounds the finding has been open at the halt (ledger last round − round raised). */
	roundsOpen: number;
	/** Root-cause cluster key (feature 23) this finding belongs to. */
	clusterKey: string;
}

export interface AdjudicationPacket {
	repo: string;
	pr: number;
	headSha: string;
	/** Why the loop stopped, in the caller's words (e.g. the round-cap halt). */
	haltReason: string;
	roundsUsed: number;
	maxRounds: number;
	roundScores: AdjudicationRoundScore[];
	/** Findings open for scoring at the halt, grouped by cluster then id. */
	openFindings: AdjudicationOpenFinding[];
	/** Root causes the open findings form (feature 23 clusters over the open set). */
	clusterCount: number;
	/** Open findings that are variants of a shared root cause. */
	variantFindingCount: number;
	/** Disposition totals across the whole ledger, in lifecycle order, non-zero only. */
	dispositionCounts: { status: FindingDispositionStatus; count: number }[];
	churn: {
		/** Ids of open findings open for two or more rounds at the halt. */
		longLivedOpenIds: string[];
		/** Ids of open findings retargeted across paths while open. */
		retargetedOpenIds: string[];
	};
}

const DISPOSITION_ORDER: readonly FindingDispositionStatus[] = [
	"open",
	"addressed",
	"superseded",
	"disputed",
	"waived",
	"false-positive",
];

export function buildAdjudicationPacket(input: {
	repo: string;
	pr: number;
	headSha: string;
	haltReason: string;
	roundsUsed: number;
	maxRounds: number;
	roundScores: readonly AdjudicationRoundScore[];
	ledger: FindingLedger;
}): AdjudicationPacket {
	const { ledger } = input;
	const open = ledger.findings.filter(isOpenForScoring);
	const clusters = clusterFindings(open);
	const clusterKeyById = new Map<string, string>();
	for (const cluster of clusters) {
		for (const member of cluster.members) clusterKeyById.set(member.id, cluster.key);
	}
	const openFindings: AdjudicationOpenFinding[] = open
		.map((finding) => ({
			id: finding.id,
			title: finding.title,
			severity: finding.severity,
			kind: finding.kind,
			provenance: finding.provenance,
			...(finding.location?.path ? { path: finding.location.path } : {}),
			roundRaised: finding.roundRaised,
			roundsOpen: Math.max(0, ledger.lastRound - finding.roundRaised),
			clusterKey: clusterKeyById.get(finding.id) ?? "",
		}))
		.sort((a, b) => a.clusterKey.localeCompare(b.clusterKey) || a.id.localeCompare(b.id));
	const counts = new Map<FindingDispositionStatus, number>();
	for (const finding of ledger.findings) {
		counts.set(finding.disposition.status, (counts.get(finding.disposition.status) ?? 0) + 1);
	}
	return {
		repo: input.repo,
		pr: input.pr,
		headSha: input.headSha,
		haltReason: input.haltReason,
		roundsUsed: input.roundsUsed,
		maxRounds: input.maxRounds,
		roundScores: [...input.roundScores].sort((a, b) => a.round - b.round),
		openFindings,
		clusterCount: clusters.length,
		variantFindingCount: variantClusters(clusters).reduce(
			(sum, cluster) => sum + cluster.members.length,
			0,
		),
		dispositionCounts: DISPOSITION_ORDER.filter((status) => (counts.get(status) ?? 0) > 0).map(
			(status) => ({ status, count: counts.get(status) as number }),
		),
		churn: {
			longLivedOpenIds: openFindings
				.filter((finding) => finding.roundsOpen >= 2)
				.map((finding) => finding.id),
			retargetedOpenIds: open
				.filter((finding) => (finding.priorPaths?.length ?? 0) > 0)
				.map((finding) => finding.id)
				.sort(),
		},
	};
}

/** Strips the characters that would break out of a markdown line or an HTML comment. */
function inlineText(value: string): string {
	return value
		.replace(/<!--|--!?>/g, "_")
		.replace(/[`\r\n]+/g, " ")
		.trim();
}

/** Renders the packet as a markdown section for the halt comment. Deterministic. */
export function renderAdjudicationPacket(packet: AdjudicationPacket): string {
	const scores =
		packet.roundScores.length > 0
			? packet.roundScores
					.map(
						(entry) =>
							`round ${entry.round}: ${entry.score === null ? "no score" : `${entry.score}/${GREPTILE_MAX_SCORE}`}`,
					)
					.join(" · ")
			: "no scored rounds";
	const dispositions =
		packet.dispositionCounts.length > 0
			? packet.dispositionCounts.map((entry) => `${entry.status} ${entry.count}`).join(" · ")
			: "none recorded";
	const lines: string[] = [
		"### Adjudication packet — non-convergence halt",
		"",
		`The fix loop halted without converging: ${inlineText(packet.haltReason)}. Rounds used: ${packet.roundsUsed}/${packet.maxRounds}. Round scores: ${scores}.`,
		"",
		`**Open at halt:** ${packet.openFindings.length} finding(s) in ${packet.clusterCount} root cause(s) (${packet.variantFindingCount} of them variants of a shared cause). **Ledger dispositions:** ${dispositions}.`,
	];
	const churnParts: string[] = [];
	if (packet.churn.longLivedOpenIds.length > 0) {
		churnParts.push(
			`${packet.churn.longLivedOpenIds.length} finding(s) open for two or more rounds (${packet.churn.longLivedOpenIds.join(", ")})`,
		);
	}
	if (packet.churn.retargetedOpenIds.length > 0) {
		churnParts.push(
			`${packet.churn.retargetedOpenIds.length} open finding(s) retargeted across paths (${packet.churn.retargetedOpenIds.join(", ")})`,
		);
	}
	if (churnParts.length > 0) {
		lines.push("", `**Churn signals:** ${churnParts.join("; ")}.`);
	}
	if (packet.openFindings.length > 0) {
		lines.push("", "Open findings, grouped by root cause:");
		const clusterSizes = new Map<string, number>();
		for (const finding of packet.openFindings) {
			clusterSizes.set(finding.clusterKey, (clusterSizes.get(finding.clusterKey) ?? 0) + 1);
		}
		let currentCluster = "";
		for (const finding of packet.openFindings) {
			const size = clusterSizes.get(finding.clusterKey) ?? 1;
			if (finding.clusterKey !== currentCluster) {
				currentCluster = finding.clusterKey;
				if (size > 1) lines.push(`- Cluster of ${size} variants:`);
			}
			const where = finding.path ? ` — \`${inlineText(finding.path)}\`` : "";
			const indent = size > 1 ? "  " : "";
			lines.push(
				`${indent}- **${finding.id}** (${finding.severity}, ${inlineText(finding.provenance)}, raised round ${finding.roundRaised}, open ${finding.roundsOpen} round(s)): "${inlineText(finding.title)}"${where}`,
			);
		}
	}
	return lines.join("\n");
}
