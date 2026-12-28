// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PhaseLoopState } from "./phase-loop.ts";

/**
 * Deterministic projection of a phase-loop record into generated
 * STATE.md / ROADMAP.md fragments (program Phase 1, GSD phase 120).
 *
 * The FSM record is the sole writer of lifecycle truth; these fragments are a
 * generated projection. Same record + same `generatedAt` always yields
 * byte-identical output. `correlationId` is the effective id (explicit option
 * wins, else the record's field, else `null`) and is part of the canonical bytes.
 */

/** Canonical GSD phase order. A record's `phaseOrder` is a prefix of this list. */
const CANONICAL_PHASE_ORDER = ["Discuss", "Plan", "Execute", "Verify", "Ship"] as const;

/** Stamp embedded in every generated fragment. */
interface ProjectionStamp {
	runtimeId: string;
	transitionSeq: number;
	checksum: string;
	generatedAt: string;
	correlationId: string | null;
}

/** Output of projecting one record. */
export interface ProjectionResult {
	stamp: ProjectionStamp;
	/** Canonical JSON the checksum is computed over (stable key order). */
	canonicalJson: string;
	checksum: string;
	stateFragment: string;
	roadmapFragment: string;
}

export interface ProjectOptions {
	/** Caller-supplied timestamp. Defaults to now; pass a fixed value for byte-identical replays. */
	generatedAt?: string;
	/**
	 * Explicit correlation id for this render. Wins over the record's field;
	 * defaults to the record's field, else null (byte-identical to the old stub output).
	 */
	correlationId?: string | null;
}

/** Derives the transition sequence for a record: explicit field wins, else the ring's max seq, else 0. */
export function transitionSeqOf(record: PhaseLoopState): number {
	if (typeof record.transitionSeq === "number") return record.transitionSeq;
	const ring: unknown = "transitions" in record ? record.transitions : undefined;
	if (Array.isArray(ring)) {
		let max: number | undefined;
		for (const entry of ring) {
			if (
				entry !== null &&
				typeof entry === "object" &&
				"seq" in entry &&
				typeof entry.seq === "number"
			) {
				if (max === undefined || entry.seq > max) max = entry.seq;
			}
		}
		if (max !== undefined) return max;
	}
	return 0;
}

/** Stable-key JSON encoding: object keys sorted recursively, arrays keep order. */
export function canonicalize(value: unknown): string {
	if (value === null) return "null";
	switch (typeof value) {
		case "string":
			return JSON.stringify(value);
		case "number":
			return Number.isFinite(value) ? JSON.stringify(value) : "null";
		case "boolean":
			return value ? "true" : "false";
		case "bigint":
			return JSON.stringify(value.toString());
		default:
			break;
	}
	if (Array.isArray(value)) {
		const items = value.map((item) =>
			item === undefined || typeof item === "function" || typeof item === "symbol"
				? "null"
				: canonicalize(item),
		);
		return `[${items.join(",")}]`;
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>).filter(
			([, v]) => v !== undefined && typeof v !== "function" && typeof v !== "symbol",
		);
		entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
	}
	return "null";
}

/** Canonical payload bound by the checksum. `correlationId` is the effective id: the explicit param wins, else the record's field, else null. */
export function projectionCanonicalJson(
	record: PhaseLoopState,
	generatedAt: string,
	correlationId?: string | null,
): string {
	const seq = transitionSeqOf(record);
	return canonicalize({
		closedBy: record.closedBy ?? null,
		correlationId: correlationId ?? record.correlationId ?? null,
		counts: {
			executeStarts: record.executeStarts,
			humanItems: record.humanItems.length,
			operatorConfirmations: record.operatorConfirmations,
			shipStarts: record.shipStarts,
		},
		generatedAt,
		graphId: record.graphId ?? null,
		phases: [...record.phaseOrder],
		runtimeId: record.runtimeId,
		transitionSeq: seq,
	});
}

export function checksumOfCanonical(canonicalJson: string): string {
	return createHash("sha256").update(canonicalJson, "utf8").digest("hex");
}

function stampComment(stamp: ProjectionStamp): string {
	return (
		`<!-- ultrathink-projection runtimeId=${JSON.stringify(stamp.runtimeId)} ` +
		`transitionSeq=${stamp.transitionSeq} checksum=${JSON.stringify(stamp.checksum)} ` +
		`generatedAt=${JSON.stringify(stamp.generatedAt)} correlationId=${JSON.stringify(stamp.correlationId)} -->`
	);
}

function phaseStatus(record: PhaseLoopState): Array<{ name: string; done: boolean }> {
	const recorded = new Set<string>(record.phaseOrder);
	return CANONICAL_PHASE_ORDER.map((name) => ({ done: recorded.has(name), name }));
}

