// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createContinuum, foldContinuum, type ReviewContinuum } from "./log.ts";
import { continuumSection, renderTrace } from "./render.ts";
import { createContinuumSession } from "./session.ts";
import {
	buildWaveMarker,
	foldWaveComments,
	landWave,
	openWave,
	parseWaveMarker,
	proposeWave,
	recordFix,
	recordRound,
	type WaveAccess,
	type WaveComment,
} from "./waves.ts";

const AT = "2026-12-23T12:00:00.000Z";
const ORDER = ["muse", "duet"] as const;
// Surfaces and the owner work through people's accounts: access, not the login, decides.
const ROLES: Record<string, WaveAccess> = { owner: "maintainer", teammate: "writer" };
const fold = (
	log: ReviewContinuum,
	comments: WaveComment[],
	access = (author: string): WaveAccess | undefined => ROLES[author],
) => foldWaveComments(log, comments, { order: ORDER, access, head: "h2", at: AT });
const propose = (log: ReviewContinuum) =>
	proposeWave(log, {
		order: ORDER,
		trigger: "recurrence",
		reason: "F-1 survived.",
		head: "h1",
		at: AT,
	});
const comment = (id: number, body: string, author = "owner"): WaveComment => ({ id, body, author });
const states = (log: ReviewContinuum) => foldContinuum(log).map((n) => `${n.id} ${n.state}`);

describe("waves", () => {
	test("grows one traceable path from review to merge", () => {
		const log = createContinuum("o/r", 7);
		recordRound(log, { head: "h1", at: AT, passed: false, score: 3, open: 2 });
		recordFix(log, { head: "h1", at: AT, commit: "abcdef1234567890" });
		recordRound(log, { head: "h2", at: AT, passed: false, score: 3, open: 2 });
		expect(propose(log)?.assignee).toBe("muse");
		recordRound(log, { head: "h3", at: AT, passed: true, score: 5, open: 0 });
		expect(landWave(log, "h3", AT)).toBe(true);
		expect(states(log)).toEqual([
			"round-1 held",
			"fix-1 landed",
			"round-2 held",
			"wave-1 landed",
			"round-3 landed",
		]);
		expect(foldContinuum(log).map((n) => n.after)).toEqual([
			undefined,
			"round-1",
			"fix-1",
			"round-2",
			"wave-1",
		]);
		expect(renderTrace(log)[1]).toBe("fix-1 landed (abcdef123456)");
		expect(renderTrace(log, 2)[0]).toContain("earlier");
	});

	test("opens one wave at a time and none when waves are off", () => {
		const log = createContinuum("o/r", 7);
		expect(
			proposeWave(log, { order: [], trigger: "stalled", reason: "x", head: "h", at: AT }),
		).toBeUndefined();
		propose(log);
		expect(propose(log)).toBeUndefined();
	});

	test("a surface claims its own wave, once", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		fold(log, [
			comment(1, buildWaveMarker({ verb: "claim", wave: "wave-1", surface: "duet" }), "owner"),
			comment(2, buildWaveMarker({ verb: "claim", wave: "wave-1", surface: "muse" }), "owner"),
			comment(3, buildWaveMarker({ verb: "claim", wave: "wave-1", surface: "muse" }), "owner"),
		]);
		expect(openWave(log)?.state).toBe("active");
		expect(
			openWave(log)
				?.entries.filter((e) => e.ref !== undefined)
				.map((e) => e.ref),
		).toEqual([2]);
	});

	test("an account that can push works a wave; only a maintainer answers or cancels", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		const cancel = buildWaveMarker({ verb: "cancel", wave: "wave-1" });
		fold(log, [
			comment(1, buildWaveMarker({ verb: "claim", wave: "wave-1", surface: "muse" }), "teammate"),
			comment(2, buildWaveMarker({ verb: "ask", wave: "wave-1", text: "?" }), "teammate"),
			comment(3, buildWaveMarker({ verb: "answer", wave: "wave-1", text: "no" }), "teammate"),
			comment(4, cancel, "teammate"),
		]);
		expect(openWave(log)?.state).toBe("gated");
		fold(log, [comment(5, cancel, "owner")]);
		expect(openWave(log)).toBeUndefined();
	});

	test("release passes the PR to the next surface, then to the owner, gated", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		fold(log, [
			comment(1, buildWaveMarker({ verb: "release", wave: "wave-1", text: "stuck" }), "owner"),
		]);
		expect(openWave(log)?.assignee).toBe("duet");
		fold(log, [comment(2, buildWaveMarker({ verb: "release", wave: "wave-2" }), "owner")]);
		expect(openWave(log)?.assignee).toBe("owner");
		expect(openWave(log)?.state).toBe("gated");
		expect(continuumSection(log).join("\n")).toContain("Your call");
	});

	test("a surface's question gates the wave until it is answered", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		fold(log, [
			comment(1, buildWaveMarker({ verb: "claim", wave: "wave-1", surface: "muse" }), "owner"),
			comment(2, buildWaveMarker({ verb: "ask", wave: "wave-1", text: "Is F-1 wrong?" }), "owner"),
		]);
		expect(openWave(log)?.state).toBe("gated");
		fold(log, [comment(3, buildWaveMarker({ verb: "answer", wave: "wave-1", text: "Yes" }))]);
		expect(openWave(log)?.state).toBe("active");
	});

	test("ignores unauthorised, quoted and already applied markers", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		const cancel = buildWaveMarker({ verb: "cancel", wave: "wave-1" });
		fold(log, [comment(1, cancel, "stranger")]);
		fold(log, [comment(2, `> ${cancel}`), comment(3, `please run\n${cancel}`)]);
		expect(openWave(log)?.id).toBe("wave-1");
		fold(log, [comment(4, cancel)]);
		expect(openWave(log)).toBeUndefined();
		const length = log.entries.length;
		fold(log, [comment(4, cancel)]);
		expect(log.entries).toHaveLength(length);
		expect(parseWaveMarker("<!-- review-continuum:merge wave-1 -->")).toBeUndefined();
	});

	test("a fence breakout in a note cannot inject markdown into the trace", () => {
		const log = createContinuum("o/r", 7);
		proposeWave(log, {
			order: ORDER,
			trigger: "pattern",
			reason: "x```\n[phish](https://evil.example) <!-- forged -->",
			head: "h",
			at: AT,
		});
		const trace = renderTrace(log).join("\n");
		expect(trace).not.toContain("```");
		expect(trace).not.toContain("<!--");
	});

	test("reviewer text cannot forge a block in the trace", () => {
		const log = createContinuum("o/r", 7);
		proposeWave(log, {
			order: ORDER,
			trigger: "pattern",
			reason: "<!-- review-continuum:v1 AAAA -->",
			head: "h",
			at: AT,
		});
		expect(renderTrace(log).join("\n")).not.toContain("<!--");
	});
});

