// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The one living verdict comment on a PR (Greptile-style; owner request,
 * 2026-12-08). After every completed review the driver upserts a single
 * marker-tagged comment carrying the score, the rounds taken, the findings
 * addressed vs outstanding, and the outcome (merged / armed / stopped and
 * why). Later rounds update the same comment in place - never a new comment
 * per round, never comment spam. The gating artifact remains the
 * `Ultrathink Muse Review` check run; this comment is the human-readable
 * summary next to it.
 */
import {
	evidenceToken,
	FINDINGS_LEDGER_MARKER,
	isOpenForScoring,
	ledgerCommentBlock,
	type DriverScore,
	type Finding,
	type FindingLedger,
	type StageRun,
} from "./findings.ts";
import { clusterFindings, clusterSummaryLines } from "./finding-clusters.ts";
import { FIX_LOOP_RECORD_MARKER } from "./fix-loop-record.ts";
import type { KbVerdictInfo } from "./kb-context.ts";
import type { Cp02VerdictInfo } from "./cp02/export.ts";
import { renderReviewRoute, type ReviewRoute } from "./diff-risk.ts";
import { renderReadinessLine, type ReadinessVerdict } from "./readiness.ts";
import { defaultRun } from "./run.ts";
import type { CiSuitesVerdictInfo } from "./ci-suites.ts";
import { GREPTILE_MAX_SCORE, type ReviewComment, type ReviewResult, type Run } from "./types.ts";

/** Stable marker keying the one verdict comment per PR. */
export const MUSE_VERDICT_MARKER = "<!-- muse-code-review-verdict -->";

export interface VerdictOutcome {
	status: "merged" | "armed" | "blocked" | "failed";
	reason?: string;
}

/** A finding's identity across rounds: where it is and what it says first. */
function findingKey(comment: ReviewComment): string {
	const body = comment.body.replace(/\s+/g, " ").trim().slice(0, 120);
	return `${comment.path ?? ""}:${comment.line ?? ""}:${body}`;
}

function outcomeLine(outcome: VerdictOutcome): string {
	switch (outcome.status) {
		case "merged":
			return "merged by GitHub auto-merge.";
		case "armed":
			return "passed - GitHub auto-merge is armed; the PR merges when its checks conclude.";
		case "blocked":
			return `not merged - ${safeVerdictText(outcome.reason ?? "the merge gate refused")}.`;
		case "failed":
			return `the review run failed - ${safeVerdictText(outcome.reason ?? "unknown error")}.`;
	}
}

/**
 * Strips disposition-marker lines from rendered text: a finding/evidence
 * body quoting `muse-disposition: …` must never re-enter a bot comment as
 * an honourable marker. Lines are dropped before any whitespace collapse.
 */
function stripDispositionMarkerLines(text: string): string {
	// F-5: drop any line containing the marker token (covers glued statuses
	// like "waivedaccepted" that a word-boundary filter misses), the line
	// after it (a marker split across lines), and marker continuations.
	const out: string[] = [];
	let dropNext = false;
	for (const l of text.split("\n")) {
		const hasToken =
			l.includes("muse-disposition:") ||
			/muse-disposition\s*:/.test(l) ||
			/^\s*F-\d+\s+(false-positive|waived|disputed)/.test(l);
		if (hasToken) {
			dropNext = l.includes("muse-disposition");
			continue;
		}
		if (dropNext) {
			dropNext = false;
			continue;
		}
		if (l.includes(FINDINGS_LEDGER_MARKER) || l.includes("<!--")) continue;
		out.push(l);
	}
	return out.join("\n");
}

/**
 * Neutralises reviewer-controlled prose for the verdict: drops marker /
 * HTML-comment lines, replaces any remaining comment delimiters (the
 * opener and both comment ends: the standard --> and the --!>
 * incorrectly-closed form) or ledger-marker fragments, and collapses
 * whitespace to one line. Applied to every
 * interpolated field so no field can forge a trailing ledger block -
 * including on the ledger-undefined path, where a forged block would be
 * the only (hence last) blob parseLedgerFromComment adopts.
 */
