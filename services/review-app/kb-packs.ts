// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB context packs (Greptile-Parity Phase 3, SPE-46287/SPE-46288/SPE-46291):
 * the review-host half of the Substrate KB interop whose contract lives in
 * `src/ship/kb-context.ts`. The CI driver cannot reach the VPS, so it MARKS
 * a `muse:kb-request:v1` request on its verdict check; this service scans
 * the deliveries the webhook ingress already stored and does the rest:
 *
 *   1. PACKS. For each request it assembles a context pack from the
 *      Substrate MCP surface at scan time - the KB's state at review time,
 *      never a snapshot: `corpus_status` for the as-of/coverage frame,
 *      `docs_search` per part for documentation, `docs_lightrag_query`
 *      (local mode) per part for the connection map, `memory_search` per
 *      part for known bugs/risks, and one repo-level `docs_search` for
 *      conventions. The pack is posted as ONE living PR comment (marker
 *      `muse:kb-pack:v1`, header block `muse:kb-pack-header:v1`), updated
 *      in place per head. Every entry is bounded and cited; a source that
 *      errors, times out or returns nothing is recorded as degraded/absent
 *      for that part, and a part no source answers for is recorded as
 *      having NO coverage - never papered over with plausible text.
 *
 *   2. INDEX REFRESH (SPE-46287, landing form). On every merged PR it
 *      emits a `note` event with `payload.action = "index_refresh"` into
 *      the Substrate event ledger - the closed EVENT_KINDS law routes new
 *      concepts through payload.action. The work-order queue cannot carry
 *      this (its trigger kinds are a closed enum, probe-verified
 *      2026-12-08); admitting a queue kind is a substrate-side change
 *      owned by the KB programme, filed there as an input.
 *
 *   3. FINDINGS WRITE-BACK (SPE-46291). On every completed verdict check
 *      it reads the PR's verdict comment, parses the findings ledger, and
 *      writes each finding not yet written back as a tiered, expirable
 *      annotation: a `note` event with `payload.action =
 *      "review_finding"`, the finding's severity as its tier, and an
 *      expiry in the payload (blocker/major 90 days, minor 30, nit 7), so
 *      stale review knowledge ages out instead of accumulating as fact.
 *      The emitted-id set per PR lives in the store, so write-back is
 *      exactly-once per finding per PR across heads and restarts.
 *
 * PRIVATE REPOSITORIES ONLY: a pack quotes knowledge-base excerpts into a
 * PR comment, and on a public repository anyone can read it. A pack is
 * assembled only when the delivery says `repository.private === true`; a
 * public repository, or a delivery that does not say, gets no pack and no
 * Substrate query. Write-back and index refresh are unaffected: neither
 * publishes anything.
 *
 * Posture (Phase 3): packs are RECORDED, not fed - the reviewer child's
 * prompt is untouched; feeding is the Phase 7 ablation's decision. The
 * pack comment and the verdict's KB line state this on their face.
 *
 * Discipline: everything here fails OPEN, exactly like the work-order
 * service - a poison delivery is scanned and skipped, a failed assembly
 * retries on backoff and gives up after 24h, and nothing in this service
 * may throw into the control plane's loops, fail a review, or block a
 * merge. Enablement is a watermark: the first tick baselines every stored
 * delivery as scanned-without-acting, so deploying this service never
 * replays history.
 */
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { createAppJwt, createTokenBroker, type TokenBroker } from "./app-auth.ts";
import type { ReviewAppConfig } from "./config.ts";
import type { GitHubClient } from "./github-client.ts";
import type { KbPackEmission, ReviewStore, StoredDelivery } from "./store.ts";
import { MUSE_VERDICT_CHECK_NAME } from "./work-orders.ts";

/** The App that posts the verdict check; the twin of the constant in work-orders.ts. */
const MUSE_BOT_APP_SLUG = "muse-code-review";
/** The Bot's issue-comment login (`muse-code-review[bot]`); only its comments are trusted. */
const MUSE_BOT_LOGIN = `${MUSE_BOT_APP_SLUG}[bot]`;

/** Marker framing - contract twins of `src/ship/kb-context.ts`; both sides pin the same vectors in tests. */
const KB_REQUEST_MARKER_PREFIX = "<!-- muse:kb-request:v1 ";
const KB_PACK_HEADER_PREFIX = "<!-- muse:kb-pack-header:v1 ";
const KB_MARKER_SUFFIX = " -->";
export const KB_PACK_MARKER = "<!-- muse:kb-pack:v1 -->";
const VERDICT_MARKER = "<!-- muse-code-review-verdict -->";

/** A `pending` emission claim older than this belonged to a crashed assembler and may be reclaimed. */
const PENDING_RECLAIM_MS = 10 * 60 * 1000;
/** A `failed` emission becomes retryable this long after its last attempt... */
const FAILED_RETRY_MS = 15 * 60 * 1000;
/** ...and stops being retried this long after its first attempt. */
const FAILED_GIVE_UP_MS = 24 * 60 * 60 * 1000;
/** Per-call Substrate budget: the docs/graph planes answer in seconds when healthy; 60s is generous. */
const SUBSTRATE_TIMEOUT_MS = 60_000;
/** A pack assembly that runs past this stops querying and records the remaining parts as not queried. */
const PACK_DEADLINE_MS = 240_000;
const API_BASE_URL = "https://api.github.com";

/** Bounds: a pack is a record of excerpts, never a dump of the planes. */
const MAX_DOCS_PER_PART = 4;
const DOC_SNIPPET_CHARS = 400;
const CONNECTIONS_CHARS = 600;
const MAX_BUGS_PER_PART = 5;
const BUG_TEXT_CHARS = 300;
const MAX_CONVENTIONS = 3;
const CONVENTION_CHARS = 300;

