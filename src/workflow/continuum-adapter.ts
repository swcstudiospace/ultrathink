// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Continuum adapter for the U1 phase loop (Graph Phase Continuum upgrade,
 * Wave 3). Mirrors phase-loop transitions into the estate continuum: one
 * kernel node per phase visit (`<graph>/<phase-lowercase>`, `-r<n>` for a
 * rework visit), driven with the kernel driver discipline (SPEC §6): restore
 * the node's XState actor from its snapshot -> send the event -> if the
 * machine's history did not grow it is a refusal (never mirrored) -> for
 * LAND, resolve the evidence ref against `continuum_receipts` BEFORE touching
 * the actor -> insert one `continuum_transitions` row -> persist the
 * `continuum_snapshots` row -> publish to JetStream subject
 * `continuum.machine.<node_id>`.
 *
 * Strangler seam: the adapter is entirely no-op unless env
 * `CONTINUUM_ADAPTER` is set to a value other than off/0/false, so
 * production behaviour is unchanged by default. Mirror failures NEVER
 * throw into the phase loop: they are warned on the console and dropped.
 *
 * The adapter dual-writes NEW transitions only. Existing phase-loop
 * records are never backfilled or migrated by this module.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { PhaseLoopState, PhaseName } from "./phase-loop.ts";

/** Kernel event vocabulary (SPEC §3). */
type ContinuumEvent =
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
	PHASE_MACHINE_VERSION: string;
	createActor: (
		machine: unknown,
		options: { input?: unknown; snapshot?: unknown },
	) => ActorLike & { start(): ActorLike };
}

const now = (): string => new Date().toISOString();
// Quotes are doubled, which closes no literal in any SQL dialect; backslashes are doubled because
// Databend also reads them as escapes. A NUL (which no argv may carry) is written as its escape.
const esc = (value: string): string =>
	value.replaceAll("\\", "\\\\").replaceAll("'", "''").replaceAll("\0", "\\0");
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

/** Full node id `<graph>/<phase-lowercase>` (rework nodes carry `-r<n>`). */
export function deriveNodeId(graphId: string, phase: PhaseName, rework?: number): string {
	const suffix = rework ? `-r${rework}` : "";
	return `${graphId}/${phase.toLowerCase()}${suffix}`;
}

/** Receipt id seeded for the completion of one phase node. */
export function receiptIdFor(runtimeId: string, phase: PhaseName, rework?: number): string {
	const suffix = rework ? `-r${rework}` : "";
	return `rcpt-ut-${runtimeId}-${phase.toLowerCase()}${suffix}`;
}

// Bounds every child process: the mirror runs inside the loop, so a hung plane must not hang it.
const CHILD_TIMEOUT_MS = 10_000;

interface AdapterConfig {
	bendsql: string;
	passFile: string;
	python: string;
	natsUrl: string;
	publishScript: string;
}

/** The estate kernel version (SPEC) that ledger rows carry beside the machine version. */
const KERNEL_VERSION = "1.0.0";

let kernel: KernelModule | undefined;
const registeredGraphs = new Set<string>();

function readConfig(): AdapterConfig {
	const env = process.env;
	return {
		bendsql: env.CONTINUUM_BENDSQL ?? "bendsql",
		passFile: env.CONTINUUM_PASS_FILE ?? join(homedir(), ".continuum/databend-omega.pass"),
		python: env.CONTINUUM_PYTHON ?? "python3",
		natsUrl: env.CONTINUUM_NATS_URL ?? "nats://127.0.0.1:4422",
		publishScript: join(dirname(fileURLToPath(import.meta.url)), "continuum-publish.py"),
	};
}

// Loaded only when the mirror is on, so the phase loop does not pay for XState while the adapter is off.
function loadKernel(): KernelModule {
	if (kernel) return kernel;
	const req = createRequire(import.meta.url);
	const machine = req("../continuum/kernel/phase-state.machine.ts") as Omit<
		KernelModule,
		"createActor"
	>;
	const xstate = req("../continuum/kernel/xstate/xstate.esm.js") as Pick<
		KernelModule,
		"createActor"
	>;
	kernel = { ...machine, createActor: xstate.createActor };
	return kernel;
}

