// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProtectedPathError, ProtectedPaths } from "./protected-paths.ts";
import {
	SnapshotBus,
	SnapshotBusyError,
	publishSnapshot,
	snapshotChecksum,
	type SnapshotBusEvent,
} from "./snapshot-bus.ts";

const NOW = "2026-12-04T00:00:00.000Z";

/** Builds a bus with a fixed clock and its own gate, so tests never touch the shared ones. */
function testBus(): SnapshotBus {
	return new SnapshotBus({ now: () => NOW, gate: new ProtectedPaths({ now: () => NOW }) });
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("snapshot bus", () => {
	test("serializes concurrent publishers: every publish lands whole, in seq order", async () => {
		const bus = testBus();
		const records = await Promise.all(
			["a", "b", "c", "d"].map((payload, index) =>
				bus.publishSnapshot("graph-1", payload.repeat(64), { writer: `writer-${index}` }),
			),
		);
		expect(records.map((record) => record.seq).sort((x, y) => x - y)).toEqual([1, 2, 3, 4]);
		const history = bus.history("graph-1");
		expect(history).toHaveLength(4);
		for (const record of history) {
			expect(record.payload).toMatch(/^([a-d])\1+$/);
			expect(record.checksum).toBe(sha256(record.payload));
		}
		expect(bus.latest("graph-1")).toBe(history[history.length - 1]);
	});

	test("second writer loses typed: failFast contention denies with SNAPSHOT_BUSY", async () => {
		const bus = testBus();
		const events: SnapshotBusEvent[] = [];
		bus.on((event) => events.push(event));
		const winner = bus.publishSnapshot("graph-1", "winner", { writer: "writer-a", failFast: true });
		const loser = bus.publishSnapshot("graph-1", "loser", { writer: "writer-b", failFast: true });
		const winnerRecord = await winner;
		await expect(loser).rejects.toBeInstanceOf(SnapshotBusyError);
		const loserError = await loser.catch((error: unknown) => error);
		expect((loserError as SnapshotBusyError).code).toBe("SNAPSHOT_BUSY");
		expect(winnerRecord.checksum).toBe(snapshotChecksum("winner"));
		// The denial is emitted synchronously, before the winner's publication lands.
		expect(events).toEqual([
			{ type: "denied", graphId: "graph-1", writer: "writer-b", reason: "SNAPSHOT_BUSY", at: NOW },
			{
				type: "published",
				graphId: "graph-1",
				writer: "writer-a",
				seq: 1,
				at: NOW,
				checksum: sha256("winner"),
			},
		]);
	});

	test("snapshots are stamped with writer, seq, and at", async () => {
		const bus = testBus();
		const record = await bus.publishSnapshot("graph-9", "payload", { writer: "generate-state" });
		expect(record).toEqual({
			graphId: "graph-9",
			payload: "payload",
			writer: "generate-state",
			seq: 1,
			at: NOW,
			checksum: sha256("payload"),
		});
	});

	test("bus is the sole source of STATE content: the file equals the published snapshot", async () => {
		const bus = testBus();
		const root = mkdtempSync(join(tmpdir(), "snapshot-bus-"));
		try {
			const target = join(root, ".planning", "STATE.md");
			const record = await bus.publishSnapshot("state", "# generated state\n", {
				writer: "generate-state",
				targetPath: target,
			});
			expect(readFileSync(target, "utf8")).toBe(record.payload);
			expect(bus.latest("state")?.payload).toBe(readFileSync(target, "utf8"));
			expect(record.checksum).toBe(sha256(readFileSync(target, "utf8")));
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});

	test("foreign writer to a protected target is denied typed and emits a denied event", async () => {
		const gate = new ProtectedPaths({ now: () => NOW });
		const bus = new SnapshotBus({ now: () => NOW, gate });
		const events: SnapshotBusEvent[] = [];
		bus.on((event) => events.push(event));
		const root = mkdtempSync(join(tmpdir(), "snapshot-bus-"));
		try {
			const target = join(root, ".planning", "STATE.md");
			const attempt = bus.publishSnapshot("state", "foreign", {
				writer: "stray-layer",
				targetPath: target,
			});
			await expect(attempt).rejects.toBeInstanceOf(ProtectedPathError);
			expect(events).toEqual([
				{
					type: "denied",
					graphId: "state",
					writer: "stray-layer",
					reason: "PROTECTED_PATH",
					path: target,
					at: NOW,
				},
			]);
			expect(gate.refusals()).toEqual([{ path: target, writer: "stray-layer", at: NOW }]);
			expect(bus.latest("state")).toBeUndefined();
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});

	test("module-level publishSnapshot publishes through the shared bus", async () => {
		const record = await publishSnapshot("graph-module", "shared", { writer: "generate-state" });
		expect(record.graphId).toBe("graph-module");
		expect(record.payload).toBe("shared");
		expect(record.checksum).toBe(sha256("shared"));
	});
});
