<!-- openwiki:v1 {"module":"services/ultrathink/engine (2/2)","sourcesHash":"f94a1246713594af5861b9333623fd2e5f9df4b6a683b426c9172a0f9c40f433","sourceSha":"71f6ed801b4125c467ac3dd40ecc0bcfe3747bea","sources":["services/ultrathink/engine/record-evidence.ts","services/ultrathink/engine/render.ts","services/ultrathink/engine/retention.ts","services/ultrathink/engine/sessions.ts","services/ultrathink/engine/text.ts"]} -->
# services/ultrathink/engine (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module projects persisted ultrathink session records into delivered results and chat text, lists sessions in a connector state directory, and sweeps expired state from that directory.

## Interface

- `services/ultrathink/engine/record-evidence.ts` exports `resultStageMetrics`, `buildBranchEvidence`, `canonicalPlanText`, `planDigestOf`, and `buildResultProvenance`, plus the types `ResultStageMetrics`, `RecordedBranchSummary`, `RecordedSelectedBranch`, `RecordedNodeEvidence`, `BranchEvidence`, and `ResultProvenance`. `buildResultProvenance` calls `planDigestOf`, which calls `canonicalPlanText`.
- `services/ultrathink/engine/render.ts` exports `renderChatPlan`, `DEFAULT_MAX_CHARS`, and the types `ChatQuestion`, `RenderOptions`, and `RenderedPlan`. `renderChatPlan` internally uses `buildGraphView` and `renderGraphBlock` from `services/ultrathink/engine/graph-view.ts` and `oneLine` from `services/ultrathink/engine/text.ts`.
- `services/ultrathink/engine/retention.ts` exports `sweepStateDir`, `createSweeper`, and `nextNamesBatch`, plus `SweepOptions`, `SweepResult`, `SweeperOptions`, and `Sweeper`. `createSweeper` runs the injected `sweep` function through its timer or `runNow`.
- `services/ultrathink/engine/sessions.ts` exports `listSessions`, `newestPlannedSessionId`, `sessionVisibleTo`, `GOAL_MAX_CHARS`, and the types `SessionSummary` and `SessionCaller`.
- `services/ultrathink/engine/text.ts` exports `oneLine`, used by the render and session-listing code in the given sources. No callers outside these files are shown.

## Contracts

- In `services/ultrathink/engine/record-evidence.ts`, absent inputs produce `undefined` rather than empty results. `buildBranchEvidence` caps nodes at 24 and branches per node at 16, bounds text fields, includes branch conclusions only for the selected branch, requires the fallback winner to appear among projected rows, and always returns `source: "persisted-record"` with `authenticated: false`. `canonicalPlanText` returns `undefined` when neither spec XML nor graph exists or when canonicalisation exceeds depth 32 or the 4 MiB budget; `planDigestOf` is `undefined` in the same cases. `buildResultProvenance` always sets `authenticated: false` and emits `sessionId` only when no valid correlation id is found.
- In `services/ultrathink/engine/render.ts`, `renderChatPlan` floors and clamps `maxChars` at zero, shortens the specification first to 55% of the cap, then drops whole optional units before required ones, sets `truncated`, appends the truncation note when units are dropped, and finally hard-slices to `max`. Only unanswered clarifications enter `questions`.
- In `services/ultrathink/engine/retention.ts`, `sweepStateDir` throws `TypeError` or `RangeError` only for invalid options; `retentionDays: 0` returns `disabled: true` without reading. Paths are `lstat`ed so symlinks are not followed, only session-id names are considered, unparsable or oversized files are skipped, and per-file failures increment `errors` while the sweep continues. `running` jobs are kept at any age; unfinished journals are kept until the stuck cutoff at four retention windows. Specs and job answers are deleted before their owning record. `createSweeper` validates its options, suppresses re-entrant `runNow`, routes sweep errors to `onError`, and makes `start` idempotent.
- In `services/ultrathink/engine/sessions.ts`, a session is listed only when a job or journal supplies its status; a plan record alone only enriches. `listSessions` clamps `limit` to 1..20, caps directories, candidates, and examined sessions, and returns `[]` on failure. Oversized plan records yield `nodeCount: null` and `hasGraph: null`. Visibility requires an owner, no caller, or a matching principal.
- `oneLine` in `services/ultrathink/engine/text.ts` replaces control characters with spaces, collapses whitespace, trims, and truncates without splitting a surrogate pair.

## Connections

- `services/ultrathink/engine/record-evidence.ts` depends on `SessionRecord`, `projectStageMetrics`, `sha256Hex`, and `isCorrelationId`.
- `services/ultrathink/engine/render.ts` depends on graph ordering and fallback checks, `ThoughtNode`, `Clarification`, and the graph-view helpers.
- `services/ultrathink/engine/retention.ts` depends on Node filesystem and path APIs, `platformTimers`, the logger, `jobAnswersDir`, and `isSessionId`. Its module-level `scans` map persists directory handles between sweeps.
- `services/ultrathink/engine/sessions.ts` depends on Node filesystem APIs, the logger, session-transition replay, `isFallbackGraph`, `readJson`, `isSessionId`, and `oneLine`.

## Review notes

- Check that any new record field stays bounded, defensively typed, and absent rather than fabricated when the record lacks it.
- Check that digest inputs, correlation-id precedence, and the `authenticated: false` literals do not change silently.
- Check render ordering: required units before optional ones, diagram-dependent closing text, and the `maxChars` ceiling in every path.
- Check retention deletion order, symlink handling, principal visibility, and the caps in both sweeping and listing before raising or bypassing them.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/faults.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/mcp/tool-host.ts`
- `services/ultrathink/mcp/tools-connector.ts`
- `services/ultrathink/routes/router.ts`
- `services/ultrathink/server.ts`
- `services/ultrathink/ui/fixtures.ts`
- `services/ultrathink/worker/mirror.ts`

## Files

- `services/ultrathink/engine/record-evidence.ts`
- `services/ultrathink/engine/render.ts`
- `services/ultrathink/engine/retention.ts`
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/engine/text.ts`
