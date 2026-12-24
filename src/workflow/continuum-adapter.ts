// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Continuum adapter for the U1 phase loop (Graph Phase Continuum upgrade,
 * Wave 3). Mirrors phase-loop transitions into the estate continuum: one
 * kernel node per phase (`<graph>/<phase-lowercase>`), driven with the
 * kernel driver discipline (SPEC §6): send the event to the node's XState
 * actor -> if the machine's history did not grow it is a refusal (recorded
 * locally, never mirrored) -> for LAND, resolve the evidence ref against
 * `continuum_receipts` BEFORE touching the actor -> insert one
 * `continuum_transitions` row -> publish to JetStream subject
 * `continuum.machine.<node_id>` -> persist the `continuum_snapshots` row.
 *
 * Strangler seam: the adapter is entirely no-op unless env
 * `CONTINUUM_ADAPTER` is set to a value other than off/0/false, so
 * production behaviour is unchanged by default. Mirror failures NEVER
 * throw into the phase loop: they are appended to
 * `<stateDir>/continuum-outbox.jsonl` and warned on the console;
 * the next run replays them when the adapter first initialises.
 *
 * The adapter dual-writes NEW transitions only. Existing phase-loop
 * records are never backfilled or migrated by this module.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { AuditRecord, ClosedBy, HtilEntry, PhaseLoopState, PhaseName } from "./phase-loop.ts";

/** Kernel event vocabulary (SPEC §3). */
export type ContinuumEvent =
	| { type: "ACTIVATE"; at: string }
	| { type: "GATE"; at: string; question: string }
	| { type: "GATE_APPROVE"; at: string; note?: string }
	| { type: "GATE_REJECT"; at: string; reason: string }
	| { type: "LAND"; at: string; evidenceRef: string }
	| { type: "HOLD"; at: string; reason: string }
	| { type: "BLOCK"; at: string; reason: string }
	| { type: "RESUME"; at: string }
	| { type: "REPROPOSE"; at: string; note?: string };

export interface MirrorResult {
	nodeId: string;
	event: string;
	refused: boolean;
	/** Why a refusal happened (machine refusal or unresolved evidence). */
	why?: string;
	/** Ledger seq (= machine history length) when the transition mirrored. */
	seq?: number;
	toState?: string;
}

interface HistoryRecord {
	from: string;
	to: string;
	event: string;
	at: string;
	note?: string;
	origin?: string;
}

interface ActorLike {
	send(event: ContinuumEvent): void;
	getSnapshot(): {
		value: unknown;
		context: {
			history: HistoryRecord[];
			gateQuestion?: string;
			holdReason?: string;
			holdOrigin?: string;
		};
	};
	getPersistedSnapshot(): unknown;
}

interface KernelModule {
	phaseStateMachine: unknown;
	KERNEL_VERSION: string;
	PHASE_MACHINE_VERSION: string;
	createActor: (
		machine: unknown,
		options: { input?: unknown; snapshot?: unknown },
	) => ActorLike & { start(): ActorLike };
}

const now = (): string => new Date().toISOString();
// Backslashes first, then quotes; a NUL (which no argv may carry) is written as its escape.
const esc = (value: string): string =>
	value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replaceAll("\0", "\\0");
/** The graph a node belongs to: the part before the first slash. */
const graphOf = (nodeId: string): string => nodeId.split("/")[0] ?? nodeId;

/** Whether the adapter is switched on by env (strangler seam). */
export function continuumEnabled(env: Record<string, string | undefined> = process.env): boolean {
	const raw = env.CONTINUUM_ADAPTER;
	if (raw === undefined) return false;
	return !["off", "0", "false", "no", ""].includes(raw.trim().toLowerCase());
}

/** Graph id for a runtime: CONTINUUM_GRAPH override, else `ut-<runtimeId>`. */
export function deriveGraphId(
	runtimeId: string,
	env: Record<string, string | undefined> = process.env,
): string {
	const override = env.CONTINUUM_GRAPH?.trim();
	return override ? override : `ut-${runtimeId}`;
}

/** Node segment for a phase: lowercase phase name plus optional rework suffix. */
export function phaseNodeName(phase: PhaseName, rework?: number): string {
	return rework === undefined ? phase.toLowerCase() : `${phase.toLowerCase()}-r${rework}`;
}

/** Full node id `<graph>/<phase-lowercase>` (rework nodes carry `-r<n>`). */
export function deriveNodeId(graphId: string, phase: PhaseName, rework?: number): string {
	return `${graphId}/${phaseNodeName(phase, rework)}`;
}

