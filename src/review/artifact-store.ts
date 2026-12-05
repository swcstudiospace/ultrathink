// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Review-as-data: the artifact store (Program V, Phase 162). Every review is an
 * immutable, retrievable artifact keyed by head SHA, written once per head SHA
 * to `.ultrathink/reviews/<sha>.json` (git-ignored). Each file is the canonical
 * JSON of a `{ version, hash, artifact }` wrapper, where `hash` is the content
 * address `sha256(canonicalJson(artifact))`; re-checking it catches tampering.
 *
 * Pure predicates (`canonicalJson`, `diffHashFor`, `artifactHashFor`,
 * `validateArtifact`, `validateStoredText`, `summarize`) take in-memory values
 * so scripts/validate-reviews.ts and the tests can feed them fixtures; the
 * filesystem helpers (`writeArtifact`, `readArtifact`, `listArtifacts`) only
 * add the `.ultrathink/reviews` directory on top.
 */
import { createHash } from "node:crypto";
import type { ShameScoreResult } from "./shame-score.ts";
import type { ConfidenceScoreResult } from "./confidence-score.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type ReviewVerdict = "pass" | "fail" | "needs-human";

const REVIEW_VERDICTS: readonly ReviewVerdict[] = ["pass", "fail", "needs-human"];

/** One review finding: the message is required, the location is when it is known. */
interface ReviewFinding {
	message: string;
	path?: string;
	line?: number;
	severity?: "info" | "warn" | "error";
	rule?: string;
}

/** The review artifact: one immutable record per reviewed head SHA. `shame` is the optional derived
 * shame score (Phase 164); absent on artifacts written before it existed. */
export interface ReviewArtifact {
	headSha: string;
	baseSha: string;
	diffHash: string;
	score: number;
	confidence: number;
	model: string;
	policyVersion: string;
	promptHash: string;
	findings: ReviewFinding[];
	hitlQuestions: string[];
	verdict: ReviewVerdict;
	at: string;
	/** Derived shame score (0..5, `shame_index.v1`); optional, backward compatible. */
	shame?: ShameScoreResult;
	/** Canonical confidence score (`confidence_score.v1`, Phase 167); optional, backward compatible. */
	confidenceScore?: ConfidenceScoreResult;
}

/** What is on disk: the artifact plus its content address. `version` is the wrapper schema version. */
export interface StoredArtifact {
	version: 1;
	hash: string;
	artifact: ReviewArtifact;
}

/** One row of `list`: the artifact's identity plus the glanceable verdict line. */
export interface ArtifactSummary {
	headSha: string;
	score: number;
	confidence: number;
	verdict: ReviewVerdict;
	at: string;
}

const SHA_RE = /^[0-9a-f]{7,64}$/i;
const HASH_RE = /^[0-9a-f]{64}$/i;

/** The default store directory under a working directory. */
export function reviewsDir(cwd: string): string {
	return join(cwd, ".ultrathink", "reviews");
}

/** Deterministic JSON: object keys sorted recursively, array order preserved. Two objects with the same
 * entries in different key orders produce the same string; tampering with any value changes it. */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortValue);
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			out[key] = sortValue((value as Record<string, unknown>)[key]);
		}
		return out;
	}
	return value;
}

/** `sha256` of a string as lowercase hex. */
function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The diff's content hash: the same diff text always yields the same diffHash. */
export function diffHashFor(diff: string): string {
	return sha256Hex(diff);
}

/** The prompt's content hash. */
export function promptHashFor(prompt: string): string {
	return sha256Hex(prompt);
}

/** The artifact's content address; also the `hash` field of its stored wrapper. */
export function artifactHashFor(artifact: ReviewArtifact): string {
	return sha256Hex(canonicalJson(artifact));
}

/** The stored wrapper for an artifact, ready to serialise. */
export function wrapArtifact(artifact: ReviewArtifact): StoredArtifact {
	return { version: 1, hash: artifactHashFor(artifact), artifact };
}

