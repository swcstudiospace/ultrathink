// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The seam for a tracker beside Linear and Notion. `createTracking` runs a provider as its own branch, under the same
 * budget, checkpoints and status as the two built-in ones; the closeout asks it to move one row. A provider keeps its
 * references in its own section of `TrackingRefs`, so records written before it existed still load.
 */
import type { IssueRef, ProviderRefs, TrackingRefs, TrackPlan } from "./types.ts";

export type TrackProviderId = "plane";

/** One creation pass of a provider. */
export interface TrackProviderRun {
	readonly plan: TrackPlan;
	/** The provider's own section, holding the rows of an earlier run; the provider adds the ones it makes. */
	readonly refs: ProviderRefs;
	/** Node ids whose think fill is degraded: their rows carry the "[degraded fill]" marker. */
	readonly degraded: ReadonlySet<string>;
	readonly correlationId?: string;
	readonly signal: AbortSignal;
	/** Call after each row is stored in `refs`: it checkpoints the refs and reports progress. */
	readonly onRow: (nodeId: string, step: number | undefined, ref: IssueRef) => void;
	/** Records one short, secret-free error line. */
	readonly fail: (message: string) => void;
}

export interface TrackProvider {
	readonly id: TrackProviderId;
	/** Creates or finds every row of the plan. Reports failures through `fail`; a thrown error is reported too. */
	create(run: TrackProviderRun): Promise<void>;
}

/** Moves the row of one Sub Issue. A failure is thrown with a short, secret-free message. */
export interface StepMover {
	/** Marks the Sub Issue in progress. */
	start(refs: ProviderRefs, nodeId: string, step: number, signal?: AbortSignal): Promise<IssueRef>;
	/** Marks the Sub Issue done. */
	complete(
		refs: ProviderRefs,
		nodeId: string,
		step: number,
		signal?: AbortSignal,
	): Promise<IssueRef>;
}

/**
 * The issue each plan row is shown and cited by: Linear's where it has one, else Plane's. Printing one identifier per row
 * keeps the checklist short when several trackers are configured.
 */
export function primaryRefs(
	tracking: Pick<TrackingRefs, "linear" | "plane">,
): Pick<ProviderRefs, "nodes" | "steps"> {
	return {
		nodes: { ...tracking.plane?.nodes, ...tracking.linear.nodes },
		steps: { ...tracking.plane?.steps, ...tracking.linear.steps },
	};
}