function dsn(cfg: AdapterConfig): string {
	const pass = encodeURIComponent(readFileSync(cfg.passFile, "utf8").trim());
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
			timeout: CHILD_TIMEOUT_MS,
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
			timeout: CHILD_TIMEOUT_MS,
		}).trim();
	} finally {
		rmSync(dir, { recursive: true, force: true });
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
			`INSERT INTO continuum_graphs (graph_id, title, owner, kernel_version, machine_version, created_at) VALUES ('${esc(graphId)}', '${esc(`ultrathink ${graphId}`)}', 'ultrathink', '${esc(KERNEL_VERSION)}', '${esc(k.PHASE_MACHINE_VERSION)}', '${now()}')`,
		);
	}
	registeredGraphs.add(graphId);
}

function restoreOrCreateActor(cfg: AdapterConfig, nodeId: string): ActorLike {
	const k = loadKernel();
	const rows = sqlRows(
		cfg,
		`SELECT snapshot FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}' ORDER BY saved_at DESC LIMIT 1`,
	);
	const options = rows.length
		? { snapshot: JSON.parse(unquoteField((rows[0] as string[]).join("\t"))) }
		: { input: { nodeId, title: nodeId, owner: "ultrathink" } };
	return k.createActor(k.phaseStateMachine, options).start();
}

