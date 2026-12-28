<!-- openwiki:v1 {"module":"src/host (7/8)","sourcesHash":"676fd1d49e1c01e2fe560e788050e24b6a49b38d41ad278b17c4c2a359d5357e","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["src/host/omp.ts","src/host/paths.ts","src/host/plan-store.ts","src/host/plan.ts","src/host/progress.ts","src/host/types.ts"]} -->
# src/host (7/8)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase adapts Ultrathink to multiple host runtimes, resolving host-scoped state and stored plans, running one planning entry point, reporting progress, and, for Omp, wiring in-session commands, dashboards, recall, swarm lanes, and plan delivery into host events.

### Interface (exported names and what calls them)

- In the visible part of `src/host/omp.ts` (part 2 of 2), the only export shown is the default export, the result of calling `createOmpExtension()`. Internally, handlers registered through `pi.registerCommand` dispatch `ultrathink-*` verbs, `ultrathink-ui`, `ultrathink-recall`, `ultrathink-skills`, and `ultrathink-swarm`; handlers registered through `pi.on` respond to `session_start`, `session_switch`, `session_shutdown`, `before_agent_start`, `agent_end`, `turn_start`, `tool_result`, and several activity events.
- `src/host/types.ts` exports `HOSTS`, `HostId`, and `isHostId`, used by `src/host/paths.ts` and `src/host/plan.ts` for host selection.
- `src/host/paths.ts` exports `isPlanningPath`, `stateDirForHost`, `resolveStateDirDetail`, `resolveStateDir`, and `StateDirDetail`. `src/host/plan.ts` calls `resolveStateDir`; `src/host/omp.ts` uses a local `stateDir(cwd)` whose definition is not in the visible part.
- `src/host/plan-store.ts` exports `StoredPlan`, `planKey`, `savePlan`, `loadPlan`, and `claimPlan`; `src/host/omp.ts` calls them through `saveReleased`, `recoverPlan`, `markPlanDelivered`, and `planRecordKey`-style key derivation.
- `src/host/plan.ts` exports `PlanRequest`, `PlanResponse`, `PlanOptions`, `wouldSkipPlanning`, and `planPrompt`. `src/host/omp.ts` calls `wouldSkipPlanning` before reusing a running flight.
- `src/host/progress.ts` exports `StageName`, `ProgressEvent`, `ProgressSink`, `createFdProgressSink`, and `parseProgressLine`; `ProgressSink` is the `PlanOptions.progress` type in `src/host/plan.ts`.

### Contracts (invariants and failure behaviour the code enforces)

- `src/host/paths.ts`: an `ULTRATHINK_STATE_DIR` override is accepted only when trimmed, non-empty, absolute, resolved inside the home directory, not the home directory itself, and not a planning path; each refusal in `resolveStateDirDetail` returns the host fallback plus `rejected: {value, reason}` with reason `empty`, `relative`, `outside-home`, `home-directory`, or `planning-path`.
- `src/host/plan-store.ts`: keys must match its URL-safe pattern or `savePlan` throws and `loadPlan` returns `"absent"` and `claimPlan` returns `"lost"`. `planId` and `planHash` must be supplied together and must satisfy `planGateHash(text)` and `plan-${hash.slice(0, 12)}`, both on save and on record parsing; a record whose fields mismatch yields `"unreadable"`. `savePlan` writes a `<​key>.json.tmp-<​pid>-<​16 hex>` file with mode `0o600`, renames it to `<​stateDir>/plans/<​key>.json`, and removes the temp file on error. `claimPlan` unlinks the record and returns `"claimed"`, `"lost"` on `ENOENT`, or `"unwritable"` otherwise.
- `src/host/plan.ts`: `planPromptTurn` returns `{context: "", skipped}` for disabled or child invocation, parent session, cron, empty prompt, command or preamble targets, non-uplift decisions, aborted signals, selection skips, and caught errors (`"engine-error"` with a redacted, 200-character cause label). An `invalidHost` request returns an unresolved `ModelResolution` with host `"unknown"` and does not use a detected host's route. `planPrompt` clears the turn carrier on a skip except when the turn was cancelled or the host was invalid.
- `src/host/progress.ts`: `createFdProgressSink` returns `undefined` unless `ULTRATHINK_PROGRESS_FD` is decimal digits forming a safe integer `>= 3`; a failed or stalled write increments `dropped` instead of throwing. `parseProgressLine` returns `undefined` for non-JSON, non-object, unknown `type`, non-finite `at`, or missing per-type required fields.
- In the visible part of `src/host/omp.ts`, display-only messages are sent with `{triggerTurn: false}`; `sendSessionText` and `sendSwarmCard` send nothing when `shutDown` is set or the live session id differs from the captured one. An insight lifetime is current only while it is `activeInsight`, not disposed, and not aborted; `teardownInsight` is idempotent and aborts the controller and disposes the dashboard at most once. Fallback text is clamped to 24 rows of 120 columns. A dashboard refresh publishes only the latest `refreshSeq`. Gate delivery returns `none` when the released plan hash or text was already delivered, a flight gets at most one gate aside, and planner relaunches stop after 3 attempts or once the run budget is exhausted.

### Connections (what it depends on)

- `src/host/paths.ts` depends on `node:os`, `node:path`, `detectHost` from `src/host/detect.ts`, and `HostId` from `src/host/types.ts`.
- `src/host/plan-store.ts` depends on `node:crypto`, `node:fs`, `node:path`, `errorCode` from `src/claude/atomic.ts`, and `planGateHash` from `src/host/completion-gate.ts`.
- `src/host/plan.ts` depends on config, Claude hook/state/transcript helpers, uplift detection and commands, the substrate brief, MCP and tracker gateways, engine selection, the plan carrier, the plan view, and correlation-id helpers; its selected engine's `complete` function is passed into `runPromptSubmit`.
- `src/host/progress.ts` depends only on `node:fs` `writeSync` plus the `ModelResolution` and `ActivityNotice` types.
- The visible part of `src/host/omp.ts` calls host-provided `pi` methods (`sendMessage`, `sendUserMessage`, `registerCommand`, `on`, `getThinkingLevel`) and identifiers defined outside the visible text, including `readInsightSnapshot`, `createInsightDashboard`, `CompletionGate`, `plan`, swarm lane helpers, recall helpers, and phase helpers.

### Review notes (what to check when it changes)

- Check every new send path in `src/host/omp.ts` for the captured-session and shutdown guard, the `triggerTurn: false` delivery options where the output is display-only, and idempotent teardown on switch and shutdown.
- Check changes to key derivation, record shape, or hash validation in `src/host/plan-store.ts` against the paired `planId`/`planHash` checks on both write and read, and against the 24-hour prune and orphan-temp rules.
- Check any new skip or error branch in `src/host/plan.ts` for whether it should clear the carrier, consume an armed skip-once, or return a `modelResolution`, and whether `wouldSkipPlanning` still mirrors it without consuming state.
- Check state-directory changes against all five rejection reasons and each host's environment variable in `stateDirForHost`; check progress changes against required-field validation and the bounded-retry write loop.

<!-- openwiki:generated -->

## Used by

- `conformance/omp-subject.ts`
- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/discovery-manifest.helpers.ts`
- `hooks/engine.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
- `scripts/standalone-smoke.ts`
- `services/ultrathink/chaos/pipeline/drive.ts`
- `services/ultrathink/chaos/pipeline/provider.ts`
- `services/ultrathink/chaos/pipeline/run.ts`
- `services/ultrathink/config/config.ts`
- `services/ultrathink/engine/headless.ts`
- `services/ultrathink/engine/journal.ts`
- `services/ultrathink/engine/plan-view.ts`
- `services/ultrathink/stdio/main.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`

## Files

- `src/host/omp.ts`
- `src/host/paths.ts`
- `src/host/plan-store.ts`
- `src/host/plan.ts`
- `src/host/progress.ts`
- `src/host/types.ts`
