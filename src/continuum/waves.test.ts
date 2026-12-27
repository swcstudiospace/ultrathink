// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createContinuum, foldContinuum, type ReviewContinuum, continuumBlock } from "./log.ts";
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
const ROLES: Record<string, WaveAccess> = {
	owner: "maintainer",
	teammate: "writer",
	stranger: "none",
};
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
			comment(
				1,
				buildWaveMarker({ verb: "release", wave: "wave-1", surface: "muse", text: "stuck" }),
				"owner",
			),
		]);
		expect(openWave(log)?.assignee).toBe("duet");
		fold(log, [
			comment(2, buildWaveMarker({ verb: "release", wave: "wave-2", surface: "duet" }), "owner"),
		]);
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

describe("waves: what a comment can and cannot do", () => {
	const claim = buildWaveMarker({ verb: "claim", wave: "wave-1", surface: "muse" });

	test("a marker that does not fit when it is read never applies later", () => {
		const log = createContinuum("o/r", 7);
		const early = comment(1, claim);
		fold(log, [early]);
		propose(log);
		fold(log, [early]);
		expect(openWave(log)?.state).toBe("proposed");

		// An answer and a question that arrive before there is anything to answer
		// or to ask about are spent: the claim that follows finds nothing queued.
		const answer = comment(2, buildWaveMarker({ verb: "answer", wave: "wave-1", text: "yes" }));
		const ask = comment(3, buildWaveMarker({ verb: "ask", wave: "wave-1", text: "?" }));
		fold(log, [early, answer, ask, comment(4, claim)]);
		fold(log, [early, answer, ask, comment(4, claim)]);
		expect(openWave(log)?.state).toBe("active");
	});

	test("a failed access lookup is tried again", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		fold(log, [comment(1, claim)], () => undefined);
		expect(openWave(log)?.state).toBe("proposed");
		fold(log, [comment(1, claim)]);
		expect(openWave(log)?.state).toBe("active");
	});

	test("a marker waiting on a lookup is not spent by a later one", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		const comments = [
			comment(1, claim, "teammate"),
			comment(2, buildWaveMarker({ verb: "ask", wave: "wave-1", text: "?" }), "owner"),
		];
		fold(log, comments, (author) => (author === "teammate" ? undefined : "maintainer"));
		expect(openWave(log)?.state).toBe("proposed");
		fold(log, comments);
		expect(openWave(log)?.state).toBe("gated");
	});

	test("an unreadable record holds off every waiver", () => {
		const session = createContinuumSession({
			repo: "o/r",
			pr: 7,
			access: () => "maintainer",
			env: {},
			head: "h",
			now: () => Date.parse(AT),
			priorBody: "<!-- review-continuum:v1 bm90IGd6aXA= -->",
			comments: [comment(5, "muse-disposition: F-1 waived no", "teammate")],
		});
		expect(session.heldByWave(5)).toBe(true);

		// The next run restores the fresh log: what was refused stays refused.
		const next = createContinuumSession({
			repo: "o/r",
			pr: 7,
			access: () => "maintainer",
			env: {},
			head: "h",
			now: () => Date.parse(AT),
			priorBody: continuumBlock(session.continuum),
		});
		expect(next.heldByWave(5)).toBe(true);
		expect(next.heldByWave(6)).toBe(false);
	});

	test("only the claiming account or a maintainer releases the surface named", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		const release = (surface?: "muse" | "duet") =>
			buildWaveMarker({ verb: "release", wave: "wave-1", ...(surface ? { surface } : {}) });
		const claimed = buildWaveMarker({ verb: "claim", wave: "wave-1", surface: "muse" });
		fold(log, [
			comment(1, release(), "teammate"),
			comment(2, release("duet"), "teammate"),
			comment(3, claimed, "owner"),
			comment(4, release("muse"), "teammate"),
		]);
		expect(states(log)).toEqual(["wave-1 active"]);
		fold(log, [comment(5, release("muse"), "owner")]);
		expect(openWave(log)?.assignee).toBe("duet");
	});

	test("releasing the owner's wave opens no other", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		fold(log, [comment(1, buildWaveMarker({ verb: "release", wave: "wave-1", surface: "muse" }))]);
		fold(log, [comment(2, buildWaveMarker({ verb: "release", wave: "wave-2", surface: "duet" }))]);
		fold(log, [comment(3, buildWaveMarker({ verb: "release", wave: "wave-3" }))]);
		expect(states(log)).toEqual(["wave-1 held", "wave-2 held", "wave-3 gated"]);
	});

	test("an unread comment list keeps an unreadable record unreadable", () => {
		const input = {
			repo: "o/r",
			pr: 7,
			access: (): WaveAccess => "maintainer",
			env: {},
			head: "h",
			now: () => Date.parse(AT),
		};
		const blind = createContinuumSession({
			...input,
			priorBody: "<!-- review-continuum:v1 bm90IGd6aXA= -->",
		});
		const next = createContinuumSession({
			...input,
			priorBody: blind.render().join("\n"),
			comments: [comment(5, "muse-disposition: F-1 waived no", "teammate")],
		});
		expect(next.heldByWave(5)).toBe(true);
		// Nothing traced yet, and the refusal still reaches the run after.
		const after = createContinuumSession({ ...input, priorBody: next.render().join("\n") });
		expect(after.heldByWave(5)).toBe(true);
	});

	test("a release note cannot pass for the owner's cancel", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		const release = buildWaveMarker({
			verb: "release",
			wave: "wave-1",
			surface: "muse",
			text: "cancelled: no",
		});
		fold(log, [comment(1, release, "teammate")]);
		expect(openWave(log)?.assignee).toBe("duet");
	});

	test("the head is left off when a preview does not know it", () => {
		const log = createContinuum("o/r", 7);
		proposeWave(log, { order: ORDER, trigger: "stalled", reason: "x", head: "", at: AT });
		expect(openWave(log)?.entries[0]).not.toHaveProperty("head");
	});
});

