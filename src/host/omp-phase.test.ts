// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { UPLIFT } from "../test.helpers.ts";
import { processIdentity } from "../swarm/lane.ts";
import { TEST_STATE_DIR_PREFIX } from "../test.state-dir.ts";
import { InvalidTransitionError } from "../workflow/fsm-strict.ts";
import {
	attemptPhase,
	confirmShip,
	open,
	recordAudit,
	resetPhaseLoopStateForTests,
} from "../workflow/phase-loop.ts";
import { fileStore } from "../workflow/phase-loop-store.ts";
import type { OmpPlan, OmpPlanRequest } from "./omp.ts";
import {
	killSessionPhases,
	openHtilEntries,
	pauseSessionPhases,
	recordGsdPhase,
	restoreSessionPhases,
	wireAmbiguousGraphContext,
} from "./omp-phase.ts";
import { flush, setup } from "./omp-test.helpers.ts";
import type { PlanView } from "./view.ts";

const roots: string[] = [];
const newRoot = (): string => {
	const root = mkdtempSync(join(tmpdir(), TEST_STATE_DIR_PREFIX));
	roots.push(root);
	return root;
};
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SESSION = "s1";
const DISCUSS = "/gsd-discuss-phase";
const PLAN = "/gsd-plan-phase";
const EXECUTE = "/gsd-execute-phase";
const PLAIN = "Refactor the parser so nested tables are handled correctly.";
const KILL_AT = "2026-11-17T10:00:00.000Z";
const KILL_FIXTURE = fileURLToPath(new URL("./kill-checkpoint.fixture.ts", import.meta.url));

/** The phase record file of the session: its key is the session id, hex-encoded. */
const recordPath = (root: string, sessionId = SESSION): string =>
	join(root, "phase-loop", `${Buffer.from(sessionId, "utf8").toString("hex")}.json`);

interface StoredRecord {
	phaseOrder: string[];
	runtimeSessionId?: string;
	executeStarts: number;
	humanItems: {
		id: string;
		owner: string;
		state: string;
		severity?: string;
		createdAt?: string;
		dueAt?: string;
	}[];
	checkpoint?: { reason: string; at: string };
	transitions?: {
		at: string;
		from: string;
		event: string;
		to: string;
		accepted: boolean;
		refusals: string[];
		seq?: number;
		source?: string;
		traceId?: string;
		refusalCodes?: string[];
	}[];
	transitionSeq?: number;
	transitionStats?: { attempts: number; accepted: number; refused: number };
}
const readRecord = (root: string): StoredRecord =>
	JSON.parse(readFileSync(recordPath(root), "utf8")) as StoredRecord;

/** Opens one phase loop for the session in the state dir, as an accepted Discuss attempt does. */
const openLoop = (root: string): void => {
	attemptPhase(
		SESSION,
		{ phase: "Discuss", completeUpliftCount: 1, unansweredBlockingClarifications: 0 },
		() => true,
		fileStore(join(root, "phase-loop")),
	);
};

/** The model-facing text of a before_agent_start result; undefined when the handler returned nothing. */
const textOf = (result: unknown): string | undefined => {
	if (typeof result !== "object" || result === null || !("message" in result)) return undefined;
	const { message } = result;
	if (typeof message === "string") return message;
	if (typeof message !== "object" || message === null || !("content" in message)) return undefined;
	return typeof message.content === "string" ? message.content : undefined;
};

/** The content of a sent message; empty when it has none. */
const contentOf = (message: unknown): string =>
	typeof message === "object" &&
	message !== null &&
	"content" in message &&
	typeof message.content === "string"
		? message.content
		: "";

/** Sent messages that start no turn (`triggerTurn: false`) and contain `text`. */
const advisories = (sent: { message: unknown; options: unknown }[], text: string) =>
	sent.filter(
		(entry) =>
			(entry.options as { triggerTurn?: boolean } | undefined)?.triggerTurn === false &&
			contentOf(entry.message).includes(text),
	);

