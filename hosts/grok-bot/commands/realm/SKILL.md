---
name: realm
description: Use when the user types /realm with up, down or nothing after it. Show Realm sandbox state, or attach or detach this workspace.
---

# /realm

Run the realm CLI for this conversation and reply with its output only. The workspace is this conversation's working directory. `realm` is on `PATH`; surface daemon errors verbatim.

First argument `up` attaches this workspace:

```sh
realm up --workspace "$(pwd)"
```

First argument `down` detaches it:

```sh
realm down --workspace "$(pwd)"
```

Anything else, or no arguments, shows state:

```sh
realm status --workspace "$(pwd)" --raw
```

Do not plan this command. Do not write a file, do not run a hook, and do not run a planner.