describe("continuum session", () => {
	test("a forked PR waves to the owner and never to a surface", () => {
		const log = createContinuum("o/r", 7);
		const wave = proposeWave(log, {
			order: ORDER,
			trigger: "stalled",
			reason: "x",
			head: "h",
			at: AT,
			ownerOnly: () => true,
		});
		expect(wave?.assignee).toBe("owner");
		expect(wave?.state).toBe("gated");
	});

	test("a waiver written into the release marker's own comment does not count", () => {
		const shared = {
			repo: "o/r",
			pr: 7,
			access: (): WaveAccess => "maintainer",
			env: {},
			head: "h",
			now: () => Date.parse(AT),
		};
		const first = createContinuumSession(shared);
		first.waveOut("stalled", "x", "h");
		const release = buildWaveMarker({
			verb: "release",
			wave: "wave-1",
			surface: "muse",
			text: "no",
		});
		const next = createContinuumSession({
			...shared,
			priorBody: first.render().join("\n"),
			comments: [comment(9, release)],
		});
		expect(next.heldByWave(9)).toBe(true);
	});

	test("a release waits until the branch's home is known", () => {
		const log = createContinuum("o/r", 7);
		propose(log);
		const release = comment(
			1,
			buildWaveMarker({ verb: "release", wave: "wave-1", surface: "muse", text: "no" }),
			"teammate",
		);
		const options = { order: ORDER, access: (): WaveAccess => "writer", head: "h", at: AT };
		foldWaveComments(log, [release], { ...options, ownerOnly: () => undefined });
		expect(openWave(log)?.assignee).toBe("muse");
		foldWaveComments(log, [release], { ...options, ownerOnly: () => false });
		expect(openWave(log)?.assignee).toBe("duet");
	});

	test("turning waves off frees a PR that was already waved", () => {
		const env = {};
		const first = createContinuumSession({
			repo: "o/r",
			pr: 7,
			access: () => "maintainer",
			env,
			head: "h",
			now: () => Date.parse(AT),
		});
		first.waveOut("stalled", "x", "h");
		const off = createContinuumSession({
			repo: "o/r",
			pr: 7,
			access: () => "maintainer",
			env: { ULTRATHINK_WAVE_SURFACES: "off" },
			head: "h",
			now: () => Date.parse(AT),
			priorBody: first.render().join("\n"),
		});
		expect(off.wave()).toBeUndefined();
		expect(off.heldByWave(99)).toBe(false);
		expect(off.labels().add).toEqual([]);
		expect(off.labels().remove).toContain("wave:muse");
		expect(off.render().join("\n")).not.toContain("Waved to");
	});

	test("what was posted while a surface held the PR stays held after waves go off", () => {
		const input = {
			repo: "o/r",
			pr: 7,
			access: () => "maintainer" as const,
			head: "h",
			now: () => Date.parse(AT),
		};
		const first = createContinuumSession({ ...input, env: {}, comments: [comment(10, "opened")] });
		first.waveOut("stalled", "x", "h");
		const posted = [comment(10, "opened"), comment(20, "waiver from the surface")];
		const off = createContinuumSession({
			...input,
			env: { ULTRATHINK_WAVE_SURFACES: "off" },
			comments: posted,
			priorBody: first.render().join("\n"),
		});
		expect(off.heldByWave(20)).toBe(true);
		expect(off.heldByWave(21)).toBe(false);
		const later = createContinuumSession({
			...input,
			env: { ULTRATHINK_WAVE_SURFACES: "off" },
			comments: [...posted, comment(30, "waiver from the owner")],
			priorBody: off.render().join("\n"),
		});
		expect(later.heldByWave(20)).toBe(true);
		expect(later.heldByWave(30)).toBe(false);
	});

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
		expect(second.labels()).toEqual({ add: ["wave:muse"], remove: ["wave:duet", "wave:owner"] });
		second.land("h5");
		expect(second.labels()).toEqual({ add: [], remove: ["wave:muse", "wave:duet", "wave:owner"] });
	});

	test("starts afresh from another PR's log", () => {
		const other = createContinuumSession({ ...base, pr: 8 });
		other.review(review(1, 3, 2));
		const session = createContinuumSession({ ...base, priorBody: other.render().join("\n") });
		expect(session.continuum.entries).toHaveLength(0);
		expect(session.render()).toEqual([]);
	});

	test("holds off waivers posted while a surface has the PR", () => {
		const session = createContinuumSession({
			...base,
			comments: [{ id: 10, author: "owner", body: "looks odd" }],
		});
		session.review(review(1, 3, 2));
		session.waveOut("fixer_stopped", "no fix", "h1");
		expect(session.heldByWave(10)).toBe(false);
		expect(session.heldByWave(11)).toBe(true);

		const cancelled = createContinuumSession({
			...base,
			priorBody: session.render().join("\n"),
			comments: [
				{ id: 20, author: "owner", body: buildWaveMarker({ verb: "cancel", wave: "wave-1" }) },
			],
		});
		expect(cancelled.heldByWave(15)).toBe(true);
		expect(cancelled.heldByWave(21)).toBe(false);
	});

	test("a wave for the owner holds off nothing", () => {
		const session = createContinuumSession({ ...base, env: { ULTRATHINK_WAVE_SURFACES: "muse" } });
		session.review(review(1, 3, 2));
		session.waveOut("fixer_stopped", "no fix", "h1");
		const released = createContinuumSession({
			...base,
			env: { ULTRATHINK_WAVE_SURFACES: "muse" },
			priorBody: session.render().join("\n"),
			comments: [
				{
					id: 5,
					author: "owner",
					body: buildWaveMarker({ verb: "release", wave: "wave-1", surface: "muse" }),
				},
			],
		});
		expect(released.wave()?.assignee).toBe("owner");
		expect(released.heldByWave(6)).toBe(false);
	});

	test("a cancel keeps the stall evidence but gives the fixer one more attempt", () => {
		const session = createContinuumSession(base);
		for (const round of [1, 2, 3, 4]) session.review(review(round, 3, 2));
		session.waveOut("stalled", "no progress", "h4");
		const after = createContinuumSession({
			...base,
			priorBody: session.render().join("\n"),
			comments: [
				{ id: 1, author: "owner", body: buildWaveMarker({ verb: "cancel", wave: "wave-1" }) },
			],
		});
		after.review(review(5, 3, 2));
		expect(after.stall()).toBeUndefined();
		after.fix("h5", { commit: "abc" });
		after.review(review(6, 3, 2));
		expect(after.stall()?.trigger).toBe("stalled");
	});
});
