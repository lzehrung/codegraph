---
section: Fixed
---

Library impact analysis (`analyzeImpactFromDiff`, `analyzeImpactStreaming`, and the session and agent wrappers) now runs `git diff` in its `projectRoot` argument when the `git` provider has no `cwd`. Before, it ran in the working directory of the process. A caller that started in another repository got the diff of that repository and an empty impact.
