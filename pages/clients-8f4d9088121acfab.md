<!-- openwiki:v1 {"module":"clients","sourcesHash":"b3f8e8078f4c4d3d5abcf9cefdc953fcbe6864429b89fa3133a23f914ec5a984","sourceSha":"a6d11a037db36fd415965cdd4d64b78e332620fd","sources":["clients/muse/test_ultrathink_loop.py","clients/muse/ultrathink-answer-minimal.py","clients/muse/ultrathink-loop.py","clients/muse/ultrathink-mcp.py"]} -->
# clients

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module contains the local client drivers and test doubles for conducting an Ultrathink planning session through files and a remote MCP endpoint.

## Interface

- `clients/muse/ultrathink-mcp.py` exports `rpc(method, params)`, `TOOLS`, and a CLI with `list-tools` and `call-tool --name [--arguments|--arguments-file]`; `call-tool` rejects names outside `TOOLS`.
- `clients/muse/ultrathink-loop.py` loads that module as `_mcp` and exports `call`, `safe_component`, `pending_meta`, `fetch_bundle`, `write_bundle_files`, `emit_bundle`, `emit_planned`, `advance`, `submit_and_replan`, `start_session`, `wiki_consultation`, `wait_for_host_answers`, `host_drive`, and CLI commands `start`, `answer`, and `drive` via `cmd_start`, `cmd_answer`, `cmd_drive`.
- `clients/muse/ultrathink-loop.py` invokes an answerer as `CMD --bundle <​file> --answers <​file>` and, in host mode, exchanges `*.host-request.json` and `*.host-answers.json` files with the hosting seat.
- `clients/muse/ultrathink-answer-minimal.py` exports `ANSWERERS` mapping `uplift`, `graph`, `tot`, `tot-select`, `clarify` to `answer_*` functions and a CLI requiring `--bundle` and `--answers`.
- `clients/muse/test_ultrathink_loop.py` stubs `loop.call` with `FakeServer`, `TwoStageServer`, and other fakes, patches `loop.STATE_DIR`, and exercises the exported functions above.

## Contracts

- `safe_component` in `clients/muse/ultrathink-loop.py` raises `SystemExit` for empty values, `.` or `..`, a leading `.`, `/`, `\`, or characters below `0x20` or equal to `0x7F`; other values are returned unchanged.
- `call` raises `SystemExit` when the RPC result has `isError`; `submit_and_replan` submits only keys still returned by `ultrathink_pending`, records skipped keys in `state["lastSubmitSkipped"]`, and re-calls `ultrathink_plan` with `prompt` and `sessionId`.
- `cmd_answer` and the `drive` answerer path raise `SystemExit` when any answer value is empty after stripping; `wait_for_host_answers` accepts a signal only when `seq` matches and answer keys exactly equal the expected set with all values non-empty, logs `host-answers-invalid` once per distinct signal content hash, unlinks the signal on acceptance, and returns `None` on deadline.
- `host_drive` returns exit codes `0` for `planned`, `4` for `host-timeout`, `3` for `submit-skipped` when no submitted key remains pending, and `2` for `max-stages`; `cmd_drive` raises `SystemExit(3)` for answerer timeout, non-zero exit, unreadable answers JSON, or empty answers, and `SystemExit(2)` after `max_stages`.
- `clients/muse/ultrathink-answer-minimal.py` raises `SystemExit` when a bundle stage has no entry in `ANSWERERS`.
- `rpc` in `clients/muse/ultrathink-mcp.py` raises `SystemExit` on non-zero SSH exit, on an MCP `error` only when no `result` was seen in the stream, or when no result is present.

## Connections

- `clients/muse/ultrathink-loop.py` depends on `clients/muse/ultrathink-mcp.py` via `importlib` file loading, on `STATE_DIR` derived from its parent directory, on `ULTRATHINK_HOST_MODEL` and `OPENWIKI_CONSULT` environment variables, and on `TEXAS_SSH`, `NATS_PUBLISH`, and `WIKI_TOOL_PATH` paths for wiki consultation and outage publishing.
- `clients/muse/ultrathink-mcp.py` runs `~/workspace/vps-ssh/texas-ssh.sh` with a remote command that reads `/etc/ultrathink/ultrathink.env` via `sudo -n grep` and posts to `[link removed]` with the TLS flag paths in `TLS_FLAGS`, with a 150-second subprocess timeout.
- Wire calls from `clients/muse/ultrathink-loop.py` use argument sets shown in `clients/muse/test_ultrathink_loop.py`: `ultrathink_plan` with `{prompt}` or `{prompt, sessionId}`, `ultrathink_pending` with `{sessionId}`, `ultrathink_show` with `{sessionId, key, part}`, `ultrathink_answer` with `{sessionId, key, answer}`, and `ultrathink_result` or `ultrathink_graph` with `{sessionId, detail}`.
- `clients/muse/ultrathink-answer-minimal.py` depends only on the Python standard library.

## Review notes

- Check any change to `call` arguments against the wire sets above and that `hostModel` from `resolve_host_model` is stored only in state and summaries, not passed to `call`.
- Check filename construction still passes through `safe_component` for session ids and pending keys in `clients/muse/ultrathink-loop.py`.
- Check `wait_for_host_answers` still ignores mismatched `seq`, rejects mismatched or empty answer sets, and consumes only accepted signals; check `write_json_atomic` still writes via a same-directory `.tmp` file created with mode `0o600` and `os.replace`.
- Check `wiki_consultation` still catches exceptions from the remote call and file write paths and records status in state instead of propagating, since callers invoke it during `start_session`.
- Check changes to exit codes or stdout JSON keys in `drive_summary`, `host_summary`, `emit_bundle`, and `emit_planned`, as `clients/muse/test_ultrathink_loop.py` parses that stdout as JSON.

<!-- openwiki:generated -->

## Files

- `clients/muse/test_ultrathink_loop.py`
- `clients/muse/ultrathink-answer-minimal.py`
- `clients/muse/ultrathink-loop.py`
- `clients/muse/ultrathink-mcp.py`
