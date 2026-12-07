// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { createHash } from "node:crypto";
import { type TrainReport, trainSection } from "../completion-report.ts";
import { buildLoopTransitionEvent, type EnvelopeEvent } from "../pstack/envelope.ts";
import { compileGraph, type CompileGraphInput } from "../think/compile.ts";
import type { NodeKind, ThoughtNode } from "../think/types.ts";
import {
	type AuditRecord,
	attemptPhase,
	confirmShip,
	deriveLifecycle,
	type PhaseLifecycle,
	type PhaseLoopState,
	type PhaseName,
	recordAudit,
	type RuntimeConnectedCheck,
} from "./phase-loop.ts";
import { buildCloseout, type CiVerdictReceipt, type Closeout } from "./train-proof.ts";

/**
 * The self-hosting capstone (UT-10): this program closes through the
 * machinery it built. The program's execution record (its ten phases,
 * their PRs and CI verdicts) is data in this module; from it, the
 * program's own tools produce the closeout:
 *
 * - UT-2's compiler compiles the record as a graph (waves, critical
 *   path) - the run as a graph, levelled by the program's leveller.
 * - The reference FSM walks that graph's lifecycle (Discuss, Plan,
 *   Execute, Verify, Ship) through the real transition functions, and
 *   UT-6's builder emits every lifecycle transition as an F1 envelope
 *   event, validated against the local mirror of the fabric parser:
 *   the run's own trace, in the fabric's shape.
 * - UT-8's train format produces the closeout over the run's real CI
 *   receipts, and the walk's ship confirmation presents that closeout
 *   as its train proof, assessed by UT-8's train-proof precondition
 *   in the loop itself.
 * - The completion report's train section is generated from the walk:
 *   with no citation presented it reads dry-run (computed and
 *   recorded, nothing submitted), inclusion not-cited, and never
 *   blocks. That is the exact state: Substrate's SB-6 has shipped the
 *   joint anchor machinery, but the first real devnet submit is the
 *   owner's authorisation (bus item sb6-first-train-submit, issue
 *   SPE-45268), unanswered at this strike, and this closeout is not a
 *   leaf of SB-6's dry-run root, whose claude-ultrathink leaf was a
 *   closeout shape struck before any program had closed.
 *
 * Nothing here submits, signs, or reads a key. The production intake
 * of this closeout is operator-run (Substrate's train-run.ts) and has
 * not been performed; the filing is this artefact and the tracking
 * record on SPE-45211.
 */

/** The contributing project's name in the train, as SB-6's intake declares it. */
export const PROGRAM_PROJECT = "claude-ultrathink";

/**
 * The milestone name in the train record, as SB-6's intake declares it
 * (the siblings' real closeouts and the dry-run leaf set use this
 * string). Written with an escape so the source line carries no long
 * dash for the prose gate; the value is the declared string itself.
 */
export const PROGRAM_MILESTONE = "FSM Program \u2014 Loop Contract";

/** The git tree hash of origin/main at UT-8's merge (234f4fb6): the shipped state UT-1..UT-9 produced. */
export const PROGRAM_TREE_HASH = "310805e3a4539e1d1c7624521cf77c4e3ad48ea7";

/** The instant this closeout is struck, recorded as data so the artefact regenerates byte-identically. */
export const PROGRAM_CLOSEOUT_AT = "2026-12-07T02:15:00.000Z";

/** The graph id the program's own run is traced under. */
export const PROGRAM_GRAPH_ID = "fsm-program-loop-contract";

/** The correlation id the run's envelope events carry. */
export const PROGRAM_TRACE_ID = "fsm-program:loop-contract";

