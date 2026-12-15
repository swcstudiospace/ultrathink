// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB merge-ping envelope: the canonical thin payload and its HMAC signing
 * core, shared by the sender (`scripts/kb-ping.ts`) and the host receiver
 * (`src/kb/ping-receiver.ts`). Pure, synchronous builders so the golden
 * vectors in `ping-sender.test.ts` are deterministic.
 *
 * Signing string (versioned, DESIGN.md §1):
 *   signed = "v1|" + repo + "|" + mergeSha + "|" + digest
 *   digest = sha256hex( sorted(changedPaths[].path).join("\u0000") ), or the
 *            literal "none" when changedPaths is null/omitted — the signature
 *            stays thin even when the body carries hundreds of paths.
 *   sig    = hmac_sha256(secret, signed) hex, sent as `sha256=<hex>`.
 *
 * Phase 191, KB-42-01.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** One changed path in a ping; `oldPath` is present for renames only. */
export interface PingChangedPath {
	path: string;
	status: "A" | "M" | "D" | "R";
	oldPath?: string;
}

/** The PR reference carried opportunistically from the push payload (§8.3). */
export interface PingPrRef {
	number: number;
	url: string;
}

/** The thin ping body (DESIGN.md §1). `changedPaths: null` means "derive via git". */
export interface PingEnvelope {
	repo: string;
	mergeSha: string;
	baseSha: string;
	changedPaths: PingChangedPath[] | null;
	/** True when the sender capped `changedPaths` at the entry limit (§1). */
	truncated?: boolean;
	pr: PingPrRef | null;
	runId: string;
	ts: number;
	nonce: string;
}

/** Hard body cap enforced on both sides: the ping is thin by contract. */
export const KB_PING_MAX_BODY_BYTES = 32 * 1024;
/** Sender-side cap on changedPaths entries before `truncated` flips on. */
export const KB_PING_MAX_CHANGED_PATHS = 500;
/** Receiver-side freshness window on `ts` (408 beyond). */
export const KB_PING_MAX_SKEW_SECONDS = 300;
/** Signing-scheme version prefix; bump on any envelope layout change. */
export const KB_PING_SCHEME = "v1";
/** Signature header names (sender emits, receiver reads). */
export const KB_PING_SIGNATURE_HEADER = "X-KB-Ping-Signature";
export const KB_PING_TIMESTAMP_HEADER = "X-KB-Ping-Timestamp";
export const KB_PING_NONCE_HEADER = "X-KB-Ping-Nonce";

/**
 * Path-list digest component of the signing string. Sort is by path so the
 * digest is order-insensitive; an absent/empty list signs as the literal
 * "none" (a null-paths ping is a git-derive request, not a zero-change one).
 */
export function kbPingPathsDigest(changedPaths: PingChangedPath[] | null | undefined): string {
	if (!changedPaths || changedPaths.length === 0) return "none";
	const joined = changedPaths
		.map((entry) => entry.path)
		.sort()
		.join("\u0000");
	return createHash("sha256").update(joined, "utf8").digest("hex");
}

/** The canonical string that gets HMAC'd. Only the fields identity rides on. */
export function kbPingSigningString(
	envelope: Pick<PingEnvelope, "repo" | "mergeSha" | "changedPaths">,
): string {
	return `${KB_PING_SCHEME}|${envelope.repo}|${envelope.mergeSha}|${kbPingPathsDigest(envelope.changedPaths)}`;
}

/** HMAC-SHA256 hex of the signing string under `secret`. */
export function kbPingHmacHex(secret: string, signingString: string): string {
	return createHmac("sha256", secret).update(signingString, "utf8").digest("hex");
}

/** Header value for a signature: the GitHub webhook wire format. */
export function kbPingSignatureHeader(secret: string, envelope: PingEnvelope): string {
	return `sha256=${kbPingHmacHex(secret, kbPingSigningString(envelope))}`;
}

/**
 * Constant-time check of `sha256=<hex>` against the envelope under `secret`.
 * Fail closed: missing/malformed inputs return false, never throw — mirrors
 * `verifyWebhookSignature` in `src/github-app/webhook.ts`, but recomputes over
 * the reconstructed signing string (the body may carry capped path lists).
 */
export function kbPingSignatureMatches(input: {
	envelope: Pick<PingEnvelope, "repo" | "mergeSha" | "changedPaths">;
	signature: string | null | undefined;
	secret: string | null | undefined;
}): boolean {
	const { envelope, signature, secret } = input;
	if (!secret || !signature) return false;
	if (!signature.startsWith("sha256=")) return false;
	const hex = signature.slice("sha256=".length);
	if (hex.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(hex)) return false;
	const expected = Buffer.from(kbPingHmacHex(secret, kbPingSigningString(envelope)), "hex");
	const actual = Buffer.from(hex, "hex");
	if (actual.length !== expected.length) return false;
	return timingSafeEqual(actual, expected);
}

/** Shape check for a parsed ping body; the reason string names the field. */
export function kbPingEnvelopeError(envelope: unknown): string | null {
	if (envelope === null || typeof envelope !== "object" || Array.isArray(envelope)) {
		return "body must be a JSON object";
	}
	const value = envelope as Record<string, unknown>;
	if (typeof value.repo !== "string" || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value.repo)) {
		return 'repo must be "org/name"';
	}
	if (typeof value.mergeSha !== "string" || !/^[0-9a-f]{40}$/.test(value.mergeSha)) {
		return "mergeSha must be a 40-hex commit SHA";
	}
	if (typeof value.baseSha !== "string" || !/^[0-9a-f]{40}$/.test(value.baseSha)) {
		return "baseSha must be a 40-hex commit SHA";
	}
	if (value.changedPaths !== null && value.changedPaths !== undefined) {
		if (!Array.isArray(value.changedPaths)) return "changedPaths must be null or an array";
		for (const entry of value.changedPaths) {
			if (entry === null || typeof entry !== "object")
				return "changedPaths entry must be an object";
			const item = entry as Record<string, unknown>;
			if (typeof item.path !== "string" || item.path.length === 0)
				return "changedPaths entry needs a path";
			if (
				item.status !== "A" &&
				item.status !== "M" &&
				item.status !== "D" &&
				item.status !== "R"
			) {
				return "changedPaths entry status must be A|M|D|R";
			}
		}
	}
	if (value.pr !== null && value.pr !== undefined) {
		if (typeof value.pr !== "object") return "pr must be null or an object";
		const pr = value.pr as Record<string, unknown>;
		if (typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0) {
			return "pr.number must be a positive integer";
		}
		if (typeof pr.url !== "string") return "pr.url must be a string";
	}
	if (typeof value.runId !== "string") return "runId must be a string";
	if (typeof value.ts !== "number" || !Number.isFinite(value.ts))
		return "ts must be a unix-seconds number";
	if (typeof value.nonce !== "string" || value.nonce.length === 0 || value.nonce.length > 128) {
		return "nonce must be a short non-empty string";
	}
	return null;
}
