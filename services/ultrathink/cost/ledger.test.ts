// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../store/store.ts";
import {
	CEILING_DAY,
	CEILING_RUN,
	CeilingError,
	createLedger,
	LedgerStateError,
	LedgerWriteError,
	type LedgerLimits,
} from "./ledger.ts";

const root = mkdtempSync(join(tmpdir(), "ultrathink-ledger-"));
const openStores: Store[] = [];
let counter = 0;

afterAll(() => {
	for (const store of openStores) {
		try {
			store.close();
		} catch {
			// reason: already closed by the test
		}
	}
	rmSync(root, { recursive: true, force: true });
});

// 2026-10-15T12:00:00Z
const START_MS = Date.UTC(2026, 9, 15, 12, 0, 0);

function freshDbPath(): string {
	counter += 1;
	return join(root, `db-${counter}`, "ultrathink.db");
}

function setup(limits: LedgerLimits) {
	const dbPath = freshDbPath();
	const store = openStore(dbPath);
	openStores.push(store);
	const run = store.createRun({
		ownerId: "owner-a",
		request: "plan the release",
		route: "planning",
	});
	const clock = { ms: START_MS };
	const ledger = createLedger(store, limits, () => clock.ms);
	return { dbPath, store, runId: run.id, ledger, clock };
}

function captureError(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return undefined;
}

