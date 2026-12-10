// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm review panel: brief validation and signed lens assignments
 * (Greptile-Parity Phase 5, SPE-46299).
 *
 * A {@link PanelBrief} is the single validated work order for one panel
 * review of one PR head. Lenses never execute from an unvalidated brief:
 * every lens assignment is HMAC-signed over the brief hash, the lens, the
 * worker, and the expiry, and verification is constant-time. Secrets are
 * passed per call and never stored. Expiry is clock-injected (the
 * `src/swarm/lease.ts` pattern), so every path is deterministic in tests.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { RiskTier } from "../../review/policy.ts";

/** The five panel lenses, fixed by the Phase 5 HITL decision (full panel). */
export const PANEL_LENSES = ["ember", "claude", "security", "kb-context", "adversary"] as const;
export type PanelLens = (typeof PANEL_LENSES)[number];

/** Default lens-lease duration when none is requested: 10 minutes. */
export const DEFAULT_ASSIGNMENT_LEASE_MS = 10 * 60 * 1000;

/** Injected clock: epoch milliseconds, evaluated per call. */
type PanelClock = () => number;
/** Unvalidated input at the trust boundary. */
export interface PanelBriefInput {
	repo?: unknown;
	pr?: unknown;
	headSha?: unknown;
	base?: unknown;
	tier?: unknown;
	lenses?: unknown;
	perPrTokenCeiling?: unknown;
	runId?: unknown;
}

/** One validated panel work order. */
export interface PanelBrief {
	repo: string;
	pr: number;
	headSha: string;
	base: string;
	tier: RiskTier;
	lenses: readonly PanelLens[];
	perPrTokenCeiling: number;
	runId: string;
}

export type PanelBriefErrorKind =
	| "bad-input"
	| "bad-repo"
	| "bad-pr"
	| "bad-head-sha"
	| "bad-base"
	| "bad-tier"
	| "bad-lenses"
	| "bad-ceiling"
	| "bad-run-id";

