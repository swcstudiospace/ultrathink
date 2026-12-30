// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LockTimeoutError } from "../claude/atomic.ts";
import {
	type LastLockOptions,
	type SessionRecord,
	writeControl,
	writeSession,
} from "../claude/state.ts";
import type { Clarification } from "../hitl/types.ts";
import { FIELD_CAPS } from "../resilience/limits.ts";
import { NODE, UPLIFT } from "../test.helpers.ts";
import type { TrackingRefs } from "../track/types.ts";
import { escapeXml } from "../uplift/xml.ts";
import { processIdentity } from "../swarm/lane.ts";
import { planPrompt } from "./plan.ts";
import {
	checkRecord,
	thinkingOff,
	createJournalCompleter,
	deepenTargets,
	GROKBOT_LABEL,
	hostResolution,
	decisionsJournalFetch,
	journalDir,
	listPending,
	readMeta,
	type PendingRequest,
	runGrokbotPlan,
	stageOf,
	type Validation,
	storeAnswer,
	validateBranchSelection,
	validateClarify,
	validateGraph,
	validateNodeFill,
	validateUplift,
} from "./grokbot.ts";
import {
	buildTrackPayloads,
	graphRegisterPayload,
	recordRefs,
	type TrackPayloads,
} from "./grokbot-track.ts";
import {
	buildCloudPrompt,
	DEFAULT_DESK_RULES,
	unitSubissueCount,
	untrackedSpec,
	validateCloudPrompt,
	wellFormed,
} from "./grokbot-prompts.ts";
import { dirFetcher, grokbotStatusLines, main, promoteGuard, reviewRead } from "./grokbot-cli.ts";
import { normalizeTranscript } from "./grokbot.ts";
import {
	ensureAnchorKey,
	sessionsLexical,
	stemOfPath,
	verifyOriginSeal,
	withOriginSeal,
} from "../claude/origin-seal.ts";
import { mirrorLast, parseAnswersInput, recordAnswers } from "./grokbot-hitl.ts";
import { skillsStatus } from "./grokbot-skills.ts";
import { grokbotDigest } from "./grokbot-teach.ts";
import { conversationFromJsonl } from "../claude/transcript.ts";
import { injectTrackingXml, stripTrackingXml } from "../track/render.ts";
import { parseDigest } from "../teach/digest.ts";
import { mkdirSync } from "node:fs";
import { MAX_STEPS } from "../think/types.ts";
import { chmodSync, writeFileSync } from "node:fs";
import {
	GRAPH_SYSTEM_PROMPT,
	TOT_BRANCH_SYSTEM_PROMPT,
	TOT_SELECTOR_SYSTEM_PROMPT,
} from "../think/prompts.ts";
import { UPLIFT_SYSTEM_PROMPT } from "../uplift/prompt.ts";

const PROMPT =
	"Build a small TypeScript CLI that converts CSV files to JSON with streaming support, tests and a README.";
const dirs: string[] = [];
const tmp = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "ut-grokbot-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The wait for a busy last.json lock on a virtual clock that each sleep advances: the 3 s deadline passes at once, with
 * the same attempts a real wait makes, instead of holding the test for 3 s of wall time per write.
 */
function virtualLastLock(): LastLockOptions {
	let clock = 0;
	return {
		now: () => clock,
		sleep: (ms) => {
			clock += ms;
		},
	};
}

const testEnv = (root: string): Record<string, string | undefined> => ({
	HOME: root,
	XDG_CONFIG_HOME: join(root, "xdg"),
	ULTRATHINK_DECISIONS: "0",
	PATH: process.env.PATH,
});

const GRAPH = JSON.stringify({
	goal: "Ship a streaming CSV to JSON CLI",
	nodes: [
		{
			id: "n1",
			title: "Understand the request",
			kind: "understand",
			question: "What exactly must the CLI do?",
			depends_on: [],
		},
		{
			id: "n2",
			title: "Parser design",
			kind: "decompose",
			question: "How is CSV parsed as a stream?",
			depends_on: ["n1"],
		},
		{
			id: "n3",
			title: "CLI surface",
			kind: "generate",
			question: "What flags and outputs does the CLI expose?",
			depends_on: ["n1"],
		},
		{
			id: "n4",
			title: "Gaps and risks",
			kind: "critique",
			question: "What is missing or ambiguous?",
			depends_on: ["n2", "n3"],
		},
		{
			id: "n5",
			title: "Tradeoffs",
			kind: "aggregate",
			question: "Which approach survives the gaps and risks?",
			depends_on: ["n4"],
		},
		{
			id: "n6",
			title: "Execution plan",
			kind: "synthesize",
			question: "What is the ordered wave plan?",
			depends_on: ["n5"],
		},
	],
});

const CLARIFY = JSON.stringify({
	questions: [
		{
			id: "q1",
			question: "Should output be a JSON array or JSON lines?",
			header: "Output",
			why: "Changes the writer.",
			options: [
				{ label: "JSON array", description: "Standard" },
				{ label: "JSON lines", description: "Streamable" },
			],
			default: "JSON array",
			blocking: false,
		},
	],
});

/** The scripted host model: answers each plugin request by its system prompt. */
function hostModel(stepsPerNode = 8) {
	return (system: string, user: string): string => {
		if (system === UPLIFT_SYSTEM_PROMPT) return UPLIFT(PROMPT);
		if (system === GRAPH_SYSTEM_PROMPT) return GRAPH;
		if (system === TOT_BRANCH_SYSTEM_PROMPT) {
			const match = user.match(/<current_node id="([^"]+)" kind="([^"]+)"/);
			return NODE(match?.[1] ?? "n?", match?.[2] ?? "generate", stepsPerNode);
		}
		if (system === TOT_SELECTOR_SYSTEM_PROMPT)
			return "<selection><selected>1</selected><reason>fake</reason></selection>";
		if (stageOf(system) === "clarify") return CLARIFY;
		throw new Error(`unexpected request: ${system.slice(0, 40)}`);
	};
}

async function drive(
	stateDir: string,
	cwd: string,
	model: (s: string, u: string) => string,
	sessionId = "s1",
) {
	const passes: Array<Array<Pick<PendingRequest, "stage" | "nodeId">>> = [];
	// ToT journaling needs 13 needs-model passes for the scripted graph (uplift, graph, a branch pass and a selector
	// pass per node/level, clarify); 42 keeps the pre-ToT cap's 3x slack (24 over 8 passes) and stays above the 27
	// distinct requests that bound pass fragmentation under load.
	for (let pass = 0; pass < 42; pass++) {
		const result = await runGrokbotPlan({
			sessionId,
			prompt: PROMPT,
			cwd,
			stateDir,
			env: testEnv(cwd),
			debounceMs: 20,
		});
		if (result.status !== "needs-model") return { result, passes };
		passes.push(result.pending.map(({ stage, nodeId }) => ({ stage, nodeId })));
		const dir = journalDir(stateDir, sessionId);
		for (const request of listPending(dir)) {
			const stored = storeAnswer(dir, request.key, model(request.system, request.user));
			expect(stored.errors).toEqual([]);
		}
	}
	throw new Error("plan did not converge");
}

describe("grok-bot answer keys", () => {
	test("a key that is not a request key is refused before any path is built", () => {
		const root = tmp();
		const dir = join(root, "state", "journal", "s1");
		mkdirSync(join(dir, "pending"), { recursive: true });
		mkdirSync(join(dir, "answers"), { recursive: true });
		// From pending/ and answers/, these keys reach files beside the journal's own folder.
		const traversalKey = "../../../../victim";
		const pendingFile = join(root, "victim.json");
		const answerFile = join(root, "victim.txt");
		writeFileSync(pendingFile, JSON.stringify({ stage: "clarify" }));
		writeFileSync(answerFile, "keep");
		const keys = [
			traversalKey,
			"ABCDEF0123456789ABCDEF0123456789",
			"a".repeat(31),
			"a".repeat(33),
			`${"a".repeat(31)}-`,
		];
		for (const key of keys) {
			const refused = storeAnswer(dir, key, CLARIFY);
			expect(refused.ok).toBe(false);
			expect(refused.errors.join()).toMatch(/32 lowercase hex characters/);
		}
		expect(storeAnswer(dir, traversalKey, CLARIFY, { replace: true }).ok).toBe(false);
		expect(readFileSync(pendingFile, "utf8")).toBe(JSON.stringify({ stage: "clarify" }));
		expect(readFileSync(answerFile, "utf8")).toBe("keep");
		expect(readdirSync(join(dir, "answers"))).toEqual([]);
	});
});

describe("grok-bot journal driver", () => {
	test("suspends per stage, collects sibling nodes together, and resumes to a validated plan", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result, passes } = await drive(stateDir, root, hostModel(8));
		expect(result.status).toBe("planned");
		expect(passes[0]).toEqual([{ stage: "uplift", nodeId: undefined }]);
		expect(passes[1]).toEqual([{ stage: "graph", nodeId: undefined }]);
		expect(passes[2]).toEqual([
			{ stage: "tot", nodeId: "n1" },
			{ stage: "tot", nodeId: "n1" },
			{ stage: "tot", nodeId: "n1" },
			{ stage: "tot", nodeId: "n1" },
			{ stage: "tot", nodeId: "n1" },
			{ stage: "tot", nodeId: "n1" },
		]);
		expect(passes[3]).toEqual([{ stage: "tot-select", nodeId: "n1" }]);
		// The journal engine owns the flight limiter, so a level's whole branch fan-out reaches the journal within
		// one debounce window: sibling nodes' branch requests collect in one pass, as do their selectors.
		expect(passes[4]?.map((p) => p.nodeId).sort()).toEqual([
			"n2",
			"n2",
			"n2",
			"n2",
			"n2",
			"n3",
			"n3",
			"n3",
			"n3",
			"n3",
			"n3",
			"n3",
		]);
		expect(passes[4]?.every((p) => p.stage === "tot")).toBe(true);
		// F-31: production selection is per-node; the wave's two needing nodes
		// each get their own tot-select key carrying their nodeId.
		expect(passes[5]?.map((p) => p.nodeId).sort()).toEqual(["n2", "n3"]);
		expect(passes[5]?.every((p) => p.stage === "tot-select")).toBe(true);
		expect(result.check?.nodes).toBe(6);
		expect(result.check?.totalSteps).toBe(48);
		expect(result.check?.belowBand).toBe(false);
		expect(result.check?.degraded).toEqual([]);
		const record = JSON.parse(
			readFileSync(result.response?.statePath as string, "utf8"),
		) as SessionRecord;
		expect(record.engine).toBe(GROKBOT_LABEL);
		expect(record.result.source).toBe("llm");
		expect(record.kickedOff).toBeFalsy();
		expect(record.tracking).toBeUndefined();
		expect(existsSync(result.response?.specPath as string)).toBe(true);
	}, 30000);

	test("matches a direct planPrompt run with the same answers (parity)", async () => {
		const root = tmp();
		const { result } = await drive(join(root, "a"), root, hostModel(6));
		const model = hostModel(6);
		const direct = await planPrompt(
			{ host: "prime-agent", session_id: "s1", prompt: PROMPT, cwd: root },
			{ ...testEnv(root), ULTRATHINK_SHIP: "0" },
			{
				stateDir: join(root, "b"),
				selectEngine: async () => ({
					label: GROKBOT_LABEL,
					complete: async (s, u) => model(s, u),
					error: () => undefined,
					resolution: hostResolution(),
				}),
				createTracker: () => undefined,
			},
		);
		const a = JSON.parse(
			readFileSync(result.response?.statePath as string, "utf8"),
		) as SessionRecord;
		const b = JSON.parse(readFileSync(direct.statePath as string, "utf8")) as SessionRecord;
		expect(a.graph?.nodes.map((n) => [n.id, n.thinking, n.conclusion])).toEqual(
			b.graph?.nodes.map((n) => [n.id, n.thinking, n.conclusion]) as never,
		);
		expect(a.clarifications).toEqual(b.clarifications);
		expect(a.result.root).toBe(b.result.root);
	}, 30000);

	test("replays answered requests and marks a below-band BUILD plan for deepening", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(5));
		expect(result.status).toBe("planned");
		expect(result.check?.totalSteps).toBe(30);
		expect(result.check?.belowBand).toBe(true);
		expect(deepenTargets(result.check!)).toHaveLength(4);
		const cached = await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir,
			env: testEnv(root),
			debounceMs: 20,
		});
		expect(cached.replayed).toBe(0);
		expect(cached.response?.statePath).toBe(result.response?.statePath);
		const again = await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir,
			env: testEnv(root),
			debounceMs: 20,
			replan: true,
		});
		expect(again.status).toBe("planned");
		expect(again.pending).toEqual([]);
		// Uplift + graph + 6 prompts (5 branches + 1 selection) for each of the 6 nodes replay at minimum.
		expect(again.replayed).toBeGreaterThanOrEqual(38);
	}, 30000);

	test("refuses a different original for the same session", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir,
			env: testEnv(root),
			debounceMs: 5,
		});
		await expect(
			runGrokbotPlan({
				sessionId: "s1",
				prompt: "something else entirely, build a thing",
				cwd: root,
				stateDir,
				env: testEnv(root),
			}),
		).rejects.toThrow(/different original/);
	});

	test("an invalid answer is never stored", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir,
			env: testEnv(root),
			debounceMs: 5,
		});
		const dir = journalDir(stateDir, "s1");
		const [request] = listPending(dir);
		// The pipeline owns ORIGINAL, so a paraphrase there is replaced, not rejected; an uplift missing a required section is.
		const incomplete = UPLIFT(PROMPT).replace(/<ACCEPTANCE_CRITERIA>.*<\/ACCEPTANCE_CRITERIA>/, "");
		const bad = storeAnswer(dir, request!.key, incomplete);
		expect(bad.ok).toBe(false);
		expect(existsSync(join(dir, "answers"))).toBe(false);
		expect(listPending(dir)).toHaveLength(1);
	});

	test("an answer that waits behind a held session lock is recorded once", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir,
			env: testEnv(root),
			debounceMs: 5,
		});
		const dir = journalDir(stateDir, "s1");
		const [request] = listPending(dir);
		const answer = hostModel(5)(request!.system, request!.user);
		// The session record lock is held by a live process; it is released only once the waiting answer starts to wait.
		const lock = join(stateDir, "sessions", "s1.json.lock");
		mkdirSync(join(stateDir, "sessions"), { recursive: true });
		writeFileSync(lock, JSON.stringify({ pid: process.pid, startTime: "", token: "held" }));
		let clock = 0;
		const landed: { result?: Validation } = {};
		const waited = storeAnswer(dir, request!.key, answer, {
			lock: {
				now: () => clock,
				sleep: (ms) => {
					// Another answer lands while this one waits: it takes the free lock and records the answer first.
					if (landed.result === undefined) {
						rmSync(lock, { force: true });
						landed.result = storeAnswer(dir, request!.key, answer);
					}
					clock += ms;
				},
				staleMs: Number.MAX_SAFE_INTEGER,
				liveness: { killAlive: () => true },
			},
		});
		expect(landed.result?.ok).toBe(true);
		expect(waited.ok).toBe(false);
		expect(waited.errors.join()).toMatch(/no pending request/);
		expect(readFileSync(join(dir, "answers", `${request!.key}.txt`), "utf8")).toBe(answer);
		expect(listPending(dir)).toEqual([]);
	});

	test("a plan run keeps the pending requests of a live run and drops the rest", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const dir = journalDir(stateDir, "s1");
		mkdirSync(join(dir, "pending"), { recursive: true });
		const ownerOf = (pid: number, run: string) => ({
			pid,
			startTime: processIdentity(pid) ?? "",
			run,
		});
		const record = (key: string, owner: object): string =>
			JSON.stringify({ key, stage: "other", system: "s", user: "u", createdAt: 1, owner });
		const live = "a".repeat(32);
		const finished = "b".repeat(32);
		const gone = "c".repeat(32);
		// A run still going in another process; a run that already finished in this process; a dead process.
		writeFileSync(
			join(dir, "pending", `${live}.json`),
			record(live, ownerOf(process.ppid, "other")),
		);
		writeFileSync(
			join(dir, "pending", `${finished}.json`),
			record(finished, ownerOf(process.pid, "finished")),
		);
		writeFileSync(
			join(dir, "pending", `${gone}.json`),
			record(gone, { pid: 2147483647, startTime: "", run: "gone" }),
		);
		const result = await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir,
			env: testEnv(root),
			// The planner answers at once with a skip, so the run ends right after its reset of pending requests.
			plan: (async () => ({ skipped: "no planner in this test" })) as unknown as typeof planPrompt,
		});
		expect(result.status).toBe("skipped");
		expect(listPending(dir).map((request) => request.key)).toEqual([live]);
	});

	test("a corrupt pending file is skipped and the valid requests still list", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir,
			env: testEnv(root),
			debounceMs: 5,
		});
		const dir = journalDir(stateDir, "s1");
		const before = listPending(dir);
		expect(before.length).toBeGreaterThan(0);
		writeFileSync(join(dir, "pending", "corrupt.json"), "{not json");
		expect(listPending(dir)).toEqual(before);
	});
});

