---
section: Fixed
---

Recover correct navigation and graph results after an interrupted disk cache update or a failed module-row write. Do not use older Python graph snapshots that lack proof of bindings to ignored files. If a non-strict update reuses bindings from before a scope manifest changed without a new file signature, defer the snapshot so the next build checks those bindings. If both the manifest and snapshot are lost, the next project build extracts the files again instead of using the cached rows.
