---
section: Internal
---

CI splits the Windows job into one build and two parallel test jobs that reuse it, and runs the Linux coverage suite in six shards of two Vitest workers each.
