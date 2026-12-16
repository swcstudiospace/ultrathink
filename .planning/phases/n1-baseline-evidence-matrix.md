# n1 - Baseline evidence matrix (2026-12-15 autonomous run)

Source-of-truth: origin/main = 3b74d3b2. Produced by discovery pool ut-n1b (items 1-5); full transcripts at history://ut-n1b-1..5. HITL ratifications this session: Q1 provisional Greptile matrix (research/greptile-parity-matrix-2026-12-15.md, UNVERIFIED-PENDING-RATIFICATION); Q2 5-tools discover-then-confirm; Q3 build-all-missing after these verdicts; Q4 hybrid security (internal ships, external to HITL).

## KB / OpenWiki

| Item | Verdict | Proof |
|---|---|---|
| Incremental doc sync (#510) | MERGED a87fcee2 | src/kb/lifecycle.ts changed-only staging, catalog sha256 skip, fetch-all-before-write |
| Atomic changed-only generations | PARTIAL - open PR #508 only | src/kb/generations.ts not on main (bootstrap/apply/status, pointer gen bundles) |
| Drift/reconcile/quarantine harness | PARTIAL - open PR #509 only | kb/harness-drift branch; #509 conflicts, must land after #508 |
| Merge-trigger signed ping (sender+receiver) | MISSING | no HMAC ping in src/kb/**; no workflow triggers ultrathink-kb on merge; polling daemon + nightly reconcile-schedule.yml only |
| KB host | EXISTS (self-hosted) | vendored OpenDeepWiki .NET service (kb/src/OpenDeepWiki) on Mac Mini :5265 + ultrathink-kb daemon (src/kb/daemon.ts); :5265 not listening on this box |
| Adoption list | EXISTS | kb/repos.json - 32 public swcstudiospace repos, generated 2026-12-10 |
| OpenDeepWiki incremental wiki regen | MISSING | #510 made client sync incremental; server still regenerates whole wikis; Phase 192 scope confirmed |
| Local main KB commits 477c9f14/31bb77af | SUPERSEDED by #510 | Phase 190 CONTEXT.md records no behavior gap; disposition evidence exists, keep for audit |

## Muse Code Review / ship

| Item | Verdict | Proof |
|---|---|---|
| KB-leveraged review | PARTIAL | src/review/kb-context.ts pack exists but opt-in (MUSE_KB_FEED=on), ember lens only; disclosure states index buildSha/builtAt/model, no checkpoint-commit field; untrusted fences exist (UNTRUSTED_PR_DIFF / UNTRUSTED_KB_CONTEXT) |
| Five suites | EXISTS, all advisory | panel, TREX, enforcement, calibration, KB feed (src/ship/ci-suites.ts); shadow artifacts only |
| One boot manifest per review | PARTIAL - PR #506 only | src/ship/boot/pipeline.ts BootManifest{leg,stages,swarmVariant,kb,substrate,core,spawnChannel}, fail-closed config |
| TREX runtime sandbox + codeblock trace | PARTIAL | advisory state machine + fixtures on main; full loop (REALM_SOCKET sandbox runs, CodeblockProvider comments) only on PR #507 |
| Confidence score + 5/5 gate | EXISTS | src/review/confidence-score.ts confidence_score.v1; driver isFive 7 clauses; SYCOPHANCY_CAP 3.99; merge.ts DEFAULT minScore=5 |
| Swarm parallel panel | PARTIAL | sequential 5-lens for-await waves.ts on main; variants (omp-soft-steering single-dispatch) on #506; no parallel fan-out in hosted CI (substrate unreachable from runners - recorded honesty) |
| Core stage | OFF (recorded) | boot manifest core=off; core integration infeasible from hosted runners today |
| /gsd-poteto fix-prompt prefix | UNVERIFIED | generated fix prompts not contract-checked anywhere; REV-42-03 gap confirmed |
| Omp as CI agent / hierarchy | PARTIAL | Muse→Qwen→Omp fallback exists (muse-ember.ts legs); Omp not primary fix-loop agent |
| 5 Tools | NOT FOUND as a defined set | no registry names five tools; candidates from configs: greptile MCP, substrate, Linear, Notion, GitHub/gh (ratify via HITL per Q2) |
| Security stage per PR | PARTIAL | semgrep/codeql/deps in CI; aiSecurity + adversary/prover exist in src/ship but advisory, not one named stage; redaction present (redactSecrets) |
| Branch protection on main | ABSENT | 404 - gate is convention only; flag for owner (spec said enforcement gap is itself a blocking finding) |

## PR stack (Phase 188/189/190 gate state)

| PR | Phase | Verdict |
|---|---|---|
| #503 wave2/u-tag | 188 | needs-fixes: biome useConst/format (fixed 3ee31ad5/21fc027d by ut-p188-1), 8 uplift test fails, driver 3/5, 3 open threads |
| #505 wave2/u-shape | 188 | needs-fixes: deslop red (grokbot.ts:598), 151 test fails traced to 19ad6baa, stale Muse verdict driver 0/5, 12 open threads (ut-p188-2) |
| #506 wave3/boot-pipeline | 189 | CI green; only Muse Review red; stale verdict driver 0/5, 20 open threads (ut-p189-1) |
| #507 wave3/trex-loop | 189 | same shape (ut-p189-2) |
| #508 kb/incremental-updater | 190 | newly red tests/lint (ut-p190); merge FIRST |
| #509 kb/harness-drift | 190 | needs-rebase onto post-508 main; blocker-level findings, 43 open threads; merge after #508 |
| #512/#513 dependabot | - | real CI green; Muse Review infra-broken QWEN_AUTH_JSON (muse-ci.ts:950, no legs credentialed for dependabot origin) - fix PR ut-cifx |
| #498 closed | 190 | disposition recorded (closed, superseded) |

## Trackers

- GSD checkboxes on origin/main at `3b74d3b2`: all nine `- [ ]`; #511 (Phase 187) merged without ticking Phase 187. PR #514 (branch ut/phase-187-close, Fixes SPE-48512) ticks only Phase 187, leaving Phases 188-195 unticked - so after #514 merges, eight phases remain `- [ ]`.
- Linear: graph ut-5d94986cd5-9ea86f32 (SPE-48512..48568) + stack programme (SPE-47514, SPE-47652..47656, SPE-47756, SPE-48001); ultrathink graph ut-5d94986cd5-20670c24 rows n1..n7 + 49 sub-issues created this run; n2 closed with HITL answer record.
- Notion mirrors Linear (task 437bc1a0… set Implementing).
