---
section: Changed
---

Reject cache flags on `drift`, on `graph` without an index build, on `cycles` with scan roots, and on `file` without `--include-graph-context`. `search --mode path` requires `--from` for `--cache` or `--cache-verify`, and `graph-delta --cache-verify` requires `--cache disk`.