describe("grok-bot validators", () => {
	test("uplift needs a known root, verbatim ORIGINAL and every required section", () => {
		expect(validateUplift(UPLIFT(PROMPT), PROMPT).ok).toBe(true);
		expect(
			validateUplift(
				UPLIFT(PROMPT).replace(/<OUT_OF_SCOPE>.*<\/OUT_OF_SCOPE>/, ""),
				PROMPT,
			).errors.join(),
		).toMatch(/OUT_OF_SCOPE/);
		expect(validateUplift("plain prose", PROMPT).ok).toBe(false);
	});
	test("graph needs 6-8 nodes, understand first, synthesize last and a critique", () => {
		expect(validateGraph(GRAPH, PROMPT).ok).toBe(true);
		const five = JSON.parse(GRAPH);
		five.nodes.splice(2, 1);
		expect(validateGraph(JSON.stringify(five), PROMPT).ok).toBe(false);
		const four = JSON.parse(GRAPH);
		four.nodes.splice(2, 2);
		expect(validateGraph(JSON.stringify(four), PROMPT).ok).toBe(false);
		const noCritique = JSON.parse(GRAPH);
		noCritique.nodes[3].kind = "compare";
		expect(validateGraph(JSON.stringify(noCritique), PROMPT).errors.join()).toMatch(/critique/);
	});
	test("node fills need 5-8 steps and kind-specific sections", () => {
		expect(validateNodeFill(NODE("n2", "decompose", 5), "decompose").ok).toBe(true);
		expect(validateNodeFill(NODE("n2", "decompose", 4), "decompose").ok).toBe(false);
		expect(validateNodeFill(NODE("n2", "decompose", 9), "decompose").ok).toBe(false);
		expect(validateNodeFill(NODE("n4", "decompose", 6), "critique").errors.join()).toMatch(
			/Open questions/,
		);
		expect(validateNodeFill(NODE("n5", "decompose", 6), "synthesize").errors.join()).toMatch(
			/WORKFLOW/,
		);
		expect(validateNodeFill(NODE("n5", "synthesize", 6), "synthesize").ok).toBe(true);
		expect(
			validateNodeFill(
				NODE("n2", "decompose", 6).replace("Step 1 of n2", "footer &lt;id&gt;"),
				"decompose",
			).errors.join(),
		).toMatch(/XML-escape/);
	});
	test("a long valid synthesize or critique answer is judged on its full text, not a clipped one (G-6)", () => {
		const longBody = Array.from(
			{ length: 90 },
			(_, i) => `Wave ${(i % 3) + 1}: task-${i} — files: src/t${i}.ts — done when: tests pass`,
		).join("\n");
		const steps = NODE("n5", "decompose", 6).match(/<rationale>[\s\S]*<\/rationale>/)?.[0] ?? "";
		const synthesize = `<node>${steps}<conclusion>Plan.\nWORKFLOW\n${longBody}\nVerify: bun test</conclusion></node>`;
		expect(synthesize.length).toBeGreaterThan(5000);
		expect(validateNodeFill(synthesize, "synthesize")).toMatchObject({ ok: true, errors: [] });
		const critique = `<node>${steps}<conclusion>${longBody}\nOpen questions:\n- JSON lines or array?</conclusion></node>`;
		expect(validateNodeFill(critique, "critique")).toMatchObject({ ok: true, errors: [] });
	});

	test("a fill past the old stored field limits is accepted in full (G-6)", () => {
		const steps = NODE("n2", "decompose", 6).match(/<rationale>[\s\S]*<\/rationale>/)?.[0] ?? "";
		const conclusion = "x".repeat(FIELD_CAPS.conclusion + 1);
		const huge = `<node>${steps}<conclusion>${conclusion}</conclusion></node>`;
		const result = validateNodeFill(huge, "decompose");
		expect(result.ok).toBe(true);
		expect(result.errors).toEqual([]);
		expect(result.info?.conclusionChars).toBe(conclusion.length);
	});

	test("an uplift refusal names the missing child or the cut-off root (G-6)", () => {
		for (const child of ["SYSTEM_ROLE", "SCOPE", "CONSTRAINTS", "ACCEPTANCE_CRITERIA"]) {
			const without = UPLIFT(PROMPT).replace(new RegExp(`<${child}>.*?</${child}>`), "");
			const errors = validateUplift(without, PROMPT).errors.join();
			expect(errors).toContain(child);
			expect(errors).not.toContain("not an uplift XML document");
		}
		const noContext = UPLIFT(PROMPT).replace(/<APP_CONTEXT>.*?<\/APP_CONTEXT>/, "");
		expect(validateUplift(noContext, PROMPT).errors.join()).toContain("CONTEXT");
		const cutOff = UPLIFT(PROMPT).replace("</BUILD_PROMPT>", "");
		expect(validateUplift(cutOff, PROMPT).errors.join()).toMatch(/not closed|cut off/);
		expect(validateUplift("plain prose", PROMPT).errors.join()).toContain("root");
	});
	test("branch selections need a 1-based selected index within the branch count", () => {
		// No request: bounded fallback to the global MAX_BRANCHES ceiling (legacy direct-caller contract).
		expect(
			validateBranchSelection("<selection><selected>1</selected><reason>fake</reason></selection>")
				.ok,
		).toBe(true);
		expect(
			validateBranchSelection("<selection><selected>5</selected><reason>ok</reason></selection>")
				.ok,
		).toBe(true);
		// F-27: no-request callers get the same strict whole-reply contract as
		// parseSelectionReply/with-request paths: bare, prose-surrounded and
		// reason-less replies are rejected, never accepted-then-degraded.
		expect(validateBranchSelection("<selection><selected>1</selected></selection>").ok).toBe(false);
		expect(validateBranchSelection("<selected>1</selected>").ok).toBe(false);
		expect(
			validateBranchSelection("<selection><selected>1</selected><reason> </reason></selection>").ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"note: <selection><selected>1</selected><reason>ok</reason></selection>",
			).ok,
		).toBe(false);
		// F-29: without a request the legacy bound is MAX_BRANCHES (8): branches 6-8 are presented in production.
		expect(
			validateBranchSelection("<selection><selected>6</selected><reason>ok</reason></selection>")
				.ok,
		).toBe(true);
		expect(
			validateBranchSelection("<selection><selected>8</selected><reason>ok</reason></selection>")
				.ok,
		).toBe(true);
		// With a request, the bound is its presented candidate count (F-28), not the global ceiling.
		const req5 = {
			user: `<candidates>${[1, 2, 3, 4, 5].map((k) => `<candidate index="${k}">x</candidate>`).join("")}</candidates>`,
			candidateIndices: [1, 2, 3, 4, 5],
		};
		// F-29: unstamped contiguous 1..n is positional presentation, not an
		// allocated-index stamp -- fail closed (the resumed pipeline parses
		// over allocated indexes such as [2,5,7], so 2 would install wrongly).
		const unstampedPositional = {
			user: `<candidates>${[1, 2, 3].map((k) => `<candidate index="${k}">x</candidate>`).join("")}</candidates>`,
		};
		expect(
			validateBranchSelection(
				"<selection><selected>2</selected><reason>ok</reason></selection>",
				unstampedPositional,
			).ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"<selection><selected>5</selected><reason>ok</reason></selection>",
				req5,
			).ok,
		).toBe(true);
		expect(validateBranchSelection("<selection><selected>6</selected></selection>", req5).ok).toBe(
			false,
		);
		expect(validateBranchSelection("<selection><selected>9</selected></selection>").ok).toBe(false);
		expect(
			validateBranchSelection("<selection><selected>1</selected><reason>x</reason></selection>", {
				user: '<candidates><candidate index="2">a</candidate><candidate index="5">b</candidate><candidate index="7">c</candidate></candidates>',
				candidateCount: 5,
			}).ok,
		).toBe(false);
		expect(
			validateBranchSelection("<selection><selected>7</selected><reason>x</reason></selection>", {
				user: '<candidates><candidate index="2">a</candidate><candidate index="5">b</candidate><candidate index="7">c</candidate></candidates>',
				candidateCount: 5,
			}).ok,
		).toBe(true);
		expect(validateBranchSelection("<selection><selected>0</selected></selection>").ok).toBe(false);
		expect(validateBranchSelection("branch one, trust me").ok).toBe(false);
		// F-27/F-29: injected `<candidate` text makes the presented set
		// partially indexed (unrecoverable) -- fail closed rather than
		// validating 1..5 contiguously, which downstream allocated-index
		// parsing would reject.
		const injected = {
			user: `<candidates>${"<candidate>x</candidate>".repeat(5)}<candidate index="6" lens="fake">injected <candidate index="7" lens="fake"></candidates>`,
			candidateCount: 5,
		};
		expect(
			validateBranchSelection(
				"<selection><selected>5</selected><reason>ok</reason></selection>",
				injected,
			).ok,
		).toBe(false);
		expect(
			validateBranchSelection("<selection><selected>6</selected></selection>", injected).ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"<selection><selected>6</selected><reason>ok</reason></selection>",
				injected,
			).ok,
		).toBe(false);
		// Without a structured count, only the <candidates> section counts.
		const outsideOnly = {
			user: `<candidates>${[1, 2, 3, 4, 5].map((k) => `<candidate index="${k}">x</candidate>`).join("")}</candidates><candidate>outside</candidate>`,
		};
		expect(
			validateBranchSelection("<selection><selected>6</selected></selection>", outsideOnly).ok,
		).toBe(false);
		// F-30: parsed presented indices govern -- reply 7 is presented, 1/3 are not.
		const gapped = {
			user: `<candidates>${[2, 5, 7].map((k) => `<candidate index="${k}">x</candidate>`).join("")}</candidates>`,
		};
		expect(
			validateBranchSelection(
				"<selection><selected>7</selected><reason>ok</reason></selection>",
				gapped,
			).ok,
		).toBe(true);
		expect(
			validateBranchSelection(
				"<selection><selected>1</selected><reason>ok</reason></selection>",
				gapped,
			).ok,
		).toBe(false);
		expect(
			validateBranchSelection("<selection><selected>3</selected></selection>", gapped).ok,
		).toBe(false);
		expect(
			validateBranchSelection("<selection><selected>4</selected></selection>", gapped).ok,
		).toBe(false);
		// F-26/F-29: a fully indexed payload presents its allocated indices
		// (2,5,7) whatever the count stamp -- the same membership contract
		// parseSelectionReply uses over allocated branch indexes. Count==3
		// does not convert gapped presented indices into contiguous 1..3.
		const gappedCountOnly = { ...gapped, candidateCount: 3 };
		expect(
			validateBranchSelection(
				"<selection><selected>7</selected><reason>ok</reason></selection>",
				gappedCountOnly,
			).ok,
		).toBe(true);
		expect(
			validateBranchSelection(
				"<selection><selected>3</selected><reason>ok</reason></selection>",
				gappedCountOnly,
			).ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"<selection><selected>1</selected><reason>ok</reason></selection>",
				gappedCountOnly,
			).ok,
		).toBe(false);
		// F-26: a count stamp mismatching the parsed (fully indexed) presented
		// indices must not discard them for a contiguous 1..count bound: 7 was
		// presented (pipeline accepts it), 1 never was (pipeline rejects it).
		const gappedMismatched = { ...gapped, candidateCount: 5 };
		expect(
			validateBranchSelection(
				"<selection><selected>1</selected><reason>ok</reason></selection>",
				gappedMismatched,
			).ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"<selection><selected>7</selected><reason>ok</reason></selection>",
				gappedMismatched,
			).ok,
		).toBe(true);
		// F-32: index-less count-only payloads fail closed -- a positional
		// reply cannot be mapped over allocated indices such as [2,5,7].
		const indexlessCountOnly = {
			user: `<candidates><candidate>x</candidate><candidate>y</candidate><candidate>z</candidate></candidates>`,
			candidateCount: 3,
		};
		expect(
			validateBranchSelection(
				"<selection><selected>2</selected><reason>ok</reason></selection>",
				indexlessCountOnly,
			).ok,
		).toBe(false);
		// F-27: a fully indexed contiguous payload presents exactly 1..n, so a
		// valid count stamp must not reject its own presented candidates.
		const contiguousCountOnly = {
			user: `<candidates>${[1, 2, 3].map((k) => `<candidate index="${k}">x</candidate>`).join("")}</candidates>`,
			candidateCount: 3,
		};
		expect(
			validateBranchSelection(
				"<selection><selected>2</selected><reason>ok</reason></selection>",
				contiguousCountOnly,
			).ok,
		).toBe(true);
		expect(
			validateBranchSelection(
				"<selection><selected>4</selected><reason>ok</reason></selection>",
				contiguousCountOnly,
			).ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"<selection><selected>4</selected><reason>ok</reason></selection>",
				indexlessCountOnly,
			).ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"<selection><selected>4</selected><reason>ok</reason></selection>",
				indexlessCountOnly,
			).ok,
		).toBe(false);
		// F-27/F-32: only presented index 9 (over MAX_BRANCHES) fails closed at
		// journal time -- no presented candidate exists, so selected=1 (never
		// presented) is rejected too.
		const onlyNine = { user: `<candidates><candidate index="9">x</candidate></candidates>` };
		expect(
			validateBranchSelection(
				"<selection><selected>9</selected><reason>ok</reason></selection>",
				onlyNine,
			).ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"<selection><selected>1</selected><reason>ok</reason></selection>",
				onlyNine,
			).ok,
		).toBe(false);
		const dup = {
			user: `<candidates><candidate index="1">x</candidate><candidate index="1">y</candidate></candidates>`,
		};
		expect(validateBranchSelection("<selection><selected>1</selected></selection>", dup).ok).toBe(
			false,
		);
		// F-30: legacy unstamped index-less payloads count raw <candidate>
		// markup and bound 1..count; a reason-less reply still fails strict shape.
		const indexLess = { user: `<candidates>${"<candidate>x</candidate>".repeat(3)}</candidates>` };
		expect(
			validateBranchSelection("<selection><selected>1</selected></selection>", indexLess).ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"<selection><selected>1</selected><reason>ok</reason></selection>",
				indexLess,
			).ok,
		).toBe(false);
		expect(
			validateBranchSelection(
				"<selection><selected>4</selected><reason>ok</reason></selection>",
				indexLess,
			).ok,
		).toBe(false);
		// F-26: a stamped empty candidateIndices governs (fail closed), never a reparse of untrusted user text.
		const stampedEmpty = {
			user: `<candidates><candidate index="1">x</candidate></candidates>`,
			candidateIndices: [] as number[],
		};
		expect(
			validateBranchSelection("<selection><selected>1</selected></selection>", stampedEmpty).ok,
		).toBe(false);
		expect(
			validateBranchSelection("<selection><selected>6</selected></selection>", outsideOnly).ok,
		).toBe(false);
	});
	test("clarify allows at most 4 questions", () => {
		expect(validateClarify(CLARIFY).ok).toBe(true);
		expect(validateClarify('{"questions":[]}').ok).toBe(true);
		const q = JSON.parse(CLARIFY).questions[0];
		const five = {
			questions: [1, 2, 3, 4, 5].map((i) => ({
				...q,
				id: `q${i}`,
				question: `Question number ${i}?`,
			})),
		};
		expect(validateClarify(JSON.stringify(five)).ok).toBe(false);
	});
});

