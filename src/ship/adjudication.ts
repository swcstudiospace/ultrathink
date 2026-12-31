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
 * It is attached when a return is first recorded and posted; a
 * re-post of an already-recorded return reproduces the recorded
 * bundle bytes exactly and never re-renders the packet.
 *
 * Honesty bounds: the packet reports only what the ledger records.
 * Churn is the two signals the ledger can actually prove — findings
 * still open after two or more ledger rounds (long-lived), and
 * findings retargeted across paths (`priorPaths`) — named as exactly
 * those, never dressed up as a re-raise count the ledger does not
 * keep. Rounds-open counts LEDGER rounds (`ledger.lastRound`), which
 * can exceed the current run's rounds used when earlier rounds were
 * imported; the packet prints the ledger round so the two clocks are
 * never confused. Scores are recorded exactly as achieved, null where
 * a round produced none; nothing in the packet gates anything.
 * Every untrusted string (titles, provenances, paths) renders through
 * `escapeInlineText`, so a crafted finding title cannot inject
 * markdown, links or mentions into the bot's comment.
 */
import type { Finding, FindingDispositionStatus, FindingLedger } from "./findings.ts";
import { isOpenForScoring } from "./findings.ts";
import {
	clusterFindings,
	compareFindingIds,
	escapeInlineText,
	truncateInline,
	variantClusters,
} from "./finding-clusters.ts";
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
	/** Ledger rounds the finding has been open at the halt (ledger last round − round raised). */
	roundsOpen: number;
	/** Cluster key (feature 23) this finding belongs to; always a real cluster's key. */
	clusterKey: string;
	/** Whether that cluster is a root cause (`text`) or a same-rule group (`rule`). */
	clusterBasis: "rule" | "text";
}

