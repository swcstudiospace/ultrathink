<!-- openwiki:v1 {"module":"services/ultrathink/engine (2/2)","sourcesHash":"1c813ff0c4bf071c76d1edfcbd517afc15adab9e6924ee38df231b6328856668","sourceSha":"156ba13d9dda34e9c215a985ec885c3b9a64b957","sources":["services/ultrathink/engine/render.ts","services/ultrathink/engine/retention.ts","services/ultrathink/engine/sessions.ts","services/ultrathink/engine/text.ts"]} -->
# services/ultrathink/engine (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/ultrathink/engine` renders finished plans for chat, lists stored sessions with caller scoping, sweeps expired state, and normalises untrusted text to one line.

## Interface

- `services/ultrathink/engine/render.ts`: exports `ChatQuestion`, `RenderOptions`, `RenderedPlan`, `DEFAULT_MAX_CHARS` (`brief: 40_000`, `full: 80_000`), and `renderChatPlan(record, options)`, which returns `{text, truncated, questions}`.
- `services/ultrathink/engine/retention.ts`: exports `SweepOptions`, `SweepResult`, `SweeperOptions`, `Sweeper`, `nextNamesBatch(dir, max, logger)`, `sweepStateDir(options)`, and `createSweeper(options)` returning `{start, runNow}`.
- `services/ultrathink/engine/sessions.ts`: exports `SessionSummary`, `SessionCaller`, `GOAL_MAX_CHARS` (120), `sessionVisibleTo(stateDir, id, caller)`, `listSessions(stateDir, options)`, and `newestPlannedSessionId(stateDir, logger, caller)`.
- `services/ultrathink/engine/text.ts`: exports `oneLine(value, max?)`; used internally by `render.ts` and `sessions.ts` for ids, goals, questions, and node fields.

## Contracts

- `renderChatPlan` floors and clamps `maxChars` at 0, strips `<​ORIGINAL>`, `<​GRAPH_OF_THOUGHT>`, `<​CLARIFICATIONS>`, tracker blocks/attributes/URLs, and an outer XML wrapper from the specification, indents multi-line node text, and fences request/specification bodies. Over budget it first shortens the specification to 55% of the cap at a line or `>` boundary, then keeps required units (header, request, specification, questions) before optional units (diagram, Graph of Thought waves) in order, stopping at the first that does not fit, and finally hard-slices to `max`. Unanswered clarifications become `ChatQuestion[]` with optional `default` and `blocking` always set from `item.blocking === true`.
- `oneLine` replaces control characters with spaces, collapses whitespace runs, trims, and when over `max` truncates without splitting a high surrogate, appending `…`.
- `sweepStateDir` throws `TypeError` for a blank `stateDir` and `RangeError` for non-finite/negative `retentionDays` or non-integer/`&​lt;1` `maxEntries`; `retentionDays: 0` returns `disabled: true` without reading. It `lstat`s every path, only considers `isSessionId` names, caps each batch at `maxEntries` (default 5000) via resumable `nextNamesBatch` scans keyed by device/inode, and counts `removed`/`kept`/`skipped`/`errors` instead of throwing per-entry. Running jobs are kept at any age; jobs need a JSON object with string `status`; sessions delete `<​id>.xml` before `<​id>.json`; journals use the newer of directory/`meta.json` mtime, keep unfinished statuses until `4 * retentionDays`, skip non-file/oversized/unparsable `meta.json`, and re-check device/inode before recursive removal. Files over 1 MiB are not parsed.
- `createSweeper` throws for a non-function `sweep` or non-positive/non-finite `intervalMs`; `start()` is idempotent and returns an idempotent stop, `runNow()` returns `undefined` while a run is in progress or on throw, and throws from `sweep`/`onResult` are routed to `onError` whose own throws are swallowed.
- `listSessions` never throws (returns `[]`), clamps `limit` to 1..20 (default 5), examines at most 1000 candidates and collects at most `min(200, limit*4)`. A session is listed only with a valid job status (`running|planned|failed|invalid|skipped`) or a journal meta; a plan record alone is not listed. Oversized plan records (&​gt;1 MiB) yield `nodeCount: null, hasGraph: null`. Visibility: `caller === undefined` or `owner` sees all; otherwise the session's named principal must equal `caller.principal`, and a session naming none is hidden.

## Connections

- `render.ts` depends on `SessionRecord`, `Clarification`, `dependencyLevels`/`isFallbackGraph`/`topoSort`, `ThoughtNode`, and local `graph-view.ts` (`buildGraphView`, `fenced`, `renderGraphBlock`) and `text.ts`.
- `retention.ts` depends on `node:fs`/`node:path`, `platformTimers`, `../obs/log.ts`, and local `journal.ts` (`isSessionId`).
- `sessions.ts` depends on `node:fs`/`node:path`, `../obs/log.ts`, `session-transitions.ts` (`latestTransitionMs`, `readSessionTransitions`, `replaySessionStatus`), `isFallbackGraph`, `readJson`, local `journal.ts`, and `text.ts`. For client sessions it replays the transition ledger for status/timestamp, falling back to meta fields, with a newer differing meta winning over the ledger tail.

## Review notes

- Check cap arithmetic and unit ordering in `render.ts` together: changing shares, the truncation note, or the closing diagram sentence can push required sections out or exceed `maxChars`.
- Check any new session-id, suffix, or status handling against all three places (`jobs/`, `sessions/`, `journal/`) in both `retention.ts` and `sessions.ts`, and keep the `lstat`/device-inode and principal-visibility checks intact.
- Check ledger-versus-meta precedence and `updatedAt` sources in `sessions.ts` when status handling changes, and verify `oneLine` limits at every new call site that renders untrusted text.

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
