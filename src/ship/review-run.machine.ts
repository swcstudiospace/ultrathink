// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * One run of the review -> fix -> review cycle as an XState statechart.
 *
 *   recording -> judging -> fixing -> checking -> reviewing -> recording
 *                 |                  |
 *                 +----> settled <---+
 *
 * A finished round is recorded before anything is built on it, so a killed run resumes from its last round. The
 * context is plain data. What touches the world is an invoked actor, provided per run by the host, and an actor that
 * rejects ends the run with that same error.
 */
import {
	assign,
	createActor,
	fromPromise,
	type PromiseActorLogic,
	setup,
	toPromise,
} from "../continuum/kernel/xstate/xstate.esm.js";
import {
	type FixLoopState,
	type FixRequest,
	type judgeFix,
	type judgeReview,
	settle,
} from "./fix-loop-rules.ts";
import type { MuseFixLoopOutcome, MuseFixResult } from "./muse-fix-loop.ts";

/** What the chart asks of its host. */
export interface ReviewRunPorts {
	/** Records the latest round. Gives the reason when it could not be saved: then nothing may be built on it. */
	record(state: FixLoopState): Promise<string | undefined>;
	judge(
		state: FixLoopState,
	): ReturnType<typeof judgeReview> | Promise<ReturnType<typeof judgeReview>>;
	fix(request: FixRequest): Promise<MuseFixResult>;
	check(state: FixLoopState, fixed: MuseFixResult): ReturnType<typeof judgeFix>;
	/** Reviews a head and gives the state with that round added. */
	review(state: FixLoopState, headSha: string): Promise<FixLoopState>;
}

interface Context {
	state: FixLoopState;
	request?: FixRequest;
	fixed?: MuseFixResult;
	/** The head the next round reviews. */
	head?: string;
	/** Why the latest round is not saved. */
	unsaved?: string;
	outcome?: MuseFixLoopOutcome;
}

/** An actor the host provides; the chart alone cannot reach the world. */
function hosted<Output, Input>(): PromiseActorLogic<Output, Input> {
	return fromPromise<Output, Input>(() =>
		Promise.reject(new Error("the review run has no host for this step")),
	);
}

/** A state is entered only after the one before it filled its input. */
function filled<T>(value: T | undefined, name: string): T {
	if (value === undefined) throw new Error(`review run: ${name} is missing`);
	return value;
}

const reviewRunMachine = setup({
	types: {
		context: {} as Context,
		input: {} as FixLoopState,
		output: {} as MuseFixLoopOutcome,
	},
	actors: {
		record: hosted<string | undefined, FixLoopState>(),
		// The actor's output is the port's RESOLVED return: the host may
		// judge asynchronously (the fix loop's Candidate B absolute check),
		// and the promise unwraps before the chart sees the judgement.
		judge: hosted<ReturnType<typeof judgeReview>, FixLoopState>(),
		fix: hosted<MuseFixResult, FixRequest>(),
		check: hosted<
			ReturnType<ReviewRunPorts["check"]>,
			{ state: FixLoopState; fixed: MuseFixResult }
		>(),
		review: hosted<FixLoopState, { state: FixLoopState; headSha: string }>(),
	},
	guards: {
		settled: ({ context }) => context.outcome !== undefined,
		unsaved: ({ context }) => context.unsaved !== undefined,
	},
}).createMachine({
	id: "review-run",
	context: ({ input }) => ({ state: input }),
	initial: "recording",
	states: {
		recording: {
			invoke: {
				src: "record",
				input: ({ context }) => context.state,
				onDone: { target: "judging", actions: assign({ unsaved: ({ event }) => event.output }) },
			},
		},
		judging: {
			invoke: {
				src: "judge",
				input: ({ context }) => context.state,
				onDone: {
					target: "judged",
					actions: assign(({ event: { output } }) =>
						"done" in output ? { outcome: output.done } : { request: output.fix },
					),
				},
			},
		},
		judged: {
			always: [
				{ guard: "settled", target: "settled" },
				{
					guard: "unsaved",
					target: "settled",
					actions: assign({
						outcome: ({ context: { state, unsaved } }) => ({
							...settle(state, "needs-fixes", unsaved).done,
							unsaved: true,
						}),
					}),
				},
				{ target: "fixing" },
			],
		},
		fixing: {
			invoke: {
				src: "fix",
				input: ({ context }) => filled(context.request, "the fix request"),
				onDone: { target: "checking", actions: assign({ fixed: ({ event }) => event.output }) },
			},
		},
		checking: {
			invoke: {
				src: "check",
				input: ({ context }) => ({
					state: context.state,
					fixed: filled(context.fixed, "the fix"),
				}),
				onDone: {
					target: "checked",
					actions: assign(({ event: { output } }) =>
						"done" in output
							? { outcome: output.done }
							: { state: output.state, head: output.review },
					),
				},
			},
		},
		checked: { always: [{ guard: "settled", target: "settled" }, { target: "reviewing" }] },
		reviewing: {
			invoke: {
				src: "review",
				input: ({ context }) => ({
					state: context.state,
					headSha: filled(context.head, "the head to review"),
				}),
				onDone: { target: "recording", actions: assign({ state: ({ event }) => event.output }) },
			},
		},
		settled: { type: "final" },
	},
	output: ({ context }) => filled(context.outcome, "the outcome"),
});

/** Drives the cycle from its latest finished round to its end. */
export function runReviewRun(
	state: FixLoopState,
	ports: ReviewRunPorts,
): Promise<MuseFixLoopOutcome> {
	const machine = reviewRunMachine.provide({
		actors: {
			record: fromPromise(({ input }) => ports.record(input)),
			judge: fromPromise(async ({ input }) => ports.judge(input)),
			fix: fromPromise(({ input }) => ports.fix(input)),
			check: fromPromise(async ({ input }) => ports.check(input.state, input.fixed)),
			review: fromPromise(({ input }) => ports.review(input.state, input.headSha)),
		},
	});
	const actor = createActor(machine, { input: state });
	// Subscribed before the start, so an error in the first state still reaches the caller.
	const outcome = toPromise(actor);
	actor.start();
	return outcome;
}
