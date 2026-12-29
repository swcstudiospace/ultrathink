<!-- openwiki:v1 {"module":"src/continuum/kernel","sourcesHash":"636e19cbcf71c5d21ef46247fcf8cf535b2edd754159ab9e6309fbfcbae46ce5","sourceSha":"dd29c1dba2cfc8603705f219f6fbd6bda893da2a","sources":["src/continuum/kernel/driver.ts","src/continuum/kernel/graph-run.machine.ts","src/continuum/kernel/phase-loop.machine.ts","src/continuum/kernel/phase-state.machine.ts","src/continuum/kernel/planning-driver.ts","src/continuum/kernel/planning-session.machine.ts","src/continuum/kernel/planning-shadow.ts"]} -->
# src/continuum/kernel

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements XState-based state machines and host-facing drivers for phase nodes, phase loops, graph runs, and planning sessions, plus a file-backed shadow observer for planning.

## Interface

- `src/continuum/kernel/phase-state.machine.ts` exports `PHASE_MACHINE_VERSION`, `PhaseTransitionRecord`, `PhaseContext`, `PhaseEvent`, and `phaseStateMachine`; `src/continuum/kernel/driver.ts` wraps it in `createPhaseNode({nodeId, title, owner})`, returning a `PhaseNode` with `state()`, `holdOrigin()`, `gateQuestion()`, `holdReason()`, `can(event)`, and `send(event)`.
- `src/continuum/kernel/phase-loop.machine.ts` exports `PhaseLoopMove`, `PhaseLoopFacts`, `PhaseLoopChart`, `createPhaseLoopChart(facts?, paused?)`, and `isPhaseWalk(order)`.
- `src/continuum/kernel/graph-run.machine.ts` exports `GraphNode`, `RunPorts`, and `runGraphActors(input, signal?)`; hosts supply `work`, `recordStart`, `recordLanded`, `recordFailed`, `recordInterrupted`, and `expand` through `RunPorts`.
- `src/continuum/kernel/planning-session.machine.ts` exports `PLANNING_MACHINE_VERSION`, `PLANNING_LIMITS`, `PlanningState`, `GATE_PROJECTION`, `CLAIM_STATES`, `ClaimState`, `BAR_STATES`, `BarState`, `GraphNodeInput`, `PlanningCommand`, `isRunnableGraph`, `planningNodeMachine`, and `planningSessionMachine`.
- `src/continuum/kernel/planning-driver.ts` exports `PersistedPlanningSession`, `PlanningSession`, and `createPlanningSession(options)`, with `state()`, `claim()`, `bar()`, `needsModel()`, `nodeIds()`, `nodeState(nodeId)`, `degradedNodes()`, `send(id, event)`, `persist()`, and `stop()`.
- `src/continuum/kernel/planning-shadow.ts` exports `ActorSnapshot`, `PlanningShadow`, and `planningShadow({env, stateDir, actorId, now?})`; within the supplied sources, it dynamically loads `createPlanningSession` from `src/continuum/kernel/planning-driver.ts` only when enabled.

## Contracts

- `phaseStateMachine` starts at `proposed`; `landed` is final. Paths are `proposed -> active`, `active -> gated|landed|held`, `gated -> active|held`, and `held -> gated|active|proposed`. `LAND` requires a non-empty string `evidenceRef`. `RESUME` targets `gated` when `holdOrigin === "gated"`, otherwise `active`; resume and repropose clear hold fields, and resume to `gated` leaves `gateQuestion` intact because `recordResumeToGated` does not clear it. Each accepted transition appends a `PhaseTransitionRecord` to `history`. In `src/continuum/kernel/driver.ts`, `send` returns `null` without sending when `can(event)` is false, otherwise returns the last history record or `null`.
- `src/continuum/kernel/phase-loop.machine.ts` runs `progress`, `decisions`, and `verdict` as parallel regions under `live`. `ATTEMPT` moves `ready -> discussing -> planning -> executing -> verifying`, with `verifying -> executing` also allowed; `CONFIRM_SHIP` requires `verifying` and no open items and targets `completed`. `OPEN` requires a new id, `RESOLVE` and `ESCALATE` require an open id, and `ESCALATE` changes no context. `RECORD_AUDIT` replaces any prior audit with the same id; the verdict is failing when at least one audit failed and none passed. `createPhaseLoopChart` restores `cleanedUp` when `cleanedUpAt` is set, `completed` when the last phase is `Ship`, otherwise a live region state derived from the last phase, open human items, and audits. `isPhaseWalk` checks every consecutive pair against a memoized map of chart-accepted followers.
- In `src/continuum/kernel/graph-run.machine.ts`, a node child starts in `ready`, invokes `ports.work` in `working`, records landing on success, records failure and reports `PARKED` on work error, and records interruption and reports `PARKED` on `STOP`. The graph actor spawns children for added `ready` nodes, starts a node only when every entry in `needs` is `landed` and the count of `working` nodes is below `concurrency`, calls `ports.expand` after a `LANDED` report, sets `stopping` on `STOP`, sends `STOP` to working children, and reaches its final `over` state when nothing is working. `runGraphActors` maps an already-aborted signal to `stopping: true` and forwards later aborts as `STOP`.
- `src/continuum/kernel/planning-session.machine.ts` requires `GRAPHED` nodes to pass `isRunnableGraph`: 1 to 256 nodes, ids of 1 to 128 characters, at most 64 dependencies per node, unique ids, all dependencies present, and no cycles. `NODE_START` is forwarded only when the node's dependencies are settled; in a node actor, `NODE_DONE` from `needsModel` requires `fallback === true`; `PASS` requires non-empty trimmed evidence of at most 4096 characters. The watchdog sends the lifecycle to `failed` on `EXPIRE` or after `inactivityMs` only when `inactivityMs > 0`.
- `src/continuum/kernel/planning-driver.ts` returns `"duplicate"` for an id already in its applied or kept sets, `"refused"` when the chart or target node actor cannot take the event or when `REPLAN` arrives with 1024 kept ids, and `"applied"` after sending. Non-loop event ids are kept in a 1024-entry insertion-ordered set; loop event ids (`DISTILLED`, `EXECUTE`, `VALIDATE`, `INCOMPLETE`, `REPLAN`) go to the kept set. Negative `inactivityMs` throws `RangeError`; larger values are clamped to 2147483647. `persist()` returns a structured clone of the XState persisted snapshot. Restore rejects a mismatched `PLANNING_MACHINE_VERSION` and throws `planning snapshot is malformed` for stored values that fail its structural, graph, settled-node, actor, or evidence checks; a restored session idle for at least its stored window receives `EXPIRE`, otherwise `TOUCH`.
- `src/continuum/kernel/planning-shadow.ts` returns `undefined` unless `env.ULTRATHINK_STATECHART === "shadow"`. Its `run` wrapper catches errors from restore, stepping, and persistence, records chart refusals as divergences, caps transition and divergence files at 1048576 bytes while counting dropped lines, and prunes actor files older than 7 days during a bounded scan.