function safeVerdictText(text: string): string {
	return stripDispositionMarkerLines(text)
		.replace(/<!--|--!?>|muse-findings-ledger|muse-disposition:|review-continuum:/g, "_")
		.replace(/\s+/g, " ")
		.trim();
}

/** One outstanding finding's summary line in the ledger rendering: id, severity, kind, location, title. */
function ledgerFindingLine(finding: Finding): string {
	const where = finding.location?.path
		? ` · \`${evidenceToken(finding.location.path)}${finding.location.lineStart ? `:${finding.location.lineStart}` : ""}\``
		: "";
	const disputed = finding.disposition.status === "disputed" ? " (disputed)" : "";
	return `- **[${evidenceToken(finding.id)}]** ${evidenceToken(finding.severity)} · ${evidenceToken(finding.kind)}${where} - ${evidenceToken(stripDispositionMarkerLines(finding.title))}${disputed}`;
}

/**
 * The KB context line (Greptile-Parity Phase 3, shadow): what pack was
 * requested for this run, and what pack is on record for the PR - its
 * as-of instant, the head it was assembled for, the corpus state it was
 * assembled from, and the per-part coverage, including the parts with no
 * coverage. The posture is stated on the line itself: recorded, not fed.
 */
/**
 * Neutralises an attacker-controlled KB string before it reaches verdict
 * markdown. Part names derive from PR file names via deriveKbParts, so a
 * crafted name could carry commas/semicolons (fake coverage entries),
 * newlines (extra verdict lines), or markdown/HTML (spoofed formatting).
 * Newlines collapse to spaces; the `,`/`;` entry delimiters and markdown,
 * HTML, and status-separator metacharacters become `_`.
 */
