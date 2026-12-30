// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * dataplane-continuum.ts, continuum transition records in the ledger,
 * through the #703 data plane (Ultrathink Continuum Upgrade W3,
 * ULTRATHINK-163).
 *
 * PR #703 gave the plugin its data plane client (`dataplane.ts`): the
 * ledger facts a host reports about a plan, posted to Agent Substrate's
 * `/events` as append-only facts, the same writer every CF-ULTRATHINK
 * fact uses. This module is the thinnest extension of that path for
 * continuum machines: one new fact action,
 * `ultrathink.continuum.transition`, reported per applied transition
 * from the actor system (`src/continuum/actor-system.ts`). There is no
 * second writer and no direct Databend client in the plugin: the data
 * plane is the ledger path, and this rides it behind the same
 * `Dataplane` interface, append-only (a report is an append; nothing
 * here creates, moves or rewrites a feature record).
 *
 * Like every data plane writer, a refused or unanswered report leaves
 * the record out and stops nothing: the return value says whether the
 * ledger took it, and the sink form swallows the answer entirely.
 */
import type { ContinuumTransitionRecord, TransitionSink } from "../continuum/actor-system.ts";
import { type Dataplane, factDigest } from "./dataplane.ts";

/** The server's token shape (as in dataplane-records.ts): ids outside it are sent as a `dg-` prefixed digest, so a hashed id can never be mistaken for a literal one. */
const TOKEN = /^[A-Za-z0-9._/:-]{1,100}$/;

const token = (value: string): string =>
	TOKEN.test(value) ? value : `dg-${factDigest(value).slice(0, 29)}`;

/**
 * Reports one continuum transition as a ledger fact. The instance id
 * rides as the fact's graph id (the session the data plane files the
 * fact under is `ultrathink:<instanceId>`), so a machine instance's
 * transitions read back as one ordered session. Resolves to whether
 * the data plane accepted the fact.
 */
export async function recordContinuumTransition(
	dataplane: Dataplane,
	record: ContinuumTransitionRecord,
): Promise<boolean> {
	const head = record.contextRefs.headSha;
	return dataplane.report({
		action: "ultrathink.continuum.transition",
		graphId: token(record.instanceId),
		payload: {
			machine: record.machine,
			...(record.machineVersion ? { machineVersion: record.machineVersion } : {}),
			from: record.from,
			to: record.to,
			eventType: record.eventType,
			...(record.eventId ? { eventId: record.eventId } : {}),
			at: record.at,
			...(typeof head === "string" ? { head } : {}),
		},
	});
}

/** The ledger sink form of {@link recordContinuumTransition} for the actor system. */
export function createDataplaneTransitionSink(dataplane: Dataplane): TransitionSink {
	return {
		name: "dataplane-ledger",
		async recordTransition(record) {
			await recordContinuumTransition(dataplane, record).catch(() => false);
		},
	};
}