/** One phase of the program as executed: the record the closeout is built from. */
export interface ProgramPhaseRecord {
	readonly id: string;
	readonly issue: string;
	readonly title: string;
	readonly kind: NodeKind;
	/** Internal dependencies only (the UPLIFT's depends-on, restricted to UT nodes). Sibling dependencies are named in the steps. */
	readonly dependsOn: readonly string[];
	/** What the phase shipped, in its own summary's terms. Two or more per phase: the compiler folds thinner nodes. */
	readonly steps: readonly string[];
	/** The phase's PR number; absent for UT-10, whose PR is the filing act (receipted by tracking, not by this record). */
	readonly pr?: number;
	/** The phase PR's merge commit; absent for UT-10. */
	readonly mergeCommit?: string;
	/** The merge instant (gh, UTC); absent for UT-10. */
	readonly mergedAt?: string;
	/** The phase PR's final CI verdict, as every phase record in the RUNLOG states it; absent for UT-10. */
	readonly ci?: string;
	readonly note?: string;
}

/**
 * The program's execution record. PR head SHAs live in
 * PROGRAM_CI_RECEIPTS; merge commits and instants were read live from
 * gh and git at strike time and are recorded here as the run's facts.
 */
export const PROGRAM_PHASES: readonly ProgramPhaseRecord[] = [
	{
		id: "UT-1",
		issue: "SPE-45160",
		title: "FSM schema v3: precondition registry proven, guard catalogue published",
		kind: "decompose",
		dependsOn: [],
		steps: [
			"Guard catalogue artefact generated from the live registry, digest-pinned with a drift test",
			"v2 invariants re-proven under schema v3; the v2 to v3 migration proven lossless on a production-shaped fixture",
		],
		pr: 415,
		mergeCommit: "9b7cbc75261aedf445b2c82f5ded6b92f8bd7ec0",
		mergedAt: "2026-12-06T18:15:27Z",
		ci: "18 pass / 0 fail",
	},
	{
		id: "UT-2",
		issue: "SPE-45161",
		title: "Graph compilation against history: templates and distribution estimates",
		kind: "aggregate",
		dependsOn: ["UT-1"],
		steps: [
			"Local-history interface: templates extracted from shipped graphs only, matched exact or near",
			"Critical path estimated from loop-clock duration distributions (p50/p90); history cites and estimates, never re-levells",
		],
		pr: 420,
		mergeCommit: "18c898ebdc2423e48e664ed9d5efccd603996b60",
		mergedAt: "2026-12-06T20:53:00Z",
		ci: "18 pass / 0 fail",
		note: "Substrate SB-7 (the cross-project corpus) had not landed; the interface and the local source are the deliverable, the dependency named on SPE-45161.",
	},
	{
		id: "UT-3",
		issue: "SPE-45166",
		title: "Contract authorship tooling: the contract generated from the FSM, CI drift check",
		kind: "generate",
		dependsOn: ["UT-1"],
		steps: [
			"buildLoopContract generates the F1 contract from the live FSM code and throws rather than publish a contract that disagrees with the code",
			"F3 conformance corpus seeded: 130 generated walks, each executed against the reference FSM at build time",
			"CI drift check rebuilds every contract artefact and byte-compares",
		],
		pr: 416,
		mergeCommit: "1f08bd65c681d7dedc69d97cdc8eb430b5492efa",
		mergedAt: "2026-12-06T18:57:21Z",
		ci: "18 pass / 0 fail",
	},
	{
		id: "UT-4",
		issue: "SPE-45170",
		title: "Dual-plane recall at uplift with per-plane provenance",
		kind: "synthesize",
		dependsOn: [],
		steps: [
			"Recall consumes the dual-plane reach contract-first: the plane stamp read from the brief surface, closed-set validated",
			"Per-plane provenance ordered by recall function; degradation named per function, never guessed",
		],
		pr: 419,
		mergeCommit: "c45ab6d84e8e555521f720d89888be44f563a68c",
		mergedAt: "2026-12-06T20:10:45Z",
		ci: "18 pass / 0 fail",
		note: "Consumes Substrate SB-2 (PR #273). Substrate does not stamp the brief surface yet, so production briefs read unreported until it does; the consumer is fixture-proven in both directions.",
	},
	{
		id: "UT-5",
		issue: "SPE-45175",
		title: "HTIL bus reference client: shape fingerprints, inheritance, burn order",
		kind: "generate",
		dependsOn: [],
		steps: [
			"Bus shape fingerprint implemented byte-for-byte against SB-4's published algorithm, conformance vectors pinned in tests",
			"Ask, answer and queue client fail-open over the gateway; inheritance proposed from prior bus answers by fingerprint, high-impact classes refused without a lookup",
		],
		pr: 421,
		mergeCommit: "971d74983426afee3660acc0a036b4a1a81cd01e",
		mergedAt: "2026-12-06T21:25:39Z",
		ci: "18 pass / 0 fail",
		note: "Built against Substrate SB-4 as landed (PR #275). The operator-confirmation leg completes when the operator answers a real bus question (the UPLIFT's hitl-at-completion default).",
	},
	{
		id: "UT-6",
		issue: "SPE-45180",
		title: "Workbooks in the contract envelope: guard citations, envelope events",
		kind: "generate",
		dependsOn: ["UT-1", "UT-3"],
		steps: [
			"Workbook steps cite F1 guards by catalogue name; uncited workbooks compile byte-identically",
			"Step and loop transitions built as F1 envelope events and validated against the local mirror of the fabric parser",
		],
		pr: 422,
		mergeCommit: "177b866ed8a269761085f872072ee5d4053fc764",
		mergedAt: "2026-12-06T22:05:17Z",
		ci: "18 pass / 0 fail",
	},
	{
		id: "UT-7",
		issue: "SPE-45185",
		title: "Resume-by-trace: reconciliation against the assembled trace",
		kind: "refine",
		dependsOn: [],
		steps: [
			"Resume reconciles the local record against the assembled trace (the SB-5 contract); only envelope seq-space entries reconcile",
			"Drift raises a non-blocking bus clarification under a stable id; the local record always governs",
		],
		pr: 423,
		mergeCommit: "c70f65d7f8ab895bdc39709bec9dfa198f24efcd",
		mergedAt: "2026-12-06T22:41:31Z",
		ci: "18 pass / 0 fail",
		note: "Built against SB-5's contract read first-hand from the sibling branch; the live path switch is the named follow-up on SPE-45185.",
	},
	{
		id: "UT-8",
		issue: "SPE-45193",
		title: "Ship proofs in the train format: closeout hash, citation, ship gate",
		kind: "critique",
		dependsOn: [],
		steps: [
			"Closeout hash in the train format over project, milestone, tree hash and CI verdict hash",
			"Train-proof precondition on ship confirmation: a failed verification refuses, a recorded override closes with its reason, a dry run never blocks",
		],
		pr: 424,
		mergeCommit: "234f4fb6566968a05a044ef5e37b4439f672ca8a",
		mergedAt: "2026-12-06T23:26:49Z",
		ci: "18 pass / 0 fail",
		note: "Shipped to the gate: the machinery merged; the live leg is the train context in this artefact.",
	},
	{
		id: "UT-9",
		issue: "SPE-45200",
		title: "FSM-driven token economics: budgets as registry guards",
		kind: "critique",
		dependsOn: ["UT-1"],
		steps: [
			"Budget gate routed through the precondition registry (BUDGET_BLOCKED and BUDGET_SCOPE_CUT)",
			"Budget exits declared: an extension must raise the ledger budget; a scope-cut refuses the node's Execute permanently in the loop",
		],
		pr: 417,
		mergeCommit: "eb58d7d90811acf513858747303c5525392bdf22",
		mergedAt: "2026-12-06T19:37:39Z",
		ci: "18 pass / 0 fail",
		note: "Known limitation, disclosed at ship time: one budget entry per node per loop record; entry generations are the follow-up on SPE-45205.",
	},
	{
		id: "UT-10",
		issue: "SPE-45211",
		title: "Self-hosting capstone: the program closes through its own machinery",
		kind: "aggregate",
		dependsOn: ["UT-1", "UT-2", "UT-3", "UT-4", "UT-5", "UT-6", "UT-7", "UT-8", "UT-9"],
		steps: [
			"The program's execution record compiled as a graph and its lifecycle walked through the reference FSM",
			"Closeout built in the train format and presented at the walk's ship confirmation; the report generated from the walk's trace",
		],
		note: "The filing act: this phase's own PR is receipted by its tracking (SPE-45211 and the Notion page), not by this record - the SB-10 precedent the siblings set.",
	},
];

