// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Plane as a tracker of plans: each Graph of Thought node is an issue, each rationale step a sub-issue under it, in the
 * project of the plan's repository. Row keys are `<graph id>/<node id>[/<step>]`, and the graph id is derived from the
 * plan's content, so a resend of the same plan finds its rows without a lookup.
 */
import { externalId } from "../plane/content.ts";
import type {
	PlaneItemRef,
	PlaneProjectRef,
	PlaneService,
	PlaneSyncItem,
} from "../plane/service.ts";
import type { PlaneGroup } from "../plane/types.ts";
import { isAbortError } from "../shared.ts";
import { joinKeyFooter } from "./join-key.ts";
import type { StepMover, TrackProvider } from "./provider.ts";
import type { IssueRef, ProviderRefs, TrackPlan } from "./types.ts";

function issueRef(item: PlaneItemRef): IssueRef {
	return { id: item.id, identifier: item.identifier, url: item.url, title: item.title };
}

function stepKeyOf(nodeId: string, step: number): string {
	return `${nodeId}.${step}`;
}

interface PlanRow {
	nodeId: string;
	step?: number;
}

/** The plan as Plane rows, with the plan row each key stands for. */
function planRows(
	plan: TrackPlan,
	degraded: ReadonlySet<string>,
	correlationId: string | undefined,
): { items: PlaneSyncItem[]; rows: Map<string, PlanRow> } {
	const rows = new Map<string, PlanRow>();
	const steps = new Map(
		plan.linearSubIssues.map((sub) => [stepKeyOf(sub.nodeId, sub.step), sub.description]),
	);
	const mark = (nodeId: string): string => (degraded.has(nodeId) ? "[degraded fill] " : "");
	const items = plan.linearIssues.map((issue): PlaneSyncItem => {
		const { nodeId } = issue;
		const key = externalId(plan.graphId, nodeId);
		rows.set(key, { nodeId });
		return {
			key,
			title: `[${nodeId}] ${mark(nodeId)}${issue.title}`,
			description: issue.description,
			footer: joinKeyFooter(plan.graphId, nodeId, undefined, correlationId),
			subIssues: plan.subIssues
				.filter((sub) => sub.nodeId === nodeId)
				.map((sub) => {
					const subKey = externalId(plan.graphId, nodeId, String(sub.step));
					rows.set(subKey, { nodeId, step: sub.step });
					// `item` reads "[n1] Step 2: ..."; the board shows it alone, so the node id stays in front.
					return {
						key: subKey,
						title: `${mark(nodeId)}${sub.item}`,
						description: steps.get(stepKeyOf(nodeId, sub.step)) ?? sub.thought,
						footer: joinKeyFooter(plan.graphId, nodeId, sub.step, correlationId),
					};
				}),
		};
	});
	return { items, rows };
}

export function createPlaneTrackProvider(service: PlaneService): TrackProvider {
	return {
		id: "plane",
		async create({ plan, refs, degraded, correlationId, signal, onRow, fail }) {
			const { items, rows } = planRows(plan, degraded, correlationId);
			// Recorded before anything is written, so a row that fails to be created still counts as open work.
			refs.planned = Object.fromEntries(
				items.map((item, index) => [plan.linearIssues[index]?.nodeId ?? "", item.subIssues.length]),
			);
			const have: Record<string, PlaneItemRef> = Object.create(null);
			for (const [key, { nodeId, step }] of rows) {
				const known = step === undefined ? refs.nodes[nodeId] : refs.steps[stepKeyOf(nodeId, step)];
				if (known) have[key] = known;
			}
			if (Object.keys(have).length === rows.size) return;
			let project: PlaneProjectRef;
			try {
				project = await service.ensureProject(plan.task.repo, signal);
			} catch (error) {
				if (!isAbortError(error))
					fail(`plane project: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
			// Rows recorded in another project (the map changed since) cannot be parents here: the plan is written afresh.
			const moved = refs.project !== undefined && refs.project.id !== project.id;
			if (moved) {
				for (const key of Object.keys(refs.nodes)) delete refs.nodes[key];
				for (const key of Object.keys(refs.steps)) delete refs.steps[key];
			}
			refs.project = { id: project.id, identifier: project.identifier, url: project.url };
			await service.sync(project, items, {
				...(moved ? {} : { have }),
				skipLookup: true,
				signal,
				onItem: (key, item) => {
					const row = rows.get(key);
					if (!row) return;
					const ref = issueRef(item);
					if (row.step === undefined) refs.nodes[row.nodeId] = ref;
					else refs.steps[stepKeyOf(row.nodeId, row.step)] = ref;
					onRow(row.nodeId, row.step, ref);
				},
				onError: (message) => {
					// The run itself reports an exhausted budget once, for every tracker.
					if (!signal.aborted) fail(message);
				},
			});
		},
	};
}

const FINISHED: Partial<Record<PlaneGroup, true>> = { completed: true, cancelled: true };

/**
 * Moves rows on the board as work goes on. Starting a step also starts its issue. Completing the last open step of an
 * issue completes the issue: nothing else would, because Plane is not told about pull requests.
 */
export function createPlaneStepMover(service: PlaneService): StepMover {
	const rowOf = (
		refs: ProviderRefs,
		nodeId: string,
		step: number,
	): { project: PlaneProjectRef; row: IssueRef } => {
		const row = refs.steps[stepKeyOf(nodeId, step)];
		if (!refs.project || !row)
			throw new Error(`no Plane sub-issue recorded for ${stepKeyOf(nodeId, step)}`);
		return { project: { ...refs.project, name: refs.project.identifier }, row };
	};
	/**
	 * The issue's move is part of the step's: a failure rejects the whole move, so it is reported and tried again rather
	 * than recorded as done. The step's own move is forward only, so trying again changes nothing there.
	 */
	const moveIssue = async (work: () => Promise<unknown>, nodeId: string): Promise<void> => {
		try {
			await work();
		} catch (error) {
			const cause = error instanceof Error ? error.message : String(error);
			throw new Error(`issue ${nodeId} not moved: ${cause}`, { cause: error });
		}
	};
	return {
		async start(refs, nodeId, step, signal) {
			const { project, row } = rowOf(refs, nodeId, step);
			const forward = { forwardOnly: true, signal };
			const { ref } = await service.setColumn(project, row.id, "started", forward);
			const parent = refs.nodes[nodeId];
			if (parent)
				await moveIssue(() => service.setColumn(project, parent.id, "started", forward), nodeId);
			return issueRef(ref);
		},
		async complete(refs, nodeId, step, signal) {
			const { project, row } = rowOf(refs, nodeId, step);
			const forward = { forwardOnly: true, signal };
			const { ref } = await service.setColumn(project, row.id, "completed", forward);
			const parent = refs.nodes[nodeId];
			if (parent)
				await moveIssue(async () => {
					const prefix = `${nodeId}.`;
					const mine = Object.entries(refs.steps).filter(
						([key]) => key.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length)),
					);
					// A step whose row was never written is still open work.
					if (mine.length < (refs.planned?.[nodeId] ?? 0)) return;
					const others = mine.filter(([, other]) => other.id !== row.id);
					// Last step first: work runs in step order, so an open one is usually found with one read.
					for (const [, other] of others.reverse()) {
						const item = await service.findItem(project, other.id, signal);
						// A row that cannot be read counts as open: better an issue left open than one closed early.
						if (!(item?.column && FINISHED[item.column])) return;
					}
					await service.setColumn(project, parent.id, "completed", forward);
				}, nodeId);
			return issueRef(ref);
		},
	};
}
