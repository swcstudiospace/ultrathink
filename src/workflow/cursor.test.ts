// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryStepStateStore, ingestStepEvent } from "../pstack/ingest.ts";
import { compileWorkbook, type CompileWorkbookInput, type Workbook } from "../pstack/workbook.ts";
import {
	advanceCursor,
	appendCheckpoint,
	appendEntry,
	type BranchOpened,
	type CursorCheckpointEntry,
	type CursorEntry,
	type CursorJournal,
	createCursorJournal,
	CursorError,
	type CursorErrorCode,
	initialCursor,
	isCursor,
	isCursorEntry,
	MAIN_BRANCH_ID,
	openBranch,
	resumeCheck,
	type ResumeReport,
} from "./cursor.ts";
import { fileStore } from "./phase-loop-store.ts";
import {
	attemptPhase,
	resetPhaseLoopStateForTests,
	type RuntimeConnectedCheck,
} from "./phase-loop.ts";

const READY = { completeUpliftCount: 1, unansweredBlockingClarifications: 0 };
const CONNECTED: RuntimeConnectedCheck = () => true;
const AT = "2026-11-17T10:00:00.000Z";

function through(runtimeId: string, phase: "Discuss" | "Plan" | "Execute" | "Verify") {
	const evidence =
		phase === "Execute"
			? { verificationCommand: "bun test src/workflow" }
			: phase === "Verify"
				? { testRunId: "run-1" }
				: {};
	return attemptPhase(runtimeId, { phase, ...READY, ...evidence }, CONNECTED).state;
}

function errorCodeOf(run: () => unknown): CursorErrorCode {
	try {
		run();
	} catch (error) {
		if (error instanceof CursorError) return error.code;
		throw error;
	}
	throw new Error("expected a CursorError");
}

function makeTwoStepWorkbook(): Workbook {
	const input: CompileWorkbookInput = {
		playbook: {
			name: "feature",
			version: "1",
			digest: createHash("sha256").update("feature@1").digest("hex"),
		},
		node: { graphId: "graph-1", nodeId: "node-1", phase: "execute" },
		steps: ["1", "2"].map((n) => ({
			id: `step-${n}`,
			instructionRef: `playbook:feature#step-${n}`,
			requiredTools: [],
			requiredSkills: [],
			check: { kind: "command", command: "bun test" } as const,
			evidenceSlot: { artifact: `evidence-${n}`, digestField: "sha256" },
			exitCriteria: "step done",
		})),
		context: {
			graphPosition: { phase: "execute", nodeId: "node-1" },
			dependencies: [],
			acceptanceCriteria: ["bun test passes"],
		},
	};
	return compileWorkbook(input);
}

function completeStep(workbook: Workbook, store: InMemoryStepStateStore, stepId: string): void {
	for (const transition of ["started", "check-passed"] as const) {
		const result = ingestStepEvent(
			{ workbookDigest: workbook.digest, stepId, transition, at: AT },
			store,
			workbook,
		);
		if (!result.ok) throw new Error(`ingest refused: ${result.error.message}`);
	}
	const attached = ingestStepEvent(
		{
			workbookDigest: workbook.digest,
			stepId,
			transition: "evidence-attached",
			at: AT,
			evidenceDigest: "d".repeat(64),
		},
		store,
		workbook,
	);
	if (!attached.ok) throw new Error(`ingest refused: ${attached.error.message}`);
}

/** Gives one step a recorded state that failed, so the loop-back re-opens (and checkpoints) it. */
function failStep(workbook: Workbook, store: InMemoryStepStateStore, stepId: string): void {
	for (const transition of ["started", "check-failed"] as const) {
		const result = ingestStepEvent(
			{ workbookDigest: workbook.digest, stepId, transition, at: AT },
			store,
			workbook,
		);
		if (!result.ok) throw new Error(`ingest refused: ${result.error.message}`);
	}
}