/** Receipt id seeded for a phase completion (or, with kind "ship", a ship close). */
export function receiptIdFor(runtimeId: string, phase: PhaseName, kind?: "ship"): string {
	return `rcpt-ut-${runtimeId}-${phase.toLowerCase()}${kind === "ship" ? "-ship" : ""}`;
}

/** The phase a record is currently in: the last visited phase, if any. */
export function currentPhaseOf(state: PhaseLoopState): PhaseName | undefined {
	return state.phaseOrder[state.phaseOrder.length - 1];
}

interface AdapterConfig {
	stateDir: string;
	bendsql: string;
	passFile: string;
	python: string;
	natsUrl: string;
	publishScript: string;
}

let config: AdapterConfig | undefined;
let kernel: KernelModule | undefined;
let kernelLoadError: string | undefined;
const actors = new Map<string, ActorLike>();
const registeredGraphs = new Set<string>();
const reworkCounts = new Map<string, number>();

function defaultConfig(stateDir?: string): AdapterConfig {
	const env = process.env;
	const home = homedir();
	return {
		stateDir: stateDir ?? env.CONTINUUM_STATEDIR ?? join(tmpdir(), "ultrathink-continuum"),
		bendsql: env.CONTINUUM_BENDSQL ?? "bendsql",
		passFile: env.CONTINUUM_PASS_FILE ?? join(home, ".continuum/databend-omega.pass"),
		python: env.CONTINUUM_PYTHON ?? "python3",
		natsUrl: env.CONTINUUM_NATS_URL ?? "nats://127.0.0.1:4422",
		publishScript: join(dirname(fileURLToPath(import.meta.url)), "continuum-publish.py"),
	};
}

/**
 * Initialise the adapter (idempotent). Safe to call when disabled: it then
 * stays a no-op. `stateDir` is the phase-loop state dir; the outbox lives
 * at `<stateDir>/continuum-outbox.jsonl`.
 */
