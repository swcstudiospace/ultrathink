// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CF-ULTRATHINK-05: a plan job that reaches its run ceiling asks Substrate for more and waits for an operator's
 * decision, so the planning call that was refused can be made with the grant. Only with the data plane on.
 */
import { createDataplane, type Dataplane } from "../../../src/substrate/dataplane.ts";
import type { Ledger } from "../cost/ledger.ts";
import { reportDailyBudget } from "./budget-report.ts";

const DECISION_POLL_MS = 5_000;

export interface CeilingInput {
	env: Record<string, string | undefined>;
	ledger: Pick<Ledger, "spentForDay" | "spentForRun" | "extend">;
	dailyTokenCeiling: number;
	runId: string;
	/** The planning session the request is made about. */
	sessionId: string;
	host: string;
	/** Counts this job's requests, so each has its own record. */
	epoch: number;
	tokens: number;
	deadlineSeconds: number;
	signal: AbortSignal;
	now: () => number;
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	fetch?: typeof fetch;
}

/** The request's key once its grant is in the ledger; undefined when it is off, refused, denied or not decided. */
export async function requestCeiling(
	input: CeilingInput,
): Promise<{ key: string; dataplane: Dataplane } | undefined> {
	const { env, ledger, sessionId, host, signal } = input;
	// A remainder cannot be granted against without a daily ceiling to take it from.
	if (input.dailyTokenCeiling <= 0) return undefined;
	const dataplane = createDataplane({
		env,
		host,
		signal,
		...(input.fetch ? { fetch: input.fetch } : {}),
	});
	if (!dataplane || !(await dataplane.registerGraph(sessionId))) return undefined;
	const reported = await reportDailyBudget({
		env,
		ledger,
		dailyTokenCeiling: input.dailyTokenCeiling,
		graphId: sessionId,
		host,
		now: input.now(),
		...(input.fetch ? { fetch: input.fetch } : {}),
	});
	if (!reported) return undefined;
	const created = await dataplane.create("CF-ULTRATHINK-05", {
		planSessionId: sessionId,
		stage: "plan",
		epoch: input.epoch,
		spentTokens: ledger.spentForRun(input.runId),
		requestedTokens: input.tokens,
		deadlineSeconds: input.deadlineSeconds,
	});
	if (!created.ok) return undefined;
	const { key } = created.result;
	const deadline = input.now() + input.deadlineSeconds * 1000;
	while (!signal.aborted && input.now() < deadline) {
		const grant = await dataplane.ceilingGrant(key);
		if (grant.ok) {
			if (grant.result.state === "granted" && grant.result.tokens > 0) {
				// No grant is worth more than a whole day's budget, whatever the server answers.
				ledger.extend(input.runId, key, Math.min(grant.result.tokens, input.dailyTokenCeiling));
				return { key, dataplane };
			}
			if (grant.result.state !== "requested") return undefined;
			// A refusal is final; a missing or failing server may answer the next poll.
		} else if (!/^(unreachable|http-(5\d\d|429))$/.test(grant.reason)) return undefined;
		await input.sleep(DECISION_POLL_MS, signal);
	}
	return undefined;
}
