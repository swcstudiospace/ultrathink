// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Publication closeout manifest (phase 151, Program IV).
 *
 * One versioned manifest per closeout: a deterministic canonical payload
 * (stable JSON of the closeout content) whose SHA-256 is the closeout
 * id. Receipt slots carry the evidence that each publication check was
 * actually performed: combined drift, protected-path attestation,
 * verification edges, pending HTIL, pending closeout intent, and the
 * snapshot-bus publication. A fail-closed gate re-checks every slot
 * against the stored manifest and refuses publication on any finding.
 *
 * Reuse, without altering semantics:
 * - combined drift from `src/track/combined.ts` (`CombinedDriftReport`);
 * - the snapshot bus from `src/workflow/snapshot-bus.ts`
 *   (`snapshotChecksum`, `SnapshotBus`): the closeout id IS the bus
 *   checksum of the canonical payload, so a bus record whose checksum
 *   differs from the closeout id proves different bytes;
 * - the protected-path gate from `src/workflow/protected-paths.ts`:
 *   the manifest writer `closeout` is already allowlisted there;
 * - verification edges from `src/think/edge-review.ts` (`verifyEdges`):
 *   the builder runs it once and the gate re-runs it on the stored
 *   edges, so a tampered `verified` flag cannot pass;
 * - pending HTIL from `src/hitl/types.ts` (`Clarification`): a
 *   blocking clarification with no answer is pending;
 * - pending closeout intent from `src/track/pending.ts`
 *   (`PendingState`): only settled states may close out.
 *
 * Trust boundary: the builder is the only constructor. The gate is
 * defense in depth over serialized manifests (round-tripped through
 * render/parse): it recomputes the canonical payload from the stored
 * fields and refuses any manifest whose bytes no longer hash to their
 * closeout id. Time is caller-supplied (`publishedAt`); nothing here
 * reads a clock, so identical inputs always derive identical ids.
 */

import type { Clarification } from "../hitl/types.ts";
import { verifyEdges } from "../think/edge-review.ts";
import type { ReviewEdgesOptions, VerifiedEdge } from "../think/edge-review.ts";
import type { TypedEdge } from "../think/edge-types.ts";
import {
	ALLOWED_PROTECTED_PATH_WRITERS,
	protectedPathGate,
	ProtectedPathError,
} from "../workflow/protected-paths.ts";
import type { ProtectedPaths } from "../workflow/protected-paths.ts";
import { snapshotChecksum } from "../workflow/snapshot-bus.ts";
import type { SnapshotBus, SnapshotRecord } from "../workflow/snapshot-bus.ts";
import type { CombinedDriftReport } from "./combined.ts";
import type { PendingState } from "./pending.ts";

/** Schema version of the manifest payload. Bump when the hashed content changes shape. */
export const PUBLICATION_MANIFEST_SCHEMA_VERSION = 1;

/** The allowlisted protected-path writer every manifest publishes as. */
export const PUBLICATION_MANIFEST_WRITER = "closeout";

/** The closed set of receipt slots every manifest must fill. */
export const RECEIPT_SLOTS = [
	"combined-drift",
	"protected-paths",
	"verification-edges",
	"htil",
	"closeout-intent",
	"snapshot",
] as const;

/** One named evidence slot in the manifest. */
export type ReceiptSlot = (typeof RECEIPT_SLOTS)[number];

/** The caller-supplied receipts. The `snapshot` slot is derived by the builder (see below). */
export type CallerReceipts = Record<
	"combined-drift" | "protected-paths" | "verification-edges" | "htil" | "closeout-intent",
	string
>;

/** Every slot filled: the five caller receipts plus the derived snapshot receipt. */
export type Receipts = Record<ReceiptSlot, string>;