describe("grok-bot Jev journal", () => {
	test("journals decisions responses by url+body without headers and replays offline", async () => {
		const root = tmp();
		let calls = 0;
		const base = (async () => {
			calls++;
			return new Response('{"p":0.9}', { status: 200 });
		}) as unknown as typeof fetch;
		const journal = decisionsJournalFetch(root, base);
		const init = {
			method: "POST",
			body: '{"x":1}',
			headers: { authorization: "Bearer sk-test-should-not-persist" },
		};
		const first = await journal("https://openrouter.ai/api/alpha/decisions", init);
		const second = await journal("https://openrouter.ai/api/alpha/decisions", init);
		expect(await first.text()).toBe('{"p":0.9}');
		expect(await second.text()).toBe('{"p":0.9}');
		expect(calls).toBe(1);
		const files = readdirSync(join(root, "decisions"));
		expect(files).toHaveLength(1);
		expect(readFileSync(join(root, "decisions", files[0]!), "utf8")).not.toContain("sk-test");
	});
	test("the journal leaves globalThis.fetch alone", () => {
		const real = globalThis.fetch;
		const journal = decisionsJournalFetch(tmp());
		expect(journal).not.toBe(real);
		expect(globalThis.fetch).toBe(real);
	});
	test("a journal writes only into the dir it was made for", async () => {
		const dir = tmp();
		const other = tmp();
		let calls = 0;
		const base = (async () => {
			calls++;
			return new Response('{"p":0.5}', { status: 200 });
		}) as unknown as typeof fetch;
		const journal = decisionsJournalFetch(dir, base);
		const response = await journal("https://openrouter.ai/api/alpha/decisions", {
			method: "POST",
			body: '{"y":2}',
		});
		expect(await response.text()).toBe('{"p":0.5}');
		expect(calls).toBe(1);
		expect(readdirSync(join(dir, "decisions"))).toHaveLength(1);
		expect(existsSync(join(other, "decisions"))).toBe(false);
	});
	test("a pending request without a controller rejects as AbortError", async () => {
		const root = tmp();
		const journal = createJournalCompleter({ dir: root });
		await expect(journal.complete("sys", "user")).rejects.toThrow(/waiting for the host model/);
		expect(journal.missed()).toHaveLength(1);
	});
});

describe("grok-bot track bridge", () => {
	test("dry-run payloads carry the Kanban project and placeholders, then record real refs", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(8));
		const statePath = result.response?.statePath as string;
		const record = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		const payloads = await buildTrackPayloads(record, {
			linearTeam: "Team",
			notionDataSource: "collection://abc",
			project: "Kanban",
			agent: "grok-bot",
		});
		const pages = payloads.calls
			.filter((c) => c.tool === "notion-create-pages")
			.flatMap((c) => c.args.pages as Array<{ properties: Record<string, unknown> }>);
		expect(pages.every((page) => page.properties.Agent === "grok-bot")).toBe(true);
		expect(payloads.counts).toEqual({
			linearIssues: 6,
			linearSubIssues: 48,
			notionTask: 1,
			notionIssues: 6,
			notionSubIssues: 48,
		});
		const saves = payloads.calls.filter((c) => c.tool === "save_issue");
		expect(saves.every((c) => c.args.project === "Kanban" && c.args.team === "Team")).toBe(true);
		const defined = new Set<string>();
		for (const call of payloads.calls) {
			const parent = call.args.parentId as string | undefined;
			if (parent) expect(defined.has(parent)).toBe(true);
			for (const dep of (call.args.blockedBy as string[] | undefined) ?? [])
				expect(defined.has(dep)).toBe(true);
			for (const id of call.defines) defined.add(id);
		}
		const n4 = saves.find((c) => c.keys[0] === "n4");
		expect((n4?.args.blockedBy as string[]).length).toBe(2);

		const linear: Record<string, { id: string; identifier: string; url: string; title: string }> =
			{};
		saves.forEach((c, i) => {
			linear[c.keys[0] as string] = {
				id: `id${i}`,
				identifier: `SPE-${9000 + i}`,
				url: `https://linear.app/x/issue/SPE-${9000 + i}/t`,
				title: String(c.args.title),
			};
		});
		const notion: Record<string, string> = {};
		payloads.calls
			.filter((c) => c.tool === "notion-create-pages")
			.forEach((c) => {
				c.keys.forEach((k, i) => {
					notion[k] = `https://www.notion.so/real-${k}-${i}`;
				});
			});
		const first = recordRefs(statePath, { linear, notion });
		expect(first.tracking.status).toBe("complete");
		const once = readFileSync(statePath.replace(/\.json$/, ".xml"), "utf8");
		recordRefs(statePath, { linear, notion }, first.tracking.updatedAt);
		expect(readFileSync(statePath.replace(/\.json$/, ".xml"), "utf8")).toBe(once);
		expect(once).toContain("SPE-9000");
	}, 30000);

	test("the dry run marks the rows of a degraded fill, from the record's degraded list", async () => {
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(5));
		const statePath = result.response?.statePath as string;
		const record = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		const options = { linearTeam: "Team", notionDataSource: "collection://abc", agent: "grok-bot" };
		const marked = (payloads: TrackPayloads): string[] =>
			payloads.calls
				.filter((call) => call.tool === "save_issue" && !String(call.keys[0]).includes("."))
				.filter((call) => String(call.args.title).includes("[degraded fill]"))
				.map((call) => String(call.keys[0]));
		expect(marked(await buildTrackPayloads(record, options))).toEqual([]);
		const degraded = await buildTrackPayloads(
			{ ...record, degraded: ["uplift", "fill:n2"] },
			options,
		);
		expect(marked(degraded)).toEqual(["n2"]);
	}, 30000);

	test("a lock held past the wait fails the real-ref write instead of writing unlocked over a concurrent update", async () => {
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(5));
		const statePath = result.response?.statePath as string;
		const before = readFileSync(statePath, "utf8");
		// A live holder that never lets go: pid alive, start identity unverifiable, never stale.
		writeFileSync(
			`${statePath}.lock`,
			JSON.stringify({ pid: process.pid, startTime: "", token: "held" }),
		);
		let clock = 0;
		expect(() =>
			recordRefs(statePath, { errors: ["x"] }, Date.now(), {
				now: () => clock,
				sleep: (ms) => {
					clock += ms;
				},
				staleMs: Number.MAX_SAFE_INTEGER,
				liveness: { killAlive: () => true },
			}),
		).toThrow(LockTimeoutError);
		expect(readFileSync(statePath, "utf8")).toBe(before);
	}, 30000);

	test("a second payload build skips rows that already exist, and one configured tracker can finish", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(5));
		const statePath = result.response?.statePath as string;
		const record = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		const options = {
			linearTeam: "Team",
			notionDataSource: "collection://abc",
			project: "Kanban",
			agent: "grok-bot",
		};
		const first = await buildTrackPayloads(record, options);
		const issue = first.calls.find(
			(call) => call.tool === "save_issue" && !String(call.keys[0]).includes("."),
		);
		const key = String(issue?.keys[0]);
		const linear = {
			[key]: {
				id: "id0",
				identifier: "SPE-1",
				url: "https://linear.app/x/issue/SPE-1/t",
				// The row carries the title the plan gives it: a ref with another title is stale, and a second run recreates it.
				title: String(issue?.args.title),
			},
		};
		const partial = recordRefs(statePath, { linear });
		expect(partial.tracking.status).toBe("partial");
		const again = await buildTrackPayloads(
			JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord,
			options,
		);
		// The lookups run ahead of the creates; the recorder answers them empty, so the payload says it assumes no rows.
		expect(again.assumesEmptyTracker).toBe(true);
		const lookup = again.calls.findIndex((call) => call.tool === "list_issues");
		expect(lookup).toBeGreaterThanOrEqual(0);
		expect(lookup).toBeLessThan(again.calls.findIndex((call) => call.tool === "save_issue"));
		expect(again.calls.some((call) => call.tool === "notion-query-data-sources")).toBe(true);
		expect(again.counts.linearIssues).toBe(first.counts.linearIssues - 1);

		const other = tmp();
		const otherDir = join(other, "state");
		const planned = await drive(otherDir, other, hostModel(5));
		const otherPath = planned.result.response?.statePath as string;
		const payloads = await buildTrackPayloads(
			JSON.parse(readFileSync(otherPath, "utf8")) as SessionRecord,
			options,
		);
		const allLinear: Record<
			string,
			{ id: string; identifier: string; url: string; title: string }
		> = {};
		payloads.calls
			.filter((call) => call.tool === "save_issue")
			.forEach((call, i) => {
				allLinear[String(call.keys[0])] = {
					id: `id${i}`,
					identifier: `SPE-${i}`,
					url: `https://linear.app/x/issue/SPE-${i}/t`,
					title: String(call.args.title),
				};
			});
		const linearOnly = recordRefs(otherPath, {
			linear: allLinear,
			trackers: { linear: true, notion: false },
		});
		expect(linearOnly.tracking.status).toBe("complete");
		expect(linearOnly.tracking.notion.taskUrl).toBeUndefined();

		const env = { ...testEnv(root), ULTRATHINK_STATE_DIR: stateDir } as NodeJS.ProcessEnv;
		const off = await main(["track", "payloads", "--session", "s1", "--cwd", root], env);
		expect(off.code).toBe(0);
		expect(off.text).toContain('"tracking": "off"');
		expect(off.text).toContain('"calls": []');
		const stale = join(root, "payloads.json");
		writeFileSync(stale, '{"calls":[{"tool":"save_issue"}]}\n');
		const replaced = await main(
			["track", "payloads", "--session", "s1", "--cwd", root, "--out", stale],
			env,
		);
		expect(replaced.code).toBe(0);
		expect(JSON.parse(readFileSync(stale, "utf8")).calls).toEqual([]);
		mkdirSync(join(root, "xdg", "ultrathink"), { recursive: true });
		writeFileSync(
			join(root, "xdg", "ultrathink", "config.json"),
			JSON.stringify({ linear: { team: "Team" }, notion: { dataSourceUrl: "collection://abc" } }),
		);
		writeControl(stateDir, { trackEnabled: false });
		const forced = await main(["track", "payloads", "--session", "s1", "--cwd", root], env);
		expect(forced.text).toContain('"tracking": "off"');
	}, 30000);
});

