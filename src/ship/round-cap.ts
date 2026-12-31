// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** The hard round cap of the review and fix cycle, shared by the fix loop and the review chart. */

/** The fix loop's hard round-cap env - the same variable the manual fix lane budgets by. */
export const FIX_LOOP_MAX_ROUNDS_ENV = "ULTRATHINK_REVIEW_MAX_ROUNDS";
/** The cap's default: the manual fix lane's bound (SERVER_BUDGET_DEFAULTS.maxRounds). */
export const FIX_LOOP_MAX_ROUNDS_DEFAULT = 5;

/**
 * Resolves the hard round cap: ULTRATHINK_REVIEW_MAX_ROUNDS when it names
 * a positive integer, the manual lane's default of 5 when unset or
 * blank. A present-but-malformed value throws, fail-closed, matching
 * the manual lane (parseBudgetEnv/parseBudget): a typo such as
 * "10abc" must fail loud instead of silently tightening the cap to 5.
 */
export function resolveFixLoopMaxRounds(
	env: Record<string, string | undefined> = process.env,
): number {
	// Mirror the manual lane's parseBudgetEnv exactly (trim, blank means
	// the fallback, decimal digits only, Number, safe integer, throw
	// naming the variable - never its value) so a value means the same
	// cap in both lanes and fails the same way in both.
	const rawText = env[FIX_LOOP_MAX_ROUNDS_ENV]?.trim() ?? "";
	if (rawText === "") return FIX_LOOP_MAX_ROUNDS_DEFAULT;
	if (!/^\d+$/.test(rawText)) {
		throw new Error(`${FIX_LOOP_MAX_ROUNDS_ENV} must be a positive integer`);
	}
	const raw = Number(rawText);
	if (!Number.isSafeInteger(raw) || raw < 1) {
		throw new Error(`${FIX_LOOP_MAX_ROUNDS_ENV} must be a positive integer`);
	}
	return raw;
}

/**
 * Validates an injected round cap with the same positive-safe-integer
 * rule the env path gets; `undefined` means "resolve from the env".
 * Without this, maxRounds=0/negative/fractional would cap the loop
 * immediately (or never) instead of failing loud at the boundary.
 */
export function resolveFixLoopMaxRoundsInput(maxRounds: number | undefined): number {
	if (maxRounds === undefined) return resolveFixLoopMaxRounds();
	if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) {
		throw new Error("maxRounds must be a positive integer");
	}
	return maxRounds;
}
