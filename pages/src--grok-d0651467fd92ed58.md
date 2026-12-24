<!-- openwiki:v1 {"module":"src/grok","sourcesHash":"28d3b6f21b24e4b41ab15895bcf84a1dbb27589fcfc6388904c23b585a36b49d","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/grok/auth.ts","src/grok/check.ts","src/grok/complete.ts","src/grok/label.ts","src/grok/login.ts","src/grok/types.ts"]} -->
# src/grok

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the optional Grok thinking engine, reusing a Grok CLI login session over an HTTP proxy or CLI subprocess, with login, health-check, and labelling support.

## Interface

- `src/grok/types.ts`: exports `GrokEffort`, `GROK_EFFORTS`, `grokSupportsEffort`, `grokWireEffort`, `GrokTransport`, `GROK_TRANSPORTS`, `GrokConfig`, `DEFAULT_GROK_CONFIG`, and `GROK_CLIENT_VERSION_FALLBACK`. `grokWireEffort` is called by `src/grok/complete.ts` and `src/grok/label.ts`; defaults and the fallback version are used by `src/grok/complete.ts` and `src/grok/auth.ts`.
- `src/grok/auth.ts`: exports `GrokAuth`, `GrokAuthStatus`, `GrokAuthError`, `GrokHttpError`, `grokHome`, `grokChildEnv`, `readGrokAuth`, `grokClientVersion`, `isGrokAuthExpired`, `grokAuthStatus`, `EnsureFreshOptions`, `ensureFreshGrokAuth`, `grokAuthStatusFresh`, and `grokHeaders`. `ensureFreshGrokAuth` is the default refresh in `src/grok/complete.ts`; `grokAuthStatus` is the default status function in `src/grok/check.ts` and `src/grok/login.ts`.
- `src/grok/complete.ts`: exports `Completer`, `GrokCallInfo`, `GrokCompleteOptions`, `buildResponsesBody`, `parseResponsesText`, `grokComplete`, `createGrokCompleter`, and `isGrokAuthError`. `grokComplete` is the default completer in `src/grok/check.ts`; `createGrokCompleter` wraps it with a caller-supplied `AbortSignal`.
- `src/grok/check.ts`: exports `GrokCheckOptions`, `GrokCheckDeps`, `GrokCheckResult`, and `runGrokCheck`, which is the default check in `src/grok/login.ts`.
- `src/grok/login.ts`: exports `GrokLoginOptions`, `GrokLoginDeps`, `GrokLoginResult`, `writeGrokHome`, and `runGrokLogin`.
- `src/grok/label.ts`: exports `grokEngineLabel`; no caller is visible in the given sources.

## Contracts

- `readGrokAuth` in `src/grok/auth.ts` reads the first value of `auth.json` under `grokHome`, requires a non-empty string token, and otherwise returns `undefined`; optional fields pass through `optionalString`/`parseIso` validation. `GrokAuthStatus` carries no token field. `isGrokAuthExpired` treats a token as expired when `expiresAt - skewMs <​= now`, with a 60s default skew and no expiry when `expiresAt` is absent.
- `ensureFreshGrokAuth` returns the stored session unchanged when it is missing, unexpired without `force`, lacking a refresh token, or the caller signal is already aborted. Concurrent callers for one home share one flight in the module-level `inflight` map; a completed refresh is reused for 60s unless forced. When the last waiter aborts, the shared controller aborts. CLI spawn errors are caught and the re-read session is returned; if that session is still expired after a timed-out refresh, `refreshTimedOut` is set.
- `grokChildEnv` copies only the allowlisted names in `GROK_CHILD_ENV_NAMES`; `src/grok/login.ts` additionally deletes `XAI_API_KEY` for the login child, while `src/grok/complete.ts` forces `GROK_SUBAGENTS`, `GROK_MEMORY`, and `GROK_WEB_FETCH` to `0` for CLI calls.
- `grokComplete` in `src/grok/complete.ts` rejects an already-aborted signal, defaults model and effort from `DEFAULT_GROK_CONFIG`, and dispatches on `transport`. The HTTP path throws `GrokAuthError` for missing, expired, or rejected logins; on 401/403 it force-refreshes once and retries only with a changed, unexpired token, except that a 403 matching `MODEL_REFUSAL` becomes `GrokHttpError`. An `incomplete` reply status, length stop reasons, missing text, and bodies over 4 MB are errors. Both transports run through `withGrokRetry` with 3 attempts, 1s base, and 8s cap; auth, spawn `ENOENT`/`EACCES`, timeout, and overflow failures are classified non-transient, truncated replies transient.
- The CLI path rejects models starting with `-`, writes the user prompt to a temporary directory, runs with `--tools none`, a fixed disallowed-tools list, `--max-turns 1`, plan permission mode, and explicit denies, and parses only `.text` from JSON output with `end_turn` as the sole accepted defined stop reason.
- `runGrokCheck` sends a fixed one-word probe, catches completion errors, classifies them, redacts and truncates the message to 240 characters, and returns exit code 1; success returns exit code 0 with model, elapsed seconds, optional token counts, account email, home, and transport.
- `runGrokLogin` returns exit code 2 for a non-absolute home, exit code 1 when spawning fails, the CLI exits non-zero, no session is found, or the optional config write/winner check fails. `writeGrokHome` throws without writing when the existing file is invalid JSON, is not an object, or has a non-object `grok` key.

## Connections

- `src/grok/auth.ts` depends on `node:os`, `node:path`, `readJson` from `src/shared.ts`, and `GROK_CLIENT_VERSION_FALLBACK` from `src/grok/types.ts`; refresh spawning uses `Bun.spawn`.
- `src/grok/complete.ts` depends on `src/grok/auth.ts`, `src/grok/types.ts`, `abortError` from `src/claude/complete.ts`, `redactSecrets`, child/temp helpers and the retry kernel under `src/resilience/`, plus `src/shared.ts` and `src/completion-report.ts`.
- `src/grok/check.ts` depends on failure classification, redaction, `grokAuthStatus`, and `grokComplete`. `src/grok/login.ts` depends on atomic-write and config-path helpers, `grokChildEnv`, `grokAuthStatus`, and `runGrokCheck`. `src/grok/types.ts` takes its default model from `src/route-defaults.ts`.

## Review notes

- Check any change to `grokChildEnv`, login's `XAI_API_KEY` deletion, or CLI flags for widened environment or tool access, and check status, error, and check output paths for token-bearing fields before `redactSecrets` is applied.
- Check expiry, single-flight, and reuse-window changes against the per-home `inflight`/`refreshedAt` maps, waiter counting, and `refreshTimedOut` propagation.
- Check retry classification and the 401/403 branch so model refusals are not converted to login errors, refresh loops cannot exceed one forced retry, and truncated replies remain retryable.
- Check `writeGrokHome` and the winning-home scan together: a write to a non-winning file must still surface the warning and exit code 1.
- Check `grokWireEffort` regex changes against model names outside the `grok-4.5`–`grok-4.7` pattern and the `grok-4.5` `xhigh`-to-`high` downgrade.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/engine/plan.ts`
- `src/config.ts`
- `src/config/grok.ts`
- `src/doctor/inference-check.ts`
- `src/host/engine.ts`
- `src/host/omp.ts`
- `src/uplift/commands.ts`

## Files

- `src/grok/auth.ts`
- `src/grok/check.ts`
- `src/grok/complete.ts`
- `src/grok/label.ts`
- `src/grok/login.ts`
- `src/grok/types.ts`