describe("grok-bot teach guard", () => {
	test("promote is drafts-only and never installs", () => {
		expect(promoteGuard(["promote", "abc", "--target", "drafts"])).toBeUndefined();
		expect(promoteGuard(["promote", "abc", "--target", "drafts", "--install"])).toMatch(/disabled/);
		expect(promoteGuard(["promote", "abc", "--target", "hermes"])).toMatch(/drafts/);
		expect(promoteGuard(["promote", "--due"])).toBeUndefined();
		expect(promoteGuard(["list"])).toBeUndefined();
	});
});

describe("grok-bot review read", () => {
	test("does not take the review score from the PR description, and counts Greptile threads on the head commit", async () => {
		const root = tmp();
		const bot = { login: "greptile-apps[bot]" };
		writeFileSync(
			join(root, "pull.json"),
			JSON.stringify({
				state: "open",
				draft: true,
				head: { sha: "abc" },
				body: "<h3>Confidence Score: 3/5</h3>",
			}),
		);
		writeFileSync(join(root, "issue-comments.json"), "[]");
		writeFileSync(
			join(root, "reviews.json"),
			JSON.stringify([
				{ user: bot, commit_id: "old" },
				{ user: bot, commit_id: "abc" },
			]),
		);
		writeFileSync(
			join(root, "review-comments.json"),
			JSON.stringify([
				{
					id: 1,
					user: bot,
					commit_id: "old",
					path: "a.ts",
					line: 1,
					body: '<img alt="P2"> **Old**',
				},
				{
					id: 2,
					user: bot,
					commit_id: "abc",
					path: "b.ts",
					line: 2,
					body: '<img alt="P1"> **New**',
				},
				{ id: 3, user: { login: "someone" }, commit_id: "abc", in_reply_to_id: 1, body: "fixed" },
			]),
		);
		writeFileSync(
			join(root, "check-runs.json"),
			JSON.stringify({
				check_runs: [{ name: "Greptile Review", status: "completed", conclusion: "success" }],
			}),
		);
		const read = await reviewRead("o/r", "21", dirFetcher(root));
		expect(read.score).toBeUndefined();
		expect(read.scoreSource).toBe("none");
		expect(read.reviewedHead).toBe(true);
		expect(read.greptileThreadsTotal).toBe(2);
		expect(read.greptileThreadsOnHead).toBe(1);
		expect(read.greptileCheckRuns).toEqual([
			{ name: "Greptile Review", status: "completed", conclusion: "success" },
		]);
		expect(read.checkRunsUnavailable).toBe(false);
	});

	test("prefers the current head review score and follows a next page", async () => {
		const root = tmp();
		const bot = { login: "greptile-apps[bot]" };
		writeFileSync(
			join(root, "pull.json"),
			JSON.stringify({ state: "open", draft: true, head: { sha: "abc" }, body: "" }),
		);
		writeFileSync(
			join(root, "issue-comments.json"),
			JSON.stringify([{ user: bot, body: "Confidence Score: 5/5" }]),
		);
		writeFileSync(
			join(root, "reviews.json"),
			JSON.stringify([{ user: bot, commit_id: "abc", body: "Confidence Score: 2/5" }]),
		);
		writeFileSync(join(root, "review-comments.json"), "[]");
		writeFileSync(join(root, "check-runs.json"), JSON.stringify({ check_runs: [] }));
		const read = await reviewRead("o/r", "21", dirFetcher(root));
		expect(read.score).toBe(2);
		expect(read.scoreSource).toBe("head-review");

		let reviewPage = 0;
		const paged = (async (input: Parameters<typeof fetch>[0]) => {
			const url = String(input).split("?")[0] ?? "";
			if (url.endsWith("/pulls/21"))
				return new Response(readFileSync(join(root, "pull.json"), "utf8"), { status: 200 });
			if (url.endsWith("/reviews")) {
				reviewPage++;
				if (reviewPage === 1) {
					const filler = Array.from({ length: 100 }, (_, i) => ({
						id: i,
						user: { login: "someone" },
						body: "",
					}));
					return new Response(JSON.stringify(filler), {
						status: 200,
						headers: {
							link: '<https://api.github.com/repos/o/r/pulls/21/reviews?page=2>; rel="next"',
						},
					});
				}
				return new Response(readFileSync(join(root, "reviews.json"), "utf8"), { status: 200 });
			}
			if (url.includes("/comments")) return new Response("[]", { status: 200 });
			if (url.includes("/check-runs"))
				return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
			return new Response("{}", { status: 404 });
		}) as typeof fetch;
		const pagedRead = await reviewRead("o/r", "21", paged);
		expect(reviewPage).toBe(2);
		expect(pagedRead.score).toBe(2);
		expect(pagedRead.scoreSource).toBe("head-review");
	});

	test("the fallback score is the newest comment or review by time, not by list order", async () => {
		const root = tmp();
		const bot = { login: "greptile-apps[bot]" };
		writeFileSync(
			join(root, "pull.json"),
			JSON.stringify({ state: "open", draft: true, head: { sha: "abc" }, body: "" }),
		);
		writeFileSync(
			join(root, "issue-comments.json"),
			JSON.stringify([
				{ user: bot, body: "Confidence Score: 2/5", created_at: "2026-10-09T00:00:00Z" },
			]),
		);
		writeFileSync(
			join(root, "reviews.json"),
			JSON.stringify([
				{
					user: bot,
					commit_id: "old",
					body: "Confidence Score: 5/5",
					submitted_at: "2026-10-01T00:00:00Z",
				},
			]),
		);
		writeFileSync(join(root, "review-comments.json"), "[]");
		writeFileSync(join(root, "check-runs.json"), JSON.stringify({ check_runs: [] }));
		const read = await reviewRead("o/r", "23", dirFetcher(root));
		expect(read.score).toBe(2);
		expect(read.scoreSource).toBe("latest-comment");

		writeFileSync(
			join(root, "issue-comments.json"),
			JSON.stringify([
				{ user: bot, body: "Confidence Score: 1/5", created_at: "2026-10-01T00:00:00Z" },
			]),
		);
		writeFileSync(
			join(root, "reviews.json"),
			JSON.stringify([
				{
					user: bot,
					commit_id: "old",
					body: "Confidence Score: 4/5",
					submitted_at: "2026-10-09T00:00:00Z",
				},
			]),
		);
		const newerReview = await reviewRead("o/r", "23", dirFetcher(root));
		expect(newerReview.score).toBe(4);
		expect(newerReview.scoreSource).toBe("latest-comment");
	});
});

describe("grok-bot prompts build output paths", () => {
	test("refuses a dispatch file that leaves --out-dir and writes nothing outside it", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		await drive(stateDir, root, hostModel(5));
		const env = { ...testEnv(root), ULTRATHINK_STATE_DIR: stateDir } as NodeJS.ProcessEnv;
		const outDir = join(root, "out");
		mkdirSync(outDir);
		const units = join(root, "units.json");
		const unit = { unit: "n3", mode: "new", repo: "o/r", branch: "b" };
		writeFileSync(
			units,
			JSON.stringify([
				{ ...unit, file: "../escaped.prompt.xml" },
				{ ...unit, file: "nested/x.prompt.xml" },
				{ ...unit, file: "ok.prompt.xml" },
			]),
		);
		const result = await main(
			["prompts", "build", "--session", "s1", "--units", units, "--out-dir", outDir],
			env,
		);
		expect(result.code).toBe(1);
		const report = JSON.parse(result.text) as Array<{ ok: boolean; errors: string[] }>;
		expect(report.map((entry) => entry.ok)).toEqual([false, false, true]);
		expect(report[0]?.errors.join()).toMatch(/plain name/);
		expect(existsSync(join(root, "escaped.prompt.xml"))).toBe(false);
		expect(readdirSync(outDir)).toEqual(["ok.prompt.xml"]);
	}, 30000);
});

describe("grok-bot review read check runs", () => {
	test("a failed check-runs fetch is reported as unavailable, not as no Greptile check", async () => {
		const root = tmp();
		writeFileSync(
			join(root, "pull.json"),
			JSON.stringify({ state: "open", draft: true, head: { sha: "abc" }, body: "" }),
		);
		writeFileSync(join(root, "issue-comments.json"), "[]");
		writeFileSync(join(root, "reviews.json"), "[]");
		writeFileSync(join(root, "review-comments.json"), "[]");
		const local = dirFetcher(root);
		const failing = (async (input: Parameters<typeof fetch>[0]) =>
			String(input).includes("/check-runs")
				? new Response("upstream error", { status: 500 })
				: local(input)) as typeof fetch;
		const read = await reviewRead("o/r", "21", failing);
		expect(read.checkRunsUnavailable).toBe(true);
		expect(read.greptileCheckRuns).toEqual([]);
	});
});

