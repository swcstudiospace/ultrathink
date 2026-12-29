// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The data plane records a plan's life creates: the spec revision executors acknowledge, the constraints and
 * acceptance criteria that gate the closing node, the defaults assumed for unanswered questions, the tracker write
 * sagas and the follow-ups that replaced a plan. A refused or unanswered call leaves that record out and stops nothing.
 */
import { extractAcceptanceCriteria } from "../decisions/questions.ts";
import type { Clarification } from "../hitl/types.ts";
import type { RecalledLesson } from "../teach/types.ts";
import type { TrackPlan } from "../track/types.ts";
import { type Dataplane, factDigest } from "./dataplane.ts";

const MAX_SPEC_CHARS = 200_000;
const MAX_TEXT_CHARS = 2000;
const MAX_PROMPT_CHARS = 20_000;
const MAX_CONSTRAINTS = 16;
const MAX_CRITERIA = 32;
const MAX_DEPENDENTS = 64;
/** The server's token shape: ids outside it are sent as their digest. */
const TOKEN = /^[A-Za-z0-9._/:-]{1,100}$/;

const token = (value: string): string =>
	TOKEN.test(value) ? value : factDigest(value).slice(0, 32);
const inRepo = (repo: string | undefined): { repo?: string } =>
	repo === undefined ? {} : { repo };

/** The last node nothing depends on: the plan's criteria and recalled constraints are settled when it closes. */
function closingNode(plan: TrackPlan): string | undefined {
	const needed = new Set(Object.values(plan.dependencies ?? {}).flat());
	return plan.linearIssues.filter((issue) => !needed.has(issue.nodeId)).at(-1)?.nodeId;
}

/** CF-ULTRATHINK-08: the revision the executor's acknowledgement and output are compared against. */
export async function publishSpec(
	dataplane: Dataplane,
	graphId: string,
	spec: string,
	repo: string | undefined,
): Promise<void> {
	// A longer spec cannot be sent, and a shortened one would have another digest.
	if (spec.length > MAX_SPEC_CHARS) return;
	await dataplane.create("CF-ULTRATHINK-08", {
		planSessionId: graphId,
		spec,
		executors: [dataplane.surface],
		...inRepo(repo),
	});
}

/** CF-ULTRATHINK-14 and 15: what must be settled before the closing node is closed. A recalled pitfall binds. */
export async function recordClosure(
	dataplane: Dataplane,
	plan: TrackPlan,
	input: { spec: string; lessons: readonly RecalledLesson[]; repo?: string },
): Promise<void> {
	const nodeId = closingNode(plan);
	if (nodeId === undefined) return;
	const planSessionId = plan.graphId;
	const criteria = new Set(
		extractAcceptanceCriteria(input.spec).map((criterion) => criterion.slice(0, MAX_TEXT_CHARS)),
	);
	// Independent records on the prompt's path: sent together, not one round trip each.
	await Promise.all([
		...input.lessons.slice(0, MAX_CONSTRAINTS).map((lesson) =>
			dataplane.create("CF-ULTRATHINK-14", {
				planSessionId,
				nodeId,
				sourceMemory: token(lesson.id),
				text: `${lesson.name}: ${lesson.description}`.slice(0, MAX_TEXT_CHARS),
				binding: lesson.kind === "pitfall",
				...inRepo(input.repo),
			}),
		),
		...[...criteria].slice(0, MAX_CRITERIA).map((criterion) =>
			dataplane.create("CF-ULTRATHINK-15", {
				planSessionId,
				criterion,
				nodeId,
				...inRepo(input.repo),
			}),
		),
	]);
}

/** CF-ULTRATHINK-03: every question the plan proceeds on by its default. Which node relies on it is not known. */
export async function recordAssumptions(
	dataplane: Dataplane,
	plan: TrackPlan,
	clarifications: readonly Clarification[],
	repo: string | undefined,
): Promise<void> {
	const dependents = plan.linearIssues.slice(0, MAX_DEPENDENTS).map((issue) => issue.nodeId);
	await Promise.all(
		clarifications.map(async (item) => {
			if (item.default === undefined || (item.answer !== undefined && item.source !== "assumed"))
				return;
			await dataplane.create("CF-ULTRATHINK-03", {
				planSessionId: plan.graphId,
				questionId: factDigest(item.question).slice(0, 32),
				defaultAnswer: (item.answer ?? item.default).slice(0, MAX_TEXT_CHARS),
				dependents,
				...inRepo(repo),
			});
		}),
	);
}

export interface FollowUp {
	key: string;
	priorGraphId: string;
	hostSessionId: string;
}

/** CF-ULTRATHINK-18: a prompt sent to a session that already has a plan. */
export async function recordFollowUp(
	dataplane: Dataplane,
	priorGraphId: string,
	input: { prompt: string; hostSessionId: string; repo?: string },
): Promise<FollowUp | undefined> {
	const hostSessionId = token(input.hostSessionId);
	const created = await dataplane.create("CF-ULTRATHINK-18", {
		planSessionId: priorGraphId,
		hostMessageId: factDigest(input.prompt).slice(0, 32),
		hostSessionId,
		prompt: input.prompt.slice(0, MAX_PROMPT_CHARS),
		...inRepo(input.repo),
	});
	return created.ok ? { key: created.result.key, priorGraphId, hostSessionId } : undefined;
}

/** After the stage boundary: a follow-up that produced another plan replaced the earlier one, else it left it as is. */
export async function settleFollowUp(
	dataplane: Dataplane,
	followUp: FollowUp,
	graphId: string,
): Promise<void> {
	const replaced = graphId !== followUp.priorGraphId;
	const classified = await dataplane.act("CF-ULTRATHINK-18", followUp.key, "classify", {
		effect: replaced ? "replace" : "aside",
		hostSessionId: followUp.hostSessionId,
	});
	if (!classified.ok) return;
	if (replaced)
		await dataplane.act("CF-ULTRATHINK-18", followUp.key, "restart", { newSession: graphId });
	else await dataplane.act("CF-ULTRATHINK-18", followUp.key, "answer_aside");
}

/** CF-ULTRATHINK-09: the saga of one tracker row, in `writing`, before its result is reported. */
export async function openSaga(
	dataplane: Dataplane,
	input: {
		planSessionId: string;
		system: "linear" | "notion";
		nodeKey: string;
		title: string;
		repo?: string;
	},
): Promise<void> {
	const { planSessionId, system, nodeKey, title, repo } = input;
	const created = await dataplane.create("CF-ULTRATHINK-09", {
		planSessionId,
		system,
		nodeKey,
		title: title.slice(0, 500) || nodeKey,
		...inRepo(repo),
	});
	if (!created.ok || (created.result.state !== "intended" && created.result.state !== "partial"))
		return;
	await dataplane.act(
		"CF-ULTRATHINK-09",
		created.result.key,
		created.result.state === "intended" ? "claim" : "retry",
	);
}
