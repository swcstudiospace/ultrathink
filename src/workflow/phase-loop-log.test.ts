// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunLog, readRunLog, RunLogError, runLogPath } from "../continuum/run-log.ts";
import {
	attemptPhase,
	checkpointPhaseLoop,
	cleanupPhaseLoop,
	confirmShip,
	deriveLifecycle,
	escalateHtilEntry,
	FsmError,
	open,
	PhaseLoopCorruptError,
	type PhaseName,
	recordAudit,
	recordOverrideDecision,
	resolve,
	restorePhaseLoop,
} from "./phase-loop.ts";
import type { PhaseLoopLogEvent } from "./phase-loop-log.ts";
import { fileStore, migrateRecordToV3, type PhaseLoopRecord } from "./phase-loop-store.ts";

const ID = "session-1";
const WORKER = join(import.meta.dir, "phase-loop-log.worker.ts");
const BEFORE_LOG = join(import.meta.dir, "fixtures/phase-record-before-log.json");
let dir = "";
let clock = 0;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "phase-loop-log-"));
	clock = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const at = (): string => new Date(Date.UTC(2026, 11, 30) + clock++ * 60_000).toISOString();
const store = () => fileStore(dir);
const recordPath = (id = ID): string => join(dir, `${Buffer.from(id).toString("hex")}.json`);
const entries = (id = ID) => readRunLog<PhaseLoopLogEvent>(dir, id);
const steps = (id = ID) =>
	entries(id).map(({ event }) =>
		event.kind === "step" ? `${event.event} ${event.accepted} ${event.to}` : "adopt",
	);

function attempt(phase: PhaseName, id = ID, recordRefusals = false) {
	return attemptPhase(
		id,
		{
			phase,
			completeUpliftCount: 1,
			unansweredBlockingClarifications: 0,
			verificationCommand: "bun test",
			testRunId: "run-1",
		},
		() => true,
		store(),
		{ at: at(), recordRefusals },
	);
}

function stored(id = ID): PhaseLoopRecord {
	const outcome = store().load(id);
	if (outcome.status !== "found") throw new Error(`the record is ${outcome.status}`);
	return outcome.record;
}

/** The log alone gives the record that the file holds. */
function expectRebuilt(id = ID): void {
	expect(store().rebuild?.(id)).toEqual(stored(id));
}