describe("grok-bot prompts build", () => {
	test("builds a validated follow-up prompt from a planned node", async () => {
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(6));
		const record = JSON.parse(
			readFileSync(result.response?.statePath as string, "utf8"),
		) as SessionRecord;
		const dispatch = {
			unit: "n2",
			mode: "followup" as const,
			agentId: "bc-test",
			repo: "o/r",
			pr: 14,
			branch: "grokbot/fix-a & b",
			notes: ["keep <fixture> rule"],
		};
		const xml = buildCloudPrompt(record, dispatch);
		const check = validateCloudPrompt(xml, dispatch, PROMPT);
		expect(check.errors).toEqual([]);
		expect((xml.match(/<SUBISSUE /g) ?? []).length).toBe(6);
		expect(xml).toContain("<FOLLOW_UP>");
		expect(xml).toContain("grokbot/fix-a &amp; b");
		expect(xml).toContain(`graph="${record.plan?.graphId}"`);
		expect((xml.match(/<RULE>/g) ?? []).length).toBe(DEFAULT_DESK_RULES.length);
	}, 30000);
	test("rejects malformed XML, too many rules, missing agent ids and secret-like text", async () => {
		expect(wellFormed("<A><B></A></B>").length).toBeGreaterThan(0);
		expect(wellFormed("<A>x & y</A>").join()).toMatch(/bare/);
		expect(wellFormed("<A/><B/>").join()).toMatch(/one root/);
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(5));
		const record = JSON.parse(
			readFileSync(result.response?.statePath as string, "utf8"),
		) as SessionRecord;
		const many = {
			unit: "n3",
			mode: "new" as const,
			repo: "o/r",
			branch: "b",
			rules: Array.from({ length: 11 }, (_, i) => `rule ${i}`),
		};
		expect(() => buildCloudPrompt(record, many)).toThrow(/DESK_RULES/);
		const ten = { ...many, rules: many.rules.slice(0, 10) };
		expect(validateCloudPrompt(buildCloudPrompt(record, ten), ten, PROMPT).ok).toBe(true);
		const injected = buildCloudPrompt(record, ten).replace(
			"<RULE>rule 0</RULE>",
			"<RULE>rule 0</RULE><RULE>x</RULE>".repeat(6),
		);
		expect(validateCloudPrompt(injected, ten, PROMPT).errors.join()).toMatch(/DESK_RULES/);
		const follow = { unit: "n3", mode: "followup" as const, repo: "o/r", branch: "b" };
		expect(
			validateCloudPrompt(buildCloudPrompt(record, follow), follow, PROMPT).errors.join(),
		).toMatch(/agent id/);
		const leaky = {
			unit: "n3",
			mode: "new" as const,
			repo: "o/r",
			branch: "b",
			notes: ["key sk-or-abcdefghijklmnop"],
		};
		expect(
			validateCloudPrompt(buildCloudPrompt(record, leaky), leaky, PROMPT).errors.join(),
		).toMatch(/secret-like/);
	}, 30000);

	test("placeholder text inside ORIGINAL is kept and a placeholder outside still fails", async () => {
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(5));
		const record = JSON.parse(
			readFileSync(result.response?.statePath as string, "utf8"),
		) as SessionRecord;
		const dispatch = { unit: "n3", mode: "new" as const, repo: "o/r", branch: "b" };
		const original = `${PROMPT} TODO in the request`;
		const xml = buildCloudPrompt(record, dispatch).replace(
			`<ORIGINAL>${escapeXml(PROMPT)}</ORIGINAL>`,
			`<ORIGINAL>${escapeXml(original)}</ORIGINAL>`,
		);
		expect(validateCloudPrompt(xml, dispatch, original).errors).toEqual([]);
		const outside = xml.replace("<VERIFY>", "<VERIFY>TODO ");
		expect(validateCloudPrompt(outside, dispatch, original).errors.join()).toMatch(/placeholder/);
		const leaked = xml.replace("</ORIGINAL>", " sk-or-abcdefghijklmnop</ORIGINAL>");
		expect(
			validateCloudPrompt(leaked, dispatch, `${original} sk-or-abcdefghijklmnop`).errors.join(),
		).toMatch(/secret-like/);
	}, 30000);

	test("only a missing plan is rejected; a graph-free plan passes only when thinking is off", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(5));
		const record = JSON.parse(
			readFileSync(result.response?.statePath as string, "utf8"),
		) as SessionRecord;
		const empty = structuredClone(record);
		if (empty.graph) empty.graph = { ...empty.graph, nodes: [] };
		expect(checkRecord(empty).ok).toBe(false);
		expect(checkRecord(empty).errors.join()).toMatch(/0 nodes/);
		expect(checkRecord(empty, { thinkOff: true }).ok).toBe(true);
		// A plan outside the shape bounds is still the plan: warnings, never a rejection.
		const short = structuredClone(record);
		short.graph?.nodes.splice(0, 3);
		for (const node of short.graph?.nodes ?? []) node.thinking = "1. Only step.";
		const shortCheck = checkRecord(short);
		expect(shortCheck).toMatchObject({ ok: true, errors: [] });
		expect(shortCheck.warnings).toContain(`graph has ${short.graph?.nodes.length} nodes`);
		expect(shortCheck.warnings).toContain(`${short.graph?.nodes[0]?.id} has 1 steps`);
		const partial = structuredClone(record);
		const first = partial.graph?.nodes[0];
		if (first) first.degraded = true;
		partial.degraded = [`fill:${first?.id}`];
		expect(checkRecord(partial)).toMatchObject({
			ok: true,
			warnings: [`degraded stages: fill:${first?.id}`],
		});
		const unfilled = structuredClone(partial);
		for (const node of unfilled.graph?.nodes ?? []) node.degraded = true;
		expect(checkRecord(unfilled).errors).toEqual([
			"no graph node was filled",
			`degraded stages: fill:${first?.id}`,
		]);
		expect(thinkingOff(stateDir, root, testEnv(root))).toBe(false);
		writeControl(stateDir, { thinkEnabled: false });
		expect(thinkingOff(stateDir, root, testEnv(root))).toBe(true);
	}, 30000);

	test("engine fix: a host-driven session with ordinary analytical steps reaches a planned verdict", async () => {
		// The W4 failure shape: every submitted branch carried exactly 5 steps
		// of ordinary analytical prose, yet the stored nodes held 2-4 steps and
		// checkRecord returned invalid. The rationale lines below are the
		// phrasings the install derivation used to drop.
		const rationale = [
			"1. Argue for the wide perimeter: a verifier that proves only the envelope proves the wrapping, not the contents.",
			"2. Concede the communication risk and price it: receipts will be read as proof the work was right, so the not-proven list must travel with every receipt.",
			"3. Grade the components by evidence class: the pinned commit is a repository fact, the served pack is an observed response, and everything else is a claim until measured.",
			"4. Pin the ordering before any property: each item must land before the proofs that depend on it, so the first receipt is the load-bearing one.",
			"5. Close by naming the failure mode: any step whose input form is still moving invalidates the proofs downstream of it.",
		].join("\n");
		const model = (system: string, user: string): string => {
			if (system === UPLIFT_SYSTEM_PROMPT) return UPLIFT(PROMPT);
			if (system === GRAPH_SYSTEM_PROMPT) return GRAPH;
			if (system === TOT_BRANCH_SYSTEM_PROMPT) {
				const match = user.match(/<current_node id="([^"]+)" kind="([^"]+)"/);
				const id = match?.[1] ?? "n?";
				const kind = match?.[2] ?? "generate";
				let conclusion = `Answer for ${id}.`;
				if (kind === "critique")
					conclusion += "\nOpen questions:\n- Output as JSON lines or array? Default: array.";
				if (kind === "synthesize")
					conclusion +=
						"\nWORKFLOW\nWave 1 (parallel): parser \u2014 files: src/parse.ts \u2014 done when: unit tests pass\nWave 1 (parallel): cli \u2014 files: src/cli.ts \u2014 done when: --help prints\nWave 2: docs \u2014 files: README.md \u2014 done when: README lists flags\nVerify: bun test";
				return `<node><rationale>\n${rationale}\n</rationale><conclusion>${conclusion}</conclusion></node>`;
			}
			if (system === TOT_SELECTOR_SYSTEM_PROMPT)
				return "<selection><selected>1</selected><reason>fake</reason></selection>";
			if (stageOf(system) === "clarify") return CLARIFY;
			throw new Error(`unexpected request: ${system.slice(0, 40)}`);
		};
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, model);
		expect(result.status).toBe("planned");
		const record = JSON.parse(
			readFileSync(result.response?.statePath as string, "utf8"),
		) as SessionRecord;
		const check = checkRecord(record);
		expect(check.errors).toEqual([]);
		expect(check.ok).toBe(true);
		for (const n of Object.values(check.stepsPerNode)) expect(n).toBe(5);
	}, 30000);
});

/** Fake connector results for every recorded create, keyed like Desk Lead's refs.json. */
async function kickoff(statePath: string) {
	const record = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
	const payloads = await buildTrackPayloads(record, {
		linearTeam: "Team",
		notionDataSource: "collection://abc",
		project: "Kanban",
		agent: "grok-bot",
	});
	const linear: Record<string, { id: string; identifier: string; url: string; title: string }> = {};
	payloads.calls
		.filter((c) => c.tool === "save_issue")
		.forEach((c, i) => {
			linear[c.keys[0] as string] = {
				id: `id${i}`,
				identifier: `SPE-${9000 + i}`,
				url: `https://linear.app/x/issue/SPE-${9000 + i}/t`,
				title: String(c.args.title),
			};
		});
	const notion: Record<string, string> = {};
	payloads.calls
		.filter((c) => c.tool === "notion-create-pages")
		.forEach((c) => {
			c.keys.forEach((k, i) => {
				notion[k] = `https://www.notion.so/real${k.replace(/\W/g, "")}${i}`;
			});
		});
	recordRefs(statePath, { linear, notion });
	return JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
}

describe("grok-bot prompts build after kickoff", () => {
	test("rebuilds the same prompt with real Linear/Notion refs; SUBISSUEs in the embedded spec are not counted", async () => {
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(7));
		const statePath = result.response?.statePath as string;
		const before = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		const dispatch = {
			unit: "n2",
			mode: "followup" as const,
			agentId: "bc-test",
			repo: "o/r",
			pr: 14,
			branch: "b",
		};
		const pre = buildCloudPrompt(before, dispatch);
		expect(validateCloudPrompt(pre, dispatch, PROMPT).errors).toEqual([]);

		const after = await kickoff(statePath);
		expect(after.result.xml).not.toBe(before.result.xml);
		const post = buildCloudPrompt(after, dispatch);
		expect(unitSubissueCount(post)).toBe(7);
		expect(validateCloudPrompt(post, dispatch, PROMPT).errors).toEqual([]);
		// Regression: with the tracked spec embedded (the old builder), a whole-document count saw the spec's
		// <ISSUES> block too (7 nodes x 7 steps on top of the unit's 7) and rejected the prompt; the unit-scoped count does not.
		const tracked = post.replace(untrackedSpec(after.result.xml), after.result.xml);
		expect((tracked.match(/<SUBISSUE /g) ?? []).length).toBeGreaterThan(MAX_STEPS);
		expect(validateCloudPrompt(tracked, dispatch, PROMPT).errors).toEqual([]);

		const n2 = after.tracking?.linear.nodes.n2;
		expect(post).toContain(
			`<UNIT id="n2" kind="decompose" title="Parser design" issue="${n2?.identifier}" url="${n2?.url}" notion="${after.tracking?.notion.nodes.n2}">`,
		);
		expect(post).toContain(
			`<SUBISSUE step="3" issue="${after.tracking?.linear.steps["n2.3"]?.identifier}" url="${after.tracking?.linear.steps["n2.3"]?.url}" notion="${after.tracking?.notion.steps["n2.3"]}" title=`,
		);
		expect(post).toContain(
			`<ISSUE node="n2" ref="${n2?.identifier}" url="${n2?.url}" notion="${after.tracking?.notion.nodes.n2}">`,
		);
		// Same content: dropping the ref attributes gives back the pre-kickoff prompt byte for byte.
		const unref = post
			.replace(/ issue="SPE-\d+" url="[^"]*" notion="[^"]*"/g, ' issue="pending kickoff"')
			.replace(/ ref="SPE-\d+" url="[^"]*" notion="[^"]*"/g, ' ref="pending kickoff"');
		expect(unref).toBe(pre);
	}, 30000);

	test("stripTrackingXml undoes injectTrackingXml", async () => {
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(5));
		const statePath = result.response?.statePath as string;
		const before = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		const after = await kickoff(statePath);
		expect(after.result.xml).toContain("<ISSUES graphId=");
		expect(stripTrackingXml(after.result.xml)).toBe(before.result.xml);
		expect(untrackedSpec(before.result.xml)).toBe(before.result.xml);
		const again = injectTrackingXml(
			stripTrackingXml(after.result.xml),
			after.plan!,
			after.tracking!,
		);
		expect(again).toBe(after.result.xml);
	}, 30000);
});

describe("grok-bot transcript", () => {
	test("simple role/content lines reach the planner's transcript reader", () => {
		const root = tmp();
		const src = join(root, "t.jsonl");
		writeFileSync(
			src,
			[
				JSON.stringify({ role: "user", content: "We use pnpm and Vitest in this repo." }),
				"not json",
				JSON.stringify({
					role: "assistant",
					content: [{ type: "text", text: "Noted: pnpm + Vitest." }],
				}),
				JSON.stringify({ type: "user", message: { role: "user", content: "Claude-shaped line" } }),
				JSON.stringify({ role: "system", content: "ignored" }),
			].join("\n"),
		);
		// The plugin's reader ignores the simple shape on its own.
		expect(conversationFromJsonl(readFileSync(src, "utf8"))).toBe("User: Claude-shaped line");
		const copy = normalizeTranscript(src, join(root, "journal"));
		expect(copy.unreadable).toBe(false);
		expect(conversationFromJsonl(readFileSync(copy.path, "utf8"))).toBe(
			"User: We use pnpm and Vitest in this repo.\n\nAssistant: Noted: pnpm + Vitest.\n\nUser: Claude-shaped line",
		);
		const missing = normalizeTranscript(join(root, "missing.jsonl"), join(root, "journal"));
		expect(missing.unreadable).toBe(false);
		expect(readFileSync(missing.path, "utf8")).toBe("");
		const directory = normalizeTranscript(root, join(root, "journal-dir"));
		expect(directory.unreadable).toBe(true);
		expect(readFileSync(directory.path, "utf8")).toBe("");
	});
});

