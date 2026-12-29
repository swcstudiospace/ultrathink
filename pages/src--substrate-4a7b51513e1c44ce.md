<!-- openwiki:v1 {"module":"src/substrate","sourcesHash":"79a0897c723ec3a7476a5eec8fa7f4ff5c69dc9dc9f5a1086d7c7dc96eee7df2","sourceSha":"ffc033a0b263dde8463c3c3e4c04c56f5cd8e699","sources":["src/substrate/brief.ts","src/substrate/dataplane-cli.ts","src/substrate/dataplane-lifecycle.ts","src/substrate/dataplane-records.ts","src/substrate/dataplane.test-support.ts","src/substrate/dataplane.ts","src/substrate/inject.ts","src/substrate/surface.ts"]} -->
# src/substrate

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/substrate` is the optional Agent Substrate integration for fetching cross-agent briefs and reporting plan, node, tracker, and lifecycle facts to a configured server.

## Interface

- `src/substrate/brief.ts` exports `resolveSubstrate`, `boundedLine`, `fetchBrief`, and `emitEvent`, with types `SubstrateGatewayBinding`, `BriefInput`, `SubstrateTarget`, `BriefFailure`, `BriefResult`, and `EmitInput`. `fetchBrief` and `emitEvent` either call gateway functions or POST directly to `/brief` and `/events`. No external callers are shown in the provided source.
- `src/substrate/surface.ts` exports `isSurfaceName`, `SUBSTRATE_SURFACES`, `PRIME_AGENT_HOST`, `hostToSurface`, `hostToEventSurface`, and `resolveSubstrateToken`. These are called by `src/substrate/brief.ts` and `src/substrate/dataplane.ts` to map hosts, decide event surfaces, and resolve bearer tokens.
- `src/substrate/inject.ts` exports `BRIEF_TRUNCATED_MARKER` and `sanitizeBrief`; no caller is shown in the provided source.
- `src/substrate/dataplane.ts` exports `createDataplane`, `factDigest`, and `splitDigest`, with types `Dataplane`, `DataplaneOptions`, and `Fact`. The returned `Dataplane` provides `report`, `create`, `act`, `registerGraph`, `ceilingGrant`, `overlaps`, `dispatch`, `compare`, `drift`, `fence`, `constraintClosure`, and `evidenceClosure`.
- `src/substrate/dataplane-records.ts` exports `publishSpec`, `recordClosure`, `recordAssumptions`, `recordFollowUp`, `settleFollowUp`, and `openSaga`; `src/substrate/dataplane-lifecycle.ts` calls `publishSpec`, `recordClosure`, `recordAssumptions`, `settleFollowUp`, and `openSaga`.
- `src/substrate/dataplane-lifecycle.ts` exports `lifecycleContext`, `readPlanState`, `writePlanState`, `hostId`, `publishPlan`, `reportSpec`, `fenceRefusal`, `startNode`, `closeNode`, `changedLines`, `reportShellEffects`, `reportTrackerLookup`, `reportTrackerResults`, `trackTodos`, and `reportToolEffects`, with types `PlanState`, `TodoItem`, and `LifecycleContext`.
- `src/substrate/dataplane-cli.ts` exports `runDataplaneCommand` and `DataplaneCommandInput`. It parses verbs and flags, builds facts through `factOf`, and calls `createDataplane`, `startNode`, `closeNode`, `writePlanState`, and `hostId`.
- `src/substrate/dataplane.test-support.ts` exports `DATAPLANE_ENV`, `FakeSubstrate`, and `fakeSubstrate` for tests.

## Contracts

- `resolveSubstrate` returns `undefined` when `SUBSTRATE_DISABLED` is `"1"` or when no trimmed URL remains after removing trailing slashes. `SUBSTRATE_URL` takes precedence over the configured URL.
- `fetchBrief` returns a `BriefResult` instead of rejecting in the shown paths: disabled, missing URL, refused URL, aborted caller signal, timeout, unreachable server, HTTP errors, and surface mismatch are represented through `state: "none"` and a closed `BriefFailure` vocabulary. An empty successful body also returns `state: "none"` without a `reason`. It retries only a 403 matching the surface-mismatch pattern, only once, without `surface`, and only when at least 300 ms remain.
- Brief responses are capped through body-prefix reads: 256 KiB for briefs and 16 KiB for 403 refusal parsing. A truncated successful brief is marked `degraded` and labelled; `degraded` and `snapshot` header values also label the text. `boundedLine` replaces control and bidi-override characters with spaces, collapses whitespace, and truncates at 160 characters.
- `emitEvent` returns `false` for missing/disabled routing, an already-aborted signal, a refused URL when a bearer is present, non-OK routing, or a thrown request; it returns `response.ok` otherwise and cancels the response body.
- With a bearer, `src/substrate/brief.ts` applies `checkServiceUrl` before using the URL, and direct requests use `redirect: "error"`. In `src/substrate/dataplane.ts`, `createDataplane` returns `undefined` unless `ULTRATHINK_DATAPLANE` is `"1"` and `resolveSubstrate` yields a target whose URL passes `checkServiceUrl`; it tracks consecutive unanswered calls and stops posting during a 30-second cooldown after 3 failures.
- `resolveSubstrateToken` checks `SUBSTRATE_TOKEN`, then `SUBSTRATE_TOKEN_FILE`, then per-surface files. A surface not matching `/^[a-z0-9][a-z0-9-]{0,63}$/` stops the per-surface lookup and returns `null`. `hostToSurface` maps `prime-agent` to `pi`, known surfaces to themselves, and absent or unknown hosts to `claude-code`; `hostToEventSurface` returns `undefined` for `prime-agent`.
- `sanitizeBrief` removes C0 and C1 controls except tab and newline, caps output at `HANDOFF_MAX_CHARS`, appends the truncation marker when capped, and avoids ending the kept text after a high surrogate.
- Plan-state functions reject graph IDs not matching the shown `PLAN_ID` pattern by returning `{}` on read or doing nothing on write. Reads return `{}` for missing, unparsable, or non-record state. `writePlanState` merges the patch over existing state and swallows filesystem errors.
- `src/substrate/dataplane-records.ts` skips specs over 200,000 characters, limits recorded lessons to 16, criteria to 32, dependents to 64, truncates several text fields, and replaces identifiers outside the shown token pattern with a truncated `factDigest`.
- `src/substrate/dataplane-cli.ts` returns exit code `2` for usage errors, `1` for unsent or held work, and `0` for sent or clear results. Unknown, repeated, or malformed flags raise `UsageError`, except repeated `--owner` flags, which are accumulated.

## Connections

- `src/substrate/brief.ts` depends on `src/gateway/substrate.ts`, `src/gateway/settings.ts`, `src/gateway/types.ts`, `src/net/body.ts`, `src/net/safe-url.ts`, `src/recall/plane.ts`, and `src/substrate/surface.ts`.
- `src/substrate/dataplane.ts` depends on Node `crypto`, `src/net/body.ts`, `src/net/safe-url.ts`, `src/shared.ts`, `src/substrate/brief.ts`, and `src/substrate/surface.ts`. It posts events to `/events` and JSON-RPC tool calls to `/mcp`.
- `src/substrate/dataplane-lifecycle.ts` depends on Node filesystem, crypto, and path modules, plus `src/claude/atomic.ts`, `src/redact.ts`, `src/shared.ts`, `src/ship/run.ts`, `src/substrate/dataplane-records.ts`, and `src/substrate/dataplane.ts`; its types come from `src/hitl/types.ts`, `src/ship/types.ts`, `src/teach/types.ts`, and `src/track/types.ts`.
- `src/substrate/dataplane-records.ts` depends on `src/decisions/questions.ts` and types from `src/hitl/types.ts`, `src/teach/types.ts`, and `src/track/types.ts`.
- `src/substrate/dataplane-cli.ts` depends on Node filesystem, `src/config.ts`, `src/host/detect.ts`, `src/host/paths.ts`, `src/ship/types.ts`, `src/substrate/dataplane-lifecycle.ts`, and `src/substrate/dataplane.ts`.
- `src/substrate/inject.ts` depends only on `HANDOFF_MAX_CHARS` from `src/host/display-limits.ts` in the shown source.

## Review notes

- Check changes to URL selection, token precedence, surface mapping, and `prime-agent` handling together, because briefs, events, and data-plane calls share those boundaries through `src/substrate/brief.ts`, `src/substrate/surface.ts`, and `src/substrate/dataplane.ts`.
- Check that any new brief failure stays inside the `BriefFailure` union and does not include URLs, tokens, or unbounded server text in `reason` or `detail`.
- Check request caps, timeout composition with caller `AbortSignal`s, redirect handling, response-body cancellation, gateway versus direct routing, and the single surface-mismatch retry when touching `fetchBrief`, `emitEvent`, or the `Dataplane` post path.
- Check digest inputs and truncation limits when changing `factDigest`, `splitDigest`, spec recording, assumption recording, closure recording, or CLI fact construction, because later comparisons depend on the same digests.
- Check plan-state reads, merges, cited-path extraction, git command detection, shell-effect reporting, todo transitions, and hold propagation when changing `src/substrate/dataplane-lifecycle.ts`.
- Check `src/substrate/dataplane.test-support.ts` when changing `/events` bodies, `dataplane_query` names, `dataplane_act` handling, or default clear answers, because the fake encodes those request and reply shapes.

<!-- openwiki:generated -->

## Used by

- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `services/ultrathink/engine/budget-report.ts`
- `services/ultrathink/engine/ceiling-request.ts`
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
