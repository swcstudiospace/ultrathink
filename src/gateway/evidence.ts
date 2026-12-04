// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Graph evidence status through the desk gateway: the events count, the hourly
 * (memo-only, roots-only) root and how far anchoring has got, plus the anchor
 * verification verdict when the fabric has checked one.
 *
 * Fail-open, like `desk_brief` (`./substrate.ts`) and the loop recall
 * (`./loop-recall.ts`): a gateway failure, an aborted signal or an invalid
 * graph id is the typed `unreachable` status and the caller carries on as
 * before. Anchoring is asynchronous, so `pending` and `not-yet` are reported
 * as themselves: nothing here claims `anchored` without the fabric saying so,
 * and no verdict is invented. A FAILED verification (`verdict.ok === false`)
 * is carried through untouched so the caller can treat it as blocking.
 */
import { createGatewayClient } from "./client.ts";
import type { ResolvedGateway } from "./settings.ts";
import { GRAPH_ID_PATTERN } from "./types.ts";
import { isRecord } from "../shared.ts";

/** How far the hourly root's anchoring has got. `unreachable` means the fabric could not be read at all. */
export type EvidenceAnchorState = "anchored" | "pending" | "not-yet" | "unreachable";

/** The anchor verification verdict, when the fabric has checked one. */
export interface EvidenceVerdict {
	ok: boolean;
	at: string;
}

/** One graph's evidence position as read from the fabric at `readAt`. */
export interface EvidenceStatus {
	events: number;
	/** The hourly root, when the fabric has one; absent when there is none. */
	hourlyRoot?: string;
	anchorState: EvidenceAnchorState;
	/** Present only when the fabric reported a verification. */
	verdict?: EvidenceVerdict;
	/** ISO timestamp of the read, for staleness checks. */
	readAt: string;
}

export interface EvidenceStatusInput {
	graphId: string;
	signal?: AbortSignal;
	/** Clock for the read stamp; defaults to `Date.now`. */
	now?: () => number;
}

const MAX_ROOT_CHARS = 256;

function word(value: unknown): string {
	return typeof value === "string" ? value.trim().slice(0, MAX_ROOT_CHARS) : "";
}

function count(value: unknown): number {
	if (Array.isArray(value)) return value.length;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function parseAnchorState(raw: unknown, hasRoot: boolean): EvidenceAnchorState {
	const normalized = typeof raw === "string" ? raw.trim().toLowerCase().replace(/_/g, "-") : "";
	if (normalized === "anchored") return "anchored";
	if (normalized === "pending") return "pending";
	if (normalized === "not-yet") return "not-yet";
	// No explicit state: a root that exists but is not stated to be anchored
	// is mid-flight, never anchored; no root at all is not-yet.
	return hasRoot ? "pending" : "not-yet";
}

function parseVerdict(
	source: Record<string, unknown>,
	readAt: string,
): EvidenceVerdict | undefined {
	const record = isRecord(source.verdict)
		? source.verdict
		: isRecord(source.verification)
			? source.verification
			: undefined;
	if (record) {
		const ok = record.ok ?? record.verified ?? record.passed;
		if (typeof ok === "boolean") {
			const at = word(record.at ?? record.verified_at ?? record.checked_at);
			return { ok, at: at || readAt };
		}
	}
	const flat = source.verdict_ok ?? source.verified;
	if (typeof flat === "boolean") {
		const at = word(source.verified_at ?? source.verdict_at);
		return { ok: flat, at: at || readAt };
	}
	return undefined;
}

function parseStatus(payload: Record<string, unknown>, readAt: string): EvidenceStatus {
	const source = isRecord(payload.evidence) ? payload.evidence : payload;
	const events = count(
		source.events ?? source.events_count ?? source.eventsCount ?? source.event_count,
	);
	const hourlyRoot = word(
		source.hourly_root ?? source.hourlyRoot ?? source.hourly_root_hash ?? source.root,
	);
	const anchorState = parseAnchorState(
		source.anchor_state ?? source.anchorState,
		hourlyRoot !== "",
	);
	const verdict = parseVerdict(source, readAt);
	return {
		events,
		...(hourlyRoot ? { hourlyRoot } : {}),
		anchorState,
		...(verdict ? { verdict } : {}),
		readAt,
	};
}

function unreachable(readAt: string): EvidenceStatus {
	return { events: 0, anchorState: "unreachable", readAt };
}

/** Evidence status for one graph id, fail-open: any failure is the typed `unreachable` status. Never throws. */
export async function evidenceStatus(
	gateway: ResolvedGateway,
	input: EvidenceStatusInput,
	fetchImpl?: typeof fetch,
): Promise<EvidenceStatus> {
	const now = input.now ?? Date.now;
	const readAt = new Date(now()).toISOString();
	if (input.signal?.aborted) return unreachable(readAt);
	if (!GRAPH_ID_PATTERN.test(input.graphId)) return unreachable(readAt);
	try {
		const client = createGatewayClient({ ...gateway, fetch: fetchImpl, signal: input.signal });
		const result = await client.call("desk_evidence_status", { graph_id: input.graphId });
		if (!result.ok) return unreachable(readAt);
		return parseStatus(result.value, readAt);
	} catch {
		// reason: an unreachable fabric must read as unreachable, never as a thrown call
		return unreachable(readAt);
	}
}
