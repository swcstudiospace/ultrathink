<!-- openwiki:v1 {"module":"services/ultrathink/engine (2/2)","sourcesHash":"12b1ca2757bba1087ea28ba51c2dfa9b49b8b3b046d63dda3242d9828c3d019a","sourceSha":"036184a2a32e8617cdcbeafefde88b5deac65292","sources":["services/ultrathink/engine/render.ts","services/ultrathink/engine/retention.ts","services/ultrathink/engine/sessions.ts","services/ultrathink/engine/text.ts"]} -->
# services/ultrathink/engine (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/ultrathink/engine` turns finished sessions into chat text, lists stored sessions, and deletes expired state files.

## Interface

- `services/ultrathink/engine/render.ts` exports `ChatQuestion`, `RenderOptions`, `RenderedPlan`, `DEFAULT_MAX_CHARS` (`brief: 40000`, `full: 80000`), and `renderChatPlan(record, options)`, which returns `{text, truncated, questions}` where `questions` contains only unanswered clarifications.
- `services/ultrathink/engine/text.ts` exports `oneLine(value, max?)`; it is called throughout `services/ultrathink/engine/render.ts` and for goals in `services/ultrathink/engine/sessions.ts`.
- `services/ultrathink/engine/retention.ts` exports `SweepOptions`, `SweepResult`, `SweeperOptions`, `Sweeper`, `nextNamesBatch(dir, max, logger)`, `sweepStateDir(options)`, and `createSweeper(options)` returning `{start, runNow}`. No caller of these exports appears in the supplied sources.
- `services/ultrathink/engine/sessions.ts` exports `SessionSummary`, `SessionCaller`, `GOAL_MAX_CHARS` (`120`), `sessionVisibleTo(stateDir, id, caller)`, `listSessions(stateDir, options?)`, and `newestPlannedSessionId(stateDir, logger?, caller?)`. No caller of these exports appears in the supplied sources.

## Contracts

- In `services/ultrathink/engine/render.ts`, `renderChatPlan` strips `<​ORIGINAL>`, `<​GRAPH_OF_THOUGHT>`, and `<​CLARIFICATIONS>` blocks, tracker blocks/attributes/URLs, and a single outer XML wrapper from the specification, and indents specification, conclusion, and thinking text. It builds required units (header, request, specification, questions) plus optional diagram and Graph-of-Thought wave units; when over `maxChars` it first shortens the specification to `floor(max * 0.55)`, then drops optional units in order, appends a truncation note, and finally hard-slices to `max`.
- In `services/ultrathink/engine/text.ts`, `oneLine` replaces control characters with spaces, collapses whitespace runs, trims, and when truncating cuts to at most `max` UTF-16 units ending in `…` without splitting a surrogate pair.
- In `services/ultrathink/engine/retention.ts`, `sweepStateDir` throws `TypeError` for a blank `stateDir` and `RangeError` for negative/non-finite `retentionDays` or `maxEntries <​ 1`; `retentionDays: 0` returns `disabled: true` without reading. It sweeps `jobs`, `journal`, and `sessions` children only for session-id names, uses `lstat` so symlinks are classified as `other` and skipped, caps each directory batch at `maxEntries` (default `5000`), and does not parse files over `1048576` bytes. Jobs with `status === "running"` are kept at any age; jobs age by finite `updatedAt` else file `mtime`. Journals whose `meta.json` status is not `planned`/`invalid`/`skipped` are kept until `4 * retentionDays` old; a journal directory is re-checked by `dev`/`ino` before recursive removal. Per-entry failures increment `errors` and the sweep continues.
- In `services/ultrathink/engine/retention.ts`, `createSweeper` throws for a non-function `sweep` or non-positive/non-finite `intervalMs`; `start()` is idempotent while running, `runNow()` returns `undefined` while a run is in progress or when the sweep throws, and a throwing `onError` is swallowed.
- In `services/ultrathink/engine/sessions.ts`, a session is listed only when a job or journal supplies its status; a plan record alone yields no summary. `listSessions` clamps `limit` to `1..20` (default `5`), examines at most `1000` sessions and `min(200, limit * 4)` candidates, and returns `[]` on outer failure; `newestPlannedSessionId` likewise returns `undefined` on failure. Records over `1048576` bytes produce `nodeCount: null` and `hasGraph: null` rather than zero/false.

## Connections

- `services/ultrathink/engine/render.ts` depends on `SessionRecord`, `Clarification`, `dependencyLevels`/`isFallbackGraph`/`topoSort`, `ThoughtNode`, and sibling `graph-view.ts` (`buildGraphView`, `fenced`, `renderGraphBlock`) and `text.ts`.
- `services/ultrathink/engine/retention.ts` depends on `node:fs` and `node:path`, `platformTimers`, `../obs/log.ts`, `jobAnswersDir` from `headless.ts`, and `isSessionId` from `journal.ts`.
- `services/ultrathink/engine/sessions.ts` depends on `node:fs` and `node:path`, `../obs/log.ts`, session-transition replay helpers, `isFallbackGraph`, `readJson`, `isSessionId`, and `oneLine`.
- `services/ultrathink/engine/text.ts` has no imports.

## Review notes

- When `services/ultrathink/engine/render.ts` changes, check the unit priority order, the `0.55` specification share, whether the diagram closing suffix appears only when the diagram unit is kept, and that the final slice still respects `maxChars`.
- When `services/ultrathink/engine/retention.ts` changes, check the module-level `scans` map resume/replacement behaviour, the jobs-before-journals-before-sessions order, the answers/spec deletion-before-record ordering, and that non-session-id names, symlinks, and unparsable JSON remain skipped rather than removed.
- When `services/ultrathink/engine/sessions.ts` changes, check the principal visibility fallback (job file takes precedence over journal meta; missing both returns visible), the ledger-versus-meta status selection when `metaMs >= ledgerMs` and statuses differ, and the candidate/examined caps.
- When `services/ultrathink/engine/text.ts` changes, check truncation at surrogate boundaries and that callers relying on fixed maxima (ids, titles, questions) still receive one-line output.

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
