<!-- openwiki:v1 {"module":"services/ultrathink/engine (2/2)","sourcesHash":"cb14323a98dba46ecc5e15687def2932b65e2b8fd20e05af036a2158a03b1bc6","sourceSha":"3ddf5085b2915fb047011666b10783f2e987fd13","sources":["services/ultrathink/engine/render.ts","services/ultrathink/engine/retention.ts","services/ultrathink/engine/sessions.ts","services/ultrathink/engine/text.ts"]} -->
# services/ultrathink/engine (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part renders finished plans for chat, lists stored sessions, sweeps expired state, and sanitises untrusted text for those outputs.

## Interface

`services/ultrathink/engine/render.ts` exports `ChatQuestion`, `RenderOptions`, `RenderedPlan`, `DEFAULT_MAX_CHARS` (`brief: 40_000`, `full: 80_000`), and `renderChatPlan(record, options)`, which builds the chat text, a `truncated` flag, and unanswered questions with defaults and `blocking` flags.

`services/ultrathink/engine/retention.ts` exports `SweepOptions`, `SweepResult`, `SweeperOptions`, `Sweeper`, `nextNamesBatch(dir, max, logger)`, `sweepStateDir(options)`, and `createSweeper(options)` with `start()` returning an idempotent stop function and `runNow()`.

`services/ultrathink/engine/sessions.ts` exports `SessionSummary`, `SessionCaller`, `GOAL_MAX_CHARS` (`120`), `sessionVisibleTo(stateDir, id, caller)`, `listSessions(stateDir, options)`, and `newestPlannedSessionId(stateDir, logger, caller)`.

`services/ultrathink/engine/text.ts` exports `oneLine(value, max?)`; `render.ts` and `sessions.ts` call it for identifiers, goals, questions, node fields, and answers.

## Contracts

In `services/ultrathink/engine/render.ts`, `renderChatPlan` floors and clamps `maxChars` at zero, strips `<​ORIGINAL>`, `<​GRAPH_OF_THOUGHT>`, `<​CLARIFICATIONS>`, tracker blocks/attributes/URLs, and a single outer XML wrapper from the specification, and indents multi-line node conclusions and thinking. Output is assembled from required units (header, request, specification, questions) before optional diagram and Graph of Thought wave units; when over budget it first shortens the specification to 55% of `maxChars`, then drops whole optional units, appends a truncation note, and finally hard-slices to `maxChars`. A closing sentence mentioning the wave tree is used only when the diagram unit is kept. Empty or fallback graphs produce no wave units.

In `services/ultrathink/engine/retention.ts`, `sweepStateDir` throws `TypeError` for a blank `stateDir` and `RangeError` for negative/non-finite `retentionDays` or non-integer/`&​lt;1` `maxEntries`; `retentionDays: 0` returns `disabled: true` without reading. Otherwise per-entry failures increment `errors` and the walk continues. Entries are `lstat`ed, only session-id names are considered, directory batches are capped (default `5000`), and JSON files over `1 MiB` or not parsing to an object are skipped. `running` jobs are kept at any age; journals whose `meta.json` status is not `planned`/`invalid`/`skipped` are kept until `4×` the retention window; a session record and its `.xml`, and a job and its answers directory, are deleted companion-first. `createSweeper` throws for a non-function `sweep` or non-positive/non-finite `intervalMs`, routes run errors to `onError`, suppresses overlapping `runNow()` calls, and does not run at construction.

In `services/ultrathink/engine/sessions.ts`, `listSessions` clamps `limit` to `1..20` (default `5`), caps candidates at `min(200, limit*4)` and examined sessions at `1000`, and returns `[]` on outer failure; `newestPlannedSessionId` returns `undefined` on failure. A session is listed only when a valid job or journal supplies status; a plan record alone only contributes goal, `nodeCount`, and `hasGraph`. Oversized plan records (&​gt;`1 MiB`) yield `nodeCount: null` and `hasGraph: null`. Visibility: an undefined caller or `owner: true` sees all; otherwise the session's named principal must equal `caller.principal`, and sessions naming no principal are hidden.

In `services/ultrathink/engine/text.ts`, `oneLine` replaces control characters with spaces, collapses whitespace, trims, and truncates to `max` UTF-16 units with `…`, backing off a trailing high surrogate.

## Connections

`services/ultrathink/engine/render.ts` depends on `SessionRecord`, `Clarification`, `ThoughtNode`, graph helpers (`dependencyLevels`, `isFallbackGraph`, `topoSort`), and sibling `graph-view.ts` and `text.ts`. `services/ultrathink/engine/retention.ts` uses `node:fs`/`node:path`, `platformTimers`, `../obs/log.ts`, `jobAnswersDir` from `headless.ts`, and `isSessionId` from `journal.ts`, maintaining module-level open-directory scans keyed by path and invalidated by device/inode change. `services/ultrathink/engine/sessions.ts` uses `node:fs`/`node:path`, `../obs/log.ts`, session-transition replay helpers, `isFallbackGraph`, `readJson`, `isSessionId`, and `oneLine`.

## Review notes

Check truncation ordering and whole-unit dropping in `render.ts` when adding sections, and that new untrusted fields go through `oneLine` or `fenced`/`indent`. In `retention.ts`, verify any new deletion path keeps the `lstat`/session-id/companion-first ordering and increments `skipped` versus `errors` consistently. In `sessions.ts`, check principal scoping in both `summarize` and `sessionVisibleTo` together, and preserve the `null` versus `0`/`false` distinction for unread records.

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
