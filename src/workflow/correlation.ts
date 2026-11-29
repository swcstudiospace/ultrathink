// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { randomInt } from "node:crypto";

/**
 * Graph-level correlation ID for program Phase 4 (GSD phase 123, ADR-0018).
 *
 * One id is minted per uplift and stamped everywhere the graph is stamped
 * (Linear footer, Notion row, uplift XML header, graph node metadata, handoff
 * payloads) so a single log-safe token traces one uplift end to end:
 * spec → record → projection → trackers → handoffs.
 *
 * Format: `corr_<9-char base36 ms-epoch, zero-padded>_<4-char base36 random>`
 * (e.g. `corr_0abcdef12_3x7q`). URL-safe, log-safe, and lexicographically
 * time-sortable: ids minted at increasing timestamps sort in creation order.
 *
 * This is NOT the omp transport `correlationId` (`src/host/omp.ts`,
 * `src/host/uplift-delivery.ts`): that one is an optional per-invocation
 * opaque string for a single host call, while this one is graph-scoped and
 * minted exactly once per uplift (regeneration must not remint).
 */

/** Wire format of a correlation ID. Lowercase base36 in both parts. */
const CORRELATION_RE = /^corr_[0-9a-z]{9}_[0-9a-z]{4}$/;

const TIME_PART_LENGTH = 9;
const RANDOM_PART_LENGTH = 4;
/** 36^4 possible random suffixes per millisecond. */
const RANDOM_SPACE = 36 ** RANDOM_PART_LENGTH;

/** A successfully parsed correlation ID. */
export interface ParsedCorrelationId {
	correlationId: string;
	/** Milliseconds since epoch embedded in the time part. */
	mintedAtMs: number;
	/** ISO-8601 rendering of `mintedAtMs`. */
	mintedAtIso: string;
	/** The 4-char random suffix (entropy, not a timestamp). */
	randomSuffix: string;
}

/**
 * Mint a fresh correlation ID. `nowMs` exists for deterministic replays and
 * tests; callers always omit it. Each call draws fresh entropy via
 * `crypto.randomInt`, so two mints at the same millisecond still differ
 * (up to the 36^4 suffix space).
 */
export function mintCorrelationId(nowMs: number = Date.now()): string {
	if (!Number.isFinite(nowMs) || nowMs < 0) {
		throw new RangeError(
			`mintCorrelationId requires a non-negative finite timestamp, got ${nowMs}`,
		);
	}
	const timePart = Math.floor(nowMs)
		.toString(36)
		.padStart(TIME_PART_LENGTH, "0")
		.slice(-TIME_PART_LENGTH);
	const randomPart = randomInt(0, RANDOM_SPACE).toString(36).padStart(RANDOM_PART_LENGTH, "0");
	return `corr_${timePart}_${randomPart}`;
}

/** Type guard: true only for strings in exact `corr_<9b36>_<4b36>` format. */
export function isCorrelationId(value: unknown): value is string {
	return typeof value === "string" && CORRELATION_RE.test(value);
}

/**
 * Split a correlation ID into its timestamp and random parts.
 * Returns `null` for anything `isCorrelationId` rejects.
 */
export function parseCorrelationId(value: string): ParsedCorrelationId | null {
	if (!isCorrelationId(value)) {
		return null;
	}
	const timePart = value.slice("corr_".length, "corr_".length + TIME_PART_LENGTH);
	const randomSuffix = value.slice(-RANDOM_PART_LENGTH);
	const mintedAtMs = Number.parseInt(timePart, 36);
	if (!Number.isFinite(mintedAtMs)) {
		return null;
	}
	return {
		correlationId: value,
		mintedAtMs,
		mintedAtIso: new Date(mintedAtMs).toISOString(),
		randomSuffix,
	};
}