export function initContinuumAdapter(stateDir?: string): boolean {
	if (!continuumEnabled()) return false;
	const first = config === undefined;
	config = defaultConfig(stateDir);
	// Replay mirrors an earlier run queued; once per process keeps a down plane cheap.
	if (first) {
		try {
			flushOutbox();
		} catch (error) {
			console.warn(
				`[continuum-adapter] outbox replay failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return true;
}

/** Whether init has run with the adapter enabled. */
function continuumReady(): boolean {
	return config !== undefined && continuumEnabled();
}

// Loaded only when the mirror is on: xstate is an optional dependency and the adapter is off by default.
function loadKernel(): KernelModule {
	if (kernel) return kernel;
	if (kernelLoadError) throw new Error(kernelLoadError);
	try {
		const req = createRequire(import.meta.url);
		const index = req("./continuum/index.ts") as {
			phaseStateMachine: unknown;
			KERNEL_VERSION: string;
			PHASE_MACHINE_VERSION: string;
		};
		const xstate = req("xstate") as {
			createActor: KernelModule["createActor"];
		};
		kernel = { ...index, createActor: xstate.createActor };
		return kernel;
	} catch (error) {
		kernelLoadError = `continuum kernel load failed: ${error instanceof Error ? error.message : String(error)}`;
		throw new Error(kernelLoadError);
	}
}

function dsn(cfg: AdapterConfig): string {
	const pass = readFileSync(cfg.passFile, "utf8").trim();
	return `databend://omega_prime:${pass}@127.0.0.1:18000/default?sslmode=disable`;
}

// The DSN carries the password, so it goes in the environment: an argv is readable by every local user.
function sql(cfg: AdapterConfig, query: string): string {
	return execFileSync(
		cfg.bendsql,
		[`--query=SET ROLE omega_plane; USE kanbanos_bridge; ${query}`],
		{
			encoding: "utf8",
			env: { ...process.env, BENDSQL_DSN: dsn(cfg) },
		},
	);
}

function sqlRows(cfg: AdapterConfig, query: string): string[][] {
	const out = sql(cfg, query).trim();
	return out ? out.split("\n").map((line) => line.split("\t")) : [];
}

/** bendsql CSV-unquoting for a single raw field (kernel driver DF-064 shape). */
function unquoteField(raw: string): string {
	return raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw;
}

function publish(cfg: AdapterConfig, subject: string, payload: unknown): string {
	// A private directory: a fixed name in the shared temp directory could be pre-planted by another user.
	const dir = mkdtempSync(join(tmpdir(), "continuum-ut-pub-"));
	try {
		const file = join(dir, "payload.json");
		writeFileSync(file, JSON.stringify(payload));
		return execFileSync(cfg.python, [cfg.publishScript, subject, file], {
			encoding: "utf8",
			env: { ...process.env, CONTINUUM_NATS_URL: cfg.natsUrl },
		}).trim();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function outboxPath(cfg: AdapterConfig): string {
	return join(cfg.stateDir, "continuum-outbox.jsonl");
}

function toOutbox(cfg: AdapterConfig, op: string, args: unknown, error: unknown): void {
	const line = JSON.stringify({
		at: now(),
		op,
		args,
		error: error instanceof Error ? error.message : String(error),
	});
	try {
		appendFileSync(outboxPath(cfg), `${line}\n`);
	} catch {
		// The outbox itself is best-effort; the warning below still fires.
	}
	console.warn(`[continuum-adapter] ${op} failed, queued to outbox: ${line}`);
}

/** Run one mirror op; on failure queue it in the outbox instead of throwing. */
function guarded<T>(op: string, args: unknown, run: () => T): T | undefined {
	const cfg = config ?? defaultConfig();
	try {
		return run();
	} catch (error) {
		toOutbox(cfg, op, args, error);
		return undefined;
	}
}

function ensureGraph(cfg: AdapterConfig, graphId: string): void {
	if (registeredGraphs.has(graphId)) return;
	const k = loadKernel();
	const existing = sqlRows(
		cfg,
		`SELECT graph_id FROM continuum_graphs WHERE graph_id = '${esc(graphId)}'`,
	);
	if (!existing.length) {
		sql(
			cfg,
			`INSERT INTO continuum_graphs (graph_id, title, owner, kernel_version, machine_version, created_at) VALUES ('${esc(graphId)}', '${esc(`ultrathink ${graphId}`)}', 'ultrathink', '${esc(k.KERNEL_VERSION)}', '${esc(k.PHASE_MACHINE_VERSION)}', '${now()}')`,
		);
	}
	registeredGraphs.add(graphId);
}

function restoreOrCreateActor(cfg: AdapterConfig, nodeId: string): ActorLike {
	const cached = actors.get(nodeId);
	if (cached) return cached;
	const k = loadKernel();
	const rows = sqlRows(
		cfg,
		`SELECT snapshot FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`,
	);
	let actor: ActorLike;
	if (rows.length) {
		const raw = unquoteField((rows[0] as string[]).join("\t"));
		actor = k.createActor(k.phaseStateMachine, { snapshot: JSON.parse(raw) }).start();
	} else {
		actor = k
			.createActor(k.phaseStateMachine, {
				input: { nodeId, title: nodeId, owner: "ultrathink" },
			})
			.start();
	}
	actors.set(nodeId, actor);
	return actor;
}

function persistSnapshot(cfg: AdapterConfig, actor: ActorLike, nodeId: string): void {
	const k = loadKernel();
	const snap = actor.getSnapshot();
	const ctx = snap.context;
	sql(cfg, `DELETE FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`);
	sql(
		cfg,
		`INSERT INTO continuum_snapshots (node_id, graph_id, state, gate_question, hold_reason, hold_origin, snapshot, kernel_version, saved_at) VALUES ('${esc(nodeId)}', '${esc(graphOf(nodeId))}', '${esc(String(snap.value))}', '${esc(ctx.gateQuestion ?? "")}', '${esc(ctx.holdReason ?? "")}', '${esc(ctx.holdOrigin ?? "")}', '${esc(JSON.stringify(actor.getPersistedSnapshot()))}', '${esc(`${k.KERNEL_VERSION}/${k.PHASE_MACHINE_VERSION}`)}', '${now()}')`,
	);
}

/** Guard §4.1: a LAND ref resolves only against a real continuum_receipts row. */
function resolveEvidence(cfg: AdapterConfig, ref: string | undefined): boolean {
	if (!ref) return false;
	const match = /^ledger:\/\/receipts\/(.+)$/.exec(ref);
	if (!match) return false;
	const rows = sqlRows(
		cfg,
		`SELECT receipt_id FROM continuum_receipts WHERE receipt_id = '${esc(match[1] as string)}'`,
	);
	return rows.length > 0;
}

/** Seed (replace) one evidence receipt row. */
function seedReceipt(id: string, tool: string, outcome: string, detail: string): void {
	if (!continuumReady()) return;
	const cfg = config as AdapterConfig;
	guarded("seedReceipt", { id, tool, outcome, detail }, () => {
		sql(cfg, `DELETE FROM continuum_receipts WHERE receipt_id = '${esc(id)}'`);
		sql(
			cfg,
			`INSERT INTO continuum_receipts (receipt_id, ts, correlation_id, caller, tool, outcome, detail) VALUES ('${esc(id)}', '${now()}', '', 'ultrathink-continuum-adapter', '${esc(tool)}', '${esc(outcome)}', '${esc(detail)}')`,
		);
	});
}

/**
 * The driver discipline for one node (SPEC §6). Never throws: a machine
 * refusal or an unresolved LAND ref returns `{ refused: true, why }` and
 * mirrors nothing; an infrastructure failure is queued to the outbox and
 * reported as a refusal with the error as its reason.
 */
export function mirrorEvent(nodeId: string, event: ContinuumEvent): MirrorResult {
	const base: MirrorResult = { nodeId, event: event.type, refused: true };
	if (!continuumReady()) return { ...base, why: "continuum adapter disabled or not initialised" };
	const cfg = config as AdapterConfig;
	const result = guarded("mirrorEvent", { nodeId, event }, (): MirrorResult => {
		ensureGraph(cfg, graphOf(nodeId));
		// LAND evidence resolves BEFORE the actor is touched (guard §4.1).
		if (event.type === "LAND" && !resolveEvidence(cfg, event.evidenceRef)) {
			return { ...base, why: `evidence ref does not resolve: ${event.evidenceRef || "(empty)"}` };
		}
		const actor = restoreOrCreateActor(cfg, nodeId);
		const before = actor.getSnapshot().context.history.length;
		actor.send(event);
		const history = actor.getSnapshot().context.history;
		if (history.length === before) {
			return {
				...base,
				why: `machine refused ${event.type} in state ${String(actor.getSnapshot().value)}`,
			};
		}
		const rec = history[history.length - 1] as HistoryRecord;
		const origin = rec.origin ?? "";
		const evidenceRef = rec.event === "LAND" && event.type === "LAND" ? event.evidenceRef : "";
		sql(
			cfg,
			`INSERT INTO continuum_transitions (node_id, graph_id, seq, from_state, to_state, event, origin_state, evidence_ref, at, note) VALUES ('${esc(nodeId)}', '${esc(graphOf(nodeId))}', ${history.length}, '${esc(rec.from)}', '${esc(rec.to)}', '${esc(rec.event)}', ${origin ? `'${esc(origin)}'` : "NULL"}, ${evidenceRef ? `'${esc(evidenceRef)}'` : "NULL"}, '${esc(rec.at)}', '${esc(rec.note ?? "")}')`,
		);
		publish(cfg, `continuum.machine.${nodeId}`, { node_id: nodeId, seq: history.length, ...rec });
		persistSnapshot(cfg, actor, nodeId);
		return { nodeId, event: event.type, refused: false, seq: history.length, toState: rec.to };
	});
	return result ?? { ...base, why: "mirror failed; queued to outbox" };
}

function nodeFor(runtimeId: string, phase: PhaseName, rework?: number): string {
	return deriveNodeId(deriveGraphId(runtimeId), phase, rework);
}

/** Phase start -> ACTIVATE on the phase node. */
export function mirrorPhaseStart(runtimeId: string, phase: PhaseName): MirrorResult {
	return mirrorEvent(nodeFor(runtimeId, phase), { type: "ACTIVATE", at: now() });
}

/** Phase completion (the loop advances) -> LAND, receipt seeded from the record's own evidence. */
export function mirrorPhaseComplete(
	runtimeId: string,
	phase: PhaseName,
	evidenceDetail: string,
): MirrorResult {
	const nodeId = nodeFor(runtimeId, phase);
	const receiptId = receiptIdFor(runtimeId, phase);
	seedReceipt(receiptId, "ultrathink-phase-loop", "pass", evidenceDetail);
	return mirrorEvent(nodeId, {
		type: "LAND",
		at: now(),
		evidenceRef: `ledger://receipts/${receiptId}`,
	});
}

/**
 * Ship close (confirmShip accepted) -> LAND on the ship node, with a
 * receipt seeded from the closing audit: its detail cites the audit id and
 * U1's own evidenceRef, so the kernel ref resolves. The Verify node lands
 * first (the close is its completion).
 */
export function mirrorShipClose(
	runtimeId: string,
	audit: AuditRecord | undefined,
	closedBy?: ClosedBy,
	verifyEvidenceDetail?: string,
): MirrorResult {
	mirrorPhaseComplete(
		runtimeId,
		"Verify",
		verifyEvidenceDetail ?? `runtime ${runtimeId} phase Verify completed by ship close`,
	);
	const nodeId = nodeFor(runtimeId, "Ship");
	mirrorEvent(nodeId, { type: "ACTIVATE", at: now() });
	const receiptId = receiptIdFor(runtimeId, "Ship", "ship");
	const detail = audit
		? `ship close audit ${audit.id} kind ${audit.kind} result ${audit.result} recordedAt ${audit.recordedAt} evidenceRef ${audit.evidenceRef ?? ""} runtime ${runtimeId}`
		: `ship close by ${closedBy?.kind ?? "override"} record ${closedBy?.recordId ?? ""} recordedAt ${closedBy?.recordedAt ?? ""} runtime ${runtimeId}`;
	seedReceipt(receiptId, "ultrathink-confirmShip", "pass", detail);
	return mirrorEvent(nodeId, {
		type: "LAND",
		at: now(),
		evidenceRef: `ledger://receipts/${receiptId}`,
	});
}

/** HTIL entry open -> GATE on the current phase node (question = entry summary). */
function mirrorHtilOpen(runtimeId: string, phase: PhaseName, entry: HtilEntry): MirrorResult {
	const summary = `HTIL ${entry.id} owner ${entry.owner}${entry.severity ? ` severity ${entry.severity}` : ""}`;
	return mirrorEvent(nodeFor(runtimeId, phase), { type: "GATE", at: now(), question: summary });
}

/** HTIL entry resolved done -> GATE_APPROVE. */
function mirrorHtilResolve(runtimeId: string, phase: PhaseName, entry: HtilEntry): MirrorResult {
	return mirrorEvent(nodeFor(runtimeId, phase), {
		type: "GATE_APPROVE",
		at: now(),
		note: `HTIL ${entry.id} resolved ${entry.state}${entry.evidenceId ? ` evidence ${entry.evidenceId}` : ""}`,
	});
}

/** HTIL entry deferred/rejected -> GATE_REJECT (lands the node in held, origin gated). */
export function mirrorHtilReject(
	runtimeId: string,
	phase: PhaseName,
	_entry: HtilEntry,
	reason: string,
): MirrorResult {
	return mirrorEvent(nodeFor(runtimeId, phase), { type: "GATE_REJECT", at: now(), reason });
}

/** Checkpoint pause/kill -> HOLD (reason = checkpoint reason). */
export function mirrorCheckpoint(
	runtimeId: string,
	phase: PhaseName,
	reason: string,
): MirrorResult {
	return mirrorEvent(nodeFor(runtimeId, phase), { type: "HOLD", at: now(), reason });
}

/** Restore of a checkpointed loop -> RESUME (returns to the recorded origin). */
export function mirrorRestore(runtimeId: string, phase: PhaseName): MirrorResult {
	return mirrorEvent(nodeFor(runtimeId, phase), { type: "RESUME", at: now() });
}

/** Lifecycle blocked (stale graph pointer on resume) -> BLOCK. */
export function mirrorBlocked(runtimeId: string, phase: PhaseName, reason: string): MirrorResult {
	return mirrorEvent(nodeFor(runtimeId, phase), { type: "BLOCK", at: now(), reason });
}

/**
 * Verify->Execute rework is NOT a transition (adapter spec): HOLD the
 * verify node (reason 'verification failed: rework'), REPROPOSE it, and
 * open a fresh execute node (`execute-r<n>`), which is then ACTIVATEd.
 */
function mirrorVerifyRework(runtimeId: string): MirrorResult[] {
	const graphId = deriveGraphId(runtimeId);
	const verifyNode = deriveNodeId(graphId, "Verify");
	const results: MirrorResult[] = [
		mirrorEvent(verifyNode, { type: "HOLD", at: now(), reason: "verification failed: rework" }),
		mirrorEvent(verifyNode, { type: "REPROPOSE", at: now(), note: "verification failed: rework" }),
	];
	const next = (reworkCounts.get(runtimeId) ?? 0) + 1;
	reworkCounts.set(runtimeId, next);
	results.push(
		mirrorEvent(deriveNodeId(graphId, "Execute", next), { type: "ACTIVATE", at: now() }),
	);
	return results;
}

/**
 * Diff a before/after pair of phase-loop records (taken around a committed
 * store mutation) and mirror what changed: phase starts/completions, HTIL
 * opens/resolves/defers, and Verify->Execute rework. Ship growth is left to
 * the confirmShip hook (`mirrorShipClose`). Never throws.
 */
export function mirrorRecordDiff(
	runtimeId: string,
	before: PhaseLoopState,
	after: PhaseLoopState,
	event: string,
): MirrorResult[] {
	if (!continuumReady()) return [];
	const results: MirrorResult[] = [];
	const seq = after.transitionSeq ?? after.transitions?.length ?? 0;
	// Verify -> Execute loop-back: phaseOrder's last phase returns to
	// Execute and the attempt history grew. Not a kernel transition.
	const beforeLast = before.phaseOrder[before.phaseOrder.length - 1];
	const afterLast = after.phaseOrder[after.phaseOrder.length - 1];
	if (
		event.startsWith("attempt(Execute)") &&
		beforeLast === "Verify" &&
		afterLast === "Execute" &&
		(after.attemptHistory?.length ?? 0) > (before.attemptHistory?.length ?? 0)
	) {
		results.push(...mirrorVerifyRework(runtimeId));
	}
	// Phase growth: each newly visited phase starts; its predecessor completes.
	for (let i = before.phaseOrder.length; i < after.phaseOrder.length; i++) {
		const phase = after.phaseOrder[i] as PhaseName;
		if (phase === "Ship") continue; // confirmShip hook owns the ship node
		const prev = i > 0 ? (after.phaseOrder[i - 1] as PhaseName) : undefined;
		if (prev && prev !== "Ship") {
			results.push(
				mirrorPhaseComplete(
					runtimeId,
					prev,
					`runtime ${runtimeId} phase ${prev} completed; record transition seq ${seq}; next phase ${phase}`,
				),
			);
		}
		results.push(mirrorPhaseStart(runtimeId, phase));
	}
	// HTIL diff on the current phase node.
	const phase = currentPhaseOf(after) ?? "Discuss";
	const beforeItems = new Map(before.humanItems.map((item) => [item.id, item]));
	for (const item of after.humanItems) {
		const prior = beforeItems.get(item.id);
		if (!prior && item.state === "open") {
			results.push(mirrorHtilOpen(runtimeId, phase, item));
		} else if (prior?.state === "open" && item.state === "done") {
			results.push(mirrorHtilResolve(runtimeId, phase, item));
		} else if (prior?.state === "open" && item.state === "deferred") {
			results.push(
				mirrorHtilReject(
					runtimeId,
					phase,
					item,
					`HTIL ${item.id} deferred by decision ${item.decisionId ?? ""}`,
				),
			);
		}
	}
	return results;
}

/**
 * Retry every queued outbox entry (mirrorEvent ops are replayed through
 * the driver; seedReceipt ops re-seed). Entries that fail again stay in
 * the outbox. Returns how many flushed and how many remain.
 */
function flushOutbox(): { flushed: number; remaining: number } {
	if (!config) return { flushed: 0, remaining: 0 };
	const cfg = config;
	let lines: string[] = [];
	try {
		lines = readFileSync(outboxPath(cfg), "utf8")
			.split("\n")
			.filter((line) => line.trim());
	} catch {
		return { flushed: 0, remaining: 0 };
	}
	const remaining: string[] = [];
	let flushed = 0;
	for (const line of lines) {
		try {
			const entry = JSON.parse(line) as {
				op: string;
				args: {
					nodeId?: string;
					event?: ContinuumEvent;
					id?: string;
					tool?: string;
					outcome?: string;
					detail?: string;
				};
			};
			if (entry.op === "mirrorEvent" && entry.args.nodeId && entry.args.event) {
				const res = mirrorEvent(entry.args.nodeId, entry.args.event);
				// An infra failure re-queues itself via toOutbox; keep the
				// original line as the surviving copy in that case.
				if (res.refused && res.why?.includes("outbox")) throw new Error(res.why);
				flushed++;
			} else if (entry.op === "seedReceipt" && entry.args.id) {
				seedReceipt(
					entry.args.id,
					entry.args.tool ?? "",
					entry.args.outcome ?? "",
					entry.args.detail ?? "",
				);
				flushed++;
			} else {
				remaining.push(line);
			}
		} catch {
			remaining.push(line);
		}
	}
	writeFileSync(outboxPath(cfg), remaining.length ? `${remaining.join("\n")}\n` : "");
	return { flushed, remaining: remaining.length };
}
