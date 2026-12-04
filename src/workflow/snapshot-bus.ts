// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Single-writer snapshot bus (phase 146).
 *
 * `publishSnapshot(graphId, payload)` is the only entry point for
 * publishing graph snapshots. Concurrent publishers serialize on an
 * internal queue, never interleaving: each one gets its own monotonic
 * `seq`, and the latest record of a graph is the highest `seq`. A publisher
 * that cannot wait opts into `failFast`, and gets a typed `SNAPSHOT_BUSY`
 * denial instead of queueing.
 *
 * Every snapshot is checksummed (SHA-256 of the payload) and stamped
 * `{ writer, seq, at }`. Publications and denials emit events, consumable
 * by U8's reconciler and phase C's mirror. Materialization (writing the
 * snapshot to its target path) goes through the protected-path gate:
 * the gate is consulted before queueing and again at write time (defense
 * in depth), so a foreign writer to a protected path is refused with a
 * typed `PROTECTED_PATH` error even through the bus.
 */

import { createHash } from "node:crypto";
import { ProtectedPathError, protectedPathGate } from "./protected-paths.ts";
import type { ProtectedPaths } from "./protected-paths.ts";

/** One published snapshot: payload, checksum, and stamp `{ writer, seq, at }`. */
export interface SnapshotRecord {
	readonly graphId: string;
	readonly payload: string;
	readonly writer: string;
	readonly seq: number;
	readonly at: string;
	readonly checksum: string;
}

interface SnapshotPublishedEvent {
	readonly type: "published";
	readonly graphId: string;
	readonly writer: string;
	readonly seq: number;
	readonly at: string;
	readonly checksum: string;
}

interface SnapshotDeniedEvent {
	readonly type: "denied";
	readonly graphId: string;
	readonly writer: string;
	readonly reason: "SNAPSHOT_BUSY" | "PROTECTED_PATH";
	readonly path?: string;
	readonly at: string;
}

/** Bus events: one per publication and one per denial. */
export type SnapshotBusEvent = SnapshotPublishedEvent | SnapshotDeniedEvent;

/** Options for one publication. */
export interface PublishSnapshotOptions {
	/** The publishing layer; defaults to the bus itself. */
	readonly writer?: string;
	/** When set, the published payload is materialized to this file through the gate. */
	readonly targetPath?: string;
	/** Refuse with `SNAPSHOT_BUSY` instead of queueing behind an in-flight publication. */
	readonly failFast?: boolean;
}

/** Typed denial when a `failFast` publication arrives while another is in flight. */
export class SnapshotBusyError extends Error {
	readonly code = "SNAPSHOT_BUSY";
	readonly graphId: string;
	readonly writer: string;

	constructor(graphId: string, writer: string) {
		super(`snapshot publication for graph ${graphId} refused: another publication is in flight`);
		this.name = "SnapshotBusyError";
		this.graphId = graphId;
		this.writer = writer;
	}
}

/** SHA-256 of the UTF-8 bytes, as lowercase hex. */
export function snapshotChecksum(payload: string): string {
	return createHash("sha256").update(payload, "utf8").digest("hex");
}

/** The single-writer snapshot bus: one instance per process (or per test). */
export class SnapshotBus {
	readonly #now: () => string;
	readonly #gate: ProtectedPaths;
	readonly #listeners = new Set<(event: SnapshotBusEvent) => void>();
	readonly #records = new Map<string, SnapshotRecord[]>();
	#tail: Promise<void> = Promise.resolve();
	#pending = 0;
	#seq = 0;

	constructor(options: { now?: () => string; gate?: ProtectedPaths } = {}) {
		this.#now = options.now ?? (() => new Date().toISOString());
		this.#gate = options.gate ?? protectedPathGate;
	}

	/** Subscribes to bus events; returns the unsubscribe function. */
	on(listener: (event: SnapshotBusEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/**
	 * Publishes `payload` for `graphId`: the single snapshot entry point.
	 * Serializes behind earlier publications; denies (typed) on
	 * `failFast` contention or a protected-path refusal.
	 */
	async publishSnapshot(
		graphId: string,
		payload: string,
		options: PublishSnapshotOptions = {},
	): Promise<SnapshotRecord> {
		const writer = options.writer ?? "snapshot-bus";
		if (options.targetPath !== undefined) {
			try {
				this.#gate.assertWritable(options.targetPath, writer);
			} catch (error) {
				if (error instanceof ProtectedPathError) {
					this.#emit({
						type: "denied",
						graphId,
						writer,
						reason: "PROTECTED_PATH",
						path: options.targetPath,
						at: this.#now(),
					});
				}
				throw error;
			}
		}
		if (options.failFast === true && this.#pending > 0) {
			this.#emit({ type: "denied", graphId, writer, reason: "SNAPSHOT_BUSY", at: this.#now() });
			throw new SnapshotBusyError(graphId, writer);
		}
		this.#pending += 1;
		try {
			const task = this.#tail.then(() => this.#run(graphId, payload, writer, options.targetPath));
			this.#tail = task.then(
				() => undefined,
				() => undefined,
			);
			return await task;
		} finally {
			this.#pending -= 1;
		}
	}

	/** The highest-`seq` snapshot of `graphId`, when one was published. */
	latest(graphId: string): SnapshotRecord | undefined {
		const records = this.#records.get(graphId);
		return records?.[records.length - 1];
	}

	/** Every snapshot of `graphId`, in publication order. */
	history(graphId: string): readonly SnapshotRecord[] {
		return [...(this.#records.get(graphId) ?? [])];
	}

	#run(
		graphId: string,
		payload: string,
		writer: string,
		targetPath: string | undefined,
	): SnapshotRecord {
		this.#seq += 1;
		const record: SnapshotRecord = {
			graphId,
			payload,
			writer,
			seq: this.#seq,
			at: this.#now(),
			checksum: snapshotChecksum(payload),
		};
		if (targetPath !== undefined) {
			// Second gate check at write time: defense in depth with the pre-queue check.
			this.#gate.writeProtectedFile(targetPath, payload, writer);
		}
		const records = this.#records.get(graphId) ?? [];
		records.push(record);
		this.#records.set(graphId, records);
		this.#emit({
			type: "published",
			graphId,
			writer,
			seq: record.seq,
			at: record.at,
			checksum: record.checksum,
		});
		return record;
	}

	#emit(event: SnapshotBusEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}

/** The process-wide bus; generators and mirrors share it. */
const defaultSnapshotBus = new SnapshotBus();

/**
 * Publishes a snapshot through the process-wide bus: the single entry
 * point every snapshot publisher uses.
 */
export function publishSnapshot(
	graphId: string,
	payload: string,
	options: PublishSnapshotOptions = {},
): Promise<SnapshotRecord> {
	return defaultSnapshotBus.publishSnapshot(graphId, payload, options);
}
