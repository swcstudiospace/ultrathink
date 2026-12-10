// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm panel synthesis and signed verdicts (Greptile-Parity Phase 5, SPE-46301).
 *
 * Folds a {@link PanelRun} into one signed verdict: wave-A findings enter
 * the ledger with `panel:<lens>` provenance, adversary refutations zero
 * the findings they prove wrong (false-positive with the counterexample as
 * the reason; a refutation without a counterexample never zeroes), and the
 * rubric driver score is computed over the ledger honestly - missing
 * stages are disclosed, never filled in. The panel replaces the
 * single-reviewer incumbent stage by design, so a verdict whose only
 * missing rubric stage is `incumbent` is `gateEligible`; anything else
 * missing is not. The verdict is HMAC-signed; verification is
 * constant-time and the secret is never stored.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
	computeDriverScore,
	createLedger,
	findingTitle,
	reconcileRound,
	RUBRIC_V2,
	type DriverScore,
	type Finding,
	type RawFinding,
	type StageRun,
} from "../findings.ts";
import { isRecord } from "../../shared.ts";
import { isStageEnforcing, type EnforcementDecision } from "../enforcement.ts";
import { briefHash, type PanelBrief } from "./brief.ts";
import type { PanelRun } from "./waves.ts";
/** Adversary body prefix, matched exactly. */
const REFUTED_PREFIX = "adversary refuted: ";

/** The incumbent stage the panel replaces by design (never synthesized as ran). */
export const PANEL_REPLACED_STAGE = "incumbent";

/** One signed panel verdict: the full recomputable record. */
export interface PanelVerdict {
	briefHash: string;
	repo: string;
	pr: number;
	headSha: string;
	round: number;
	score: DriverScore;
	findings: Finding[];
	stageRuns: StageRun[];
	panelComplete: boolean;
	gateEligible: boolean;
	/** Per-stage enforcement decision recorded at synthesis; `null` when none was supplied. */
	enforcement: EnforcementDecision | null;
	synthesisAt: number;
	signature: string;
}

export type VerdictErrorKind = "bad-secret" | "brief-mismatch" | "bad-signature" | "bad-verdict";

export class VerdictError extends Error {
	constructor(
		readonly kind: VerdictErrorKind,
		detail: string,
	) {
		super(`panel verdict ${kind}: ${detail}`);
	}
}

export interface SynthesizeOptions {
	round?: number;
	now?: number | (() => number);
	secret: string;
	/**
	 * Per-stage enforcement decision (SPE-46313). When supplied, the panel
	 * stage must be `enforcing` for `gateEligible` to hold; when omitted,
	 * the historical gateEligible rule applies unchanged.
	 */
	enforcement?: EnforcementDecision;
}

/** Deterministic JSON: sorted keys at every level, no whitespace. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, field]) => field !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function signVerdictPayload(secret: string, payload: string): string {
	return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

function verdictPayload(unsigned: Omit<PanelVerdict, "signature">): string {
	return canonicalJson({
		briefHash: unsigned.briefHash,
		findings: unsigned.findings,
		gateEligible: unsigned.gateEligible,
		enforcement: unsigned.enforcement ?? null,
		headSha: unsigned.headSha,
		panelComplete: unsigned.panelComplete,
		pr: unsigned.pr,
		repo: unsigned.repo,
		round: unsigned.round,
		score: unsigned.score,
		stageRuns: unsigned.stageRuns,
		synthesisAt: unsigned.synthesisAt,
	});
}

function resolveSynthesisAt(now: number | (() => number) | undefined): number {
	const resolved = typeof now === "function" ? now() : (now ?? Date.now());
	if (typeof resolved !== "number" || !Number.isFinite(resolved)) {
		throw new VerdictError("bad-verdict", "expected a finite synthesis clock");
	}
	return resolved;
}

/**
 * Synthesizes one signed verdict from a panel run. Refuted findings are
 * zeroed only with their counterexample on record; the score is the
 * rubric's own arithmetic over the ledger, recomputable from the verdict.
 */
