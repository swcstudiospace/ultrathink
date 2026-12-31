// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The machine-readable verdict record (REV-42-04).
 *
 * A review run ends in exactly one of two shapes: a `verdict` (a scored review) or a `no-verdict`
 * (cancelled, uncredentialed, or every leg down). The second is first-class and carries no score,
 * so a consumer can never read "no verdict" as a failing score or as a pass. The module is pure:
 * it builds, validates and serialises; posting and storage live elsewhere.
 */
import { redactSecrets } from "../redact.ts";
import type { FindingDispositionStatus, StageRun } from "./findings.ts";
import type { HierarchyLeg } from "./review-hierarchy.ts";

const VERDICT_ARTIFACT_SCHEMA_VERSION = 1;

const NO_VERDICT_REASONS = ["cancelled", "uncredentialed", "all-legs-down"] as const;
type NoVerdictReason = (typeof NO_VERDICT_REASONS)[number];

const RUN_CONCLUSIONS = ["merged", "armed", "blocked", "failed"] as const;
type RunConclusion = (typeof RUN_CONCLUSIONS)[number];

/** Every disposition the ledger knows, in render order; `satisfies` fails the build if one is added upstream. */
const DISPOSITIONS = {
	open: true,
	addressed: true,
	superseded: true,
	disputed: true,
	waived: true,
	"false-positive": true,
	decided: true,
} satisfies Record<FindingDispositionStatus, true>;
const DISPOSITION_KEYS = Object.keys(DISPOSITIONS) as FindingDispositionStatus[];

const LEGS = {
	muse: true,
	claude: true,
	deepseek: true,
	qwen: true,
	openrouter: true,
} satisfies Record<HierarchyLeg, true>;

const STAGE_STATUSES: readonly StageRun["status"][] = ["ran", "skipped", "failed"];

/** Cap on the free-text reason of a no-verdict, applied after redaction so a cut cannot split a masked secret. */
export const NO_VERDICT_DETAIL_MAX = 500;

type FindingCounts = Record<FindingDispositionStatus, number>;
type ArtifactStage = Pick<StageRun, "stage" | "status">;

interface ArtifactBase {
	schemaVersion: typeof VERDICT_ARTIFACT_SCHEMA_VERSION;
	repo: string;
	pr: number;
	headSha: string;
}

export interface ScoredVerdictArtifact extends ArtifactBase {
	outcome: "verdict";
	/** The driver checkout that graded the PR; null when the driver could not read its own HEAD. */
	reviewerSha: string | null;
	leg: HierarchyLeg;
	reviewerScore: number;
	driverScore: number;
	findingCounts: FindingCounts;
	stages: ArtifactStage[];
	runConclusion: RunConclusion;
}

export interface NoVerdictArtifact extends ArtifactBase {
	outcome: "no-verdict";
	reason: NoVerdictReason;
	detail: string;
}

export type VerdictArtifact = ScoredVerdictArtifact | NoVerdictArtifact;

/** Names the field that failed, so a consumer's error points at the producer's bug. */
export class VerdictArtifactError extends Error {
	readonly field: string;
	constructor(field: string, problem: string) {
		super(`verdict artifact: ${field} ${problem}`);
		this.name = "VerdictArtifactError";
		this.field = field;
	}
}

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function fail(field: string, problem: string): never {
	throw new VerdictArtifactError(field, problem);
}

function checkSha(field: string, value: unknown): string {
	if (typeof value !== "string" || !SHA.test(value)) fail(field, "must be a 40-hex SHA");
	return value;
}

function checkScore(field: string, value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 5)
		fail(field, "must be a number from 0 to 5");
	if (!Number.isInteger(value * 2)) fail(field, "must be a half-point score");
	return value;
}

function checkBase(o: Record<string, unknown>): ArtifactBase {
	if (o.schemaVersion !== VERDICT_ARTIFACT_SCHEMA_VERSION)
		fail("schemaVersion", `must be ${VERDICT_ARTIFACT_SCHEMA_VERSION}`);
	if (typeof o.repo !== "string" || !REPO.test(o.repo)) fail("repo", "must be owner/name");
	if (typeof o.pr !== "number" || !Number.isInteger(o.pr) || o.pr < 1)
		fail("pr", "must be a positive integer");
	return {
		schemaVersion: VERDICT_ARTIFACT_SCHEMA_VERSION,
		repo: o.repo,
		pr: o.pr,
		headSha: checkSha("headSha", o.headSha),
	};
}

function checkCounts(value: unknown): FindingCounts {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		fail("findingCounts", "must be an object");
	const o = value as Record<string, unknown>;
	for (const key of Object.keys(o))
		if (!(key in DISPOSITIONS)) fail(`findingCounts.${key}`, "is not a known disposition");
	const counts = {} as FindingCounts;
	for (const key of DISPOSITION_KEYS) {
		const n = o[key];
		if (typeof n !== "number" || !Number.isInteger(n) || n < 0)
			fail(`findingCounts.${key}`, "must be a non-negative integer");
		counts[key] = n;
	}
	return counts;
}

