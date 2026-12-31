// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Diff-risk routing (Ultrathink 40 feature 24): review depth and
 * panel size are routed by the change's risk shape instead of being
 * one-size-fits-all. The shape is read from two sources: the diff
 * itself (which paths, how much churn, how removal-heavy) and the
 * fabric's diff-risk memory — the findings ledger, which remembers
 * where findings landed before: a change that re-touches paths with
 * findings still open on them is riskier than the same diff on clean
 * paths, and one that re-opens a path with an open blocker is the
 * riskiest shape there is.
 *
 * The route is a pure function of the shape: a tier, the panel
 * lenses that tier runs, and the fix-loop round budget that tier
 * earns. Callers consume it as a DEFAULT: an explicitly configured
 * round cap or an injected panel still wins, so routing can widen
 * attention where risk concentrates but never silently overrides an
 * operator's configuration. Every tier decision carries its signals
 * as a rationale, rendered wherever the route is recorded, so a
 * routed review can be audited after the fact.
 */
import { escapeInlineText } from "./finding-clusters.ts";
import type { FindingLedger } from "./findings.ts";
import { isOpenForScoring } from "./findings.ts";
import { PANEL_LENSES, type PanelLens } from "./panel/brief.ts";

export interface DiffFileStat {
	path: string;
	additions: number;
	deletions: number;
}

export type DiffRiskTier = "low" | "standard" | "high" | "critical";

export interface DiffRisk {
	tier: DiffRiskTier;
	/** Human-readable signals that produced the tier, in firing order. */
	signals: string[];
	sensitivePaths: string[];
	/** Open findings (scoring openness) whose location sits in this diff. */
	priorOpenFindings: number;
	/** Of those, the blockers — the single strongest risk signal. */
	priorOpenBlockers: number;
	filesChanged: number;
	churn: number;
}

/**
 * Path shapes whose contents decide security outcomes: identity and
 * session code, cryptography, secret handling, the CI that gates
 * everything else, dependency manifests, migrations and env files.
 * Deliberately a short, named list — a pattern nobody can enumerate
 * is a pattern nobody can audit.
 */
const SENSITIVE_PATTERNS: readonly RegExp[] = [
	/(^|\/)(auth|authentication|authorisation|authorization|session|secrets?|tokens?|credentials?|crypto|password|oauth|saml|jwt|iam|login|keys?|keystore|permissions?|rbac|acl|vault)(\/|\.|$)/i,
	/(^|[^a-z])jwt([^a-z]|$)/i,
	/(^|\/)[^/]*jwt[^/]*$/i,
	/\.github\/workflows\//,
	/(^|\/)migrations?\//,
	/(^|\/)\.env(\.|$)/,
	/(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml)$/,
	/(^|\/)Dockerfile(\.|$)/,
	/\.tf$/,
];

export function isSensitivePath(path: string): boolean {
	return SENSITIVE_PATTERNS.some((pattern) => pattern.test(path));
}

