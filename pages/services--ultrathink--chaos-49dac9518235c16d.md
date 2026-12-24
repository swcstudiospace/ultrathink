<!-- openwiki:v1 {"module":"services/ultrathink/chaos","sourcesHash":"709400ceab618feeb3447bd2de174f5d5389b6f518f96d8fe999b0977cb3301d","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["services/ultrathink/chaos/cli.ts","services/ultrathink/chaos/faults.ts","services/ultrathink/chaos/history.ts","services/ultrathink/chaos/inprocess.ts","services/ultrathink/chaos/json-file.ts","services/ultrathink/chaos/observe.ts","services/ultrathink/chaos/run.ts","services/ultrathink/chaos/schema.ts","services/ultrathink/chaos/score.ts"]} -->
# services/ultrathink/chaos

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module runs fault-injection experiments against the ultrathink service, in process or over HTTP, records each run, and scores repeated runs.

## Interface

- `services/ultrathink/chaos/cli.ts` exports `CliDeps`, `runCli`, `historyPathOf`, and `runRollback`; when run as main it builds real dependencies and exits with `runCli`'s code. `runCli` dispatches `templates`, `run`, `score`, and `pipeline` (`templates`, `run`, `score`, `pressure`).
- `services/ultrathink/chaos/schema.ts` exports `FAILURE_MODES`, `Hypothesis`, `ExperimentTemplate`, `parseTemplate`, and `loadTemplates`; `cli.ts` calls the latter two through `findTemplate` and `listTemplates`.
- `services/ultrathink/chaos/faults.ts` exports `FaultStep`, `FaultPlan`, `parseFaultPlan`, `FaultyClaudeFactory`, `FaultyClaudeOptions`, `createFaultyClaude`, and `loadChaosBackend`; `inprocess.ts` calls `createFaultyClaude`, and `schema.ts` calls `parseFaultPlan`.
- `services/ultrathink/chaos/run.ts` exports `RunResult`, `HistoryRecord`, `RunOptions`, and `runTemplate`; `cli.ts` passes it a target from `createInProcessTarget` in `services/ultrathink/chaos/inprocess.ts` or `httpTarget` in `services/ultrathink/chaos/observe.ts`.
- `services/ultrathink/chaos/observe.ts` exports `ChaosResponse`, `ChaosTarget`, `HttpFetch`, `HttpTlsOptions`, `httpTarget`, `parsePrometheusValue`, `readBoundedText`, and `MAX_RESPONSE_BYTES`.
- `services/ultrathink/chaos/history.ts` exports `HistoryRead`, `appendHistory`, and `readHistory`; `services/ultrathink/chaos/score.ts` exports `Trend`, `Resilience`, `scoreRun`, `trend`, and `resilience`; `services/ultrathink/chaos/json-file.ts` exports `parseJsonFile`, used by `schema.ts`.

## Contracts

- `runCli` returns 0 on success or a passing run, 1 when a completed run's hypotheses fail, and 2 for `UsageError` or any other thrown error, printing the message to stderr. `parseArgs` rejects unknown options, duplicate flags, valued boolean flags, and missing, empty, or `--`-prefixed values.
- In `runCommand`, an `http` run without `--base-url` is rejected; a non-loopback host (`localhost`, `[::1]`, `127.*` excluded) is rejected before template lookup unless `ULTRATHINK_CHAOS_ENV` is exactly `staging`. Template kind must match driver (`inprocess` kind needs `inprocess`, `operator` needs `http`). TLS flags require `http`, an `https:` base URL, and `--client-cert`/`--client-key` together; unreadable PEM files are usage errors.
- `resized` and `pressureCommand` re-validate numeric flags via `integerFlag` (digits only, per-flag minimums); `--provider` must be `real`, and `--max-calls` requires it. `--rollback-argv` must parse to a non-empty JSON array of non-empty strings.
- `parseFaultPlan` and `parseTemplate` reject unknown keys and wrong shapes with `TypeError`, and out-of-range values with `RangeError`, naming the field path. Fault plans allow 1–100 steps, `forever` only on the last step, `status` 400–599, and `latency` 0–60000 ms. Templates enforce id, path, metric, and label patterns, bounded counts (hypotheses 1–20, requests 1–500, concurrency 1–32), kind-specific requirements (`plan` required and `config`/`operatorStep` restricted for `inprocess`; `operatorStep` required for `operator`), and duplicate hypothesis or template ids.
- `createFaultyClaude` copies the plan and consumes one unit per call in order; past the plan it calls the real binary. `status` throws `ClaudeResultError`, `reset` throws a generic `Error`, and `blackhole`/`latency` write mode-`0o700` shims under the given directory. `loadChaosBackend` returns `undefined` unless `chaosEnabled` is exactly `true`, then validates the plan file before invoking `build`.
- `runTemplate` awaits `confirm` before load for operator templates and throws if it or `operatorStep` is missing. Load request errors are swallowed; settle polls the metric at most 200 times at 10 ms intervals. `passed` requires `settled !== false` and every hypothesis passing; a throwing hypothesis check becomes a failed result. Rollback runs only for a failed run when both argv and template request it, on `http`, in staging, with an `exec` present; nonzero or thrown rollback gives `failed`.
- `httpTarget` accepts only `http:`/`https:`, rejects paths resolving outside the base origin, and applies one `AbortSignal.timeout` (default 5000 ms) across headers and body. `readBoundedText` keeps at most `MAX_RESPONSE_BYTES`, cancels the stream past the limit, and reports `truncated`. `parsePrometheusValue` requires an exact label-set match and returns `undefined` for an absent series.
- `appendHistory` holds `<​path>.lock` (bounded retries, then throws), assigns `seq` as the maximum valid existing `seq` plus 1, and inserts a newline after a torn final line. `readHistory` never throws on bad lines; it counts them in `skipped`, accepting only lines with a string `templateId`, finite `score` in 0–100, safe-integer `seq` ≥ 1, and an array `hypotheses`. `scoreRun` throws on an empty result set; `resilience` throws for a non-positive-integer window, sorts by `seq`, and takes the last `window` (default 20) runs.

## Connections

- `cli.ts` depends on `../config/config.ts` (`resolveStateDir`), `./pipeline/pressure.ts`, `./pipeline/run.ts`, and `./pipeline/scenario.ts`, plus Node `fs`, `os`, `path`, `readline`, and `url`; its real `exec` is its own `runRollback` using `Bun.spawn`.
- `inprocess.ts` builds on `../auth/auth.ts`, `../config/config.ts`, `../engine/plan.ts`, `../obs/log.ts`, `../routes/router.ts`, and `../store/store.ts`, calling `app.handle` directly with a fixed origin and peer IP rather than listening.
- `faults.ts` wraps the `claude` seam from `../../../src/claude/complete.ts` and `../engine/plan.ts`; both `faults.ts` and `run.ts` use `isRecord`/`isScalar` from `../../../src/shared.ts`.

## Review notes

- Check exit-code mapping and error routing in `runCli`, gate ordering in `runCommand` (base-URL, staging, kind, TLS) before any template load or request, and that `confirm` rejection still aborts before load.
- Check parser strictness in `schema.ts`, `faults.ts`, and `cli.ts`: unknown keys, duplicate flags or ids, numeric bounds, and messages that name paths without embedding supplied values.
- Check `history.ts` lock contention, torn-line handling, and `seq` allocation when runs share a file; check `observe.ts` deadline, origin, truncation, and label-matching behaviour, and `run.ts` rollback precedence and settle polling limits.
- Check `inprocess.ts` for the literal configuration map, fixed child `PATH`, cleanup of the temporary state directory, and idempotent `close`; check `createFaultyClaude` step consumption and shim creation, and `runRollback`'s `SIGKILL` deadline returning exit 124.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/chaos/pipeline/oracle.ts`
- `services/ultrathink/chaos/pipeline/run.ts`
- `services/ultrathink/chaos/pipeline/scenario.ts`
- `services/ultrathink/server.ts`

## Files

- `services/ultrathink/chaos/cli.ts`
- `services/ultrathink/chaos/faults.ts`
- `services/ultrathink/chaos/history.ts`
- `services/ultrathink/chaos/inprocess.ts`
- `services/ultrathink/chaos/json-file.ts`
- `services/ultrathink/chaos/observe.ts`
- `services/ultrathink/chaos/run.ts`
- `services/ultrathink/chaos/schema.ts`
- `services/ultrathink/chaos/score.ts`
