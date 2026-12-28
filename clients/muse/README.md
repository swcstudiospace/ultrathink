# Muse client for the client-answered planning loop

The production client that Muse (the Meta Muse app) uses to run
Ultrathink's client-answered planning loop against the hosted MCP
service. Until ULTRATHINK-139 (W3 of the host-model programme,
2026-12-29) this client lived only, unversioned, in the Muse-side
connector folder; this directory is its versioned home in the repo
whose server contract it implements
(`services/ultrathink/mcp/prompts.ts`, CLIENT_STEPS).

| File | Role |
| --- | --- |
| `ultrathink-mcp.py` | RPC helper: one `tools/call` per invocation over the estate SSH switch; the connector key and mTLS material are read on the server and never leave it. |
| `ultrathink-loop.py` | The loop driver: `start` / `answer` / `drive`, file-first bundles, the declared host-model identity and host-drive mode (below). |
| `ultrathink-answer-minimal.py` | Reference answerer for `drive --answerer`: format-valid templates for smoke tests and trivial prompts. |
| `test_ultrathink_loop.py` | Offline tests (stubbed server, no SSH): `python3 test_ultrathink_loop.py`. |

## Deployment

The deployed copy is `~/workspace/custom-connectors/custom.ultrathink/bin/`
on the Muse VM - that is the copy Muse sessions execute. Keep the two
copies byte-identical: land changes here by PR, then copy the merged
files into the connector folder and re-run the tests there.

## Host-model identity and host-drive mode (ULTRATHINK-150/151)

The hosted planner has no model of its own: it journals completion
requests and waits (`needs-model`) for the host's model to answer them.
Omp never sees that state - its host adapter binds the completer to the
live session model in-process. A non-CLI host like Muse has no session
object to inherit from, which parked Muse sessions at `needs-model`.

The binding supplied here is the host's own declaration, in two parts:

- **Declared identity.** `--host-model` (or the `ULTRATHINK_HOST_MODEL`
  env) records the hosting agent's model identity in the driver state
  file and run log as a provenance label only. It is never sent to the
  server: the wire schemas refuse unknown fields, and the server never
  consumes a model identity (`hostResolution` is `modelKnown: false`
  by design). Wire traffic stays byte-identical in shape.
- **Host-drive mode.** `ultrathink-loop.py drive --host` carries every
  planning stage in one invocation. Per stage the driver writes the
  bundle and per-key files and publishes
  `state/<sessionId>.host-request.json` (metadata only); the hosting
  seat reads the per-key files, writes its answers into the answers
  file, and signals with `state/<sessionId>.host-answers.json`
  (`{"seq": <seq>}`); the driver submits and re-plans until `planned`.
  Payloads transit only through files; stdout carries only the final
  compact summary. A stage unanswered past `--host-timeout` (default
  1800s) ends the run as `host-timeout` (exit 4) and the session resumes
  with `drive --host --session <id>` - answered keys replay from the
  server journal.

The answering work is still the hosting session's own model's - that is
the point of the binding. What the fix removes is the stall and the
per-stage manual relay, not the model's work.
