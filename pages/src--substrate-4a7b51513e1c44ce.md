<!-- openwiki:v1 {"module":"src/substrate","sourcesHash":"c5007cbe39402959ff1de6cf2374bf70ae7763cf5b02614cc29e9ca02633e273","sourceSha":"576221551a42296649ed18c35072f6e06c8b0818","sources":["src/substrate/brief.ts","src/substrate/dataplane-cli.ts","src/substrate/dataplane-lifecycle.ts","src/substrate/dataplane-records.ts","src/substrate/dataplane.test-support.ts","src/substrate/dataplane.ts","src/substrate/inject.ts","src/substrate/surface.ts","src/substrate/tool-receipts.ts"]} -->
# src/substrate

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the optional Agent Substrate client for briefs, events, plan data-plane reporting and gating, brief sanitisation, surface/token resolution, and tool receipts.

## Interface

- `src/substrate/brief.ts`: `resolveSubstrate`, `boundedLine`, `fetchBrief`, `emitEvent`, and types `SubstrateGatewayBinding`, `BriefInput`, `SubstrateTarget`, `BriefFailure`, `BriefResult`.
- `src/substrate/surface.ts`: `isSurfaceName`, `SUBSTRATE_SURFACES`, `PRIME_AGENT_HOST`, `hostToSurface`, `hostToEventSurface`, `resolveSubstrateToken`.
- `src/substrate/inject.ts`: `BRIEF_TRUNCATED_MARKER`, `sanitizeBrief`.
- `src/substrate/dataplane.ts`: `createDataplane`, `factDigest`, `splitDigest`, `Dataplane`, `DataplaneOptions`, `Fact`.
- `src/substrate/dataplane-records.ts`: `publishSpec`, `recordClosure`, `recordAssumptions`, `recordFollowUp`, `settleFollowUp`, `openSaga`, `FollowUp`.
- `src/substrate/dataplane-lifecycle.ts`: `lifecycleContext`, `readPlanState`, `writePlanState`, `hostId`, `publishPlan`, `reportSpec`, `fenceRefusal`, `startNode`, `closeNode`, `changedLines`, `reportShellEffects`, `reportTrackerLookup`, `reportTrackerResults`, `trackTodos`, `reportToolEffects`, plus `PlanState`, `TodoItem`, `LifecycleContext`.
- `src/substrate/dataplane-cli.ts`: `runDataplaneCommand`, `DataplaneCommandInput`. It calls `createDataplane`, `startNode`, `closeNode`, `hostId`, `writePlanState`.
- `src/substrate/tool-receipts.ts`: `createReceiptSink`, `offerReceipt`, `ReceiptSink`, `DispatchedCall`.
- `src/substrate/dataplane.test-support.ts`: `DATAPLANE_ENV`, `fakeSubstrate`, `FakeSubstrate`.

Within the shown code, `src/substrate/dataplane-lifecycle.ts` calls the records functions from `src/substrate/dataplane-records.ts`, and both call `Dataplane` methods from `src/substrate/dataplane.ts`. No callers outside this module are shown.

## Contracts

