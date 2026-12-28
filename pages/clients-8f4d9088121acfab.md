<!-- openwiki:v1 {"module":"clients","sourcesHash":"32e585cb5bb28e4dfbf640a497213e53b6899637d36bc6064b97011bbe03cadc","sourceSha":"39678e35fc14503bef8c351fa98133a090b88459","sources":["clients/muse/test_ultrathink_loop.py","clients/muse/ultrathink-answer-minimal.py","clients/muse/ultrathink-loop.py","clients/muse/ultrathink-mcp.py"]} -->
# clients

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides file-based drivers, a transport client, and a minimal answerer for running Ultrathink planning sessions from the Muse client.

## Interface

- `clients/muse/ultrathink-mcp.py` exports `rpc(method, params)`, `TOOLS`, and `main()` with `list-tools` and `call-tool` subcommands. `call-tool` rejects names outside `TOOLS`.
- `clients/muse/ultrathink-loop.py` loads `ultrathink-mcp.py` by path and wraps it in `call(name, arguments)`. Its `main()` dispatches `start`, `answer`, and `drive` to `cmd_start`, `cmd_answer`, and `cmd_drive`.
- Key loop functions are `start_session`, `fetch_bundle`, `write_bundle_files`, `advance`, `emit_planned`, `submit_and_replan`, `host_drive`, and `wait_for_host_answers`.
- `clients/muse/ultrathink-answer-minimal.py` is invoked as a subprocess with `--bundle` and `--answers`. `main()` dispatches each bundle entry through `ANSWERERS`, keyed by `uplift`, `graph`, `tot`, `tot-select`, and `clarify`.
- `clients/muse/test_ultrathink_loop.py` imports `ultrathink-loop.py` by path, replaces `loop.call` with fake servers and `loop.STATE_DIR` with a temporary directory, then calls the command and host-drive functions directly.

## Contracts

- `call()` raises `SystemExit` when the result has `isError`, concatenating text content parts and truncating the message.
- `safe_component` rejects empty values, `.`, `..`, leading-dot values, `/`, `\`, and control characters. It guards session IDs and pending keys used to build state, bundle, key, plan, run-log, and host-channel paths.
- `pending_meta` normalises string entries to `{"key": [redacted] and copies dict entries that have `key`; other entries are ignored.
- `submit_and_replan` submits only answers whose keys are still pending, returns skipped keys, stores them as `lastSubmitSkipped` when present, and always re-calls `ultrathink_plan` with the stored prompt and session ID.
- `server_plan_verdict` prefers `structuredContent.status`. Otherwise it only accepts a bare JSON text body, rejecting a body whose `sessionId` differs; prefixed or mixed text yields no verdict. `completion_status` maps a missing verdict to `unknown`.
- `advance` returns only `needs-model` or `planned`. `emit_planned` and `host_drive` store the headline in `lastServerStatus`; `exit_for_verdict` returns 5 when that value exists and is not `planned`.
- `wait_for_host_answers` accepts a signal only when `seq` matches, the answers come from the signal or answers file, keys exactly cover the expected set, and all values are non-empty. On acceptance it unlinks the signal; mismatches are logged once per distinct signal hash and waiting continues.
- `host_drive` returns exit 4 on host timeout, 3 when every submitted key was skipped, 2 on max-stages, and `exit_for_verdict` on completion. Non-host `drive` exits 3 on answerer timeout, non-zero exit, unreadable answers JSON, or empty answers; 2 on max-stages.

## Connections

- `ultrathink-loop.py` depends on the adjacent `ultrathink-mcp.py`, a state directory at `HERE.parent / "state"`, JSON state files, and subprocesses for answerers and wiki consultation.
- `ultrathink-mcp.py` runs `~/workspace/vps-ssh/texas-ssh.sh` with a remote `sudo`/`curl` command against `[link removed]`, using paths under `/etc/ultrathink/` for the connector key and TLS material.
- `wiki_consultation` in `ultrathink-loop.py` shells to the same SSH helper to run the OpenWiki query tool, and `emit_wiki_outage` invokes a local NATS publish script; both are wrapped in broad exception handling.
- The minimal answerer reads `{key: {"system", "user"}}` and writes `{key: answer}`; unknown stages cause `SystemExit`.

## Review notes

- Check any new server call against the argument shapes asserted in `clients/muse/test_ultrathink_loop.py`, and confirm `hostModel` is kept in state, summaries, and host-request records rather than added to `call()` arguments.
- Re-test verdict handling for structured status, bare-JSON text, foreign-session JSON, prefixed text, and missing verdict, including the exit-5 paths.
- Re-test `safe_component` traversal cases, stale host signals by `seq`, exact-key and empty-answer rejection, accepted-signal consumption, and resume after host timeout.
- Check quiet paths still keep the marker payload out of stdout while non-quiet `emit_planned` retains full result and graph text.

<!-- openwiki:generated -->

## Files

- `clients/muse/test_ultrathink_loop.py`
- `clients/muse/ultrathink-answer-minimal.py`
- `clients/muse/ultrathink-loop.py`
- `clients/muse/ultrathink-mcp.py`