describe("cursor (pure journal layer)", () => {
	test("initialCursor sits at the origin of the main branch; advanceCursor moves forward only", () => {
		const origin = initialCursor("graph-1", "node-1");
		expect(origin).toEqual({
			graphId: "graph-1",
			nodeId: "node-1",
			stepIndex: 0,
			journalSeq: 0,
			branchId: MAIN_BRANCH_ID,
		});
		const advanced = advanceCursor(origin, { stepIndex: 3 });
		expect(advanced.stepIndex).toBe(3);
		expect(advanced.journalSeq).toBe(0);
		expect(errorCodeOf(() => advanceCursor(advanced, { stepIndex: 2 }))).toBe(
			"CURSOR_MOVED_BACKWARDS",
		);
		// Equal step index is not backwards.
		expect(advanceCursor(advanced, { stepIndex: 3 }).stepIndex).toBe(3);
	});

	test("every appendCheckpoint records one entry and seq strictly increases", () => {
		let journal = createCursorJournal();
		const typed: CursorJournal = journal;
		expect(typed).toHaveLength(0);
		let cursor = initialCursor("graph-1");
		cursor = advanceCursor(cursor, { nodeId: "node-1", stepIndex: 1 });
		journal = appendCheckpoint(journal, cursor);
		cursor = advanceCursor(cursor, { stepIndex: 2 });
		journal = appendCheckpoint(journal, cursor, "step-1");
		cursor = advanceCursor(cursor, { stepIndex: 3 });
		journal = appendCheckpoint(journal, cursor);
		expect(journal.map((entry) => entry.seq)).toEqual([1, 2, 3]);
		for (const entry of journal) {
			expect(entry.kind).toBe("checkpoint");
			if (entry.kind === "checkpoint") expect(entry.cursor.journalSeq).toBe(entry.seq);
		}
		expect(journal[1]).toMatchObject({ kind: "checkpoint", step: "step-1" });
		const second = journal[1] as CursorCheckpointEntry | undefined;
		expect(second?.step).toBe("step-1");
		expect(journal[0]).not.toHaveProperty("step");
	});

	test("a cursor moved backwards on the same branch refuses typed", () => {
		let journal = appendCheckpoint(
			createCursorJournal(),
			advanceCursor(initialCursor("graph-1"), { stepIndex: 1 }),
		);
		journal = appendCheckpoint(journal, advanceCursor(initialCursor("graph-1"), { stepIndex: 2 }));
		const stale = { ...initialCursor("graph-1"), journalSeq: 1, stepIndex: 2 };
		expect(errorCodeOf(() => appendCheckpoint(journal, stale))).toBe("CURSOR_MOVED_BACKWARDS");
		// A cursor resumed exactly at the branch tip advances it (not backwards).
		const resumed = { ...initialCursor("graph-1"), journalSeq: 2, stepIndex: 2 };
		expect(appendCheckpoint(journal, resumed)).toHaveLength(3);
	});

	test("a silent overlay on a journaled seq refuses typed", () => {
		const journal = appendCheckpoint(
			createCursorJournal(),
			advanceCursor(initialCursor("graph-1"), { stepIndex: 1 }),
		);
		expect(
			errorCodeOf(() =>
				appendEntry(journal, {
					seq: 1,
					kind: "branch",
					atSeq: 1,
					deltaId: "d",
					fromBranchId: "main",
					branchId: "branch-x",
				}),
			),
		).toBe("CURSOR_SEQ_CONFLICT");
		expect(journal).toHaveLength(1);
	});

	test("rewind opens a branch at the right seq, the old branch stays readable, and the cursor resumes", () => {
		let journal = createCursorJournal();
		for (const stepIndex of [1, 2, 3]) {
			journal = appendCheckpoint(
				journal,
				advanceCursor(initialCursor("graph-1", "node-1"), { stepIndex }),
			);
		}
		const before = journal;
		const opened: BranchOpened = openBranch(journal, 2, "delta-2");
		expect(opened.branchId).not.toBe(MAIN_BRANCH_ID);
		expect(opened.cursor).toMatchObject({
			branchId: opened.branchId,
			journalSeq: 2,
			stepIndex: 2,
			nodeId: "node-1",
		});
		expect(opened.journal).toHaveLength(4);
		expect(opened.journal[3]).toMatchObject({
			kind: "branch",
			seq: 4,
			atSeq: 2,
			deltaId: "delta-2",
			fromBranchId: MAIN_BRANCH_ID,
			branchId: opened.branchId,
		});
		// Old branch preserved byte-for-byte: the first three entries are the same.
		expect(opened.journal.slice(0, 3)).toEqual(before.map((entry) => entry));
		// Resume: the next checkpoint lands on the new branch and advances.
		const resumed = appendCheckpoint(opened.journal, opened.cursor);
		expect(resumed).toHaveLength(5);
		expect(resumed[4]).toMatchObject({
			kind: "checkpoint",
			seq: 5,
			cursor: { branchId: opened.branchId, journalSeq: 5 },
		});
		expect(errorCodeOf(() => openBranch(journal, 99, "delta-9"))).toBe("CURSOR_BRANCH_UNKNOWN");
		expect(errorCodeOf(() => openBranch(journal, 2, "  "))).toBe("CURSOR_DELTA_INVALID");
	});

	test("resumeCheck reads the cursor contiguously and reports gaps as repair candidates", () => {
		let journal = createCursorJournal();
		for (const stepIndex of [1, 2, 3]) {
			journal = appendCheckpoint(journal, advanceCursor(initialCursor("graph-1"), { stepIndex }));
		}
		const tip: CursorEntry | undefined = journal[2];
		if (tip?.kind !== "checkpoint") throw new Error("expected a checkpoint tip");
		const ok: ResumeReport = resumeCheck(journal, tip.cursor);
		expect(ok).toMatchObject({
			ok: true,
			checked: 3,
			gaps: [],
			duplicates: [],
			cursorSeq: 3,
			repairCandidate: false,
		});
		expect(ok).not.toHaveProperty("reason");

		// A missing sequence surfaces as a repair candidate, never silently.
		const gapped = journal.filter((entry) => entry.seq !== 2);
		const report = resumeCheck(createCursorJournal(gapped), tip.cursor);
		expect(report.ok).toBe(false);
		expect(report.gaps).toEqual([2]);
		expect(report.repairCandidate).toBe(true);
		expect(report.reason).toContain("missing sequence 2");

		// A cursor past the journal tip is a repair candidate too.
		const past = resumeCheck(journal, { ...tip.cursor, journalSeq: 9 });
		expect(past).toMatchObject({ ok: false, repairCandidate: true, cursorSeq: 9 });

		// The origin of an empty journal resumes.
		expect(resumeCheck(createCursorJournal(), initialCursor("graph-1"))).toMatchObject({
			ok: true,
			checked: 0,
		});
	});

	test("isCursor and isCursorEntry guard the persisted shapes", () => {
		expect(isCursor(initialCursor("graph-1"))).toBe(true);
		expect(isCursor({ ...initialCursor("g"), journalSeq: -1 })).toBe(false);
		expect(isCursor("cursor")).toBe(false);
		const journal = appendCheckpoint(
			createCursorJournal(),
			advanceCursor(initialCursor("g"), { stepIndex: 1 }),
		);
		expect(journal.every((entry) => isCursorEntry(entry))).toBe(true);
		expect(isCursorEntry({ kind: "checkpoint", seq: 0, cursor: initialCursor("g") })).toBe(false);
		expect(
			isCursorEntry({
				kind: "branch",
				seq: 1,
				atSeq: 1,
				deltaId: "",
				fromBranchId: "main",
				branchId: "b",
			}),
		).toBe(false);
	});
});