/**
 * Pending closeout intent states that count as settled: no outstanding
 * invocation (`Idle`), work injected or synced, finished off, handed
 * off, or cancelled. Everything else (`Invoked`, `UpliftPending`,
 * `SwarmGated`, `PlanReady`, `Injecting`, `Failed`, `TimedOut`) blocks
 * closeout: `Failed`/`TimedOut` still need their retry/dismiss surface
 * resolved first.
 */
export const SETTLED_CLOSEOUT_INTENT_STATES: readonly PendingState[] = [
	"Idle",
	"Injected",
	"TODOsSynced",
	"ForceStoppedOrFinishedOff",
	"HandedOff",
	"Cancelled",
];

/** The closeout intent as seen by the manifest: a pending state, optionally with its invocation id. */
export interface CloseoutIntentInput {
	state: PendingState;
	invocationId?: string;
}

/** The claimed protected-path write the manifest publishes to. Verified by the gate, never trusted. */
export interface ProtectedPathAttestationInput {
	writer: string;
	targetPath: string;
}

/** Inputs for one manifest build. The builder records claims; the gate verifies them. */
export interface BuildPublicationManifestInput {
	graphId: string;
	phase?: string;
	/** ISO-8601 closeout time, caller-supplied so the build stays deterministic. */
	publishedAt: string;
	/** The previous closeout id this manifest supersedes, when it replaces one. */
	supersedes?: string;
	combinedDrift: CombinedDriftReport;
	edges: readonly TypedEdge[];
	/** Review options (node ids, waves) for the verification-edge pass. The gate needs the same options. */
	edgeReview?: ReviewEdgesOptions;
	htil: readonly Clarification[];
	closeoutIntent: CloseoutIntentInput;
	protectedPathAttestation: ProtectedPathAttestationInput;
	receipts: CallerReceipts;
}

/** The versioned publication closeout manifest. */
export interface PublicationManifest {
	schemaVersion: typeof PUBLICATION_MANIFEST_SCHEMA_VERSION;
	/** SHA-256 of `canonicalPayload`, as lowercase hex. */
	closeoutId: string;
	/** Stable JSON of the hashed content. Publishing this exact string is what the id attests to. */
	canonicalPayload: string;
	graphId: string;
	phase?: string;
	publishedAt: string;
	supersedes?: string;
	combinedDrift: { clean: boolean; totalFindings: number };
	verificationEdges: VerifiedEdge[];
	htil: { pendingBlocking: string[]; total: number };
	closeoutIntent: { state: PendingState; invocationId?: string };
	protectedPathAttestation: { writer: string; targetPath: string };
	receipts: Receipts;
	/** The snapshot-bus stamp, present once the manifest has been published through the bus. */
	snapshot?: { checksum: string; writer: string; seq: number; graphId: string };
}

/** The hashed content, as the builder derives it and the gate re-derives it. */
interface CanonicalParts {
	graphId: string;
	phase?: string;
	publishedAt: string;
	supersedes?: string;
	combinedDrift: { clean: boolean; totalFindings: number };
	verificationEdges: VerifiedEdge[];
	htil: { pendingBlocking: string[]; total: number };
	closeoutIntent: { state: PendingState; invocationId?: string };
	protectedPathAttestation: { writer: string; targetPath: string };
}

const CLOSEOUT_ID_RE = /^[0-9a-f]{64}$/;

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "null";
	}
	if (Array.isArray(value)) {
		return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	const parts: string[] = [];
	for (const key of Object.keys(record).sort()) {
		const entry = record[key];
		if (entry === undefined) continue;
		parts.push(`${JSON.stringify(key)}:${stableStringify(entry)}`);
	}
	return `{${parts.join(",")}}`;
}

/** The canonical payload for the given content: stable JSON including the schema version. */
function canonicalPayloadFromParts(parts: CanonicalParts): string {
	return stableStringify({
		schemaVersion: PUBLICATION_MANIFEST_SCHEMA_VERSION,
		graphId: parts.graphId,
		phase: parts.phase,
		publishedAt: parts.publishedAt,
		supersedes: parts.supersedes,
		combinedDrift: parts.combinedDrift,
		verificationEdges: parts.verificationEdges,
		htil: parts.htil,
		closeoutIntent: parts.closeoutIntent,
		protectedPathAttestation: parts.protectedPathAttestation,
	});
}


