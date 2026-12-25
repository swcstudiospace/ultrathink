// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The review continuum: one append-only log per pull request. Every review round, fix
 * attempt and wave is a node running the estate phase machine; a node's state is only
 * ever derived by folding the log, so the path from the first review to the merge stays
 * traceable. The continuum has no loops: another attempt is a new node.
 *
 * The log is descriptive. Nothing here feeds the review score or the merge gate; it
 * decides only who works the PR next (the CI fixer, a surface, or the owner).
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { createPhaseNode, type PhaseNode, type PhaseState } from "./kernel/driver.ts";
import type { PhaseEvent } from "./kernel/phase-state.machine.ts";

/** AI surfaces that can take a wave, and what each one runs. */
export const SURFACES = {
	muse: { name: "Muse", runtime: "Omega Prime" },
	duet: { name: "Duet", runtime: "Forge" },
} as const;

export type SurfaceId = keyof typeof SURFACES;
/** Who a wave is addressed to: a surface, or the repository owner when no surface is left. */
export type WaveAssignee = SurfaceId | "owner";

export function isSurfaceId(value: unknown): value is SurfaceId {
	return value === "muse" || value === "duet";
}

export function isWaveAssignee(value: unknown): value is WaveAssignee {
	return value === "owner" || isSurfaceId(value);
}

export function assigneeName(assignee: WaveAssignee): string {
	return assignee === "owner" ? "the owner" : SURFACES[assignee].name;
}

/** `OPEN` registers a node (state `proposed`); every other type is a kernel transition. */
type EntryType = "OPEN" | PhaseEvent["type"];

export interface ContinuumEntry {
	seq: number;
	/** `round-<n>`, `fix-<n>` or `wave-<n>`. */
	node: string;
	type: EntryType;
	/** ISO timestamp. */
	at: string;
	/** `driver`, a surface id, or a GitHub login. */
	actor: string;
	/** The node this one grew from (`OPEN` only). */
	after?: string;
	/** Who the wave is addressed to (`OPEN` of a wave node only). */
	assignee?: WaveAssignee;
	head?: string;
	/** Reason, question or remark. */
	note?: string;
	/** Required to land. */
	evidence?: string;
	/** Driver score of a finished review round. */
	score?: number;
	/** Open scored findings after a finished review round. */
	open?: number;
	/**
	 * A PR comment id: the one a surface or owner entry was folded from, else the
	 * newest comment when a wave opened or landed. A wave's two bound its window.
	 */
	ref?: number;
	/** `HOLD` of a wave the owner cancelled, which does not count against its surface. */
	cancelled?: true;
}

export interface ReviewContinuum {
	version: 1;
	/** owner/repo */
	repo: string;
	pr: number;
	entries: ContinuumEntry[];
	/** Newest PR comment id a run has seen. */
	seen?: number;
	/** Newest wave marker comment already decided; none at or below it is read again. */
	read?: number;
	/** Who had a wave that has since been shed from a very long log. */
	tried?: WaveAssignee[];
	/** Where the newest shed surface wave's comment window ended. */
	heldUpTo?: number;
}

export type NewEntry = Omit<ContinuumEntry, "seq">;

export interface NodeView {
	id: string;
	state: PhaseState;
	after?: string;
	assignee?: WaveAssignee;
	entries: ContinuumEntry[];
}

const NOTE_LIMIT = 240;

/** Cuts free text on a code point boundary, so a surrogate pair is never split. */
function clip(text: string, limit: number): string {
	return text.length <= limit ? text : [...text].slice(0, limit).join("");
}

export function createContinuum(repo: string, pr: number): ReviewContinuum {
	return { version: 1, repo, pr, entries: [] };
}

function toPhaseEvent(entry: NewEntry): PhaseEvent | undefined {
	const at = entry.at;
	const note = entry.note ?? "";
	switch (entry.type) {
		case "OPEN":
			return undefined;
		case "ACTIVATE":
			return { type: "ACTIVATE", at };
		case "GATE":
			return { type: "GATE", at, question: note };
		case "GATE_APPROVE":
			return { type: "GATE_APPROVE", at, ...(note ? { note } : {}) };
		case "GATE_REJECT":
			return { type: "GATE_REJECT", at, reason: note };
		case "LAND":
			return { type: "LAND", at, evidenceRef: entry.evidence ?? "" };
		case "HOLD":
			return { type: "HOLD", at, reason: note };
		case "BLOCK":
			return { type: "BLOCK", at, reason: note };
		case "RESUME":
			return { type: "RESUME", at };
		case "REPROPOSE":
			return { type: "REPROPOSE", at, ...(note ? { note } : {}) };
	}
}

interface Replayed {
	machine: PhaseNode;
	view: NodeView;
}

