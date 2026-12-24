# Poteto autohook (swarm lane kickoff)

Opt-in prepend for `/ultrathink-swarm` lane kickoffs, per `adapters/pstack/skills/poteto-mode/SKILL.md` trigger spec.

When enabled, `planLanes` (`src/swarm/teams.ts`) opens each lane brief with:

```
Read <potetoDir>/worker.md before anything else.
Skill: <skillDir>/SKILL.md
```

`<potetoDir>` is the absolute poteto-mode skill folder and `<skillDir>` is the lane's stage skill folder next to it (for example `how` or `tdd`). The first line is the SKILL.md "Starting any agent" rule; the second line satisfies "put this file's absolute path in every `poteto-agent` prompt".

## Opt in (default off)

- Flag: `planLanes(briefs, { ..., poteto: true })`.
- Env: `ULTRATHINK_POTETO_MODE=1` (or `true`) in `PlanLanesOptions.env`.
- Unset/false: brief unchanged (Graph ID first line when given, then brief, then pstack block).

## Skill dir

- Explicit: `potetoSkillDir: "/abs/path/to/poteto-mode"`.
- Derived: `<pstack.skillsDir>/poteto-mode` when `pstack.skillsDir` resolves.
- Enabled but unresolvable: brief unchanged (fail-open, never throws).

## Ordering

Poteto first line, then the `Graph ID: <id>` line when a well-formed id is given, then the brief, then the pstack orchestrate block. Idempotent: `prependPotetoKickoff` skips briefs that already open with the worker.md rule.