/** Renders one record into stamped STATE.md / ROADMAP.md fragments. Deterministic. */
export function projectPhaseLoop(
	record: PhaseLoopState,
	options: ProjectOptions = {},
): ProjectionResult {
	const generatedAt = options.generatedAt ?? new Date().toISOString();
	const correlationId = options.correlationId ?? record.correlationId ?? null;
	const transitionSeq = transitionSeqOf(record);
	const canonicalJson = projectionCanonicalJson(record, generatedAt, correlationId);
	const checksum = checksumOfCanonical(canonicalJson);
	const stamp: ProjectionStamp = {
		checksum,
		correlationId,
		generatedAt,
		runtimeId: record.runtimeId,
		transitionSeq,
	};
	const head = stampComment(stamp);
	const phases = phaseStatus(record);
	const recordedList =
		record.phaseOrder.length > 0 ? record.phaseOrder.join(", ") : "(none recorded)";

	const stateFragment = [
		head,
		`## Runtime ${record.runtimeId} (transition #${transitionSeq})`,
		"",
		`- checksum: \`${checksum}\``,
		`- generated at: ${generatedAt}`,
		`- correlationId: ${correlationId === null ? "null (stub; Phase 4 fills it)" : correlationId}`,
		`- phases recorded: ${recordedList}`,
		`- graph: ${record.graphId ?? "(none)"}`,
		`- closed: ${record.closedBy ? `${record.closedBy.kind}:${record.closedBy.recordId}` : "(open)"}`,
		"",
	].join("\n");

	const roadmapFragment = [
		head,
		`## Roadmap projection for ${record.runtimeId} (transition #${transitionSeq})`,
		"",
		...phases.map((p) => `- [${p.done ? "x" : " "}] ${p.name}`),
		"",
		`- checksum: \`${checksum}\``,
		"",
	].join("\n");

	return { canonicalJson, checksum, roadmapFragment, stamp, stateFragment };
}

/** Recomputes the checksum over the record and compares it to the result. */
export function verifyProjection(record: PhaseLoopState, result: ProjectionResult): boolean {
	if (result.checksum !== result.stamp.checksum) return false;
	if (result.stamp.runtimeId !== record.runtimeId) return false;
	if (result.stamp.transitionSeq !== transitionSeqOf(record)) return false;
	const expected = projectionCanonicalJson(
		record,
		result.stamp.generatedAt,
		result.stamp.correlationId,
	);
	if (expected !== result.canonicalJson) return false;
	return checksumOfCanonical(expected) === result.checksum;
}

/** Stamp marker identifying generated fragments. */
const STAMP_MARKER = "<!-- ultrathink-projection ";

/** Parses the stamp comment of a generated fragment. Undefined when absent or malformed. */
function parseStamp(text: string): { checksum: string; generatedAt: string } | undefined {
	const start = text.indexOf(STAMP_MARKER);
	if (start === -1) return undefined;
	const end = text.indexOf("-->", start);
	if (end === -1) return undefined;
	const head = text.slice(start, end);
	const checksum = /checksum="([0-9a-f]{64})"/.exec(head)?.[1];
	const generatedAt = /generatedAt="([^"]+)"/.exec(head)?.[1];
	if (checksum === undefined || generatedAt === undefined) return undefined;
	return { checksum, generatedAt };
}

/**
 * One `<file>: expected <sha> actual <sha>` line per stale fragment under `root`, empty when clean. Fragments are files
 * whose name contains STATE (stateFragment) or ROADMAP (roadmapFragment), including `*.fragment.md` fixtures. A fragment
 * whose stamp is absent or malformed is stale (hand-written, never generated), and so is a root missing either one.
 */
export function staleFragments(root: string, record: PhaseLoopState): string[] {
	const sha256Hex = (text: string): string =>
		createHash("sha256").update(text, "utf8").digest("hex");
	const lines: string[] = [];
	const found = new Set<"state" | "roadmap">();
	for (const entry of readdirSync(root).sort()) {
		if (!entry.endsWith(".md")) continue;
		const upper = entry.toUpperCase();
		const kind = upper.includes("STATE")
			? "state"
			: upper.includes("ROADMAP")
				? "roadmap"
				: undefined;
		if (kind === undefined) continue;
		found.add(kind);
		const file = join(root, entry);
		const onDisk = readFileSync(file, "utf8");
		const stamp = parseStamp(onDisk);
		const rendered =
			stamp === undefined
				? undefined
				: projectPhaseLoop(record, { generatedAt: stamp.generatedAt });
		const expectedBytes =
			rendered === undefined
				? undefined
				: kind === "state"
					? rendered.stateFragment
					: rendered.roadmapFragment;
		if (expectedBytes === undefined || sha256Hex(expectedBytes) !== sha256Hex(onDisk)) {
			lines.push(
				`${file}: expected ${expectedBytes === undefined ? "missing-fragment" : sha256Hex(expectedBytes)} actual ${sha256Hex(onDisk)}`,
			);
		}
	}
	// A deleted fragment is stale too: a check over no fragments proves nothing.
	const missing = (["state", "roadmap"] as const).filter((kind) => !found.has(kind));
	if (missing.length === 0) return lines;
	const rendered = projectPhaseLoop(record);
	for (const kind of missing) {
		const bytes = kind === "state" ? rendered.stateFragment : rendered.roadmapFragment;
		lines.push(
			`${join(root, `${kind.toUpperCase()}.md`)}: expected ${sha256Hex(bytes)} actual missing-fragment`,
		);
	}
	return lines;
}

/**
 * CLI honoring the contract pinned in policy/projection-check.test.ts:
 * `bun projection.ts --check --root <dir>` regenerates every fragment in memory
 * from `<dir>/record.json`, writes nothing. Exit 0 silent when clean; exit 1 with
 * one line per stale fragment (see staleFragments); exit 2 on usage errors.
 */
if (import.meta.main) {
	const argv = process.argv.slice(2);
	if (argv.length !== 3 || argv[0] !== "--check" || argv[1] !== "--root" || argv[2] === undefined) {
		console.error("usage: bun projection.ts --check --root <dir>");
		process.exit(2);
	}
	const root = resolve(argv[2]);
	const recordPath = join(root, "record.json");
	if (!existsSync(recordPath)) {
		console.error(`${recordPath}: no record.json; refusing to check an empty root`);
		process.exit(1);
	}
	const record = JSON.parse(readFileSync(recordPath, "utf8")) as PhaseLoopState;
	const lines = staleFragments(root, record);
	for (const line of lines) console.log(line);
	process.exit(lines.length > 0 ? 1 : 0);
}