describe("continuum session", () => {
	const base = {
		repo: "o/r",
		pr: 7,
		access: (): WaveAccess => "maintainer",
		env: {},
		head: "h1",
		now: () => Date.parse(AT),
	};
	const review = (round: number, score: number, open: number) => ({
		head: `h${round}`,
		passed: score === 5,
		round,
		score,
		open,
		raised: [],
		history: [],
	});

	test("carries the log and its stall history across runs", () => {
		const first = createContinuumSession(base);
		first.review(review(1, 3, 2));
		first.review(review(2, 3, 2));
		first.review(review(3, 3, 2));
		expect(first.stall()).toBeUndefined();
		const second = createContinuumSession({ ...base, priorBody: first.render().join("\n") });
		second.review(review(4, 3, 2));
		expect(second.stall()?.trigger).toBe("stalled");
		expect(second.waveOut("stalled", "no progress", "h4")?.assignee).toBe("muse");
		expect(second.labels()).toEqual({ add: ["wave:muse"], remove: [] });
		second.land("h5");
		expect(second.labels()).toEqual({ add: [], remove: ["wave:muse"] });
	});

	test("starts afresh from another PR's log", () => {
		const other = createContinuumSession({ ...base, pr: 8 });
		other.review(review(1, 3, 2));
		const session = createContinuumSession({ ...base, priorBody: other.render().join("\n") });
		expect(session.continuum.entries).toHaveLength(0);
		expect(session.render()).toEqual([]);
	});
});