describe("grok-bot answers", () => {
	test("a verified record stays sealed, without taking the companion file's content", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(6));
		const statePath = result.response?.statePath as string;
		const xmlPath = statePath.replace(/\.json$/, ".xml");
		const stem = stemOfPath(statePath);
		ensureAnchorKey(sessionsLexical(stateDir), false);
		const record = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		writeFileSync(statePath, JSON.stringify(withOriginSeal(record, stem, stateDir)));
		writeFileSync(xmlPath, "<PLANTED/>\n");

		recordAnswers(statePath, parseAnswersInput({ q1: "JSON lines" }));

		const saved = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		expect(verifyOriginSeal(saved, stem, stateDir)).toBe(true);
		expect(saved.result.xml).toContain("JSON lines");
		expect(saved.result.xml).not.toContain("PLANTED");

		// Tracking rows rewrite the spec; a verified record stays verified, so later answers still record.
		recordRefs(statePath, {});
		expect(recordAnswers(statePath, parseAnswersInput({ q1: "CSV" })).refused).toBeUndefined();

		// A spec changed without re-stamping is left exactly as it is.
		const edited = JSON.stringify({ ...saved, result: { ...saved.result, xml: "<EDITED/>" } });
		writeFileSync(statePath, edited);
		writeFileSync(xmlPath, "<PLANTED/>\n");
		const outcome = recordAnswers(statePath, parseAnswersInput({ q1: "JSONL" }));
		expect(outcome.refused).toContain("answers not recorded");
		expect(outcome.matched).toEqual([]);
		expect(readFileSync(statePath, "utf8")).toBe(edited);
		expect(readFileSync(xmlPath, "utf8")).toBe("<PLANTED/>\n");
	}, 30000);

	test("folds Ming's replies into the clarifications, the spec and later prompts", async () => {
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(6));
		const statePath = result.response?.statePath as string;
		const xmlPath = statePath.replace(/\.json$/, ".xml");
		const lastPath = join(root, "state", "last.json");
		const paths = [statePath, xmlPath, lastPath];
		const before = paths.map((path) => ({
			text: readFileSync(path, "utf8"),
			mtime: statSync(path).mtimeMs,
		}));
		expect(
			recordAnswers(
				statePath,
				parseAnswersInput({
					answers: { q1: "must not apply", q9: "x" },
					response: "must not append",
				}),
			).unknownIds,
		).toEqual(["q9"]);
		expect(
			paths.map((path) => ({ text: readFileSync(path, "utf8"), mtime: statSync(path).mtimeMs })),
		).toEqual(before);
		const outcome = recordAnswers(
			statePath,
			parseAnswersInput({ q1: "JSON lines" }),
			1_700_000_000_000,
		);
		expect(outcome.matched.map((c) => c.id)).toEqual(["q1"]);
		const record = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		expect(record.clarifications?.[0]).toMatchObject({
			answer: "JSON lines",
			source: "user",
			answeredAt: 1_700_000_000_000,
		});
		expect(readFileSync(statePath.replace(/\.json$/, ".xml"), "utf8")).toContain("JSON lines");
		const dispatch = { unit: "n3", mode: "new" as const, repo: "o/r", branch: "b" };
		expect(buildCloudPrompt(record, dispatch)).toContain("answered: JSON lines");
		expect(() => parseAnswersInput({ answers: {} })).toThrow(/no answers/);
		expect(() => parseAnswersInput({ q1: 3 })).toThrow(/string/);
		const last = JSON.parse(readFileSync(lastPath, "utf8")) as SessionRecord;
		expect(last.clarifications?.[0]?.answer).toBe("JSON lines");
		expect(readFileSync(lastPath, "utf8")).toContain("\t");
		const other = `${JSON.stringify({ sessionId: "other", result: { xml: "stale" } }, null, "\t")}\n`;
		writeFileSync(lastPath, other);
		recordAnswers(statePath, parseAnswersInput({ q1: "JSON lines" }));
		expect(readFileSync(lastPath, "utf8")).toBe(other);
	}, 30000);

	test("answers and tracker refs replace every persisted copy owner-only without touching fixed temp files", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(6));
		const statePath = result.response?.statePath as string;
		const xmlPath = statePath.replace(/\.json$/, ".xml");
		const lastPath = join(stateDir, "last.json");
		const before = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		const refs = {
			linear: {
				n1: {
					id: "real-linear-id",
					identifier: "SPE-901",
					title: "Real linear node",
					url: "https://linear.app/x/issue/SPE-901",
				},
			},
			notion: { task: "https://www.notion.so/real-task", n1: "https://www.notion.so/real-node" },
		};
		for (const path of [statePath, xmlPath])
			writeFileSync(`${path}.tmp`, "another writer's pending data");
		const child = spawnSync(
			process.execPath,
			[
				"-e",
				`
			import { statSync } from "node:fs";
			import { recordAnswers, parseAnswersInput } from ${JSON.stringify(join(import.meta.dir, "grokbot-hitl.ts"))};
			import { recordRefs } from ${JSON.stringify(join(import.meta.dir, "grokbot-track.ts"))};
			process.umask(0o022);
			const paths = ${JSON.stringify([statePath, xmlPath, lastPath])};
			const answer = recordAnswers(paths[0], parseAnswersInput({ response: "confirmed" }), 101);
			const answerModes = paths.map(path => statSync(path).mode & 0o777);
			const refs = recordRefs(paths[0], ${JSON.stringify(refs)}, 102);
			console.log(JSON.stringify({ answer, answerModes, refModes: paths.map(path => statSync(path).mode & 0o777), refs }));
		`,
			],
			{ encoding: "utf8", env: testEnv(root) },
		);
		expect(child.status).toBe(0);
		expect(child.stderr).toBe("");
		const output = JSON.parse(child.stdout) as {
			answer: { matched: Clarification[]; unknownIds: string[]; list: Clarification[] };
			answerModes: number[];
			refModes: number[];
			refs: { tracking: TrackingRefs; todos: string };
		};
		expect(output.answer.matched).toEqual([
			expect.objectContaining({ answer: "confirmed", source: "user", answeredAt: 101 }),
		]);
		if (process.platform !== "win32") {
			expect(output.answerModes).toEqual([0o600, 0o600, 0o600]);
			expect(output.refModes).toEqual([0o600, 0o600, 0o600]);
		}
		expect(output.refs.tracking).toMatchObject({
			status: "partial",
			updatedAt: 102,
			linear: { nodes: refs.linear },
			notion: { taskUrl: refs.notion.task, nodes: { n1: refs.notion.n1 } },
		});
		const saved = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		expect(saved.plan).toEqual(before.plan);
		expect(saved.graph).toEqual(before.graph);
		expect(saved.engine).toBe(before.engine);
		expect(saved.clarifications).toEqual(output.answer.list);
		expect(saved.tracking).toEqual(output.refs.tracking);
		expect(saved.result.xml).toContain("confirmed");
		expect(saved.result.xml).toContain("SPE-901");
		expect(readFileSync(xmlPath, "utf8").trimEnd()).toBe(saved.result.xml);
		expect(JSON.parse(readFileSync(lastPath, "utf8"))).toEqual(saved);
		for (const path of [statePath, xmlPath])
			expect(readFileSync(`${path}.tmp`, "utf8")).toBe("another writer's pending data");
		expect(readdirSync(join(stateDir, "sessions")).sort()).toEqual([
			"s1.json",
			"s1.json.tmp",
			"s1.xml",
			"s1.xml.tmp",
		]);
		expect(
			readdirSync(stateDir).filter((name) => name.endsWith(".lock") || name.endsWith(".tmp")),
		).toEqual([]);
	}, 30000);

	test("answers and refs wait for an independent session mutation and retain concurrent marks", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(6));
		const statePath = result.response?.statePath as string;
		const before = readFileSync(statePath, "utf8");
		const xmlPath = statePath.replace(/\.json$/, ".xml");
		const beforeXml = readFileSync(xmlPath, "utf8");
		const ref = {
			id: "concurrent-id",
			identifier: "SPE-902",
			url: "https://linear.app/x/issue/SPE-902",
			title: "Concurrent tracking",
		};
		const holder = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			import { readSync } from "node:fs";
			import { updateSession } from ${JSON.stringify(join(import.meta.dir, "../claude/state.ts"))};
			updateSession(${JSON.stringify(stateDir)}, "s1", record => {
				process.stdout.write("ready");
				readSync(0, new Uint8Array(1), 0, 1, null);
				return { ...record, engine: "independent-session-mutation" };
			});
		`,
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "pipe", env: testEnv(root) },
		);
		const signal = async (stdout: ReadableStream<Uint8Array>, expected: string) => {
			const reader = stdout.getReader();
			let message = "";
			try {
				while (message.length < expected.length) {
					const chunk = await reader.read();
					if (chunk.done) break;
					message += new TextDecoder().decode(chunk.value);
				}
				expect(message).toBe(expected);
			} finally {
				reader.releaseLock();
			}
		};
		// Observe the real cross-process blocking primitive; do not replace the lock, file I/O or consumers.
		const observeWait = `
			const wait = Atomics.wait;
			let reported = false;
			Atomics.wait = (...args) => {
				if (!reported) { reported = true; process.stdout.write("waiting"); }
				return wait(...args);
			};
		`;
		const workers: Bun.Subprocess<"ignore", "pipe", "pipe">[] = [];
		try {
			await signal(holder.stdout, "ready");
			workers.push(
				...[
					`import { recordAnswers } from ${JSON.stringify(join(import.meta.dir, "grokbot-hitl.ts"))}; ${observeWait} recordAnswers(${JSON.stringify(statePath)}, { answers: { q1: "JSON lines" } }, 201);`,
					`import { recordRefs } from ${JSON.stringify(join(import.meta.dir, "grokbot-track.ts"))}; ${observeWait} recordRefs(${JSON.stringify(statePath)}, { linear: { n1: ${JSON.stringify(ref)} } }, 202);`,
					...["kicked-off", "synced"].map(
						(mark) =>
							`import { main } from ${JSON.stringify(join(import.meta.dir, "../mcp/cli.ts"))}; ${observeWait} process.exit(await main(["session", "mark", "--state", ${JSON.stringify(statePath)}, ${JSON.stringify(mark)}]));`,
					),
				].map((code) =>
					Bun.spawn([process.execPath, "-e", code], {
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
						env: testEnv(root),
					}),
				),
			);
			await Promise.all(workers.map((worker) => signal(worker.stdout, "waiting")));
			expect(readFileSync(statePath, "utf8")).toBe(before);
			expect(readFileSync(xmlPath, "utf8")).toBe(beforeXml);
		} finally {
			holder.stdin.write("go");
			holder.stdin.end();
			await holder.exited;
			await Promise.all(workers.map((worker) => worker.exited));
		}
		expect(holder.exitCode).toBe(0);
		expect(await new Response(holder.stderr).text()).toBe("");
		for (const worker of workers) {
			expect(worker.exitCode).toBe(0);
			expect(await new Response(worker.stderr).text()).toBe("");
		}
		const saved = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		expect(saved.engine).toBe("independent-session-mutation");
		expect(saved.kickedOff).toBe(true);
		expect(saved.synced).toBe(true);
		expect(saved.clarifications?.[0]).toMatchObject({ answer: "JSON lines", answeredAt: 201 });
		expect(saved.tracking?.linear.nodes.n1).toEqual(ref);
		expect(saved.result.xml).toContain("JSON lines");
		expect(saved.result.xml).toContain("SPE-902");
		expect(readFileSync(statePath.replace(/\.json$/, ".xml"), "utf8").trimEnd()).toBe(
			saved.result.xml,
		);
		// Marks intentionally write only the session. Subsequent consumer updates must keep both marks and refresh last.
		recordRefs(statePath, { linear: { n1: ref } }, 202);
		recordAnswers(statePath, { answers: { q1: "JSON lines" } }, 201);
		expect(JSON.parse(readFileSync(join(stateDir, "last.json"), "utf8"))).toEqual(saved);
		expect(existsSync(`${statePath}.lock`)).toBe(false);
		// Explicit budget: the drive plus five spawned lock-waiting workers outrun
		// 15 s under full-suite load on the Bun 1.2 leg (passes alone in ~9 s).
	}, 30000);

	test("answers outlast a 3 s hold of the session lock: both the holder's mutation and the answer survive", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(6));
		const statePath = result.response?.statePath as string;
		// A live helper process holds the session lock past the old 2 s cap (a real hold: the writer's wait is wall-clock).
		const holder = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			import { readSync } from "node:fs";
			import { updateSession } from ${JSON.stringify(join(import.meta.dir, "../claude/state.ts"))};
			updateSession(${JSON.stringify(stateDir)}, "s1", record => {
				process.stdout.write("ready");
				readSync(0, new Uint8Array(1), 0, 1, null);
				return { ...record, engine: "held-for-3s" };
			});
		`,
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "pipe", env: testEnv(root) },
		);
		const reader = holder.stdout.getReader();
		let worker: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
		try {
			let ready = "";
			while (ready.length < "ready".length) {
				const chunk = await reader.read();
				if (chunk.done) break;
				ready += new TextDecoder().decode(chunk.value);
			}
			expect(ready).toBe("ready");
			worker = Bun.spawn(
				[
					process.execPath,
					"-e",
					`import { recordAnswers } from ${JSON.stringify(join(import.meta.dir, "grokbot-hitl.ts"))}; const wait = Atomics.wait; let reported = false; Atomics.wait = (...args) => { if (!reported) { reported = true; process.stdout.write("waiting"); } return wait(...args); }; recordAnswers(${JSON.stringify(statePath)}, { answers: { q1: "after the hold" } }, 401);`,
				],
				{ stdin: "ignore", stdout: "pipe", stderr: "pipe", env: testEnv(root) },
			);
			// The worker reports "waiting" once it is blocked on the lock: only then is "nothing of the answer is on disk" meaningful.
			const workerOut = worker.stdout.getReader();
			const decoder = new TextDecoder();
			const stalled = Promise.withResolvers<never>();
			// Real child process: the 10 s bound only fails a worker that never reports, which fake timers cannot reach.
			const timer = setTimeout(
				() => stalled.reject(new Error("the worker never reported the lock wait")),
				10_000,
			);
			let seen = "";
			try {
				while (!seen.includes("waiting")) {
					const chunk = await Promise.race([workerOut.read(), stalled.promise]);
					if (chunk.done) break;
					seen += decoder.decode(chunk.value);
				}
			} finally {
				clearTimeout(timer);
				workerOut.releaseLock();
			}
			expect(seen).toContain("waiting");
			expect(readFileSync(statePath, "utf8")).not.toContain("after the hold");
		} finally {
			reader.releaseLock();
			holder.stdin.write("go");
			holder.stdin.end();
			await holder.exited;
			if (worker) await worker.exited;
		}
		expect(holder.exitCode).toBe(0);
		expect(worker?.exitCode).toBe(0);
		expect(await new Response(worker?.stderr).text()).toBe("");
		const saved = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		expect(saved.engine).toBe("held-for-3s");
		expect(saved.clarifications?.[0]).toMatchObject({ answer: "after the hold", answeredAt: 401 });
	}, 30_000);

	test("a busy last mirror saves answers and refs but leaves the held copy untouched", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(6));
		const statePath = result.response?.statePath as string;
		const lastPath = join(stateDir, "last.json");
		const before = readFileSync(lastPath, "utf8");
		writeFileSync(`${lastPath}.lock`, String(process.pid));
		try {
			expect(
				recordAnswers(
					statePath,
					{ answers: { q1: "JSON lines" } },
					301,
					undefined,
					virtualLastLock(),
				).warning,
			).toMatch(/could not refresh/);
			const refreshed = recordRefs(
				statePath,
				{ notion: { task: "https://www.notion.so/saved-task" } },
				302,
				undefined,
				virtualLastLock(),
			);
			expect(refreshed.warning).toMatch(/could not refresh/);
			expect(refreshed.tracking.notion.taskUrl).toBe("https://www.notion.so/saved-task");
			const saved = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
			expect(saved.clarifications?.[0]?.answer).toBe("JSON lines");
			expect(saved.tracking?.notion.taskUrl).toBe("https://www.notion.so/saved-task");
			expect(readFileSync(statePath.replace(/\.json$/, ".xml"), "utf8").trimEnd()).toBe(
				saved.result.xml,
			);
			expect(readFileSync(lastPath, "utf8")).toBe(before);
			expect(readFileSync(`${lastPath}.lock`, "utf8")).toBe(String(process.pid));
			expect(existsSync(`${statePath}.lock`)).toBe(false);
		} finally {
			unlinkSync(`${lastPath}.lock`);
		}
	}, 30000);

	test("tracker updates leave nonmatching and unreadable last copies byte-for-byte intact", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const { result } = await drive(stateDir, root, hostModel(6));
		const statePath = result.response?.statePath as string;
		const lastPath = join(stateDir, "last.json");
		for (const last of [
			'{"sessionId":"other","result":{"xml":"other spec"}}\n',
			"unreadable last\n",
		]) {
			writeFileSync(lastPath, last);
			recordRefs(statePath, { notion: { task: "https://www.notion.so/preserved-last" } });
			recordAnswers(statePath, { answers: { q1: "JSON lines" } });
			expect(readFileSync(lastPath, "utf8")).toBe(last);
		}
	}, 30000);

	test("a held last.json lock keeps the current plan in place", () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const record = {
			sessionId: "s1",
			at: 1,
			result: { xml: "<x/>", original: "o", root: "BUILD_PROMPT", source: "llm" },
		} as SessionRecord;
		writeSession(stateDir, record);
		const lastPath = join(stateDir, "last.json");
		const fd = openSync(`${lastPath}.lock`, "wx");
		writeSync(fd, String(process.pid));
		try {
			expect(
				mirrorLast(join(stateDir, "sessions", "s1.json"), { ...record, at: 2 }, virtualLastLock()),
			).toMatch(/could not refresh/);
			expect(JSON.parse(readFileSync(lastPath, "utf8")).at).toBe(1);
			expect(writeSession(stateDir, { ...record, at: 3 }, virtualLastLock())).toMatch(
				/could not refresh/,
			);
			expect(JSON.parse(readFileSync(join(stateDir, "sessions", "s1.json"), "utf8")).at).toBe(3);
			expect(JSON.parse(readFileSync(lastPath, "utf8")).at).toBe(1);
		} finally {
			closeSync(fd);
			unlinkSync(`${lastPath}.lock`);
		}
		mirrorLast(join(stateDir, "sessions", "s1.json"), { ...record, at: 2 });
		expect(JSON.parse(readFileSync(lastPath, "utf8")).at).toBe(2);
		expect(existsSync(`${lastPath}.lock`)).toBe(false);
	});

	test("an aged lock held by a live PID is never reclaimed", () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const record = {
			sessionId: "s1",
			at: 1,
			result: { xml: "<x/>", original: "o", root: "BUILD_PROMPT", source: "llm" },
		} as SessionRecord;
		writeSession(stateDir, record);
		const lastPath = join(stateDir, "last.json");
		const before = readFileSync(lastPath, "utf8");
		writeFileSync(`${lastPath}.lock`, String(process.pid));
		// The holder is alive however old its lock is, so the refresh waits out its whole deadline (a virtual one).
		const old = new Date(Date.now() - 60_000);
		utimesSync(`${lastPath}.lock`, old, old);
		const lockMtime = statSync(`${lastPath}.lock`).mtimeMs;
		try {
			expect(
				mirrorLast(join(stateDir, "sessions", "s1.json"), { ...record, at: 2 }, virtualLastLock()),
			).toMatch(/could not refresh/);
			expect(writeSession(stateDir, { ...record, at: 3 }, virtualLastLock())).toMatch(
				/could not refresh/,
			);
			expect(readFileSync(lastPath, "utf8")).toBe(before);
			expect(readFileSync(`${lastPath}.lock`, "utf8")).toBe(String(process.pid));
			expect(statSync(`${lastPath}.lock`).mtimeMs).toBe(lockMtime);
			expect(JSON.parse(readFileSync(join(stateDir, "sessions", "s1.json"), "utf8")).at).toBe(3);
		} finally {
			unlinkSync(`${lastPath}.lock`);
		}
	});

	test("a fresh empty last.json lock stays held", () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const record = {
			sessionId: "s1",
			at: 1,
			result: { xml: "<x/>", original: "o", root: "BUILD_PROMPT", source: "llm" },
		} as SessionRecord;
		writeSession(stateDir, record);
		const lastPath = join(stateDir, "last.json");
		writeFileSync(`${lastPath}.lock`, "");
		// The empty lock is fresh, so the refresh waits out its whole deadline (a virtual one).
		expect(writeSession(stateDir, { ...record, at: 2 }, virtualLastLock())).toMatch(
			/could not refresh/,
		);
		expect(JSON.parse(readFileSync(lastPath, "utf8")).at).toBe(1);
		expect(readFileSync(`${lastPath}.lock`, "utf8")).toBe("");
		const stale = new Date(Date.now() - 6_000);
		utimesSync(`${lastPath}.lock`, stale, stale);
		expect(writeSession(stateDir, { ...record, at: 4 })).toBeUndefined();
		expect(JSON.parse(readFileSync(lastPath, "utf8")).at).toBe(4);
		expect(existsSync(`${lastPath}.lock`)).toBe(false);
	});

	test("a lock left by a dead planner is reclaimed", () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const record = {
			sessionId: "s1",
			at: 1,
			result: { xml: "<x/>", original: "o", root: "BUILD_PROMPT", source: "llm" },
		} as SessionRecord;
		writeSession(stateDir, record);
		const lastPath = join(stateDir, "last.json");
		const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
		writeFileSync(`${lastPath}.lock`, String(child.pid));
		writeSession(stateDir, { ...record, at: 2 });
		expect(JSON.parse(readFileSync(lastPath, "utf8")).at).toBe(2);
		expect(existsSync(`${lastPath}.lock`)).toBe(false);
		writeFileSync(`${lastPath}.lock`, String(child.pid));
		mirrorLast(join(stateDir, "sessions", "s1.json"), { ...record, at: 3 });
		expect(JSON.parse(readFileSync(lastPath, "utf8")).at).toBe(3);
		expect(existsSync(`${lastPath}.lock`)).toBe(false);
	});
});

