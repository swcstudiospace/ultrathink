// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Continuum conformance + proof driver for the Ultrathink adapter (Wave 3).
 * Run with bun:  bun run scripts/continuum-scenario.ts
 *
 * Drives real U1 phase loops (production API + fileStore on a TEMP
 * stateDir) with the continuum adapter enabled, so the phase-loop hooks
 * mirror transitions into the Databend ledger + JetStream flow. Where a
 * conformance shape has no U1 trigger (fabricated/empty LAND refs,
 * post-land attempts, checkpoint-while-gated, gate reject, blocked,
 * verify completion short of ship close), the adapter is driven directly
 * and the log entry says so (`via: "adapter-direct"`).
 *
 * Writes two drive logs (JSON): continuum-scenario-drive.json and
 * continuum-proof-drive.json under $CONTINUUM_LOG_DIR (default ./continuum-logs).
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	attemptPhase,
	checkpointPhaseLoop,
	confirmShip,
	open,
	recordAudit,
	resetPhaseLoopStateForTests,
	resolve,
	restorePhaseLoop,
	type AuditRecord,
	type PhaseName,
} from "../src/workflow/phase-loop.ts";
import { fileStore } from "../src/workflow/phase-loop-store.ts";
import {
	initContinuumAdapter,
	mirrorBlocked,
	mirrorCheckpoint,
	mirrorEvent,
	mirrorHtilReject,
	mirrorPhaseComplete,
	mirrorPhaseStart,
	mirrorRestore,
	type MirrorResult,
} from "../src/workflow/continuum-adapter.ts";

process.env.CONTINUUM_ADAPTER = process.env.CONTINUUM_ADAPTER ?? "on";

const runid = new Date()
	.toISOString()
	.replace(/[-:.TZ]/g, "")
	.slice(0, 14);
const graphConf = `w3-ultra-conf-${runid}`;
const graphProof = `w3-ultra-proof-${runid}`;
const logDir = process.env.CONTINUUM_LOG_DIR ?? join(process.cwd(), "continuum-logs");
mkdirSync(logDir, { recursive: true });

const stateDir = mkdtempSync(join(tmpdir(), "w3-ultra-scenario-"));
initContinuumAdapter(stateDir);
const store = fileStore(join(stateDir, "phase-loop"));
const CONNECTED = () => true;
const READY = { completeUpliftCount: 1, unansweredBlockingClarifications: 0 };
const at = () => new Date().toISOString();

interface LogEntry {
	graph: string;
	runtime: string;
	node?: string;
	event: string;
	via: string;
	accepted?: boolean;
	refused?: boolean;
	why?: string;
	seq?: number;
	toState?: string;
	expectRefusal?: boolean;
	ok?: boolean;
}

function logMirror(
	entries: LogEntry[],
	graph: string,
	runtime: string,
	result: MirrorResult,
	via: string,
	expectRefusal = false,
): void {
	entries.push({
		graph,
		runtime,
		node: result.nodeId,
		event: result.event,
		via,
		refused: result.refused,
		...(result.why ? { why: result.why } : {}),
		...(result.seq !== undefined ? { seq: result.seq } : {}),
		...(result.toState ? { toState: result.toState } : {}),
		...(expectRefusal ? { expectRefusal: true, ok: result.refused } : { ok: !result.refused }),
	});
}

function attempt(entries: LogEntry[], graph: string, runtime: string, phase: PhaseName): void {
	const outcome = attemptPhase(
		runtime,
		{
			phase,
			...READY,
			verificationCommand: "bun test",
			testRunId: `test-${runtime}`,
			allowAbsentVerificationCommand: true,
			allowAbsentTestRunId: true,
		},
		CONNECTED,
		store,
		{ at: at() },
	);
	entries.push({
		graph,
		runtime,
		event: `attempt(${phase})`,
		via: "phase-loop",
		accepted: outcome.accepted,
		...(outcome.accepted ? {} : { why: outcome.refusals.join("; ") }),
		ok: outcome.accepted,
	});
	if (!outcome.accepted)
		throw new Error(`attempt(${phase}) refused for ${runtime}: ${outcome.refusals.join("; ")}`);
}

function shipClose(entries: LogEntry[], graph: string, runtime: string): void {
	const audit: AuditRecord = {
		id: `audit-${runtime}`,
		kind: "audit",
		result: "pass",
		recordedAt: at(),
		evidenceRef: `ev-${runtime}`,
	};
	recordAudit(runtime, audit, store, { at: at() });
	const outcome = confirmShip(
		runtime,
		{ afterVerify: true, audit, auditId: audit.id, evidenceRef: audit.evidenceRef },
		CONNECTED,
		store,
		{ at: at() },
	);
	entries.push({
		graph,
		runtime,
		event: "confirmShip",
		via: "phase-loop",
		accepted: outcome.accepted,
		...(outcome.accepted ? {} : { why: outcome.refusals.join("; ") }),
		ok: outcome.accepted,
	});
	if (!outcome.accepted)
		throw new Error(`confirmShip refused for ${runtime}: ${outcome.refusals.join("; ")}`);
}

