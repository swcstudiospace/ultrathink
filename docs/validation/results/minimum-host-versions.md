# Minimum host versions (AC3)

Date: 2026-11-15 for the per-host table and the credential scan, which cite 2026-11-15 runs. The 2026-11-14 date applies only to the credential scan, if cited separately.
Checkout: each per-host record names its own checkout; see the record. This summary cites the version-floor commit #91 as its reference.

## Summary

- No host documents a minimum supported version. Five contracts say "not documented" (`docs/plugin-research/host-contracts.md:89` Omp, `:115` Hermes, `:138` Prime-Agent, `:194` Grok Build, `:226` Muse). The Claude Code contract gives feature minimums only, with no base version (`:163`).
- The floors in `adapters/version-floor.ts:13-18` are the versions observed while writing those contracts (`host-contracts.md:65`). They are not tested minimums.
- Lower bounds were tested per host in `docs/validation/results/minimum-versions/`. Grok Build: plugin lifecycle from 1.0.42 (host invoke from 1.0.13). Prime-Agent: lowest passing tested release 0.3.1, with its invoke on a stub provider, not a live model. Omp: 17.0.0 is the lowest passing release under the step-5 listing criterion, confirmed in clean homes; 16.0.0 fails only that check. Claude Code: 2.1.178 is one boundary observation for install, enable, and the UserPromptSubmit hook path (not a validated minimum; the planner is not covered). Hermes and Muse: no validated minimum; each record gives the reason.
- Live status is per host below. Muse's floor has no live run at all. Prime-Agent's login load and invoke (2026-11-15) are on branch `docs/prime-agent-load`, not yet merged to `main`; its lower bound is from a stub-provider run.

Status terms:

- **Verified at floor**: a live run on exactly the floor version passed its install, load, and invoke steps.
- **Partially verified at floor**: a live run on the floor version passed some steps; the rest failed or were blocked.
- **Unverified at floor**: no live run on the floor version.

## Per-host table

| Host | Floor | Floor source | Version read live | Live run on floor | Live outcome | Status |
|---|---|---|---|---|---|---|
| omp | 18.19.0 | `adapters/version-floor.ts:18` | `omp/18.19.0` | Yes | Pass: interactive steps 1-10 (install through uninstall). Headless steps 6-7 ran through `omp --mode rpc`, not print mode (2026-11-15, older checkout). | Partially verified at floor. Minimum 17.0.0 under the listing criterion; the earlier sweep runs were not isolated (see omp record). |
| claude-code | 2.1.322 | `adapters/version-floor.ts:13` | `2.1.322` | Yes | Install, load, uninstall pass. First invoke blocked by login and API credit. Invoke passed only after a rerun with a copied login: reply `ok`, graph not degraded. | Partially verified at floor. The file's top-line verdict is Fail, from the first invoke. |
| grok-build | 1.0.77 | `adapters/version-floor.ts:14` | `1.0.77` | Yes | Install, inventory, disable/enable, uninstall pass. Load not run (interactive only). Headless invoke under `--always-approve` replies `OK` (2026-11-15); the model's tool-call behaviour is not verified, and refresh-token rotation is unverified. | Partially verified at floor. |
| hermes | v0.23.1 | `adapters/version-floor.ts:16` | `v0.23.1` | Yes | Per-file install: enable, `/ultrathink-lessons`, disable, and `plugins remove` (exit 0) pass (2026-11-15). A directory-link install fails `plugins remove` with exit 1. | Partially verified at floor. |
| muse | 1.4.14 | `adapters/version-floor.ts:15` | `1.4.18` | No | Live runs were on 1.4.18, above the floor. The floor 1.4.14 is the earlier runbook observation. Install without the experimental gate exited non-zero on 3 of 3 attempts; a later retry in a fresh home exited 0 without it. | Unverified at floor. |
| prime-agent | 0.10.2 | `adapters/version-floor.ts:17` | `0.10.2` (via `prime-agent -v`; the adapter CLI runs `--version`, which was not run live) | Version only on `main`; a later login run is on `docs/prime-agent-load` (unmerged) | On `main`: step 1 (list) only; blocked at step 2; no install performed. On `docs/prime-agent-load`: load and invoke pass on the login (2026-11-15), not yet merged. | Version observed live with `-v`. Lifecycle is not on `main`. |

