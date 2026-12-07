---
name: realm
description: Use when the user types /realm, /realm up or /realm down. Realm sandbox control runs the realm CLI on the host of the workspace.
---

# /realm

The argument is `up`, `down`, or nothing (status).

- On a plugin host with a shell, this command runs the realm CLI against the workspace of that session: `up` attaches it, `down` detaches it, and anything else shows the sandbox state.
- In this conversation there is no shell and no realm CLI, so the command cannot run here. Do not invent sandbox state, and do not plan this command.
- If the user says what their host reported, remember it for this conversation as their report, not as a reading of the sandbox.

Confirm in one line what this conversation can and cannot do for /realm.