/**
 * The CI receipts the closeout's verdict hash reads: one per shipped
 * phase PR, verdict fields only. Head SHAs read live from gh at strike
 * time. UT-10's own PR is absent by the same filing-act discipline as
 * the record above.
 */
export const PROGRAM_CI_RECEIPTS: readonly CiVerdictReceipt[] = [
	{
		number: 415,
		state: "MERGED",
		headSha: "a5f5c702aa2f5ec1da35441ebdc9f22bae79acef",
		checks: "passing",
	},
	{
		number: 416,
		state: "MERGED",
		headSha: "a04df491d545865c7a79628be0a1aefc467982ca",
		checks: "passing",
	},
	{
		number: 417,
		state: "MERGED",
		headSha: "4f470a1feba058a2f656677e824f147cbaf6e41f",
		checks: "passing",
	},
	{
		number: 419,
		state: "MERGED",
		headSha: "bdfbc446ac156452fdad54fb07cdd74b011e8445",
		checks: "passing",
	},
	{
		number: 420,
		state: "MERGED",
		headSha: "0d92ed20af47c001feec07096b234f7ba8da4a07",
		checks: "passing",
	},
	{
		number: 421,
		state: "MERGED",
		headSha: "4c09a864a8f6f285f3d4a8af097c5bc177896359",
		checks: "passing",
	},
	{
		number: 422,
		state: "MERGED",
		headSha: "f531c3fe2562d49bc90e349137cbd81a62268d35",
		checks: "passing",
	},
	{
		number: 423,
		state: "MERGED",
		headSha: "03b44d1bb98b08c2fffaa80df110a05f075b1049",
		checks: "passing",
	},
	{
		number: 424,
		state: "MERGED",
		headSha: "79765d506499c56b72dafb792b5f41f50bbab6dd",
		checks: "passing",
	},
];