## Evidence per host

### omp (floor 18.19.0)

- Floor: `adapters/version-floor.ts:18`. Contract: `host-contracts.md:89` (minimum not documented; dev pin `@oh-my-pi/pi-ai ^18.14.0` is not a host minimum).
- Live version: `docs/validation/results/omp.md:34-39` (`omp --version` → `omp/18.19.0`). `docs/install/omp.md:5` records the same.
- Live result: `omp.md` header `Pass`; Run 1 covers steps 1-10. A banner advertised 18.20.0 and was not acted on (`omp.md:398`).
- Runtime wiring: `adapters/cli.ts` HOSTS has no `omp` entry (Omp runs in-process, not through the adapter CLI), and `src/host/omp.ts` now passes a startup `observedVersion` into the command port: the `observedVersion` option when stubbed, else a live `omp --version` read, fail closed to null. A version below the floor or an unknown/unparseable one refuses every command with a message naming the host, the found version, and the minimum (`adapters/version-floor.ts: floorRefusalMessage`; the five CLI hosts share it via `adapters/cli.ts`). Enforcement is covered by stubbed unit tests (pass, below-floor, unparseable) per adapter plus `src/host/omp-version-floor.test.ts` for the Omp extension path. No live host runs were attempted for this change (blocked external evidence: no live host lifecycle runs in this environment); the 2026-11-15 live records above are unchanged.

### claude-code (floor 2.1.322)

- Floor: `adapters/version-floor.ts:13`. Contract: `host-contracts.md:163` (feature minimums only, no base version). Adapter recorded constant: `adapters/claude-code/index.ts:72`.
- Runtime read: `adapters/cli.ts` HOSTS, `versionCommand: "claude"`, runs `claude --version`.
- Live version: `docs/validation/results/claude-code.md:3,5` (`2.1.322 (Claude Code)`).
- Live result: header `Fail` at line 7 (step 6 invoke blocked by login and credit). The rerun with a copied login (lines 128-152) reached the planner, which returned a degraded graph stage. The live recheck at lines 154-185 returned reply `ok`, `subtype: success`, graph not degraded.
- Side effect seen in that rerun (not an AC3 matter): the tracking stage created Linear issues in team `Spectrum Web Co`. The result file records it; all 56 (SPE-31017 through SPE-31072) were then set to Canceled.

### grok-build (floor 1.0.77)

- Floor: `adapters/version-floor.ts:14`. Contract: `host-contracts.md:194`. Adapter recorded constant: `adapters/grok-build/index.ts:41`.
- Runtime read: `adapters/cli.ts` HOSTS, `versionCommand: "grok"`.
- Live version: `docs/validation/results/grok-build.md:5` (`grok 1.0.77 (50ca579fa996) [stable]`).
- Live result: header `Fail (incomplete)` at line 7. Invoke rerun section (later in the file) shows the `user_prompt_submit` hook ran with status `success`; the follow-up plan-read bash call needed approval, and `grok -p` cannot grant it, so no answer was produced.
- Trust state was set by `--trust` and is not observable from the host (`grok-build.md`, "Trust decision").

### hermes (floor v0.23.1)

- Floor: `adapters/version-floor.ts:16`. Contract: `host-contracts.md:115`. Adapter recorded constant: `adapters/hermes/index.ts:61`.
- Runtime read: `adapters/cli.ts` HOSTS, `versionCommand: "hermes"`. The `v` prefix is ignored by the parser.
- Live version: `docs/validation/results/hermes.md:5` (`Hermes Agent v0.23.1 (2026.9.24)`).
- Live result: the 2026-11-13 run failed step 10 for a directory-link install (exit 1; `hermes.md:147-152` records the plugin entry as a symlink to `hosts/hermes`). The 2026-11-15 run passed `plugins remove` for the documented per-file install (exit 0) and reproduced the directory-link failure (`hermes.md`, 2026-11-15 section).
- Python: the 2026-11-15 sweep and gap runs used `uv venv --python 3.14.8`, outside the declared range `>=3.11,<3.14` recorded for v2026.9.24. A later in-range run on Python 3.12.3 did not install a working host for the floor v0.23.1: the packaged `pyproject` gates all core dependencies to Python 3.14, so no dependencies install and every command fails. The lower tags were not reached in-range. See `minimum-versions/hermes.md`.