## Connections

- `src/continuum/kernel/driver.ts`, `src/continuum/kernel/graph-run.machine.ts`, `src/continuum/kernel/phase-loop.machine.ts`, `src/continuum/kernel/phase-state.machine.ts`, `src/continuum/kernel/planning-driver.ts`, and `src/continuum/kernel/planning-session.machine.ts` import XState APIs from `./xstate/xstate.esm.js` in the same folder.
- `src/continuum/kernel/phase-loop.machine.ts` imports `PhaseLifecycle` and `PhaseName` types from `../../workflow/phase-loop.ts`.
- `src/continuum/kernel/planning-driver.ts` depends on `src/continuum/kernel/planning-session.machine.ts` for the session and node machines, limits, state names, and `isRunnableGraph`.
- `src/continuum/kernel/planning-session.machine.ts` imports the `GateState` type from `../../host/completion-gate.ts`.
- `src/continuum/kernel/planning-shadow.ts` imports `writeFileAtomic` from `../../claude/atomic.ts`, `GateState` from `../../host/completion-gate.ts`, `ProgressEvent` from `../../host/progress.ts`, types from `src/continuum/kernel/planning-driver.ts` and `src/continuum/kernel/planning-session.machine.ts`, and Node `node:crypto`, `node:fs`, and `node:path`.

## Review notes

- Check every changed transition against its guard, its context assignment, and the `from`/`to`/`event`/`at` values written to history in `src/continuum/kernel/phase-state.machine.ts`; a target change without a matching record action desynchronises state from `history`.
- Check `holdOrigin` handling for `HOLD`, `BLOCK`, and `GATE_REJECT` from both `active` and `gated`, since `RESUME` branches on that single field.
- In `src/continuum/kernel/phase-loop.machine.ts`, check `restore` against `lifecycle()` for every combination of last phase, open items, audit results, `cleanedUpAt`, and `paused`; precedence among `cleaned-up`, `completed`, `paused`, `awaiting-decision`, and `blocked` is order-sensitive.
- In `src/continuum/kernel/graph-run.machine.ts`, check `advance` for settled-node updates, newly spawned children, dependency checks, and the concurrency count computed from the updated map; also check that `expand` results with state `landed` or `parked` are not spawned or started.
- In `src/continuum/kernel/planning-driver.ts`, check any new stored field or state against `restoreStored`, `storedState`, and the node-actor reconstruction; restore accepts only values its checks reconstruct, and `persist` output must round-trip through them.
- In `src/continuum/kernel/planning-shadow.ts`, check sequence numbering, the special `EXPIRE` transition recorded after restore, and dropped-line accounting when either log file is already at the size cap.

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
- `src/workflow/phase-loop-log.ts`
- `src/workflow/phase-loop.ts`

## Files

- `src/continuum/kernel/driver.ts`
- `src/continuum/kernel/graph-run.machine.ts`
- `src/continuum/kernel/phase-loop.machine.ts`
- `src/continuum/kernel/phase-state.machine.ts`
- `src/continuum/kernel/planning-driver.ts`
- `src/continuum/kernel/planning-session.machine.ts`
- `src/continuum/kernel/planning-shadow.ts`
