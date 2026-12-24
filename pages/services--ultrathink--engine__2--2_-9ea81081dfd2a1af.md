<!-- openwiki:v1 {"module":"services/ultrathink/engine (2/2)","sourcesHash":"c34d4031964aa8697d13449c48c06f3a76f9776c5f1f07b9c63d9836365052a4","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["services/ultrathink/engine/sessions.ts","services/ultrathink/engine/text.ts"]} -->
# services/ultrathink/engine (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase produces read-only, truncated summaries of sessions stored in a connector state directory and sanitises single lines of text for display.

## Interface

- `services/ultrathink/engine/sessions.ts` exports `SessionSummary`, `SessionCaller`, `GOAL_MAX_CHARS` (`120`), `sessionVisibleTo(stateDir, id, caller)`, `listSessions(stateDir, options)`, and `newestPlannedSessionId(stateDir, logger, caller)`.
- `SessionSummary` contains `sessionId`, `status`, `mode` (`"server"` or `"client"`), `updatedAt`, `goal`, `nodeCount: number | null`, and `hasGraph: boolean | null`.
- `SessionCaller` contains `principal: string` and `owner: boolean`; in `listSessions` it is supplied as `options.caller`, alongside optional `limit` and `logger`.
- `services/ultrathink/engine/text.ts` exports `oneLine(value, max?)`; `sessions.ts` calls it from its internal `goalLine` helper. Callers outside the given sources are not shown.

## Contracts

- `listSessions` clamps `limit` to `1..20` (non-finite or non-number yields `5`), parses at most `min(200, limit * 4)` visible candidates, and returns at most `limit` entries. `walkVisible` examines at most `1000` sessions and reads at most `5000` names per directory.
- A session is listed only if a job file or journal meta yields a status; `summarize` returns `undefined` otherwise, so a `sessions/<​id>.json` record alone does not produce an entry. Job status must be in `{running, planned, failed, invalid, skipped}` with a finite numeric `updatedAt`; client status maps `planned`/`invalid`/`skipped` through and everything else to `running`.
- Visibility: `visibleTo` returns `true` for an undefined caller or `caller.owner`, otherwise only when the session's principal is defined and equals `caller.principal`. A job file takes precedence over journal meta for both status and principal in `summarize` and `sessionVisibleTo`.
- `nodeCount` and `hasGraph` are `null` only when the plan record exceeds `1048576` bytes (`unread`); an absent or unparsable record gives `0` and `false`. `hasGraph` is `false` when the graph is missing, malformed, any node is not an object, or `isFallbackGraph` matches; `nodeCount` then stays `0`.
- `goal` is the first non-blank line, scanned from at most `2048` characters, preferring graph goal over record original over journal meta original, passed through `oneLine` with a `120`-character cap. `oneLine` replaces control characters with spaces, collapses whitespace, trims, and truncates with `…` without splitting a surrogate pair.
- Failures do not propagate: `listSessions` and `newestPlannedSessionId` catch and return `[]` or `undefined`, `walkVisible` logs and skips a failing session, `listNames` returns an empty or partial list (logging non-`ENOENT` errors), and `fileMtime`, `readCappedBytes`, and `readRecord` return `undefined` on stat or parse errors. Symlinks and non-regular files are excluded by `lstatSync` checks.

## Connections

- `services/ultrathink/engine/sessions.ts` depends on `node:fs` (`lstatSync`, `opendirSync`, `readFileSync`) and `node:path` (`join`); on `createLogger`, `failureLabel`, and `Logger` from `../obs/log.ts`; on `isFallbackGraph` from `../../../src/think/graph.ts`; on `readJson` from `../../../src/shared.ts`; on `isSessionId` from `./journal.ts`; and on `oneLine` from `./text.ts`.
- It reads `jobs/<​id>.json`, `journal/<​id>/meta.json`, and `sessions/<​id>.json` under the given `stateDir`, requiring the directory component of journal entries to be a real directory.
- Ordering is newest-first by maximum file mtime with session id as tie-breaker in `sourcesByRecency`, then re-sorted by each summary's `updatedAt` in `collect`.

## Review notes

- Check any change to principal handling against both `summarize` and `sessionVisibleTo`: job-first precedence, undefined principal, and the owner/undefined-caller paths must stay consistent, and invisible sessions must not consume the candidate quota in `walkVisible`.
- Preserve the `null` versus `0`/`false` distinction for oversized records; conflating them changes the meaning of `nodeCount` and `hasGraph`.
- Verify bound changes together: `MAX_DIR_ENTRIES`, `MAX_CANDIDATES`, `MAX_EXAMINED`, `SUMMARY_READ_BYTES`, `GOAL_SCAN_CHARS`, and the `limit * 4` candidate calculation interact.
- Check status additions in both `JOB_STATUSES` and `clientStatus`, since the two modes accept different sets.
- Test `oneLine` truncation at surrogate-pair boundaries and with embedded line separators, and confirm goal precedence when graph, record, and meta values are all present.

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

- `services/ultrathink/engine/sessions.ts`
- `services/ultrathink/engine/text.ts`
