---
section: Fixed
---

`graph-delta` and `buildGraphDelta` now report edges that move in unchanged importers and retain both spellings of case-only renames. The CLI honors discovery in `codegraph.config.json`, and its unfiltered `changedFiles` lists only changed sources or sources whose outgoing edges moved. Filtered reports require a full graph reload when they miss a changed edge owner, including an owner changed in the worktree outside a Git range; changes to project-wide edges also require a reload. Incremental builds through a root alias drop files newly hidden by `.gitignore`, just as a fresh build does.