/**
 * The closeout id of a canonical payload: SHA-256 as lowercase hex.
 * This is exactly the snapshot bus checksum of the same bytes, so a
 * bus record for the payload carries the closeout id as its checksum.
 */
export function publicationCloseoutId(canonicalPayload: string): string {
	return snapshotChecksum(canonicalPayload);
}

/**
 * Builds one manifest from its closeout inputs. Deterministic: the
 * same inputs (including `publishedAt`) always derive the same
 * canonical payload and closeout id, regardless of key or edge order
 * in the input. Throws on structurally invalid input (blank graph id,
 * unparseable `publishedAt`, malformed `supersedes`, blank receipt);
 * semantic dirt (drift, unverified edges, pending HTIL/intent,
 * unallowlisted attestation) is recorded for the gate to refuse.
 */
export function buildPublicationManifest(
	input: BuildPublicationManifestInput,
): PublicationManifest {
	if (input.graphId.trim().length === 0) {
		throw new Error("publication manifest requires a non-empty graphId");
	}
	if (Number.isNaN(Date.parse(input.publishedAt))) {
		throw new Error(
			`publication manifest publishedAt is not a valid date: ${input.publishedAt}`,
		);
	}
	if (input.phase !== undefined && input.phase.trim().length === 0) {
		throw new Error("publication manifest phase must be non-empty when given");
	}
	if (input.supersedes !== undefined && !CLOSEOUT_ID_RE.test(input.supersedes)) {
		throw new Error(
			`publication manifest supersedes is not a closeout id: ${input.supersedes}`,
		);
	}
	const missingReceipts = (
		[
			"combined-drift",
			"protected-paths",
			"verification-edges",
			"htil",
			"closeout-intent",
		] as const
	).filter((slot) => input.receipts[slot].trim().length === 0);
	if (missingReceipts.length > 0) {
		throw new Error(
			`publication manifest requires non-empty receipts for: ${missingReceipts.join(", ")}`,
		);
	}
	const pendingBlocking = input.htil
		.filter(
			(clarification) =>
				clarification.blocking &&
				(clarification.answer === undefined || clarification.answer.trim().length === 0),
		)
		.map((clarification) => clarification.id)
		.sort();
	const parts: CanonicalParts = {
		graphId: input.graphId,
		phase: input.phase,
		publishedAt: input.publishedAt,
		supersedes: input.supersedes,
		combinedDrift: {
			clean: input.combinedDrift.clean,
			totalFindings: input.combinedDrift.totalFindings,
		},
		verificationEdges: [...verifyEdges(input.edges, input.edgeReview ?? {})].sort((a, b) =>
			`${a.type} ${a.from} ${a.to}`.localeCompare(`${b.type} ${b.from} ${b.to}`),
		),
		htil: { pendingBlocking, total: input.htil.length },
		closeoutIntent: {
			state: input.closeoutIntent.state,
			invocationId: input.closeoutIntent.invocationId,
		},
		protectedPathAttestation: {
			writer: input.protectedPathAttestation.writer,
			targetPath: input.protectedPathAttestation.targetPath,
		},
	};
	const canonicalPayload = canonicalPayloadFromParts(parts);
	const closeoutId = publicationCloseoutId(canonicalPayload);
	return {
		schemaVersion: PUBLICATION_MANIFEST_SCHEMA_VERSION,
		closeoutId,
		canonicalPayload,
		graphId: parts.graphId,
		phase: parts.phase,
		publishedAt: parts.publishedAt,
		supersedes: parts.supersedes,
		combinedDrift: parts.combinedDrift,
		verificationEdges: parts.verificationEdges,
		htil: parts.htil,
		closeoutIntent: parts.closeoutIntent,
		protectedPathAttestation: parts.protectedPathAttestation,
		// The snapshot receipt is the closeout id itself: the bus checksum
		// of the canonical payload is by construction the same SHA-256.
		receipts: { ...input.receipts, snapshot: closeoutId },
	};
}

