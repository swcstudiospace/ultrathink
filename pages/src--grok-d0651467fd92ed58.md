<!-- openwiki:v1 {"module":"src/grok","sourcesHash":"7a05bb51115fe13ecba9b02145454c1b9d293ea057371dfb3e8a6c7731220db0","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["src/grok/auth.ts","src/grok/check.ts","src/grok/complete.ts","src/grok/label.ts","src/grok/login.ts","src/grok/types.ts"]} -->
# src/grok

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

The `src/grok` module implements the optional Grok thinking engine, reusing a Grok CLI login session over HTTP or CLI transports.

## Interface (exported names and what calls them)

- `src/grok/types.ts`: `GrokEffort`, `GROK_EFFORTS`, `GrokTransport`, `GROK_TRANSPORTS`, `GrokConfig`, `DEFAULT_GROK_CONFIG`, `GROK_CLIENT_VERSION_FALLBACK`, `grokSupportsEffort(model)`, and `grokWireEffort(model, effort)`.
- `src/grok/auth.ts`: `GrokAuth`, `GrokAuthStatus`, `GrokAuthError`, `GrokHttpError`, `grokHome()`, `grokChildEnv()`, `readGrokAuth()`, `grokClientVersion()`, `isGrokAuthExpired()`, `grokAuthStatus()`, `EnsureFreshOptions`, `ensureFreshGrokAuth()`, `grokAuthStatusFresh()`, and `grokHeaders()`. `grokComplete()` uses the refresh, version, header, and expiry functions; `runGrokCheck()` and `runGrokLogin()` use `grokAuthStatus` as their default status function; `runGrokLogin()` also uses `grokChildEnv()`.
- `src/grok/complete.ts`: `Completer`, `GrokCallInfo`, `GrokCompleteOptions`, `buildResponsesBody()`, `parseResponsesText()`, `grokComplete()`, `createGrokCompleter()`, and `isGrokAuthError()`. `runGrokCheck()` calls `grokComplete` by default, and `createGrokCompleter()` returns a function that forwards its signal to `grokComplete()`.
- `src/grok/check.ts`: `GrokCheckOptions`, `GrokCheckDeps`, `GrokCheckResult`, and `runGrokCheck()`. `runGrokLogin()` uses `runGrokCheck` as its default post-login check.
- `src/grok/label.ts`: `grokEngineLabel()`, which calls `grokWireEffort()`.
- `src/grok/login.ts`: `GrokLoginOptions`, `GrokLoginDeps`, `GrokLoginResult`, `writeGrokHome()`, and `runGrokLogin()`.

## Contracts (invariants and failure behaviour the code enforces)

- `readGrokAuth()` reads `auth.json` under the resolved home, takes the first object value, and returns `undefined` when the file, entry, or token is missing or has the wrong shape. `GrokAuthStatus` is constructed without a token field. `isGrokAuthExpired()` returns true only when `expiresAt` is set and `expiresAt - skewMs <​= now`; the default skew is 60 seconds.
- `ensureFreshGrokAuth()` returns the stored session unchanged when it is missing, unexpired without `force`, lacks a refresh token, or the caller signal is already aborted. Concurrent refreshes for one home share one flight keyed by home; a completed non-forced refresh is reused for 60 seconds. Each waiter decrements a count on settle or abort, and the shared controller aborts when the count reaches zero and the flight has not settled. Spawn errors are caught, the flight is removed, and the session is re-read from disk; when the refresh timed out and the re-read session remains expired, the result carries `refreshTimedOut: true`.
- `grokChildEnv()` copies only the listed allowlist names that are present in the source environment. The CLI transport additionally sets fixed `GROK_SUBAGENTS`, `GROK_MEMORY`, and `GROK_WEB_FETCH` values of `"0"`; `runGrokLogin()` deletes `XAI_API_KEY` from its child environment, while `grokChildEnv()` itself includes it when present.
- `grokComplete()` rejects immediately on a pre-aborted signal. Any transport other than `"cli"` takes the HTTP path. The HTTP path throws `GrokAuthError` for a missing session, an expired session, or a 401/403 that remains after one forced refresh; the forced refresh retries only when the token changed and is unexpired. A 401/403 body matching `MODEL_REFUSAL` instead throws `GrokHttpError`, as does any other non-2xx response, carrying status, redacted body, and parsed `Retry-After` when present. Bodies are read through a 4 MB prefix cap; an incomplete-status reply and CLI length stops become truncated-reply errors, and empty extracted text throws.
- Both transports run through a retry policy of 3 attempts with 1000 ms base and 8000 ms cap. Auth errors, `ENOENT`/`EACCES`, and timeout or overflow messages are classified non-transient; truncated replies are transient; other failures delegate classification. The retry wrapper rethrows the unwrapped root error with an attached report. The CLI path rejects a model starting with `"-"`, runs in a temporary directory, passes a fixed disallowed-tools list and restrictive flags, and treats a non-`end_turn` stop reason as an error.
- `buildResponsesBody()` includes `reasoning` only when an effort is supplied and `max_output_tokens` only for finite numbers of at least 1. `parseResponsesText()` collects `output_text` blocks from message items, falls back to `output_text`, and throws when the joined text is blank.
- `runGrokCheck()` returns `exitCode: 1` with a classified, whitespace-collapsed, redacted message truncated to 240 characters plus a fix hint for `model-unavailable`, `auth`, `plan-limit`, and `rate-limit`; success returns `exitCode: 0` with model, elapsed seconds, optional token counts, account, home, and transport.
- `runGrokLogin()` returns `exitCode: 2` when the resolved home is not absolute, and `exitCode: 1` when spawning fails, the CLI exits non-zero, no session exists afterward, config writing fails, or the winning config value differs from the lane home. `writeGrokHome()` throws without writing when the existing file is invalid JSON, is not a JSON object, or has a non-object `grok` value; otherwise it preserves other keys, detected indentation, trailing-newline state, and file mode, and writes through the atomic writer.

## Connections (what it depends on)

- `src/grok/auth.ts` depends on `node:os`, `node:path`, `../resilience/child.ts`, and `../shared.ts`.
- `src/grok/complete.ts` depends on `node:fs`, `node:path`, `./auth.ts`, `./types.ts`, `../claude/complete.ts`, `../uplift/skill.ts`, `../redact.ts`, `../resilience/child.ts`, `../resilience/retry.ts`, `../resilience/sleep.ts`, `../shared.ts`, and `../completion-report.ts`.
- `src/grok/check.ts` depends on `../failover/classify.ts`, `../redact.ts`, `../shared.ts`, `./auth.ts`, `./complete.ts`, and `./types.ts`.
- `src/grok/login.ts` depends on `node:fs`, `node:path`, `../claude/atomic.ts`, `../config.ts`, `../redact.ts`, `../shared.ts`, `./auth.ts`, `./check.ts`, and `./types.ts`, and its default spawn uses `Bun.spawn`.
- `src/grok/types.ts` depends on `../route-defaults.ts`; `src/grok/label.ts` depends only on `./types.ts`.

## Review notes (what to check when it changes)

- Check that token values still flow only through `grokHeaders()` and the refresh child, and that new status, error, log, or JSON fields are built from redacted text rather than raw bodies, stderr, or exception strings.
- Check the `grokChildEnv()` allowlist whenever a name is added or removed, and check the differing `XAI_API_KEY` handling between the refresh/CLI path and `runGrokLogin()`.
- Check the singleflight keying, the 60-second reuse window, waiter counting, and controller abort in `ensureFreshGrokAuth()` for leaked waiters, premature aborts, or refreshes shared across different homes.
- Check the HTTP 401/403 path so the forced refresh happens at most once and only retries on a changed, unexpired token, and so the `MODEL_REFUSAL` branch does not swallow genuine login failures.
- Check retry classification changes against auth errors, spawn errors, timeouts, truncated replies, and HTTP status handling, since a misclassification changes attempt counts and the attached report.
- Check CLI argument changes for model values beginning with `"-"`, the disallowed-tools list, permission and turn limits, and the temporary-directory prompt file.
- Check `writeGrokHome()` and the user-config file priority logic together: a write to a lower-priority file must not appear to succeed while a higher-priority file still wins.
- Check `grokSupportsEffort()` and `grokWireEffort()` regexes when model names change; the `xhigh` to `high` reduction applies only to the `grok-4.5` branch.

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