describe("phase loop log", () => {
	test("a whole loop, rework, pause, close and cleanup, is rebuilt from the log at every step", () => {
		const run = (change: () => unknown): void => {
			change();
			expectRebuilt();
		};
		run(() => attempt("Discuss"));
		run(() => attempt("Execute", ID, true));
		run(() => attempt("Plan"));
		run(() => attempt("Execute"));
		run(() => open(ID, { id: "q", owner: "dev" }, store(), { severity: "high" }, { at: at() }));
		run(() => checkpointPhaseLoop(store(), ID, "pause", at()));
		run(() => escalateHtilEntry(ID, "q", "lead", store(), { at: at() }));
		run(() =>
			resolve(
				ID,
				"q",
				{ state: "done", evidenceId: "e", resolvedBy: "lead", resolvedAt: at() },
				store(),
			),
		);
		run(() => attempt("Verify"));
		run(() => attempt("Execute"));
		run(() => attempt("Verify"));
		const audit = { id: "review", kind: "validation", recordedAt: at(), evidenceRef: "r" } as const;
		run(() => recordAudit(ID, { ...audit, result: "fail" }, store(), { at: at() }));
		run(() => recordAudit(ID, { ...audit, result: "pass" }, store(), { at: at() }));
		run(() =>
			recordOverrideDecision(
				ID,
				{ decisionId: "d", owner: "lead", decidedAt: at(), reason: "r" },
				store(),
			),
		);
		run(() =>
			store().appendAuditLog?.(ID, {
				at: at(),
				from: "verifying",
				to: "verifying",
				event: "recordOverride(d)",
				actor: "dev",
				phaseId: "216",
			}),
		);
		run(() =>
			confirmShip(
				ID,
				{ afterVerify: true, auditId: "review", audit: { ...audit, result: "pass" } },
				() => true,
				store(),
				{ at: at() },
			),
		);
		run(() => cleanupPhaseLoop(store(), ID, "dev", at(), { actor: "dev", reason: "merged" }));
		expect(steps()).toEqual([
			"attempt(Discuss) true discussing",
			"attempt(Execute) false discussing",
			"attempt(Plan) true planning",
			"attempt(Execute) true executing",
			"open(HTIL q) true awaiting-decision",
			"checkpoint true paused",
			"escalate(HTIL q) true awaiting-decision",
			"resolve(HTIL q) true executing",
			"attempt(Verify) true verifying",
			"attempt(Execute) true executing",
			"attempt(Verify) true verifying",
			"recordAudit(review) true blocked",
			"recordAudit(review) true verifying",
			"recordOverride(d) true verifying",
			"audit-log true verifying",
			"confirmShip true completed",
			"cleanup true cleaned-up",
		]);
		expect(deriveLifecycle(stored())).toBe("cleaned-up");
	});

	test("keeps every transition although the record keeps the last 50", () => {
		attempt("Discuss");
		for (let n = 0; n < 70; n++) attempt("Execute", ID, true);
		expect(stored().transitions).toHaveLength(50);
		expect(entries()).toHaveLength(71);
		const seqs = entries().map(({ event }) => {
			const added = event.kind === "step" ? event.change : {};
			const items = (added.grow?.transitions?.add ?? added.set?.transitions) as { seq: number }[];
			return items.map((item) => item.seq);
		});
		expect(seqs.flat()).toEqual(Array.from({ length: 71 }, (_, index) => index + 1));
		expectRebuilt();
	});

	test("a recorded refusal and a second checkpoint of a paused loop fold too", () => {
		attempt("Discuss");
		checkpointPhaseLoop(store(), ID, "pause", at());
		checkpointPhaseLoop(store(), ID, "kill", at());
		expectRebuilt();
		attempt("Execute", ID, true);
		expect(stored().checkpoint).toBeUndefined();
		expect(steps()).toEqual([
			"attempt(Discuss) true discussing",
			"checkpoint true paused",
			"checkpoint true paused",
			"attempt(Execute) false discussing",
		]);
		expectRebuilt();
	});

	test("an attempt that is refused and not recorded writes neither file", () => {
		attempt("Discuss");
		const before = [recordPath(), runLogPath(dir, ID)].map((path) => readFileSync(path));
		expect(attempt("Verify").accepted).toBe(false);
		expect([recordPath(), runLogPath(dir, ID)].map((path) => readFileSync(path))).toEqual(before);
	});

	test("the log is readable only by its owner", () => {
		attempt("Discuss");
		expect(statSync(runLogPath(dir, ID)).mode & 0o777).toBe(0o600);
	});
});