/**
 * Integrity check: schema version pinned, canonical payload re-derived
 * from the stored fields matches the stored payload, and the closeout
 * id is the SHA-256 of that payload. Any tampered field fails.
 */
export function verifyPublicationManifest(manifest: PublicationManifest): boolean {
	try {
		if (manifest.schemaVersion !== PUBLICATION_MANIFEST_SCHEMA_VERSION) return false;
		if (!CLOSEOUT_ID_RE.test(manifest.closeoutId)) return false;
		return (
			canonicalPayloadFromParts(manifest) === manifest.canonicalPayload &&
			publicationCloseoutId(manifest.canonicalPayload) === manifest.closeoutId
		);
	} catch {
		return false;
	}
}

/** Renders the manifest envelope as stable JSON. Deterministic for the same manifest. */
export function renderPublicationManifest(manifest: PublicationManifest): string {
	return stableStringify(manifest);
}

/**
 * Parses a rendered manifest back. Shape check only: version pinned,
 * closeout id well-formed, every required section present. Integrity
 * is `verifyPublicationManifest` (and the gate re-checks it); a
 * hand-edited render parses but fails verification.
 */
export function parsePublicationManifest(text: string): PublicationManifest | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const candidate = value as Partial<PublicationManifest>;
	if (candidate.schemaVersion !== PUBLICATION_MANIFEST_SCHEMA_VERSION) return undefined;
	if (typeof candidate.closeoutId !== "string" || !CLOSEOUT_ID_RE.test(candidate.closeoutId)) {
		return undefined;
	}
	if (
		typeof candidate.canonicalPayload !== "string" ||
		candidate.canonicalPayload.length === 0
	) {
		return undefined;
	}
	if (typeof candidate.graphId !== "string" || candidate.graphId.length === 0) return undefined;
	if (typeof candidate.publishedAt !== "string") return undefined;
	if (typeof candidate.combinedDrift !== "object" || candidate.combinedDrift === null) {
		return undefined;
	}
	if (!Array.isArray(candidate.verificationEdges)) return undefined;
	if (typeof candidate.htil !== "object" || candidate.htil === null) return undefined;
	if (typeof candidate.closeoutIntent !== "object" || candidate.closeoutIntent === null) {
		return undefined;
	}
	if (
		typeof candidate.protectedPathAttestation !== "object" ||
		candidate.protectedPathAttestation === null
	) {
		return undefined;
	}
	if (typeof candidate.receipts !== "object" || candidate.receipts === null) return undefined;
	return candidate as PublicationManifest;
}

/** Fail-closed gate codes: every refusal names the check that failed. */
export type PublicationGateCode =
	| "INTEGRITY"
	| "COMBINED_DRIFT"
	| "PROTECTED_PATH"
	| "VERIFICATION_EDGES"
	| "PENDING_HTIL"
	| "PENDING_CLOSEOUT_INTENT"
	| "RECEIPT_MISSING"
	| "SUPERSEDE";

/** One attributed gate finding. */
export interface PublicationGateFinding {
	code: PublicationGateCode;
	detail: string;
}

/** The gate verdict: `ok` only when no finding was raised. */
export interface PublicationGateResult {
	ok: boolean;
	closeoutId: string;
	findings: PublicationGateFinding[];
}

/** Options: the same edge-review options the build used, a gate instance, and known closeout ids for replay checks. */
export interface PublicationGateOptions {
	edgeReview?: ReviewEdgesOptions;
	protectedPaths?: ProtectedPaths;
	knownCloseoutIds?: Iterable<string>;
}

