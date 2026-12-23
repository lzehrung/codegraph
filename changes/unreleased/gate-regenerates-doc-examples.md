---
section: Internal
---

The maintainer merge gate now runs `npm run docs:examples` after its other regeneration steps and commits the changed pages with them, so a code change that alters a generated documentation example no longer fails CI. `--finish` runs `npm run docs:examples:check` without writing, and `npm run check:fixtures` (so `check:pr`) includes the same check.