function kbToken(value: string): string {
	return value
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[,;`_*[\]#|~\\<>:]/g, "_");
}

/**
 * CP02 reconciliation line (VEYRA Wave 2): descriptive accounting only -
 * it is not a gate input, never feeds the driver score, and a missing
 * per-accepted figure renders as "not computable", never as $0.
 */
function cp02Line(cp02: Cp02VerdictInfo): string {
	// Every count is rendered only through a non-negative-safe-integer
	// check. The seam value is read back from a parsed artifact, so a
	// count that is negative, fractional, NaN or beyond the safe-integer
	// range must never reach the verdict verbatim; any invalid count
	// omits the whole counts/figure section instead of rendering a
	// partial line.
	const counts = [
		cp02.attemptCount,
		cp02.acceptedTasks,
		cp02.contestedTasks,
		cp02.missingBilling,
		cp02.missingTokens,
		cp02.runningAttempts,
	];
	if (!counts.every((c) => Number.isSafeInteger(c) && c >= 0)) {
		return (
			"**CP02 reconciliation (descriptive, not a gate):** counts not " +
			"computable (invalid count in seam input); USD per accepted task " +
			"not computable."
		);
	}
	// The figure is rendered only when it is a plain decimal string (the
	// quantiseDecimal output shape) AND the seam's own accounting agrees
	// with it: billing complete for the declared scope and at least one
	// accepted task - the same conditions under which the reconciler
	// computes a figure at all. Cp02VerdictInfo types the field as an
	// unconstrained string, and this comment is a parsed artifact - the
	// findings-ledger blob is read back from it - so a seam value carrying
	// a newline or a forged ledger marker must never reach the genuine
	// bot's verdict verbatim, and a figure inconsistent with the declared
	// billing/acceptance state must not render as computed; either renders
	// as not computable, exactly like a missing one.
	const figure =
		cp02.usdPerAcceptedTask !== null &&
		cp02.billingComplete &&
		cp02.acceptedTasks >= 1 &&
		/^-?\d+(\.\d+)?$/.test(cp02.usdPerAcceptedTask)
			? cp02.usdPerAcceptedTask
			: null;
	const perAccepted =
		figure !== null
			? `$${figure} per accepted task`
			: cp02.billingComplete
				? "USD per accepted task not computable (billing complete, but no accepted tasks)"
				: "USD per accepted task not computable (billing incomplete for the declared scope)";
	const [attemptCount, acceptedTasks, contestedTasks, missingBilling, missingTokens, runningAttempts] =
		counts;
	return (
		`**CP02 reconciliation (descriptive, not a gate):** ${attemptCount} attempt(s) reconciled; ` +
		`${acceptedTasks} accepted, ${contestedTasks} contested; ` +
		`missing billing on ${missingBilling} attempt(s), missing tokens on ${missingTokens} attempt(s), ` +
		`${runningAttempts} running; ${perAccepted}.`
	);
}

function kbContextLine(kb: KbVerdictInfo): string {
	const requested =
		kb.requestedParts.length > 0
			? `pack requested for ${kb.requestedParts.length} part(s) (${kb.requestedParts.map(kbToken).join(", ")})`
			: "no pack requested (the PR's file list was unavailable)";
	if (!kb.pack) {
		return `**KB context (shadow):** ${requested}; no pack on record yet - the review host assembles it from Substrate after this check posts, and later runs record it here. Recorded only: the pack is not fed to the reviewer in Phase 3.`;
	}
	const pack = kb.pack;
	const corpus =
		pack.corpus_manifest !== undefined
			? `; corpus manifest ${safeVerdictText(String(pack.corpus_manifest))}${pack.repo_docs === null ? ", this repo absent from the manifest" : pack.repo_docs !== undefined ? `, ${safeVerdictText(String(pack.repo_docs))} docs under this repo's key` : ""}`
			: "";
	const coverage = pack.coverage
		.map((entry) =>
			entry.status === "none"
				? `${kbToken(entry.part)}: no coverage${entry.sources.length > 0 ? ` (${entry.sources.map(kbToken).join(", ")})` : ""}`
				: `${kbToken(entry.part)}: ${entry.status} (${entry.sources.map(kbToken).join(", ")})`,
		)
		.join("; ");
	// as_of renders verbatim: it is an ISO instant the pack-header parser
	// has already validated (fail-closed on whitespace/newlines), cited as
	// data - kbToken's delimiter neutralising would only mangle its
	// colons. Part and source names keep kbToken: those sit in delimiter
	// positions where a crafted name could fake coverage entries.
	// F-8: as_of/head_sha render through safeVerdictText like every other
	// interpolated field, so no KB-pack string can place a forged ledger
	// blob last in the comment (validated values pass through unchanged).
	return `**KB context (shadow):** ${requested}. Pack on record: assembled ${safeVerdictText(pack.as_of)} for head ${safeVerdictText(pack.head_sha.slice(0, 8))}${corpus}. Coverage: ${coverage}. Recorded only: the pack is not fed to the reviewer in Phase 3.`;
}

/**
 * The security-stage line (Greptile-Parity Phase 4, shadow): every stage's
 * run record for the final round - ran, skipped or failed, with its detail -
 * and the count of its findings still open for scoring in the ledger. A
 * stage that did not run is named here with its reason; absence from this
 * line means the driver predates the stages, never that they silently ran.
 */
function securityStagesLine(stages: readonly StageRun[], ledger?: FindingLedger): string {
	const openForStage = (stage: string): number =>
		(ledger?.findings ?? []).filter(
			(finding) =>
				isOpenForScoring(finding) &&
				(finding.provenance === stage || finding.provenance.startsWith(`${stage}:`)),
		).length;
	const parts = stages.map((stageRun) => {
		const detail = stageRun.detail
			? ` (${kbToken(stageRun.detail.replace(/\s+/g, " ").trim().slice(0, 140))})`
			: "";
		const open = openForStage(stageRun.stage);
		const findings = stageRun.status === "ran" ? `, ${open} open` : "";
		return `${kbToken(stageRun.stage)}: ${kbToken(stageRun.status)}${findings}${detail}`;
	});
	return `**Security stages (shadow):** ${parts.join(" · ")}. Deterministic findings are recorded as raised; the incumbent score above still decides merging until Phase 7 enforcement.`;
}

/** The driver-score line: the driver-computed score and the counts it came from, caps disclosed. Since the Wave 2 flip this score gates merging by default; in shadow mode (MUSE_DRIVER_SCORE_SHADOW=on) the incumbent score decides instead. */
function driverScoreLine(driverScore: DriverScore, mode: "gate" | "shadow" = "gate"): string {
	const counts = [
		`${driverScore.openBlockers} blocker`,
		`${driverScore.openMajors} major`,
		`${driverScore.openMinors} minor`,
		`${driverScore.openNits} nit`,
	].join(", ");
	const caps =
		driverScore.caps.length > 0
			? ` Caps applied: ${driverScore.caps.map(safeVerdictText).join("; ")}.`
			: "";
	const decides =
		mode === "shadow"
			? "Shadow mode: the incumbent score above decides merging; this score is recorded only."
			: "This score decides merging (driver-score gate on).";
	return `**Driver score (rubric ${safeVerdictText(driverScore.rubricVersion)}):** ${driverScore.score}/${GREPTILE_MAX_SCORE} - computed from open findings (${counts}).${caps} ${decides}`;
}

/**
 * The five-suite wiring lines (shadow/advisory): panel, TREX,
 * enforcement, calibration, KB feed, plus uplift/substrate notes when
 * they were attempted. Additive section - present only when the
 * driver passes `ciSuites`; legacy paths render no such lines. Every
 * interpolated value is token-sanitised; TREX evidence bodies are the
 * escaped `evidenceComments` output, capped per body.
 */
function ciSuitesLines(info: CiSuitesVerdictInfo): string[] {
	const lines: string[] = [];
	const panelScore =
		info.panel.score === undefined
			? ""
			: ` score ${info.panel.score}/${GREPTILE_MAX_SCORE} complete=${info.panel.panelComplete === true ? "yes" : "no"} gate-eligible=${info.panel.gateEligible === true ? "yes" : "no"};`;
	lines.push(
		`**Panel (shadow):** ${kbToken(info.panel.status)}${panelScore} ${kbToken(info.panel.detail)}.`,
	);
	const trexReproduced =
		info.trex.reproduced === undefined ? "" : ` reproduced=${info.trex.reproduced ? "yes" : "no"};`;
	lines.push(
		`**TREX (shadow):** ${kbToken(info.trex.status)}${trexReproduced} ${kbToken(info.trex.detail)}.`,
	);
	if (info.trex.evidence && info.trex.evidence.length > 0) {
		lines.push("", "**TREX evidence (shadow):**");
		for (const body of info.trex.evidence.slice(0, 3)) {
			lines.push(safeVerdictText(body).slice(0, 500));
		}
		if (info.trex.evidence.length > 3) {
			lines.push(
				`… and ${info.trex.evidence.length - 3} more (full text in .muse-review-artifacts/)`,
			);
		}
	}
	const enforcementStages = info.enforcement.stages
		.map((stage) => `${kbToken(stage.stage)} ${kbToken(stage.mode)}`)
		.join(", ");
	lines.push(`**Enforcement:** ${enforcementStages} (advisory unless a stage reads enforcing).`);
	if (info.enforcement.loadErrors && info.enforcement.loadErrors.length > 0) {
		lines.push(`**Enforcement inputs:** ${info.enforcement.loadErrors.map(kbToken).join("; ")}.`);
	}
	lines.push(
		`**Calibration (shadow):** ${kbToken(info.calibration.status)} - ${kbToken(info.calibration.detail)}.`,
		kbFeedLine(info),
	);
	if (info.uplift.status !== "off") {
		lines.push(`**CI uplift:** ${kbToken(info.uplift.status)} - ${kbToken(info.uplift.detail)}.`);
	}
	if (info.substrate.status !== "off") {
		lines.push(
			`**Substrate session:** ${kbToken(info.substrate.status)} - ${kbToken(info.substrate.detail)}.`,
		);
	}
	return lines;
}

/** The KB-feed line: fed to the panel ember lens, or not fed with its reason. */
function wikiLine(wiki: { pages: readonly string[]; reason?: string }): string {
	return wiki.pages.length > 0
		? `**Codebase wiki:** ${wiki.pages.length} page(s) given to the reviewer: ${wiki.pages.map(kbToken).join(", ")}.`
		: `**Codebase wiki:** not given to the reviewer (${kbToken(wiki.reason ?? "unavailable")}).`;
}

function kbFeedLine(info: CiSuitesVerdictInfo): string {
	return info.kbFed
		? "**KB feed:** fed to the panel ember lens."
		: `**KB feed:** not fed (${kbToken(info.kbReason ?? "unavailable")}).`;
}

/**
 * Builds the verdict comment body from the review rounds and the terminal
 * outcome. Without a ledger (the legacy path), findings raised in earlier
 * rounds and absent from the final round count as addressed, and the final
 * round's findings are the outstanding ones, rendered truncated as before.
 * With a ledger (Greptile-Parity Phase 2), the findings section renders
 * from the records instead: addressed/outstanding come from dispositions,
 * outstanding findings render by id with full titles (no 140-char cut),
 * the driver-computed score is shown next to the incumbent score,
 * and the ledger itself is embedded at the foot of the comment as the
 * durable store. `confidence` renders only when a caller actually has one
 * to report (the muse lane's ReviewResult carries none today) - never a
 * fabricated number.
 */
export function buildVerdictComment(input: {
	rounds: readonly ReviewResult[];
	outcome: VerdictOutcome;
	/** Why the fix loop stopped, when it stopped short of passing. */
	stopNote?: string;
	confidence?: number;
	/** The PR's findings ledger; when present, the findings section renders from it. */
	ledger?: FindingLedger;
	/** The driver-computed score for the final state, when one was computed. */
	driverScore?: DriverScore;
	/** Driver-score gate mode for this run (Wave 2, SPE-47511); defaults to "gate". */
	driverScoreGate?: "gate" | "shadow";
	/**
	 * KB context record for this run (Greptile-Parity Phase 3): the parts a
	 * context pack was requested for, and the pack header read back from
	 * the PR when one is on record. Absent on the legacy path (no file
	 * list): the verdict then carries no KB section at all.
	 */
	kb?: KbVerdictInfo;
	/** Codebase wiki pages the review was given; absent when the feed is off. */
	wiki?: { pages: readonly string[]; reason?: string };
	/**
	 * Security-stage run records for the final round (Greptile-Parity
	 * Phase 4): rendered as the stage line under the driver score. Absent
	 * when no round reconciled (the run failed before any review
	 * completed): the verdict then carries no stage line at all.
	 */
	stages?: readonly StageRun[];
	/**
	 * Five-suite wiring record for this run (panel/TREX/enforcement/
	 * calibration/KB feed, shadow/advisory). Absent on legacy paths:
	 * the verdict then carries no five-suite section at all.
	 */
	ciSuites?: CiSuitesVerdictInfo;
	/**
	 * Review-configuration drift declared by the caller for this run: the
	 * reviewer that graded this PR was resolved from the PR's base branch
	 * because the executing caller's own pin was stale (or the reverse).
	 * Rendered verbatim (sanitised) so a score is never mistaken for one
	 * produced under a different reviewer than the verdict names.
	 */
	configDrift?: string;
	/** The review continuum: its visible trace and hidden log, already rendered. */
	continuum?: readonly string[];
	/** While the fix loop runs: the hidden record a later run resumes from. */
	fixLoopRecord?: string;
	/**
	 * The driver checkout's own HEAD, read by the driver itself. Rendered
	 * on every verdict that carries it, so the reviewer that graded the PR
	 * is declared by the reviewer - not only by the caller's drift note.
	 */
	reviewerSha?: string;
	/**
	 * CP02 reconciliation summary for this PR (VEYRA Wave 2): descriptive
	 * accounting over all attempts/reviews/cost, attached at verdict
	 * finalisation. Absent when no CP02 sources were provided for the run:
	 * the verdict then carries no CP02 section at all. Never a gate input.
	 */
	cp02?: Cp02VerdictInfo;
	/**
	 * Ship-readiness oracle verdict for this PR (feature 25): the one
	 * pre-merge answer combining gate, CI, ledger, budget and binding.
	 * Absent when the caller did not compute it: the verdict then
	 * carries no readiness line. Advisory record; never a gate input.
	 */
	readiness?: ReadinessVerdict;
	/**
	 * The diff-risk route this run applied (feature 24): tier, panel
	 * lenses and round budget, with the risk signals that produced
	 * them. Absent when no diff shape could be read for the run.
	 */
	reviewRoute?: ReviewRoute;
	/** Findings closed by re-adjudication this run (DESIGN §3.3), rendered human-visibly. */
	readjudicated?: readonly Finding[];
	/** Disposition markers ignored this run (DESIGN §4), rendered human-visibly. */
	ignoredMarkers?: readonly { findingId: string; reason: string }[];
	/** Closed notes the reviewer raised again on unchanged code, so not counted. */
	repeatedClosed?: readonly string[];
}): string {
	const rounds = input.rounds;
	const last = rounds.at(-1);
	const score = !last || last.score === null ? "no score" : `${last.score}/${GREPTILE_MAX_SCORE}`;
	const ledger = input.ledger;
	const finalFindings = last?.comments ?? [];
	const finalKeys = new Set(finalFindings.map(findingKey));
	const legacyAddressed = new Set(
		rounds
			.slice(0, -1)
			.flatMap((round) => round.comments)
			.map(findingKey)
			.filter((key) => !finalKeys.has(key)),
	).size;
	const openFindings = ledger ? ledger.findings.filter(isOpenForScoring) : [];
	const addressedCount = ledger
		? ledger.findings.filter((f) => f.disposition.status === "addressed").length
		: legacyAddressed;
	const outstandingCount = ledger ? openFindings.length : finalFindings.length;
	const lines = [
		MUSE_VERDICT_MARKER,
		`## Muse Code Review: ${score}`,
		"",
		[
			`**Score:** ${score}`,
			...(input.confidence === undefined ? [] : [`**Confidence:** ${input.confidence.toFixed(2)}`]),
			`**Rounds:** ${rounds.length}`,
			`**Findings:** ${addressedCount} addressed, ${outstandingCount} outstanding`,
		].join(" · "),
	];
	if (input.driverScore)
		lines.push("", driverScoreLine(input.driverScore, input.driverScoreGate ?? "gate"));
	if (input.configDrift)
		lines.push("", `**Review configuration:** ${safeVerdictText(input.configDrift)}`);
	// The builder validates the shape itself (PR #558, finding F-5): only a
	// clean 40-hex value is ever rendered, whatever the caller passed.
	if (input.reviewerSha && /^[0-9a-f]{40}$/.test(input.reviewerSha))
		lines.push(
			"",
			`**Reviewer:** \`${input.reviewerSha}\` - this driver checkout's own HEAD, read by the driver itself.`,
		);
	if (input.stages && input.stages.length > 0)
		lines.push("", securityStagesLine(input.stages, ledger));
	if (input.kb) lines.push("", kbContextLine(input.kb));
	if (input.wiki) lines.push("", wikiLine(input.wiki));
	if (input.cp02) lines.push("", cp02Line(input.cp02));
	if (input.ciSuites) lines.push("", ...ciSuitesLines(input.ciSuites));
	if (input.readiness) lines.push("", renderReadinessLine(input.readiness));
	if (input.reviewRoute) lines.push("", renderReviewRoute(input.reviewRoute));
	if (input.readjudicated && input.readjudicated.length > 0) {
		lines.push("", "Re-adjudicated this run:");
		for (const finding of input.readjudicated) {
			const evidence = safeVerdictText(finding.disposition.evidence ?? finding.title).slice(0, 500);
			lines.push(
				`- **[${evidenceToken(finding.id)}]** ${evidenceToken(finding.disposition.status)} - ${evidence}`,
			);
		}
	}
	if (input.ignoredMarkers && input.ignoredMarkers.length > 0) {
		for (const marker of input.ignoredMarkers) {
			lines.push(
				"",
				`Disposition marker ignored: ${evidenceToken(marker.findingId)}: ${safeVerdictText(marker.reason)}`,
			);
		}
	}
	if (input.repeatedClosed && input.repeatedClosed.length > 0) {
		lines.push(
			"",
			`Raised again after being closed, on unchanged code, so not counted: ${input.repeatedClosed.map(evidenceToken).join(", ")}.`,
		);
	}
	const confirmed = (ledger?.findings ?? []).filter(
		(f) => f.disposition.status === "addressed" && f.resolution,
	);
	if (confirmed.length > 0) {
		lines.push("", "Closed because the reviewer pointed at the fixing line:");
		for (const finding of confirmed.slice(0, 50)) {
			lines.push(
				`- **[${evidenceToken(finding.id)}]** fixed in \`${evidenceToken(finding.resolution?.path ?? "")}\``,
			);
		}
		if (confirmed.length > 50) lines.push(`- … and ${confirmed.length - 50} more`);
	}
	if (ledger) {
		if (openFindings.length > 0) {
			const located = openFindings.filter((f) => f.location?.path);
			const unlocated = openFindings.filter((f) => !f.location?.path);
			if (located.length > 0) {
				lines.push("", "Outstanding findings:");
				for (const finding of located.slice(0, 50)) lines.push(ledgerFindingLine(finding));
				if (located.length > 50) {
					lines.push(`- … and ${located.length - 50} more (full text in the ledger below)`);
				}
			}
			if (unlocated.length > 0) {
				lines.push("", "Outstanding findings - needs human disposition:");
				for (const finding of unlocated.slice(0, 50)) lines.push(ledgerFindingLine(finding));
				if (unlocated.length > 50) {
					lines.push(`- … and ${unlocated.length - 50} more (full text in the ledger below)`);
				}
			}
		}
		if (openFindings.length > 0) {
			lines.push(...clusterSummaryLines(clusterFindings(openFindings)));
		}
	} else if (finalFindings.length > 0) {
		lines.push("", "Outstanding findings:");
		for (const finding of finalFindings.slice(0, 10)) {
			const where = finding.path
				? `\`${evidenceToken(finding.path)}${finding.line ? `:${finding.line}` : ""}\` - `
				: "";
			const firstLine = safeVerdictText(finding.body).slice(0, 140);
			lines.push(`- ${where}${firstLine}`);
		}
	}
	if (input.stopNote) lines.push("", `**Fix loop:** ${safeVerdictText(input.stopNote)}`);
	const logAt = lines.length;
	lines.push(
		"",
		`**Outcome:** ${outcomeLine(input.outcome)}`,
		"",
		"<sub>One living comment, updated in place after every review by Muse Code Review. The gating artifact is the `Ultrathink Muse Review` check run.</sub>",
	);
	// Only the driver's own blocks may carry the continuum and fix loop markers: the next
	// run restores its state from them. Every other line, PR-influenced text included, is
	// neutralised here in one place before each block goes in.
	for (const [index, line] of lines.entries()) {
		lines[index] = line.replaceAll("review-continuum:", "review-continuum_");
	}
	if (input.continuum && input.continuum.length > 0) {
		lines.splice(logAt, 0, "", ...input.continuum);
	}
	for (const [index, line] of lines.entries()) {
		lines[index] = line.replaceAll(FIX_LOOP_RECORD_MARKER, "muse-fix-loop-record_");
	}
	if (input.fixLoopRecord) lines.push("", input.fixLoopRecord);
	if (ledger) lines.push("", ledgerCommentBlock(ledger));
	return lines.join("\n");
}