/** Applies one entry to the replay map; false when the kernel refuses it. */
function apply(nodes: Map<string, Replayed>, entry: ContinuumEntry): boolean {
	const existing = nodes.get(entry.node);
	if (entry.type === "OPEN") {
		if (existing) return false;
		nodes.set(entry.node, {
			machine: createPhaseNode({ nodeId: entry.node, title: entry.node, owner: entry.actor }),
			view: {
				id: entry.node,
				state: "proposed",
				...(entry.after ? { after: entry.after } : {}),
				...(entry.assignee ? { assignee: entry.assignee } : {}),
				entries: [entry],
			},
		});
		return true;
	}
	const event = toPhaseEvent(entry);
	if (!existing || !event || existing.machine.send(event) === null) return false;
	existing.view.state = existing.machine.state();
	existing.view.entries.push(entry);
	return true;
}

interface Replay {
	/** Entries folded so far; a mismatch means the log was changed elsewhere. */
	count: number;
	nodes: Map<string, Replayed>;
}

/** Each log's folded state, so appending stays linear in the log's length. */
const REPLAYS = new WeakMap<ReviewContinuum, Replay>();

function replayOf(continuum: ReviewContinuum): Replay {
	let replay = REPLAYS.get(continuum);
	if (!replay || replay.count !== continuum.entries.length) {
		const nodes = new Map<string, Replayed>();
		for (const entry of continuum.entries) apply(nodes, entry);
		replay = { count: continuum.entries.length, nodes };
		REPLAYS.set(continuum, replay);
	}
	return replay;
}

/** Folds the log into its nodes, in the order they were opened. */
export function foldContinuum(continuum: ReviewContinuum): NodeView[] {
	return [...replayOf(continuum).nodes.values()].map(({ view }) => ({
		...view,
		entries: [...view.entries],
	}));
}

/**
 * Appends an entry if the kernel accepts it from the node's current state. A refusal
 * changes nothing and is never recorded (SPEC §3).
 */
export function appendEntry(continuum: ReviewContinuum, entry: NewEntry): boolean {
	const flat = entry.note?.replace(/\s+/g, " ").trim();
	const note = flat === undefined ? undefined : clip(flat, NOTE_LIMIT);
	const candidate: ContinuumEntry = {
		...entry,
		...(note === undefined ? {} : { note }),
		seq: (continuum.entries.at(-1)?.seq ?? 0) + 1,
	};
	const replay = replayOf(continuum);
	if (!apply(replay.nodes, candidate)) return false;
	continuum.entries.push(candidate);
	replay.count++;
	return true;
}

export const CONTINUUM_MARKER = "review-continuum:v1";

/** Encoded size a block may reach before older notes are dropped; GitHub caps a comment at 65536. */
const BLOCK_LIMIT = 16_000;
/** Bound on the inflated log, so a hostile block cannot exhaust memory. */
const INFLATE_LIMIT = 1_000_000;

/** The encoded log, or undefined when a reader would refuse it or the comment would not hold it. */
function encode(continuum: ReviewContinuum): string | undefined {
	const json = Buffer.from(JSON.stringify(continuum), "utf8");
	if (json.length > INFLATE_LIMIT) return undefined;
	const encoded = gzipSync(json).toString("base64");
	return encoded.length <= BLOCK_LIMIT ? encoded : undefined;
}

/** Entries whose note carries a reason or question that must survive shedding. */
const REASON_TYPES: ReadonlySet<string> = new Set(["GATE", "GATE_REJECT", "HOLD", "BLOCK"]);

/** Trims the free text of all but the newest entries, keeping every transition. */
function shedNotes(continuum: ReviewContinuum, reasonLimit: number): ReviewContinuum {
	const keepFrom = continuum.entries.length - 20;
	return {
		...continuum,
		entries: continuum.entries.map((entry, index) => {
			if (index >= keepFrom || entry.note === undefined) return entry;
			if (REASON_TYPES.has(entry.type)) {
				return { ...entry, note: clip(entry.note, reasonLimit) };
			}
			const { note: _note, ...rest } = entry;
			return rest;
		}),
	};
}

/**
 * Sheds the oldest tenth of the round and fix nodes. Once only waves are left, sheds
 * the oldest wave, keeping who had it and where its comment window ended. The newest
 * wave always stays: it may be open, and node numbering continues from it.
 */
function dropOldestNodes(continuum: ReviewContinuum): ReviewContinuum {
	const nodes = [...new Set(continuum.entries.map((entry) => entry.node))];
	const attempts = nodes.filter((node) => !node.startsWith("wave-"));
	const dropped = new Set(
		attempts.length > 0
			? attempts.slice(0, Math.ceil(attempts.length / 10))
			: nodes.slice(0, Math.min(Math.ceil(nodes.length / 10), nodes.length - 1)),
	);
	const kept: ReviewContinuum = {
		...continuum,
		entries: continuum.entries.filter((entry) => !dropped.has(entry.node)),
	};
	if (attempts.length > 0) return kept;
	for (const wave of foldContinuum(continuum).filter((node) => dropped.has(node.id))) {
		const end = wave.entries.at(-1);
		if (wave.assignee && !end?.cancelled) {
			kept.tried = [...new Set([...(kept.tried ?? []), wave.assignee])];
		}
		if (isSurfaceId(wave.assignee)) {
			// No closing comment id: the window never closed, so it stays closed to waivers.
			kept.heldUpTo = Math.max(kept.heldUpTo ?? 0, end?.ref ?? Number.MAX_SAFE_INTEGER);
		}
	}
	return kept;
}

