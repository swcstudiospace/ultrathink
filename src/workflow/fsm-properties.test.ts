// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// FSM property tests: six seeded invariants over generated transition
// sequences, using the real attemptPhase/confirmShip entry points against a
// scratch in-memory store. Never touches the real state dir.

import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { PhaseLoopRecord, PhaseLoopStore } from "./phase-loop-store.ts";
import {
	attemptPhase,
	checkpointPhaseLoop,
	confirmShip,
	open,
	recordAudit,
	recordOverrideDecision,
	resolve,
	resetPhaseLoopStateForTests,
	restorePhaseLoop,
	type AuditRecord,
	type OverrideDecision,
	type PhaseLoopState,
	type PhaseName,
	type RuntimeConnectedCheck,
} from "./phase-loop.ts";

const CONNECTED: RuntimeConnectedCheck = () => true;
const PHASES: readonly PhaseName[] = ["Discuss", "Plan", "Execute", "Verify"];
const FULL_ORDER: readonly PhaseName[] = ["Discuss", "Plan", "Execute", "Verify", "Ship"];
/** Mirrors `MAX_TRANSITIONS` in src/workflow/phase-loop.ts; asserted, not assumed (see property b). */
const EXPECTED_RING_CAP = 50;

/** Deterministic PRNG (mulberry32); fixed seeds keep every property replayable. */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const T0 = Date.UTC(2026, 10, 17, 10, 0, 0);
const stamp = (n: number): string => new Date(T0 + n * 1000).toISOString();

/** Scratch in-memory store double that exposes the persisted bytes per record. */
function memStore(): {
	store: PhaseLoopStore;
	bytes: (runtimeId: string) => string | undefined;
} {
	const files = new Map<string, string>();
	const digestOf = (text: string | undefined): string | undefined => {
		if (text === undefined) return undefined;
		return createHash("sha256").update(text).digest("hex");
	};
	const store: PhaseLoopStore = {
		load: (runtimeId) => {
			const text = files.get(runtimeId);
			if (text === undefined) return { status: "absent" };
			return { status: "found", record: JSON.parse(text) as PhaseLoopRecord };
		},
		save: (runtimeId, record) => {
			files.set(runtimeId, JSON.stringify(record));
		},
		digest: (runtimeId) => digestOf(files.get(runtimeId)),
		saveIfUnchanged: (runtimeId, record, expectedDigest) => {
			if (digestOf(files.get(runtimeId)) !== expectedDigest) return false;
			files.set(runtimeId, JSON.stringify(record));
			return true;
		},
	};
	return { store, bytes: (runtimeId) => files.get(runtimeId) };
}

const READY = { completeUpliftCount: 1, unansweredBlockingClarifications: 0 };

/** Gate evidence for a phase attempt: Execute names its command, Verify cites its test run. */
function evidenceFor(phase: PhaseName): Record<string, string> {
	if (phase === "Execute") return { verificationCommand: "bun test src/workflow" };
	if (phase === "Verify") return { testRunId: "run-1" };
	return {};
}

/** A legal prefix of `length` accepted phases, driven through the store. */
function drivePrefix(runtimeId: string, store: PhaseLoopStore, length: number, fromStep = 0): void {
	for (let k = 0; k < length; k++) {
		const phase = PHASES[k] as PhaseName;
		const outcome = attemptPhase(
			runtimeId,
			{ phase, ...READY, ...evidenceFor(phase) },
			CONNECTED,
			store,
			{ at: stamp(fromStep + k) },
		);
		expect(outcome.accepted).toBe(true);
	}
}

beforeEach(() => {
	resetPhaseLoopStateForTests();
});

