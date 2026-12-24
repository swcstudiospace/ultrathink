// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The review -> fix -> review cycle as an XState statechart. The fixer and the reviewer are invoked
 * actors; every rule stays in fix-loop-rules.ts, so this file holds only the states and the moves
 * between them.
 *
 *   judging -> fixing -> checking -> reviewing -> judging
 *      \________________________\-> settled
 *
 * Only the CI driver imports this: a plugin install runs without `bun install`, so the local ship CLI
 * keeps the dependency-free `runLoop`. An actor that rejects, or a rule that throws, errors the chart
 * and rejects the returned promise with that same error.
 */
import { assign, createActor, fromPromise, setup, toPromise } from "xstate";
import type { FixLoop, FixLoopDriver, FixRequest } from "./fix-loop-rules.ts";
import type { MuseFixLoopOutcome, MuseFixResult } from "./muse-fix-loop.ts";

interface Context {
	loop: FixLoop;
	outcome?: MuseFixLoopOutcome;
	request?: FixRequest;
	fixed?: MuseFixResult;
	head?: string;
}

/** A state is only entered after the state before it filled its input; anything else is a chart bug. */
function filled<T>(value: T | undefined, name: string): T {
	if (value === undefined) throw new Error(`fix loop chart: ${name} is missing`);
	return value;
}

const museFixMachine = setup({
	types: {
		context: {} as Context,
		input: {} as FixLoop,
		output: {} as MuseFixLoopOutcome,
	},
	actors: {
		fixer: fromPromise<MuseFixResult, { loop: FixLoop; request: FixRequest }>(({ input }) =>
			input.loop.fix(input.request),
		),
		reviewer: fromPromise<void, { loop: FixLoop; head: string }>(({ input }) =>
			input.loop.review(input.head),
		),
	},
}).createMachine({
	id: "museFixLoop",
	context: ({ input }) => ({ loop: input }),
	initial: "judging",
	states: {
		judging: {
			entry: assign(({ context }) => {
				const step = context.loop.next();
				return "done" in step ? { outcome: step.done } : { request: step.fix };
			}),
			always: [
				{ guard: ({ context }) => context.outcome !== undefined, target: "settled" },
				{ target: "fixing" },
			],
		},
		fixing: {
			invoke: {
				src: "fixer",
				input: ({ context }) => ({
					loop: context.loop,
					request: filled(context.request, "request"),
				}),
				onDone: { target: "checking", actions: assign({ fixed: ({ event }) => event.output }) },
			},
		},
		checking: {
			entry: assign(({ context }) => {
				const step = context.loop.accept(filled(context.fixed, "fix result"));
				return "done" in step ? { outcome: step.done } : { head: step.review };
			}),
			always: [
				{ guard: ({ context }) => context.outcome !== undefined, target: "settled" },
				{ target: "reviewing" },
			],
		},
		reviewing: {
			invoke: {
				src: "reviewer",
				input: ({ context }) => ({ loop: context.loop, head: filled(context.head, "head") }),
				onDone: { target: "judging" },
			},
		},
		settled: { type: "final" },
	},
	output: ({ context }) => filled(context.outcome, "outcome"),
});

export const runFixMachine: FixLoopDriver = (loop) => {
	const actor = createActor(museFixMachine, { input: loop });
	// Subscribe before starting, so an error in the first state still reaches the caller.
	const outcome = toPromise(actor);
	actor.start();
	return outcome;
};