/**
 * Reads the current verdict comment's body, for the driver to recover the
 * findings ledger a previous run left there. Fail-open: any `gh` failure or
 * a missing comment returns undefined and the caller starts a fresh ledger.
 */
export function readVerdictCommentBody(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	timeoutMs?: number;
}): string | undefined {
	const run = input.run ?? defaultRun;
	const found = run(
		[
			"gh",
			"api",
			`repos/${input.repo}/issues/${input.prNumber}/comments`,
			"--paginate",
			"--jq",
			`.[] | select(.body | contains("${MUSE_VERDICT_MARKER}")) | select((.user.login == "muse-code-review[bot]") or (.user.login == "github-actions[bot]")) | .body`,
		],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (found.exitCode !== 0) return undefined;
	const body = found.stdout.replace(/\n$/, "");
	return body.length > 0 ? body : undefined;
}

/** One line of a failure message, at most 200 chars. */
function short(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/**
 * Creates the verdict comment, or updates the existing marker comment in
 * place. Fails closed in the postMuseCheck sense: a non-zero `gh api` exit
 * returns ok:false with a one-line error; callers log it and continue (the
 * check run, not this comment, is the gating artifact).
 */
export function upsertVerdictComment(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	body: string;
	timeoutMs?: number;
}): { ok: true; action: "created" | "updated"; id: number } | { ok: false; error: string } {
	const run = input.run ?? defaultRun;
	const opts = { cwd: input.cwd, timeoutMs: input.timeoutMs };
	const found = run(
		[
			"gh",
			"api",
			`repos/${input.repo}/issues/${input.prNumber}/comments`,
			"--paginate",
			"--jq",
			`.[] | select(.body | contains("${MUSE_VERDICT_MARKER}")) | select((.user.login == "muse-code-review[bot]") or (.user.login == "github-actions[bot]")) | .id`,
		],
		opts,
	);
	if (found.exitCode !== 0) {
		return { ok: false, error: short(found.stderr || found.stdout) };
	}
	const existingId = Number(found.stdout.trim().split("\n")[0]);
	const payload = JSON.stringify({ body: input.body });
	if (Number.isInteger(existingId) && existingId > 0) {
		const updated = run(
			[
				"gh",
				"api",
				`repos/${input.repo}/issues/comments/${existingId}`,
				"--method",
				"PATCH",
				"--input",
				"-",
			],
			{ ...opts, stdin: payload },
		);
		if (updated.exitCode !== 0) {
			return { ok: false, error: short(updated.stderr || updated.stdout) };
		}
		return { ok: true, action: "updated", id: existingId };
	}
	const created = run(
		[
			"gh",
			"api",
			`repos/${input.repo}/issues/${input.prNumber}/comments`,
			"--method",
			"POST",
			"--input",
			"-",
			"--jq",
			".id",
		],
		{ ...opts, stdin: payload },
	);
	if (created.exitCode !== 0) {
		return { ok: false, error: short(created.stderr || created.stdout) };
	}
	const createdId = Number(created.stdout.trim());
	if (!Number.isInteger(createdId) || createdId <= 0) {
		return { ok: false, error: short(created.stdout || created.stderr) };
	}
	return { ok: true, action: "created", id: createdId };
}
