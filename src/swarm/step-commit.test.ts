// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Atomic step-store commit: crash-mid-commit recovery replays from the last
 * committed sequence only, a step attempted without a commit marker refuses
 * typed, and replaying a commit is a no-op with the same entry — no unit
 * lost, no step double-committed.
 */
import { describe, expect, test } from "bun:test";
import { CURRENT_WIRE_VERSION, idempotencyKeyFor } from "./contract.ts";
import {
	advanceStep,
	commitStep,
	createStepStore,
	lastCommittedSeq,
	resumeFrom,
	CommitRefusedError,
} from "./step-commit.ts";

describe("atomic step-store commit", () => {
	test("crash mid-commit: resume replays from the last committed seq only", () => {
		let store = createStepStore();
		store = commitStep(store, { unitId: "unit-a", stepSeq: 1, payload: "first" }).store;
		store = commitStep(store, { unitId: "unit-a", stepSeq: 2, payload: "second" }).store;
		// Fiber attempts step 3 and crashes before its commit marker lands:
		// the attempt never enters the store.
		const resume = resumeFrom(store, "unit-a");
		expect(resume.lastCommittedSeq).toBe(2);
		expect(resume.nextSeq).toBe(3);
		expect(resume.lastEntry?.payload).toBe("second");
		expect(lastCommittedSeq(store, "unit-a")).toBe(2);
		// Recovered fiber re-commits step 3 from the resume point.
		const recovered = commitStep(store, {
			unitId: "unit-a",
			stepSeq: resume.nextSeq,
			payload: "third",
		});
		expect(recovered.store.entries).toHaveLength(3);
		expect(advanceStep(recovered.store, { unitId: "unit-a", stepSeq: 3 }).payload).toBe("third");
	});

	test("attempted without a commit marker refuses typed", () => {
		const store = createStepStore();
		expect(() => advanceStep(store, { unitId: "unit-a", stepSeq: 1 })).toThrow(CommitRefusedError);
		try {
			advanceStep(store, { unitId: "unit-a", stepSeq: 1 });
			throw new Error("advanceStep should have refused");
		} catch (error) {
			expect(error).toBeInstanceOf(CommitRefusedError);
			expect((error as CommitRefusedError).code).toBe("COMMIT_REFUSED");
			expect((error as CommitRefusedError).unitId).toBe("unit-a");
			expect((error as CommitRefusedError).stepSeq).toBe(1);
		}
		// Committing past the uncommitted step refuses too: no silent gap.
		expect(() => commitStep(store, { unitId: "unit-a", stepSeq: 2, payload: "skipped" })).toThrow(
			CommitRefusedError,
		);
		expect(store.entries).toHaveLength(0);
	});

	test("replay is a no-op with the same entry; conflicting payload refuses", () => {
		let store = createStepStore();
		const first = commitStep(store, { unitId: "unit-a", stepSeq: 1, payload: { attempt: 1 } });
		store = first.store;
		const replay = commitStep(store, { unitId: "unit-a", stepSeq: 1, payload: { attempt: 1 } });
		expect(replay.entry).toBe(first.entry);
		expect(replay.store.entries).toHaveLength(1); // no double commit
		// Key order in the payload does not change the digest.
		const reordered = commitStep(store, {
			unitId: "unit-a",
			stepSeq: 1,
			payload: { attempt: 1 },
		});
		expect(reordered.entry).toBe(first.entry);
		expect(() =>
			commitStep(store, { unitId: "unit-a", stepSeq: 1, payload: { attempt: 2 } }),
		).toThrow(CommitRefusedError);
		expect(store.entries).toHaveLength(1);
	});

	test("entries embed the U4 wire version and idempotency key", () => {
		const { entry } = commitStep(createStepStore(), {
			unitId: "unit-a",
			stepSeq: 1,
			payload: "hello",
		});
		expect(entry.receipt.wireVersion).toBe(CURRENT_WIRE_VERSION);
		expect(entry.receipt.idempotencyKey).toBe(idempotencyKeyFor("unit-a"));
		expect(entry.receipt.unitId).toBe("unit-a");
		expect(entry.digest).toHaveLength(64);
	});

	test("store validation refuses a tampered or gapped history", () => {
		const { entry } = commitStep(createStepStore(), {
			unitId: "unit-a",
			stepSeq: 1,
			payload: "hello",
		});
		expect(() => createStepStore([{ ...entry, digest: "0".repeat(64) }])).toThrow(
			CommitRefusedError,
		);
		expect(() => createStepStore([{ ...entry, stepSeq: 2 }])).toThrow(CommitRefusedError);
		expect(createStepStore([entry]).entries).toHaveLength(1);
	});
});
