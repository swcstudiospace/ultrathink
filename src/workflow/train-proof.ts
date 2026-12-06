// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { createHash } from "node:crypto";

/**
 * Ship proofs in the Stack Release Train format (F5, UT-8): this project's
 * closeout hash, computed over the declared train record, and the pure
 * verification of a joint-root citation against it.
 *
 * The train, as Substrate's SB-6 declares it: each project contributes one
 * closeout hash over { project, milestone, tree hash, CI verdict hash };
 * Substrate Merkle-joins the four projects' hashes with the hourly root,
 * anchors the joint root on Solana devnet (memo-only, roots only), and
 * serves each project an inclusion proof. This module is the contributing
 * project's half: the hash computation, the citation shape SB-6 will serve,
 * and the local verification of a citation. It submits nothing, signs
 * nothing, and reads no key: a closeout with no citation is a dry run, the
 * hash computed and recorded locally until SB-6 and the owner's
 * authorisation make the live leg possible.
 */

/** Canonical JSON: object keys sorted at every depth (the SB-4 discipline, as in src/hitl/bus.ts). */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

const HASH_PATTERN = /^[0-9a-f]{64}$/;

function isHash(value: string): boolean {
	return HASH_PATTERN.test(value);
}

/**
 * One CI receipt as the verdict hash reads it: the verdict-bearing fields
 * only. A receipt's read-time stamp is deliberately excluded, so re-reading
 * the same CI state never changes the verdict hash. Structurally satisfied
 * by `CiReceipt` in src/completion-report.ts.
 */
export interface CiVerdictReceipt {
	number: number;
	state?: string;
	headSha?: string;
	checks: string;
}

/** The train record, field for field as SB-6's intake declares it. */
export interface CloseoutRecord {
	project: string;
	milestone: string;
	/** The git tree hash of the shipped state the closeout covers. */
	treeHash: string;
	/** Digest over the closeout's CI receipts (see {@link ciVerdictHashOf}). */
	ciVerdictHash: string;
}

/** A built closeout: the record plus its train hash. */
export interface Closeout {
	record: CloseoutRecord;
	/** sha256 over the record's canonical JSON: the value contributed to the joint root. */
	closeoutHash: string;
}

/**
 * The CI verdict hash: sha256 over the canonical JSON of the receipts'
 * verdict fields, sorted by PR number, so the order receipts were read in
 * never changes the hash. An empty receipt set hashes as itself: a closeout
 * with no CI receipts says so in its hash, never a fabricated pass.
 */
export function ciVerdictHashOf(receipts: readonly CiVerdictReceipt[]): string {
	const sorted = [...receipts]
		.filter((receipt) => Number.isInteger(receipt.number) && receipt.number > 0)
		.sort((a, b) => a.number - b.number)
		.map((receipt) => ({
			number: receipt.number,
			state: receipt.state ?? "",
			headSha: receipt.headSha ?? "",
			checks: receipt.checks,
		}));
	return sha256Hex(canonicalJson(sorted));
}

/** The closeout hash of a record: sha256 over its canonical JSON. */
export function closeoutHashOf(record: CloseoutRecord): string {
	return sha256Hex(canonicalJson(record));
}

export interface BuildCloseoutInput {
	project: string;
	milestone: string;
	treeHash: string;
	ciReceipts: readonly CiVerdictReceipt[];
}

/**
 * Builds one closeout in the train format. Throws only on a programming
 * error (a blank project, milestone or tree hash): a closeout that cannot
 * name what it covers is never hashed into a plausible-looking value.
 */
export function buildCloseout(input: BuildCloseoutInput): Closeout {
	const project = input.project.trim();
	const milestone = input.milestone.trim();
	const treeHash = input.treeHash.trim();
	if (!project) throw new Error("closeout needs a project");
	if (!milestone) throw new Error("closeout needs a milestone");
	if (!treeHash) throw new Error("closeout needs a tree hash");
	const record: CloseoutRecord = {
		project,
		milestone,
		treeHash,
		ciVerdictHash: ciVerdictHashOf(input.ciReceipts),
	};
	return { record, closeoutHash: closeoutHashOf(record) };
}