### muse (floor 1.4.14)

- Floor: `adapters/version-floor.ts:15`. Contract: `host-contracts.md:226` (minimum not documented; "plugins work from 1.3.0" is an unverified community claim). Adapter recorded constant: `adapters/muse/index.ts:40`.
- Runtime read: `adapters/cli.ts` HOSTS, `versionCommand: "muse"`.
- Live version: `docs/validation/results/muse.md:6` (`Muse Code 1.4.18 (1.4.18-R8587.1)`; "Runbook observed 1.4.14; not matched"). `docs/install/muse.md:5` also records 1.4.18 as the verified version.
- Live result: FAIL. Install without the experimental gate exited 1 on 3 of 3 attempts. The gated install succeeded on the second attempt. A later retry in a fresh home with no concurrent writers exited 0 without the gate. The hook fires after approval (correction recorded in `muse.md`).
- No live run used 1.4.14. The floor therefore has no live evidence.

### prime-agent (floor 0.10.2)

- Floor: `adapters/version-floor.ts:17`. Contract: `host-contracts.md:138` (current public repo is Rust). Adapter recorded constant: `adapters/prime-agent/index.ts:57`.
- Runtime read: `adapters/cli.ts` HOSTS, `versionCommand: "prime-agent"`, which runs `prime-agent --version`. The live run read the version with `-v`; `--version` was not observed on this host.
- Live version: `docs/validation/results/prime-agent.md:5` (`prime-agent -v` → `0.10.2`).
- Live result on `main`: `Fail (blocked at step 2: install source syntax UNVERIFIED; no install performed)` (`prime-agent.md:8`). Only step 1 (`package list`, `No packages installed.`) ran.
- Login result on `docs/prime-agent-load` (unmerged): load and invoke pass on the login (2026-11-15). That record is not on `main`.

## Gaps

1. Lower bounds are tested for four hosts, each with its stated scope: Grok Build (from 1.0.42); Prime-Agent (from 0.3.1, stub provider); Omp (17.0.0 under the listing criterion, clean-home confirmed); Claude Code (2.1.178, a single boundary observation). Hermes and Muse have no validated minimum. Any new "minimum" statement needs a run below the floor.
2. Muse: no live run on the 1.4.14 floor. The 2026-11-15 gap run tested 1.4.2-R4684.1 (gated pass, ungated fail). No build between 1.4.2 and 1.4.18 was obtainable, so the boundary is open in (1.4.2, 1.4.18].
3. Prime-Agent: on `docs/prime-agent-load` (not merged to `main`), load and invoke pass on the login (2026-11-15, `docs/validation/results/prime-agent.md` on that branch). The 0.10.2 floor's install and remove pass on a local path. The lower-bound invoke used a stub provider.
4. Prime-Agent: `prime-agent --version` (the form the CLI calls) is not recorded live; the run used `-v`.
5. Hermes: a directory-link install (a symlinked plugin directory) cannot be removed with `hermes plugins remove` (exit 1). The documented per-file install removes cleanly (2026-11-15).
6. Omp: the floor is enforced in production (see omp evidence). Previously not enforced at `611e926`; the PR #93 attempt stayed off main.

AC3 status: **Partial**. Floors are recorded and each host's live status is stated above. Lower bounds, each with its scope: Grok Build (plugin lifecycle from 1.0.42); Prime-Agent (lowest passing tested release 0.3.1, stub-provider invoke); Omp (17.0.0 under the step-5 listing criterion, confirmed in clean homes; 16.0.0 fails only that check); Claude Code (2.1.178, one boundary observation for install, enable, and the hook path). No validated minimum for Hermes: the floor v0.23.1 did not install a working host on in-range Python 3.12.3 (packaged dependencies gated to 3.14; lifecycle not reached), and the earlier 3.14.8 runs are outside the declared range. No validated minimum for Muse: six probed build strings returned 404 (1.4.3, 1.4.8, 1.4.12, 1.4.13, 1.4.14, 1.4.15), so no build between 1.4.2 and 1.4.18 was obtainable through those probes. Each record gives the detail.
