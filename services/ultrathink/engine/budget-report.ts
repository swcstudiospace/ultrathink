// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CF-ULTRATHINK-05: what is left of today's token ceiling, reported on a plan's ledger so a ceiling extension can be
 * granted against it. Only with the data plane on and a daily ceiling set: an unlimited budget has no remainder.
 */
import { createDataplane } from "../../../src/substrate/dataplane.ts";
import type { Ledger } from "../cost/ledger.ts";

export async function reportDailyBudget(input: {
	env: Record<string, string | undefined>;
	ledger: Pick<Ledger, "spentForDay">;
	dailyTokenCeiling: number;
	graphId: string;
	host: string;
	now: number;
	fetch?: typeof fetch;
}): Promise<boolean> {
	if (input.dailyTokenCeiling <= 0) return false;
	const dataplane = createDataplane({
		env: input.env,
		host: input.host,
		...(input.fetch ? { fetch: input.fetch } : {}),
	});
	if (!dataplane) return false;
	const spent = input.ledger.spentForDay(new Date(input.now).toISOString().slice(0, 10));
	return dataplane.report({
		action: "ultrathink.budget.daily",
		graphId: input.graphId,
		payload: { remaining: Math.max(0, input.dailyTokenCeiling - spent) },
	});
}