describe("cursor (loop wiring)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	test("every accepted transition records exactly one checkpoint; refused ones record none", () => {
		through("cursor-loop", "Discuss");
		through("cursor-loop", "Plan");
		const refused = attemptPhase(
			"cursor-loop",
			{ phase: "Execute", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
			CONNECTED,
		);
		expect(refused.accepted).toBe(false);
		expect(refused.state.cursorJournal).toHaveLength(2);
		through("cursor-loop", "Execute");
		const verified = through("cursor-loop", "Verify");
		expect(verified.cursorJournal).toHaveLength(4);
		expect(verified.cursorJournal?.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
		expect(verified.cursor).toMatchObject({
			journalSeq: 4,
			branchId: MAIN_BRANCH_ID,
			stepIndex: 4,
		});
		expect(verified.cursorJournal?.every((entry) => entry.kind === "checkpoint")).toBe(true);
	});

	test("a rework delta shows the branch point and both branches; resume reads contiguously", () => {
		const workbook = makeTwoStepWorkbook();
		const steps = new InMemoryStepStateStore();
		completeStep(workbook, steps, "step-1");
		failStep(workbook, steps, "step-2");
		through("rework-loop", "Discuss");
		through("rework-loop", "Plan");
		through("rework-loop", "Execute");
		through("rework-loop", "Verify");
		const looped = attemptPhase(
			"rework-loop",
			{ phase: "Execute", ...READY, verificationCommand: "bun test" },
			CONNECTED,
			undefined,
			{ workbookGuard: { workbook, stepStateStore: steps } },
		);
		expect(looped.accepted).toBe(true);
		const state = looped.state;
		// 4 transition checkpoints + branch + 1 step-store write + 1 transition checkpoint.
		expect(state.cursorJournal).toHaveLength(7);
		expect(state.cursorJournal?.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
		// The branch point is the Verify tip (seq 4); the branch entry cites it.
		expect(state.cursorJournal?.[4]).toMatchObject({
			kind: "branch",
			seq: 5,
			atSeq: 4,
			deltaId: "delta-2",
			fromBranchId: MAIN_BRANCH_ID,
		});
		// The old branch is readable: entries 1-4 are main-branch checkpoints.
		for (const entry of state.cursorJournal?.slice(0, 4) ?? []) {
			if (entry.kind !== "checkpoint") throw new Error("expected checkpoint");
			expect(entry.cursor.branchId).toBe(MAIN_BRANCH_ID);
		}
		// The resumed cursor sits on the new branch; the step write and the
		// loop-back transition checkpoint both landed on it.
		const branchId = state.cursor?.branchId;
		expect(branchId).not.toBe(MAIN_BRANCH_ID);
		expect(state.cursorJournal?.[5]).toMatchObject({
			kind: "checkpoint",
			step: "step-2",
			cursor: { branchId },
		});
		expect(state.cursorJournal?.[6]).toMatchObject({
			kind: "checkpoint",
			cursor: { branchId, journalSeq: 7 },
		});
		expect(state.cursor).toMatchObject({ branchId, journalSeq: 7 });
		// Resume reads the cursor contiguously.
		if (state.cursor === undefined || state.cursorJournal === undefined)
			throw new Error("expected a cursor journal");
		expect(resumeCheck(state.cursorJournal, state.cursor)).toMatchObject({
			ok: true,
			repairCandidate: false,
		});
	});

	test("the cursor journal survives a store round trip", () => {
		const root = mkdtempSync(join(tmpdir(), "cursor-roundtrip-"));
		try {
			const store = fileStore(join(root, "state"));
			attemptPhase("stored-loop", { phase: "Discuss", ...READY }, CONNECTED, store, { at: AT });
			attemptPhase("stored-loop", { phase: "Plan", ...READY }, CONNECTED, store, { at: AT });
			const loaded = store.load("stored-loop");
			expect(loaded.status).toBe("found");
			if (loaded.status !== "found") return;
			expect(loaded.record.cursor).toMatchObject({ journalSeq: 2, branchId: MAIN_BRANCH_ID });
			expect(loaded.record.cursorJournal?.map((entry) => entry.seq)).toEqual([1, 2]);
			// The loaded journal resumes the loop on the same branch, contiguously.
			const out = attemptPhase(
				"stored-loop",
				{ phase: "Execute", ...READY, verificationCommand: "bun test" },
				CONNECTED,
				store,
				{ at: AT },
			);
			expect(out.accepted).toBe(true);
			if (out.state.cursor === undefined || out.state.cursorJournal === undefined)
				throw new Error("expected a cursor journal");
			expect(resumeCheck(out.state.cursorJournal, out.state.cursor)).toMatchObject({ ok: true });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