/** The exact bytes written to `<sha>.json`: canonical JSON of the wrapper plus a trailing newline. */
export function serializeStored(stored: StoredArtifact): string {
	return `${canonicalJson(stored)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Schema validation for one artifact. Every failure names the field; an empty
 * array means the value is a valid artifact. Unknown extra fields are ignored
 * so the wrapper can grow without invalidating old artifacts it cannot see.
 */
export function validateArtifact(value: unknown): string[] {
	if (!isRecord(value)) return ["artifact: not an object"];
	const failures: string[] = [];

	const sha = (field: string, v: unknown): void => {
		if (typeof v !== "string" || !SHA_RE.test(v)) failures.push(`${field}: not a commit SHA`);
	};
	sha("headSha", value.headSha);
	sha("baseSha", value.baseSha);
	const hash = (field: string, v: unknown): void => {
		if (typeof v !== "string" || !HASH_RE.test(v))
			failures.push(`${field}: not a sha256 hex digest`);
	};
	hash("diffHash", value.diffHash);
	hash("promptHash", value.promptHash);

	if (
		typeof value.score !== "number" ||
		!Number.isFinite(value.score) ||
		value.score < 0 ||
		value.score > 100
	) {
		failures.push("score: not a number in 0..100");
	}
	if (
		typeof value.confidence !== "number" ||
		!Number.isFinite(value.confidence) ||
		value.confidence < 0 ||
		value.confidence > 1
	) {
		failures.push("confidence: not a number in 0..1");
	}
	for (const field of ["model", "policyVersion"] as const) {
		if (typeof value[field] !== "string" || value[field].trim().length === 0) {
			failures.push(`${field}: empty`);
		}
	}
	if (
		typeof value.verdict !== "string" ||
		!REVIEW_VERDICTS.includes(value.verdict as ReviewVerdict)
	) {
		failures.push(`verdict: not one of ${REVIEW_VERDICTS.join("|")}`);
	}
	if (typeof value.at !== "string" || Number.isNaN(Date.parse(value.at))) {
		failures.push("at: not a parseable date");
	}
	if (!Array.isArray(value.findings)) {
		failures.push("findings: not an array");
	} else {
		value.findings.forEach((f, i) => {
			if (!isRecord(f)) failures.push(`findings[${i}]: not an object`);
			else if (typeof f.message !== "string" || f.message.trim().length === 0) {
				failures.push(`findings[${i}].message: empty`);
			}
		});
	}
	if (
		!Array.isArray(value.hitlQuestions) ||
		value.hitlQuestions.some((q) => typeof q !== "string")
	) {
		failures.push("hitlQuestions: not an array of strings");
	}
	if (value.shame !== undefined) {
		if (!isRecord(value.shame)) failures.push("shame: not an object");
		else {
			if (value.shame.version !== "shame_index.v1")
				failures.push("shame.version: not shame_index.v1");
			if (
				typeof value.shame.score !== "number" ||
				!Number.isFinite(value.shame.score) ||
				value.shame.score < 0 ||
				value.shame.score > 5
			) {
				failures.push("shame.score: not a number in 0..5");
			}
		}
	}
	if (value.confidenceScore !== undefined) {
		if (!isRecord(value.confidenceScore)) failures.push("confidenceScore: not an object");
		else {
			if (value.confidenceScore.version !== "confidence_score.v1")
				failures.push("confidenceScore.version: not confidence_score.v1");
			if (
				typeof value.confidenceScore.score !== "number" ||
				!Number.isFinite(value.confidenceScore.score) ||
				value.confidenceScore.score < 0 ||
				value.confidenceScore.score > 5
			) {
				failures.push("confidenceScore.score: not a number in 0..5");
			}
			if (typeof value.confidenceScore.isFive !== "boolean")
				failures.push("confidenceScore.isFive: not a boolean");
		}
	}
	return failures;
}

/**
 * Validate one stored file's text: it must parse, match the wrapper schema, and
 * its `hash` must equal the recomputed content address of the artifact -- which
 * is what makes any tampering with the artifact fail validation. Failures name
 * the field (or `hash` for a content-address mismatch).
 */
export function validateStoredText(text: string): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return ["file: not valid JSON"];
	}
	if (!isRecord(parsed)) return ["file: not an object"];
	const failures: string[] = [];
	if (parsed.version !== 1) failures.push("version: not 1");
	if (typeof parsed.hash !== "string" || !HASH_RE.test(parsed.hash)) {
		failures.push("hash: not a sha256 hex digest");
	}
	failures.push(...validateArtifact(parsed.artifact));
	if (failures.length === 0 && isRecord(parsed.artifact)) {
		const expected = artifactHashFor(parsed.artifact as unknown as ReviewArtifact);
		if (parsed.hash !== expected)
			failures.push("hash: content address mismatch (artifact tampered?)");
	}
	return failures;
}

/** Parse stored file text into its artifact; throws an Error naming every validation failure. */
export function parseStoredText(text: string): ReviewArtifact {
	const failures = validateStoredText(text);
	if (failures.length > 0) throw new Error(`invalid review artifact: ${failures.join("; ")}`);
	return (JSON.parse(text) as StoredArtifact).artifact;
}

/** The glanceable row for one artifact. */
function summarize(artifact: ReviewArtifact): ArtifactSummary {
	return {
		headSha: artifact.headSha,
		score: artifact.score,
		confidence: artifact.confidence,
		verdict: artifact.verdict,
		at: artifact.at,
	};
}

export type WriteResult =
	| { written: true; hash: string; path: string }
	| { written: false; hash: string; path: string };

/**
 * Write an artifact once per head SHA: the file is created with the `wx` flag so
 * a second write for the same head SHA never overwrites the first, even when the
 * new artifact differs. Returns the existing file's hash when already present.
 */
export function writeArtifact(dir: string, artifact: ReviewArtifact): WriteResult {
	const failures = validateArtifact(artifact);
	if (failures.length > 0) throw new Error(`invalid review artifact: ${failures.join("; ")}`);
	mkdirSync(dir, { recursive: true });
	const stored = wrapArtifact(artifact);
	const path = join(dir, `${artifact.headSha}.json`);
	try {
		writeFileSync(path, serializeStored(stored), { flag: "wx" });
		return { written: true, hash: stored.hash, path };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		return { written: false, hash: stored.hash, path };
	}
}

/** Read and validate the artifact for one head SHA. Throws when missing or invalid. */
export function readArtifact(dir: string, headSha: string): ReviewArtifact {
	const path = join(dir, `${headSha}.json`);
	if (!existsSync(path)) throw new Error(`no review artifact for ${headSha}`);
	return parseStoredText(readFileSync(path, "utf8"));
}

/**
 * Every artifact in the store, newest first by `at`. Files that fail validation
 * are skipped (the validator script is what names them); a missing directory
 * lists as empty.
 */
export function listArtifacts(dir: string): ArtifactSummary[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => {
			try {
				return parseStoredText(readFileSync(join(dir, name), "utf8"));
			} catch {
				return undefined;
			}
		})
		.filter((a): a is ReviewArtifact => a !== undefined)
		.map(summarize)
		.sort((a, b) => b.at.localeCompare(a.at));
}