/** A model-made plan view: a complete LLM uplift carrying the given clarifications. */
const llmView = (clarifications: PlanView["clarifications"] = []): PlanView => ({
	root: "/repo",
	source: "llm",
	elapsedMs: 1,
	nodes: [],
	waves: [],
	clarifications,
});

/** Every prompt gets the uplift and the model's view, so the Execute gate depends only on the clarifications given. */
const planner =
	(clarifications: PlanView["clarifications"] = []) =>
	async (request: OmpPlanRequest): Promise<OmpPlan> => ({
		context: UPLIFT(request.prompt),
		view: llmView(clarifications),
	});

/** Runs Discuss then Plan, so the next Execute attempt is the loop's next phase. */
const discussAndPlan = async (run: (prompt: string) => unknown): Promise<void> => {
	await run(DISCUSS);
	await flush();
	await run(PLAN);
	await flush();
};

describe("omp phase record", () => {
	test("a GSD execute prompt with a complete uplift records Execute as the last phase", async () => {
		const root = newRoot();
		const { run, sent } = setup(planner(), 1_000, { stateDir: root });
		await discussAndPlan(run);
		expect(textOf(await run(EXECUTE))).toBe(UPLIFT(EXECUTE));
		await flush();
		const record = readRecord(root);
		expect(record.phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
		expect(record.executeStarts).toBe(1);
		expect(record.transitions?.map((item) => item.event)).toEqual([
			"attempt(Discuss)",
			"attempt(Plan)",
			"attempt(Execute)",
		]);
		expect(record.transitions?.[0]).toMatchObject({
			from: "ready",
			to: "discussing",
			accepted: true,
			source: "omp",
			traceId: `${SESSION}:attempt(Discuss)`,
		});
		expect(typeof record.transitions?.[0]?.seq).toBe("number");
		expect(typeof record.transitions?.[0]?.at).toBe("string");
		expect(advisories(sent, "Execute gates are unmet")).toHaveLength(0);
	});

	test("an unanswered blocking clarification leaves Execute unstarted and the plan delivered unchanged", async () => {
		const root = newRoot();
		const blocking = [{ id: "c1", question: "Which table?", blocking: true }];
		const { run, sent } = setup(planner(blocking), 1_000, { stateDir: root });
		await discussAndPlan(run);
		expect(textOf(await run(EXECUTE))).toBe(UPLIFT(EXECUTE));
		await flush();
		expect(readRecord(root).phaseOrder).toEqual(["Discuss", "Plan"]);
		expect(readRecord(root).executeStarts).toBe(0);
		expect(advisories(sent, "Execute gates are unmet")).toHaveLength(1);
		// A refused attempt persists as a refused transition (recordRefusals), domain state unchanged.
		const refused = readRecord(root).transitions?.at(-1);
		expect(refused).toMatchObject({
			event: "attempt(Execute)",
			accepted: false,
			source: "omp",
			traceId: `${SESSION}:attempt(Execute)`,
			refusals: ["Execute gates are unmet"],
		});
	});

	test("an accepted host attempt records the session as the connected runtime", async () => {
		const root = newRoot();
		const { run } = setup(planner(), 1_000, { stateDir: root });
		await discussAndPlan(run);
		expect(readRecord(root).runtimeSessionId).toBe(SESSION);
	});

	test("restore reports lifecycle status, transition metrics and next events", () => {
		const root = newRoot();
		openLoop(root);
		const report = restoreSessionPhases({ stateDir: root, sessionId: SESSION });
		expect(report.status?.lifecycle).toBe("discussing");
		expect(report.status?.completedStages).toEqual(["Discuss"]);
		expect(report.status?.nextEvents).toEqual(["attempt(Plan)"]);
		expect(report.status?.transitionMetrics).toEqual({ attempts: 0, accepted: 0, refused: 0 });
		expect(report.status?.recentTransitions).toEqual([]);
		expect(report.status?.signals).toEqual({});
	});

	test("a plain prompt writes nothing under phase-loop", async () => {
		const root = newRoot();
		const { run } = setup(planner(), 1_000, { stateDir: root });
		expect(textOf(await run(PLAIN))).toBe(UPLIFT(PLAIN));
		await flush();
		expect(existsSync(join(root, "phase-loop"))).toBe(false);
	});

	test("two before_agent_start calls for one submission start Execute once", async () => {
		const root = newRoot();
		const { run } = setup(planner(), 1_000, { stateDir: root });
		await discussAndPlan(run);
		await Promise.all([run(EXECUTE), run(EXECUTE)]);
		await flush();
		expect(readRecord(root).phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
		expect(readRecord(root).executeStarts).toBe(1);
	});

	test("a corrupt record yields a notice naming its quarantine copy, and the plan is still delivered", async () => {
		const root = newRoot();
		const corrupt = "{not a phase record";
		mkdirSync(join(root, "phase-loop"), { recursive: true });
		writeFileSync(recordPath(root), corrupt);
		const notices: string[] = [];
		const { run } = setup(
			planner(),
			1_000,
			{ stateDir: root },
			{
				ui: { notify: (text: string) => void notices.push(text) },
			},
		);
		expect(textOf(await run(DISCUSS))).toBe(UPLIFT(DISCUSS));
		await flush();
		const copies = readdirSync(join(root, "phase-loop")).filter((name) =>
			name.startsWith(`${basename(recordPath(root))}.corrupt-`),
		);
		expect(copies).toHaveLength(1);
		const copy = join(root, "phase-loop", copies[0] ?? "");
		expect(readFileSync(copy, "utf8")).toBe(corrupt);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(copy);
	});

	test("a store failure delivers the plan with exactly one notice and the handler does not throw", async () => {
		const root = newRoot();
		// The phase-loop path is a file, so the store can neither read nor write its record.
		writeFileSync(join(root, "phase-loop"), "not a directory");
		const notices: string[] = [];
		const { run } = setup(
			planner(),
			1_000,
			{ stateDir: root },
			{
				ui: { notify: (text: string) => void notices.push(text) },
			},
		);
		expect(textOf(await run(DISCUSS))).toBe(UPLIFT(DISCUSS));
		await flush();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("phase record");
	});

	test("a live directory-lock holder does not block Execute: the attempt is still recorded", async () => {
		const root = newRoot();
		const notices: string[] = [];
		const { run, sent } = setup(
			planner(),
			1_000,
			{ stateDir: root },
			{
				ui: { notify: (text: string) => void notices.push(text) },
			},
		);
		await discussAndPlan(run);
		// A LIVE holder on the phase-loop directory lock: the old directory-wide lock would wait
		// 2 s, then yield LOCK_NOTICE with nothing recorded. The store writes per record instead.
		const sleeper = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
		try {
			const startTime = processIdentity(sleeper.pid);
			expect(startTime).toBeDefined();
			writeFileSync(
				join(root, "phase-loop.lock"),
				JSON.stringify({ pid: sleeper.pid, startTime, token: "live-holder" }),
			);
			expect(textOf(await run(EXECUTE))).toBe(UPLIFT(EXECUTE));
			await flush();
			const record = readRecord(root);
			expect(record.phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
			expect(record.executeStarts).toBe(1);
			const lockText = "could not take the phase record lock";
			expect(notices.join("\n")).not.toContain(lockText);
			expect(sent.map((entry) => contentOf(entry.message)).join("\n")).not.toContain(lockText);
		} finally {
			sleeper.kill();
			await sleeper.exited;
		}
	});

	test("a superseded flight records nothing and only the current flight does", async () => {
		const root = newRoot();
		const release = Promise.withResolvers<void>();
		const planFor = async (request: OmpPlanRequest): Promise<OmpPlan> => {
			if (request.prompt === DISCUSS) await release.promise;
			return { context: UPLIFT(request.prompt), view: llmView() };
		};
		const { run } = setup(planFor, 1_000, { stateDir: root });
		const superseded = run(DISCUSS);
		// A newer prompt replaces the pending Discuss flight before it settles.
		expect(textOf(await run(PLAIN))).toBe(UPLIFT(PLAIN));
		release.resolve();
		await superseded;
		await flush();
		expect(existsSync(join(root, "phase-loop"))).toBe(false);
		expect(textOf(await run(DISCUSS))).toBe(UPLIFT(DISCUSS));
		await flush();
		expect(readRecord(root).phaseOrder).toEqual(["Discuss"]);
	});

	test("a session shutdown after an accepted Execute records a pause, and a new session on the state dir reports the restore", async () => {
		const root = newRoot();
		const first = setup(planner(), 1_000, { stateDir: root });
		await discussAndPlan(first.run);
		await first.run(EXECUTE);
		await flush();
		first.emit("session_shutdown");
		expect(readRecord(root).checkpoint?.reason).toBe("pause");

		const second = setup(planner(), 1_000, { stateDir: root });
		second.emit("session_start");
		const restored = second.sent
			.map((entry) => contentOf(entry.message))
			.find((text) => text.includes("restored"));
		expect(restored).toContain("Discuss, Plan, Execute");
	});

	test("after a restore, the host resumes at the next phase instead of re-recording the restored one", async () => {
		const root = newRoot();
		const first = setup(planner(), 1_000, { stateDir: root });
		await discussAndPlan(first.run);
		await first.run(EXECUTE);
		await flush();
		first.emit("session_shutdown");
		expect(readRecord(root).checkpoint?.reason).toBe("pause");

		const second = setup(planner(), 1_000, { stateDir: root });
		second.emit("session_start");
		// The restored loop's next phase is Verify: a repeated Execute is refused (its refusal is
		// recorded, the phase order is unchanged), and the Verify prompt records Verify on the same record.
		await second.run(EXECUTE);
		await flush();
		expect(readRecord(root).phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
		await second.run("/gsd-verify-work");
		await flush();
		const record = readRecord(root);
		expect(record.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
		expect(record.checkpoint).toBeUndefined();
	});

	test("a bare VERIFICATION.md opens one HTIL entry, for the human_needed phase and not the passed one", async () => {
		const root = newRoot();
		const project = newRoot();
		const phases = join(project, ".planning", "phases");
		const needsHuman = "110-persist-and-checkpoint-the-phase-loop";
		const passed = "113-verify-the-phase-loop-gate";
		mkdirSync(join(phases, needsHuman), { recursive: true });
		mkdirSync(join(phases, passed), { recursive: true });
		writeFileSync(
			join(phases, needsHuman, "VERIFICATION.md"),
			"---\nstatus: human_needed\n---\nCheck the live rollout.\n",
		);
		writeFileSync(
			join(phases, passed, "VERIFICATION.md"),
			"---\nstatus: passed\n---\nAll checks pass.\n",
		);
		const { run } = setup(planner(), 1_000, { stateDir: root }, { cwd: project });
		await run(DISCUSS);
		await flush();
		expect(readRecord(root).humanItems).toMatchObject([
			{ id: `verification:${needsHuman}`, owner: "human", state: "open", severity: "high" },
		]);
		const entry = readRecord(root).humanItems[0];
		expect(entry?.createdAt).toBeDefined();
		expect(entry?.dueAt).toBeDefined();
		expect(Date.parse(entry?.dueAt ?? "") - Date.parse(entry?.createdAt ?? "")).toBe(
			24 * 60 * 60 * 1_000,
		);
	});

	test("status rendering appends overdue HTIL entries, and nothing extra when none is overdue", async () => {
		const overdueRoot = newRoot();
		openLoop(overdueRoot);
		expect(
			open(
				SESSION,
				{ id: "verification:overdue-phase", owner: "human" },
				fileStore(join(overdueRoot, "phase-loop")),
				{ severity: "high" },
				{ at: "2026-01-01T00:00:00.000Z" },
			).accepted,
		).toBe(true);
		const overdueSetup = setup(planner(), 1_000, { stateDir: overdueRoot });
		overdueSetup.emit("session_start");
		await flush();
		const overdueText = overdueSetup.sent.map((entry) => contentOf(entry.message)).join("\n");
		expect(overdueText).toContain("Overdue HTIL entries:");
		expect(overdueText).toContain("verification:overdue-phase");

		const calmRoot = newRoot();
		openLoop(calmRoot);
		const calmSetup = setup(planner(), 1_000, { stateDir: calmRoot });
		calmSetup.emit("session_start");
		await flush();
		expect(calmSetup.sent.map((entry) => contentOf(entry.message)).join("\n")).not.toContain(
			"Overdue",
		);
	});

	test("gaps_found is not a human item and opens no entry", async () => {
		const root = newRoot();
		const project = newRoot();
		const phases = join(project, ".planning", "phases");
		const gaps = "111-audit-gate-and-owner-override-record";
		mkdirSync(join(phases, gaps), { recursive: true });
		mkdirSync(join(phases, "112-single-guarded-writer-for-state-and-roadmap"), { recursive: true });
		writeFileSync(
			join(phases, gaps, "VERIFICATION.md"),
			"---\nstatus: gaps_found\n---\nOne gap remains.\n",
		);
		const { run } = setup(planner(), 1_000, { stateDir: root }, { cwd: project });
		await run(DISCUSS);
		await flush();
		expect(readRecord(root).humanItems).toEqual([]);
	});

	test("a kill checkpoint writes a kill reason at the given time over an open phase loop", () => {
		const root = newRoot();
		openLoop(root);
		expect(killSessionPhases({ stateDir: root, sessionId: SESSION, at: KILL_AT })).toEqual({
			kind: "none",
		});
		expect(readRecord(root)).toMatchObject({
			phaseOrder: ["Discuss"],
			checkpoint: { reason: "kill", at: KILL_AT },
		});
	});

	test("a kill with no phase record writes nothing", () => {
		const root = newRoot();
		expect(killSessionPhases({ stateDir: root, sessionId: SESSION, at: KILL_AT })).toEqual({
			kind: "none",
		});
		expect(existsSync(join(root, "phase-loop"))).toBe(false);
	});

	test("SIGTERM to a host process checkpoints its open loop as killed, and the process exits by that signal", async () => {
		const root = newRoot();
		openLoop(root);
		const proc = Bun.spawn([process.execPath, KILL_FIXTURE], {
			env: {
				...process.env,
				ULTRATHINK_KILL_STATE_DIR: root,
				ULTRATHINK_KILL_SESSION: SESSION,
				ULTRATHINK_KILL_NOW: String(Date.parse(KILL_AT)),
			},
			stdout: "ignore",
			stderr: "pipe",
		});
		const [stderr] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
		expect(proc.signalCode).toBe("SIGTERM");
		expect(stderr).not.toContain("could not");
		expect(readRecord(root).checkpoint).toEqual({ reason: "kill", at: KILL_AT });
	});
});

describe("omp phase strict opt-in (E6)", () => {
	/** Drives the session's stored loop to a Ship-closed (terminal) state. */
	const completeLoop = (root: string): void => {
		const store = fileStore(join(root, "phase-loop"));
		const gate = { completeUpliftCount: 1, unansweredBlockingClarifications: 0 };
		const audit = {
			id: "audit-1",
			kind: "audit" as const,
			result: "pass" as const,
			recordedAt: KILL_AT,
			evidenceRef: "ev-1",
		};
		attemptPhase(SESSION, { phase: "Discuss", ...gate }, () => true, store);
		attemptPhase(SESSION, { phase: "Plan", ...gate }, () => true, store);
		attemptPhase(
			SESSION,
			{ phase: "Execute", ...gate, verificationCommand: "bun test" },
			() => true,
			store,
		);
		attemptPhase(SESSION, { phase: "Verify", ...gate, testRunId: "run-1" }, () => true, store);
		recordAudit(SESSION, audit, store);
		expect(
			confirmShip(SESSION, { afterVerify: true, audit, auditId: audit.id }, () => true, store)
				.accepted,
		).toBe(true);
	};

	test("default record mode returns a refusal report on a terminal loop; strict throws InvalidTransitionError", () => {
		const root = newRoot();
		completeLoop(root);
		const plan = { context: "plan", view: llmView() };
		const report = recordGsdPhase({
			stateDir: root,
			cwd: root,
			sessionId: SESSION,
			prompt: DISCUSS,
			plan,
			now: KILL_AT,
		});
		expect(report?.kind).toBe("message");
		expect(report?.kind === "message" ? report.text : "").toContain("Discuss was not recorded");
		expect(readRecord(root).phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
		expect(() =>
			recordGsdPhase({
				stateDir: root,
				cwd: root,
				sessionId: SESSION,
				prompt: DISCUSS,
				plan,
				now: KILL_AT,
				strict: true,
			}),
		).toThrow(InvalidTransitionError);
		expect(readRecord(root).phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
	});

	test("openHtilEntries defaults to record mode on a terminal loop; strict throws", () => {
		const root = newRoot();
		const project = newRoot();
		completeLoop(root);
		const phases = join(project, ".planning", "phases");
		mkdirSync(join(phases, "01-core"), { recursive: true });
		writeFileSync(
			join(phases, "01-core", "VERIFICATION.md"),
			"---\nstatus: human_needed\n---\nCheck.\n",
		);
		const store = fileStore(join(root, "phase-loop"));
		openHtilEntries(project, SESSION, store, {}, { at: KILL_AT, recordRefusals: true });
		expect(readRecord(root).humanItems).toEqual([]);
		expect(() =>
			openHtilEntries(project, SESSION, store, {}, { at: KILL_AT, recordRefusals: true }, true),
		).toThrow(InvalidTransitionError);
		expect(readRecord(root).humanItems).toEqual([]);
	});

	test("repeated GSD prompts record no refused HTIL opens; a caller that asks for them gets them", () => {
		const root = newRoot();
		const project = newRoot();
		openLoop(root);
		const phases = join(project, ".planning", "phases");
		mkdirSync(join(phases, "01-core"), { recursive: true });
		writeFileSync(
			join(phases, "01-core", "VERIFICATION.md"),
			"---\nstatus: human_needed\n---\nCheck.\n",
		);
		const prompt = () =>
			recordGsdPhase({
				stateDir: root,
				cwd: project,
				sessionId: SESSION,
				prompt: DISCUSS,
				plan: { context: "plan", view: llmView() },
				now: KILL_AT,
			});
		const refusedOpens = () =>
			(readRecord(root).transitions ?? []).filter(
				(entry) => entry.traceId === `${SESSION}:open(HTIL)` && !entry.accepted,
			);
		prompt();
		prompt();
		expect(readRecord(root).humanItems).toHaveLength(1);
		expect(refusedOpens()).toEqual([]);
		openHtilEntries(
			project,
			SESSION,
			fileStore(join(root, "phase-loop")),
			{},
			{ at: KILL_AT, traceId: `${SESSION}:open(HTIL)`, recordRefusals: true },
		);
		expect(refusedOpens()).toHaveLength(1);
	});

	test("shutdown after a shipped loop reports nothing and writes nothing", () => {
		const root = newRoot();
		completeLoop(root);
		const before = readFileSync(recordPath(root), "utf8");
		const session = { stateDir: root, sessionId: SESSION, at: KILL_AT };
		expect(pauseSessionPhases(session)).toEqual({ kind: "none" });
		expect(killSessionPhases(session)).toEqual({ kind: "none" });
		expect(readFileSync(recordPath(root), "utf8")).toBe(before);
	});
});

describe("restoreSessionPhases signals", () => {
	test("a restore without signals reports only the phase list", () => {
		const root = newRoot();
		openLoop(root);
		const report = restoreSessionPhases({ stateDir: root, sessionId: SESSION });
		expect(report.kind).toBe("message");
		if (report.kind !== "message") throw new Error("expected a restore message");
		expect(report.text).toBe("Ultrathink restored this session's phase loop: Discuss.");
	});

	test("a restore appends the overdue count and quorum-short ids only when present, without writing", () => {
		const root = newRoot();
		openLoop(root);
		const store = fileStore(join(root, "phase-loop"));
		expect(
			open(
				SESSION,
				{ id: "verification:01-core", owner: "human" },
				store,
				{},
				{
					at: "2020-01-01T00:00:00.000Z",
				},
			).accepted,
		).toBe(true);
		const edited = {
			...JSON.parse(readFileSync(recordPath(root), "utf8")),
			overrides: [
				{
					decisionId: "d1",
					owner: "alice",
					decidedAt: "2026-11-01T00:00:00.000Z",
					reason: "ship it",
					quorumRequired: 2,
					approvals: ["alice"],
				},
				{
					decisionId: "d2",
					owner: "alice",
					decidedAt: "2026-11-01T00:00:00.000Z",
					reason: "ship it too",
				},
			],
		};
		writeFileSync(recordPath(root), JSON.stringify(edited));
		const before = readFileSync(recordPath(root), "utf8");
		const report = restoreSessionPhases({ stateDir: root, sessionId: SESSION });
		expect(report.kind).toBe("message");
		if (report.kind !== "message") throw new Error("expected a restore message");
		expect(report.text).toContain("1 HTIL entry is overdue.");
		expect(report.text).toContain("Decisions short of quorum: d1.");
		expect(report.text).not.toContain("d2");
		expect(report.status?.signals.overdue).toHaveLength(1);
		// The enrichment is read-only: the stored record is byte-identical afterwards.
		expect(readFileSync(recordPath(root), "utf8")).toBe(before);
	});

	describe("wireAmbiguousGraphContext lifecycle", () => {
		test("session start sets the ambient graph context and session end clears it", () => {
			resetPhaseLoopStateForTests();
			const root = newRoot();
			const expDir = newRoot();
			const gate = { completeUpliftCount: 1, unansweredBlockingClarifications: 0 };
			try {
				writeFileSync(
					join(expDir, "manifest.json"),
					JSON.stringify({ files: {}, graph: { digest: "d1", id: "g1" } }),
				);
				openLoop(root);
				restoreSessionPhases({
					stateDir: root,
					sessionId: SESSION,
					graphId: "g1",
					outDir: expDir,
					graphDigest: "d1",
				});
				const planned = attemptPhase(
					SESSION,
					{ phase: "Plan", ...gate },
					() => true,
					fileStore(join(root, "phase-loop")),
				);
				expect(planned.accepted).toBe(true);
				expect(planned.state.graphId).toBe("g1");
				pauseSessionPhases({ stateDir: root, sessionId: SESSION, at: KILL_AT });
				const executed = attemptPhase(
					SESSION,
					{ phase: "Execute", ...gate, verificationCommand: "bun test" },
					() => true,
					fileStore(join(root, "phase-loop")),
				);
				expect(executed.accepted).toBe(true);
				const last = executed.state.transitions?.[executed.state.transitions.length - 1];
				expect(last?.graphPtr).toBeUndefined();
			} finally {
				wireAmbiguousGraphContext({ runtimeId: SESSION });
				resetPhaseLoopStateForTests();
			}
		});

		test("no graph identity is a no-op and never throws", () => {
			resetPhaseLoopStateForTests();
			try {
				expect(() => wireAmbiguousGraphContext({ runtimeId: SESSION })).not.toThrow();
				expect(() => wireAmbiguousGraphContext({ runtimeId: "" })).not.toThrow();
				expect(() =>
					wireAmbiguousGraphContext({ runtimeId: SESSION, graphId: "g1" }),
				).not.toThrow();
			} finally {
				resetPhaseLoopStateForTests();
			}
		});
	});
});