function htilOpen(entries: LogEntry[], graph: string, runtime: string, id: string): void {
	const outcome = open(runtime, { id, owner: "ove" }, store, {}, { at: at() });
	entries.push({
		graph,
		runtime,
		event: `open(HTIL ${id})`,
		via: "phase-loop",
		accepted: outcome.accepted,
		ok: outcome.accepted,
	});
	if (!outcome.accepted)
		throw new Error(`open HTIL refused for ${runtime}: ${outcome.refusals.join("; ")}`);
}

function htilResolve(entries: LogEntry[], graph: string, runtime: string, id: string): void {
	const outcome = resolve(
		runtime,
		id,
		{ state: "done", evidenceId: `ev-${id}`, resolvedBy: "ove", resolvedAt: at() },
		store,
		{ at: at() },
	);
	entries.push({
		graph,
		runtime,
		event: `resolve(HTIL ${id})`,
		via: "phase-loop",
		accepted: outcome.accepted,
		ok: outcome.accepted,
	});
	if (!outcome.accepted)
		throw new Error(`resolve HTIL refused for ${runtime}: ${outcome.refusals.join("; ")}`);
}

function finalStates(graph: string): { node: string; state: string; transitions: number }[] {
	const home = homedir();
	const pass = readFileSync(
		process.env.CONTINUUM_PASS_FILE ?? join(home, ".continuum/databend-omega.pass"),
		"utf8",
	).trim();
	const bendsql = process.env.CONTINUUM_BENDSQL ?? "bendsql";
	const run = (q: string) =>
		execFileSync(bendsql, [`--query=SET ROLE omega_plane; USE kanbanos_bridge; ${q}`], {
			encoding: "utf8",
			env: {
				...process.env,
				BENDSQL_DSN: `databend://omega_prime:${pass}@127.0.0.1:18000/default?sslmode=disable`,
			},
		}).trim();
	const snaps = run(
		`SELECT node_id, state FROM continuum_snapshots WHERE graph_id = '${graph}' ORDER BY node_id`,
	);
	const counts = run(
		`SELECT node_id, count() FROM continuum_transitions WHERE graph_id = '${graph}' GROUP BY node_id ORDER BY node_id`,
	);
	const countBy = new Map(
		counts
			? counts.split("\n").map((l) => {
					const [n, c] = l.split("\t");
					return [n, Number(c)] as const;
				})
			: [],
	);
	return snaps
		? snaps.split("\n").map((l) => {
				const [node = "", state = ""] = l.split("\t");
				return { node, state, transitions: countBy.get(node) ?? 0 };
			})
		: [];
}

// ---------- Conformance graph ----------
// One writer per node (SPEC §4.5): the four runtimes cannot share one
// graph's phase nodes, so runtime A drives the named conf graph
// (CONTINUUM_GRAPH override) and B/C/D keep the default ut-<runtimeId>
// graphs. Role node ids in the drive log carry their full graph prefix.
const graphB = "ut-w3b";
const graphC = "ut-w3c";
const graphD = "ut-w3d";
process.env.CONTINUUM_GRAPH = graphConf;
resetPhaseLoopStateForTests();
const conf: LogEntry[] = [];
const shipNode = `${graphConf}/ship`;

// guard: runtime A — Discuss..Verify via the real loop, then ship-guard shapes.
for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as PhaseName[])
	attempt(conf, graphConf, "w3a", phase);
logMirror(
	conf,
	graphConf,
	"w3a",
	mirrorEvent(shipNode, { type: "LAND", at: at(), evidenceRef: "" }),
	"adapter-direct",
	true,
);
logMirror(
	conf,
	graphConf,
	"w3a",
	mirrorEvent(shipNode, {
		type: "LAND",
		at: at(),
		evidenceRef: `ledger://receipts/rcpt-${graphConf}-fabricated`,
	}),
	"adapter-direct",
	true,
);
shipClose(conf, graphConf, "w3a");
logMirror(
	conf,
	graphConf,
	"w3a",
	mirrorEvent(shipNode, { type: "ACTIVATE", at: at() }),
	"adapter-direct",
	true,
);
logMirror(
	conf,
	graphConf,
	"w3a",
	mirrorEvent(shipNode, { type: "RESUME", at: at() }),
	"adapter-direct",
	true,
);

// holds: runtime B — Execute gated, held out of the gate, resumed to the gate, approved, landed.
delete process.env.CONTINUUM_GRAPH;
for (const phase of ["Discuss", "Plan", "Execute"] as PhaseName[])
	attempt(conf, graphB, "w3b", phase);
htilOpen(conf, graphB, "w3b", "htil-b-1");
logMirror(
	conf,
	graphB,
	"w3b",
	mirrorCheckpoint("w3b", "Execute", "checkpoint pause while gated"),
	"adapter-direct",
);
logMirror(conf, graphB, "w3b", mirrorRestore("w3b", "Execute"), "adapter-direct");
htilResolve(conf, graphB, "w3b", "htil-b-1");
attempt(conf, graphB, "w3b", "Verify");