describe("token ledger", () => {
	test("refuses a reservation that exceeds the run ceiling with CEILING_RUN", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 100,
			dailyTokenCeiling: 10_000,
		});
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 60 });

		const error = captureError(() =>
			ledger.reserve({ runId, phase: "b", attempt: 1, estimatedTokens: 50 }),
		);
		expect(error).toBeInstanceOf(CeilingError);
		expect((error as CeilingError).reason).toBe(CEILING_RUN);
		// The refused reservation wrote no row.
		expect(ledger.spentForRun(runId)).toBe(60);
	});

	test("refuses a reservation that exceeds the daily ceiling with CEILING_DAY", () => {
		const { store, ledger, runId } = setup({
			runTokenCeiling: 10_000,
			dailyTokenCeiling: 100,
		});
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 60 });

		const otherRun = store.createRun({
			ownerId: "owner-a",
			request: "second run",
			route: "research",
		});
		const error = captureError(() =>
			ledger.reserve({
				runId: otherRun.id,
				phase: "a",
				attempt: 1,
				estimatedTokens: 50,
			}),
		);
		expect(error).toBeInstanceOf(CeilingError);
		expect((error as CeilingError).reason).toBe(CEILING_DAY);
	});

	test("a ceiling grant raises the run ceiling once however often it is applied", () => {
		const { ledger, runId } = setup({ runTokenCeiling: 100, dailyTokenCeiling: 0 });
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 100 });
		ledger.extend(runId, "k", 50);
		ledger.extend(runId, "k", 50);
		expect(ledger.headroom(runId)).toEqual({ tokens: 50, reason: CEILING_RUN });
		expect(() =>
			ledger.reserve({ runId, phase: "b", attempt: 1, estimatedTokens: 50 }),
		).not.toThrow();
	});

	test("headroom is undefined when both ceilings are zero", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 0,
			dailyTokenCeiling: 0,
		});
		expect(ledger.headroom(runId)).toBeUndefined();
	});

	test("headroom reports the run ceiling left after spend with CEILING_RUN", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 100,
			dailyTokenCeiling: 0,
		});
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 60 });

		expect(ledger.headroom(runId)).toEqual({ tokens: 40, reason: CEILING_RUN });
	});

	test("headroom reports the daily ceiling left for a run without a run ceiling with CEILING_DAY", () => {
		const { store, ledger } = setup({
			runTokenCeiling: 0,
			dailyTokenCeiling: 100,
		});
		const spendingRun = store.createRun({
			ownerId: "owner-a",
			request: "first run",
			route: "planning",
		});
		ledger.reserve({ runId: spendingRun.id, phase: "a", attempt: 1, estimatedTokens: 60 });

		const otherRun = store.createRun({
			ownerId: "owner-a",
			request: "second run",
			route: "research",
		});
		expect(ledger.headroom(otherRun.id)).toEqual({ tokens: 40, reason: CEILING_DAY });
	});

	test("headroom is zero, not negative, when spend equals the ceiling and reserve refuses any positive estimate", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 100,
			dailyTokenCeiling: 0,
		});
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 100 });

		expect(ledger.headroom(runId)).toEqual({ tokens: 0, reason: CEILING_RUN });
		const error = captureError(() =>
			ledger.reserve({ runId, phase: "b", attempt: 1, estimatedTokens: 1 }),
		);
		expect(error).toBeInstanceOf(CeilingError);
		expect((error as CeilingError).reason).toBe(CEILING_RUN);
	});

	test("a zero ceiling is unlimited and never raises CeilingError", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 0,
			dailyTokenCeiling: 0,
		});
		expect(() =>
			ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 10_000_000 }),
		).not.toThrow();
		expect(() =>
			ledger.reserve({ runId, phase: "b", attempt: 1, estimatedTokens: 10_000_000 }),
		).not.toThrow();
		expect(ledger.spentForRun(runId)).toBe(20_000_000);
	});

	test("a zero run ceiling leaves the daily ceiling enforced", () => {
		const { store, ledger, runId } = setup({
			runTokenCeiling: 0,
			dailyTokenCeiling: 100,
		});
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 60 });

		const otherRun = store.createRun({
			ownerId: "owner-a",
			request: "second run",
			route: "research",
		});
		const error = captureError(() =>
			ledger.reserve({ runId: otherRun.id, phase: "a", attempt: 1, estimatedTokens: 50 }),
		);
		expect(error).toBeInstanceOf(CeilingError);
		expect((error as CeilingError).reason).toBe(CEILING_DAY);
	});

	test("a zero daily ceiling leaves the run ceiling enforced", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 100,
			dailyTokenCeiling: 0,
		});
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 60 });

		const error = captureError(() =>
			ledger.reserve({ runId, phase: "b", attempt: 1, estimatedTokens: 50 }),
		);
		expect(error).toBeInstanceOf(CeilingError);
		expect((error as CeilingError).reason).toBe(CEILING_RUN);
	});

	test("when both ceilings bind, reserve names CEILING_RUN and headroom the smaller", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 100,
			dailyTokenCeiling: 70,
		});
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 50 });
		expect(ledger.headroom(runId)).toEqual({ tokens: 20, reason: CEILING_DAY });

		const error = captureError(() =>
			ledger.reserve({ runId, phase: "b", attempt: 1, estimatedTokens: 150 }),
		);
		expect(error).toBeInstanceOf(CeilingError);
		expect((error as CeilingError).reason).toBe(CEILING_RUN);
	});

	test("the daily total resets on the next UTC day", () => {
		const { store, ledger, runId, clock } = setup({
			runTokenCeiling: 10_000,
			dailyTokenCeiling: 100,
		});
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 60 });

		clock.ms = START_MS + 24 * 60 * 60 * 1000;
		const otherRun = store.createRun({
			ownerId: "owner-a",
			request: "next day run",
			route: "research",
		});
		expect(() =>
			ledger.reserve({
				runId: otherRun.id,
				phase: "a",
				attempt: 1,
				estimatedTokens: 90,
			}),
		).not.toThrow();
		expect(ledger.spentForDay("2026-10-15")).toBe(60);
		expect(ledger.spentForDay("2026-10-16")).toBe(90);
	});

	test("settled actuals replace reservations in later totals", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 1_000,
			dailyTokenCeiling: 1_000,
		});
		const { reservationId } = ledger.reserve({
			runId,
			phase: "a",
			attempt: 1,
			estimatedTokens: 500,
		});
		expect(ledger.spentForRun(runId)).toBe(500);

		ledger.settle(reservationId, 100);
		expect(ledger.spentForRun(runId)).toBe(100);
		expect(ledger.spentForDay("2026-10-15")).toBe(100);

		// 100 settled + 850 reserved = 950, which fits under 1000.
		expect(() =>
			ledger.reserve({ runId, phase: "b", attempt: 1, estimatedTokens: 850 }),
		).not.toThrow();
		expect(ledger.spentForRun(runId)).toBe(950);
	});

	test("abandoned reservations keep counting their reserved amount", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 1_000,
			dailyTokenCeiling: 1_000,
		});
		const { reservationId } = ledger.reserve({
			runId,
			phase: "a",
			attempt: 1,
			estimatedTokens: 400,
		});
		ledger.abandon(reservationId);

		expect(ledger.spentForRun(runId)).toBe(400);
		expect(() => ledger.settle(reservationId, 10)).toThrow(LedgerStateError);
		expect(() => ledger.abandon(reservationId)).toThrow(LedgerStateError);
	});

	test("a non-positive or non-integer estimate is rejected", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 1_000,
			dailyTokenCeiling: 1_000,
		});
		for (const estimatedTokens of [0, -5, 1.5, Number.NaN]) {
			const error = captureError(() =>
				ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens }),
			);
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(LedgerWriteError);
		}
		expect(ledger.spentForRun(runId)).toBe(0);
	});

	test("a closed store makes reserve throw LedgerWriteError", () => {
		const { store, ledger, runId } = setup({
			runTokenCeiling: 1_000,
			dailyTokenCeiling: 1_000,
		});
		store.close();
		expect(() => ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 10 })).toThrow(
			LedgerWriteError,
		);
	});

	test("a duplicate (run, phase, attempt) reservation throws LedgerWriteError", () => {
		const { ledger, runId } = setup({
			runTokenCeiling: 1_000,
			dailyTokenCeiling: 1_000,
		});
		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 10 });
		expect(() => ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 10 })).toThrow(
			LedgerWriteError,
		);
		expect(ledger.spentForRun(runId)).toBe(10);
	});

	test("a reservation row is written before reserve returns and is visible to another ledger", () => {
		const limits: LedgerLimits = {
			runTokenCeiling: 1_000,
			dailyTokenCeiling: 1_000,
		};
		const { dbPath, ledger, runId } = setup(limits);
		const secondStore = openStore(dbPath);
		openStores.push(secondStore);
		const secondLedger = createLedger(secondStore, limits, () => START_MS);

		ledger.reserve({ runId, phase: "a", attempt: 1, estimatedTokens: 700 });

		expect(secondLedger.spentForRun(runId)).toBe(700);
		const error = captureError(() =>
			secondLedger.reserve({ runId, phase: "b", attempt: 1, estimatedTokens: 400 }),
		);
		expect(error).toBeInstanceOf(CeilingError);
		expect((error as CeilingError).reason).toBe(CEILING_RUN);
	});
});
