<!-- openwiki:v1 {"module":"services/ultrathink/engine (2/2)","sourcesHash":"1372f7467ed5d7476e05a260fcf3305f198f6f729de323af1a76a99dce4f982a","sourceSha":"dbcd2c93e10296b87bfa57845b8f5535084b3e5d","sources":["services/ultrathink/engine/render.ts","services/ultrathink/engine/retention.ts","services/ultrathink/engine/sessions.ts","services/ultrathink/engine/text.ts"]} -->
# services/ultrathink/engine (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase renders finished ultrathink sessions for chat, lists stored sessions with principal scoping, periodically deletes aged state, and sanitises untrusted text to one line.

## Interface

- `services/ultrathink/engine/render.ts` exports `ChatQuestion`, `RenderOptions` (`detail: "brief" | "full"`, `maxChars`), `RenderedPlan` (`text`, `truncated`, `questions`), `DEFAULT_MAX_CHARS` (`brief: 40_000`, `full: 80_000`), and `renderChatPlan(record, options)`.
- `services/ultrathink/engine/retention.ts` exports `SweepOptions`, `SweepResult`, `SweeperOptions`, `Sweeper`, `nextNamesBatch(dir, max, logger)`, `sweepStateDir(options)`, and `createSweeper(options)`.
- `services/ultrathink/engine/sessions.ts` exports `SessionSummary`, `SessionCaller` (`principal`, `owner`), `GOAL_MAX_CHARS` (`120`), `sessionVisibleTo(stateDir, id, caller)`, `listSessions(stateDir, options)`, and `newestPlannedSessionId(stateDir, logger, caller)`.
- `services/ultrathink/engine/text.ts` exports `oneLine(value, max?)`. Within the given source it is called by `services/ultrathink/engine/render.ts` and `services/ultrathink/engine/sessions.ts`; no other callers are shown.

## Contracts

- `renderChatPlan` in `services/ultrathink/engine/render.ts` floors and clamps `maxChars` at 0, strips `<​ORIGINAL>`, `<​GRAPH_OF_THOUGHT>`, `<​CLARIFICATIONS>`, tracker blocks/attributes/URLs, and an outer XML wrapper from the specification, and returns `questions` containing only unanswered clarifications. If the composed text exceeds the cap it first shortens the specification to `floor(max * 0.55)` at a line or `>` boundary, then drops whole optional units (diagram, then Graph of Thought waves) after keeping required units, appends a truncation note, and finally hard-slices to `max`; the closing sentence mentions the wave tree only when a diagram unit is kept. Fallback or empty graphs contribute no waves and a node count of 0.
- `oneLine` in `services/ultrathink/engine/text.ts` replaces control characters with spaces, collapses whitespace, trims, and when truncating cuts to `max` UTF-16 units without splitting a surrogate pair, ending with `…`.
- `sweepStateDir` in `services/ultrathink/engine/retention.ts` throws `TypeError`/`RangeError` only for a blank `stateDir`, non-finite or negative `retentionDays`, or non-integer `maxEntries <​ 1`; `retentionDays: 0` returns `disabled: true` without reading. Otherwise per-entry failures increment `errors` or `skipped` and the walk continues. Only session-id names are considered; `lstat` classifies symlinks and non-files/directories as skipped. Jobs with `status === "running"` are kept at any age; jobs age by finite `updatedAt` else file mtime, and unparsable or status-less job files are skipped. Journals age by the newer of directory and `meta.json` mtime; unfinished journals (status not in `planned`/`invalid`/`skipped`, or absent) are kept until older than 4× the retention window. Session `.xml` specs are removed before their `.json` record, and orphan specs age by their own mtime.
- `createSweeper` in `services/ultrathink/engine/retention.ts` throws only for a non-function `sweep` or non-positive/non-finite `intervalMs`; `start()` is idempotent while running and returns an idempotent stop, `runNow()` returns `undefined` while a run is in progress or when the run throws, and thrown errors are routed to `onError` with a throwing `onError` swallowed.
- `listSessions` and `newestPlannedSessionId` in `services/ultrathink/engine/sessions.ts` never throw (returning `[]`/`undefined`). A session is listed only when a job or journal supplies a recognised status; a plan record alone is not listed. `limit` is clamped to 1..20 (default 5). Directory reads are capped at 5000 entries, examined sessions at 1000, candidates at `min(200, limit * 4)`, and plan records over 1 MiB are reported with `nodeCount: null` and `hasGraph: null` rather than parsed.
- Visibility in `services/ultrathink/engine/sessions.ts`: an undefined caller or `owner: true` sees all sessions; otherwise the session's named principal must equal `caller.principal`. A session naming no principal is invisible to a non-owner principal caller. `sessionVisibleTo` checks the job file first, then the journal meta, and returns `true` when neither exists.

## Connections

- `services/ultrathink/engine/render.ts` depends on `SessionRecord`, `Clarification`, and `ThoughtNode` types, on `dependencyLevels`, `isFallbackGraph`, and `topoSort` from the think graph, and on `buildGraphView`, `fenced`, and `renderGraphBlock` from `services/ultrathink/engine/graph-view.ts`.
- `services/ultrathink/engine/retention.ts` depends on `node:fs`/`node:path`, `platformTimers`, the logger in `services/ultrathink/engine/../obs/log.ts` (as imported), and `isSessionId` from `services/ultrathink/engine/journal.ts`. It holds module-level open directory scans keyed by path, validated by device/inode.
- `services/ultrathink/engine/sessions.ts` depends on `node:fs`/`node:path`, the same logger, `isFallbackGraph`, `readJson` from shared code, `isSessionId`, and `oneLine`.
- `services/ultrathink/engine/text.ts` has no imports.

## Review notes

- In `services/ultrathink/engine/render.ts`, check the keep-order in `renderChatPlan`: required units are fitted before optional ones, and the optional pass breaks at the first unit that does not fit rather than trying later smaller units. Check `shortenSpecification` boundary handling and that `extractQuestions` output stays consistent with the rendered questions section after truncation.
- In `services/ultrathink/engine/retention.ts`, check changes to the shared `scans` map in `nextNamesBatch` (resume position, close-on-end, device/inode invalidation), the spec-before-record deletion order, the journal dev/inode recheck immediately before `rmSync`, and the stuck-journal cutoff arithmetic.
- In `services/ultrathink/engine/sessions.ts`, check that principal scoping is applied before counting visited sessions in `walkVisible`, that oversized records keep the `null` (not zero/false) summary fields, and that status mappings for jobs and client journals stay distinct.
- In `services/ultrathink/engine/text.ts`, check truncation at surrogate boundaries and that callers relying on fixed caps pass the intended `max`.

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

- `services/ultrathink/engine/render.ts`
- `services/ultrathink/engine/retention.ts`
- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/engine/text.ts`