/** One part of a repo the diff touches: a path prefix and the changed files under it. Twin of kb-context.ts. */
export interface KbPartRequest {
	part: string;
	files: string[];
}

/** The KB context request the driver marks on its verdict check. Twin of kb-context.ts. */
export interface KbContextRequest {
	repo: string;
	ref: { kind: "pull_request"; number: number };
	head_sha: string;
	parts: KbPartRequest[];
	omitted_parts?: number;
	omitted_files?: number;
}

export type KbPartCoverageStatus = "covered" | "partial" | "none";

export interface KbPartCoverage {
	part: string;
	status: KbPartCoverageStatus;
	sources: string[];
}

/** The pack header embedded in the pack comment. Twin of kb-context.ts. */
export interface KbPackHeader {
	repo: string;
	pr: number;
	head_sha: string;
	as_of: string;
	corpus_manifest?: number;
	repo_docs?: number | null;
	coverage: KbPartCoverage[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

function asText(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asId(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** An Authorization header value for a bearer credential; the value itself is never logged. */
function bearerHeader(value: string): string {
	return ["Bearer", value].join(" ");
}

/** One line of a failure, secrets never included (errors here are names and statuses by construction). */
function oneLine(error: unknown): string {
	const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/** Runs one named step of a multi-call flow, rethrowing any failure prefixed with the step name. */
async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		throw new Error(`${name}: ${oneLine(error)}`);
	}
}

/**
 * Parses the first well-formed KB request marker out of a text. Malformed
 * or foreign text is undefined, never a guess. Contract twin of the parser
 * in `src/ship/kb-context.ts`.
 */
export function parseKbRequestMarker(text: string): KbContextRequest | undefined {
	let from = 0;
	let parsed: unknown;
	let found = false;
	while (!found) {
		const start = text.indexOf(KB_REQUEST_MARKER_PREFIX, from);
		if (start < 0) return undefined;
		const jsonStart = start + KB_REQUEST_MARKER_PREFIX.length;
		const end = text.indexOf(KB_MARKER_SUFFIX, jsonStart);
		if (end < 0) return undefined;
		try {
			parsed = JSON.parse(text.slice(jsonStart, end));
			found = true;
		} catch {
			from = start + KB_REQUEST_MARKER_PREFIX.length;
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

/** Renders the pack header block for a pack comment. Contract twin of kb-context.ts. */
export function buildKbPackHeaderBlock(header: KbPackHeader): string {
	const json = JSON.stringify(header).replace(/--!?>/g, (end) => `${end.slice(0, -1)}${"\\"}u003e`);
	return `${KB_PACK_HEADER_PREFIX}${json}${KB_MARKER_SUFFIX}`;
}

/** The minimal finding shape write-back reads out of a verdict comment's ledger. */
export interface LedgerFindingLite {
	id: string;
	title: string;
	severity: string;
	kind: string;
	provenance: string;
	path?: string;
	kbPackPresent?: boolean;
}

const LEDGER_BLOCK_PATTERN = /<!--\s*muse-findings-ledger:(\S+)\s+(\S+)\s*-->/;

/**
 * Reads the findings this service needs out of a verdict comment's
 * embedded ledger (the block `src/ship/findings.ts` serialises). Minimal
 * contract twin: anything unusable is undefined and write-back retries,
 * never guesses.
 */
export function parseLedgerFindings(body: string): LedgerFindingLite[] | undefined {
	const match = LEDGER_BLOCK_PATTERN.exec(body);
	const encoded = match?.[2];
	if (!encoded) return undefined;
	let parsed: unknown;
	try {
		// Large ledgers are stored gzipped (src/ship/findings.ts).
		const bytes = encoded.startsWith("gz:")
			? gunzipSync(Buffer.from(encoded.slice(3), "base64"), {
					maxOutputLength: 32 * 1024 * 1024,
				})
			: Buffer.from(encoded, "base64");
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || !Array.isArray(parsed.findings)) return undefined;
	const findings: LedgerFindingLite[] = [];
	for (const raw of parsed.findings) {
		if (!isRecord(raw)) return undefined;
		if (
			typeof raw.id !== "string" ||
			typeof raw.title !== "string" ||
			typeof raw.kind !== "string" ||
			raw.kind.length === 0 ||
			typeof raw.provenance !== "string"
		) {
			return undefined;
		}
		if (
			raw.severity !== "blocker" &&
			raw.severity !== "major" &&
			raw.severity !== "minor" &&
			raw.severity !== "nit"
		) {
			return undefined;
		}
		const location = asRecord(raw.location);
		findings.push({
			id: raw.id,
			title: raw.title,
			severity: raw.severity,
			kind: raw.kind,
			provenance: raw.provenance,
			...(location && typeof location.path === "string" ? { path: location.path } : {}),
			...(raw.kbPackPresent === true ? { kbPackPresent: true } : {}),
		});
	}
	return findings;
}

/** Flattens a KB text blob to one bounded line of prose: whitespace collapsed, LightRAG's reference-list preamble stripped when present. */
function boundText(text: string, maxChars: number): string {
	let cleaned = text.replace(/\s+/g, " ").trim();
	const preamble = "Document Chunks (Each entry has a reference_id";
	if (cleaned.startsWith(preamble)) {
		const contentAt = cleaned.indexOf('"content": "');
		if (contentAt >= 0) cleaned = cleaned.slice(contentAt + '"content": "'.length);
	}
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars).trimEnd()}…`;
}

interface DocHit {
	heading: string;
	source: string;
	commit?: string;
	snippet: string;
}

interface BugHit {
	bank: string;
	text: string;
	asOf?: string;
}

interface PartPack {
	part: string;
	files: string[];
	docs: DocHit[];
	connections?: string;
	bugs: BugHit[];
	/** Sources that returned content, in query order: docs | graph | memory. */
	sourcesAnswered: string[];
	/** Sources that errored/timed out or self-reported degraded, with the reason. */
	degraded: string[];
	/** Set when the assembly deadline stopped this part from being queried at all. */
	notQueried?: boolean;
	/** Set when every source for this part failed at transport level (the KB was unreachable, not empty). */
	unreachable?: boolean;
}

interface CorpusFrame {
	manifestVersion?: number;
	lastIngestAt?: string;
	active?: number;
	repoDocs?: number | null;
}

export interface KbPackSummary {
	scanned: number;
	candidates: number;
	assembled: number;
	events: number;
	writebacks: number;
	duplicates: number;
	failed: number;
}

export interface KbPackServiceDeps {
	config: Pick<ReviewAppConfig, "substrate" | "museBot">;
	store: ReviewStore;
	github: GitHubClient;
	/** The Muse Bot's broker; defaults to one built from `config.museBot`. */
	botBroker?: TokenBroker;
	fetch?: typeof fetch;
	now?: () => number;
	log?: (message: string) => void;
}

type CandidateKind = "pack" | "writeback" | "index-refresh";

interface Candidate {
	kind: CandidateKind;
	dedupeKey: string;
	repo: string;
	prNumber: number;
	request?: KbContextRequest;
	headSha?: string;
	mergeSha?: string;
	mergedAt?: string;
}

export function createKbPackService(deps: KbPackServiceDeps): {
	runOnce(limit?: number): Promise<KbPackSummary>;
} {
	const now = deps.now ?? Date.now;
	const fetchImpl = deps.fetch ?? fetch;
	const log = deps.log ?? (() => undefined);
	let botBrokerResolved = false;
	let botBrokerCache: TokenBroker | undefined;
	/** The Muse Bot broker, built lazily so a missing identity never breaks service construction. */
	function resolveBotBroker(): TokenBroker | undefined {
		if (deps.botBroker) return deps.botBroker;
		if (botBrokerResolved) return botBrokerCache;
		botBrokerResolved = true;
		if (!deps.config.museBot) return undefined;
		try {
			botBrokerCache = createTokenBroker({
				appId: deps.config.museBot.appId,
				...(deps.config.museBot.clientId !== undefined
					? { clientId: deps.config.museBot.clientId }
					: {}),
				privateKeyPem: readFileSync(deps.config.museBot.privateKeyPath, "utf8"),
				...(deps.fetch ? { fetch: deps.fetch } : {}),
				...(deps.now ? { now: deps.now } : {}),
			});
		} catch (error) {
			log(`ultrathink-review kb-packs: muse bot broker unavailable: ${oneLine(error)}`);
		}
		return botBrokerCache;
	}
	const botInstallationCache = new Map<string, number>();

	/** The Muse Bot's installation id on one repo, resolved with its App JWT and cached per repo. */
	async function botInstallationId(repoFullName: string): Promise<number | undefined> {
		const cached = botInstallationCache.get(repoFullName);
		if (cached !== undefined) return cached;
		if (!deps.config.museBot || !resolveBotBroker()) return undefined;
		const jwt = createAppJwt({
			clientId: deps.config.museBot.clientId ?? String(deps.config.museBot.appId),
			privateKeyPem: readFileSync(deps.config.museBot.privateKeyPath, "utf8"),
			now: now(),
		});
		const segments = repoFullName.split("/");
		if (segments.length !== 2 || !segments[0] || !segments[1]) return undefined;
		const [owner, repo] = segments;
		const response = await fetchImpl(
			`${API_BASE_URL}/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(repo ?? "")}/installation`,
			{
				method: "GET",
				redirect: "error",
				headers: {
					authorization: bearerHeader(jwt),
					accept: "application/vnd.github+json",
					"x-github-api-version": "2022-11-28",
					"user-agent": "ultrathink-review-app",
				},
			},
		);
		if (!response.ok) return undefined;
		const parsed: unknown = await response.json().catch(() => undefined);
		const id = asRecord(parsed) ? asId(asRecord(parsed)?.id) : undefined;
		if (id !== undefined) botInstallationCache.set(repoFullName, id);
		return id;
	}

	/** A kbPack-role installation token for one repo, or undefined when the Bot identity is unusable. */
	async function botToken(repoFullName: string): Promise<string | undefined> {
		const broker = resolveBotBroker();
		if (!broker) return undefined;
		const installationId = await botInstallationId(repoFullName);
		if (installationId === undefined) return undefined;
		const minted = await broker.mint({ installationId, role: "kbPack" });
		return minted.token;
	}

	/**
	 * One Substrate MCP tool call over the loopback endpoint, in the host's
	 * enrolled identity. Returns the tool's parsed JSON payload (its first
	 * text content parsed as JSON, or the raw text when it is not JSON).
	 * Throws a one-line Error on transport failure, RPC error or a tool
	 * refusal - callers record the degradation, never swallow it silently.
	 */
	async function callSubstrateTool(name: string, args: Record<string, unknown>): Promise<unknown> {
		const token = deps.config.substrate.token;
		if (!token) throw new Error("substrate token not configured");
		let response: Response;
		try {
			response = await fetchImpl(deps.config.substrate.url, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(SUBSTRATE_TIMEOUT_MS),
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					authorization: bearerHeader(token),
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			});
		} catch (error) {
			throw new Error(oneLine(error));
		}
		const raw = await response.text().catch(() => "");
		if (!response.ok) throw new Error(`substrate http ${response.status}`);
		let message: Record<string, unknown> | undefined;
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			const jsonText = trimmed.startsWith("data:") ? trimmed.slice("data:".length).trim() : trimmed;
			if (!jsonText.startsWith("{")) continue;
			try {
				const parsed: unknown = JSON.parse(jsonText);
				if (asRecord(parsed)) message = asRecord(parsed);
			} catch {
				// Not the result line; keep scanning.
			}
		}
		if (!message) throw new Error("substrate reply unparseable");
		if (message.error) {
			const rpcError = asRecord(message.error);
			const rpcMessage =
				asText(message.error) ?? asText(rpcError?.message) ?? JSON.stringify(message.error);
			const rpcCode = typeof rpcError?.code === "number" ? ` (code ${rpcError.code})` : "";
			throw new Error(`substrate rpc error: ${oneLine(rpcMessage)}${rpcCode}`);
		}
		const result = asRecord(message.result);
		if (!result) throw new Error("substrate reply has no result");
		const content = Array.isArray(result.content) ? result.content : [];
		const firstText = content
			.map((entry) => asRecord(entry))
			.find((entry) => entry && entry.type === "text");
		const resultText = firstText ? asText(firstText.text) : undefined;
		if (result.isError === true) {
			let refusal: string | undefined;
			if (resultText) {
				try {
					refusal = asText(asRecord(JSON.parse(resultText))?.message);
				} catch {
					refusal = undefined;
				}
			}
			throw new Error(`substrate refused: ${refusal ?? resultText ?? "unknown"}`);
		}
		if (resultText === undefined) return undefined;
		try {
			return JSON.parse(resultText) as unknown;
		} catch {
			return resultText;
		}
	}

	/** The corpus frame for the pack header: manifest version, last ingest, this repo's own key count. */
	async function readCorpusFrame(repo: string): Promise<CorpusFrame> {
		try {
			const status = asRecord(await callSubstrateTool("corpus_status", {}));
			if (!status) return {};
			const byRepo = Array.isArray(status.byRepo) ? status.byRepo : [];
			const own = byRepo
				.map((entry) => asRecord(entry))
				.find((entry) => entry && asText(entry.repo) === repo);
			return {
				...(typeof status.manifestVersion === "number"
					? { manifestVersion: status.manifestVersion }
					: {}),
				...(asText(status.lastIngestAt) ? { lastIngestAt: asText(status.lastIngestAt) } : {}),
				...(typeof status.active === "number" ? { active: status.active } : {}),
				repoDocs: own ? (typeof own.active === "number" ? own.active : null) : null,
			};
		} catch {
			// The frame is context for the header, not the pack's substance: a
			// corpus_status failure leaves the frame empty and the header
			// says so by omission; the per-part queries carry their own
			// degradation records.
			return {};
		}
	}

	function docHitsFrom(reply: unknown): DocHit[] {
		const record = asRecord(reply);
		const chunks = record && Array.isArray(record.chunks) ? record.chunks : [];
		const hits: DocHit[] = [];
		for (const raw of chunks) {
			const chunk = asRecord(raw);
			if (!chunk) continue;
			const snippet = asText(chunk.snippet);
			if (!snippet) continue;
			hits.push({
				heading: asText(chunk.heading_path) ?? asText(chunk.title) ?? "(untitled)",
				source: asText(chunk.source_url) ?? "unknown source",
				...(asText(chunk.commit) ? { commit: asText(chunk.commit) } : {}),
				snippet: boundText(snippet, DOC_SNIPPET_CHARS),
			});
			if (hits.length >= MAX_DOCS_PER_PART) break;
		}
		return hits;
	}

	/** Extracts readable connection text from a docs_lightrag_query reply, whatever of the known shapes it takes. */
	function connectionsFrom(reply: unknown): string | undefined {
		const record = asRecord(reply);
		if (!record) return typeof reply === "string" ? boundText(reply, CONNECTIONS_CHARS) : undefined;
		for (const key of ["response", "answer", "content", "text", "result"]) {
			const value = asText(record[key]);
			if (value) return boundText(value, CONNECTIONS_CHARS);
		}
		const chunks = Array.isArray(record.chunks) ? record.chunks : [];
		const texts = chunks
			.map((raw) => asRecord(raw))
			.filter((chunk) => chunk !== undefined)
			.map((chunk) => asText(chunk.snippet) ?? asText(chunk.text) ?? "")
			.filter((text) => text.length > 0);
		if (texts.length > 0) return boundText(texts.join(" "), CONNECTIONS_CHARS);
		return undefined;
	}

	function bugHitsFrom(reply: unknown): { hits: BugHit[]; degradedReason?: string } {
		const record = asRecord(reply);
		if (!record) return { hits: [] };
		const hits: BugHit[] = [];
		const push = (bank: string, text: string | undefined, asOf: string | undefined) => {
			if (!text || hits.length >= MAX_BUGS_PER_PART) return;
			hits.push({
				bank,
				text: boundText(text, BUG_TEXT_CHARS),
				...(asOf ? { asOf } : {}),
			});
		};
		const entries = Array.isArray(record.entries) ? record.entries : [];
		for (const raw of entries) {
			const entry = asRecord(raw);
			if (!entry) continue;
			push(
				asText(entry.bank) ?? asText(entry.source) ?? "governed",
				asText(entry.text) ?? asText(entry.summary) ?? asText(entry.content) ?? asText(entry.body),
				asText(entry.asOf) ?? asText(entry.created_at),
			);
		}
		const derived = Array.isArray(record.derived) ? record.derived : [];
		for (const raw of derived) {
			const hit = asRecord(raw);
			if (!hit) continue;
			push(asText(hit.bank) ?? "derived", asText(hit.text), asText(hit.asOf));
		}
		return {
			hits,
			...(record.degraded === true
				? { degradedReason: asText(record.reason) ?? "the memory plane reports itself degraded" }
				: {}),
		};
	}

	/** Assembles one part: three plane queries, each degrading on its own record. */
	async function assemblePart(
		repo: string,
		part: KbPartRequest,
		deadlinePassed: boolean,
	): Promise<PartPack> {
		const result: PartPack = {
			part: part.part,
			files: part.files,
			docs: [],
			bugs: [],
			sourcesAnswered: [],
			degraded: [],
			...(deadlinePassed ? { notQueried: true } : {}),
		};
		if (deadlinePassed) return result;
		let transportFailures = 0;
		const basenames = part.files.map((file) => file.split("/").at(-1) ?? file);
		try {
			const reply = await callSubstrateTool("docs_search", {
				question: `In ${repo}, the ${part.part} part of the codebase (files: ${basenames.join(", ")}): what does it do, and what are its key documents, contracts and design decisions?`,
				repo_id: repo,
			});
			result.docs = docHitsFrom(reply);
			if (result.docs.length > 0) result.sourcesAnswered.push("docs");
		} catch (error) {
			transportFailures += 1;
			result.degraded.push(`docs: ${oneLine(error)}`);
		}
		try {
			const reply = await callSubstrateTool("docs_lightrag_query", {
				question: `In ${repo}, what does the ${part.part} part (files: ${basenames.join(", ")}) connect to: what calls it, what does it call, and what shared state or contracts link them?`,
				mode: "local",
				top_k: 5,
			});
			result.connections = connectionsFrom(reply);
			if (result.connections) result.sourcesAnswered.push("graph");
			else result.degraded.push("graph: the graph plane returned no readable connection text");
		} catch (error) {
			transportFailures += 1;
			result.degraded.push(`graph: ${oneLine(error)}`);
		}
		try {
			const reply = await callSubstrateTool("memory_search", {
				query: `${part.part} ${basenames.join(" ")}`,
				repo,
				limit: MAX_BUGS_PER_PART,
			});
			const { hits, degradedReason } = bugHitsFrom(reply);
			result.bugs = hits;
			if (hits.length > 0) result.sourcesAnswered.push("memory");
			if (degradedReason) result.degraded.push(`memory: ${degradedReason}`);
		} catch (error) {
			transportFailures += 1;
			result.degraded.push(`memory: ${oneLine(error)}`);
		}
		if (transportFailures >= 3) result.unreachable = true;
		return result;
	}

	function coverageOf(part: PartPack): KbPartCoverage {
		const status: KbPartCoverageStatus =
			part.sourcesAnswered.length >= 3
				? "covered"
				: part.sourcesAnswered.length >= 1
					? "partial"
					: "none";
		return { part: part.part, status, sources: part.sourcesAnswered };
	}

	/** Escapes request-controlled text for the trusted pack comment: no new sections, code-span breakouts, or comment markers. */
	function escapePackInline(value: string): string {
		return value
			.replace(/\s+/g, " ")
			.replace(/`/g, "'")
			.replace(/<!--/g, "<​!--")
			.replace(/--!?>/g, (end) => `${end.slice(0, -1)}​>`);
	}

	/** Renders the one living pack comment: header block first, then the human-readable pack. */
	function renderPack(
		request: KbContextRequest,
		header: KbPackHeader,
		frame: CorpusFrame,
		parts: PartPack[],
		conventions: DocHit[],
	): string {
		const lines: string[] = [
			KB_PACK_MARKER,
			buildKbPackHeaderBlock(header),
			`## KB context pack - ${request.repo} PR #${request.ref.number}`,
			"",
			`Assembled ${header.as_of} for head \`${request.head_sha.slice(0, 8)}\` from the Substrate knowledge base at query time (no snapshot). Corpus: ${
				frame.manifestVersion !== undefined
					? `manifest ${frame.manifestVersion}`
					: "manifest unreported"
			}${frame.lastIngestAt ? `, last ingest ${frame.lastIngestAt}` : ""}${
				frame.active !== undefined ? `, ${frame.active} active documents` : ""
			}${
				header.repo_docs === null
					? "; this repo is absent from the corpus manifest"
					: header.repo_docs !== undefined
						? `; ${header.repo_docs} documents under this repo's own key`
						: ""
			}.`,
			"",
			"**Posture:** recorded for the review's provenance; not fed to the reviewer in Phase 3 (Greptile-Parity).",
		];
		if (request.omitted_parts || request.omitted_files) {
			const bits = [
				...(request.omitted_parts
					? [`${request.omitted_parts} further part(s) omitted by the request cap`]
					: []),
				...(request.omitted_files
					? [`${request.omitted_files} file(s) omitted by the per-part cap within the parts below`]
					: []),
			];
			lines.push("", `_${bits.join("; ")} - not covered by this pack._`);
		}
		for (const part of parts) {
			lines.push(
				"",
				`### ${escapePackInline(part.part)}`,
				"",
				`Files: ${part.files.map((f) => `\`${escapePackInline(f)}\``).join(", ")}`,
			);
			const coverage = coverageOf(part);
			lines.push(
				"",
				coverage.status === "none"
					? "**Coverage: none.**"
					: `**Coverage: ${coverage.status}** - answered by ${coverage.sources.join(", ")}.`,
			);
			if (part.notQueried) {
				lines.push("", "_Not queried: the assembly deadline passed before this part was reached._");
			}
			if (part.docs.length > 0) {
				lines.push("", "**Documentation**");
				for (const doc of part.docs) {
					lines.push(
						`- ${escapePackInline(doc.heading)} - ${escapePackInline(doc.source)}${doc.commit ? ` @ ${escapePackInline(doc.commit.slice(0, 12))}` : ""}: ${escapePackInline(doc.snippet)}`,
					);
				}
			}
			if (part.connections) {
				lines.push("", "**Connections**", "", escapePackInline(part.connections));
			}
			if (part.bugs.length > 0) {
				lines.push("", "**Known bugs & risks**");
				for (const bug of part.bugs) {
					lines.push(
						`- [${escapePackInline(bug.bank)}] ${escapePackInline(bug.text)}${bug.asOf ? ` (as of ${escapePackInline(bug.asOf)})` : ""}`,
					);
				}
			}
			if (coverage.status === "none" && !part.notQueried) {
				lines.push(
					"",
					"_No KB coverage for this part: no source returned content for it. The review proceeds without KB context for this part, and this pack records that._",
				);
			}
			if (part.degraded.length > 0) {
				lines.push("", `_Degraded: ${part.degraded.join("; ")}._`);
			}
		}
		if (conventions.length > 0) {
			lines.push("", "### Conventions (repo level)", "");
			for (const doc of conventions) {
				lines.push(
					`- ${escapePackInline(doc.heading)} - ${escapePackInline(doc.source)}: ${escapePackInline(boundText(doc.snippet, CONVENTION_CHARS))}`,
				);
			}
		}
		lines.push(
			"",
			"<sub>One living comment per PR, updated in place per head by Muse Code Review's KB interop (Greptile-Parity Phase 3). Entries are bounded excerpts of KB records, cited to their sources; coverage is stated per part and per source, and a part with no coverage says so.</sub>",
		);
		return lines.join("\n");
	}

	/** Assembles the pack for one request and posts or updates the PR's living pack comment. */
	async function assembleAndPost(
		request: KbContextRequest,
	): Promise<{ ok: true; ref: string } | { ok: false; error: string }> {
		try {
			const token = await botToken(request.repo);
			if (!token) return { ok: false, error: "muse bot identity unavailable for pack posting" };
			const startedAt = now();
			const frame = await readCorpusFrame(request.repo);
			const parts: PartPack[] = [];
			for (const part of request.parts) {
				parts.push(await assemblePart(request.repo, part, now() - startedAt > PACK_DEADLINE_MS));
			}
			// The KB being DOWN is not the KB being EMPTY: when every part was
			// unreachable at transport level, fail the candidate so it retries
			// on backoff instead of posting a pack that falsely records
			// "no coverage" for a knowledge base nobody could ask.
			if (parts.length > 0 && parts.every((part) => part.unreachable)) {
				return {
					ok: false,
					error: "substrate unreachable for every part; retrying on backoff",
				};
			}
			let conventions: DocHit[] = [];
			try {
				const reply = await callSubstrateTool("docs_search", {
					question: `In ${request.repo}: the lint rules, code style conventions, runbook requirements and CI gate rules a change must satisfy.`,
					repo_id: request.repo,
				});
				conventions = docHitsFrom(reply).slice(0, MAX_CONVENTIONS);
			} catch {
				// Conventions are one section of the pack; their failure is
				// recorded by their absence, never by failing the pack.
				conventions = [];
			}
			const header: KbPackHeader = {
				repo: request.repo,
				pr: request.ref.number,
				head_sha: request.head_sha,
				as_of: new Date(now()).toISOString(),
				...(frame.manifestVersion !== undefined ? { corpus_manifest: frame.manifestVersion } : {}),
				...(frame.repoDocs !== undefined ? { repo_docs: frame.repoDocs } : {}),
				coverage: parts.map(coverageOf),
			};
			const body = renderPack(request, header, frame, parts, conventions);
			// The step names ride into the recorded failure: a 403 on create
			// (permission shape) and a failure on list (read path) are
			// different incidents and the emissions row must say which.
			const comments = await step("list comments", () =>
				deps.github.listIssueComments(request.repo, request.ref.number, token),
			);
			const existing = comments.find(
				(comment) =>
					comment.authorLogin === MUSE_BOT_LOGIN && comment.body.includes(KB_PACK_MARKER),
			);
			if (existing) {
				await step("update pack comment", () =>
					deps.github.updateIssueComment(request.repo, existing.id, body, token),
				);
				return { ok: true, ref: `comment ${existing.id}` };
			}
			const created = await step("create pack comment", () =>
				deps.github.createIssueComment(request.repo, request.ref.number, body, token),
			);
			return { ok: true, ref: `comment ${created.id}` };
		} catch (error) {
			return { ok: false, error: oneLine(error) };
		}
	}

	/** Emits one Substrate event; throws on refusal so the candidate retries. */
	async function emitEvent(input: {
		summary: string;
		repo: string;
		payload: Record<string, unknown>;
	}): Promise<void> {
		await callSubstrateTool("events_emit", {
			kind: "note",
			summary: input.summary,
			repo: input.repo,
			payload: { ...input.payload, emitted_by: "ultrathink-review kb-packs" },
		});
	}

	const WRITEBACK_TTL_DAYS: Record<string, number> = { blocker: 90, major: 90, minor: 30, nit: 7 };

	/** Writes back the findings of one PR's verdict that are not yet in the KB, exactly once per finding. */
	async function writeBackFindings(
		candidate: Candidate,
	): Promise<{ ok: true; ref: string } | { ok: false; error: string }> {
		try {
			const token = await botToken(candidate.repo);
			if (!token) return { ok: false, error: "muse bot identity unavailable for write-back" };
			const comments = await deps.github.listIssueComments(
				candidate.repo,
				candidate.prNumber,
				token,
			);
			const verdict = comments.find(
				(comment) =>
					comment.authorLogin === MUSE_BOT_LOGIN && comment.body.includes(VERDICT_MARKER),
			);
			if (!verdict) {
				return { ok: false, error: "verdict comment not posted yet; retrying on backoff" };
			}
			const findings = parseLedgerFindings(verdict.body);
			if (!findings) {
				return { ok: false, error: "verdict comment carries no readable findings ledger" };
			}
			const stateKey = `kb-writeback:${candidate.repo}#${candidate.prNumber}`;
			let emittedIds: string[] = [];
			const stored = deps.store.getKbPackState(stateKey);
			if (stored) {
				try {
					const parsed: unknown = JSON.parse(stored);
					if (Array.isArray(parsed)) {
						emittedIds = parsed.filter((id): id is string => typeof id === "string");
					}
				} catch {
					emittedIds = [];
				}
			}
			const emitted = new Set(emittedIds);
			let written = 0;
			for (const finding of findings) {
				if (emitted.has(finding.id)) continue;
				const ttlDays = WRITEBACK_TTL_DAYS[finding.severity];
				if (ttlDays === undefined) continue;
				await emitEvent({
					summary: `review finding ${finding.id} (${finding.severity}, ${finding.kind}) on ${candidate.repo} PR #${candidate.prNumber}: ${boundText(finding.title, 160)}`,
					repo: candidate.repo,
					payload: {
						action: "review_finding",
						finding_id: finding.id,
						pr: candidate.prNumber,
						...(candidate.headSha ? { head_sha: candidate.headSha } : {}),
						severity: finding.severity,
						tier: finding.severity,
						kind: finding.kind,
						title: boundText(finding.title, 300),
						...(finding.path ? { path: finding.path } : {}),
						provenance: finding.provenance,
						kb_pack_present: finding.kbPackPresent === true,
						expires_at: new Date(now() + ttlDays * 24 * 60 * 60 * 1000).toISOString(),
					},
				});
				emitted.add(finding.id);
				deps.store.setKbPackState(stateKey, JSON.stringify([...emitted]));
				written += 1;
			}
			return { ok: true, ref: `${written} finding(s) written back` };
		} catch (error) {
			return { ok: false, error: oneLine(error) };
		}
	}

	/** Detects this service's candidates in one stored delivery. One delivery can carry several. */
	function detectCandidates(delivery: StoredDelivery): Candidate[] {
		let payload: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(delivery.payload);
			if (!isRecord(parsed)) return [];
			payload = parsed;
		} catch {
			return [];
		}
		const candidates: Candidate[] = [];
		if (delivery.event === "check_run") {
			if (delivery.action !== "created" && delivery.action !== "completed") return [];
			const checkRun = asRecord(payload.check_run);
			if (!checkRun || asText(checkRun.name) !== MUSE_VERDICT_CHECK_NAME) return [];
			const app = asRecord(checkRun.app);
			if (!app || asText(app.slug) !== MUSE_BOT_APP_SLUG) return [];
			const repository = asRecord(payload.repository);
			const repoFullName = repository ? asText(repository.full_name) : undefined;
			if (!repoFullName) return [];
			const headSha = asText(checkRun.head_sha);
			const pullRequests = Array.isArray(checkRun.pull_requests) ? checkRun.pull_requests : [];
			const prNumber = pullRequests
				.map((raw) => asRecord(raw))
				.find((pr) => pr !== undefined && asId(pr.number) !== undefined)?.number as
				| number
				| undefined;
			if (headSha && prNumber !== undefined) {
				candidates.push({
					kind: "writeback",
					dedupeKey: `${repoFullName}#${prNumber}@${headSha}:kb-writeback`,
					repo: repoFullName,
					prNumber,
					headSha,
				});
			}
			const output = asRecord(checkRun.output);
			const text = output ? asText(output.text) : undefined;
			if (text !== undefined) {
				const request = parseKbRequestMarker(text);
				// A marker naming another repo than the delivery's is not ours to serve.
				if (
					request &&
					// Fail closed: excerpts are only ever posted where the public cannot read them.
					repository?.private === true &&
					request.repo === repoFullName &&
					prNumber !== undefined &&
					headSha !== undefined &&
					request.ref.number === prNumber &&
					(headSha.toLowerCase().startsWith(request.head_sha.toLowerCase()) ||
						request.head_sha.toLowerCase().startsWith(headSha.toLowerCase()))
				) {
					candidates.push({
						kind: "pack",
						dedupeKey: `${request.repo}#${request.ref.number}@${request.head_sha}:kb-pack`,
						repo: request.repo,
						prNumber: request.ref.number,
						request,
						headSha: request.head_sha,
					});
				}
			}
			return candidates;
		}
		if (delivery.event === "pull_request" && delivery.action === "closed") {
			const pullRequest = asRecord(payload.pull_request);
			const repository = asRecord(payload.repository);
			const repoFullName = repository ? asText(repository.full_name) : undefined;
			const prNumber = pullRequest ? asId(pullRequest.number) : undefined;
			const mergeSha = pullRequest ? asText(pullRequest.merge_commit_sha) : undefined;
			if (
				pullRequest?.merged === true &&
				repoFullName !== undefined &&
				prNumber !== undefined &&
				mergeSha !== undefined
			) {
				candidates.push({
					kind: "index-refresh",
					dedupeKey: `${repoFullName}#${prNumber}@${mergeSha}:kb-index-refresh`,
					repo: repoFullName,
					prNumber,
					mergeSha,
					...(asText(pullRequest.merged_at) ? { mergedAt: asText(pullRequest.merged_at) } : {}),
				});
			}
		}
		return candidates;
	}

	/** Acts on one claimed candidate; returns the emission record to store. */
	async function act(
		candidate: Candidate,
	): Promise<{ transport: string; orderRef?: string; detail?: string }> {
		if (candidate.kind === "pack" && candidate.request) {
			const outcome = await assembleAndPost(candidate.request);
			return outcome.ok
				? { transport: "pack", orderRef: outcome.ref }
				: { transport: "failed", detail: outcome.error };
		}
		if (candidate.kind === "writeback") {
			const outcome = await writeBackFindings(candidate);
			return outcome.ok
				? { transport: "writeback", orderRef: outcome.ref }
				: { transport: "failed", detail: outcome.error };
		}
		try {
			await emitEvent({
				summary: `PR #${candidate.prNumber} merged (${(candidate.mergeSha ?? "").slice(0, 8)}): index refresh requested for ${candidate.repo}`,
				repo: candidate.repo,
				payload: {
					action: "index_refresh",
					pr: candidate.prNumber,
					...(candidate.mergeSha ? { merge_sha: candidate.mergeSha } : {}),
					...(candidate.mergedAt ? { merged_at: candidate.mergedAt } : {}),
				},
			});
			return { transport: "event" };
		} catch (error) {
			return { transport: "failed", detail: oneLine(error) };
		}
	}

	/** Claims, acts on and records one candidate. Shared by the scan and the retry pass. */
	async function processCandidate(
		candidate: Candidate,
		deliveryId: string,
		summary: KbPackSummary,
	): Promise<void> {
		const claimed = deps.store.claimKbPackEmission({
			dedupeKey: candidate.dedupeKey,
			deliveryId,
			now: now(),
			pendingReclaimMs: PENDING_RECLAIM_MS,
			failedRetryMs: FAILED_RETRY_MS,
			failedGiveUpMs: FAILED_GIVE_UP_MS,
		});
		if (!claimed) {
			summary.duplicates += 1;
			return;
		}
		const outcome = await act(candidate);
		deps.store.resolveKbPackEmission(candidate.dedupeKey, {
			transport: outcome.transport,
			...(outcome.orderRef ? { orderRef: outcome.orderRef } : {}),
			...(outcome.detail ? { detail: outcome.detail } : {}),
			now: now(),
		});
		if (outcome.transport === "pack") summary.assembled += 1;
		else if (outcome.transport === "event") summary.events += 1;
		else if (outcome.transport === "writeback") summary.writebacks += 1;
		else {
			summary.failed += 1;
			log(
				`ultrathink-review kb-packs: ${candidate.kind} failed for ${candidate.dedupeKey}: ${outcome.detail ?? "unknown"}`,
			);
		}
	}

	/** Re-detects the candidate a failed emission originally came from, or undefined when it no longer resolves. */
	function redetect(deliveryId: string, dedupeKey: string): Candidate | undefined {
		const stored = deps.store.getDelivery(deliveryId);
		const payload = deps.store.getDeliveryPayload(deliveryId);
		if (!stored || payload === null) return undefined;
		let action = "";
		try {
			const parsed: unknown = JSON.parse(payload);
			const record = asRecord(parsed);
			action = record ? (asText(record.action) ?? "") : "";
		} catch {
			return undefined;
		}
		const candidates = detectCandidates({
			deliveryId,
			event: stored.event,
			action,
			payload,
			receivedAt: 0,
		});
		return candidates.find((candidate) => candidate.dedupeKey === dedupeKey);
	}

	async function retryEmission(emission: KbPackEmission, summary: KbPackSummary): Promise<void> {
		const candidate = redetect(emission.deliveryId, emission.dedupeKey);
		if (!candidate) {
			deps.store.resolveKbPackEmission(emission.dedupeKey, {
				transport: "failed",
				detail: "work no longer detectable from its original delivery; retrying on backoff",
				now: now(),
			});
			return;
		}
		summary.candidates += 1;
		await processCandidate(candidate, emission.deliveryId, summary);
	}

	return {
		async runOnce(limit = 25): Promise<KbPackSummary> {
			const summary: KbPackSummary = {
				scanned: 0,
				candidates: 0,
				assembled: 0,
				events: 0,
				writebacks: 0,
				duplicates: 0,
				failed: 0,
			};
			if (deps.store.getKbPackState("baselined") === null) {
				const baselined = deps.store.baselineKbPackScans(now());
				deps.store.setKbPackState("baselined", String(now()));
				if (baselined > 0) {
					log(
						`ultrathink-review kb-packs: baselined ${baselined} pre-enablement deliveries (scanned, not acted on)`,
					);
				}
			}
			const deliveries = deps.store.listKbUnscannedDeliveries(limit);
			for (const delivery of deliveries) {
				summary.scanned += 1;
				try {
					const candidates = detectCandidates(delivery);
					for (const candidate of candidates) {
						summary.candidates += 1;
						await processCandidate(candidate, delivery.deliveryId, summary);
					}
				} catch (error) {
					// Fail open, always: a poison delivery is scanned and skipped.
					log(`ultrathink-review kb-packs: scan error: ${oneLine(error)}`);
				} finally {
					deps.store.recordKbPackScan(delivery.deliveryId, now());
				}
			}
			const stalePendings = deps.store.listStalePendingKbEmissions({
				now: now(),
				reclaimMs: PENDING_RECLAIM_MS,
				limit,
			});
			const dueFailures = deps.store.listDueFailedKbEmissions({
				now: now(),
				retryMs: FAILED_RETRY_MS,
				giveUpMs: FAILED_GIVE_UP_MS,
				limit,
			});
			for (const emission of [...stalePendings, ...dueFailures]) {
				try {
					await retryEmission(emission, summary);
				} catch (error) {
					log(`ultrathink-review kb-packs: retry error: ${oneLine(error)}`);
				}
			}
			return summary;
		},
	};
}