function checkStages(value: unknown): ArtifactStage[] {
	if (!Array.isArray(value)) fail("stages", "must be an array");
	return value.map((entry, i): ArtifactStage => {
		const s = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
		if (typeof s.stage !== "string" || s.stage === "")
			fail(`stages[${i}].stage`, "must be a non-empty string");
		if (!STAGE_STATUSES.includes(s.status as StageRun["status"]))
			fail(`stages[${i}].status`, `must be one of ${STAGE_STATUSES.join(", ")}`);
		return { stage: s.stage, status: s.status as StageRun["status"] };
	});
}

/** Validates unknown input (a parsed JSON document) and returns it in canonical field order. */
export function parseVerdictArtifact(json: unknown): VerdictArtifact {
	if (typeof json !== "object" || json === null || Array.isArray(json))
		fail("(root)", "must be an object");
	const o = json as Record<string, unknown>;
	const base = checkBase(o);
	if (o.outcome === "no-verdict") {
		if (!NO_VERDICT_REASONS.includes(o.reason as NoVerdictReason))
			fail("reason", `must be one of ${NO_VERDICT_REASONS.join(", ")}`);
		if ("reviewerScore" in o || "driverScore" in o)
			fail("(root)", "a no-verdict must not carry a score");
		if (typeof o.detail !== "string" || o.detail.length > NO_VERDICT_DETAIL_MAX)
			fail("detail", `must be a string of at most ${NO_VERDICT_DETAIL_MAX} characters`);
		return {
			...base,
			outcome: "no-verdict",
			reason: o.reason as NoVerdictReason,
			detail: o.detail,
		};
	}
	if (o.outcome !== "verdict") fail("outcome", "must be 'verdict' or 'no-verdict'");
	const reviewerSha = o.reviewerSha === null ? null : checkSha("reviewerSha", o.reviewerSha);
	if (typeof o.leg !== "string" || !(o.leg in LEGS)) fail("leg", "must be a known hierarchy leg");
	if (!RUN_CONCLUSIONS.includes(o.runConclusion as RunConclusion))
		fail("runConclusion", `must be one of ${RUN_CONCLUSIONS.join(", ")}`);
	return {
		...base,
		outcome: "verdict",
		reviewerSha,
		leg: o.leg as HierarchyLeg,
		reviewerScore: checkScore("reviewerScore", o.reviewerScore),
		driverScore: checkScore("driverScore", o.driverScore),
		findingCounts: checkCounts(o.findingCounts),
		stages: checkStages(o.stages),
		runConclusion: o.runConclusion as RunConclusion,
	};
}

export interface VerdictArtifactInput {
	repo: string;
	pr: number;
	headSha: string;
	reviewerSha: string | null;
	leg: HierarchyLeg;
	reviewerScore: number;
	driverScore: number;
	findingCounts: Partial<FindingCounts>;
	stages: readonly ArtifactStage[];
	runConclusion: RunConclusion;
}

/** Builds a scored verdict; missing dispositions count as zero. Throws a VerdictArtifactError on invalid input. */
export function buildVerdictArtifact(input: VerdictArtifactInput): ScoredVerdictArtifact {
	const counts = {} as FindingCounts;
	for (const key of DISPOSITION_KEYS) counts[key] = input.findingCounts[key] ?? 0;
	return parseVerdictArtifact({
		schemaVersion: VERDICT_ARTIFACT_SCHEMA_VERSION,
		outcome: "verdict",
		repo: input.repo,
		pr: input.pr,
		headSha: input.headSha,
		reviewerSha: input.reviewerSha,
		leg: input.leg,
		reviewerScore: input.reviewerScore,
		driverScore: input.driverScore,
		findingCounts: counts,
		stages: input.stages.map(({ stage, status }) => ({ stage, status })),
		runConclusion: input.runConclusion,
	}) as ScoredVerdictArtifact;
}

export interface NoVerdictInput {
	repo: string;
	pr: number;
	headSha: string;
	reason: NoVerdictReason;
	/** Free text from an error path; redacted, then capped. */
	detail: string;
}

/** Builds a no-verdict. The type has no score field, and `detail` is redacted before the cap. */
export function buildNoVerdictArtifact(input: NoVerdictInput): NoVerdictArtifact {
	return parseVerdictArtifact({
		schemaVersion: VERDICT_ARTIFACT_SCHEMA_VERSION,
		outcome: "no-verdict",
		repo: input.repo,
		pr: input.pr,
		headSha: input.headSha,
		reason: input.reason,
		detail: redactSecrets(input.detail).slice(0, NO_VERDICT_DETAIL_MAX),
	}) as NoVerdictArtifact;
}

/** Stable, canonical JSON: re-parsing fixes key order, so equal artifacts serialise identically. */
export function renderVerdictArtifactJson(artifact: VerdictArtifact): string {
	return JSON.stringify(parseVerdictArtifact(artifact));
}
