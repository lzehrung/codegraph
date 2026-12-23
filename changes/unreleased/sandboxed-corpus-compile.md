---
section: Internal
---

Added `npm run corpus:compile -- <go|rust> <tree>`, which compiles a third-party corpus tree in a sealed Docker container (dependencies pinned by lock file in a separate download container, no network and no bind mounts for the compile). AGENTS.md, CONTRIBUTING.md, the review workflows reference and the `codegraph-pre-merge` and `codegraph-fix` agent instructions now forbid building, checking, testing or running third-party project code on the host or in WSL.
