# Graph of Thought — Muse Code Review gate program

Branch: `feat/muse-code-review-gate` · Repo: `swcstudiospace/ultrathink`
Relief coder: Omega Prime (Muse session) taking over from two stopped Omp
sessions (Muse subscription session — 5h window exhausted; GLM-4.7-Flash
session 01a24ebc — stopped on Ove's order, 2026-12-07).

## Waves

```
W0 Stabilise ──┬── W1a Reviewer primary + fix loop end-to-end
               ├── W1b Fix-with-Muse surface (check-run action / dispatch / comment)
               └── W1c Decoupled auth (App installation tokens | per-user Muse OAuth)
                        │
W2 Model router (Pro/Default/Budget, confidence-keyed, backup provider) ──┐
                                                                           ├── W3 Rollout ×5 repos
W1 (gate live in Ultrathink, proven on a real PR) ─────────────────────────┘
```

## Nodes

| Node | Work | Depends on | Done when |
| --- | --- | --- | --- |
| W0.1 | Resolve 4 UU docs (stash-pop conflicts) | — | index clean, resolution rationale in RUNLOG |
| W0.2 | Verify tree: tsc + biome + knip + bun test | W0.1 | results recorded; failures triaged |
| W0.3 | Commit inherited work coherently | W0.2 | tree clean on branch; commits pushed |
| W0.4 | Tracking recovery (Linear/Notion) | — | TRACKING.md maps waves → issues |
| W1.1 | Muse reviewer = primary (`reviewer: "muse"` default path in ship gate) | W0.3 | config + docs; tests green |
| W1.2 | Fix loop end-to-end in CI (review→fix→re-review→cap→blocked; 5/5 → merge) | W1.1 | workflow + CLI path proven on a test PR |
| W1.3 | Check-run verdict on every terminal outcome (REQ-MR-05) | W1.1 | postMuseCheck wired in all paths |
| W1.4 | Fix-with-Muse surface | W1.2 | check-run action and/or dispatch+comment command enters the same loop |
| W1.5 | Decoupled auth: App installation-token client + per-user Muse OAuth store | W0.3 | code + docs; no secrets in tree; tests green |
| W2.1 | Router core: tiers + confidence-keyed policy | W1.1 | pure policy module + tests |
| W2.2 | Router wiring: review/fix/planning call sites select Ember, router decides | W2.1 | call sites routed; accounting recorded |
| W2.3 | Backup provider: Muse app subscription as Pro source (OAuth route) | W2.1 | provider interface + fallback + docs (trade-off noted) |
| W3.1 | Ultrathink reference proof PR through the loop | W1, W2 | real PR reviewed to 5/5 and merged (or bootstrap exception stated) |
| W3.2 | Substrate caller + enrolment | W3.1 | workflow merged in agent-substrate; proof PR or named blocker |
| W3.3 | Swarm caller + enrolment | W3.1 | workflow merged in agent-swarm; proof PR or named blocker |
| W3.4 | Realm caller + enrolment | W3.1 | workflow merged in agent-realm; proof PR or named blocker |
| W3.5 | OmpOS caller + enrolment | W3.1 | workflow merged in autonogrammer (OmpOS); proof PR or named blocker |

## Standing constraints

- One reviewer implementation grades every repo (REQ-MR-01 parity, ADR-0021).
- Fail closed everywhere auth is concerned (REQ-MR-04, REQ-MR-06).
- Never fake a 5/5; bootstrap merges state the exception in the PR body.
- No credential values in the tree, logs or commits — env names and paths only.