function persistSnapshot(cfg: AdapterConfig, actor: ActorLike, nodeId: string): void {
	const k = loadKernel();
	const snap = actor.getSnapshot();
	const ctx = snap.context;
	const savedAt = now();
	// The new row is written before older ones go, so a failure in between never loses the node.
	sql(
		cfg,
		`INSERT INTO continuum_snapshots (node_id, graph_id, state, gate_question, hold_reason, hold_origin, snapshot, kernel_version, saved_at) VALUES ('${esc(nodeId)}', '${esc(graphOf(nodeId))}', '${esc(String(snap.value))}', '${esc(ctx.gateQuestion ?? "")}', '${esc(ctx.holdReason ?? "")}', '${esc(ctx.holdOrigin ?? "")}', '${esc(JSON.stringify(actor.getPersistedSnapshot()))}', '${esc(`${KERNEL_VERSION}/${k.PHASE_MACHINE_VERSION}`)}', '${savedAt}')`,
	);
	sql(
		cfg,
		`DELETE FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}' AND saved_at < '${savedAt}'`,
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

/** Seed one evidence receipt row. */
function seedReceipt(cfg: AdapterConfig, id: string, tool: string, detail: string): void {
	sql(
		cfg,
		`INSERT INTO continuum_receipts (receipt_id, ts, correlation_id, caller, tool, outcome, detail) VALUES ('${esc(id)}', '${now()}', '', 'ultrathink-continuum-adapter', '${esc(tool)}', 'pass', '${esc(detail)}')`,
	);
}

/**
 * The driver discipline for one node (SPEC §6). Never throws: a machine
 * refusal or an unresolved LAND ref returns `{ refused: true, why }` and
 * mirrors nothing; an infrastructure failure is warned and reported as a
 * refusal with the error as its reason.
 */
export function mirrorEvent(nodeId: string, event: ContinuumEvent): MirrorResult {
	const base: MirrorResult = { nodeId, event: event.type, refused: true };
	if (!continuumEnabled()) return { ...base, why: "continuum adapter disabled" };
	try {
		const cfg = readConfig();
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
		// Snapshot before publish: the ledger and the snapshot agree even when the bus is down.
		persistSnapshot(cfg, actor, nodeId);
		publish(cfg, `continuum.machine.${nodeId}`, { node_id: nodeId, seq: history.length, ...rec });
		return { nodeId, event: event.type, refused: false, seq: history.length, toState: rec.to };
	} catch (error) {
		const why = `mirror failed: ${error instanceof Error ? error.message : String(error)}`;
		console.warn(`[continuum-adapter] ${event.type} ${nodeId} ${why}`);
		return { ...base, why };
	}
}

/** Phase completion -> seed a receipt from the record's own evidence, then LAND on it. */
function mirrorLand(
	runtimeId: string,
	nodeId: string,
	receiptId: string,
	tool: string,
	detail: string,
): MirrorResult {
	try {
		seedReceipt(readConfig(), receiptId, tool, detail);
	} catch (error) {
		// The LAND below then refuses on the unresolved ref.
		console.warn(
			`[continuum-adapter] receipt ${receiptId} for runtime ${runtimeId} failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return mirrorEvent(nodeId, {
		type: "LAND",
		at: now(),
		evidenceRef: `ledger://receipts/${receiptId}`,
	});
}

/**
 * Diff a before/after pair of phase-loop records (taken around a committed
 * store mutation) and mirror what changed: phase starts and completions
 * (Ship included), the Verify -> Execute rework, and the HTIL gate. Never
 * throws.
 *
 * Node ids come from `phaseOrder` alone, so they survive a restart: the n-th
 * repeat of a phase is its `-r<n>` node. Rework is not a transition (adapter
 * spec): the failed verify node is HELD and a fresh execute node starts. The
 * gate follows the record: GATE while any HTIL entry is open, GATE_APPROVE
 * once none is (a deferral is an owner decision that lets the loop go on).
 */
export function mirrorRecordDiff(
	runtimeId: string,
	before: PhaseLoopState,
	after: PhaseLoopState,
): MirrorResult[] {
	if (!continuumEnabled()) return [];
	const results: MirrorResult[] = [];
	const graphId = deriveGraphId(runtimeId);
	const order = after.phaseOrder;
	const reworkAt = (index: number): number =>
		order.slice(0, index).filter((phase) => phase === order[index]).length;
	const nodeAt = (index: number): string =>
		deriveNodeId(graphId, order[index] as PhaseName, reworkAt(index));
	const seq = after.transitionSeq ?? after.transitions?.length ?? 0;
	for (let i = before.phaseOrder.length; i < order.length; i++) {
		const phase = order[i] as PhaseName;
		const prev = order[i - 1];
		if (prev === "Verify" && phase === "Execute") {
			results.push(
				mirrorEvent(nodeAt(i - 1), {
					type: "HOLD",
					at: now(),
					reason: "verification failed: rework",
				}),
			);
		} else if (prev !== undefined) {
			const landed = mirrorLand(
				runtimeId,
				nodeAt(i - 1),
				receiptIdFor(runtimeId, prev, reworkAt(i - 1)),
				"ultrathink-phase-loop",
				`runtime ${runtimeId} phase ${prev} completed; record transition seq ${seq}; next phase ${phase}`,
			);
			results.push(landed);
			// Ship is never mirrored over a Verify node that did not land.
			if (phase === "Ship" && landed.refused) break;
		}
		const started = mirrorEvent(nodeAt(i), { type: "ACTIVATE", at: now() });
		results.push(started);
		if (phase === "Ship" && !started.refused) {
			const close = after.closedBy;
			results.push(
				mirrorLand(
					runtimeId,
					nodeAt(i),
					receiptIdFor(runtimeId, phase),
					"ultrathink-confirmShip",
					`ship close by ${close?.kind} record ${close?.recordId} recordedAt ${close?.recordedAt} runtime ${runtimeId}`,
				),
			);
		}
	}
	const last = order.length - 1;
	// No node yet, or a landed ship node: nothing to gate.
	if (last < 0 || order[last] === "Ship") return results;
	const wasOpen = before.humanItems.filter((item) => item.state === "open");
	const open = after.humanItems.filter((item) => item.state === "open");
	if (open.length && (!wasOpen.length || order.length > before.phaseOrder.length)) {
		const question = open
			.map(
				(item) =>
					`HTIL ${item.id} owner ${item.owner}${item.severity ? ` severity ${item.severity}` : ""}`,
			)
			.join("; ");
		results.push(mirrorEvent(nodeAt(last), { type: "GATE", at: now(), question }));
	} else if (!open.length && wasOpen.length) {
		const note = wasOpen
			.map((item) => {
				const state = after.humanItems.find((entry) => entry.id === item.id)?.state;
				return `HTIL ${item.id} ${state ?? "removed"}`;
			})
			.join("; ");
		results.push(mirrorEvent(nodeAt(last), { type: "GATE_APPROVE", at: now(), note }));
	}
	return results;
}