/** The program's record as a think graph: the input UT-2's compiler reads. */
export function programGraph(): CompileGraphInput {
	const nodes = PROGRAM_PHASES.map((phase) => ({
		id: phase.id,
		title: phase.title,
		kind: phase.kind,
		question: `What does ${phase.id} ship?`,
		dependsOn: [...phase.dependsOn],
		steps: [...phase.steps],
	}));
	return {
		graph: {
			goal: "Close the Loop Contract FSM program by running its own machinery over its own run.",
			nodes: nodes as ThoughtNode[],
		},
	};
}

/** This program's closeout in the train format (UT-8), over its real CI receipts. */
export function buildProgramCloseout(): Closeout {
	return buildCloseout({
		project: PROGRAM_PROJECT,
		milestone: PROGRAM_MILESTONE,
		treeHash: PROGRAM_TREE_HASH,
		ciReceipts: PROGRAM_CI_RECEIPTS,
	});
}

/** One recorded phase-loop transition, as carried on the loop state's bounded ring. */
type ProgramTransition = NonNullable<PhaseLoopState["transitions"]>[number];

const CONNECTED: RuntimeConnectedCheck = () => true;
const WALK_RUNTIME_ID = "ut-10-program-closeout";
const WALK_AUDIT_ID = "ut-10-program-audit";

/** The walk's result: the ship outcome, the final lifecycle, and every record the loop kept. */
export interface ProgramWalk {
	readonly shipAccepted: boolean;
	readonly shipStarts: number;
	readonly refusals: readonly string[];
	readonly finalLifecycle: PhaseLifecycle;
	/** The train-proof precondition's recorded outcome on the shipped state, when the close committed one. */
	readonly trainProofOutcome?: { readonly ok: boolean };
	/** Every transition record on the final state's ring, in recorded order. */
	readonly transitions: readonly ProgramTransition[];
}

