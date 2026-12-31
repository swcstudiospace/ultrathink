// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * jetstream-sink.ts, continuum transition events on the estate NATS
 * JetStream plane (Ultrathink Continuum Upgrade W3, ULTRATHINK-163).
 *
 * The estate plane had exactly one publisher before this module: the
 * wiki usage events in `src/wiki/events.ts`, a never-throws raw-socket
 * JetStream publisher. This sink reuses that publisher and its endpoint
 * resolution unchanged (same env, same substrate env file, same
 * fail-closed rules) and adds the continuum subject family:
 *
 *   continuum.transition.<machine>     e.g. continuum.transition.review-continuum
 *
 * Publication is best-effort in the wiki publisher's exact sense: a
 * missing endpoint, a refused publish or a timeout resolves to no ack
 * and changes nothing for the caller. `ULTRATHINK_CONTINUUM_EVENTS=0`
 * disables this sink entirely. Tests inject a fake publisher, so no
 * test touches the live plane.
 */
import { publish, resolveEndpoint, type Endpoint } from "../wiki/events.ts";
import type { ContinuumTransitionRecord, TransitionSink } from "./actor-system.ts";

/** The publish function this sink drives: the wiki publisher's shape. */
export type JetStreamPublish = (
	subject: string,
	payload: string,
	endpoint: Endpoint,
) => Promise<{ stream: string; seq: number } | null>;

/** The JetStream subject one machine's transitions publish on: dots and unsafe chars fold to `-`. */
export function continuumTransitionSubject(machine: string): string {
	const safe = machine.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
	return `continuum.transition.${safe}`;
}

/** The wire payload for one transition record: the record, plus the family markers the plane's consumers key on. */
export function continuumTransitionPayload(record: ContinuumTransitionRecord): string {
	return JSON.stringify({
		type: "continuum.transition",
		surface: "ultrathink-continuum",
		machine: record.machine,
		...(record.machineVersion ? { machineVersion: record.machineVersion } : {}),
		instanceId: record.instanceId,
		...(record.eventId ? { eventId: record.eventId } : {}),
		from: record.from,
		to: record.to,
		eventType: record.eventType,
		at: record.at,
		contextRefs: record.contextRefs,
	});
}

export interface JetStreamTransitionSinkOptions {
	/** Env the endpoint resolves from; defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/** Publisher seam: tests inject a fake; production uses the wiki publisher. */
	publishFn?: JetStreamPublish;
	/** Endpoint seam: overrides endpoint resolution (tests, or a pinned plane). */
	endpoint?: Endpoint | null;
}

/**
 * The JetStream transition sink. Resolves its endpoint via the wiki
 * publisher's resolver and reuses it for up to a minute (the TTL
 * bounds both the per-record file read and how stale a rotated
 * substrate env value can be); while no endpoint resolves it keeps
 * re-resolving per record, so a plane that comes up later is still
 * found. When no endpoint
 * resolves, records are dropped silently (the wiki publisher's
 * fail-closed posture: never publish to an unauthenticated guess).
 */
export function createJetStreamTransitionSink(
	options: JetStreamTransitionSinkOptions = {},
): TransitionSink {
	const env = options.env ?? process.env;
	const publishFn = options.publishFn ?? publish;
	let resolved: Endpoint | undefined;
	let resolvedAt = 0;
	return {
		name: "jetstream",
		async recordTransition(record) {
			if (env.ULTRATHINK_CONTINUUM_EVENTS === "0") return;
			let endpoint: Endpoint | null;
			if (options.endpoint !== undefined) {
				endpoint = options.endpoint;
			} else if (resolved !== undefined && Date.now() - resolvedAt < 60_000) {
				endpoint = resolved;
			} else {
				endpoint = resolveEndpoint(env);
				if (endpoint !== null) {
					resolved = endpoint;
					resolvedAt = Date.now();
				}
			}
			if (endpoint === null) return;
			await publishFn(
				continuumTransitionSubject(record.machine),
				continuumTransitionPayload(record),
				endpoint,
			).catch(() => null);
		},
	};
}