- `fetchBrief` returns `BriefResult` and does not reject in shown paths: gateway errors, disabled state, missing URL, refused URL, timeout, redirect refusal and HTTP status become `state: "none"` with a closed `BriefFailure` vocabulary, or a labelled `complete`/`degraded`/`snapshot` text. One 403 surface-mismatch retry occurs, only with at least 300 ms of a 1500 ms default budget left. Bodies are capped at 256 KiB, refusal bodies at 16 KiB.
- `emitEvent` and `Dataplane.report` return `boolean`; `create`/`act` and queries return `{ok:true,result}|{ok:false,reason}`. `createDataplane` returns `undefined` unless `ULTRATHINK_DATAPLANE=1` and a substrate URL resolves. After 3 consecutive unanswered calls it suppresses requests for 30,000 ms.
- `resolveSubstrate` returns `undefined` when `SUBSTRATE_DISABLED=1` or no URL is set; `SUBSTRATE_URL` overrides config URL. Requests use `redirect: "error"`. In `src/substrate/brief.ts`, `checkServiceUrl` is applied when a bearer is present; in `src/substrate/dataplane.ts` and `src/substrate/tool-receipts.ts` it is applied regardless.
- `resolveSubstrateToken` tries `SUBSTRATE_TOKEN`, then `SUBSTRATE_TOKEN_FILE`, then per-surface files, validating surface names before joining paths, and returns `null` on unusable files. `hostToSurface` maps absent/unknown hosts to `claude-code` and `prime-agent` to `pi`; `hostToEventSurface` returns `undefined` for `prime-agent`.
- `sanitizeBrief` strips C0/C1 controls except tab and newline, caps at `HANDOFF_MAX_CHARS`, avoids splitting a high surrogate, and appends `[brief truncated]`.
- `runDataplaneCommand` never throws in shown code and returns exit `0`, `1`, or `2`; unknown, misspelt, repeated, missing-valued, and out-of-range flags become usage errors.
- `readPlanState`/`writePlanState` ignore graph IDs failing `PLAN_ID`; `writePlanState` swallows filesystem errors. `changedLines` returns at most 100 pre-image ranges.

## Connections

- `src/substrate/brief.ts` depends on `../gateway/substrate.ts`, `../gateway/settings.ts`, `../gateway/types.ts`, `../net/body.ts`, `../net/safe-url.ts`, `../recall/plane.ts`.
- `src/substrate/dataplane.ts` depends on `../net/body.ts`, `../net/safe-url.ts`, `../shared.ts`, `node:crypto`.
- `src/substrate/dataplane-lifecycle.ts` depends on `../claude/atomic.ts`, `../redact.ts`, `../ship/run.ts`, `../shared.ts`, and types from `../hitl/types.ts`, `../ship/types.ts`, `../teach/types.ts`, `../track/types.ts`.
- `src/substrate/dataplane-records.ts` depends on `../decisions/questions.ts` and types from `../hitl/types.ts`, `../teach/types.ts`, `../track/types.ts`.
- `src/substrate/dataplane-cli.ts` depends on `../config.ts`, `../host/detect.ts`, `../host/paths.ts`.
- `src/substrate/inject.ts` depends on `../host/display-limits.ts`; `src/substrate/tool-receipts.ts` depends on `../redact.ts`, `../net/safe-url.ts`.

## Review notes

- Check opt-in and disable precedence, URL policy application, and bearer handling whenever endpoint construction changes.
- Check timeout composition with caller `AbortSignal`, retry budget, body caps, and failure classification in `fetchBrief` and `Dataplane`.
- Check surface mapping, token precedence, and file-size limits in `src/substrate/surface.ts` against any new host or surface.
- Check flag parsing, digest use, and exit codes in `src/substrate/dataplane-cli.ts`; check plan-state merging, git parsing, and HOLD/CLEAR logic in `src/substrate/dataplane-lifecycle.ts`.
- Check caps and skips in `src/substrate/dataplane-records.ts` and receipt bounding, canonical JSON, and in-flight limits in `src/substrate/tool-receipts.ts`.

<!-- openwiki:generated -->

## Used by

- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `services/ultrathink/engine/budget-report.ts`
- `services/ultrathink/engine/ceiling-request.ts`
- `services/ultrathink/mcp/mcp.ts`
- `services/ultrathink/plane/main.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/stdio/main.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/gateway/loop-recall.ts`
- `src/gateway/trace.ts`
- `src/hitl/bus.ts`
- `src/host/grokbot-track.ts`
- `src/host/omp.ts`
- `src/host/plan.ts`
- `src/stack/substrate.ts`
- `src/stack/summary.ts`
- `src/uplift/commands.ts`

## Files

- `src/substrate/brief.ts`
- `src/substrate/dataplane-cli.ts`
- `src/substrate/dataplane-lifecycle.ts`
- `src/substrate/dataplane-records.ts`
- `src/substrate/dataplane.test-support.ts`
- `src/substrate/dataplane.ts`
- `src/substrate/inject.ts`
- `src/substrate/surface.ts`
- `src/substrate/tool-receipts.ts`