/** Typed refusal carrying every finding that blocked publication. */
export class PublicationGateError extends Error {
	readonly code = "PUBLICATION_GATE";
	readonly findings: PublicationGateFinding[];

	constructor(findings: readonly PublicationGateFinding[]) {
		super(
			`publication gate refused closeout: ${findings.map((finding) => finding.code).join(", ")}`,
		);
		this.name = "PublicationGateError";
		this.findings = [...findings];
	}
}

/**
 * The fail-closed publication gate. Re-checks a (possibly
 * deserialized) manifest against every publication rule: integrity
 * (payload re-derived and re-hashed), clean combined drift,
 * allowlisted protected-path attestation, re-reviewed verification
 * edges (at least one, all verified), no pending blocking HTIL,
 * settled closeout intent, every receipt slot filled (snapshot
 * receipt equal to the closeout id), and sound supersede links (no
 * self-supersede, no replay of an already-published id). Any
 * malformed input, or any throw while evaluating, is an `INTEGRITY`
 * finding: the gate never passes a manifest it cannot fully check.
 */
export function evaluatePublicationGate(
	manifest: PublicationManifest,
	options: PublicationGateOptions = {},
): PublicationGateResult {
	const findings: PublicationGateFinding[] = [];
	const closeoutId = typeof manifest?.closeoutId === "string" ? manifest.closeoutId : "";
	try {
		if (!verifyPublicationManifest(manifest)) {
			findings.push({
				code: "INTEGRITY",
				detail:
					"manifest does not verify: schemaVersion mismatch, canonical payload drift, or closeoutId mismatch",
			});
		}
		if (
			manifest.combinedDrift.clean !== true ||
			manifest.combinedDrift.totalFindings !== 0
		) {
			findings.push({
				code: "COMBINED_DRIFT",
				detail: `combined drift is not clean: ${manifest.combinedDrift.totalFindings} finding(s)`,
			});
		}
		const gate = options.protectedPaths ?? protectedPathGate;
		const attestation = manifest.protectedPathAttestation;
		if (!ALLOWED_PROTECTED_PATH_WRITERS.includes(attestation.writer)) {
			findings.push({
				code: "PROTECTED_PATH",
				detail: `writer ${attestation.writer} is not an allowlisted protected-path writer`,
			});
		}
		if (!gate.isProtectedPath(attestation.targetPath)) {
			findings.push({
				code: "PROTECTED_PATH",
				detail: `target ${attestation.targetPath} is not a protected path`,
			});
		}
		try {
			gate.assertWritable(attestation.targetPath, attestation.writer);
		} catch (error) {
			if (error instanceof ProtectedPathError) {
				findings.push({ code: "PROTECTED_PATH", detail: error.message });
			} else {
				throw error;
			}
		}
		const stored = manifest.verificationEdges;
		if (stored.length === 0) {
			findings.push({
				code: "VERIFICATION_EDGES",
				detail: "manifest carries no verification edges",
			});
		} else {
			const rechecked = verifyEdges(stored, options.edgeReview ?? {});
			const unverified = rechecked.filter((edge) => !edge.verified);
			if (unverified.length > 0) {
				findings.push({
					code: "VERIFICATION_EDGES",
					detail: `verification edges failed re-review: ${unverified
						.map((edge) => `${edge.type} ${edge.from} -> ${edge.to}`)
						.join(", ")}`,
				});
			}
		}
		if (manifest.htil.pendingBlocking.length > 0) {
			findings.push({
				code: "PENDING_HTIL",
				detail: `blocking HTIL still pending: ${manifest.htil.pendingBlocking.join(", ")}`,
			});
		}
		if (!SETTLED_CLOSEOUT_INTENT_STATES.includes(manifest.closeoutIntent.state)) {
			findings.push({
				code: "PENDING_CLOSEOUT_INTENT",
				detail: `closeout intent is not settled: state ${manifest.closeoutIntent.state}`,
			});
		}
		for (const slot of RECEIPT_SLOTS) {
			const receipt = manifest.receipts[slot];
			if (typeof receipt !== "string" || receipt.trim().length === 0) {
				findings.push({
					code: "RECEIPT_MISSING",
					detail: `receipt slot ${slot} is missing or empty`,
				});
			}
		}
		if (
			typeof manifest.receipts.snapshot === "string" &&
			manifest.receipts.snapshot.length > 0 &&
			manifest.receipts.snapshot !== manifest.closeoutId
		) {
			findings.push({
				code: "RECEIPT_MISSING",
				detail: "snapshot receipt does not match the closeout id",
			});
		}
		if (
			manifest.snapshot !== undefined &&
			manifest.snapshot.checksum !== manifest.closeoutId
		) {
			findings.push({
				code: "RECEIPT_MISSING",
				detail: "snapshot stamp checksum does not match the closeout id",
			});
		}
		if (manifest.supersedes !== undefined) {
			if (!CLOSEOUT_ID_RE.test(manifest.supersedes)) {
				findings.push({
					code: "SUPERSEDE",
					detail: `supersedes is not a closeout id: ${manifest.supersedes}`,
				});
			} else if (manifest.supersedes === manifest.closeoutId) {
				findings.push({ code: "SUPERSEDE", detail: "manifest supersedes itself" });
			}
		}
		if (
			options.knownCloseoutIds !== undefined &&
			[...options.knownCloseoutIds].includes(manifest.closeoutId)
		) {
			findings.push({
				code: "SUPERSEDE",
				detail: "closeout id was already published (duplicate/replay)",
			});
		}
	} catch (error) {
		findings.push({
			code: "INTEGRITY",
			detail: `manifest could not be evaluated: ${error instanceof Error ? error.message : String(error)}`,
		});
	}
	return { ok: findings.length === 0, closeoutId, findings };
}