export function synthesizePanel(
	brief: PanelBrief,
	run: PanelRun,
	options: SynthesizeOptions,
): PanelVerdict {
	if (typeof options.secret !== "string" || options.secret.length < 16) {
		throw new VerdictError("bad-secret", "expected a secret of at least 16 chars");
	}
	if (run.briefHash !== briefHash(brief)) {
		throw new VerdictError("brief-mismatch", "panel run was recorded for another brief");
	}
	const round = options.round ?? 1;
	const ledger = createLedger(brief.repo, brief.pr);
	const evidence: RawFinding[] = run.raws
		.filter((raw) => !raw.provenance.startsWith("adversary"))
		.map((raw) => ({ ...raw, provenance: `panel:${raw.provenance}` }));
	reconcileRound(ledger, evidence, { round, headSha: brief.headSha });
	const byTitle = new Map(ledger.findings.map((finding) => [finding.title, finding]));
	for (const raw of run.raws) {
		if (!raw.provenance.startsWith("adversary") || !raw.body.startsWith(REFUTED_PREFIX)) continue;
		const target = byTitle.get(findingTitle(raw.body.slice(REFUTED_PREFIX.length)));
		if (!target || target.disposition.status !== "open") continue;
		if (typeof raw.evidence !== "string" || raw.evidence.trim().length === 0) continue;
		target.disposition = {
			status: "false-positive",
			round,
			by: "panel:adversary",
			reason: raw.evidence,
		};
		target.roundResolved = round;
	}
	const ranStages = new Set(
		run.stageRuns.filter((stage) => stage.status === "ran").map((stage) => stage.stage),
	);
	const panelComplete = brief.lenses.every((lens) => ranStages.has(lens));
	const score = computeDriverScore(ledger.findings, run.stageRuns);
	const enforcement = options.enforcement ?? null;
	const gateEligible =
		panelComplete &&
		score.missingStages.every((stage) => stage === PANEL_REPLACED_STAGE) &&
		(enforcement === null || isStageEnforcing(enforcement, "panel"));
	const synthesisAt = resolveSynthesisAt(options.now);
	const unsigned = {
		briefHash: run.briefHash,
		repo: brief.repo,
		pr: brief.pr,
		headSha: brief.headSha,
		round,
		score,
		findings: ledger.findings,
		stageRuns: run.stageRuns,
		panelComplete,
		gateEligible,
		enforcement,
		synthesisAt,
	};
	return { ...unsigned, signature: signVerdictPayload(options.secret, verdictPayload(unsigned)) };
}

export interface VerifyVerdictOptions {
	secret: string;
}

/**
 * Verifies a verdict against its brief: identity, signature
 * (constant-time), and recomputed score. Anything unusable throws.
 */
export function verifyVerdict(
	verdict: PanelVerdict,
	brief: PanelBrief,
	options: VerifyVerdictOptions,
): true {
	if (
		typeof verdict !== "object" ||
		verdict === null ||
		typeof verdict.briefHash !== "string" ||
		typeof verdict.signature !== "string" ||
		!Array.isArray(verdict.findings) ||
		!Array.isArray(verdict.stageRuns) ||
		typeof verdict.score !== "object" ||
		verdict.score === null ||
		typeof verdict.score.score !== "number" ||
		!Number.isFinite(verdict.score.score)
	) {
		throw new VerdictError("bad-verdict", "expected a complete verdict record");
	}
	if (verdict.briefHash !== briefHash(brief)) {
		throw new VerdictError("brief-mismatch", "verdict was synthesized for another brief");
	}
	if (typeof options.secret !== "string" || options.secret.length < 16) {
		throw new VerdictError("bad-secret", "expected a secret of at least 16 chars");
	}
	const recordedEnforcement: unknown = verdict.enforcement;
	if (
		recordedEnforcement !== null &&
		recordedEnforcement !== undefined &&
		(!isRecord(recordedEnforcement) || !Array.isArray(recordedEnforcement.stages))
	) {
		throw new VerdictError("bad-verdict", "expected a complete enforcement record");
	}
	const { signature, ...unsigned } = verdict;
	const expected = signVerdictPayload(
		options.secret,
		verdictPayload(unsigned as Omit<PanelVerdict, "signature">),
	);
	const supplied = Buffer.from(signature, "utf8");
	const wanted = Buffer.from(expected, "utf8");
	if (supplied.length !== wanted.length || !timingSafeEqual(supplied, wanted)) {
		throw new VerdictError("bad-signature", "signature does not match");
	}
	const recomputed = computeDriverScore(verdict.findings, verdict.stageRuns);
	if (recomputed.score !== verdict.score.score) {
		throw new VerdictError("bad-verdict", "score does not recompute from the verdict findings");
	}
	return true;
}

/** Rubric stages, for callers that report coverage. */
export const VERDICT_REQUIRED_STAGES: readonly string[] = RUBRIC_V2.requiredStages;