describe("grok-bot teach digest and host", () => {
	test("builds a valid TeachDigest from Grok Bot turns", () => {
		const root = tmp();
		const src = join(root, "run.jsonl");
		writeFileSync(
			src,
			[
				JSON.stringify({ role: "user", content: "Fix the flaky fetch test." }),
				JSON.stringify({
					role: "assistant",
					content: "The test raced the mock server; awaiting listen() fixed it.",
				}),
			].join("\n"),
		);
		const digest = grokbotDigest(src, {
			sessionId: "s1",
			cwd: root,
			outcome: "completed",
			now: () => 0,
		});
		expect(digest?.host).toBe("grok-bot");
		expect(digest?.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
		expect(parseDigest(JSON.parse(JSON.stringify(digest)))).toBeDefined();
		writeFileSync(
			src,
			[
				JSON.stringify({ role: "user", content: "Fix it." }),
				JSON.stringify({
					role: "tool",
					name: "Shell",
					input: { command: "bun test" },
					content: "1 fail",
					isError: true,
				}),
				JSON.stringify({
					role: "tool",
					name: "Shell",
					input: { command: "bun test" },
					content: "3 pass",
				}),
			].join("\n"),
		);
		const tools = grokbotDigest(src, { sessionId: "s2", cwd: root });
		expect(tools?.toolCalls).toBe(2);
		expect(
			tools?.turns.filter((t) => t.role === "tool").map((t) => [t.tool, t.isError ?? false]),
		).toEqual([
			["Shell", true],
			["Shell", false],
		]);
		writeFileSync(
			src,
			[
				JSON.stringify({ type: "user", message: { role: "user", content: "Keep the user line." } }),
				JSON.stringify({
					role: "tool",
					name: "Shell",
					input: { command: "bun test" },
					content: "1 fail",
					isError: true,
				}),
			].join("\n"),
		);
		const mixed = grokbotDigest(src, { sessionId: "s3", cwd: root });
		expect(mixed?.toolCalls).toBeGreaterThanOrEqual(1);
		expect(
			mixed?.turns.some((turn) => turn.role === "user" && turn.text === "Keep the user line."),
		).toBe(true);
		writeFileSync(
			src,
			[
				JSON.stringify({ type: "user", message: { role: "user", content: "Fix the fetch." } }),
				JSON.stringify({
					type: "assistant",
					message: {
						role: "assistant",
						content: [
							{ type: "tool_use", id: "tu1", name: "Shell", input: { command: "bun test" } },
						],
					},
				}),
				JSON.stringify({
					type: "user",
					message: {
						role: "user",
						content: [
							{ type: "tool_result", tool_use_id: "tu1", content: "1 fail", is_error: true },
						],
					},
				}),
				JSON.stringify({
					type: "user",
					isMeta: true,
					message: { role: "user", content: "do not do that, do this instead" },
				}),
				JSON.stringify({
					type: "user",
					message: { role: "user", content: "[Request interrupted by user]" },
				}),
			].join("\n"),
		);
		const claude = grokbotDigest(src, { sessionId: "s4", cwd: root, now: () => 0 });
		expect(claude?.outcome).toBe("interrupted");
		expect(
			claude?.turns.some(
				(turn) => turn.role === "tool" && turn.tool === "Shell" && turn.isError === true,
			),
		).toBe(true);
		expect(
			claude?.turns.some(
				(turn) => turn.text.includes("do not") || turn.text.includes("interrupted"),
			),
		).toBe(false);
		expect(
			grokbotDigest(src, { sessionId: "s4", cwd: root, outcome: "completed", now: () => 0 })
				?.outcome,
		).toBe("completed");
	});

	test("teach captures are host grok-bot", async () => {
		const root = tmp();
		const env = {
			...testEnv(root),
			ULTRATHINK_STATE_DIR: join(root, "state"),
			ULTRATHINK_HINDSIGHT: "0",
		} as NodeJS.ProcessEnv;
		const captured = await main(
			[
				"teach",
				"capture",
				"--name",
				"await listen",
				"--body",
				"Await server.listen() before fetch in tests.",
				"--json",
			],
			env,
		);
		expect(captured.text).toContain('"ok"');
		expect(captured.code).toBe(0);
		const listed = await main(["teach", "list", "--json"], env);
		expect(listed.text).toContain('"grok-bot"');
	});

	describe("teach observe distills on the memory chain, never the bot's own model", () => {
		const DIGEST = {
			host: "grok-bot",
			sessionId: "s1",
			cwd: "/work/repo",
			at: "2026-10-02T10:00:00.000Z",
			toolCalls: 4,
			turns: [
				{ role: "user", text: "make the build pass" },
				{ role: "assistant", tool: "Bash", text: "Bash: bun run build" },
				{ role: "tool", tool: "Bash", text: "TS1484: use import type", isError: true },
				{ role: "assistant", tool: "Edit", text: "Edit: src/a.ts" },
				{ role: "tool", tool: "Edit", text: "edited" },
				{ role: "assistant", text: "Fixed." },
			],
		};
		const LESSONS = JSON.stringify({
			lessons: [
				{
					name: "Use import type",
					description: "tsc rejects value imports of types",
					body: "Use `import type` for type-only imports.",
					kind: "pitfall",
					confidence: 0.6,
				},
			],
		});

		/** A state dir holding the inbox digest, a user config that points `claude.bin` at `bin`, and the env to run with. */
		function setup(bin: string): { env: NodeJS.ProcessEnv; state: string; inbox: string } {
			const root = tmp();
			const state = join(root, "state");
			const inboxDir = join(state, "teach", "inbox");
			mkdirSync(inboxDir, { recursive: true });
			const inbox = join(inboxDir, "d1.json");
			writeFileSync(inbox, JSON.stringify(DIGEST));
			mkdirSync(join(root, "xdg", "ultrathink"), { recursive: true });
			writeFileSync(
				join(root, "xdg", "ultrathink", "config.json"),
				JSON.stringify({ claude: { bin, model: "claude-sonnet-5-5" } }),
			);
			const env = {
				...testEnv(root),
				ULTRATHINK_STATE_DIR: state,
				ULTRATHINK_HINDSIGHT: "0",
			} as NodeJS.ProcessEnv;
			return { env, state, inbox };
		}

		test("the pinned Haiku answers and no host journal is consulted or created", async () => {
			const dir = tmp();
			const argvLog = join(dir, "argv.log");
			const bin = join(dir, "claude");
			writeFileSync(
				join(dir, "reply.json"),
				JSON.stringify({ type: "result", is_error: false, result: LESSONS }),
			);
			writeFileSync(
				bin,
				[
					"#!/bin/sh",
					"cat >/dev/null",
					`printf '%s\\n' "$*" >> '${argvLog}'`,
					`cat '${dir}/reply.json'`,
				].join("\n"),
			);
			chmodSync(bin, 0o755);
			const { env, state, inbox } = setup(bin);
			const result = await main(["teach", "observe", "--file", inbox, "--json"], env);
			expect(result.code).toBe(0);
			expect(result.text).not.toContain("needsModel");
			const body = JSON.parse(result.text) as { captured: unknown[]; skipped?: string };
			expect(body.skipped).toBeUndefined();
			expect(body.captured).toHaveLength(1);
			const argv = readFileSync(argvLog, "utf8").trim().split(/\s+/);
			expect(argv[argv.indexOf("--model") + 1]).toBe("claude-haiku-5-5");
			expect(existsSync(journalDir(state, "teach"))).toBe(false);
		});

		test("with no usable engine the report is skipped with its reason and never asks the bot for a model", async () => {
			const { env, state, inbox } = setup(join(tmp(), "no-such-claude"));
			const result = await main(["teach", "observe", "--file", inbox, "--json"], env);
			expect(result.code).toBe(0);
			expect(result.text).not.toContain("needsModel");
			const body = JSON.parse(result.text) as { skipped?: string; detail?: string };
			expect(body.skipped).toBe("distiller failed");
			expect(typeof body.detail).toBe("string");
			expect(existsSync(journalDir(state, "teach"))).toBe(false);
		});
	});
});

describe("grok-bot skills status and status lines", () => {
	test("reports in-sync, drift and not-installed without writing", () => {
		const root = tmp();
		const staged = join(root, "staged");
		const installed = join(root, "installed");
		for (const [dir, name, body] of [
			[staged, "a", "x"],
			[staged, "b", "y"],
			[staged, "c", "z"],
			[installed, "a", "x"],
			[installed, "b", "changed"],
		] as const) {
			mkdirSync(join(dir, name), { recursive: true });
			writeFileSync(join(dir, name, "SKILL.md"), body);
		}
		const report = skillsStatus(staged, installed);
		expect(report.skills.map((s) => [s.name, s.state])).toEqual([
			["a", "in-sync"],
			["b", "drift"],
			["c", "not-installed"],
		]);
		expect(existsSync(join(installed, "c"))).toBe(false);
	});

	test("replaces the Grok CLI lines in ctl status", () => {
		const text =
			"Prompt Uplift on\nGrok: grok-build-0.1 · transport http\nSuperGrok OAuth: not logged in (run grok login)\nGraph of Thought on";
		expect(grokbotStatusLines(text)).toBe(
			"Prompt Uplift on\nGrok CLI: not used (grok-bot host: Desk Lead answers every planner request)\nGraph of Thought on",
		);
		expect(grokbotStatusLines("HITL on")).toBe("HITL on");
	});
});

describe("grok-bot graph_register payload", () => {
	type Registered = {
		nodes: Array<Record<string, unknown>>;
		steps: Array<Record<string, unknown>>;
		edges?: Array<Record<string, unknown>>;
	};
	const keys = (o: Record<string, unknown>): string[] => Object.keys(o).sort();

	async function plannedAndTracked(): Promise<SessionRecord> {
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(5));
		return kickoff(result.response?.statePath as string);
	}

	test("carries graph id, Notion task and surface; nodes, steps and edges only on request", async () => {
		const root = tmp();
		const { result } = await drive(join(root, "state"), root, hostModel(5));
		const statePath = result.response?.statePath as string;
		const pre = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
		expect(graphRegisterPayload(pre)).toEqual(
			expect.objectContaining({ graph_id: pre.plan?.graphId, surface: "grok-bot" }),
		);
		expect(graphRegisterPayload(pre).notion_task_page).toBeUndefined();
		const after = await kickoff(statePath);
		const bare = graphRegisterPayload(after);
		expect(bare.notion_task_page).toBe(after.tracking?.notion.taskUrl);
		expect(bare.nodes).toBeUndefined();
		expect(bare.steps).toBeUndefined();
		expect(bare.edges).toBeUndefined();
		const full = graphRegisterPayload(after, { withNodes: true }) as unknown as Registered;
		expect(full.nodes).toHaveLength(6);
		expect(full.steps).toHaveLength(30);
	}, 30000);

	test("sends only the fields the Substrate schema accepts; dropped fields never appear", async () => {
		const after = await plannedAndTracked();
		const payload = graphRegisterPayload(after, { withNodes: true });
		for (const key of Object.keys(payload))
			expect([
				"graph_id",
				"notion_task_page",
				"repo",
				"branch",
				"surface",
				"status",
				"pr_url",
				"nodes",
				"steps",
				"edges",
			]).toContain(key);
		const full = payload as unknown as Registered;
		// Planning is no Linear workflow state, so no state is sent rather than a coerced one.
		expect(full.nodes[0]).toEqual({
			node_id: "n1",
			linear_issue_id: expect.any(String),
			linear_identifier: expect.stringMatching(/^SPE-/),
			notion_page: expect.any(String),
		});
		expect(full.steps[0]).toEqual({
			node_id: "n1",
			step: 1,
			linear_sub_issue_id: expect.any(String),
			notion_page: expect.any(String),
		});
		for (const node of full.nodes) {
			expect(node).not.toHaveProperty("linear_url");
			expect(keys(node)).toEqual([
				"linear_identifier",
				"linear_issue_id",
				"node_id",
				"notion_page",
			]);
		}
		for (const step of full.steps) {
			expect(step).not.toHaveProperty("linear_url");
			expect(step).not.toHaveProperty("linear_identifier");
			expect(keys(step)).toEqual(["linear_sub_issue_id", "node_id", "notion_page", "step"]);
		}
		expect(payload).not.toHaveProperty("pr_url");
	}, 30000);

	test("dependsOn becomes requires edges from each dependent to each dependency (diamond)", async () => {
		const after = await plannedAndTracked();
		const full = graphRegisterPayload(after, { withNodes: true }) as unknown as Registered;
		expect(full.edges).toEqual([
			{ from_node: "n2", to_node: "n1", kind: "requires" },
			{ from_node: "n3", to_node: "n1", kind: "requires" },
			{ from_node: "n4", to_node: "n2", kind: "requires" },
			{ from_node: "n4", to_node: "n3", kind: "requires" },
			{ from_node: "n5", to_node: "n4", kind: "requires" },
			{ from_node: "n6", to_node: "n5", kind: "requires" },
		]);
	}, 30000);

	test("edges skip unknown, self and repeated dependencies and are absent without a graph", async () => {
		const after = await plannedAndTracked();
		const odd = structuredClone(after);
		if (!odd.graph) throw new Error("fixture has no graph");
		odd.graph.nodes = odd.graph.nodes.map((n) =>
			n.id === "n2" ? { ...n, dependsOn: ["n1", "n1", "n2", "n99"] } : { ...n, dependsOn: [] },
		);
		const edges = (graphRegisterPayload(odd, { withNodes: true }) as unknown as Registered).edges;
		expect(edges).toEqual([{ from_node: "n2", to_node: "n1", kind: "requires" }]);
		const bare = structuredClone(after);
		delete bare.graph;
		expect(graphRegisterPayload(bare, { withNodes: true })).not.toHaveProperty("edges");
	}, 30000);

	test("a task status is never a node state: nodes and steps carry no state, and the task status is sent unchanged", async () => {
		const after = await plannedAndTracked();
		for (const status of ["Done", "In Progress", "Implementing", "Todo", "Cancelled", ""]) {
			const copy = structuredClone(after);
			if (!copy.plan) throw new Error("fixture has no plan");
			copy.plan.task.status = status;
			const payload = graphRegisterPayload(copy, { withNodes: true });
			expect(payload.status).toBe(status || undefined);
			const registered = payload as unknown as Registered;
			expect(registered.nodes.length).toBeGreaterThan(0);
			expect(registered.nodes.some((n) => "state" in n)).toBe(false);
			expect(registered.steps.some((s) => "state" in s)).toBe(false);
		}
	}, 30000);

	test("surface is always a Substrate surface: a host that is none maps, an absent one defaults to grok-bot", async () => {
		const after = await plannedAndTracked();
		expect(graphRegisterPayload(after).surface).toBe("grok-bot");
		expect(graphRegisterPayload(after, { surface: "omp" }).surface).toBe("omp");
		expect(graphRegisterPayload(after, { surface: "prime-agent" }).surface).toBe("pi");
		expect(graphRegisterPayload(after, { surface: "no-such-host" }).surface).toBe("claude-code");
	}, 30000);
});

