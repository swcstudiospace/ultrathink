<!-- openwiki:v1 {"module":"src/substrate","sourcesHash":"fd03e09506e700c121d0a93302af065c1f8f5cd70b8e171769bbf49b55488370","sourceSha":"dbcd2c93e10296b87bfa57845b8f5535084b3e5d","sources":["src/substrate/brief.ts","src/substrate/dataplane-cli.ts","src/substrate/dataplane-continuum.ts","src/substrate/dataplane-lifecycle.ts","src/substrate/dataplane-records.ts","src/substrate/dataplane.test-support.ts","src/substrate/dataplane.ts","src/substrate/inject.ts","src/substrate/surface.ts","src/substrate/tool-receipts.ts"]} -->
# src/substrate

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the optional Agent Substrate integration, covering brief retrieval, event and data-plane reporting, plan lifecycle checks, and sanitisation of substrate text before use.

## Interface

Exported brief functions in `src/substrate/brief.ts` are `resolveSubstrate`, `boundedLine`, `fetchBrief`, and `emitEvent`, with types `SubstrateTarget`, `BriefInput`, `BriefResult`, `BriefFailure`, `EmitInput`, and `SubstrateGatewayBinding`. `fetchBrief` returns text, state, and optional failure, plane, and detail fields; `emitEvent` returns a boolean.

`src/substrate/dataplane.ts` exports `createDataplane`, `factDigest`, `splitDigest`, `Fact`, `Dataplane`, and `DataplaneOptions`. `Dataplane` provides `report`, `create`, `act`, `registerGraph`, `ceilingGrant`, `overlaps`, `dispatch`, `compare`, `drift`, `fence`, `constraintClosure`, and `evidenceClosure`. `src/substrate/dataplane-records.ts` exports `publishSpec`, `recordClosure`, `recordAssumptions`, `recordFollowUp`, `settleFollowUp`, and `openSaga`. `src/substrate/dataplane-lifecycle.ts` exports state helpers `readPlanState`, `writePlanState`, `hostId`, and `lifecycleContext`, plus `publishPlan`, `reportSpec`, `fenceRefusal`, `startNode`, `closeNode`, `changedLines`, `reportShellEffects`, `reportTrackerLookup`, `reportTrackerResults`, `trackTodos`, and `reportToolEffects`. `src/substrate/dataplane-continuum.ts` exports `recordContinuumTransition` and `createDataplaneTransitionSink`. `src/substrate/dataplane-cli.ts` exports `runDataplaneCommand`, returning `{code, text}`. `src/substrate/inject.ts` exports `sanitizeBrief` and `BRIEF_TRUNCATED_MARKER`. `src/substrate/surface.ts` exports `isSurfaceName`, `SUBSTRATE_SURFACES`, `PRIME_AGENT_HOST`, `hostToSurface`, `hostToEventSurface`, and `resolveSubstrateToken`. `src/substrate/tool-receipts.ts` exports `offerReceipt`, `createReceiptSink`, `ReceiptSink`, and `DispatchedCall`. `src/substrate/dataplane.test-support.ts` exports `fakeSubstrate`, `FakeSubstrate`, and `DATAPLANE_ENV` for tests.

## Contracts

In `src/substrate/brief.ts`, `resolveSubstrate` returns `undefined` when `SUBSTRATE_DISABLED=1` or no URL is present; environment URL takes precedence over config and trailing slashes are stripped. `fetchBrief` catches failures and returns `state:"none"` with reasons such as `disabled`, `no-url`, `timeout`, `unreachable`, `unauthorized`, `bad-request`, `http-<​status>`, `redirect refused`, `url refused: <​reason>`, or `surface-mismatch`. It retries only a recognised 403 surface-mismatch, once, without `surface`, and only with at least 300 ms remaining. Bodies are capped, truncated briefs are labelled degraded, and `boundedLine` collapses controls and whitespace to at most 160 characters. `emitEvent` returns `false` for disabled, missing, refused, aborted, or failed sends.

In `src/substrate/dataplane.ts`, `createDataplane` returns `undefined` unless `ULTRATHINK_DATAPLANE=1`, a substrate target exists, and `checkServiceUrl` accepts the URL. Reports return booleans; queries return `{ok:true,result}` or `{ok:false,reason}`. After three unanswered calls it suppresses requests for 30,000 ms. `src/substrate/inject.ts` removes C0/C1 controls except tab and newline, caps output at `HANDOFF_MAX_CHARS`, appends the truncation marker within that cap, and avoids splitting a surrogate pair. `src/substrate/dataplane-cli.ts` rejects unknown, misplaced, repeated, or missing flag values with exit code 2; only `owner` may repeat. Lifecycle state in `src/substrate/dataplane-lifecycle.ts` is keyed by graph IDs matching its `PLAN_ID` pattern, unreadable state reads as `{}`, and writes merge patches.

## Connections

`src/substrate/brief.ts` depends on `../gateway/substrate.ts`, `../gateway/settings.ts`, `../gateway/types.ts`, `../net/body.ts`, `../net/safe-url.ts`, `../recall/plane.ts`, and local `src/substrate/surface.ts`. `src/substrate/dataplane.ts` reuses `resolveSubstrate`, token and surface helpers, `readBodyPrefix`, and `checkServiceUrl`. `src/substrate/dataplane-lifecycle.ts` uses records from `src/substrate/dataplane-records.ts`, atomic writes, secret redaction, git execution through `Run`/`defaultRun`, and plan, tracker, lesson, and clarification types. `src/substrate/dataplane-cli.ts` loads config, host, and state-directory helpers. `src/substrate/tool-receipts.ts` posts receipts to `/events` using the same target, token, surface, and URL helpers.

## Review notes

Check changes to timeout composition, caller abort handling, redirect mode, body caps, and the single surface-mismatch retry in `src/substrate/brief.ts`. Verify token precedence, surface-name validation, and file-read failure behaviour in `src/substrate/surface.ts`. For data-plane changes, check fact action names and payload shapes, digest input serialisation, failure counting, and query field extraction. For lifecycle changes, check cited-path extraction, diff and rename handling, held-node calculation, and state-file merging.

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
- `src/substrate/dataplane-continuum.ts`
- `src/substrate/dataplane-lifecycle.ts`
- `src/substrate/dataplane-records.ts`
- `src/substrate/dataplane.test-support.ts`
- `src/substrate/dataplane.ts`
- `src/substrate/inject.ts`
- `src/substrate/surface.ts`
- `src/substrate/tool-receipts.ts`