/**
 * Walks the program graph's lifecycle through the real FSM: an audit
 * citing the closeout hash as its evidence reference, the four phase
 * attempts with the loop's usual evidence inputs, and a ship
 * confirmation presenting the program's own train proof (the closeout,
 * no citation). The walk is a closeout replay struck at
 * PROGRAM_CLOSEOUT_AT: every transition is recorded at that instant,
 * and the phases' real instants stand in the execution record. The
 * runtime is this module's own; a caller running the walk twice in one
 * process must reset the loop state first (the test discipline).
 */
export function runProgramWalk(closeout: Closeout): ProgramWalk {
	const audit: AuditRecord = {
		id: WALK_AUDIT_ID,
		kind: "audit",
		result: "pass",
		recordedAt: PROGRAM_CLOSEOUT_AT,
		evidenceRef: closeout.closeoutHash,
	};
	recordAudit(WALK_RUNTIME_ID, audit);
	const ready = { completeUpliftCount: 1, unansweredBlockingClarifications: 0, nodeId: "program" };
	for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as PhaseName[]) {
		attemptPhase(
			WALK_RUNTIME_ID,
			{
				phase,
				...ready,
				...(phase === "Execute" ? { verificationCommand: "bun run test" } : {}),
				...(phase === "Verify" ? { testRunId: "fsm-program-ci-pr-415-424" } : {}),
			},
			CONNECTED,
			undefined,
			{ at: PROGRAM_CLOSEOUT_AT, traceId: PROGRAM_TRACE_ID },
		);
	}
	const outcome = confirmShip(
		WALK_RUNTIME_ID,
		{ afterVerify: true, audit, auditId: audit.id },
		CONNECTED,
		undefined,
		{ at: PROGRAM_CLOSEOUT_AT, trainProof: { closeout } },
	);
	const state = outcome.state;
	return {
		shipAccepted: outcome.accepted,
		shipStarts: state.shipStarts,
		refusals: outcome.refusals,
		finalLifecycle: deriveLifecycle(state),
		...(state.preconditionOutcomes?.["train-proof"]
			? { trainProofOutcome: state.preconditionOutcomes["train-proof"] }
			: {}),
		transitions: state.transitions ?? [],
	};
}

/** The run's trace: the walk's lifecycle transitions as F1 envelope events, plus what the ring held besides. */
export interface ProgramTrace {
	readonly graphId: string;
	readonly traceId: string;
	readonly basis: string;
	readonly finalLifecycle: PhaseLifecycle;
	readonly shipAccepted: boolean;
	readonly audit: { readonly id: string; readonly evidenceRef: string };
	/** Any ring record that is not a phase transition, named so nothing the ring held is dropped silently. Empty for this walk: the audit write stands in the ledger, not on the ring. */
	readonly nonTransitionRecords: readonly string[];
	readonly events: readonly EnvelopeEvent[];
}

/** The envelope phase a recorded lifecycle event names; undefined for records that are not phase transitions. */
function envelopePhaseFor(event: string): string | undefined {
	const attempt = /^attempt\(([A-Za-z]+)\)$/.exec(event);
	if (attempt) return attempt[1] as string;
	if (event === "confirmShip") return "Ship";
	return undefined;
}

/**
 * Builds the run's trace from the walk: every lifecycle transition on
 * the ring becomes an envelope event through UT-6's builder (which
 * validates against the local mirror of the fabric parser). A refused
 * build throws: the artefact never publishes a trace the fabric would
 * refuse. The audit write is not a phase transition and the envelope's
 * closed phase set has no audit phase, so it is cited in the trace
 * header, never emitted as an event. (The audit write stands in the
 * loop's ledger, not on the transitions ring: this walk's ring held
 * exactly the five lifecycle transitions.)
 */