describe("grok-bot unreadable inputs and debounce timers", () => {
	test("an unreadable meta.json refuses the plan instead of reading as absent", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const dir = journalDir(stateDir, "s1");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "meta.json"), "{not json");
		await expect(
			runGrokbotPlan({
				sessionId: "s1",
				prompt:
					"Build a Rust service that mirrors S3 buckets into a local cache with retries and metrics.",
				cwd: root,
				stateDir,
				env: testEnv(root),
				debounceMs: 5,
			}),
		).rejects.toThrow();
		expect(readFileSync(join(dir, "meta.json"), "utf8")).toBe("{not json");
	});

	test("an unreadable transcript is reported as unreadable; a missing one is an empty conversation", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const seen: Array<string | undefined> = [];
		const plan = (async (request: { transcript_path?: string }) => {
			seen.push(request.transcript_path);
			return { context: "", skipped: "transcript test" };
		}) as unknown as typeof planPrompt;
		const base = { cwd: root, stateDir, env: testEnv(root), debounceMs: 5, plan };
		const unreadable = await runGrokbotPlan({
			...base,
			sessionId: "s-dir",
			prompt: PROMPT,
			transcriptPath: root,
		});
		expect(unreadable.transcript).toBe("unreadable");
		const missing = await runGrokbotPlan({
			...base,
			sessionId: "s-missing",
			prompt: PROMPT,
			transcriptPath: join(root, "absent.jsonl"),
		});
		expect(missing.transcript).toBeUndefined();
		expect(seen).toHaveLength(2);
		expect(readFileSync(seen[0] as string, "utf8")).toBe("");
		expect(readFileSync(seen[1] as string, "utf8")).toBe("");
	});

	test("the debounce timer is cleared when the run settles without its abort firing", async () => {
		const root = tmp();
		const scheduled: object[] = [];
		const cleared: unknown[] = [];
		const timers = {
			setTimeout: () => {
				const handle = {};
				scheduled.push(handle);
				return handle;
			},
			clearTimeout: (handle: unknown) => {
				cleared.push(handle);
			},
		};
		const plan = (async (
			_request: unknown,
			_env: unknown,
			deps: {
				selectEngine: () => Promise<{
					complete: (system: string, user: string, signal?: AbortSignal) => Promise<string>;
				}>;
			},
		) => {
			const engine = await deps.selectEngine();
			// An already-cancelled signal: the request is journalled and its timer scheduled, but the abort never fires.
			await engine
				.complete("a planner stage this host does not recognise", "payload", AbortSignal.abort())
				.catch(() => undefined);
			return { context: "", skipped: "timer test" };
		}) as unknown as typeof planPrompt;
		const result = await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir: join(root, "state"),
			env: testEnv(root),
			plan,
			timers,
		});
		expect(result.status).toBe("needs-model");
		expect(scheduled).toHaveLength(1);
		expect(cleared).toHaveLength(1);
		expect(cleared[0]).toBe(scheduled[0]);
	});

	test("a corrupt pending or replaced request is refused as unreadable instead of throwing", () => {
		const root = tmp();
		const dir = journalDir(join(root, "state"), "s1");
		const key = "0123456789abcdef0123456789abcdef";
		mkdirSync(join(dir, "pending"), { recursive: true });
		writeFileSync(join(dir, "pending", `${key}.json`), "{not json");
		expect(storeAnswer(dir, key, CLARIFY)).toEqual({
			ok: false,
			errors: [`pending request ${key} is unreadable`],
		});
		rmSync(join(dir, "pending", `${key}.json`));
		mkdirSync(join(dir, "requests"), { recursive: true });
		writeFileSync(join(dir, "requests", `${key}.json`), "{not json");
		expect(storeAnswer(dir, key, CLARIFY, { replace: true })).toEqual({
			ok: false,
			errors: [`pending request ${key} is unreadable`],
		});
		expect(existsSync(join(dir, "answers"))).toBe(false);
	});
});

describe("grok-bot check-error persistence (invalid_plan fix)", () => {
	test("an invalid verdict persists check errors in the meta; a later planned verdict clears them", async () => {
		const root = tmp();
		const stateDir = join(root, "state");
		const recordPath = join(root, "record.json");
		const node = (id: string, steps: number) => ({
			id,
			title: `Node ${id}`,
			kind: "generate",
			question: "What is built?",
			thinking: Array.from(
				{ length: steps },
				(_, i) => `${i + 1}. Step ${i + 1} of the rationale, stated plainly.`,
			).join("\n"),
			conclusion: "Build the thing.",
			dependsOn: [],
		});
		const writeRecord = (steps: number) =>
			writeFileSync(
				recordPath,
				JSON.stringify({
					sessionId: "s1",
					prompt: PROMPT,
					kind: "BUILD",
					result: { xml: "", original: PROMPT, root: "BUILD_PROMPT", source: "llm" },
					graph: {
						goal: "Ship it",
						nodes:
							steps === 0
								? []
								: ["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8"].map((id) => node(id, steps)),
					},
					degraded: [],
				}),
			);
		const planStub = (async () => ({
			statePath: recordPath,
			specPath: recordPath.replace(/\.json$/, ".xml"),
		})) as unknown as typeof planPrompt;
		writeRecord(0);
		const invalid = await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir,
			env: testEnv(root),
			plan: planStub,
			replan: true,
		});
		expect(invalid.status).toBe("invalid");
		const dir = journalDir(stateDir, "s1");
		expect(readMeta(dir)?.checkErrors).toEqual(["graph has 0 nodes"]);
		expect(readMeta(dir)?.checkStepsPerNode).toEqual({});
		writeRecord(5);
		const planned = await runGrokbotPlan({
			sessionId: "s1",
			prompt: PROMPT,
			cwd: root,
			stateDir,
			env: testEnv(root),
			plan: planStub,
			replan: true,
		});
		expect(planned.status).toBe("planned");
		expect(readMeta(dir)?.checkErrors).toBeUndefined();
		expect(readMeta(dir)?.checkStepsPerNode).toBeUndefined();
	});
});
