<!-- openwiki:v1 {"module":"src/continuum/kernel/xstate (2/2)","sourcesHash":"dbcf33eaebc06f6ea02c73d9b7e1bcaf824c9f6c346b75cc72e91aa3031afc05","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/continuum/kernel/xstate/xstate.esm.js"]} -->
# src/continuum/kernel/xstate (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/continuum/kernel/xstate/xstate.esm.js` is the public entry point that re-exports the actor, machine, and action APIs and defines pure transition, event-assertion, clock, and actor-waiting helpers.

## Interface

Re-exported from `src/continuum/kernel/xstate/xstate-actors.esm.js`: `createEmptyActor`, `fromCallback`, `fromEventObservable`, `fromObservable`, `fromPromise`, `fromTransition`. Re-exported from `src/continuum/kernel/xstate/raise-effbee0c.esm.js`: `Actor`, `__unsafe_getAllOwnEventDescriptors`, `and`, `cancel`, `createActor`, `getStateNodes`, `interpret`, `isMachineSnapshot`, `matchesState`, `not`, `or`, `pathToStateValue`, `raise`, `spawnChild`, `stateIn`, `stop`, `stopChild`, `toObserver`. Re-exported from `src/continuum/kernel/xstate/StateMachine-ae06a22b.esm.js`: `StateMachine`, `StateNode`; from `src/continuum/kernel/xstate/assign-1f0d7720.esm.js`: `assign`; from `src/continuum/kernel/xstate/log-6a5e50a8.esm.js`: `SpecialTargets`, `emit`, `enqueueActions`, `forwardTo`, `log`, `sendParent`, `sendTo`.

Defined and exported here: `SimulatedClock`, `assertEvent`, `createMachine`, `getInitialMicrosteps`, `getInitialSnapshot`, `getMicrosteps`, `getNextSnapshot`, `getNextTransitions`, `initialTransition`, `mapState`, `setup`, `toPromise`, `transition`, `waitFor`. Internal callers shown: `setup` returns an object wiring `assign`, `sendTo`, `raise`, `log`, `cancel`, `stopChild`, `enqueueActions`, `emit`, `spawnChild`, plus a `createMachine` closure and an `extend` that calls `setup` again; `transition`, `initialTransition`, `getInitialSnapshot`, `getNextSnapshot`, `getMicrosteps`, and `getInitialMicrosteps` each call the unexported `createInertActorScope`. No external callers are shown.

## Contracts

- `assertEvent(event, type)` normalises `type` with `toArray` and throws an `Error` naming the JSON-stringified event unless some descriptor satisfies `matchesEventDescriptor(event.type, descriptor)`.
- `createMachine(config, implementations)` returns `new StateMachine(config, implementations)` with no added validation shown.
- `transition` and `initialTransition` replace the scope's `actionExecutor` with a collector and return `[nextSnapshot, executableActions]`; the shown code collects actions instead of invoking them. `getNextSnapshot` assigns `inertActorScope.self._snapshot = snapshot` before delegating to `actorLogic.transition`.
- `createInertActorScope` builds an actor via `createActor`, replaces `self.system` with a fresh `createSystem(self, { clock, logger })` taken from the original system, and supplies no-op `defer`, `stopChild`, `emit`, `logger`, and `actionExecutor`, with empty `id` and `sessionId`.
- `mapState` walks each atomic node in `snapshot._nodes` up its `parent` chain, skipping already-visited nodes, resolves `mapper.states` by `current.path`, and pushes `{ stateNode, result }` for each node with a `map` function.
- `getNextTransitions` processes atomic nodes in `_nodes` order, then each node's proper ancestors, de-duplicates state nodes by `id`, and pushes every entry of `s.transitions` plus `s.always` when present, without evaluating guards.
- `SimulatedClock.set(time)` throws `Unable to travel back in time` when `this._now > time`; `setTimeout`/`clearTimeout` set `_flushingInvalidated` from the current `_flushing` flag; `flushTimeouts` sorts by `start + timeout`, deletes and calls entries where `now() - start >= timeout`, and recurses instead of continuing when invalidated mid-flush.
- `toPromise` resolves with `actor.getSnapshot().output` on `complete` and rejects on `error`. `waitFor` checks the current snapshot before subscribing, resolves on the first predicate match, and rejects on error, on completion without a match, on timeout (default `Infinity`), or with `signal.reason` if the provided signal is already or later aborted; its dispose path clears the timer, unsubscribes, and removes the abort listener.

## Connections

`src/continuum/kernel/xstate/xstate.esm.js` imports helpers from `src/continuum/kernel/xstate/raise-effbee0c.esm.js` (`matchesEventDescriptor`, `toArray`, `isAtomicStateNode`, `createActor`, `createSystem`, `raise`, `cancel`, `stopChild`, `spawnChild`, `macrostep`, `createInitEvent`, `initialMicrostep`, `getProperAncestors`), `StateMachine` from `src/continuum/kernel/xstate/StateMachine-ae06a22b.esm.js`, `assign` from `src/continuum/kernel/xstate/assign-1f0d7720.esm.js`, `sendTo`, `log`, `enqueueActions`, `emit` from `src/continuum/kernel/xstate/log-6a5e50a8.esm.js`, and imports `src/continuum/kernel/xstate/xstate-dev.esm.js` for side effects.

## Review notes

- Check changes to `createInertActorScope` for effects on every helper that routes through it, especially the replaced `self.system` and `getNextSnapshot`'s direct `_snapshot` assignment.
- Check `waitFor` dispose races: synchronous resolution before `sub` is assigned, predicate exceptions, and timer/abort listener cleanup.
- Check `SimulatedClock.flushTimeouts` ordering and re-entrancy, including the comparator that never returns `0` for equal deadlines.
- Check `mapState` and `getNextTransitions` traversal order and `visited` de-duplication when state hierarchies or duplicate node ids change.
- Check `setup.extend` merge semantics: `actions`, `guards`, and `delays` are shallow-spread while `schemas` and `actors` are carried over unchanged.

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

- `src/continuum/kernel/xstate/xstate.esm.js`
