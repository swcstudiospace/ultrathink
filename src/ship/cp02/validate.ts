// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CP02 fail-closed validation (VEYRA Wave 2). The TypeScript analogue of
 * the pilot's `require`/`indexed`/`ident`/`digest`/`amount` discipline:
 * exact field sets (unknown or missing fields refuse), ID charset and
 * length, 64-hex digests, non-negative safe-integer amounts, and
 * conflicting-duplicate refusal (identical duplicates collapse, exactly
 * as the pilot). Every refusal is a thrown {@link Cp02Invalid} - the
 * analogue of the pilot's exit-2 refusal. Nothing here coerces: a value
 * that is not already the right shape is refused, never repaired.
 */
import type { Cp02Attempt, Cp02BillingRow, Cp02Review, Cp02Task } from "./types.ts";

export class Cp02Invalid extends Error {
	constructor(message: string) {
		super(message);
		this.name = "Cp02Invalid";
	}
}

export function requireCp02(ok: boolean, message: string): asserts ok {
	if (!ok) throw new Cp02Invalid(message);
}

const IDENT_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;

export function isIdent(value: unknown): value is string {
	return typeof value === "string" && IDENT_RE.test(value);
}

export function isDigest(value: unknown): value is string {
	return typeof value === "string" && DIGEST_RE.test(value);
}

/** Non-negative safe integer (the pilot's `amount`: a true int, never a bool/float). */
export function isAmount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactFields(row: Record<string, unknown>, fields: readonly string[]): boolean {
	const keys = Object.keys(row);
	return keys.length === fields.length && fields.every((f) => Object.hasOwn(row, f));
}

/**
 * Index rows by their key field, pilot `indexed()` semantics: each row
 * must be an object with exactly `fields`, the key must be a valid ident,
 * and a repeated key must carry an identical row (identical duplicates
 * collapse; conflicting duplicates refuse).
 */
export function indexed<T extends Record<string, unknown>>(
	rows: unknown,
	key: string,
	fields: readonly string[],
): Map<string, T> {
	requireCp02(Array.isArray(rows), `${key}: expected array`);
	const out = new Map<string, T>();
	for (const row of rows as unknown[]) {
		requireCp02(isRecord(row) && hasExactFields(row, fields), `${key}: unexpected fields`);
		const k = row[key];
		requireCp02(isIdent(k), `${key}: invalid ID`);
		const existing = out.get(k as string);
		requireCp02(
			existing === undefined || deepEqual(existing, row),
			`${key}: conflicting duplicate ${k as string}`,
		);
		out.set(k as string, row as T);
	}
	return out;
}

/** Structural equality over plain JSON-shaped values (pilot dict equality). */
function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
	}
	if (isRecord(a) && isRecord(b)) {
		const ka = Object.keys(a);
		const kb = Object.keys(b);
		return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
	}
	return false;
}

export const TASK_FIELDS = ["task_id", "revision", "artifact", "rubric"] as const;
export const ATTEMPT_FIELDS = [
	"attempt_id",
	"task_id",
	"revision",
	"artifact",
	"principal",
	"kind",
	"state",
	"tokens",
] as const;
export const REVIEW_FIELDS = [
	"review_id",
	"build_id",
	"review_attempt_id",
	"rubric",
	"artifact",
	"evidence",
	"verdict",
] as const;
export const BILLING_FIELDS = ["attempt_id", "billing_id", "usd_micros", "source"] as const;

export type Cp02TaskRow = Cp02Task & Record<string, unknown>;
export type Cp02AttemptRow = Cp02Attempt & Record<string, unknown>;
export type Cp02ReviewRow = Cp02Review & Record<string, unknown>;
export type Cp02BillingRowIndexed = Cp02BillingRow & Record<string, unknown>;
