# Use the local knowledge base

The planner can read a **local knowledge base** for the repository: markdown documents synced into a local directory (`.ultrathink/kb` in the project by default), with an `index.md` that routes topics to documents. With `hitl.knowledgeBase` on, the planner reads the documents that match your request before it writes the clarifying questions. A question those documents already answer is recorded as settled instead of asked. The feature is **off by default**, and the local directory is the only source: planning never contacts a remote knowledge-base service, and there is no fallback when the local copy is missing — the lookup simply reports that nothing was synced yet.

This guide turns it on and shows how to check what it did.

- [1. Sync the local knowledge base](#1-sync-the-local-knowledge-base)
- [2. Turn it on](#2-turn-it-on)
- [3. Check it](#3-check-it)
- [What the planner does with it](#what-the-planner-does-with-it)
- [Turn it off again](#turn-it-off-again)

## 1. Sync the local knowledge base

From the project directory:

```sh
<clone>/bin/ultrathink-kb sync
```

`<clone>` is the directory you cloned ultrathink into. This writes the knowledge-base documents into the local KB directory — `.ultrathink/kb` under the project by default, `hitl.knowledgeDir` when set, or `ULTRATHINK_KB_DIR` when that environment variable is set — together with a `kb-state.json` recording which repository and commit the copy was built from and when. Re-run the sync after the code moves on: a lookup whose copy was built at an older commit is marked stale in the digest the clarifier sees.

You also need clarifying questions on (`hitl.enabled`, or `bin/ultrathink hitl on`): the knowledge base is read only for the clarify step. Check with `<clone>/bin/ultrathink status`.

## 2. Turn it on

Add the key to your user config file `~/.config/ultrathink/config.json`:

```json
{
  "hitl": { "knowledgeBase": true }
}
```

`hitl.knowledgeBase` is a boolean and defaults to `false`; any other value counts as `false`. To keep the local copy somewhere else, set `hitl.knowledgeDir` in the same user file (a project config file cannot turn the knowledge base on or move it; it can only turn it off):

```json
{
  "hitl": { "knowledgeBase": true, "knowledgeDir": "/path/to/kb" }
}
```

## 3. Check it

From the project directory:

```sh
<clone>/bin/ultrathink status
```

The line after `Ship:` shows what the planner will do:

| Line | Meaning |
|---|---|
| `Knowledge base: on · local · <dir>` | Ready: the local KB directory exists. |
| `Knowledge base: on · local · <dir> (not synced; run bin/ultrathink-kb sync)` | Nothing has been synced into that directory yet; do [step 1](#1-sync-the-local-knowledge-base). |
| `Knowledge base: on · not read while HITL is off` | Clarifying questions are off, so nothing is read. |
| `Knowledge base: off (opt-in: set hitl.knowledgeBase)` | The key is not set. |

Then send a prompt that gets planned. The one-line summary after the plan (shown while `claude.echo` is on) reports the lookup after the Substrate bit:

| Summary bit | Meaning |
|---|---|
| `Knowledge · 3 docs · 1 settled` | Documents were read and passed to the clarifier; one question was settled from them. ` · <n> settled` appears only when at least one was. |
| `Knowledge · none` | No local knowledge base is synced, it has no documents or no routing table, or nothing in it matched the request. Sync with `bin/ultrathink-kb sync`. |
| `Knowledge · off (hitl.knowledgeBase is false)` | The feature is off; nothing was read. |
| `Knowledge · error` | A local file could not be read, or the plan was cancelled. One selected document that fails to read is enough: the lookup never goes on with only some of them. The questions are the same as with the feature off. |

For the reason and timing, run the host with `ULTRATHINK_DEBUG=1` (Claude Code, Grok Build and Muse; see [Configuration](../configuration.md#environment-variables)). The prompt hook writes one line per lookup to stderr: `local knowledge base: <outcome>`, then the documents read or the reason, then the elapsed time. For example:

```text
[ultrathink] local knowledge base: used · index.md, docs/shipping-workflow.md · 40ms
```

Every host also records the lookup as `knowledge` in the session record (`<state dir>/sessions/<id>.json`, and `last.json`): outcome, repository, documents read, digest length, elapsed time, reason and the number of settled questions. On Omp the status bar shows a `kb` segment before `clarify` while a lookup runs and after it ends.

## What the planner does with it

1. While the uplift runs, the planner lists the markdown documents in the local KB directory and reads `index.md`. Links that point outside the directory are never followed.
2. After the Graph of Thought, it picks up to 3 documents from the index's routing table that match the request and reads them.
3. At most 24 000 characters of those documents go to the clarifier, marked as untrusted evidence. The digest names the repository and commit the copy was built from (`kb-state.json`), and says so when the working tree has moved past that commit.
4. The clarifier may mark a question as settled only by citing one of the documents it was given, with a one-sentence answer. A settled question is not asked. A claim that cites a document that was not read, has an empty or overlong answer, or goes past the limit of 4 settled questions is asked as an ordinary question, never dropped. Product decisions (what you want, as opposed to how the repository works) and any question the clarifier marks blocking are always asked, never settled from the knowledge base.

Settled questions show up:

- in the plan's clarifications in their own **Settled from the local knowledge base** subsection, after **Answered**, as `- [k1] <question> → <answer> (local knowledge base: docs/shipping-workflow.md)`. The subsection marks them as untrusted evidence, not your decisions: the agent checks them against the repository and asks you when the repository disagrees. **Answered** lists only your answers and assumed defaults;
- in the spec's `CLARIFICATIONS` block as `<ANSWER source="knowledge" evidence="docs/shipping-workflow.md">…</ANSWER>`;
- in a `## Local knowledge base` section of the context the agent sees, which names the documents read and says they are locally synced summaries to check against the repository itself.

Settled answers are not carried to the next prompt in the session; your own answers are. If a document is wrong, answer the question yourself in a later prompt or turn the feature off.

Everything fails open: with nothing synced, with no matching documents, or on a read error, the planner asks exactly the questions it would ask with the feature off. That includes a lookup where any of the selected documents fails to read: the whole lookup is then `error`, and the clarifier gets none of the documents.

Nothing is sent anywhere for the lookup itself: the documents are read from the local directory. The documents read go to the planning engine inside the clarify call. See [Privacy](../privacy.md).

## Turn it off again

- `"hitl": { "knowledgeBase": false }` in config, or remove the key.
- `bin/ultrathink hitl off` (or `hitl.enabled: false`) turns off the clarifying questions and, with them, the knowledge-base read.

`bin/ultrathink status` then shows `Knowledge base: off (opt-in: set hitl.knowledgeBase)` or `Knowledge base: on · not read while HITL is off`.