/** Throws a typed `PUBLICATION_GATE` error on any finding; returns normally only for a clean gate. */
export function assertPublicationGate(
	manifest: PublicationManifest,
	options: PublicationGateOptions = {},
): void {
	const result = evaluatePublicationGate(manifest, options);
	if (!result.ok) {
		throw new PublicationGateError(result.findings);
	}
}

/**
 * Stamps a bus record onto a manifest copy. Throws when the record is
 * not this manifest's publication (different graph, or a checksum
 * that is not the closeout id: different bytes).
 */
export function withSnapshotReceipt(
	manifest: PublicationManifest,
	record: SnapshotRecord,
): PublicationManifest {
	if (record.graphId !== manifest.graphId) {
		throw new Error(
			`snapshot record is for graph ${record.graphId}, not ${manifest.graphId}`,
		);
	}
	if (record.checksum !== manifest.closeoutId) {
		throw new Error("snapshot record checksum does not match the closeout id");
	}
	return {
		...manifest,
		snapshot: {
			checksum: record.checksum,
			writer: record.writer,
			seq: record.seq,
			graphId: record.graphId,
		},
	};
}

/**
 * The publication seam: ships the manifest's canonical payload through
 * the snapshot bus as writer `closeout` (allowlisted for protected
 * targets), and asserts the bus stamped it with the closeout id as
 * the checksum. Run `assertPublicationGate` first; this helper only
 * moves bytes, it does not decide publication.
 */
export async function publishPublicationManifest(
	bus: SnapshotBus,
	manifest: PublicationManifest,
	options: { targetPath?: string } = {},
): Promise<SnapshotRecord> {
	const record = await bus.publishSnapshot(manifest.graphId, manifest.canonicalPayload, {
		writer: PUBLICATION_MANIFEST_WRITER,
		targetPath: options.targetPath,
	});
	if (record.checksum !== manifest.closeoutId) {
		throw new Error("snapshot bus checksum does not match the closeout id");
	}
	return record;
}
