// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * actor-system.ts, the Substrate foundations layer for Ultrathink's
 * continuum machines (Ultrathink Continuum Upgrade W3, ULTRATHINK-163).
 *
 * Before this module the estate's XState machines were each driven by
 * their own ad-hoc host code: the continuum kernel has its actor-per-node
 * driver (`kernel/driver.ts`), the review continuum (W2) exposes a raw
 * actor plus `sendReviewEvent`, and the planning-session chart is driven
 * inside the grokbot host. This layer is the one place hosts spawn
 * continuum actors and send events through, so every applied transition
 * is observed in exactly one shape, {@link ContinuumTransitionRecord},
 * and fanned out to the transition sinks (JetStream flow, Databend
 * ledger via the #703 data plane, or any injected sink) by one code
 * path. A refused event emits nothing: the record exists only for
 * transitions that actually happened, mirroring the kernel's own
 * append-only history discipline.
 *
 * Minimal by design: it wraps the machines that exist (kernel phase
 * machine, review continuum) and exposes {@link ContinuumActorSystem.emit}
 * so future continuum machines join by emitting the same record shape
 * through the same sinks, without this module growing a framework.
 *
 * Sink failures never reach the caller: emission is tracked so a host
 * (or a test) can `flush()` before exit, and a sink that throws is
 * swallowed, a continuum transition must not fail because its ledger
 * or flow leg is down, exactly as the wiki event publisher and the
 * data plane client already behave.
 */
import {
	createReviewContinuum,
	REVIEW_CONTINUUM_VERSION,
	type ReviewContinuumActor,
	type ReviewContinuumEvent,
	type SendReviewEventResult,
	sendReviewEvent,
} from "../ship/review-continuum.machine.ts";
import { createPhaseNode, type PhaseNode } from "./kernel/driver.ts";
import {
	PHASE_MACHINE_VERSION,
	type PhaseEvent,
	type PhaseTransitionRecord,
} from "./kernel/phase-state.machine.ts";

export const CONTINUUM_ACTOR_SYSTEM_VERSION = "1.0.0";

/**
 * One applied continuum transition, as every sink receives it. `from` /
 * `to` are the machine's own state names; `contextRefs` carries bounded
 * identifying references (repo, PR number, head sha, node title), never
 * payloads, prompts or credentials.
 */
export interface ContinuumTransitionRecord {
	/** The id of the event that caused the transition, when the machine's events carry one. */
	eventId?: string;
	/** Machine id, e.g. "phase-state" or "review-continuum". */
	machine: string;
	/** The machine's own version string, when it declares one. */
	machineVersion?: string;
	/** The actor instance the transition belongs to (node id, `repo:pr`, session id). */
	instanceId: string;
	from: string;
	to: string;
	/** The event type that caused the transition. */
	eventType: string;
	/** ISO timestamp the host event carried. */
	at: string;
	contextRefs: Record<string, string | number | boolean | null>;
}

/**
 * A consumer of transition records: the JetStream flow sink, the
 * Databend ledger sink, or a test's memory sink. Implementations must
 * not throw; the actor system also guards each call, so a throwing
 * sink degrades to a lost record, never a failed transition.
 */
export interface TransitionSink {
	readonly name: string;
	recordTransition(record: ContinuumTransitionRecord): Promise<void>;
}

/** A phase node whose applied sends are observed by the actor system. */
export interface TrackedPhaseNode extends PhaseNode {
	readonly nodeId: string;
}

/** A review continuum actor plus the one door its events enter through. */
export interface TrackedReviewContinuum {
	readonly actor: ReviewContinuumActor;
	readonly instanceId: string;
	send(event: ReviewContinuumEvent): SendReviewEventResult;
}

export interface ContinuumActorSystem {
	/** Spawns a kernel phase node; every applied event emits one transition record. */
	spawnPhaseNode(input: { nodeId: string; title: string; owner: string }): TrackedPhaseNode;
	/** Spawns the W2 review continuum; every applied event emits one transition record. */
	spawnReviewContinuum(input: {
		repo: string;
		pr: number;
		headSha: string;
		maxRounds?: number;
		originatorPresent?: boolean;
		addressedTo?: string;
	}): TrackedReviewContinuum;
	/**
	 * Emits a transition record for a machine this layer does not wrap
	 * (the join point for future continuum machines). The caller owns
	 * the record's truth: emit only for transitions that were applied.
	 */
	emit(record: ContinuumTransitionRecord): void;
	/** Resolves when every emission so far has settled at every sink. */
	flush(): Promise<void>;
}

/** Creates the actor system over the given sinks (possibly none). */
/**
 * Flattens an XState state value to one deterministic name: a string
 * value is itself; an object value (nested or parallel states) folds
 * to its leaf paths, dotted within a branch and joined with "+"
 * across parallel branches, so a recorded from-state is never the
 * "[object Object]" a bare String(value) would produce.
 */
export function stateValueName(value: unknown): string {
	if (typeof value === "string") return value;
	if (value !== null && typeof value === "object") {
		const paths: string[] = [];
		const walk = (node: unknown, prefix: string): void => {
			if (typeof node === "string") {
				paths.push(prefix === "" ? node : `${prefix}.${node}`);
				return;
			}
			if (node !== null && typeof node === "object") {
				const entries = Object.entries(node as Record<string, unknown>);
				if (entries.length === 0) {
					if (prefix !== "") paths.push(prefix);
					return;
				}
				for (const [key, sub] of entries) walk(sub, prefix === "" ? key : `${prefix}.${key}`);
				return;
			}
			if (prefix !== "") paths.push(prefix);
		};
		walk(value, "");
		if (paths.length > 0) return paths.join("+");
	}
	return String(value);
}

/** Creates the actor system over the given sinks (possibly none). */
export function createContinuumActorSystem(
	sinks: readonly TransitionSink[] = [],
): ContinuumActorSystem {
	const pending = new Set<{ promise: Promise<void> }>();
	const emit = (record: ContinuumTransitionRecord): void => {
		for (const sink of sinks) {
			const entry = {
				promise: Promise.resolve()
					.then(() => sink.recordTransition(record))
					.catch(() => undefined),
			};
			pending.add(entry);
			void entry.promise.then(() => {
				pending.delete(entry);
			});
		}
	};
	return {
		emit,
		async flush() {
			while (pending.size > 0) await Promise.all([...pending].map((entry) => entry.promise));
		},
		spawnPhaseNode(input) {
			const node = createPhaseNode(input);
			return {
				nodeId: input.nodeId,
				state: () => node.state(),
				holdOrigin: () => node.holdOrigin(),
				gateQuestion: () => node.gateQuestion(),
				holdReason: () => node.holdReason(),
				send(event: PhaseEvent): PhaseTransitionRecord | null {
					const record = node.send(event);
					if (record !== null) {
						emit({
							machine: "phase-state",
							machineVersion: PHASE_MACHINE_VERSION,
							instanceId: input.nodeId,
							from: record.from,
							to: record.to,
							eventType: record.event,
							at: record.at,
							contextRefs: {
								title: input.title,
								owner: input.owner,
								...(record.origin ? { origin: record.origin } : {}),
								...(record.note ? { note: record.note } : {}),
							},
						});
					}
					return record;
				},
			};
		},
		spawnReviewContinuum(input) {
			const actor = createReviewContinuum(input);
			const instanceId = `${input.repo}:${input.pr}`;
			return {
				actor,
				instanceId,
				send(event: ReviewContinuumEvent): SendReviewEventResult {
					const before = actor.getSnapshot();
					const result = sendReviewEvent(actor, event);
					if (result.applied) {
						const context = actor.getSnapshot().context;
						emit({
							eventId: event.eventId,
							machine: "review-continuum",
							machineVersion: REVIEW_CONTINUUM_VERSION,
							instanceId,
							from: stateValueName(before.value),
							to: result.state,
							eventType: event.type,
							at: event.at,
							contextRefs: {
								repo: context.repo,
								pr: context.pr,
								headSha: context.headSha,
								roundsUsed: context.roundsUsed,
								maxRounds: context.maxRounds,
							},
						});
					}
					return result;
				},
			};
		},
	};
}

/** A sink that keeps every record in memory: the test double and the smallest real consumer. */
export function createMemoryTransitionSink(): TransitionSink & {
	readonly records: ContinuumTransitionRecord[];
} {
	const records: ContinuumTransitionRecord[] = [];
	return {
		name: "memory",
		records,
		async recordTransition(record) {
			records.push(record);
		},
	};
}
