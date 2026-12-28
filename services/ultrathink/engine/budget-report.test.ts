// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { DATAPLANE_ENV, fakeSubstrate } from "../../../src/substrate/dataplane.test-support.ts";
import { reportDailyBudget } from "./budget-report.ts";

const input = {
	env: DATAPLANE_ENV,
	ledger: { spentForDay: (day: string) => (day === "2026-01-02" ? 400 : 0) },
	graphId: "g1",
	host: "grok-bot",
	now: Date.parse("2026-01-02T03:00:00Z"),
};

describe("daily budget report", () => {
	test("reports today's remainder on the plan", async () => {
		const server = fakeSubstrate();
		expect(
			await reportDailyBudget({ ...input, dailyTokenCeiling: 1000, fetch: server.fetch }),
		).toBe(true);
		expect(server.reported("ultrathink.budget.daily")[0]).toMatchObject({
			graph_id: "g1",
			payload: { remaining: 600 },
		});
	});

	test("an unlimited budget has no remainder to report", async () => {
		const server = fakeSubstrate();
		expect(await reportDailyBudget({ ...input, dailyTokenCeiling: 0, fetch: server.fetch })).toBe(
			false,
		);
		expect(server.events).toEqual([]);
	});
});
