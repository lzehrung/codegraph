---
section: Changed
---

`codegraph graph-delta` and `buildGraphDelta` now say when a delta cannot be applied incrementally. When the discovery configuration changed (an ignore file, a Git exclude file, or a root project manifest such as `package.json`), or Git stopped listing an indexed file, the files that import a hidden or shown file resolve differently without an edit, and the delta cannot list those edges. It cannot either when the update drops a file that an agent session indexed at a caller's request although discovery does not list it. In both cases the JSON report has `requiresFullGraph: true` with empty `added` and `removed`, and the text report says a full graph reload is required. Every other delta is unchanged, and a first run with no earlier manifest still lists the edges of the files it names.
