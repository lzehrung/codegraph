---
section: Fixed
---

Project discovery and incremental updates now honor the same Git ignore rules through directory aliases and Windows short paths as at the real project root, without changing the paths reported to callers. `graph-delta` reports the corresponding edge changes when a nested ignore rule hides or reveals an untracked file.
