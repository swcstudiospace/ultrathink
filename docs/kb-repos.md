# KB ingestion repos (35-repo set)

The seed manifest `kb/repos.json` lists the 35 `swcstudiospace` public repos active in 2026 to ingest. It feeds the OpenDeepWiki generator (`kb/`) and the per-repo sync `bin/ultrathink-kb sync --repo <org/name> --branch <name>`; generated docs land in the gitignored `.ultrathink/kb/` directory, so only the seed manifest and this registry doc are committed, never the generated output.

## Substrate corpus key mapping

At corpus manifest 1005 (`docs/kb-probes.md`), 6 of the 35 repos already have a Substrate corpus key: `swcstudiospace/ultrathink` (179 docs), `swcstudiospace/programming-desk` (97), `swcstudiospace/substrate` (29), `swcstudiospace/spectrumwebco-marketing` (7), `swcstudiospace/realm` (5), `swcstudiospace/swarm` (4). The other 29 repos have no corpus key yet - that absent state is the honest-zero case per `docs/kb-probes.md`: packs for those repos record no coverage rather than borrowing a sibling key, and coverage only appears as the bulk ingestion drains.

## Repo table

Tiers: `core` = ultrathink / substrate / realm / swarm / programming-desk; `scratch` = catalogue-scratch; `org-meta` = .github; `dist` = the four Aimee distribution repos; `product` = everything else.

| repo | branch | tier | Substrate key | notes |
| --- | --- | --- | --- | --- |
| swcstudiospace/.github | main | org-meta | absent | Org profile / settings. |
| swcstudiospace/ai-agency | main | product | absent | AI Agency for Dropshipping. |
| swcstudiospace/aimeecodes | main | product | absent | Loop Engineering TUI for Design Engineers & Backend Engineers. |
| swcstudiospace/auctioning | main | product | absent | Created by Ultrathink ship. |
| swcstudiospace/CognitiveOSx | main | product | absent | Cognitive Operating System / Knowledge Nexus. |
| swcstudiospace/catalogue-scratch | main | scratch | absent | Non-product scratch surface for Muse Code Actions catalogue proofs (P-SPE-15). |
| swcstudiospace/clipping-dashboard | (none - empty) | product | absent | Empty default branch (size 0); pass `--branch` explicitly (e.g. `main`) once content lands. Clipping workflow dashboard. |
| swcstudiospace/clippyos | main | product | absent | Autonomous Operating System for Clipping. |
| swcstudiospace/deno-aimee-codes | main | dist | absent | Deno/JSR launcher for Aimee Codes. |
| swcstudiospace/detections | main | product | absent | Detection-as-Code: Sigma rules, fixtures, bindings, coverage. |
| swcstudiospace/fsl-continuum | main | product | absent | Flow State Looping Continuum spec. |
| swcstudiospace/grokrouter | main | product | absent | - |
| swcstudiospace/gsd-pstack | main | product | absent | - |
| swcstudiospace/homebrew-aimee-codes | main | dist | absent | Homebrew tap for Aimee Codes. |
| swcstudiospace/hypergrok-autonomous-desk | main | product | absent | - |
| swcstudiospace/katalyst | main | product | absent | Katalyst React framework (EMP/Rspack + TanStack + Rstack, Deno). |
| swcstudiospace/motion-playbook | main | product | absent | - |
| swcstudiospace/nix-aimee-codes | main | dist | absent | Nix flake for Aimee Codes. |
| swcstudiospace/npm-aimee-codes | main | dist | absent | npm distribution for Aimee Codes. |
| swcstudiospace/omp-telegram | feat/multi-session-channel | product | absent | Non-standard branch: default is `feat/multi-session-channel`, pass `--branch` explicitly. |
| swcstudiospace/Omega-Prime | main | product | absent | - |
| swcstudiospace/OmpOS | main | product | absent | Web/Desktop/Android agent workspace (GSD-Core USSR stack). |
| swcstudiospace/plugin | main | product | absent | OMP all-in-one plugin: Prompt Uplift. |
| swcstudiospace/programming-desk | main | core | present (97) | - |
| swcstudiospace/PumpGrok | main | product | absent | Memecoin & Crypto Trading Desk for Grok Bot. |
| swcstudiospace/purple-team | main | product | absent | Hacking AI for Red/Blue/Black/White Hat teaming. |
| swcstudiospace/qwen-gitops | (none - empty) | product | absent | Empty default branch (size 0); pass `--branch` explicitly (e.g. `main`) once content lands. |
| swcstudiospace/realm | main | core | present (5) | Agent sandbox for the GSD-Core USSR stack. |
| swcstudiospace/spectrumwebco-marketing | main | product | present (7) | - |
| swcstudiospace/substrate | main | core | present (29) | Reference corpus. |
| swcstudiospace/supercompute | main | product | absent | Knowledge Engineering dissertation / narrative. |
| swcstudiospace/SuperNuxt | main | product | absent | TypeScript framework for Vue, TanStack & Rstack. |
| swcstudiospace/swarm | main | core | present (4) | Fifteen SDLC subagents. |
| swcstudiospace/swc-studio-heavy | main | product | absent | - |
| swcstudiospace/ultrathink | main | core | present (179) | Prompt-to-spec + Graph of Thought plugin. |

## Bulk-sync runbook

Per repo, in a loop over the table above:

1. Add the repo in the KB web UI (or API) so the generator knows the source.
2. Run the sync: `bin/ultrathink-kb sync --repo <org/name> --branch <name>` with the branch from the table (explicit `--branch` is required for `qwen-gitops` / `clipping-dashboard` and `omp-telegram`).
3. Status check: `bin/ultrathink-kb status` (add `--json` for scripting) and confirm the repo's docs appear under `.ultrathink/kb/`.

After the drain, re-run the `docs/kb-probes.md` probe set and compare against the recorded 997/1005 baselines before changing any review-feeding decision.
## Reading a KB by hand

Synced KBs are plain markdown on disk; no service needed to read them. Shared root (all repos, used by Ultrathink from any checkout): `~/.config/ultrathink/kb/` (symlink to the ultrathink checkout's `.ultrathink/kb/` on this host). Per-repo copy: `
.ultrathink/kb/
in any checkout, one subdir per repo (org--name).
Root index.md lists all docs; each repo subdir has its own index.md.
Provenance: subdir kb-state.json holds repo, branch, headSha, builtAt, source.
bin/ultrathink-kb status prints freshness, repos count and docCount.

## Incremental refresh after PR merges
Start the daemon with manifest presync: bin/ultrathink-kb daemon start --manifest kb/repos.json
Each daemon cycle syncs changed docs only per repo, then rebuilds the unified index reusing embeddings for unchanged chunks.
Manual equivalent: bin/ultrathink-kb sync --repo org/name (changed docs only; catalog hash skips unchanged fetches when the generator provides it).