/** Reads the diff's risk shape from the diff stats and the ledger memory. */
export function assessDiffRisk(
	files: readonly DiffFileStat[],
	ledger?: FindingLedger,
	options?: {
		/**
		 * The file list hit the source's cap (gh returns at most 100
		 * files), so the true shape is larger than the read shape:
		 * the diff is routed as wide rather than read as small.
		 */
		truncated?: boolean;
	},
): DiffRisk {
	const sensitivePaths = files.filter((file) => isSensitivePath(file.path)).map((f) => f.path);
	const churn = files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
	const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
	const additions = files.reduce((sum, file) => sum + file.additions, 0);
	const touched = new Set(files.map((file) => file.path));
	const touchedDirs = new Set(files.map((file) => file.path.slice(0, file.path.lastIndexOf("/"))));
	const touchedBasenames = new Set(
		files.map((file) => file.path.slice(file.path.lastIndexOf("/") + 1)),
	);
	let priorOpenFindings = 0;
	let priorOpenBlockers = 0;
	let adjacentFindings = 0;
	if (ledger) {
		for (const finding of ledger.findings) {
			if (!isOpenForScoring(finding)) continue;
			const path = finding.location?.path;
			if (!path) continue;
			const exact = touched.has(path);
			// Exact path, the same directory, or the same basename
			// anywhere: code that moved — within its directory or
			// across the tree under its own name — keeps its history.
			// A rename that also renames the file defeats this, which
			// is the recorded limit of a path-only memory: the ledger
			// carries no content identity to match on.
			const adjacent =
				!exact &&
				(touchedDirs.has(path.slice(0, path.lastIndexOf("/"))) ||
					touchedBasenames.has(path.slice(path.lastIndexOf("/") + 1)));
			if (exact || adjacent) {
				priorOpenFindings += 1;
				if (finding.severity === "blocker") priorOpenBlockers += 1;
				if (adjacent) adjacentFindings += 1;
			}
		}
	}
	const signals: string[] = [];
	let points = 0;
	if (sensitivePaths.length > 0) {
		points += Math.min(6, sensitivePaths.length * 2);
		signals.push(
			`${sensitivePaths.length} sensitive path(s): ${sensitivePaths.slice(0, 3).join(", ")}${sensitivePaths.length > 3 ? ", …" : ""}`,
		);
	}
	if (priorOpenBlockers > 0) {
		signals.push(`${priorOpenBlockers} open blocker(s) already sit on the touched paths`);
	}
	if (priorOpenFindings >= 3) {
		points += 2;
		signals.push(`${priorOpenFindings} open findings already sit on the touched paths`);
	} else if (priorOpenFindings > 0) {
		points += 1;
		signals.push(`${priorOpenFindings} open finding(s) already sit on the touched paths`);
	}
	if (churn >= 1000) {
		points += 3;
		signals.push(`large diff (${churn} changed lines)`);
	} else if (churn >= 400) {
		points += 1;
		signals.push(`sizeable diff (${churn} changed lines)`);
	}
	if (files.length >= 25) {
		points += 1;
		signals.push(`wide diff (${files.length} files)`);
	}
	if (adjacentFindings > 0) {
		signals.push(
			`${adjacentFindings} open finding(s) on adjacent paths in the touched directories`,
		);
	}
	if (options?.truncated) {
		points += 2;
		signals.push("diff file list truncated at the source cap — routed as a wide diff");
	}
	if (deletions >= 100 && deletions > additions * 2) {
		points += 1;
		signals.push(`removal-heavy diff (${deletions} deletions against ${additions} additions)`);
	}
	const scored: DiffRiskTier =
		priorOpenBlockers > 0 ||
		sensitivePaths.length >= 2 ||
		(sensitivePaths.length >= 1 && priorOpenFindings >= 3)
			? "critical"
			: points >= 4
				? "high"
				: points >= 2
					? "standard"
					: "low";
	// A truncated shape is an UNREADABLE shape: files past the cap
	// were never assessed, and any of them could carry the risk the
	// read files do not. It floors at high — full panel, raised
	// budget — rather than earning a discount for being unread.
	const tier: DiffRiskTier =
		options?.truncated && (scored === "low" || scored === "standard") ? "high" : scored;
	return {
		tier,
		signals,
		sensitivePaths,
		priorOpenFindings,
		priorOpenBlockers,
		filesChanged: files.length,
		churn,
	};
}

export interface ReviewRoute {
	tier: DiffRiskTier;
	/** Panel lenses this tier runs, in canonical panel order. */
	panelLenses: readonly PanelLens[];
	/**
	 * Fix-loop round budget this tier earns. RAISE-ONLY: name-based
	 * tiering is evadable by a determined author, so a consumer must
	 * never let a route narrow a budget below its own configured
	 * default — the route raises attention for high tiers (8/10) and
	 * leaves lower tiers at the consumer's default. (The panel is a
	 * shadow surface and may be narrowed; the budget gates real
	 * convergence work and may not.)
	 */
	maxRounds: number;
	/** The risk signals that produced the tier (from the assessment). */
	rationale: readonly string[];
}

const ROUTES: Readonly<
	Record<DiffRiskTier, { panelLenses: readonly PanelLens[]; maxRounds: number }>
> = {
	// The security lens runs at EVERY tier: the sensitive-path
	// classifier is name-based and evadable, so a low tier may narrow
	// the panel's breadth (kb-context, adversary) and the round
	// budget, but it never removes the security read entirely.
	low: { panelLenses: ["ember", "claude", "security"], maxRounds: 3 },
	standard: { panelLenses: ["ember", "claude", "security", "kb-context"], maxRounds: 5 },
	high: { panelLenses: PANEL_LENSES, maxRounds: 8 },
	critical: { panelLenses: PANEL_LENSES, maxRounds: 10 },
};

/** Routes a risk assessment to review depth (round budget) and panel size (lenses). */
export function routeReview(risk: DiffRisk): ReviewRoute {
	const route = ROUTES[risk.tier];
	return {
		tier: risk.tier,
		panelLenses: route.panelLenses,
		maxRounds: route.maxRounds,
		rationale: risk.signals,
	};
}

/** One-line rendering of a route for the verdict comment. */
export function renderReviewRoute(route: ReviewRoute): string {
	// The rationale carries file paths from the diff — untrusted
	// strings in a bot-authored comment, escaped like every other
	// rendered path in this codebase.
	const why =
		route.rationale.length > 0
			? ` — ${route.rationale.map(escapeInlineText).join("; ")}`
			: " — no risk signals";
	return `**Review route:** ${route.tier} risk; panel of ${route.panelLenses.length} (${route.panelLenses.join(", ")}); round budget ${route.maxRounds}${why}.`;
}