// block: runtime C — Plan blocked (adapter-direct BLOCK; the real
// stale-pointer path needs a pinned graph pointer and is not cheaply
// reproducible here), resumed, then landed by advancing the loop.
for (const phase of ["Discuss", "Plan"] as PhaseName[]) attempt(conf, graphC, "w3c", phase);
logMirror(
	conf,
	graphC,
	"w3c",
	mirrorBlocked("w3c", "Plan", "stale graph pointer on resume"),
	"adapter-direct",
);
logMirror(conf, graphC, "w3c", mirrorRestore("w3c", "Plan"), "adapter-direct");
attempt(conf, graphC, "w3c", "Execute");

// repropose: runtime D — Verify gated, gate rejected to held, reproposed,
// re-activated, then landed (adapter-direct completion: U1 completes Verify
// only through confirmShip, which would close the whole loop).
for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as PhaseName[])
	attempt(conf, graphD, "w3d", phase);
htilOpen(conf, graphD, "w3d", "htil-d-1");
logMirror(
	conf,
	graphD,
	"w3d",
	mirrorHtilReject(
		"w3d",
		"Verify",
		{ id: "htil-d-1", owner: "ove", state: "deferred", decisionId: "decision-d-1" },
		"HTIL htil-d-1 deferred — gate rejected",
	),
	"adapter-direct",
);
logMirror(
	conf,
	graphD,
	"w3d",
	mirrorEvent(`${graphD}/verify`, {
		type: "REPROPOSE",
		at: at(),
		note: "gate rejected — repropose",
	}),
	"adapter-direct",
);
logMirror(conf, graphD, "w3d", mirrorPhaseStart("w3d", "Verify"), "adapter-direct");
logMirror(
	conf,
	graphD,
	"w3d",
	mirrorPhaseComplete(
		"w3d",
		"Verify",
		`runtime w3d phase Verify completed after repropose; scenario ${graphConf}`,
	),
	"adapter-direct",
);

const confStates = [graphConf, graphB, graphC, graphD].flatMap((g) => finalStates(g));
writeFileSync(
	join(logDir, "ultrathink-scenario-drive.json"),
	JSON.stringify(
		{ runid, graph: graphConf, stateDir, entries: conf, finalStates: confStates },
		null,
		1,
	),
);

// ---------- Proof graph ----------
process.env.CONTINUUM_GRAPH = graphProof;
resetPhaseLoopStateForTests();
const proof: LogEntry[] = [];

// P: one full runtime Discuss->Ship, HTIL gate on Execute, checkpoint on Plan.
attempt(proof, graphProof, "w3p", "Discuss");
attempt(proof, graphProof, "w3p", "Plan");
checkpointPhaseLoop(store, "w3p", "pause", at());
proof.push({
	graph: graphProof,
	runtime: "w3p",
	event: "checkpointPhaseLoop(pause)",
	via: "phase-loop",
	ok: true,
});
const restored = restorePhaseLoop(store, "w3p");
proof.push({
	graph: graphProof,
	runtime: "w3p",
	event: "restorePhaseLoop",
	via: "phase-loop",
	accepted: restored.restored,
	ok: restored.restored,
});
attempt(proof, graphProof, "w3p", "Execute");
htilOpen(proof, graphProof, "w3p", "htil-p-1");
htilResolve(proof, graphProof, "w3p", "htil-p-1");
attempt(proof, graphProof, "w3p", "Verify");
shipClose(proof, graphProof, "w3p");

// G: left gated (HTIL open on Execute). Own graph (one writer per node).
delete process.env.CONTINUUM_GRAPH;
for (const phase of ["Discuss", "Plan", "Execute"] as PhaseName[])
	attempt(proof, "ut-w3g", "w3g", phase);
htilOpen(proof, "ut-w3g", "w3g", "htil-g-1");

// H: left held (checkpoint-paused on Plan). Own graph.
for (const phase of ["Discuss", "Plan"] as PhaseName[]) attempt(proof, "ut-w3h", "w3h", phase);
checkpointPhaseLoop(store, "w3h", "pause", at());
proof.push({
	graph: "ut-w3h",
	runtime: "w3h",
	event: "checkpointPhaseLoop(pause)",
	via: "phase-loop",
	ok: true,
});

const proofStates = [graphProof, "ut-w3g", "ut-w3h"].flatMap((g) => finalStates(g));
writeFileSync(
	join(logDir, "ultrathink-proof-drive.json"),
	JSON.stringify(
		{ runid, graph: graphProof, stateDir, entries: proof, finalStates: proofStates },
		null,
		1,
	),
);

console.log(
	JSON.stringify(
		{
			runid,
			graphConf,
			graphProof,
			stateDir,
			confEntries: conf.length,
			proofEntries: proof.length,
			confStates,
			proofStates,
		},
		null,
		1,
	),
);