describe("phase loop log and the record file", () => {
	test("a commit cut off after its entry is not lost, and the next one builds on it", () => {
		attempt("Discuss");
		const older = readFileSync(recordPath());
		attempt("Plan");
		const planned = stored();
		writeFileSync(recordPath(), older);
		expect(stored()).toEqual(planned);
		expect(restorePhaseLoop(store(), ID).lifecycle).toBe("planning");
		expect(attempt("Plan").accepted).toBe(false);
		expect(attempt("Execute").accepted).toBe(true);
		expect(stored().phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
		expectRebuilt();
	});

	test("a writer that read the record before that commit loses the race", () => {
		attempt("Discuss");
		const older = readFileSync(recordPath());
		const digest = store().digest?.(ID);
		const stale = stored();
		attempt("Plan");
		writeFileSync(recordPath(), older);
		expect(store().digest?.(ID)).not.toBe(digest);
		expect(store().saveIfUnchanged?.(ID, stale, digest)).toBe(false);
		expect(stored().phaseOrder).toEqual(["Discuss", "Plan"]);
	});

	test("a missing record is read from the log, and so is one whose corrupt copy was removed", () => {
		attempt("Discuss");
		attempt("Plan");
		const planned = stored();
		rmSync(recordPath());
		expect(stored()).toEqual(planned);
		writeFileSync(recordPath(), "{not json");
		const outcome = store().load(ID);
		if (outcome.status !== "quarantined") throw new Error("expected a quarantined record");
		expect(() => attempt("Execute")).toThrow(PhaseLoopCorruptError);
		rmSync(outcome.quarantinedAs);
		expect(stored()).toEqual(planned);
		expect(attempt("Execute").accepted).toBe(true);
		expectRebuilt();
	});

	test("a record that another writer put in place is used, and the next commit adopts it", () => {
		attempt("Discuss");
		const other = { ...stored(), executeStarts: 4 };
		writeFileSync(recordPath(), `${JSON.stringify(other)}\n`);
		expect(stored().executeStarts).toBe(4);
		expect(attempt("Plan").accepted).toBe(true);
		expect(stored().executeStarts).toBe(4);
		expect(steps()).toEqual([
			"attempt(Discuss) true discussing",
			"adopt",
			"attempt(Plan) true planning",
		]);
		expectRebuilt();
	});

	test("a save that names no step starts no log and is adopted by one that exists", () => {
		store().save("plain", { ...emptyRecord("plain") });
		expect(existsSync(runLogPath(dir, "plain"))).toBe(false);
		attempt("Discuss");
		store().save(ID, { ...stored(), executeStarts: 2 });
		expect(steps()).toEqual(["attempt(Discuss) true discussing", "adopt"]);
		expectRebuilt();
	});

	test("a damaged log stops the loop without changing a file", () => {
		attempt("Discuss");
		attempt("Plan");
		const path = runLogPath(dir, ID);
		writeFileSync(path, readFileSync(path, "utf8").replace("attempt(Discuss)", "attempt(Discusx)"));
		const files = readdirSync(dir).sort();
		expect(store().load(ID)).toEqual({ status: "quarantined", quarantinedAs: path });
		expect(() => attempt("Execute")).toThrow(PhaseLoopCorruptError);
		expect(readdirSync(dir).sort()).toEqual(files);
		rmSync(path);
		expect(attempt("Execute").accepted).toBe(true);
		expect(steps()).toEqual(["adopt", "attempt(Execute) true executing"]);
	});

	test("a cut-off last line was never committed and the loop goes on", () => {
		attempt("Discuss");
		appendFileSync(runLogPath(dir, ID), "0123 half a li");
		expect(stored().phaseOrder).toEqual(["Discuss"]);
		expect(attempt("Plan").accepted).toBe(true);
		expectRebuilt();
	});

	test("an entry whose move the chart refuses, or whose record tells another story, does not fold", () => {
		const step = {
			kind: "step",
			event: "attempt(Plan)",
			from: "ready",
			to: "planning",
			accepted: true,
			before: null,
			digest: "0",
		} as const;
		const forge = (id: string, event: PhaseLoopLogEvent): void => {
			const log = openRunLog<PhaseLoopLogEvent>(dir, id);
			log.append("1/forged", event);
			log.close();
		};
		const set = { ...emptyRecord("illegal"), phaseOrder: ["Discuss", "Plan"] };
		forge("illegal", { ...step, moves: [{ type: "ATTEMPT", phase: "Plan" }], change: { set } });
		expect(() => store().rebuild?.("illegal")).toThrow(/ready and refuses ATTEMPT/);
		expect(store().load("illegal").status).toBe("quarantined");
		forge("silent", { ...step, moves: [], change: { set: { ...set, runtimeId: "silent" } } });
		expect(() => store().rebuild?.("silent")).toThrow(RunLogError);
	});

	test("a log that cannot be written fails the transition and leaves the record", () => {
		attempt("Discuss");
		const before = readFileSync(recordPath());
		rmSync(runLogPath(dir, ID));
		mkdirSync(runLogPath(dir, ID));
		expect(() => attempt("Plan")).toThrow(FsmError);
		expect(readFileSync(recordPath())).toEqual(before);
	});
});

function emptyRecord(runtimeId: string): PhaseLoopRecord {
	return {
		runtimeId,
		phaseOrder: [],
		executeStarts: 0,
		shipStarts: 0,
		operatorConfirmations: 0,
		humanItems: [],
	};
}

describe("a loop from before the log", () => {
	const LEGACY = "session-before-log";
	const legacy = JSON.parse(readFileSync(BEFORE_LOG, "utf8")) as PhaseLoopRecord;
	beforeEach(() => copyFileSync(BEFORE_LOG, recordPath(LEGACY)));

	test("loads as it is, paused, and reading it writes nothing", () => {
		expect(stored(LEGACY)).toEqual(legacy);
		expect(restorePhaseLoop(store(), LEGACY).lifecycle).toBe("paused");
		expect(readdirSync(dir)).toEqual([`${Buffer.from(LEGACY).toString("hex")}.json`]);
	});

	test("goes on from there: the first change adopts the record whole, then logs itself", () => {
		const resolution = {
			state: "done",
			evidenceId: "e",
			resolvedBy: "owner",
			resolvedAt: at(),
		} as const;
		expect(resolve(LEGACY, "verification:216", resolution, store(), { at: at() }).accepted).toBe(
			true,
		);
		const [adopted, step] = entries(LEGACY).map((entry) => entry.event);
		expect(adopted).toMatchObject({ kind: "adopt", record: legacy });
		expect(step).toMatchObject({
			kind: "step",
			moves: [{ type: "RESTORE" }, { type: "RESOLVE", id: "verification:216" }],
			to: "blocked",
		});
		const after = stored(LEGACY);
		expect(after.checkpoint).toBeUndefined();
		expect(after.transitionSeq).toBe((legacy.transitionSeq ?? 0) + 1);
		expect(after.transitions?.slice(0, -1)).toEqual(legacy.transitions);
		expectRebuilt(LEGACY);
	});

	test("an older schema is adopted as it was stored", () => {
		const { schemaVersion: _version, preconditionOutcomes: _outcomes, ...v1 } = legacy;
		writeFileSync(recordPath(LEGACY), JSON.stringify(v1));
		expect(stored(LEGACY)).toEqual(migrateRecordToV3(v1));
		expect(attempt("Execute", LEGACY).accepted).toBe(true);
		expect(entries(LEGACY)[0]?.event).toMatchObject({ kind: "adopt", record: v1 });
		expectRebuilt(LEGACY);
	});
});

describe("phase loop log across processes", () => {
	const worker = (...args: string[]) =>
		Bun.spawn(["bun", WORKER, dir, ID, ...args], { stdout: "pipe", stderr: "inherit" });
	const questions = (): string[] => stored().humanItems.map((item) => item.id);

	test("a loop killed at any moment resumes with every acknowledged transition, once", async () => {
		let next = 0;
		for (let kill = 0; kill < 6; kill++) {
			const child = worker(String(next));
			const reader = child.stdout.getReader();
			let printed = "";
			while (!printed.includes("\n")) {
				const { value, done } = await reader.read();
				if (done) throw new Error("the worker stopped by itself");
				printed += new TextDecoder().decode(value);
			}
			await Bun.sleep(5 + kill * 7);
			child.kill("SIGKILL");
			for (let read = await reader.read(); !read.done; read = await reader.read()) {
				printed += new TextDecoder().decode(read.value);
			}
			await child.exited;
			const acknowledged = printed.split("\n").slice(0, -1).map(Number);
			const last = acknowledged.at(-1) ?? -1;
			const found = questions();
			// The one transition in flight may have landed without being reported.
			expect([last + 1, last + 2]).toContain(found.length);
			expect(found).toEqual(found.map((_, index) => `q${index}`));
			expectRebuilt();
			next = found.length;
		}
	}, 30_000);

	test("two processes writing one loop lose nothing", async () => {
		const both = [worker("0", "15"), worker("100", "15")];
		expect(await Promise.all(both.map((child) => child.exited))).toEqual([0, 0]);
		expect(questions()).toHaveLength(30);
		expect(entries()).toHaveLength(30);
		expect(stored().transitionSeq).toBe(30);
		expectRebuilt();
	}, 30_000);
});
