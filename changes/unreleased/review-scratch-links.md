---
section: Internal
---

`codegraph-pre-merge` review lanes may create a symlink or junction for a link fixture inside their own scratch directory, pointing only inside that directory, and remove each link before deleting its directory. Links to checkouts, `node_modules`, the baseline or corpora stay forbidden.
