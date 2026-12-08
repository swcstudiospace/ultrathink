// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB context interop (Greptile-Parity Phase 3, SPE-46288/SPE-46289): the
 * contract between the CI driver and the review host for Substrate context
 * packs - the Greptile-KB shape (per-part documentation, a connection map,
 * a running bug/risk list) served from the estate's own knowledge base.
 *
 * The transport constraint is the one the work-order marker already lives
 * under (src/ship/muse-work-order.ts): the driver runs on a GitHub runner
 * and cannot reach the VPS, so it only MARKS. Three artefacts carry the
 * interop, all of them on the PR itself:
 *
 *   1. The REQUEST: one HTML-comment marker in the verdict check run's
 *      output text, naming the repo, PR, head and the parts the diff
 *      touches (derived from the PR's file list by deriveKbParts):
 *
 *        <!-- muse:kb-request:v1 { ... } -->
 *
 *      The review host receives the check as a `check_run` webhook - the
 *      surface it already consumes - and assembles the pack against the
 *      Substrate MCP surface on the VPS (services/review-app/kb-packs.ts
 *      is the contract twin of this module; both sides pin the same test
 *      vectors).
 *
 *   2. The PACK: one living PR comment posted by the host, headed by a
 *      machine-readable header block (as-of instant, corpus state, and a
 *      per-part coverage record):
 *
 *        <!-- muse:kb-pack-header:v1 { ... } -->
 *
 *      The pack is assembled at webhook time from the KB's CURRENT state -
 *      query-at-review-time by construction, never a snapshot the driver
 *      carries. Coverage is stated per part and per source; a part no
 *      source answers for is recorded as "none", never papered over with
 *      plausible text.
 *
 *   3. The RECORD: the driver reads the pack header back at the start of
 *      its next run (fail-open, like the findings ledger it also recovers
 *      from the PR) and renders it in the verdict comment's KB section, so
 *      every review states what KB context existed for it.
 *
 * Posture (Phase 3, deliberate): the pack is RECORDED, not fed. The
 * reviewer child's prompt is unchanged - feeding unmeasured context into
 * the estate's only gate, mid-calibration, would confound the Phase 7
 * ablation that decides feeding on evidence. Findings raised while a pack
 * was on record carry `kbPackPresent` in the ledger: co-presence, not
 * causation. The feeding decision belongs to Phase 7, with the pack
 * quality numbers this phase's dossier produces.
 */
import { defaultRun } from "./run.ts";
import type { Run } from "./types.ts";

/** One part of a repo the diff touches: a path prefix and the changed files under it. */
export interface KbPartRequest {
	part: string;
	files: string[];
}

/** The KB context request the driver marks on its verdict check (the host adds assembly state). */
export interface KbContextRequest {
	/** owner/repo */
	repo: string;
	ref: { kind: "pull_request"; number: number };
	/** Head SHA at emission; the host assembles against this head's parts. */
	head_sha: string;
	parts: KbPartRequest[];
	/** Parts dropped by the cap in deriveKbParts, when any were. */
	omitted_parts?: number;
	/** Files dropped by the per-part cap within retained parts, when any were. */
	omitted_files?: number;
}

/** Marker framing: one HTML comment, prefix + JSON + ` -->`. */
const KB_REQUEST_MARKER_PREFIX = "<!-- muse:kb-request:v1 ";
const KB_REQUEST_MARKER_SUFFIX = " -->";

/** Renders the marker line for one request. The JSON is compact and key-ordered by construction. */
export function buildKbRequestMarker(request: KbContextRequest): string {
	// Escape both HTML comment end tags (`-->` and `--!>`) in the JSON so
	// a file name containing one cannot early-terminate the marker;
	// JSON.parse decodes the \u003e escapes back losslessly (the same
	// discipline as the work-order marker).
	const json = JSON.stringify(request).replace(/--!?>/g, (end) => `${end.slice(0, -1)}\\u003e`);
	return `${KB_REQUEST_MARKER_PREFIX}${json}${KB_REQUEST_MARKER_SUFFIX}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses the first well-formed KB request marker out of a text (check
 * output, comment). Malformed or foreign text is undefined, never a guess:
 * every field the host acts on is type-checked before the request is
 * returned. Contract twin of the parser in services/review-app/kb-packs.ts.
 */
export function parseKbRequestMarker(text: string): KbContextRequest | undefined {
	const start = text.indexOf(KB_REQUEST_MARKER_PREFIX);
	if (start < 0) return undefined;
	const jsonStart = start + KB_REQUEST_MARKER_PREFIX.length;
	let parsed: unknown;
	let searchFrom = jsonStart;
	while (true) {
		const end = text.indexOf(KB_REQUEST_MARKER_SUFFIX, searchFrom);
		if (end < 0) return undefined;
		try {
			parsed = JSON.parse(text.slice(jsonStart, end));
			break;
		} catch {
			// The suffix occurred inside the JSON payload: try the next one.
			searchFrom = end + KB_REQUEST_MARKER_SUFFIX.length;
		}
	}
	if (!isRecord(parsed)) return undefined;
	if (typeof parsed.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(parsed.repo)) return undefined;
	const ref = parsed.ref;
	if (!isRecord(ref) || ref.kind !== "pull_request") return undefined;
	if (typeof ref.number !== "number" || !Number.isInteger(ref.number) || ref.number <= 0) {
		return undefined;
	}
	if (typeof parsed.head_sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(parsed.head_sha)) {
		return undefined;
	}
	if (!Array.isArray(parsed.parts) || parsed.parts.length === 0) return undefined;
	const parts: KbPartRequest[] = [];
	for (const raw of parsed.parts) {
		if (!isRecord(raw)) return undefined;
		if (typeof raw.part !== "string" || raw.part.length === 0) return undefined;
		if (
			!Array.isArray(raw.files) ||
			raw.files.length === 0 ||
			raw.files.some((f) => typeof f !== "string" || f.length === 0)
		) {
			return undefined;
		}
		parts.push({ part: raw.part, files: raw.files as string[] });
	}
	return {
		repo: parsed.repo,
		ref: { kind: "pull_request", number: ref.number },
		head_sha: parsed.head_sha,
		parts,
		...(typeof parsed.omitted_parts === "number" &&
		Number.isInteger(parsed.omitted_parts) &&
		parsed.omitted_parts > 0
			? { omitted_parts: parsed.omitted_parts }
			: {}),
		...(typeof parsed.omitted_files === "number" &&
		Number.isInteger(parsed.omitted_files) &&
		parsed.omitted_files > 0
			? { omitted_files: parsed.omitted_files }
			: {}),
	};
}

/** Bounds so a pack request stays a small marker on the check, never a payload dump. */
export const KB_MAX_PARTS = 12;
export const KB_MAX_FILES_PER_PART = 25;

/**
 * Derives the parts a PR touches from its changed-file list. A part is a
 * directory prefix: the file's directory, capped at two segments
 * (`src/ship`, `packages/mcp-server`, `apps/Autonogrammer.Web`), the first
 * segment alone for a file one directory deep (`src`), or `(repo root)`
 * for top-level files. Two segments is the package/module granularity the
 * KB's documents are organised by; the file names ride along so the host
 * can aim its queries at the exact files. Deterministic by construction
 * (parts ordered by file count, then name; files sorted), and capped -
 * the omitted count is recorded on the request, never silently dropped.
 */
function partOf(file: string): string | undefined {
	const segments = file.split("/").filter((s) => s.length > 0);
	if (segments.length === 0) return undefined;
	if (segments.length === 1) return "(repo root)";
	return segments.slice(0, Math.min(2, segments.length - 1)).join("/");
}

export function deriveKbParts(files: readonly string[]): KbPartRequest[] {
	const parts = sortedKbPartFiles(files);
	return parts.slice(0, KB_MAX_PARTS).map((entry) => ({
		part: entry.part,
		files: entry.files.slice(0, KB_MAX_FILES_PER_PART),
	}));
}

function sortedKbPartFiles(files: readonly string[]): KbPartRequest[] {
	const byPart = new Map<string, string[]>();
	for (const file of files) {
		const part = partOf(file);
		if (part === undefined) continue;
		const list = byPart.get(part) ?? [];
		list.push(file);
		byPart.set(part, list);
	}
	return [...byPart.entries()]
		.map(([part, list]) => ({ part, files: [...new Set(list)].sort() }))
		.sort((a, b) => b.files.length - a.files.length || a.part.localeCompare(b.part));
}

/** Files deriveKbParts dropped by the per-part cap within retained parts, for the request's omitted_files record. */
export function countKbOmittedFiles(files: readonly string[]): number {
	const parts = sortedKbPartFiles(files).slice(0, KB_MAX_PARTS);
	let omitted = 0;
	for (const entry of parts) omitted += Math.max(0, entry.files.length - KB_MAX_FILES_PER_PART);
	return omitted;
}

/** Parts deriveKbParts dropped by the cap, for the request's omitted_parts record. */
export function countKbParts(files: readonly string[]): number {
	const distinct = new Set<string>();
	for (const file of files) {
		const part = partOf(file);
		if (part !== undefined) distinct.add(part);
	}
	return distinct.size;
}

/** Per-part coverage, as the host assessed it at assembly time. */
export type KbPartCoverageStatus = "covered" | "partial" | "none";

export interface KbPartCoverage {
	part: string;
	status: KbPartCoverageStatus;
	/** The sources that answered for this part ("docs", "graph", "memory"), in query order. */
	sources: string[];
}

/**
 * The pack header the host embeds in the pack comment: the driver's whole
 * view of a pack. The pack BODY (per-part docs, connections, bugs/risks)
 * is human-facing markdown rendered by the host; the header is the
 * machine record the driver reads back and cites in its verdict.
 */
export interface KbPackHeader {
	/** owner/repo */
	repo: string;
	pr: number;
	/** Head the pack was assembled for. */
	head_sha: string;
	/** ISO instant the host assembled the pack (its clock, stated as data). */
	as_of: string;
	/** Substrate corpus manifest version at assembly, when the host could read it. */
	corpus_manifest?: number;
	/** Manifest documents under this repo's own key; null when the repo is absent from the manifest. */
	repo_docs?: number | null;
	coverage: KbPartCoverage[];
}

/** The findability marker of the one living pack comment per PR. */
export const KB_PACK_MARKER = "<!-- muse:kb-pack:v1 -->";

/** Header block framing inside the pack comment. */
const KB_PACK_HEADER_PREFIX = "<!-- muse:kb-pack-header:v1 ";
const KB_PACK_HEADER_SUFFIX = " -->";

/** Renders the header block for a pack comment. Same escaping discipline as the request marker. */
export function buildKbPackHeaderBlock(header: KbPackHeader): string {
	const json = JSON.stringify(header).replace(/--!?>/g, (end) => `${end.slice(0, -1)}${"\\"}u003e`);
	return `${KB_PACK_HEADER_PREFIX}${json}${KB_PACK_HEADER_SUFFIX}`;
}

const KB_COVERAGE_STATUSES: readonly string[] = ["covered", "partial", "none"];

/**
 * Parses a pack header out of a pack comment body. Fail-closed like the
 * request parser: anything malformed is undefined and the caller records
 * "no pack on record" rather than trusting a corrupt header.
 */
export function parseKbPackHeader(text: string): KbPackHeader | undefined {
	const start = text.indexOf(KB_PACK_HEADER_PREFIX);
	if (start < 0) return undefined;
	const jsonStart = start + KB_PACK_HEADER_PREFIX.length;
	let parsed: unknown;
	let searchFrom = jsonStart;
	while (true) {
		const end = text.indexOf(KB_PACK_HEADER_SUFFIX, searchFrom);
		if (end < 0) return undefined;
		try {
			parsed = JSON.parse(text.slice(jsonStart, end));
			break;
		} catch {
			searchFrom = end + KB_PACK_HEADER_SUFFIX.length;
		}
	}
	if (!isRecord(parsed)) return undefined;
	if (typeof parsed.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(parsed.repo)) return undefined;
	if (typeof parsed.pr !== "number" || !Number.isInteger(parsed.pr) || parsed.pr <= 0) {
		return undefined;
	}
	if (typeof parsed.head_sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(parsed.head_sha)) {
		return undefined;
	}
	if (typeof parsed.as_of !== "string" || parsed.as_of.length === 0 || /[\r\n]/.test(parsed.as_of))
		return undefined;
	if (!Array.isArray(parsed.coverage) || parsed.coverage.length === 0) return undefined;
	const coverage: KbPartCoverage[] = [];
	for (const raw of parsed.coverage) {
		if (!isRecord(raw)) return undefined;
		if (typeof raw.part !== "string" || raw.part.length === 0) return undefined;
		if (typeof raw.status !== "string" || !KB_COVERAGE_STATUSES.includes(raw.status)) {
			return undefined;
		}
		if (
			!Array.isArray(raw.sources) ||
			raw.sources.some((s) => typeof s !== "string" || s.length === 0)
		) {
			return undefined;
		}
		if (raw.status === "none" ? raw.sources.length > 0 : raw.sources.length === 0) {
			return undefined;
		}
		coverage.push({
			part: raw.part,
			status: raw.status as KbPartCoverageStatus,
			sources: raw.sources as string[],
		});
	}
	if (
		"corpus_manifest" in parsed &&
		parsed.corpus_manifest !== undefined &&
		!(
			typeof parsed.corpus_manifest === "number" &&
			Number.isInteger(parsed.corpus_manifest) &&
			parsed.corpus_manifest >= 0
		)
	)
		return undefined;
	if (
		"repo_docs" in parsed &&
		parsed.repo_docs !== undefined &&
		!(
			parsed.repo_docs === null ||
			(typeof parsed.repo_docs === "number" &&
				Number.isInteger(parsed.repo_docs) &&
				parsed.repo_docs >= 0)
		)
	)
		return undefined;
	return {
		repo: parsed.repo,
		pr: parsed.pr,
		head_sha: parsed.head_sha,
		as_of: parsed.as_of,
		...(typeof parsed.corpus_manifest === "number"
			? { corpus_manifest: parsed.corpus_manifest }
			: {}),
		...(parsed.repo_docs === null || typeof parsed.repo_docs === "number"
			? { repo_docs: parsed.repo_docs }
			: {}),
		coverage,
	};
}

/** What the verdict records about KB context for this run of the review. */
export interface KbVerdictInfo {
	/** Parts the driver requested a pack for on this run's final check. */
	requestedParts: string[];
	/** The pack header read back from the PR at run start, when a pack is on record. */
	pack?: KbPackHeader;
}

/**
 * Reads the pack header back from the PR's pack comment, for the driver to
 * record in its verdict. Fail-open exactly like readVerdictCommentBody:
 * any `gh` failure or a missing/corrupt pack returns undefined and the run
 * proceeds with "no pack on record".
 */
export function readKbPackHeader(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	timeoutMs?: number;
}): KbPackHeader | undefined {
	const run = input.run ?? defaultRun;
	let found: ReturnType<Run>;
	try {
		found = run(
			[
				"gh",
				"api",
				`repos/${input.repo}/issues/${input.prNumber}/comments`,
				"--paginate",
				"--jq",
				`.[] | select(.body | contains("muse:kb-pack-header:v1")) | {body, login: .user.login, type: .user.type} | @json`,
			],
			{ cwd: input.cwd, timeoutMs: input.timeoutMs },
		);
	} catch {
		return undefined;
	}
	if (found.exitCode !== 0) return undefined;
	// Trust only pack comments authored by the Muse Bot
	// (muse-code-review[bot] - the App whose broker the review host posts
	// packs through; the operator App holds no issues permission and cannot
	// post comments at all): anyone else who can comment on the PR (e.g.
	// the PR author, or any other bot/app) could otherwise forge a pack
	// header whose as_of/coverage/part strings are rendered verbatim into
	// the verdict comment and stamp findings kbPackPresent. Fail open: no
	// Muse Bot comment with a well-formed header for this PR means "no
	// pack on record".
	for (const line of found.stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isRecord(entry) || typeof entry.body !== "string") continue;
		if (entry.type !== "Bot" || entry.login !== "muse-code-review[bot]") continue;
		const header = parseKbPackHeader(entry.body);
		if (!header || header.repo !== input.repo || header.pr !== input.prNumber) continue;
		return header;
	}
	return undefined;
}
