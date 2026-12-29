<!-- openwiki:v1 {"module":"src/continuum/kernel/xstate (1/2)","sourcesHash":"d4396b4e20e4328362a69d6974b989e2c17a23d1212c9d3de3ef5aaa03152fc9","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/continuum/kernel/xstate/StateMachine-ae06a22b.esm.js","src/continuum/kernel/xstate/assign-1f0d7720.esm.js","src/continuum/kernel/xstate/log-6a5e50a8.esm.js","src/continuum/kernel/xstate/raise-effbee0c.esm.js","src/continuum/kernel/xstate/xstate-actors.esm.js","src/continuum/kernel/xstate/xstate-dev.esm.js","src/continuum/kernel/xstate/xstate.esm.d.ts"]} -->
# src/continuum/kernel/xstate (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This is a vendored XState runtime that defines state machines, executes their transitions, and runs them as actors with spawned children, delayed events, and persistence.

## Interface

`src/continuum/kernel/xstate/StateMachine-ae06a22b.esm.js` exports `StateMachine` as `S` and `StateNode` as `a`. `StateMachine` constructs a root `StateNode`, recursively constructs child nodes, and provides `provide`, `resolveState`, `transition`, `microstep`, `getTransitionData`, `getInitialSnapshot`, `start`, `getStateNodeById`, `getPersistedSnapshot`, and `restoreSnapshot`. `StateNode` provides `definition`, `toJSON`, `invoke`, `on`, `after`, `initial`, `next`, `events`, and `ownEvents`.

`src/continuum/kernel/xstate/raise-effbee0c.esm.js` exports the runtime core under single-letter aliases, including `Actor` as `A`, `createActor` as `c`, `createSystem` as `a`, `macrostep` as `e`, `evaluateGuard` as `E`, `createMachineSnapshot` as `M`, and action and guard creators such as `raise`, `cancel`, `spawnChild`, `stopChild`, `and`, `or`, and `not`. `Actor` calls `logic.transition`, `logic.getInitialSnapshot`, `logic.restoreSnapshot`, `logic.getPersistedSnapshot`, and optionally `logic.start`.

`src/continuum/kernel/xstate/assign-1f0d7720.esm.js` exports `assign` as `a`, whose returned function carries `type`, `assignment`, and `resolve`. `src/continuum/kernel/xstate/log-6a5e50a8.esm.js` exports `emit`, `sendTo`, `sendParent`, `forwardTo`, `enqueueActions`, `log`, and `SpecialTargets`. `src/continuum/kernel/xstate/xstate-actors.esm.js` exports `fromTransition`, `fromCallback`, `fromObservable`, `fromEventObservable`, `fromPromise`, and `createEmptyActor`, each returning logic objects consumed by `Actor`. `src/continuum/kernel/xstate/xstate-dev.esm.js` exports `getGlobal`, `registerService`, and `devToolsAdapter`. `src/continuum/kernel/xstate/xstate.esm.d.ts` re-exports `xstate`.

## Contracts

`StateNode` derives `id` from `config.id` or the machine id joined with its path using `.`; a compound node without `config.initial` throws during construction. `StateMachine.getStateNodeById` throws when the resolved id is absent from `idMap`. Initial-state resolution throws when a named initial target is not found, transition formatting throws when `""` is used as an `on` key, and target or child-state lookup throws for unresolvable paths.

`StateNode.next` selects the first candidate whose guard passes and wraps guard errors with the event type and state node id. `evaluateGuard` throws when a named guard has no implementation. `assign` resolution throws when snapshot context is undefined. Spawning by string name throws when the referenced actor logic is not implemented. `sendTo` and `raise` reject plain string events, and `sendTo` throws when a string target cannot be resolved to an actor.

`StateMachine.getInitialSnapshot` catches errors from pre-initial and initial processing and returns a cloned snapshot with `status: 'error'`. `Actor._initState` similarly stores an error snapshot when initial or restored state creation throws. `Actor.stop` throws for non-root actors, and `stopChild` through the actor scope throws when the target is not a child. Registering a second actor under the same system id throws. `macrostep` throws when microstep iterations exceed `machine.options.maxIterations`, which defaults from config with `Infinity` as the `StateMachine` fallback.

## Connections

The `StateMachine` chunk imports transition formatting, snapshot, guard, actor, and event helpers from the `raise` chunk and `assign` from the `assign` chunk. The `assign` chunk imports actor creation, referenced-actor resolution, snapshot cloning, and processing status from the `raise` chunk. The `log` chunk imports guard evaluation and other action creators from the `raise` chunk and `assign` from the `assign` chunk. The `raise` chunk imports `devToolsAdapter` from the `xstate-dev` chunk. The `xstate-actors` chunk imports `createActor` and the stop event constant from the `raise` chunk. Runtime execution depends on the actor system scheduler and clock for delayed events, on mailbox queuing inside `Actor`, and on the global `__xstate__` object when dev tools registration is invoked.

## Review notes

Check changes to node id and path construction, `idMap` registration, and initial-state handling against compound, parallel, history, and final node cases. Check guard, action, and delay resolution for inline functions, string names, and parameterized objects. Check exit, entry, history, and conflicting-transition logic for changes to node ordering or ancestor calculation. Check actor lifecycle changes across mailbox processing, deferred execution, child spawning and stopping, scheduler cancellation, error propagation to parents and observers, and snapshot persistence and restoration, especially revival of history values and actor references in context.

<!-- openwiki:generated -->

## Used by

- `src/continuum/kernel/driver.ts`
- `src/continuum/kernel/graph-run.machine.ts`
- `src/continuum/kernel/phase-loop.machine.ts`
- `src/continuum/kernel/phase-state.machine.ts`
- `src/continuum/kernel/planning-driver.ts`
- `src/continuum/kernel/planning-session.machine.ts`
- `src/ship/review-continuum.machine.ts`
- `src/ship/review-run.machine.ts`

## Files

- `src/continuum/kernel/xstate/StateMachine-ae06a22b.esm.js`
- `src/continuum/kernel/xstate/assign-1f0d7720.esm.js`
- `src/continuum/kernel/xstate/log-6a5e50a8.esm.js`
- `src/continuum/kernel/xstate/raise-effbee0c.esm.js`
- `src/continuum/kernel/xstate/xstate-actors.esm.js`
- `src/continuum/kernel/xstate/xstate-dev.esm.js`
- `src/continuum/kernel/xstate/xstate.esm.d.ts`
