---
section: Fixed
---

Use the same default cache validation in CLI index builds, so switching from `index` to `inspect` and back does not reparse unchanged files outside Git. `inspect` and `hotspots` now honor `--cache-strict` and `--cache-verify`, including for edits that keep file size and modification time unchanged.
