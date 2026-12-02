# pstack adapter (vendored)

Vendored copy of pstack's `poteto-mode` skill for Omp invocation.
Do not edit vendored files in place; resync from source instead.

## Provenance

- Upstream: pstack plugin `v0.15.48`
  (`~/src/repos/pstack/plugin.json` and `.cursor-plugin/plugin.json` agree).
- Source path: `~/src/repos/pstack/skills/poteto-mode/`
- Source commit: `cb5154b2733acb69ddb1781260258d57da0b1953`
  (`docs: create roadmap (4 phases)`, 2026-09-22).
- Vendored on: 2026-11-29 into `adapters/pstack/skills/poteto-mode/`
  (relative paths preserved; `diff -r` clean at vendor time).
- Resynced: 2026-12-02 to the full upstream `skills/` tree (59 skills,
  same commit `cb5154b`, same version `0.15.48`): the fleet resolver and
  the swarm pool now read stage skills and principles from this tree
  first, falling back to the Cursor plugin cache. Upstream `bun.lock`
  files and `*.test.*` files are deleted at resync, as before.

## Vendored tree

The full upstream `skills/` tree: `poteto-mode` (with its 22 playbooks,
references, and scripts), the stage skills (`how`, `architect`, `arena`,
`tdd`, `interrogate`, `no-comments`, `swarm`, `setup-pstack`, and the
rest), and the 24 `principle-*` leaf skills. Relative paths preserved;
`diff -r` clean against `~/src/repos/pstack/skills/` at resync except
the deleted `bun.lock`/`*.test.*` files named above.
One exclusion: upstream `skills/statechart/` is not vendored. Its
frontend fixture code trips this repo's credential scanner with
`key:` property literals (false positives), and no playbook or stage
skill references it. Resync it separately if that changes.

## Omp invocation contract

Omp invokes these skills via SkillInvocation plumbing (`src/host/omp.ts`)
plus teach-promoted skills. To invoke `poteto-mode`:

1. Pass the **absolute skill-folder path** of the vendored copy, i.e.
   `<repo>/adapters/pstack/skills/poteto-mode`, in every `poteto-agent`
   prompt (per `SKILL.md`: "Bundled skills live at `../<name>/SKILL.md`
   from this file, so put this file's absolute path in every
   `poteto-agent` prompt."). Playbook paths (`playbooks/<title>.md`),
   `scripts/...` paths, and the sibling-skill `../<name>/SKILL.md`
   template all resolve against that folder.
2. Kickoff rule — any agent started under this skill MUST open its
   kickoff with the worker.md first line. Quoted verbatim from
   `skills/poteto-mode/worker.md`:
   > `Read <path>/worker.md before anything else.`, with `<path>` the
   > absolute path of the folder that holds this file.
   Full bullet: "If you start an agent, the first line of its kickoff is
   `Read <path>/worker.md before anything else.`, with `<path>` the
   absolute path of the folder that holds this file."

`SKILL.md` carries `disable-model-invocation: true`: it loads only via
an explicit Omp/skill invocation, never auto-attached by the model.

## Link verification

All relative links resolve inside the vendored tree:

- `references/bugbot-triage.md` <-> `playbooks/babysit.md` cross-links
  (`../playbooks/babysit.md`, `../references/bugbot-triage.md`) resolve
  under `skills/poteto-mode/`.
- `playbooks/*.md` cross-references (`playbooks/shipping.md`,
  `playbooks/babysit.md`, `playbooks/opening-a-pr.md`,
  `playbooks/prototype.md`, `playbooks/perf-issue.md`,
  `playbooks/hillclimb.md`, `playbooks/autonomous-run.md`) are
  skill-root-relative and resolve under `skills/poteto-mode/playbooks/`.
- `scripts/watch-pr/watch-pr` imports `../bootstrap.ts`, which resolves
  to `skills/poteto-mode/scripts/bootstrap.ts`.
- `playbooks/worktree-cleanup.md` (`scripts/worktree-audit.sh`) and
  `playbooks/shipping.md` (`scripts/watch-pr/watch-pr`) are
  skill-root-relative and present.
- Known external-by-design: `SKILL.md`'s `../<name>/SKILL.md` template
  points at pstack sibling skills (e.g. `principle-*`) that are
  intentionally NOT vendored; Omp resolves those from the source repo
  when a playbook routes to them.

## Resync procedure

1. Note the new upstream version/commit:
   `cat ~/src/repos/pstack/plugin.json` (field `version`) and
   `git -C ~/src/repos/pstack log -1 --format='%H %ad %s' --date=short`.
2. Delete the vendored folder and re-copy preserving relative paths:
   `rm -rf adapters/pstack/skills/poteto-mode && cp -a ~/src/repos/pstack/skills/poteto-mode adapters/pstack/skills/`.
   Copy ONLY `poteto-mode` (SKILL.md, worker.md, playbooks/,
   references/, scripts/); do not copy unrelated pstack skills.
3. Confirm `diff -r ~/src/repos/pstack/skills/poteto-mode adapters/pstack/skills/poteto-mode` shows ONLY the stripped files: `scripts/bun.lock` (deleted: upstream lockfile would trip the repo's dependabot-coverage gate; vendored code gets no separate Dependabot ecosystem) and `scripts/watch-pr/{cli,github,policy}.test.ts`, `fakes.test-helper.ts`, `types.compile.ts` (deleted: upstream's own suite runs under the repo's root `bun test` scan and is not gated here — upstream CI owns those tests). Re-delete all of them after every re-copy.
4. Re-check the relative links listed above still resolve.
5. Update this README's Provenance section (version, commit, date).