export interface AdjudicationPacket {
	repo: string;
	pr: number;
	headSha: string;
	/** Why the loop stopped, in the caller's words (e.g. the round-cap halt). */
	haltReason: string;
	roundsUsed: number;
	maxRounds: number;
	/** The ledger's own round counter at the halt; the clock `roundsOpen` counts on. */
	ledgerLastRound: number;
	roundScores: AdjudicationRoundScore[];
	/** Findings open for scoring at the halt, grouped by cluster then numeric id. */
	openFindings: AdjudicationOpenFinding[];
	/** Clusters the open findings form (feature 23 clusters over the open set). */
	clusterCount: number;
	/** Open findings that are variants of a shared cause or rule. */
	variantFindingCount: number;
	/** Disposition totals across the whole ledger, in lifecycle order, non-zero only. */
	dispositionCounts: { status: FindingDispositionStatus; count: number }[];
	churn: {
		/** Ids of open findings open for two or more ledger rounds at the halt. */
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
	// Open findings are built by walking the clusters themselves, so
	// every entry carries a real cluster's key and basis — there is no
	// fallback key and no phantom group.
	const openFindings: AdjudicationOpenFinding[] = [];
	for (const cluster of clusters) {
		for (const member of cluster.members) {
			openFindings.push({
				id: member.id,
				title: member.title,
				severity: member.severity,
				kind: member.kind,
				provenance: member.provenance,
				...(member.location?.path ? { path: member.location.path } : {}),
				roundRaised: member.roundRaised,
				roundsOpen: Math.max(0, ledger.lastRound - member.roundRaised),
				clusterKey: cluster.key,
				clusterBasis: cluster.basis,
			});
		}
	}
	openFindings.sort(
		(a, b) => a.clusterKey.localeCompare(b.clusterKey) || compareFindingIds(a.id, b.id),
	);
	const counts = new Map<FindingDispositionStatus, number>();
	for (const finding of ledger.findings) {
		counts.set(finding.disposition.status, (counts.get(finding.disposition.status) ?? 0) + 1);
	}
	const byId = (ids: string[]): string[] => ids.sort(compareFindingIds);
	return {
		repo: input.repo,
		pr: input.pr,
		headSha: input.headSha,
		haltReason: input.haltReason,
		roundsUsed: input.roundsUsed,
		maxRounds: input.maxRounds,
		ledgerLastRound: ledger.lastRound,
		roundScores: [...input.roundScores].sort((a, b) => a.round - b.round),
		openFindings,
		clusterCount: clusters.length,
		variantFindingCount: variantClusters(clusters).reduce(
			(sum, cluster) => sum + cluster.openCount,
			0,
		),
		dispositionCounts: DISPOSITION_ORDER.filter((status) => (counts.get(status) ?? 0) > 0).map(
			(status) => ({ status, count: counts.get(status) as number }),
		),
		churn: {
			longLivedOpenIds: byId(
				openFindings.filter((finding) => finding.roundsOpen >= 2).map((finding) => finding.id),
			),
			retargetedOpenIds: byId(
				open
					.filter((finding) => (finding.priorPaths?.length ?? 0) > 0)
					.map((finding) => finding.id),
			),
		},
	};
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
		`The fix loop halted without converging: ${escapeInlineText(packet.haltReason)}. Rounds used: ${packet.roundsUsed}/${packet.maxRounds}. Round scores: ${scores}.`,
		"",
		`**Open at halt:** ${packet.openFindings.length} finding(s) in ${packet.clusterCount} cluster(s) (${packet.variantFindingCount} of them variants of a shared cause or rule). **Ledger dispositions:** ${dispositions}.`,
	];
	const churnParts: string[] = [];
	// Each churn list renders at most CHURN_ID_LIMIT ids (the counts
	// in the sentence stay exact); a pathological ledger cannot push
	// the halt comment past GitHub's cap through the churn line.
	const CHURN_ID_LIMIT = 20;
	const idList = (ids: readonly string[]): string => {
		const shown = ids.slice(0, CHURN_ID_LIMIT).map(escapeInlineText).join(", ");
		return ids.length > CHURN_ID_LIMIT
			? `${shown}, … (+${ids.length - CHURN_ID_LIMIT} more)`
			: shown;
	};
	if (packet.churn.longLivedOpenIds.length > 0) {
		churnParts.push(
			`${packet.churn.longLivedOpenIds.length} finding(s) open for two or more ledger rounds (${idList(packet.churn.longLivedOpenIds)})`,
		);
	}
	if (packet.churn.retargetedOpenIds.length > 0) {
		churnParts.push(
			`${packet.churn.retargetedOpenIds.length} open finding(s) retargeted across paths (${idList(packet.churn.retargetedOpenIds)})`,
		);
	}
	if (churnParts.length > 0) {
		lines.push("", `**Churn signals:** ${churnParts.join("; ")}.`);
	}
	if (packet.openFindings.length > 0) {
		lines.push("", "Open findings, grouped by root cause or rule:");
		const clusterSizes = new Map<string, number>();
		for (const finding of packet.openFindings) {
			clusterSizes.set(finding.clusterKey, (clusterSizes.get(finding.clusterKey) ?? 0) + 1);
		}
		// Bounded listing: titles are truncated and at most
		// LIST_LIMIT findings render individually; the rest are
		// accounted for by id below, so a pathological ledger cannot
		// flood or break the halt comment (GitHub's 65,536-char cap)
		// while no open finding goes unmentioned.
		const LIST_LIMIT = 100;
		let currentCluster = "";
		let listed = 0;
		for (const finding of packet.openFindings) {
			if (listed >= LIST_LIMIT) break;
			const size = clusterSizes.get(finding.clusterKey) ?? 1;
			if (finding.clusterKey !== currentCluster) {
				currentCluster = finding.clusterKey;
				if (size > 1) {
					lines.push(
						finding.clusterBasis === "rule"
							? `- Same-rule group of ${size} variants:`
							: `- Cluster of ${size} variants:`,
					);
				}
			}
			const where = finding.path
				? ` — \`${truncateInline(escapeInlineText(finding.path), 120)}\``
				: "";
			const indent = size > 1 ? "  " : "";
			lines.push(
				`${indent}- **${escapeInlineText(finding.id)}** (${finding.severity}, ${escapeInlineText(finding.provenance)}, raised round ${finding.roundRaised}, open ${finding.roundsOpen} ledger round(s)): "${truncateInline(escapeInlineText(finding.title), 200)}"${where}`,
			);
			listed += 1;
		}
		if (packet.openFindings.length > listed) {
			const rest = packet.openFindings.slice(listed);
			lines.push(
				`- …and ${rest.length} further open finding(s) (${truncateInline(rest.map((finding) => escapeInlineText(finding.id)).join(", "), 500)}) — full detail in the findings ledger.`,
			);
		}
	}
	return lines.join("\n");
}
