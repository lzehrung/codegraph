---
section: Changed
---

`codegraph graph` and `collectGraph` now list the same file dependencies as every other command. Before, they read imports with simpler rules of their own. In a workspace such as Zod's, they called an import of another package of the workspace external, and they did not mark most type-only imports. `graph` now also keeps and reuses the index cache like the other commands, unless you pass `--cache off`.