/** The joint anchor verification verdict, when the fabric has checked one (the EvidenceVerdict shape). */
interface TrainVerdict {
	ok: boolean;
	at: string;
}

/**
 * One project's citation in the joint root, as SB-6 will serve it: the joint
 * root, this closeout's leaf position in it, the Merkle path from the leaf
 * to the root, and the entry point a verifier starts from.
 */
export interface TrainCitation {
	jointRoot: string;
	/** Zero-based leaf position of this project's closeout hash in the joint tree. */
	position: number;
	/** Sibling hashes from the leaf level up to just below the root, in walk order. */
	inclusionProof: readonly string[];
	/** Where a verifier reads the joint root and this proof (an SB-6 surface, named not fetched). */
	verificationEntryPoint: string;
	/** Present only when the fabric reported a verification of the joint root. */
	verdict?: TrainVerdict;
}

/** A ship proof as presented to `confirmShip`: one closeout, plus its joint citation when the train has one. */
export interface TrainProof {
	closeout: Closeout;
	citation?: TrainCitation;
}

export type InclusionOutcome = { ok: true } | { ok: false; reason: string };

function hashPair(left: string, right: string): string {
	const bytes = Buffer.concat([Buffer.from(left, "hex"), Buffer.from(right, "hex")]);
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Verifies a citation locally: walks the inclusion path from the closeout
 * hash by position parity and compares the result with the cited joint
 * root. A one-leaf tree (position 0, empty path, root equal to the leaf)
 * verifies. A malformed citation fails with the reason named; nothing here
 * trusts the citation's own claim about itself.
 */
export function verifyInclusionProof(
	closeoutHash: string,
	citation: TrainCitation,
): InclusionOutcome {
	if (!isHash(closeoutHash)) return { ok: false, reason: "the closeout hash is not a sha256 hash" };
	if (!isHash(citation.jointRoot))
		return { ok: false, reason: "the joint root is not a sha256 hash" };
	if (!Number.isInteger(citation.position) || citation.position < 0)
		return { ok: false, reason: "the citation position is not a non-negative integer" };
	let current = closeoutHash;
	let position = citation.position;
	for (const sibling of citation.inclusionProof) {
		if (!isHash(sibling))
			return { ok: false, reason: "an inclusion proof step is not a sha256 hash" };
		current = position % 2 === 0 ? hashPair(current, sibling) : hashPair(sibling, current);
		position = Math.floor(position / 2);
	}
	if (current !== citation.jointRoot)
		return {
			ok: false,
			reason: `the inclusion path from the closeout hash reaches ${current}, not the cited joint root ${citation.jointRoot}`,
		};
	return { ok: true };
}

/** The pure assessment of a presented train proof: the loop's `train-proof` guard reads only this. */
export interface TrainProofAssessment {
	/** The presented closeout hash recomputes from the presented record. */
	closeoutHashValid: boolean;
	/** verified: a citation was presented and its path checks out. failed: presented and does not. not-cited: no citation was presented. */
	inclusion: "verified" | "failed" | "not-cited";
	/** Why inclusion failed, when it did. */
	inclusionReason?: string;
	/** The citation carries a joint verdict and it failed. */
	jointVerdictFailed: boolean;
}

/** Assesses a presented proof. Pure: same proof, same assessment. */
export function assessTrainProof(proof: TrainProof): TrainProofAssessment {
	const closeoutHashValid = closeoutHashOf(proof.closeout.record) === proof.closeout.closeoutHash;
	if (proof.citation === undefined) {
		return { closeoutHashValid, inclusion: "not-cited", jointVerdictFailed: false };
	}
	const inclusion = verifyInclusionProof(proof.closeout.closeoutHash, proof.citation);
	return {
		closeoutHashValid,
		inclusion: inclusion.ok ? "verified" : "failed",
		...(inclusion.ok ? {} : { inclusionReason: inclusion.reason }),
		jointVerdictFailed: proof.citation.verdict !== undefined && proof.citation.verdict.ok === false,
	};
}
