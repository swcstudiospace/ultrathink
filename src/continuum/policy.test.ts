// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	DEFAULT_WAVE_LIMITS,
	nextAssignee,
	type RaisedFinding,
	type RoundScore,
	stallSignal,
	waveLimits,
	waveSurfaces,
} from "./policy.ts";

const finding = (id: string, roundRaised: number, path = `${id}.ts`): RaisedFinding => ({
	id,
	kind: "correctness",
	path,
	roundRaised,
});

const evidence = (
	scores: RoundScore[],
	raised: RaisedFinding[],
	history: RaisedFinding[] = raised,
) => ({ scores, latest: { round: scores.length, raised }, history });

const s = (score: number, open: number): RoundScore => ({ score, open });

describe("stall signal", () => {
	test("never judges a single review", () => {
		expect(stallSignal(evidence([s(0, 9)], [finding("F-1", 1)]))).toBeUndefined();
	});

	test("waves a finding that survived three fixes", () => {
		const twice = evidence([s(3, 2), s(3.5, 1), s(4, 1)], [finding("F-1", 1)]);
		expect(stallSignal(twice)).toBeUndefined();
		const signal = stallSignal(
			evidence([s(3, 2), s(3.5, 1), s(4, 1), s(4.5, 1)], [finding("F-1", 1)]),
		);
		expect(signal?.trigger).toBe("recurrence");
		expect(signal?.reason).toContain("F-1");
	});

	test("recurrence counts ledger rounds, not the scores array length", () => {
		// Ledger rounds need not start at 1 or match scores.length (scores are
		// since the last wave; the ledger round is global). Round 13 vs raised
		// at 10 is three reviews later even with only two scores on record.
		const signal = stallSignal({
			scores: [s(3, 2), s(3, 2)],
			latest: { round: 13, raised: [finding("F-1", 10)] },
			history: [finding("F-1", 10)],
		});
		expect(signal?.trigger).toBe("recurrence");
		const early = stallSignal({
			scores: [s(0, 9), s(1, 7), s(2, 5), s(3, 4)],
			latest: { round: 12, raised: [finding("F-1", 10)] },
			history: [finding("F-1", 10)],
		});
		expect(early).toBeUndefined();
	});

	test("waves a file that keeps producing the same kind of finding", () => {
		const history = [
			finding("F-1", 1, "a.ts"),
			finding("F-2", 2, "a.ts"),
			finding("F-3", 3, "a.ts"),
		];
		const signal = stallSignal(
			evidence([s(3, 1), s(3.5, 1), s(4, 1)], [history[2] as RaisedFinding], history),
		);
		expect(signal?.trigger).toBe("pattern");
	});

	test("does not call several findings from one review a pattern", () => {
		const raised = [
			finding("F-1", 2, "a.ts"),
			finding("F-2", 2, "a.ts"),
			finding("F-3", 2, "a.ts"),
		];
		expect(stallSignal(evidence([s(0, 4), s(2, 3)], raised))).toBeUndefined();
	});

	test("waves when three reviews in a row find no new best", () => {
		const signal = stallSignal(evidence([s(3, 2), s(3, 2), s(2, 3), s(3, 2)], [finding("F-9", 4)]));
		expect(signal?.trigger).toBe("stalled");
	});

	test("lets a slow loop that keeps improving run", () => {
		const scores = [s(0, 10), s(0, 9), s(0, 8), s(0, 7), s(0, 6), s(1, 5)];
		expect(stallSignal(evidence(scores, [finding("F-20", 6)]))).toBeUndefined();
	});
});

describe("wave settings", () => {
	test("orders surfaces from the environment", () => {
		expect(waveSurfaces({})).toEqual(["muse", "duet"]);
		expect(waveSurfaces({ ULTRATHINK_WAVE_SURFACES: "duet, muse, duet" })).toEqual([
			"duet",
			"muse",
		]);
		expect(waveSurfaces({ ULTRATHINK_WAVE_SURFACES: "off" })).toEqual([]);
		expect(waveSurfaces({ ULTRATHINK_WAVE_SURFACES: "nobody" })).toEqual(["muse", "duet"]);
	});

	test("ignores a stall limit that would wave on the first review", () => {
		expect(waveLimits({ ULTRATHINK_WAVE_STALL_ROUNDS: "1" })).toEqual(DEFAULT_WAVE_LIMITS);
		expect(waveLimits({ ULTRATHINK_WAVE_STALL_ROUNDS: "5" }).stallRounds).toBe(5);
	});

	test("goes to the owner once every surface has had a wave", () => {
		expect(nextAssignee(["muse", "duet"], new Set(["muse"]))).toBe("duet");
		expect(nextAssignee(["muse", "duet"], new Set(["muse", "duet"]))).toBe("owner");
	});
});