describe("fsm properties", () => {
	test("(a) illegal transition leaves persisted bytes identical", () => {
		const CASES = 120;
		for (let i = 0; i < CASES; i++) {
			const rng = mulberry32(1000 + i);
			const { store, bytes } = memStore();
			const runtimeId = `prop-a-${i}`;
			const prefixLen = Math.floor(rng() * 5); // 0..4 legal phases
			drivePrefix(runtimeId, store, Math.min(prefixLen, 4), i * 100);
			const before = bytes(runtimeId);

			// Pick a guaranteed-illegal transition for the current prefix.
			const pick = rng();
			let refused: { accepted: boolean };
			if (prefixLen < 4 && pick < 0.4) {
				// Wrong next phase (never the one the order demands).
				const wrong = PHASES.filter((p) => p !== PHASES[prefixLen]);
				const phase = wrong[Math.floor(rng() * wrong.length)] as PhaseName;
				refused = attemptPhase(runtimeId, { phase, ...READY }, CONNECTED, store, {
					at: stamp(i * 100 + 50),
				});
			} else if (prefixLen === 2 && pick < 0.6) {
				// Execute with unmet gates.
				refused = attemptPhase(
					runtimeId,
					{ phase: "Execute", completeUpliftCount: 0, unansweredBlockingClarifications: 1 },
					CONNECTED,
					store,
					{ at: stamp(i * 100 + 50) },
				);
			} else if (pick < 0.8) {
				// Ship never starts through attemptPhase.
				refused = attemptPhase(runtimeId, { phase: "Ship", ...READY }, CONNECTED, store, {
					at: stamp(i * 100 + 50),
				});
			} else {
				// confirmShip off the Verify-last path is refused.
				refused = confirmShip(runtimeId, { afterVerify: false }, CONNECTED, store, {
					at: stamp(i * 100 + 50),
				});
			}
			expect(refused.accepted).toBe(false);
			expect(bytes(runtimeId)).toBe(before);
		}
	});

	test("(b) transitionSeq stays contiguous across ring eviction", () => {
		const SEQUENCES = 60;
		let observedCap = -1;
		for (let s = 0; s < SEQUENCES; s++) {
			const rng = mulberry32(2000 + s);
			const { store } = memStore();
			const runtimeId = `prop-b-${s}`;
			// A short legal prefix, then only recorded refusals (wrong-next attempts).
			const prefixLen = Math.floor(rng() * 4);
			drivePrefix(runtimeId, store, prefixLen, s * 10000);
			const total = EXPECTED_RING_CAP + 10 + Math.floor(rng() * 60);
			for (let k = 0; k < total; k++) {
				const wrong = PHASES.filter((_phase, idx) => idx !== Math.min(prefixLen, 3));
				const phase = (wrong[Math.floor(rng() * wrong.length)] ?? "Ship") as PhaseName;
				const outcome = attemptPhase(runtimeId, { phase, ...READY }, CONNECTED, store, {
					at: stamp(s * 10000 + 100 + k),
					recordRefusals: true,
				});
				expect(outcome.accepted).toBe(false);
			}
			const loaded = store.load(runtimeId);
			expect(loaded.status).toBe("found");
			if (loaded.status !== "found") continue;
			const ring = loaded.record.transitions ?? [];
			if (observedCap === -1) observedCap = ring.length;
			// Ring is capped and stable once eviction has kicked in.
			expect(ring.length).toBe(observedCap);
			for (let k = 1; k < ring.length; k++) {
				expect(ring[k]?.seq).toBe((ring[k - 1]?.seq ?? 0) + 1);
			}
			expect(loaded.record.transitionSeq).toBe(ring[ring.length - 1]?.seq);
			const stats = loaded.record.transitionStats ?? { attempts: 0, accepted: 0, refused: 0 };
			expect(stats.attempts).toBe(prefixLen + total);
			expect(stats.attempts).toBe(stats.accepted + stats.refused);
		}
		// The bound read from src/workflow/phase-loop.ts (`MAX_TRANSITIONS = 50`).
		expect(observedCap).toBe(EXPECTED_RING_CAP);
	});

	test("(c) attempts == accepted + refused at every point", () => {
		const SEQUENCES = 150;
		const OPS = 20;
		for (let s = 0; s < SEQUENCES; s++) {
			const rng = mulberry32(3000 + s);
			const { store } = memStore();
			const runtimeId = `prop-c-${s}`;
			for (let k = 0; k < OPS; k++) {
				const at = stamp(s * 1000 + k);
				const recordRefusals = rng() < 0.5;
				const r = rng();
				if (r < 0.45) {
					const phase = (
						rng() < 0.7 ? PHASES[Math.floor(rng() * PHASES.length)] : "Ship"
					) as PhaseName;
					const gates = rng() < 0.8;
					attemptPhase(
						runtimeId,
						{
							phase,
							completeUpliftCount: gates ? 1 : 0,
							unansweredBlockingClarifications: gates ? 0 : 1,
						},
						CONNECTED,
						store,
						{ at, recordRefusals },
					);
				} else if (r < 0.6) {
					confirmShip(
						runtimeId,
						{
							afterVerify: rng() < 0.5,
							auditId: `audit-${Math.floor(rng() * 3)}`,
							audit:
								rng() < 0.5
									? ({
											id: `audit-${Math.floor(rng() * 3)}`,
											kind: "audit",
											result: rng() < 0.5 ? "pass" : "fail",
											recordedAt: at,
										} satisfies AuditRecord)
									: undefined,
						},
						CONNECTED,
						store,
						{ at, recordRefusals },
					);
				} else if (r < 0.72) {
					open(
						runtimeId,
						{ id: `htil-${Math.floor(rng() * 4)}`, owner: "alice" },
						store,
						{},
						{ at, recordRefusals },
					);
				} else if (r < 0.84) {
					recordAudit(
						runtimeId,
						{
							id: `audit-${Math.floor(rng() * 3)}`,
							kind: "audit",
							result: rng() < 0.5 ? "pass" : "fail",
							recordedAt: at,
						},
						store,
						{ at, recordRefusals },
					);
				} else if (r < 0.94) {
					const decision: OverrideDecision = {
						decisionId: `decision-${Math.floor(rng() * 3)}`,
						owner: "alice",
						decidedAt: at,
						reason: "property test",
					};
					recordOverrideDecision(runtimeId, decision, store, { at, recordRefusals });
				} else {
					resolve(
						runtimeId,
						`htil-${Math.floor(rng() * 4)}`,
						{ state: "done", evidenceId: "ev-1", resolvedBy: "alice", resolvedAt: at },
						store,
						{ at, recordRefusals },
					);
				}
				const loaded = store.load(runtimeId);
				const stats =
					loaded.status === "found" && loaded.record.transitionStats !== undefined
						? loaded.record.transitionStats
						: { attempts: 0, accepted: 0, refused: 0 };
				expect(stats.attempts).toBe(stats.accepted + stats.refused);
			}
		}
	});

	test("(d) completed stages are always an ordered prefix of Discuss..Ship", () => {
		const SEQUENCES = 150;
		const OPS = 20;
		for (let s = 0; s < SEQUENCES; s++) {
			const rng = mulberry32(4000 + s);
			const { store } = memStore();
			const runtimeId = `prop-d-${s}`;
			for (let k = 0; k < OPS; k++) {
				const at = stamp(s * 1000 + k);
				const r = rng();
				let state: PhaseLoopState;
				if (r < 0.6) {
					const phase = PHASES[Math.floor(rng() * PHASES.length)] as PhaseName;
					state = attemptPhase(runtimeId, { phase, ...READY }, CONNECTED, store, {
						at,
						recordRefusals: true,
					}).state;
				} else if (r < 0.75) {
					state = confirmShip(runtimeId, { afterVerify: true }, CONNECTED, store, {
						at,
						recordRefusals: true,
					}).state;
				} else if (r < 0.9) {
					state = open(runtimeId, { id: `htil-${k}`, owner: "alice" }, store, {}, { at }).state;
				} else {
					state = recordAudit(
						runtimeId,
						{ id: `audit-${k}`, kind: "audit", result: "pass", recordedAt: at },
						store,
						{ at },
					).state;
				}
				expect(state.phaseOrder).toEqual(FULL_ORDER.slice(0, state.phaseOrder.length));
			}
		}
	});

	test("(e) no re-executed completed stage after checkpoint/restore", () => {
		const CASES = 100;
		for (let i = 0; i < CASES; i++) {
			const rng = mulberry32(5000 + i);
			const { store, bytes } = memStore();
			const runtimeId = `prop-e-${i}`;
			const prefixLen = Math.floor(rng() * 5); // 0..4 completed phases
			drivePrefix(runtimeId, store, Math.min(prefixLen, 4), i * 100);
			const saved = store.load(runtimeId);
			const completed: PhaseName[] = saved.status === "found" ? [...saved.record.phaseOrder] : [];
			checkpointPhaseLoop(store, runtimeId, "pause", stamp(i * 100 + 90));
			const report = restorePhaseLoop(store, runtimeId);
			expect(report.restored).toBe(true);
			expect(report.quarantined).toBe(false);
			expect(report.state.phaseOrder).toEqual(completed);
			expect(report.checkpoint).toEqual({ reason: "pause", at: stamp(i * 100 + 90) });
			// Every completed stage re-attempted after the restore is refused and persists nothing.
			for (const phase of completed) {
				const before = bytes(runtimeId);
				const outcome = attemptPhase(runtimeId, { phase, ...READY }, CONNECTED, store, {
					at: stamp(i * 100 + 95),
				});
				expect(outcome.accepted).toBe(false);
				expect(outcome.state.phaseOrder).toEqual(completed);
				expect(bytes(runtimeId)).toBe(before);
			}
			// The next legal phase (if any remains) is still accepted after the restore.
			if (completed.length < 4) {
				const next = PHASES[completed.length] as PhaseName;
				const outcome = attemptPhase(
					runtimeId,
					{ phase: next, ...READY, ...evidenceFor(next) },
					CONNECTED,
					store,
					{
						at: stamp(i * 100 + 96),
					},
				);
				expect(outcome.accepted).toBe(true);
				expect(outcome.state.phaseOrder).toEqual([...completed, next]);
			}
		}
	});

	test("(f) confirmShip unreachable without Verify-last + cited audit/override + zero open HTIL", () => {
		const CASES = 120;
		for (let i = 0; i < CASES; i++) {
			const rng = mulberry32(6000 + i);
			const { store } = memStore();
			const runtimeId = `prop-f-${i}`;
			// Prefix that never reaches Verify: 0..3 phases (empty, Discuss, ..Execute).
			const prefixLen = Math.floor(rng() * 4);
			drivePrefix(runtimeId, store, prefixLen, i * 100);
			const variants: { afterVerify: boolean; audit?: AuditRecord; auditId?: string }[] = [
				{ afterVerify: false },
				{ afterVerify: true },
				{
					afterVerify: true,
					audit: { id: "audit-9", kind: "audit", result: "pass", recordedAt: stamp(i * 100 + 40) },
					auditId: "audit-9",
				},
			];
			for (const [v, input] of variants.entries()) {
				const outcome = confirmShip(runtimeId, input, CONNECTED, store, {
					at: stamp(i * 100 + 50 + v),
				});
				expect(outcome.accepted).toBe(false);
				expect(outcome.state.shipStarts).toBe(0);
				expect(outcome.state.phaseOrder).not.toContain("Ship");
			}
			// Even a live owner override cannot close while Verify is not last.
			const override: OverrideDecision = {
				decisionId: `decision-${i}`,
				owner: "alice",
				decidedAt: stamp(i * 100 + 40),
				reason: "skip verify",
			};
			const overrideClose = confirmShip(
				runtimeId,
				{ afterVerify: true, override },
				CONNECTED,
				store,
				{ at: stamp(i * 100 + 60) },
			);
			expect(overrideClose.accepted).toBe(false);
		}

		// Verify-last without any cited record is refused; the full legal path is accepted.
		for (let i = 0; i < 30; i++) {
			const { store } = memStore();
			const runtimeId = `prop-f-ctrl-${i}`;
			drivePrefix(runtimeId, store, 4, i * 100);
			const bare = confirmShip(runtimeId, { afterVerify: true }, CONNECTED, store, {
				at: stamp(i * 100 + 50),
			});
			expect(bare.accepted).toBe(false);
			// Open HTIL blocks even a fully cited close.
			const audit: AuditRecord = {
				id: "audit-1",
				kind: "audit",
				result: "pass",
				recordedAt: stamp(i * 100 + 40),
				evidenceRef: "ev-1",
			};
			recordAudit(runtimeId, audit, store, { at: stamp(i * 100 + 41) });
			open(
				runtimeId,
				{ id: "htil-block", owner: "alice" },
				store,
				{},
				{
					at: stamp(i * 100 + 42),
				},
			);
			const blocked = confirmShip(
				runtimeId,
				{ afterVerify: true, audit, auditId: audit.id },
				CONNECTED,
				store,
				{ at: stamp(i * 100 + 51) },
			);
			expect(blocked.accepted).toBe(false);
			expect(blocked.refusals.some((r) => r.includes("htil-block"))).toBe(true);
			resolve(
				runtimeId,
				"htil-block",
				{ state: "done", evidenceId: "ev-1", resolvedBy: "alice", resolvedAt: stamp(i * 100 + 52) },
				store,
				{ at: stamp(i * 100 + 53) },
			);
			const shipped = confirmShip(
				runtimeId,
				{ afterVerify: true, audit, auditId: audit.id },
				CONNECTED,
				store,
				{ at: stamp(i * 100 + 54) },
			);
			expect(shipped.accepted).toBe(true);
			expect(shipped.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
		}
	});
});