/** The hidden HTML comment carrying the log inside the verdict comment. */
export function continuumBlock(continuum: ReviewContinuum): string {
	// Free text goes first, oldest nodes only when a very long PR still does not fit.
	let smallest = continuum;
	let encoded = encode(smallest);
	for (const reasonLimit of [Number.MAX_SAFE_INTEGER, 48, 1]) {
		if (encoded !== undefined) break;
		smallest = shedNotes(continuum, reasonLimit);
		encoded = encode(smallest);
	}
	while (encoded === undefined) {
		const next = dropOldestNodes(smallest);
		if (next.entries.length === smallest.entries.length) break;
		smallest = next;
		encoded = encode(smallest);
	}
	return `<!-- ${CONTINUUM_MARKER} ${encoded ?? ""} -->`;
}

const BLOCK_PATTERN = new RegExp(`<!-- ${CONTINUUM_MARKER} ([A-Za-z0-9+/=]+) -->`, "g");

const ENTRY_TYPES: ReadonlySet<string> = new Set([
	"OPEN",
	"ACTIVATE",
	"GATE",
	"GATE_APPROVE",
	"GATE_REJECT",
	"LAND",
	"HOLD",
	"BLOCK",
	"RESUME",
	"REPROPOSE",
]);

const NODE_PATTERN = /^(?:round|fix|wave)-\d{1,15}$/;

function optional<T>(value: unknown, test: (v: unknown) => v is T): T | undefined {
	return test(value) ? value : undefined;
}
const isText = (v: unknown): v is string => typeof v === "string";
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function parseEntry(raw: unknown): NewEntry | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const r = raw as Record<string, unknown>;
	if (!isText(r.node) || !NODE_PATTERN.test(r.node)) return undefined;
	if (!isText(r.type) || !ENTRY_TYPES.has(r.type)) return undefined;
	if (!isText(r.at) || !isText(r.actor)) return undefined;
	const entry: NewEntry = {
		node: r.node,
		type: r.type as EntryType,
		at: r.at,
		actor: r.actor,
	};
	const after = optional(r.after, isText);
	if (after !== undefined) entry.after = after;
	if (isWaveAssignee(r.assignee)) entry.assignee = r.assignee;
	const head = optional(r.head, isText);
	if (head !== undefined) entry.head = head;
	const note = optional(r.note, isText);
	if (note !== undefined) entry.note = note;
	const evidence = optional(r.evidence, isText);
	if (evidence !== undefined) entry.evidence = evidence;
	const score = optional(r.score, isCount);
	if (score !== undefined) entry.score = score;
	const open = optional(r.open, isCount);
	if (open !== undefined) entry.open = open;
	const ref = optional(r.ref, isCount);
	if (ref !== undefined) entry.ref = ref;
	if (r.cancelled === true && entry.type === "HOLD") entry.cancelled = true;
	return entry;
}

/**
 * Reads the log back from a verdict comment body. Only the last block counts, every
 * entry is re-validated and re-run through the kernel, and anything unusable yields
 * undefined so the caller starts a fresh log.
 */
export function parseContinuum(body: string): ReviewContinuum | undefined {
	const match = [...body.matchAll(BLOCK_PATTERN)].at(-1);
	if (!match) return undefined;
	try {
		const json = gunzipSync(Buffer.from(match[1] as string, "base64"), {
			maxOutputLength: INFLATE_LIMIT,
		}).toString("utf8");
		const parsed = JSON.parse(json) as Partial<ReviewContinuum> | null;
		if (
			!parsed ||
			parsed.version !== 1 ||
			typeof parsed.repo !== "string" ||
			typeof parsed.pr !== "number" ||
			!Array.isArray(parsed.entries)
		) {
			return undefined;
		}
		const continuum = createContinuum(parsed.repo, parsed.pr);
		if (isCount(parsed.seen)) continuum.seen = parsed.seen;
		if (isCount(parsed.read)) continuum.read = parsed.read;
		if (isCount(parsed.heldUpTo)) continuum.heldUpTo = parsed.heldUpTo;
		if (Array.isArray(parsed.tried)) continuum.tried = parsed.tried.filter(isWaveAssignee);
		for (const raw of parsed.entries) {
			const entry = parseEntry(raw);
			if (entry) appendEntry(continuum, entry);
		}
		return continuum;
	} catch {
		return undefined;
	}
}
