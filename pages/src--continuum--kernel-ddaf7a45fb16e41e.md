<!-- openwiki:v1 {"module":"src/continuum/kernel","sourcesHash":"a50627e567dc4352a6e2257d6cdc52e160151c4eaa2957033acaf5cee32a21ca","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/continuum/kernel/driver.ts","src/continuum/kernel/phase-state.machine.ts","src/continuum/kernel/planning-driver.ts","src/continuum/kernel/planning-session.machine.ts","src/continuum/kernel/planning-shadow.ts"]} -->
# src/continuum/kernel

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module contains the state machines for continuum phase nodes and planning sessions, plus the drivers and shadow observer that expose them without exposing the underlying actor library directly.

## Interface

`src/continuum/kernel/driver.ts` exports `PhaseState`, `PhaseNode`, and `createPhaseNode({nodeId, title, owner})`. `PhaseNode` exposes `state()`, `holdOrigin()`, `gateQuestion()`, `holdReason()`, and `send(event)`, which returns the appended `PhaseTransitionRecord` or `null`. `src/continuum/kernel/phase-state.machine.ts` exports `PHASE_MACHINE_VERSION`, `PhaseTransitionRecord`, `PhaseContext`, `PhaseEvent`, and `phaseStateMachine`.

`src/continuum/kernel/planning-driver.ts` exports `PersistedPlanningSession`, `PlanningSession`, and `createPlanningSession(options)`. `PlanningSession` exposes `state()`, `claim()`, `bar()`, `needsModel()`, `nodeIds()`, `nodeState()`, `degradedNodes()`, `send(id, event)` returning `"applied" | "duplicate" | "refused"`, `persist()`, and `stop()`. `src/continuum/kernel/planning-session.machine.ts` exports `PLANNING_MACHINE_VERSION`, `PLANNING_LIMITS`, `PlanningState`, `GATE_PROJECTION`, `CLAIM_STATES`/`ClaimState`, `BAR_STATES`/`BarState`, `GraphNodeInput`, `PlanningCommand`, `isRunnableGraph`, `planningNodeMachine`, and `planningSessionMachine`.

`src/continuum/kernel/planning-shadow.ts` exports `ActorSnapshot`, `PlanningShadow`, and `planningShadow({env, stateDir, actorId, now?})`, returning `undefined` unless `env.ULTRATHINK_STATECHART === "shadow"`. Within the given source, `planning-shadow.ts` is the only caller of `createPlanningSession`; the drivers are the callers of `createActor` on the machines.

## Contracts

In the phase machine, the only transitions are `proposed → active`, `active → gated|landed|held`, `gated → active|held`, `held → active|gated|proposed`, and `landed` is final. `LAND` requires a non-empty `evidenceRef`. `RESUME` from `held` targets `gated` when `holdOrigin === "gated"`, otherwise `active`; `HOLD`/`BLOCK` from `gated` keep `gateQuestion` set, while `GATE_REJECT` clears it and sets `holdOrigin: "gated"`. Each accepted transition appends one history record; `createPhaseNode.send` checks `can(event)` first and returns `null` without sending when refused.

In the planning machine, stages run `uplift → graph → tot → clarify → distill → ready → executing → validating → complete|partialFailure`, with `CANCEL` to `failed` from planning, `ready`, `executing`, `validating`, and `partialFailure`, and `REPLAN` from `ready`/`partialFailure` back to `distill`. `GRAPHED` requires `isRunnableGraph`: 1–256 nodes, unique non-empty ids of at most 128 chars, at most 64 dependencies each, all dependencies present, and acyclic. Entering `tot` spawns one node actor per graph node; `NODE_START` requires settled dependencies, and a node in `needsModel` can reach `done` only with `fallback: true`. `PASS` requires trimmed non-empty evidence of at most 4096 chars. The `claim` and `bar` regions advance only on their named events.

`createPlanningSession` throws `RangeError` for negative `inactivityMs` and clamps it to 2,147,483,647. Duplicate ids (in `applied` or `kept`) return `"duplicate"`; ids in the loop set (`DISTILLED`, `EXECUTE`, `VALIDATE`, `INCOMPLETE`, `REPLAN`) go to `kept` (capped at 1024, after which `REPLAN` is refused) and other ids to `applied` (capped at 1024, oldest evicted). A refused event records neither id. On restore, `restoreStored` throws on version mismatch and on any stored value outside what the machine could have produced, covering state/claim/bar combinations, graph consistency against `settled`/`degraded`/`stopped`/`orphaned`, evidence only in `complete`, and node children only in `tot`. `persist()` returns a `structuredClone` of the actor snapshot.

The shadow observer catches all errors inside its `run` wrapper, appends at most 1 MiB per transition/divergence file (counting dropped lines), prunes actor files older than 7 days over at most 100 scanned entries, and names actor files by the first 32 hex chars of the SHA-256 of `actorId`.

## Connections

`src/continuum/kernel/driver.ts`, `src/continuum/kernel/planning-driver.ts`, and `src/continuum/kernel/planning-session.machine.ts` import from `./xstate/xstate.esm.js` inside this folder; `src/continuum/kernel/phase-state.machine.ts` likewise. The planning machine imports the `GateState` type from `../../host/completion-gate.ts`. `src/continuum/kernel/planning-shadow.ts` imports `node:crypto`, `node:fs`, `node:path`, `writeFileAtomic` from `../../claude/atomic.ts`, types from `../../host/completion-gate.ts` and `../../host/progress.ts`, and lazily `require`s `./planning-driver.ts` only when enabled.

## Review notes

When changing a transition, check the matching `record*` action in the same edit: `from`/`to` strings, `origin`, and which context fields are set or cleared must stay consistent with the target state, especially `holdOrigin`/`gateQuestion` across `HOLD`, `BLOCK`, `GATE_REJECT`, `RESUME`, and `REPROPOSE`. When changing planning states or limits, check `storedState`, `AFTER_PLANNING`, `MODEL_STAGES`, `restoreStored`, and `GATE_PROJECTION` together, since restore validation restates the machine's invariants by hand. When changing `PlanningCommand`, check the driver's per-node `can` check, `LOOP_EVENTS`, and the shadow's `FOLLOWED`/`advance`/`loseNodes` walks. When changing the shadow, check that no path throws to the caller, writes outside `<​stateDir>/statechart/`, or loads the driver while the flag is off.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/mcp/tool-host.ts`
- `src/claude/hook.ts`
- `src/continuum/actor-system.ts`
- `src/continuum/log.ts`
- `src/host/omp.ts`
- `src/kb/build-node.ts`
- `src/ship/review-node.ts`

## Files

- `src/continuum/kernel/driver.ts`
- `src/continuum/kernel/phase-state.machine.ts`
- `src/continuum/kernel/planning-driver.ts`
- `src/continuum/kernel/planning-session.machine.ts`
- `src/continuum/kernel/planning-shadow.ts`
