---
name: realm
description: Show Realm sandbox state; attach or detach this workspace
disable-model-invocation: true
---

Realm control command. Run this with your shell tool and reply with its output only. The workspace is this session's working directory. `realm` is on `PATH`; surface daemon errors verbatim.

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
realm status --workspace "$(pwd)" $ARGUMENTS --raw
```