export class PanelBriefError extends Error {
	constructor(
		readonly kind: PanelBriefErrorKind,
		detail: string,
	) {
		super(`panel brief ${kind}: ${detail}`);
	}
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEX40_PATTERN = /^[0-9a-f]{40}$/i;
const TIERS: readonly RiskTier[] = ["T0", "T1", "T2", "T3"];

function isPanelLens(value: unknown): value is PanelLens {
	return typeof value === "string" && (PANEL_LENSES as readonly string[]).includes(value);
}

/**
 * Validates an untrusted brief input. Returns the brief, or throws the
 * first {@link PanelBriefError} found (field order is stable, so callers
 * get a deterministic error per input).
 */
export function parsePanelBrief(input: PanelBriefInput): PanelBrief {
	if (typeof input !== "object" || input === null) {
		throw new PanelBriefError("bad-input", "expected a brief object");
	}
	if (typeof input.repo !== "string" || !REPO_PATTERN.test(input.repo)) {
		throw new PanelBriefError("bad-repo", "expected owner/name");
	}
	if (typeof input.pr !== "number" || !Number.isInteger(input.pr) || input.pr <= 0) {
		throw new PanelBriefError("bad-pr", "expected a positive integer PR number");
	}
	if (typeof input.headSha !== "string" || !HEX40_PATTERN.test(input.headSha)) {
		throw new PanelBriefError("bad-head-sha", "expected a 40-hex commit sha");
	}
	if (typeof input.base !== "string" || input.base.length === 0 || input.base.length > 255) {
		throw new PanelBriefError("bad-base", "expected a non-empty base ref (<=255 chars)");
	}
	if (typeof input.tier !== "string" || !(TIERS as readonly string[]).includes(input.tier)) {
		throw new PanelBriefError("bad-tier", "expected one of T0 T1 T2 T3");
	}
	if (
		!Array.isArray(input.lenses) ||
		input.lenses.length === 0 ||
		input.lenses.length > PANEL_LENSES.length
	) {
		throw new PanelBriefError("bad-lenses", `expected 1..${PANEL_LENSES.length} lenses`);
	}
	const seen = new Set<string>();
	for (const lens of input.lenses) {
		if (!isPanelLens(lens) || seen.has(lens)) {
			throw new PanelBriefError("bad-lenses", "expected unique known lenses");
		}
		seen.add(lens);
	}
	if (
		typeof input.perPrTokenCeiling !== "number" ||
		!Number.isInteger(input.perPrTokenCeiling) ||
		input.perPrTokenCeiling <= 0
	) {
		throw new PanelBriefError("bad-ceiling", "expected a positive integer token ceiling");
	}
	if (typeof input.runId !== "string" || input.runId.length === 0) {
		throw new PanelBriefError("bad-run-id", "expected a non-empty run id");
	}
	return {
		repo: input.repo,
		pr: input.pr,
		headSha: input.headSha.toLowerCase(),
		base: input.base,
		tier: input.tier as RiskTier,
		lenses: [...seen] as PanelLens[],
		perPrTokenCeiling: input.perPrTokenCeiling,
		runId: input.runId,
	};
}

/** Canonical JSON for hashing and signing: sorted keys, no whitespace. */
export function canonicalBrief(brief: PanelBrief): string {
	return JSON.stringify({
		base: brief.base,
		headSha: brief.headSha,
		lenses: [...brief.lenses].sort(),
		perPrTokenCeiling: brief.perPrTokenCeiling,
		pr: brief.pr,
		repo: brief.repo,
		runId: brief.runId,
		tier: brief.tier,
	});
}

/** The brief identity every assignment binds to. */
export function briefHash(brief: PanelBrief): string {
	return createHash("sha256").update(canonicalBrief(brief), "utf8").digest("hex");
}

/** One signed lens assignment: the only credential a lens worker presents. */
export interface LensAssignment {
	briefHash: string;
	lens: PanelLens;
	workerId: string;
	issuedAt: number;
	expiresAt: number;
	signature: string;
}

export type AssignmentErrorKind =
	| "unknown-lens"
	| "bad-worker"
	| "bad-secret"
	| "bad-lease"
	| "bad-clock"
	| "bad-assignment"
	| "brief-mismatch"
	| "bad-signature"
	| "expired";

export class AssignmentError extends Error {
	constructor(
		readonly kind: AssignmentErrorKind,
		detail: string,
	) {
		super(`lens assignment ${kind}: ${detail}`);
	}
}

export interface IssueAssignmentOptions {
	leaseMs?: number;
	now?: number | PanelClock;
}

function resolveNow(now: number | PanelClock | undefined): number {
	if (typeof now === "function") return now();
	return now ?? Date.now();
}
function resolveCheckedNow(
	now: number | PanelClock | undefined,
	where: "issue" | "verify",
): number {
	const resolved = resolveNow(now);
	if (typeof resolved !== "number" || !Number.isFinite(resolved)) {
		throw new AssignmentError("bad-clock", `expected a finite clock at ${where}`);
	}
	return resolved;
}

function signPayload(secret: string, payload: string): string {
	return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

function assignmentPayload(assignment: Omit<LensAssignment, "signature">): string {
	return [
		assignment.briefHash,
		assignment.lens,
		assignment.workerId,
		assignment.issuedAt,
		assignment.expiresAt,
	].join("\n");
}

/**
 * Signs a lens assignment for one worker on one validated brief. The lens
 * must be part of the brief; the secret is used once and never stored.
 */
export function issueAssignment(
	brief: PanelBrief,
	lens: PanelLens,
	workerId: string,
	secret: string,
	options: IssueAssignmentOptions = {},
): LensAssignment {
	if (!brief.lenses.includes(lens)) {
		throw new AssignmentError("unknown-lens", `${lens} is not on this brief`);
	}
	if (typeof workerId !== "string" || workerId.length === 0 || workerId.length > 128) {
		throw new AssignmentError("bad-worker", "expected a non-empty worker id (<=128 chars)");
	}
	if (typeof secret !== "string" || secret.length < 16) {
		throw new AssignmentError("bad-secret", "expected a secret of at least 16 chars");
	}
	const leaseMs = options.leaseMs ?? DEFAULT_ASSIGNMENT_LEASE_MS;
	if (typeof leaseMs !== "number" || !Number.isFinite(leaseMs) || leaseMs <= 0) {
		throw new AssignmentError("bad-lease", "expected a finite leaseMs > 0");
	}
	const issuedAt = resolveCheckedNow(options.now, "issue");
	const unsigned = {
		briefHash: briefHash(brief),
		lens,
		workerId,
		issuedAt,
		expiresAt: issuedAt + leaseMs,
	};
	return { ...unsigned, signature: signPayload(secret, assignmentPayload(unsigned)) };
}

export interface VerifyAssignmentOptions {
	now?: number | PanelClock;
}

/**
 * Verifies an assignment against its brief and secret. Returns true, or
 * throws the first {@link AssignmentError}: wrong brief, forged signature
 * (constant-time compare), or expiry. A failed verification leaves nothing
 * behind; the caller simply never runs the lens.
 */
export function verifyAssignment(
	assignment: LensAssignment,
	brief: PanelBrief,
	secret: string,
	options: VerifyAssignmentOptions = {},
): true {
	if (
		typeof assignment !== "object" ||
		assignment === null ||
		typeof assignment.briefHash !== "string" ||
		typeof assignment.lens !== "string" ||
		typeof assignment.workerId !== "string" ||
		typeof assignment.signature !== "string" ||
		typeof assignment.issuedAt !== "number" ||
		!Number.isFinite(assignment.issuedAt) ||
		typeof assignment.expiresAt !== "number" ||
		!Number.isFinite(assignment.expiresAt)
	) {
		throw new AssignmentError("bad-assignment", "expected a complete assignment record");
	}
	if (assignment.briefHash !== briefHash(brief)) {
		throw new AssignmentError("brief-mismatch", "assignment was issued for another brief");
	}
	if (!brief.lenses.includes(assignment.lens as PanelLens)) {
		throw new AssignmentError("unknown-lens", `${assignment.lens} is not on this brief`);
	}
	if (typeof secret !== "string" || secret.length < 16) {
		throw new AssignmentError("bad-secret", "expected a secret of at least 16 chars");
	}
	const expected = signPayload(secret, assignmentPayload(assignment));
	const supplied = Buffer.from(assignment.signature, "utf8");
	const wanted = Buffer.from(expected, "utf8");
	if (supplied.length !== wanted.length || !timingSafeEqual(supplied, wanted)) {
		throw new AssignmentError("bad-signature", "signature does not match");
	}
	if (resolveCheckedNow(options.now, "verify") >= assignment.expiresAt) {
		throw new AssignmentError("expired", "assignment lease has expired");
	}
	return true;
}
