// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { LinearConfig, NotionConfig, PlaneConfig, TrackConfig } from "../config.ts";
import { MAX_TIMER_MS, nonEmpty } from "./fields.ts";

export function mergeNotion(
	notion: Record<string, unknown> | undefined,
	defaults: NotionConfig,
): NotionConfig {
	if (!notion) return defaults;
	return { dataSourceUrl: nonEmpty(notion.dataSourceUrl, defaults.dataSourceUrl) };
}

export function mergeLinear(
	linear: Record<string, unknown> | undefined,
	defaults: LinearConfig,
): LinearConfig {
	if (!linear) return defaults;
	return { team: nonEmpty(linear.team, defaults.team) };
}

export function mergePlane(
	plane: Record<string, unknown> | undefined,
	defaults: PlaneConfig,
): PlaneConfig {
	if (!plane) return defaults;
	const baseUrl = nonEmpty(plane.baseUrl, defaults.baseUrl ?? "");
	return {
		workspace: nonEmpty(plane.workspace, defaults.workspace),
		...(baseUrl ? { baseUrl } : {}),
	};
}

export function mergeTrack(
	track: Record<string, unknown> | undefined,
	defaults: TrackConfig,
): TrackConfig {
	if (!track) return defaults;
	return {
		enabled: typeof track.enabled === "boolean" ? track.enabled : defaults.enabled,
		budgetMs:
			typeof track.budgetMs === "number" && Number.isFinite(track.budgetMs) && track.budgetMs >= 0
				? Math.min(track.budgetMs, MAX_TIMER_MS)
				: defaults.budgetMs,
		concurrency:
			typeof track.concurrency === "number" &&
			Number.isFinite(track.concurrency) &&
			track.concurrency >= 1
				? Math.floor(track.concurrency)
				: defaults.concurrency,
	};
}

export function tightenTrack(
	track: Record<string, unknown> | undefined,
	base: TrackConfig,
): TrackConfig {
	if (!track) return base;
	return { ...base, enabled: track.enabled === false ? false : base.enabled };
}

/** Default Linear issue prefix offered by the `ultrathink-init` prompt. Never hard-coded anywhere else. */
export const DEFAULT_LINEAR_PREFIX = "SPE";

/** Why a Linear issue prefix was refused; surfaced verbatim so the CLI can name the reason. */
type LinearPrefixReason =
	| "empty"
	| "too-short"
	| "too-long"
	| "must-start-with-letter"
	| "invalid-characters";

export type LinearPrefixResult =
	| { ok: true; prefix: string }
	| { ok: false; reason: LinearPrefixReason };

/**
 * Validates a Linear issue prefix (`SPE` style: 2-8 uppercase alphanumerics, letter first).
 * Pure: no I/O, no credentials. The raw value is never echoed back, only the named reason.
 */
export function validateLinearPrefix(raw: string): LinearPrefixResult {
	const prefix = raw.trim().toUpperCase();
	if (!prefix) return { ok: false, reason: "empty" };
	if (prefix.length < 2) return { ok: false, reason: "too-short" };
	if (prefix.length > 8) return { ok: false, reason: "too-long" };
	if (!/^[A-Z]/.test(prefix)) return { ok: false, reason: "must-start-with-letter" };
	if (!/^[A-Z0-9]+$/.test(prefix)) return { ok: false, reason: "invalid-characters" };
	return { ok: true, prefix };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Lenient read of `linear.issuePrefix` from the JSON config at `path`. Undefined when the file is
 * missing, unparsable, or holds no non-empty prefix. Never throws; never touches the credential store.
 */
export function readLinearPrefixFile(path: string): string | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	let config: unknown;
	try {
		config = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isObjectRecord(config)) return undefined;
	const linear = config.linear;
	if (!isObjectRecord(linear)) return undefined;
	const prefix = linear.issuePrefix;
	return typeof prefix === "string" && prefix.trim() ? prefix.trim() : undefined;
}

/**
 * Persists a validated Linear issue prefix as `linear.issuePrefix` in the JSON config at `path`,
 * keeping every other key. Creates the file (owner-only) and its directory when missing.
 * Idempotent: when the stored prefix already equals the validated one nothing is written and
 * `unchanged` is true. Writes only the prefix string: credentials never pass through here, so none
 * can land in the config. Throws `invalid Linear prefix (reason: <reason>)` for a bad prefix and
 * `cannot update <path> (reason: invalid-json)` for a non-object file.
 */
export function writeLinearPrefixFile(
	path: string,
	prefix: string,
): { path: string; unchanged: boolean } {
	const validated = validateLinearPrefix(prefix);
	if (!validated.ok) throw new Error(`invalid Linear prefix (reason: ${validated.reason})`);
	let config: Record<string, unknown> = {};
	if (existsSync(path)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			parsed = undefined;
		}
		if (!isObjectRecord(parsed)) {
			throw new Error(`cannot update ${path} (reason: invalid-json)`);
		}
		config = parsed;
		const current = parsed.linear;
		if (isObjectRecord(current) && current.issuePrefix === validated.prefix) {
			return { path, unchanged: true };
		}
	}
	const linear = config.linear;
	const linearRecord: Record<string, unknown> = isObjectRecord(linear) ? { ...linear } : {};
	const next = { ...config, linear: { ...linearRecord, issuePrefix: validated.prefix } };
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
	else writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
	return { path, unchanged: false };
}
