<!-- openwiki:v1 {"module":"src/continuum/kernel","sourcesHash":"296e9b587a4c470c30b54afbbc4a1d46fee5dd33264e631d6cf36b3506e857c0","sourceSha":"02a586078d4cccb04055565ebcdb3df2c7740f80","sources":["src/continuum/kernel/driver.ts","src/continuum/kernel/graph-run.machine.ts","src/continuum/kernel/phase-state.machine.ts","src/continuum/kernel/planning-driver.ts","src/continuum/kernel/planning-session.machine.ts","src/continuum/kernel/planning-shadow.ts"]} -->
# src/continuum/kernel

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements state machines and host-facing drivers for phase lifecycles, graph execution, and planning sessions.

## Interface

- `src/continuum/kernel/phase-state.machine.ts` exports `PHASE_MACHINE_VERSION`, `PhaseTransitionRecord`, `PhaseContext`, `PhaseEvent`, and `phaseStateMachine`.
- `src/continuum/kernel/driver.ts` exports `PhaseState`, `PhaseNode`, and `createPhaseNode({nodeId, title, owner})`. `PhaseNode` exposes `state()`, `holdOrigin()`, `gateQuestion()`, `holdReason()`, `can(event)`, and `send(event)`, which returns the appended `PhaseTransitionRecord` or `null`.
- `src/continuum/kernel/graph-run.machine.ts` exports `GraphNode`, `RunPorts`, and `runGraphActors(input, signal?)`, returning `Promise<​void>`. `RunPorts` requires `work`, `recordStart`, `recordLanded`, `recordFailed`, `recordInterrupted`, and `expand`.
- `src/continuum/kernel/planning-session.machine.ts` exports `PLANNING_MACHINE_VERSION`, `PLANNING_LIMITS`, `PlanningState`, `GATE_PROJECTION`, `CLAIM_STATES`, `ClaimState`, `BAR_STATES`, `BarState`, `GraphNodeInput`, `PlanningCommand`, `isRunnableGraph`, `planningNodeMachine`, and `planningSessionMachine`.
- `src/continuum/kernel/planning-driver.ts` exports `PersistedPlanningSession`, `PlanningSession`, and `createPlanningSession(options)`. `PlanningSession` exposes state, claim and bar getters, node queries, `send(id, event)` returning `"applied" | "duplicate" | "refused"`, `persist()`, and `stop()`.
- `src/continuum/kernel/planning-shadow.ts` exports `ActorSnapshot`, `PlanningShadow`, and `planningShadow(options)`, returning `PlanningShadow | undefined`.

## Contracts

- In `src/continuum/kernel/phase-state.machine.ts`, `landed` is final. `proposed` accepts only `ACTIVATE`; `active` accepts `GATE`, guarded `LAND`, `HOLD`, and `BLOCK`; `gated` accepts `GATE_APPROVE`, `GATE_REJECT`, `HOLD`, and `BLOCK`; `held` accepts `RESUME` and `REPROPOSE`. `LAND` requires a non-empty string `evidenceRef`. `RESUME` targets `gated` when `holdOrigin === "gated"`, otherwise `active`. Each accepted transition appends a history record; `HOLD` and `BLOCK` record origin and reason, and resume or repropose clears both.
- In `src/continuum/kernel/graph-run.machine.ts`, a node child is spawned for each added `ready` node. A node starts only when every entry in `needs` is `landed`, `stopping` is false, and `concurrency` capacity remains. Work completion records landed and expands successors; work failure records failed and reports `PARKED`; `STOP` records interrupted for working nodes and reports `PARKED`. The graph reaches final `over` when no node is `working`.
- In `src/continuum/kernel/planning-session.machine.ts`, lifecycle, claim, and bar are parallel regions. `GRAPHED` requires `isRunnableGraph`: 1–256 nodes, unique non-empty ids of at most 128 characters, at most 64 dependencies each, dependencies present, and no cycles. `NODE_START` requires settled dependencies; `PASS` requires non-blank evidence of at most 4096 characters. A node in `needsModel` can reach `done` only with `fallback === true`.
- In `src/continuum/kernel/planning-driver.ts`, duplicate ids return without applying the event; inapplicable events return `"refused"` without consuming the id. Non-loop applied ids are capped at 1024 with oldest-first eviction; loop-event ids are kept separately, and `REPLAN` is refused once 1024 are kept. Restoration rejects unsupported versions and malformed snapshots, validates graph and node consistency, and expires or touches the watchdog according to `idleMs`.

## Connections

- All shown machines and drivers import XState APIs from `./xstate/xstate.esm.js` under `src/continuum/kernel/`.
- `src/continuum/kernel/driver.ts` depends on `phaseStateMachine` from `src/continuum/kernel/phase-state.machine.ts`.
- `src/continuum/kernel/planning-driver.ts` depends on the planning machines and limits from `src/continuum/kernel/planning-session.machine.ts`, and reconstructs persisted snapshots for `createActor`.
- `src/continuum/kernel/planning-session.machine.ts` imports the `GateState` type from `src/host/completion-gate.ts` for `GATE_PROJECTION`.
- `src/continuum/kernel/planning-shadow.ts` uses Node `crypto`, `fs`, and `path`, `writeFileAtomic` from `src/claude/atomic.ts`, host types from `src/host/completion-gate.ts` and `src/host/progress.ts`, and dynamically requires `src/continuum/kernel/planning-driver.ts` only when enabled.

## Review notes

- Check every phase transition against its guard, history `from`/`to`/`origin` fields, and clearing or preservation of `gateQuestion`, `holdReason`, and `holdOrigin`.
- Check graph changes for dependency gating, concurrency counting, `stopping` behaviour, abort handling, and exactly-once recording through `RunPorts`.
- Keep `src/continuum/kernel/planning-driver.ts` restore validation synchronized with context shape, node states, settled/degraded/stopped/orphaned sets, and machine version changes in `src/continuum/kernel/planning-session.machine.ts`.
- Check shadow changes for the `ULTRATHINK_STATECHART=shadow` gate, swallowed errors, 1 MiB log caps, dropped-line accounting, actor-file pruning, and writes confined to `<​stateDir>/statechart/`.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/mcp/tool-host.ts`
- `src/claude/hook.ts`
- `src/continuum/actor-system.ts`
- `src/continuum/graph-run.ts`
- `src/continuum/log.ts`
- `src/continuum/run-journal.ts`
- `src/host/omp.ts`
- `src/kb/build-node.ts`
- `src/ship/review-node.ts`

## Files

- `src/continuum/kernel/driver.ts`
- `src/continuum/kernel/graph-run.machine.ts`
- `src/continuum/kernel/phase-state.machine.ts`
- `src/continuum/kernel/planning-driver.ts`
- `src/continuum/kernel/planning-session.machine.ts`
- `src/continuum/kernel/planning-shadow.ts`