export function buildProgramTrace(walk: ProgramWalk, closeout: Closeout): ProgramTrace {
	const events: EnvelopeEvent[] = [];
	const nonTransitionRecords: string[] = [];
	for (const record of walk.transitions) {
		const phase = envelopePhaseFor(record.event);
		if (phase === undefined) {
			nonTransitionRecords.push(record.event);
			continue;
		}
		const built = buildLoopTransitionEvent(record, {
			graphId: PROGRAM_GRAPH_ID,
			nodeId: "program",
			phase,
			correlationId: PROGRAM_TRACE_ID,
			seq: events.length,
		});
		if (!built.ok) {
			throw new Error(`program trace: the fabric mirror refused a transition: ${built.reason}`);
		}
		events.push(built.event);
	}
	return {
		graphId: PROGRAM_GRAPH_ID,
		traceId: PROGRAM_TRACE_ID,
		basis:
			"Closeout replay: the program graph's lifecycle walked through the reference FSM at the strike instant; the phases' real merge instants stand in the execution record. The events are the walk's recorded transitions in the F1 envelope (UT-6), each validated against the local mirror of the fabric parser. Registration of this graph in Substrate's registry (SB-1) and the five-layer assembly of this trace (SB-5) are fabric-side acts over these events and have not been performed from here.",
		finalLifecycle: walk.finalLifecycle,
		shipAccepted: walk.shipAccepted,
		audit: { id: WALK_AUDIT_ID, evidenceRef: closeout.closeoutHash },
		nonTransitionRecords,
		events,
	};
}

/** The published program closeout artefact: the record, the compiled graph, the trace, the closeout, the report, the train context. */
export interface ProgramCloseoutArtefact {
	readonly contract: "loop-contract";
	readonly artefact: "program-closeout";
	readonly version: 1;
	readonly project: string;
	readonly milestone: string;
	readonly struckAt: string;
	readonly phases: readonly ProgramPhaseRecord[];
	readonly runGraph: {
		readonly waves: readonly {
			readonly wave: number;
			readonly parallel: boolean;
			readonly ids: readonly string[];
		}[];
		readonly criticalPath: readonly string[];
		readonly criticalPathDetails: readonly {
			readonly id: string;
			readonly hours: number;
			readonly source: string;
		}[];
		readonly makespanHours: number;
		readonly annotations: readonly unknown[];
	};
	readonly runTrace: ProgramTrace;
	readonly closeout: Closeout;
	readonly report: { readonly train: TrainReport };
	readonly trainContext: {
		readonly sb6: string;
		readonly dryRun: {
			readonly runId: string;
			readonly jointRoot: string;
			readonly hourlyRoot: string;
			readonly submitted: false;
			readonly stored: false;
			readonly leafForThisProject: { readonly hash: string; readonly basis: string };
			readonly note: string;
		};
		readonly gate: {
			readonly questionId: string;
			readonly issue: string;
			readonly state: string;
			readonly default: string;
			readonly note: string;
		};
		readonly siblingCloseouts: readonly {
			readonly project: string;
			readonly closeoutHash: string | null;
			readonly filed: string;
		}[];
	};
	readonly intake: { readonly state: string; readonly detail: string };
	/** sha256 of the JSON of every field above except this one (the corpus pattern). */
	readonly digest: string;
}

/**
 * Builds the program closeout artefact from the execution record:
 * compiles the run as a graph, walks it through the FSM, builds the
 * trace from the walk, and generates the report's train section from
 * the closeout. Pure over the record and the loop: same record, same
 * artefact. Throws rather than publish a closeout whose walk the FSM
 * refused or whose trace the fabric mirror rejected.
 */
