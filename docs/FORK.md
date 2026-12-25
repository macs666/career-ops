# Fork update steps

This fork carries autopilot rule changes (AGENTS.md, modes/apply.md). Update by merging upstream releases, never with the built-in updater.

```bash
git fetch upstream --tags
git merge career-ops-vX.Y.Z
```

- AGENTS.md conflict (Ethical Use, Apply scope): keep the autopilot wording ("Submit only through the autopilot gates...") and take upstream for everything else. Same for `modes/apply.md` line 7.
- Never run `node update-system.mjs apply`: it overwrites system files and drops the autopilot rules.
- After merging, run `node --test tests/agents-md-size.test.mjs`.
