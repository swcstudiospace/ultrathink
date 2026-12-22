// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The trackers a host moves a Sub Issue in: every one the user configured, with the credentials of the shared store. A
 * configured tracker without a usable credential is named in the outcome instead of being skipped.
 */
import type { UltrathinkConfig } from "../config.ts";
import { createMcpClientIfCredentialed } from "../mcp/client.ts";
import { storePath as defaultStorePath } from "../mcp/store.ts";
import { type PlaneDeps, planeConfigured, resolvePlane } from "../plane/settings.ts";
import {
	type CloseSubIssueInput,
	createSubIssueCloser,
	type SubIssueCloseoutOutcome,
} from "./gateway.ts";
import { createPlaneStepMover } from "./plane.ts";
import type { StepMover } from "./provider.ts";
import type { IssueRef } from "./types.ts";

export interface HostCloseout {
	closeSubIssue: (input: CloseSubIssueInput) => Promise<SubIssueCloseoutOutcome>;
	/** Present when a configured tracker shows work in progress (Plane). */
	startSubIssue?: (input: CloseSubIssueInput) => Promise<IssueRef>;
}

export function createHostCloseout(
	config: UltrathinkConfig,
	deps: {
		env?: Record<string, string | undefined>;
		/** Ends every tracker call of this host run, for a hook with a deadline. */
		signal?: AbortSignal;
		log?: (message: string) => void;
		plane?: PlaneDeps;
	} = {},
): HostCloseout {
	const env = deps.env ?? process.env;
	const configured = {
		linear: config.linear.team.trim() !== "",
		notion: config.notion.dataSourceUrl.trim() !== "",
		plane: planeConfigured(config.plane, env),
	};
	// One idempotency set for the host run: a Sub Issue closes at most once per process.
	const closed = new Set<string>();
	let mover: StepMover | undefined;
	const planeMover = (): StepMover | undefined => {
		if (!configured.plane || mover) return mover;
		const resolved = resolvePlane(config.plane, env, { log: deps.log, ...deps.plane });
		if (resolved.ok) mover = createPlaneStepMover(resolved.service, deps.log);
		else deps.log?.(`plane: ${resolved.detail}`);
		return mover;
	};
	return {
		async closeSubIssue(input) {
			const clientDeps = { storePath: defaultStorePath() };
			const linear = configured.linear
				? createMcpClientIfCredentialed("linear", clientDeps)
				: undefined;
			const notion = configured.notion
				? createMcpClientIfCredentialed("notion", clientDeps)
				: undefined;
			const plane = planeMover();
			try {
				return await createSubIssueCloser({
					...(linear ? { linear } : {}),
					...(notion ? { notion } : {}),
					...(plane ? { plane } : {}),
					configured,
					closed,
					log: deps.log,
				})({ ...input, signal: input.signal ?? deps.signal });
			} finally {
				for (const client of [linear, notion]) {
					try {
						client?.close();
					} catch {
						// reason: closing a tracker client is cleanup; it must not turn a finished closeout into a failure
					}
				}
			}
		},
		...(configured.plane
			? {
					async startSubIssue({ refs, nodeId, step, signal }: CloseSubIssueInput) {
						const plane = planeMover();
						if (!plane) throw new Error("Plane has no usable API key");
						if (!refs.plane) throw new Error("no Plane rows recorded for this plan");
						return await plane.start(refs.plane, nodeId, step, signal ?? deps.signal);
					},
				}
			: {}),
	};
}