export function buildProgramCloseoutArtefact(): ProgramCloseoutArtefact {
	const closeout = buildProgramCloseout();
	const compiled = compileGraph(programGraph());
	const walk = runProgramWalk(closeout);
	if (!walk.shipAccepted) {
		throw new Error(
			`program closeout: the walk's ship confirmation was refused: ${walk.refusals.join("; ")}`,
		);
	}
	const trace = buildProgramTrace(walk, closeout);
	const body = {
		contract: "loop-contract" as const,
		artefact: "program-closeout" as const,
		version: 1 as const,
		project: PROGRAM_PROJECT,
		milestone: PROGRAM_MILESTONE,
		struckAt: PROGRAM_CLOSEOUT_AT,
		phases: PROGRAM_PHASES,
		runGraph: {
			waves: compiled.waves.map((wave) => ({
				wave: wave.wave,
				parallel: wave.parallel,
				ids: [...wave.ids],
			})),
			criticalPath: [...compiled.criticalPath],
			criticalPathDetails: compiled.criticalPathDetails.map((step) => ({
				id: step.id,
				hours: step.hours,
				source: step.source,
			})),
			makespanHours: compiled.makespan,
			annotations: [...compiled.annotations],
		},
		runTrace: trace,
		closeout,
		report: { train: trainSection(closeout) },
		trainContext: {
			sb6: "Substrate SB-6 (PR #283) shipped the joint anchor machinery: closeout intake in this format with recompute-verified hashes, the joint Merkle construction under this repo's parity-walk convention, and per-project citations served by the train_citation read tool. Its runs carry submitted: false, always.",
			dryRun: {
				runId: "fsm-loop-contract-dry-run",
				jointRoot: "9064ac1fe1490b81fb0d77fc09efc7b3856691d31f5b53735d8d1b1959ab6067",
				hourlyRoot: "5f45d38dc4da611035788264aa99eca66ea50424ea4bdf56b09455252b920cbf",
				submitted: false as const,
				stored: false as const,
				leafForThisProject: {
					hash: "d4cfc7002e591b15bab2622008568cf1833ab36643cb8d6f043345bc4ed75b3e",
					basis: "closeout shape",
				},
				note: "The dry run was built over the four programs' closeout shapes before any program had closed. Its claude-ultrathink leaf is a shape, not this closeout: this closeout is not a leaf of that root and no inclusion is claimed for it. The citation state of this closeout is dry-run (not cited), exactly as the report's train section states.",
			},
			gate: {
				questionId: "sb6-first-train-submit",
				issue: "SPE-45268",
				state: "unanswered",
				default: "Defer",
				note: "The first real Solana devnet submit of a train joint root is the owner's authorisation, carried since Prompt 4C's T3 gate and filed as a bus item with its evidence pack by Substrate's SB-10. It has been asked and not answered. Nothing in this program has signed, submitted, or read a key.",
			},
			siblingCloseouts: [
				{
					project: "agent-substrate",
					closeoutHash: "b292f96132c36102bddb7ee8756cc0cdf10c5b647580fb585fa29fa595b5ba2c",
					filed: "its repo, .planning/fsm-loop-contract/phases/SB-10/substrate-closeout.json",
				},
				{
					project: "agent-swarm",
					closeoutHash: "ae17a7593e93d33b5796e40ac6e8b7cd968166856cd338ee2887d8a13fd43d04",
					filed: "its repo, .runs/fsm-program/SCORECARD.json (SW-10)",
				},
				{
					project: "agent-realm",
					closeoutHash: null,
					filed:
						"no closeout record found in agent-realm's tree at strike time; its leaf is outstanding",
				},
			],
		},
		intake: {
			state: "computed-and-filed",
			detail:
				"Filed as contracts/loop-contract/program-closeout.json in this repo and as a comment on SPE-45211. The production intake is operator-run (Substrate train-run.ts intake) and has not been performed.",
		},
	};
	const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	return { ...body, digest };
}

/**
 * The committed artefact's file text: the artefact as JSON with every
 * non-ASCII character escaped. Parsed values are byte-exact (the train
 * milestone keeps its long dash as data); the file text stays ASCII so
 * the prose gate does not fire on a data value. The generator, the
 * drift check and the drift test all render through this function.
 */
export function renderProgramCloseoutArtefact(
	artefact: ProgramCloseoutArtefact = buildProgramCloseoutArtefact(),
): string {
	const text = JSON.stringify(artefact, null, "\t");
	const escaped = text.replace(/[^\x00-\x7F]/g, (ch) => {
		return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
	});
	return `${escaped}\n`;
}
