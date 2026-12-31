<!-- openwiki:v1 {"module":"clients","sourcesHash":"cdd019062dc8e742b4b0552a2dc227b4dd686ed487051f9a21c5d6cd03add31c","sourceSha":"787a22692daa0405e06c25ac3a8e214415011ee7","sources":["clients/muse/test_ultrathink_loop.py","clients/muse/ultrathink-answer-minimal.py","clients/muse/ultrathink-loop.py","clients/muse/ultrathink-mcp.py"]} -->
# clients

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the client side of the Ultrathink planning loop, driving server-side planning sessions through file-based bundles, answers, and result files.

## Interface

- `clients/muse/ultrathink-loop.py` provides CLI subcommands `start`, `answer`, and `drive` via `main()`, dispatching to `cmd_start`, `cmd_answer`, and `cmd_drive`. Internal entry points used by those commands and by tests include `start_session`, `advance`, `submit_and_replan`, `emit_planned`, `host_drive`, `fetch_bundle`, `pending_meta`, and `write_plan_file`.
- `clients/muse/ultrathink-mcp.py` exports `rpc(method, params)` and the `TOOLS` allowlist, and provides CLI subcommands `list-tools` and `call-tool`. `clients/muse/ultrathink-loop.py` loads it as `_mcp` and calls `_mcp.rpc("tools/call", ...)` through its own `call(name, arguments)`.
- `clients/muse/ultrathink-answer-minimal.py` is invoked as `--bundle <​file> --answers <​file>`; its `ANSWERERS` map dispatches on stage names `uplift`, `graph`, `tot`, `tot-select`, and `clarify` to `answer_uplift`, `answer_graph`, `answer_tot`, `answer_tot_select`, and `answer_clarify`.
- `clients/muse/test_ultrathink_loop.py` loads `clients/muse/ultrathink-loop.py` by file path, replaces `loop.call` with `FakeServer`, `TwoStageServer`, or variants, and exercises the functions above offline.

## Contracts

- `safe_component` in `clients/muse/ultrathink-loop.py` raises `SystemExit` for empty values, `.`, `..`, leading `.`, `/`, `\`, or control characters; it gates session IDs and pending keys used as filename components.
- `call` raises `SystemExit` when the result has `isError`, and counts every invocation in `_RPC_STATS`; `flush_metrics` folds those counters into `state["metrics"]` and subtracts only the flushed amounts after `save_state` succeeds.
- `advance` returns only `"needs-model"` or `"planned"`. Completion summaries set headline `status` from `server_plan_verdict` — structured `status`, or a bare JSON text body whose `sessionId` matches when present — otherwise `"unknown"`, with `protocolStatus: "complete"` kept separate. `exit_for_verdict` returns `5` when that verdict is set and is not `"planned"`, else `0`.
- Exit codes in the shown code: `2` for max-stages, `3` for answerer/submit failures and all-skipped submission, `4` for host timeout, `5` for a non-`"planned"` server verdict.
- `submit_and_replan` submits only keys still in `pending_meta`, returns skipped keys, retries a rejected `ultrathink_answer` once, journals rejections via `journal_submit`, and re-raises on a second rejection.
- `wait_for_host_answers` accepts only a signal whose `seq` matches, whose answer keys exactly equal the pending set, and whose values are all non-empty; it unlinks an accepted signal and returns `None` on timeout. `host_drive` writes terminal states `host-timeout`, `submit-skipped`, and `max-stages` into the host-request file.
- Journal writes in `_new_round_dir` and `_current_round_dir` raise `SystemExit` on a symlinked journal dir; `_next_free` treats a dangling symlink as occupied; `_current_round_dir` accepts a stored round path only as a direct child of the session journal dir.
- `rpc` in `clients/muse/ultrathink-mcp.py` raises `SystemExit` on SSH/curl failure, on an MCP `error` frame when no `result` was seen, and when no result is present; a `result` frame takes precedence over an earlier `error` frame. Its CLI rejects tool names outside `TOOLS` and exits `1` when a call result has `isError`.
- `main` in `clients/muse/ultrathink-answer-minimal.py` raises `SystemExit` for a stage with no template and writes an answer for every bundle key.

## Connections

- `clients/muse/ultrathink-loop.py` depends on the server tools `ultrathink_plan`, `ultrathink_pending`, `ultrathink_show`, `ultrathink_answer`, `ultrathink_result`, and `ultrathink_graph`, reached only through `call`.
- State lives under `STATE_DIR` (`HERE.parent / "state"`) as `<​sessionId>.json`, `.bundle.json`, `.answers.json`, `.keys/`, `.plan.json`, `.runlog.jsonl`, `.journal/`, `.host-request.json`, and `.host-answers.json` files.
- `clients/muse/ultrathink-mcp.py` builds a remote command run through `~/workspace/vps-ssh/texas-ssh.sh`, posting to `[link removed]` with the connector key and mTLS flags interpolated into that remote string.
- `clients/muse/ultrathink-loop.py` also shells out to an `--answerer` command, to the Texas SSH helper for `wiki_consultation`, and to a NATS publish script in `emit_wiki_outage`; `wiki_consultation` catches exceptions and records a status instead of propagating.

## Review notes

- Check any change to `call`, `start_session`, or `cmd_drive` against the wire-key shapes and host-model exclusion asserted by `assert_wire_clean` in `clients/muse/test_ultrathink_loop.py`: argument sets per tool must stay within the listed shapes and contain no model label.
- Check verdict handling end to end: `server_plan_verdict`, `completion_status`, `emit_planned`, `host_drive`, and `exit_for_verdict` must keep protocol completion and server verdict separate, including the bare-JSON, prefixed-text, and foreign-session cases in the tests.
- Check state-file writes for `safe_component` coverage, journal append-only behaviour (`_next_free`, round numbering), and symlink handling before following any path derived from server or state-file data.
- Check stdout paths: `quiet` and drive/host summaries must carry metadata only, while full result and graph text go to the plan file via `write_plan_file`.
- Check host-mode sequencing: `seq` monotonicity across timeout and resume, exact key coverage in `wait_for_host_answers`, and that no code path deletes a signal it has not read.

<!-- openwiki:generated -->

## Files

- `clients/muse/test_ultrathink_loop.py`
- `clients/muse/ultrathink-answer-minimal.py`
- `clients/muse/ultrathink-loop.py`
- `clients/muse/ultrathink-mcp.py`
